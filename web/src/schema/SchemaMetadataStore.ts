/*
 * Copyright (c) 2026 dev4fun. All rights reserved.
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License, version 2.0,
 * as published by the Free Software Foundation.
 *
 * This program is designed to work with certain software (including
 * but not limited to OpenSSL) that is licensed under separate terms, as
 * designated in a particular file or component or in included license
 * documentation.  The authors of MySQL hereby grant you an additional
 * permission to link the program and your derivative works with the
 * separately licensed software that they have either included with
 * the program or referenced in the documentation.
 * This program is distributed in the hope that it will be useful,  but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
 * the GNU General Public License, version 2.0, for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, write to the Free Software Foundation, Inc.,
 * 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA
 */

import { ApiError } from '../api/apiError';
import { sqlApi } from '../api/sqlApi';
import type { MetadataFailure, MetadataItems, MetadataKind, MetadataOwner } from '../models/metadata';

export const METADATA_PAGE_SIZE = 500;

export type MetadataEntry<K extends MetadataKind = MetadataKind> =
  | { status: 'idle' }
  | { status: 'loading'; items: MetadataItems[K][] }
  | { status: 'ready'; items: MetadataItems[K][]; hasMore: boolean; loadingMore: boolean }
  | { status: 'error'; items: MetadataItems[K][]; reason: MetadataFailure; message: string };

const IDLE: MetadataEntry = { status: 'idle' };

/** Cache key of one tree level; a NUL separator cannot occur in MySQL identifiers. */
export const metadataKey = (kind: MetadataKind, owner: MetadataOwner = {}) => `${kind}\0${owner.schema ?? ''}\0${owner.table ?? ''}`;
const parseKey = (key: string) => {
  const [kind, schema, table] = key.split('\0');
  return { kind: kind as MetadataKind, schema, table };
};

/**
 * Schema metadata of one workspace session, loaded lazily one tree level at a time and cached until refreshed. It
 * only ever talks to its own session, so tabs never see each other's names. Answers that arrive after a reconnect,
 * a refresh, a collapse (`cancel`) or `dispose` are dropped.
 */
export class SchemaMetadataStore {
  #sessionId: string | null = null;
  #entries = new Map<string, MetadataEntry>();
  #requests = new Map<string, AbortController>();
  #listeners = new Set<() => void>();
  #version = 0;
  #disposed = false;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
  /** Changes whenever any entry changes; for useSyncExternalStore. */
  readonly getVersion = (): number => this.#version;

  get sessionId(): string | null { return this.#sessionId; }

  #emit() {
    this.#version++;
    for (const listener of [...this.#listeners]) listener();
  }

  #set(key: string, entry: MetadataEntry) {
    this.#entries.set(key, entry);
    this.#emit();
  }

  get<K extends MetadataKind>(kind: K, owner: MetadataOwner = {}): MetadataEntry<K> {
    return (this.#entries.get(metadataKey(kind, owner)) ?? IDLE) as MetadataEntry<K>;
  }

  /** Levels of `kind` already loaded, with their owners. Reads the cache only; never asks the server. */
  cached<K extends MetadataKind>(kind: K): { owner: MetadataOwner; items: MetadataItems[K][] }[] {
    const found: { owner: MetadataOwner; items: MetadataItems[K][] }[] = [];
    for (const [key, entry] of this.#entries) {
      const parsed = parseKey(key);
      if (parsed.kind !== kind || entry.status !== 'ready') continue;
      found.push({ owner: { schema: parsed.schema || undefined, table: parsed.table || undefined }, items: entry.items as MetadataItems[K][] });
    }
    return found;
  }

  /** Points the store at a (new) session. Everything cached for the previous one is dropped. */
  setSession(sessionId: string | null): void {
    if (this.#disposed || sessionId === this.#sessionId) return;
    this.#abortWhere(() => true);
    this.#entries.clear();
    this.#sessionId = sessionId;
    this.#emit();
  }

  /**
   * Loads a level unless it is loaded, loading or failed. Resolves with the items once known (empty on failure).
   * A failed level stays failed until `retry` or `invalidate`, so callers such as completion never hammer the server.
   */
  ensure<K extends MetadataKind>(kind: K, owner: MetadataOwner = {}): Promise<MetadataItems[K][]> {
    const entry = this.get(kind, owner);
    if (entry.status === 'ready' || entry.status === 'error') return Promise.resolve(entry.items);
    if (entry.status === 'loading') return this.#whenSettled(kind, owner);
    void this.#fetch(kind, owner, 0);
    return this.#whenSettled(kind, owner);
  }

  /** Loads a level again even when it failed before; used by Retry. */
  retry(kind: MetadataKind, owner: MetadataOwner = {}): void {
    this.cancel(kind, owner);
    void this.#fetch(kind, owner, 0);
  }

  loadMore(kind: MetadataKind, owner: MetadataOwner = {}): void {
    const entry = this.get(kind, owner);
    if (entry.status !== 'ready' || !entry.hasMore || entry.loadingMore) return;
    void this.#fetch(kind, owner, entry.items.length);
  }

  /** A collapsed node stops loading; its answer must not land later. Loaded levels stay cached. */
  cancel(kind: MetadataKind, owner: MetadataOwner = {}): void {
    const key = metadataKey(kind, owner);
    const request = this.#requests.get(key);
    if (!request) return;
    request.abort();
    this.#requests.delete(key);
    const entry = this.#entries.get(key);
    if (entry?.status === 'loading') this.#set(key, IDLE);
    else if (entry?.status === 'ready' && entry.loadingMore) this.#set(key, { ...entry, loadingMore: false });
  }

  /**
   * Forgets cached levels so they load again when shown, and abandons their loads in flight:
   * `{}` everything; `{ schema }` that schema's collections and table children; `{ schema, kind }` one collection
   * (tables and views also drop their objects' children); `{ schema, table }` one table's or view's children.
   */
  invalidate(scope: MetadataOwner & { kind?: MetadataKind } = {}): void {
    const matches = (key: string) => {
      const parsed = parseKey(key);
      if (scope.schema === undefined) return scope.kind === undefined || parsed.kind === scope.kind;
      if (parsed.schema !== scope.schema) return false;
      if (scope.table !== undefined) return parsed.table === scope.table;
      if (scope.kind === undefined) return true;
      return parsed.kind === scope.kind || ((scope.kind === 'tables' || scope.kind === 'views') && parsed.table !== '');
    };
    this.#abortWhere(matches);
    let changed = false;
    for (const key of [...this.#entries.keys()]) if (matches(key)) { this.#entries.delete(key); changed = true; }
    if (changed) this.#emit();
  }

  dispose(): void {
    this.#disposed = true;
    this.#abortWhere(() => true);
    this.#entries.clear();
    this.#listeners.clear();
  }

  #abortWhere(matches: (key: string) => boolean) {
    for (const [key, request] of [...this.#requests]) {
      if (!matches(key)) continue;
      request.abort();
      this.#requests.delete(key);
    }
  }

  #whenSettled<K extends MetadataKind>(kind: K, owner: MetadataOwner): Promise<MetadataItems[K][]> {
    return new Promise((resolve) => {
      const check = () => {
        const entry = this.get(kind, owner);
        if (entry.status === 'loading') return false;
        unsubscribe();
        resolve(entry.status === 'ready' || entry.status === 'error' ? entry.items : []);
        return true;
      };
      const unsubscribe = this.subscribe(() => { check(); });
      if (this.#disposed) { unsubscribe(); resolve([]); return; }
      check();
    });
  }

  async #fetch<K extends MetadataKind>(kind: K, owner: MetadataOwner, offset: number): Promise<void> {
    const sessionId = this.#sessionId;
    const key = metadataKey(kind, owner);
    if (this.#disposed) return;
    if (!sessionId) {
      this.#set(key, { status: 'error', items: [], reason: 'disconnected', message: 'Connect to browse schemas.' });
      return;
    }
    this.#requests.get(key)?.abort();
    const request = new AbortController();
    this.#requests.set(key, request);
    const previous = this.get(kind, owner);
    const kept = offset > 0 && previous.status === 'ready' ? previous.items : [];
    this.#set(key, offset > 0 && previous.status === 'ready' ? { ...previous, loadingMore: true } : { status: 'loading', items: [] });
    // Only the request still registered for this key, on this session, may write its answer.
    const current = () => !this.#disposed && this.#sessionId === sessionId && this.#requests.get(key) === request;
    try {
      const response = await sqlApi.metadata(sessionId, { kind, ...owner, offset, limit: METADATA_PAGE_SIZE }, request.signal);
      if (!current()) return;
      this.#requests.delete(key);
      if (response.type === 'error') this.#set(key, { status: 'error', items: kept, reason: response.error.reason, message: response.error.message });
      else this.#set(key, { status: 'ready', items: [...kept, ...response.items] as MetadataItems[K][], hasMore: response.hasMore, loadingMore: false });
    } catch (error) {
      if (!current()) return;
      this.#requests.delete(key);
      const reason: MetadataFailure = error instanceof ApiError && error.status === 404 ? 'disconnected' : 'failed';
      this.#set(key, { status: 'error', items: kept, reason, message: error instanceof Error ? error.message : 'Could not load schema metadata.' });
    }
  }
}

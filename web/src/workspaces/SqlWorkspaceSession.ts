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

import { sqlApi } from '../api/sqlApi';
import { closeSqlSession, executeStatements } from '../actions/sqlWorkspaceActions';
import type { ConnectionProfile, SqlSession } from '../models/sql';
import {
  activeDocument, emptyDocument, initialSqlWorkspaceState, isBusy, sqlWorkspaceReducer,
  type SqlDocument, type SqlWorkspaceAction, type SqlWorkspaceKind, type SqlWorkspaceState,
} from '../reducers/sqlWorkspaceReducer';
import { SchemaMetadataStore } from '../schema/SchemaMetadataStore';
import { useSchemaSql } from '../sql/identifiers';

/** What to run: statements sent in order, shown as `sql` in the document's results. */
export interface RunRequest { documentId?: string; statements: string[]; sql: string }

/** `USE name` / `` USE `na``me` `` as a whole statement: the schema it selects, else null. */
export function schemaSelectedBy(statement: string): string | null {
  const match = /^\s*USE\s+(?:`((?:[^`]|``)+)`|([A-Za-z0-9_$]+))\s*;?\s*$/i.exec(statement);
  return match ? (match[1]?.replaceAll('``', '`') ?? match[2]) : null;
}

/**
 * One workspace tab's database session, query documents and results: an external store that React reads with
 * useSyncExternalStore. Every instance opens its own backend session, so tabs on the same saved profile never share a
 * transaction, results, metadata or completions. It lives from `start` until `dispose`; showing or hiding its tab does
 * not touch it.
 */
export class SqlWorkspaceSession {
  #state: SqlWorkspaceState;
  readonly #listeners = new Set<() => void>();
  readonly #connection: ConnectionProfile;
  // Kept in memory for reconnects of this workspace only; never in state, never persisted.
  #password: string | null;
  readonly #onSessionOpened: (connectionId: string) => void;
  // Bumped by dispose: answers that belong to an older generation are stale.
  #generation = 0;
  #session: Promise<SqlSession | null> | null = null;
  #connecting = false;
  #executing = false;
  #cancelRequested = false;
  #disposed = false;
  #documentNumber: number;
  /** Schema metadata of this session; null for workspaces without a schema browser (the console). */
  readonly metadata: SchemaMetadataStore | null;

  constructor(kind: SqlWorkspaceKind, connection: ConnectionProfile, password: string, onSessionOpened: (connectionId: string) => void,
    documents: { title: string; sql: string }[] = []) {
    this.#connection = connection;
    this.#password = password;
    this.#onSessionOpened = onSessionOpened;
    this.metadata = kind === 'editor' ? new SchemaMetadataStore() : null;
    const restored = documents.map((document) => emptyDocument(crypto.randomUUID(), document.title, document.sql));
    this.#documentNumber = Math.max(restored.length, ...restored.map((document) => Number(/^Query (\d+)$/.exec(document.title)?.[1] ?? 0)));
    this.#state = sqlWorkspaceReducer(initialSqlWorkspaceState(kind), { type: 'WORKSPACE_OPENED', connection, documents: restored });
    if (!restored.length) this.#documentNumber = 1;
  }

  get disposed(): boolean { return this.#disposed; }

  readonly getState = (): SqlWorkspaceState => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  readonly #dispatch = (action: SqlWorkspaceAction): void => {
    if (this.#disposed) return;
    const next = sqlWorkspaceReducer(this.#state, action);
    if (next === this.#state) return;
    this.#state = next;
    for (const listener of [...this.#listeners]) listener();
  };

  /** Opens the backend session. Also used to reconnect after a failure. */
  readonly start = (): void => {
    if (this.#disposed || this.#connecting || this.#password === null || this.#state.session) return;
    const current = this.#generation;
    const password = this.#password;
    this.#connecting = true;
    this.#dispatch({ type: 'SESSION_CREATE_REQUEST' });
    this.#session = sqlApi.createSession(this.#connection.id, password).then(
      (created) => {
        if (current !== this.#generation) {
          // The workspace closed while connecting: nobody will use this session.
          void closeSqlSession(created);
          return null;
        }
        this.#connecting = false;
        this.metadata?.setSession(created.sessionId);
        this.#dispatch({ type: 'SESSION_CREATE_SUCCESS', session: created });
        this.#onSessionOpened(this.#connection.id);
        return created;
      },
      (error: unknown) => {
        if (current === this.#generation) {
          this.#connecting = false;
          this.metadata?.setSession(null);
          this.#dispatch({ type: 'SESSION_CREATE_FAILURE', message: error instanceof Error ? error.message : 'Could not connect.' });
        }
        return null;
      },
    );
  };

  /**
   * Runs statements in a document (the active one by default) on this workspace's session. One run at a time per
   * session; a call while another runs is ignored.
   */
  readonly run = async (request: RunRequest): Promise<void> => {
    const session = this.#state.session;
    // Guards calls made before React has rendered the pending execution.
    if (this.#executing || this.#disposed || !session || isBusy(this.#state)) return;
    const documentId = request.documentId ?? this.#state.activeDocumentId;
    this.#executing = true;
    this.#cancelRequested = false;
    try {
      const succeeded = await executeStatements(session, { documentId, statements: request.statements, sql: request.sql },
        this.#dispatch, () => this.#cancelRequested || this.#disposed);
      for (const statement of succeeded) {
        const schema = schemaSelectedBy(statement);
        if (schema !== null) this.#dispatch({ type: 'DEFAULT_SCHEMA_CHANGED', schema });
      }
    } finally { this.#executing = false; }
  };

  /** Runs the active document's whole text as one statement: the Endless Console prompt. */
  readonly execute = async (): Promise<void> => {
    const sql = activeDocument(this.#state).sql.trim();
    if (sql) await this.run({ statements: [sql], sql });
  };

  /** Asks the server to stop the running statement (where the engine supports it) and skips the statements after it. */
  readonly cancel = async (): Promise<void> => {
    const session = this.#state.session;
    if (!session || !isBusy(this.#state)) return;
    this.#cancelRequested = true;
    await sqlApi.cancel(session.sessionId).catch(() => undefined);
  };

  /** Makes `schema` the session's default with USE; resolves with an error message, or null on success. */
  readonly useSchema = async (schema: string): Promise<string | null> => {
    const session = this.#state.session;
    if (!session) return 'Connect first.';
    if (this.#executing || isBusy(this.#state)) return 'A query is running in this tab. Try again when it finishes.';
    this.#executing = true;
    try {
      const response = await sqlApi.execute(session.sessionId, useSchemaSql(schema));
      if (response.type === 'error') return response.error.message;
      this.#dispatch({ type: 'DEFAULT_SCHEMA_CHANGED', schema });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Could not change the default schema.';
    } finally { this.#executing = false; }
  };

  readonly setSql = (sql: string, documentId = this.#state.activeDocumentId): void => this.#dispatch({ type: 'SQL_INPUT_CHANGED', documentId, sql });
  readonly clearExecutions = (documentId = this.#state.activeDocumentId): void => this.#dispatch({ type: 'CLEAR_EXECUTIONS', documentId });

  /** Opens a new query document with `sql` and shows it; returns its id. */
  readonly openDocument = (sql = '', title?: string): string => {
    this.#documentNumber += 1;
    const document: SqlDocument = emptyDocument(crypto.randomUUID(), title ?? `Query ${this.#documentNumber}`, sql);
    this.#dispatch({ type: 'DOCUMENT_OPENED', document });
    return document.id;
  };
  readonly activateDocument = (documentId: string): void => this.#dispatch({ type: 'DOCUMENT_ACTIVATED', documentId });
  readonly closeDocument = (documentId: string): void => {
    const replacement = emptyDocument(crypto.randomUUID(), `Query ${this.#documentNumber + 1}`);
    const before = this.#state;
    this.#dispatch({ type: 'DOCUMENT_CLOSED', documentId, replacement });
    if (this.#state !== before && this.#state.documents[0]?.id === replacement.id) this.#documentNumber += 1;
  };

  /**
   * Ends the workspace: closes its backend session (once it exists, if it is still opening), forgets the password,
   * drops its metadata and ignores every answer still on its way, including a running query. Safe to call more than once.
   */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#generation += 1;
    this.#password = null;
    this.#connecting = false;
    this.metadata?.dispose();
    const pending = this.#session;
    this.#session = null;
    void pending?.then((created) => created && closeSqlSession(created));
    this.#listeners.clear();
  }
}

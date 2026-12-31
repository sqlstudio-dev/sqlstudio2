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

import { useSyncExternalStore } from 'react';
import type { TableDesign } from '../tableDesigner/design';
import { DEFAULT_PREVIEW_LIMIT } from '../sql/identifiers';

/*
 * Editor preferences, query documents and explorer state in localStorage, following the `endless.` prefix and guarded
 * access of web/src/timeseries/config.ts. Nothing here holds passwords or query results.
 */

const storage = (): Storage | null => { try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; } };
function read<T>(key: string): T | null {
  try { const raw = storage()?.getItem(key); return raw ? JSON.parse(raw) as T : null; } catch { return null; }
}
function write(key: string, value: unknown): void {
  try { storage()?.setItem(key, JSON.stringify(value)); } catch { /* quota or privacy mode: kept in memory only */ }
}
function remove(key: string): void {
  try { storage()?.removeItem(key); } catch { /* ignore */ }
}

// --- editor preferences ---------------------------------------------------------------------------------------

/** The colour theme: fixed, or following the operating system's light/dark setting. */
export type ThemePreference = 'dark' | 'light' | 'system';
export const THEME_PREFERENCES: readonly ThemePreference[] = ['dark', 'light', 'system'];

export interface EditorSettings {
  theme: ThemePreference;
  wordWrap: boolean;
  minimap: boolean;
  fontSize: number;
  showWhitespace: boolean;
  /** Row limit of Select Rows and table double clicks. */
  previewLimit: number;
  /** Database Modeling: whether a model view opens with snap to grid on. */
  snapToGrid: boolean;
  /** Database Modeling: whether a model view opens showing relationship names. */
  relationshipNames: boolean;
}
export const defaultEditorSettings: EditorSettings = { theme: 'dark', wordWrap: false, minimap: false, fontSize: 13, showWhitespace: false, previewLimit: DEFAULT_PREVIEW_LIMIT,
  snapToGrid: false, relationshipNames: false };
export const FONT_SIZES = { min: 10, max: 24 } as const;
const SETTINGS_KEY = 'endless.editor.settings';

function sanitize(value: Partial<EditorSettings> | null): EditorSettings {
  const settings = { ...defaultEditorSettings, ...value };
  const integer = (number: unknown, min: number, max: number, fallback: number) =>
    typeof number === 'number' && Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
  return {
    theme: THEME_PREFERENCES.includes(settings.theme) ? settings.theme : defaultEditorSettings.theme,
    wordWrap: settings.wordWrap === true, minimap: settings.minimap === true, showWhitespace: settings.showWhitespace === true,
    snapToGrid: settings.snapToGrid === true, relationshipNames: settings.relationshipNames === true,
    fontSize: integer(settings.fontSize, FONT_SIZES.min, FONT_SIZES.max, defaultEditorSettings.fontSize),
    previewLimit: integer(settings.previewLimit, 1, 1_000_000, DEFAULT_PREVIEW_LIMIT),
  };
}

let settings: EditorSettings | null = null;
const settingsListeners = new Set<() => void>();

export function getEditorSettings(): EditorSettings {
  settings ??= sanitize(read<Partial<EditorSettings>>(SETTINGS_KEY));
  return settings;
}
export function updateEditorSettings(patch: Partial<EditorSettings>): void {
  settings = sanitize({ ...getEditorSettings(), ...patch });
  write(SETTINGS_KEY, settings);
  for (const listener of [...settingsListeners]) listener();
}
/** Forgets the in-memory copies so the next read comes from storage; for tests. */
export function reloadEditorSettings(): void { settings = null; queryHeight = undefined; }

/** Calls `listener` after each settings change, in subscription order; returns the unsubscribe function. */
export const subscribeEditorSettings = (listener: () => void) => { settingsListeners.add(listener); return () => { settingsListeners.delete(listener); }; };
export const useEditorSettings = (): EditorSettings => useSyncExternalStore(subscribeEditorSettings, getEditorSettings);

// --- height of the query above its results, shared by every SQL Editor tab ------------------------------------------

export const MIN_QUERY_HEIGHT = 120;
const QUERY_HEIGHT_KEY = 'endless.editor.queryHeight';
/** undefined: not read from storage yet; null: the default height. */
let queryHeight: number | null | undefined;
const queryHeightListeners = new Set<() => void>();

function getQueryHeight(): number | null {
  if (queryHeight === undefined) {
    const stored = read<unknown>(QUERY_HEIGHT_KEY);
    queryHeight = typeof stored === 'number' && Number.isFinite(stored) ? Math.max(MIN_QUERY_HEIGHT, Math.round(stored)) : null;
  }
  return queryHeight;
}
/** The height the user chose, in pixels, or null for the default; a small window may show less of it. */
export function setQueryHeight(height: number | null): void {
  queryHeight = height;
  if (height === null) remove(QUERY_HEIGHT_KEY);
  else write(QUERY_HEIGHT_KEY, height);
  for (const listener of [...queryHeightListeners]) listener();
}
const subscribeQueryHeight = (listener: () => void) => { queryHeightListeners.add(listener); return () => { queryHeightListeners.delete(listener); }; };
export const useQueryHeight = (): number | null => useSyncExternalStore(subscribeQueryHeight, getQueryHeight);

// --- query documents, per saved connection ------------------------------------------------------------------------

/**
 * A document saved for its connection: query text, or an unfinished table design (version 2). Designs hold structure only:
 * never a password, and nothing that would run by itself; restoring one only shows it.
 */
export type StoredDocument = { kind: 'query'; title: string; sql: string } | { kind: 'table'; title: string; design: TableDesign };
const documentsKey = (connectionId: string) => `endless.editor.documents:${connectionId}`;
const MAX_STORED_SQL = 1_000_000;
const MAX_STORED_DESIGN = 2_000_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
function isDesign(value: unknown): value is TableDesign {
  if (!isRecord(value) || !isRecord(value.target) || !isRecord(value.draft) || !isRecord(value.initial)) return false;
  return typeof value.target.schema === 'string' && typeof value.draft.name === 'string' && Array.isArray(value.draft.columns)
    && typeof value.insertionId === 'string';
}

export function loadDocuments(connectionId: string): StoredDocument[] {
  const value = read<{ version?: number; documents?: unknown }>(documentsKey(connectionId));
  if ((value?.version !== 1 && value?.version !== 2) || !Array.isArray(value.documents)) return [];
  const documents: StoredDocument[] = [];
  for (const item of value.documents.slice(0, 50)) {
    if (!isRecord(item) || typeof item.title !== 'string') continue;
    if (item.kind === 'table' && isDesign(item.design)) documents.push({ kind: 'table', title: item.title, design: item.design });
    else if ((item.kind === undefined || item.kind === 'query') && typeof item.sql === 'string') documents.push({ kind: 'query', title: item.title, sql: item.sql });
  }
  return documents;
}
export function saveDocuments(connectionId: string, documents: StoredDocument[]): void {
  const kept = documents.filter((document) => document.kind === 'query'
    ? document.sql.length <= MAX_STORED_SQL : JSON.stringify(document.design).length <= MAX_STORED_DESIGN);
  if (kept.every((document) => document.kind === 'query' && !document.sql.trim())) remove(documentsKey(connectionId));
  else write(documentsKey(connectionId), { version: 2, documents: kept });
}
export const forgetDocuments = (connectionId: string) => remove(documentsKey(connectionId));

// --- schema explorer, per saved connection ------------------------------------------------------------------------

const treeKey = (connectionId: string) => `endless.schemaTree:${connectionId}`;
export function loadExpandedNodes(connectionId: string): string[] {
  const value = read<{ version?: number; expanded?: unknown }>(treeKey(connectionId));
  return value?.version === 1 && Array.isArray(value.expanded) ? value.expanded.filter((key): key is string => typeof key === 'string').slice(0, 2000) : [];
}
export const saveExpandedNodes = (connectionId: string, expanded: Iterable<string>) => write(treeKey(connectionId), { version: 1, expanded: [...expanded] });

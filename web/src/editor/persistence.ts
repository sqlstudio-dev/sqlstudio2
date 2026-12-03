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

export interface EditorSettings {
  wordWrap: boolean;
  minimap: boolean;
  fontSize: number;
  showWhitespace: boolean;
  /** Row limit of Select Rows and table double clicks. */
  previewLimit: number;
}
export const defaultEditorSettings: EditorSettings = { wordWrap: false, minimap: false, fontSize: 13, showWhitespace: false, previewLimit: DEFAULT_PREVIEW_LIMIT };
export const FONT_SIZES = { min: 10, max: 24 } as const;
const SETTINGS_KEY = 'endless.editor.settings';

function sanitize(value: Partial<EditorSettings> | null): EditorSettings {
  const settings = { ...defaultEditorSettings, ...value };
  const integer = (number: unknown, min: number, max: number, fallback: number) =>
    typeof number === 'number' && Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
  return {
    wordWrap: settings.wordWrap === true, minimap: settings.minimap === true, showWhitespace: settings.showWhitespace === true,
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
/** Forgets the in-memory copy so the next read comes from storage; for tests. */
export function reloadEditorSettings(): void { settings = null; }

const subscribeSettings = (listener: () => void) => { settingsListeners.add(listener); return () => { settingsListeners.delete(listener); }; };
export const useEditorSettings = (): EditorSettings => useSyncExternalStore(subscribeSettings, getEditorSettings);

// --- query documents, per saved connection ------------------------------------------------------------------------

export interface StoredDocument { title: string; sql: string }
const documentsKey = (connectionId: string) => `endless.editor.documents:${connectionId}`;
const MAX_STORED_SQL = 1_000_000;

export function loadDocuments(connectionId: string): StoredDocument[] {
  const value = read<{ version?: number; documents?: unknown }>(documentsKey(connectionId));
  if (value?.version !== 1 || !Array.isArray(value.documents)) return [];
  return value.documents.filter((item): item is StoredDocument =>
    typeof item === 'object' && item !== null && typeof (item as StoredDocument).title === 'string' && typeof (item as StoredDocument).sql === 'string')
    .slice(0, 50);
}
export function saveDocuments(connectionId: string, documents: StoredDocument[]): void {
  const kept = documents.filter((document) => document.sql.length <= MAX_STORED_SQL);
  if (kept.every((document) => !document.sql.trim())) remove(documentsKey(connectionId));
  else write(documentsKey(connectionId), { version: 1, documents: kept });
}
export const forgetDocuments = (connectionId: string) => remove(documentsKey(connectionId));

// --- schema explorer, per saved connection ------------------------------------------------------------------------

const treeKey = (connectionId: string) => `endless.schemaTree:${connectionId}`;
export function loadExpandedNodes(connectionId: string): string[] {
  const value = read<{ version?: number; expanded?: unknown }>(treeKey(connectionId));
  return value?.version === 1 && Array.isArray(value.expanded) ? value.expanded.filter((key): key is string => typeof key === 'string').slice(0, 2000) : [];
}
export const saveExpandedNodes = (connectionId: string, expanded: Iterable<string>) => write(treeKey(connectionId), { version: 1, expanded: [...expanded] });

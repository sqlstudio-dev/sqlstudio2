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


import type { ModelDocument, OpenedModel } from '../models/modeling';

/** One open model: the edited document, the document as last saved (for dirty state and revision checks), and its file. */
export interface ModelTab {
  editRevision: number;
  key: string;
  path: string;
  document: ModelDocument;
  saved: ModelDocument;
  /** Autosaved changes newer than the file, offered once when the model opens. */
  recovery: OpenedModel['recovery'];
  /** Earlier documents, most recent last (undo), and undone ones, next first (redo). */
  past: ModelDocument[];
  future: ModelDocument[];
  /** The group of the last edit: further edits of the same group (typing in one field) join it instead of adding a step. */
  group: string | null;
}

/** Undo steps kept per model. */
export const HISTORY_LIMIT = 100;

/** The Modeling workspace: its open models and which one is shown; `null` shows the models home. */
export interface ModelingState { tabs: ModelTab[]; activeKey: string | null }

export type ModelingAction =
  | { type: 'MODEL_OPENED'; key: string; opened: OpenedModel }
  | { type: 'MODEL_ACTIVATED'; key: string | null }
  | { type: 'MODEL_CLOSED'; key: string }
  /** An edit. Consecutive edits with the same `group` form one undo step; each drag or command is its own. */
  | { type: 'MODEL_EDITED'; key: string; document: ModelDocument; group?: string }
  | { type: 'MODEL_UNDONE'; key: string }
  | { type: 'MODEL_REDONE'; key: string }
  /** Saved (or saved as `path`): the saved document becomes the baseline. */
  | { type: 'MODEL_SAVED'; key: string; path: string; document: ModelDocument; submitted: ModelDocument }
  /** The recovery offer was answered: restore it as unsaved changes, or drop it. */
  | { type: 'RECOVERY_RESOLVED'; key: string; restore: boolean }
  /** Another model's file moved (renamed from the home): open tabs follow it. */
  | { type: 'MODEL_FILE_MOVED'; from: string; to: string };

export const initialModelingState: ModelingState = { tabs: [], activeKey: null };

export const isModelDirty = (tab: ModelTab) => tab.document !== tab.saved && JSON.stringify(tab.document) !== JSON.stringify(tab.saved);

const samePath = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function modelingReducer(state: ModelingState, action: ModelingAction): ModelingState {
  switch (action.type) {
    case 'MODEL_OPENED': {
      // A model open in a tab is shown again rather than opened twice, so two tabs never edit one file.
      const open = state.tabs.find((tab) => samePath(tab.path, action.opened.path));
      if (open) return { ...state, activeKey: open.key };
      const { path, document, recovery } = action.opened;
      return { tabs: [...state.tabs, { key: action.key, path, document, saved: document, recovery, past: [], future: [], group: null, editRevision: 0 }], activeKey: action.key };
    }
    case 'MODEL_ACTIVATED':
      return action.key === state.activeKey || (action.key !== null && !state.tabs.some((tab) => tab.key === action.key))
        ? state : { ...state, activeKey: action.key };
    case 'MODEL_CLOSED': {
      const index = state.tabs.findIndex((tab) => tab.key === action.key);
      if (index < 0) return state;
      const tabs = state.tabs.filter((tab) => tab.key !== action.key);
      const activeKey = state.activeKey !== action.key ? state.activeKey : (tabs[index] ?? tabs[index - 1])?.key ?? null;
      return { tabs, activeKey };
    }
    case 'MODEL_EDITED':
      return update(state, action.key, (tab) => {
        if (tab.document === action.document) return tab;
        if (action.group && action.group === tab.group) return { ...tab, document: action.document, future: [] };
        return { ...tab, document: action.document, past: [...tab.past, tab.document].slice(-HISTORY_LIMIT), future: [], group: action.group ?? null };
      });
    case 'MODEL_UNDONE':
      return update(state, action.key, (tab) => !tab.past.length ? tab
        : { ...tab, document: tab.past.at(-1)!, past: tab.past.slice(0, -1), future: [tab.document, ...tab.future], group: null });
    case 'MODEL_REDONE':
      return update(state, action.key, (tab) => !tab.future.length ? tab
        : { ...tab, document: tab.future[0], past: [...tab.past, tab.document].slice(-HISTORY_LIMIT), future: tab.future.slice(1), group: null });
    case 'MODEL_SAVED':
      return update(state, action.key, (tab) => {
        const cameras = new Map(action.document.diagrams.map(diagram => [diagram.id, diagram.viewport]));
        const rebase = (snapshot: ModelDocument): ModelDocument => snapshot === action.submitted ? action.document : {
          ...snapshot, model: { ...snapshot.model, revision: action.document.model.revision, modifiedAt: action.document.model.modifiedAt },
          diagrams: snapshot.diagrams.map(diagram => ({ ...diagram, viewport: cameras.get(diagram.id) ?? diagram.viewport })),
        };
        return { ...tab, path: action.path, document: rebase(tab.document), saved: action.document, recovery: null,
          past: tab.past.map(rebase), future: tab.future.map(rebase), group: null };
      });
    case 'RECOVERY_RESOLVED':
      return update(state, action.key, (tab) => !tab.recovery ? tab : action.restore
        ? { ...tab, recovery: null, document: tab.recovery.document, past: [...tab.past, tab.document].slice(-HISTORY_LIMIT), future: [], group: null }
        : { ...tab, recovery: null });
    case 'MODEL_FILE_MOVED':
      return { ...state, tabs: state.tabs.map((tab) => samePath(tab.path, action.from) ? { ...tab, path: action.to } : tab) };
    default: return assertNever(action);
  }
}

function update(state: ModelingState, key: string, change: (tab: ModelTab) => ModelTab): ModelingState {
  let changed = false;
  const tabs = state.tabs.map((tab) => {
    if (tab.key !== key) return tab;
    const next = change(tab);
    changed = changed || next !== tab;
    if (next.document !== tab.document) return { ...next, editRevision: tab.editRevision + 1 };
    return next;
  });
  return changed ? { ...state, tabs } : state;
}

function assertNever(action: never): never {
  throw new Error(`Unhandled modeling action: ${JSON.stringify(action)}`);
}

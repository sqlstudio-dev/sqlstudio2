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
  key: string;
  path: string;
  document: ModelDocument;
  saved: ModelDocument;
  /** Autosaved changes newer than the file, offered once when the model opens. */
  recovery: OpenedModel['recovery'];
}

/** The Modeling workspace: its open models and which one is shown; `null` shows the models home. */
export interface ModelingState { tabs: ModelTab[]; activeKey: string | null }

export type ModelingAction =
  | { type: 'MODEL_OPENED'; key: string; opened: OpenedModel }
  | { type: 'MODEL_ACTIVATED'; key: string | null }
  | { type: 'MODEL_CLOSED'; key: string }
  | { type: 'MODEL_EDITED'; key: string; document: ModelDocument }
  /** Saved (or saved as `path`): the saved document becomes the baseline. */
  | { type: 'MODEL_SAVED'; key: string; path: string; document: ModelDocument }
  /** The recovery offer was answered: restore it as unsaved changes, or drop it. */
  | { type: 'RECOVERY_RESOLVED'; key: string; restore: boolean }
  /** Another model's file moved (renamed from the home): open tabs follow it. */
  | { type: 'MODEL_FILE_MOVED'; from: string; to: string };

export const initialModelingState: ModelingState = { tabs: [], activeKey: null };

export const isModelDirty = (tab: ModelTab) => JSON.stringify(tab.document) !== JSON.stringify(tab.saved);

const samePath = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function modelingReducer(state: ModelingState, action: ModelingAction): ModelingState {
  switch (action.type) {
    case 'MODEL_OPENED': {
      // A model open in a tab is shown again rather than opened twice, so two tabs never edit one file.
      const open = state.tabs.find((tab) => samePath(tab.path, action.opened.path));
      if (open) return { ...state, activeKey: open.key };
      const { path, document, recovery } = action.opened;
      return { tabs: [...state.tabs, { key: action.key, path, document, saved: document, recovery }], activeKey: action.key };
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
      return update(state, action.key, (tab) => tab.document === action.document ? tab : { ...tab, document: action.document });
    case 'MODEL_SAVED':
      return update(state, action.key, (tab) => ({ ...tab, path: action.path, document: action.document, saved: action.document, recovery: null }));
    case 'RECOVERY_RESOLVED':
      return update(state, action.key, (tab) => !tab.recovery ? tab
        : { ...tab, recovery: null, document: action.restore ? tab.recovery.document : tab.document });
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
    return next;
  });
  return changed ? { ...state, tabs } : state;
}

function assertNever(action: never): never {
  throw new Error(`Unhandled modeling action: ${JSON.stringify(action)}`);
}

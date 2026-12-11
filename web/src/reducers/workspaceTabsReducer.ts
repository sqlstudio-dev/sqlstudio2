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

import type { WorkspaceId, WorkspaceTab } from '../models/workspace';

/**
 * Open workspace tabs and which one is shown; `activeId` null shows the Connections management page. Holds no SQL,
 * results or sessions: those belong to each tab's SqlWorkspaceSession.
 */
export interface WorkspaceTabsState {
  tabs: WorkspaceTab[];
  activeId: WorkspaceId | null;
}

export type WorkspaceTabsAction =
  | { type: 'WORKSPACE_OPENED'; tab: WorkspaceTab }
  | { type: 'WORKSPACE_ACTIVATED'; id: WorkspaceId }
  | { type: 'MANAGEMENT_SHOWN' }
  | { type: 'WORKSPACE_CLOSED'; id: WorkspaceId }
  | { type: 'PROFILE_REMOVED'; connectionId: string };

export const initialWorkspaceTabsState: WorkspaceTabsState = { tabs: [], activeId: null };

export function workspaceTabsReducer(state: WorkspaceTabsState, action: WorkspaceTabsAction): WorkspaceTabsState {
  switch (action.type) {
    case 'WORKSPACE_OPENED':
      if (state.tabs.some((tab) => tab.id === action.tab.id)) return state;
      return { tabs: [...state.tabs, action.tab], activeId: action.tab.id };
    case 'WORKSPACE_ACTIVATED':
      return state.activeId === action.id || !state.tabs.some((tab) => tab.id === action.id) ? state : { ...state, activeId: action.id };
    case 'MANAGEMENT_SHOWN':
      return state.activeId === null ? state : { ...state, activeId: null };
    case 'WORKSPACE_CLOSED': {
      const index = state.tabs.findIndex((tab) => tab.id === action.id);
      if (index < 0) return state;
      const tabs = state.tabs.filter((tab) => tab.id !== action.id);
      // Closing the shown tab shows its right neighbour, else its left one, else the management page.
      const activeId = state.activeId !== action.id ? state.activeId : (tabs[index] ?? tabs[index - 1])?.id ?? null;
      return { tabs, activeId };
    }
    case 'PROFILE_REMOVED':
      if (!state.tabs.some((tab) => tab.connectionId === action.connectionId && !tab.profileRemoved)) return state;
      return { ...state, tabs: state.tabs.map((tab) => tab.connectionId === action.connectionId ? { ...tab, profileRemoved: true } : tab) };
    default: return assertNever(action);
  }
}

function assertNever(action: never): never {
  throw new Error(`Unhandled action: ${JSON.stringify(action)}`);
}

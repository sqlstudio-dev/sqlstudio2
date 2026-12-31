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

import { useContext, useMemo, useSyncExternalStore } from 'react';
import { SqlWorkspaceContext, WorkspaceActionsContext, WorkspaceTabsContext, type SqlWorkspace, type WorkspaceActions } from '../context/WorkspacesContext';
import type { WorkspaceTabsState } from '../reducers/workspaceTabsReducer';
import type { SqlWorkspaceSession } from '../workspaces/SqlWorkspaceSession';

export function useWorkspaceTabs(): WorkspaceTabsState {
  const context = useContext(WorkspaceTabsContext);
  if (!context) throw new Error('useWorkspaceTabs must be used within WorkspacesProvider.');
  return context;
}

export function useWorkspaceActions(): WorkspaceActions {
  const context = useContext(WorkspaceActionsContext);
  if (!context) throw new Error('useWorkspaceActions must be used within WorkspacesProvider.');
  return context;
}

/** Reads one tab's session; only components of that tab re-render when it changes. */
export function useSessionWorkspace(session: SqlWorkspaceSession, profileRemoved: boolean): SqlWorkspace {
  const state = useSyncExternalStore(session.subscribe, session.getState);
  return useMemo(() => ({
    state, profileRemoved, metadata: session.metadata, retry: session.start, execute: session.execute, run: session.run, cancel: session.cancel,
    useSchema: session.useSchema, setSql: session.setSql, clearExecutions: session.clearExecutions, openDocument: session.openDocument,
    activateDocument: session.activateDocument, closeDocument: session.closeDocument, openTableDesign: session.openTableDesign,
    changeDesign: session.changeDesign, designer: session.designer, setSelection: session.setSelection, selectionOf: session.selectionOf, attachEditor: session.attachEditor,
    takeEditorMemory: session.takeEditorMemory, keepEditorState: session.keepEditorState,
    replaceText: session.replaceText, revisionOf: session.revisionOf, showsUnaskedSql: session.showsUnaskedSql,
    stepPromptEdit: session.stepPromptEdit, setDocumentsHidden: session.setDocumentsHidden,
  }), [state, profileRemoved, session]);
}

/** The workspace of the tab this component is rendered in. */
export function useSqlWorkspace(): SqlWorkspace {
  const context = useContext(SqlWorkspaceContext);
  if (!context) throw new Error('useSqlWorkspace must be used inside a workspace tab (SqlWorkspaceContext).');
  return context;
}

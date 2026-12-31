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

import { createContext, useEffect, useMemo, useReducer, useRef, type ReactNode } from 'react';
import { useConnections } from '../hooks/useConnections';
import type { ConnectionProfile } from '../models/sql';
import { newWorkspaceId, type WorkspaceId, type WorkspaceTool } from '../models/workspace';
import { forgetDocuments, loadDocuments, saveDocuments, type StoredDocument } from '../editor/persistence';
import type { SqlWorkspaceState } from '../reducers/sqlWorkspaceReducer';
import type { SchemaMetadataStore } from '../schema/SchemaMetadataStore';
import { initialWorkspaceTabsState, workspaceTabsReducer, type WorkspaceTabsState } from '../reducers/workspaceTabsReducer';
import type { TableDesignerCatalog } from '../tableDesigner/catalog';
import type { TableDesignAction } from '../tableDesigner/design';
import type { TableDraft } from '../models/tableDesigner';
import { SqlWorkspaceSession, type RunOutcome, type RunRequest } from '../workspaces/SqlWorkspaceSession';

export interface WorkspaceActions {
  /** Opens a new tab with its own session and shows it. The password stays inside that tab's session. */
  open: (tool: WorkspaceTool, connection: ConnectionProfile, password: string) => WorkspaceId;
  /** Closes a tab: ends its session and discards its SQL and results. Other tabs are not affected. */
  close: (id: WorkspaceId) => void;
  activate: (id: WorkspaceId) => void;
  showManagement: () => void;
  /** Marks tabs whose saved profile was deleted; they stay open with their sessions. */
  profileRemoved: (connectionId: string) => void;
  session: (id: WorkspaceId) => SqlWorkspaceSession | undefined;
}

/** What a tool component sees of its own workspace. */
export interface SqlWorkspace {
  state: SqlWorkspaceState;
  profileRemoved: boolean;
  /** This session's schema metadata (SQL Editor only). */
  metadata: SchemaMetadataStore | null;
  retry: () => void;
  /** Runs the active document's whole text as one statement (Endless Console). */
  execute: () => Promise<void>;
  /** Resolves with how many statements completed, so callers can tell a full success from a partial one. */
  run: (request: RunRequest) => Promise<RunOutcome>;
  cancel: () => Promise<void>;
  useSchema: (schema: string) => Promise<string | null>;
  setSql: (sql: string, documentId?: string) => void;
  setSelection: SqlWorkspaceSession['setSelection'];
  selectionOf: SqlWorkspaceSession['selectionOf'];
  attachEditor: SqlWorkspaceSession['attachEditor'];
  takeEditorMemory: SqlWorkspaceSession['takeEditorMemory'];
  keepEditorState: SqlWorkspaceSession['keepEditorState'];
  replaceText: SqlWorkspaceSession['replaceText'];
  revisionOf: SqlWorkspaceSession['revisionOf'];
  showsUnaskedSql: SqlWorkspaceSession['showsUnaskedSql'];
  stepPromptEdit: SqlWorkspaceSession['stepPromptEdit'];
  setDocumentsHidden: SqlWorkspaceSession['setDocumentsHidden'];
  clearExecutions: (documentId?: string) => void;
  openDocument: (sql?: string, title?: string) => string;
  activateDocument: (documentId: string) => void;
  closeDocument: (documentId: string) => void;
  /** Opens a table design for `schema` and shows it: a new table, or `definition` (an existing table) to alter. */
  openTableDesign: (schema: string, definition?: TableDraft) => string;
  changeDesign: (documentId: string, action: TableDesignAction) => void;
  /** The session's table designer capabilities, read once per session (null in the console). */
  designer: TableDesignerCatalog | null;
}

export const WorkspaceTabsContext = createContext<WorkspaceTabsState | null>(null);
export const WorkspaceActionsContext = createContext<WorkspaceActions | null>(null);
/** The workspace of the tab being rendered, so shared result components work in either tool. */
export const SqlWorkspaceContext = createContext<SqlWorkspace | null>(null);

/** Saves a SQL Editor's documents shortly after they change; returns a function that flushes and stops. */
function persistDocuments(session: SqlWorkspaceSession, connectionId: string): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let documents = session.getState().documents;
  // Query text and unfinished table designs are saved; a design whose table was created is finished.
  const save = () => {
    timer = undefined;
    saveDocuments(connectionId, documents.flatMap((document): StoredDocument[] => document.kind === 'query'
      ? [{ kind: 'query', title: document.title, sql: document.sql }]
      : document.design.created ? [] : [{ kind: 'table', title: document.title, design: document.design }]));
  };
  const unsubscribe = session.subscribe(() => {
    const next = session.getState().documents;
    if (next === documents) return;
    documents = next;
    clearTimeout(timer);
    timer = setTimeout(save, 400);
  });
  return () => { unsubscribe(); if (timer !== undefined) { clearTimeout(timer); save(); } };
}

/** Owns the open tabs and their sessions, above every view, so navigation never closes a session. */
export function WorkspacesProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(workspaceTabsReducer, initialWorkspaceTabsState);
  const sessions = useRef(new Map<WorkspaceId, SqlWorkspaceSession>());
  // The SQL Editor tab that restores and saves a connection's documents: the first one opened for it. Others start empty,
  // so two tabs on one profile never overwrite each other's text.
  const documentOwners = useRef(new Map<string, { id: WorkspaceId; stop: () => void }>());
  const disposal = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const { markUsed } = useConnections();

  const actions = useMemo<WorkspaceActions>(() => ({
    open: (tool, connection, password) => {
      const id = newWorkspaceId();
      const owner = tool === 'sql-editor' && !documentOwners.current.has(connection.id);
      // Only the SQL Editor keeps schema metadata and table designs; the console and key browser need the session alone.
      const session = new SqlWorkspaceSession(tool === 'sql-editor' ? 'editor' : 'notebook', connection, password, markUsed,
        owner ? loadDocuments(connection.id) : []);
      sessions.current.set(id, session);
      if (owner) documentOwners.current.set(connection.id, { id, stop: persistDocuments(session, connection.id) });
      dispatch({ type: 'WORKSPACE_OPENED', tab: { id, tool, connectionId: connection.id, connection, profileRemoved: false } });
      session.start();
      return id;
    },
    close: (id) => {
      sessions.current.get(id)?.dispose();
      sessions.current.delete(id);
      // Closing a tab discards its SQL (the user confirmed that), including the saved copy it owned.
      for (const [connectionId, owner] of documentOwners.current) {
        if (owner.id !== id) continue;
        owner.stop();
        forgetDocuments(connectionId);
        documentOwners.current.delete(connectionId);
      }
      dispatch({ type: 'WORKSPACE_CLOSED', id });
    },
    activate: (id) => dispatch({ type: 'WORKSPACE_ACTIVATED', id }),
    showManagement: () => dispatch({ type: 'MANAGEMENT_SHOWN' }),
    profileRemoved: (connectionId) => dispatch({ type: 'PROFILE_REMOVED', connectionId }),
    session: (id) => sessions.current.get(id),
  }), [markUsed]);

  useEffect(() => {
    clearTimeout(disposal.current);
    const disposeAll = () => {
      // Saved documents outlive the page: flush them, but do not forget them.
      for (const owner of documentOwners.current.values()) owner.stop();
      documentOwners.current.clear();
      for (const session of sessions.current.values()) session.dispose();
    };
    window.addEventListener('pagehide', disposeAll);
    return () => {
      window.removeEventListener('pagehide', disposeAll);
      // StrictMode replays effects immediately; only a real unmount gets to close the sessions.
      disposal.current = setTimeout(disposeAll, 0);
    };
  }, []);

  return <WorkspaceActionsContext.Provider value={actions}>
    <WorkspaceTabsContext.Provider value={state}>{children}</WorkspaceTabsContext.Provider>
  </WorkspaceActionsContext.Provider>;
}

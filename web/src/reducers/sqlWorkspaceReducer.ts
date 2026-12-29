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

import type { ConnectionProfile, SqlExecution, SqlSession } from '../models/sql';
import { designTitle, isDirty, tableDesignReducer, type TableDesign, type TableDesignAction } from '../tableDesigner/design';

/**
 * How a workspace treats submitted SQL. A notebook (Endless Console) has one document that appends each run to its
 * history and clears the prompt; an editor (SQL Editor) has query documents that keep their text and show the latest run.
 */
export type SqlWorkspaceKind = 'notebook' | 'editor';
export type SessionStatus = 'idle' | 'connecting' | 'ready' | 'error';

interface DocumentBase { id: string; title: string; executions: SqlExecution[] }
/** A query document: its SQL text and the runs shown for it. */
export interface QueryDocument extends DocumentBase { kind: 'query'; sql: string; editRevision: number }
/** A Create Table design; its runs are the statements that created the table. */
export interface TableDesignDocument extends DocumentBase { kind: 'table'; design: TableDesign }
/** A document of a workspace. All documents of a workspace share its session. */
export type SqlDocument = QueryDocument | TableDesignDocument;

/** One tool's connection, database session, documents and results. Never holds the password. */
export interface SqlWorkspaceState {
  kind: SqlWorkspaceKind;
  connection: ConnectionProfile | null;
  session: SqlSession | null; sessionStatus: SessionStatus; sessionError: string | null;
  documents: SqlDocument[]; activeDocumentId: string;
  /** The session's default schema as far as this workspace knows: the profile's, then whatever USE set. */
  defaultSchema: string | null;
  schemaUnknown: boolean;
}

export type SqlWorkspaceAction =
  | { type: 'WORKSPACE_OPENED'; connection: ConnectionProfile; documents: SqlDocument[] }
  | { type: 'SESSION_CREATE_REQUEST' }
  | { type: 'SESSION_CREATE_SUCCESS'; session: SqlSession }
  | { type: 'SESSION_CREATE_FAILURE'; message: string }
  /** `activate: false` adds it without showing it. */
  | { type: 'DOCUMENT_OPENED'; document: SqlDocument; activate?: boolean }
  | { type: 'DOCUMENT_ACTIVATED'; documentId: string }
  /** `replacement` becomes the only document when the last one closes, so an editor always has one. */
  | { type: 'DOCUMENT_CLOSED'; documentId: string; replacement: SqlDocument }
  | { type: 'SQL_INPUT_CHANGED'; documentId: string; sql: string }
  | { type: 'TABLE_DESIGN_CHANGED'; documentId: string; action: TableDesignAction }
  | { type: 'EXECUTE_SQL_REQUEST'; documentId: string; execution: SqlExecution }
  | { type: 'EXECUTE_SQL_SUCCESS' | 'EXECUTE_SQL_FAILURE'; documentId: string; id: string; execution: SqlExecution }
  | { type: 'CLEAR_EXECUTIONS'; documentId: string }
  | { type: 'DEFAULT_SCHEMA_CHANGED'; schema: string | null | undefined };

export const emptyDocument = (id: string, title: string, sql = ''): QueryDocument => ({ kind: 'query', id, title, sql, editRevision: 0, executions: [] });
export const tableDesignDocument = (id: string, design: TableDesign): TableDesignDocument =>
  ({ kind: 'table', id, title: designTitle(design), design, executions: [] });

export const initialSqlWorkspaceState = (kind: SqlWorkspaceKind): SqlWorkspaceState => ({
  kind, connection: null, session: null, sessionStatus: 'idle', sessionError: null,
  documents: [emptyDocument('document', kind === 'notebook' ? 'Notebook' : 'Query 1')], activeDocumentId: 'document', defaultSchema: null, schemaUnknown: false,
});

export const activeDocument = (state: SqlWorkspaceState): SqlDocument =>
  state.documents.find((document) => document.id === state.activeDocumentId) ?? state.documents[0];
/** The query document the SQL editor shows: the active one, else the first; null when only designs are open. */
export const activeQueryDocument = (state: SqlWorkspaceState): QueryDocument | null => {
  const active = activeDocument(state);
  return active.kind === 'query' ? active : state.documents.find((document): document is QueryDocument => document.kind === 'query') ?? null;
};
/** Closing this document would lose work: query text, or a design changed since it opened. */
export const hasUnsavedWork = (document: SqlDocument) => document.kind === 'query' ? Boolean(document.sql.trim()) : isDirty(document.design);
/** A query is running somewhere in the workspace: its session runs one statement at a time. */
export const isBusy = (state: SqlWorkspaceState) => state.documents.some((document) => document.executions.some((item) => item.status === 'pending'));

function updateDocument(state: SqlWorkspaceState, documentId: string, update: (document: SqlDocument) => SqlDocument): SqlWorkspaceState {
  let changed = false;
  const documents = state.documents.map((document) => {
    if (document.id !== documentId) return document;
    const next = update(document);
    changed = changed || next !== document;
    if (document.kind === 'query' && next.kind === 'query' && next.sql !== document.sql)
      return { ...next, editRevision: document.editRevision + 1 };
    return next;
  });
  return changed ? { ...state, documents } : state;
}

export function sqlWorkspaceReducer(state: SqlWorkspaceState, action: SqlWorkspaceAction): SqlWorkspaceState {
  switch (action.type) {
    case 'WORKSPACE_OPENED': {
      const documents = action.documents.length ? action.documents : initialSqlWorkspaceState(state.kind).documents;
      return { ...initialSqlWorkspaceState(state.kind), connection: action.connection, sessionStatus: 'connecting',
        documents, activeDocumentId: documents[0].id, defaultSchema: action.connection.database || null };
    }
    case 'SESSION_CREATE_REQUEST':
      return state.connection ? { ...state, sessionStatus: 'connecting', sessionError: null } : state;
    case 'SESSION_CREATE_SUCCESS':
      // A session for a connection this workspace no longer shows is stale.
      if (state.connection?.id !== action.session.connectionId) return state;
      return { ...state, session: action.session, sessionStatus: 'ready', sessionError: null,
        defaultSchema: action.session.database || state.connection.database || null, schemaUnknown: false };
    case 'SESSION_CREATE_FAILURE':
      return state.connection ? { ...state, sessionStatus: 'error', sessionError: action.message } : state;
    case 'DOCUMENT_OPENED':
      if (state.documents.some((document) => document.id === action.document.id)) return state;
      return { ...state, documents: [...state.documents, action.document],
        activeDocumentId: action.activate === false ? state.activeDocumentId : action.document.id };
    case 'DOCUMENT_ACTIVATED':
      return state.activeDocumentId === action.documentId || !state.documents.some((document) => document.id === action.documentId)
        ? state : { ...state, activeDocumentId: action.documentId };
    case 'DOCUMENT_CLOSED': {
      const index = state.documents.findIndex((document) => document.id === action.documentId);
      const closing = state.documents[index];
      // A document whose query is still running stays open: its answer has nowhere else to go.
      if (!closing || closing.executions.some((item) => item.status === 'pending')) return state;
      const documents = state.documents.filter((document) => document.id !== action.documentId);
      if (!documents.length) return { ...state, documents: [action.replacement], activeDocumentId: action.replacement.id };
      const activeDocumentId = state.activeDocumentId !== action.documentId ? state.activeDocumentId : (documents[index] ?? documents[index - 1]).id;
      return { ...state, documents, activeDocumentId };
    }
    case 'SQL_INPUT_CHANGED':
      return updateDocument(state, action.documentId, (document) =>
        document.kind !== 'query' || document.sql === action.sql ? document : { ...document, sql: action.sql });
    case 'TABLE_DESIGN_CHANGED':
      return updateDocument(state, action.documentId, (document) => {
        if (document.kind !== 'table') return document;
        const design = tableDesignReducer(document.design, action.action);
        return design === document.design ? document : { ...document, design, title: designTitle(design) };
      });
    case 'EXECUTE_SQL_REQUEST':
      return updateDocument(state, action.documentId, (document) => state.kind === 'notebook' && document.kind === 'query'
        ? { ...document, sql: '', executions: [...document.executions, action.execution] }
        : { ...document, executions: [action.execution] });
    case 'EXECUTE_SQL_SUCCESS':
    case 'EXECUTE_SQL_FAILURE':
      return updateDocument(state, action.documentId, (document) => document.executions.some((item) => item.id === action.id)
        ? { ...document, executions: document.executions.map((item) => item.id === action.id ? action.execution : item) } : document);
    case 'CLEAR_EXECUTIONS':
      return updateDocument(state, action.documentId, (document) => document.executions.some((item) => item.status === 'pending')
        ? document : { ...document, executions: [], ...(state.kind === 'notebook' && document.kind === 'query' ? { sql: '' } : {}) });
    case 'DEFAULT_SCHEMA_CHANGED':
      return !state.schemaUnknown && state.defaultSchema === action.schema ? state
        : { ...state, defaultSchema: action.schema ?? null, schemaUnknown: action.schema === undefined };
    default: return assertNever(action);
  }
}

function assertNever(action: never): never {
  throw new Error(`Unhandled action: ${JSON.stringify(action)}`);
}

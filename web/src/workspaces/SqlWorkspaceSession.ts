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
  activeDocument, activeQueryDocument, emptyDocument, initialSqlWorkspaceState, isBusy, sqlWorkspaceReducer, tableDesignDocument,
  type QueryDocument, type SqlDocument, type SqlWorkspaceAction, type SqlWorkspaceKind, type SqlWorkspaceState,
} from '../reducers/sqlWorkspaceReducer';
import { SchemaMetadataStore } from '../schema/SchemaMetadataStore';
import { useSchemaSql } from '../sql/identifiers';
import { TableDesignerCatalog } from '../tableDesigner/catalog';
import { alterTableDesign, newTableDesign, type TableDesignAction } from '../tableDesigner/design';
import type { StoredDocument } from '../editor/persistence';
import type { TableDraft } from '../models/tableDesigner';

/** What to run: statements sent in order, shown as `sql` in the document's results. */
export interface RunRequest { documentId?: string; statements: string[]; sql: string }
/** How a run ended: `completed` of `total` statements succeeded; a run that never started completes none. */
export interface RunOutcome { completed: number; total: number }

/** A selected name, null for unrelated SQL, or undefined when the session may have switched to an unknown schema. */
export function schemaSelectedBy(statement: string): string | null | undefined {
  // Only skip trivia between tokens. Comment markers inside a quoted name belong to the name.
  const trivia = /(?:[ \t\r\n\f\v]+|(?:#|--(?=\s))[^\r\n]*|\/\*(?!M?!)[\s\S]*?\*\/)*/iy;
  const skip = (offset: number) => {
    trivia.lastIndex = offset;
    trivia.exec(statement);
    return trivia.lastIndex;
  };
  const start = skip(0);
  if (/^\/\*M?!/i.test(statement.slice(start))) return /\bUSE\b/i.test(statement.slice(start)) ? undefined : null;
  if (!/^USE(?![\w$\u0080-\uFFFF])/i.test(statement.slice(start))) return null;
  const from = skip(start + 3);
  const match = /^(?:`((?:[^`]|``)+)`|([\w$\u0080-\uFFFF]+))/.exec(statement.slice(from));
  if (!match) return undefined;
  let end = skip(from + match[0].length);
  if (statement[end] === ';') end = skip(end + 1);
  if (end !== statement.length) return undefined;
  return match[1]?.replaceAll('``', '`') ?? match[2];
}

export interface TextRange { from: number; to: number }
/**
 * The changed text becomes the selection, from `selectFrom` if given, unless `selection` says what is selected afterwards, or
 * `keepSelection`: the user is not taken to the change. That is what they have selected afterwards, and nothing scrolls.
 * `unasked`: the assistant's SQL, without `focus`: see `showsUnaskedSql`.
 */
export interface EditorChangeOptions { focus?: boolean; unasked?: boolean; selectFrom?: number; selection?: TextRange; keepSelection?: TextRange }
type EditorChange = (documentId: string, from: number, to: number, text: string, options: EditorChangeOptions) => boolean;
export interface TextAndSelection { text: string; selection: TextRange }
/** What an editor needs to show a document as it was left, with everything that happened to it since. */
export interface EditorMemory {
  /** The state an editor kept for the document when it went away, in the editor's own form; undefined when there is none. */
  saved: unknown;
  /** The document before each replacement made while no editor showed it, oldest first. */
  missed: readonly TextAndSelection[];
  selection: TextRange;
}

/** The one line break of every query text, as the editor and the browser's text fields use it. */
export const lines = (text: string) => text.replace(/\r\n?/g, '\n');

/** Where `range` of `before` is in `after`: moved with its text when that did not change, else a caret where the change starts. */
function movedRange({ from, to }: TextRange, before: string, after: string): TextRange {
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) head += 1;
  let tail = 0;
  while (tail < shorter - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  if (to <= head) return { from, to };
  const shift = after.length - before.length;
  return from >= before.length - tail ? { from: from + shift, to: to + shift } : { from: Math.min(from, head), to: Math.min(from, head) };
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
  /** Table designer capabilities of this session; null in the console. */
  readonly designer: TableDesignerCatalog | null;

  constructor(kind: SqlWorkspaceKind, connection: ConnectionProfile, password: string, onSessionOpened: (connectionId: string) => void,
    documents: StoredDocument[] = []) {
    this.#connection = connection;
    this.#password = password;
    this.#onSessionOpened = onSessionOpened;
    this.metadata = kind === 'editor' ? new SchemaMetadataStore() : null;
    this.designer = kind === 'editor' ? new TableDesignerCatalog() : null;
    // Restored designs only reappear: nothing runs, and an altered table is checked against the server before applying.
    const restored: SqlDocument[] = documents.map((document) => document.kind === 'table'
      ? tableDesignDocument(crypto.randomUUID(), { ...document.design, restored: document.design.original !== null,
        target: { ...document.design.target, connectionId: connection.id, connectionName: connection.name } })
      : emptyDocument(crypto.randomUUID(), document.title, lines(document.sql)));
    const queries = restored.filter((document) => document.kind === 'query');
    this.#documentNumber = Math.max(queries.length, ...queries.map((document) => Number(/^Query (\d+)$/.exec(document.title)?.[1] ?? 0)));
    this.#state = sqlWorkspaceReducer(initialSqlWorkspaceState(kind), { type: 'WORKSPACE_OPENED', connection, documents: restored });
    if (!restored.length) this.#documentNumber = 1;
  }

  get disposed(): boolean { return this.#disposed; }

  // Always what the user sees, or will see: the editor that shows a document reports every change, and a document that is
  // not shown gets its selection back from here.
  readonly #selections = new Map<string, TextRange>();
  readonly setSelection = (id: string, range: TextRange): void => {
    this.#selections.set(id, { from: range.from, to: range.to });
  };

  /** The selection of a query document; a caret has `from === to`. */
  readonly selectionOf = (id: string): TextRange => this.#selections.get(id) ?? { from: 0, to: 0 };

  // Editors showing this workspace's documents. A change made through one joins that document's undo history.
  readonly #editors = new Set<EditorChange>();
  /** Registers an editor that can apply a range change to the document it shows; returns its removal. */
  readonly attachEditor = (apply: EditorChange): (() => void) => {
    this.#editors.add(apply);
    return () => { this.#editors.delete(apply); };
  };

  // The console's controlled textarea has no native undo for programmatic replacements.
  // Keep the draft and up to 50 replacements across tab switches, including edits made while hidden.
  #promptEdits: string[] = [];
  #promptIndex = 0;

  /** Leave typing to native undo until the prompt is back at a replacement boundary. */
  readonly stepPromptEdit = (direction: 'undo' | 'redo'): string | undefined => {
    const current = activeQueryDocument(this.#state);
    if (this.#disposed || !current || current.sql !== this.#promptEdits[this.#promptIndex]) return;
    const index = this.#promptIndex + (direction === 'undo' ? -1 : 1);
    if (index < 0 || index >= this.#promptEdits.length) return;
    this.#promptIndex = index;
    return this.#promptEdits[index];
  };

  // For each query document: its text and selection before every replacement made while no editor showed it, oldest first.
  readonly #missedEdits = new Map<string, TextAndSelection[]>();
  // The editor states of documents no editor holds, so that undo history survives showing another workspace or page.
  readonly #editorStates = new Map<string, unknown>();
  /** An editor that goes away leaves the state of its documents here. */
  readonly keepEditorState = (documentId: string, state: unknown): void => {
    if (!this.#disposed && this.#state.documents.some(item => item.id === documentId)) this.#editorStates.set(documentId, state);
  };
  /** Hands over what the editor that shows the document now has to catch up with. Kept state and missed edits only once. */
  readonly takeEditorMemory = (documentId: string): EditorMemory => {
    const memory = { saved: this.#editorStates.get(documentId), missed: this.#missedEdits.get(documentId) ?? [], selection: this.selectionOf(documentId) };
    this.#editorStates.delete(documentId);
    this.#missedEdits.delete(documentId);
    return memory;
  };

  /**
   * Replaces `from`–`to` of a query document as one undoable edit: through its editor when it is shown, else through the
   * document state (the editor records it in that document's history when it is shown again). Never runs anything.
   */
  readonly replaceText = (documentId: string, from: number, to: number, replacement: string, options: EditorChangeOptions = {}): boolean => {
    const marked = this.#unasked.has(documentId);
    const revision = this.revisionOf(documentId);
    const replaced = this.#replace(documentId, from, to, replacement, options);
    // Set afterwards: an editor reports this change like one the user typed, which takes the mark away.
    if (!options.focus && (marked || (options.unasked && this.revisionOf(documentId) !== revision))) this.#unasked.add(documentId);
    return replaced;
  };
  readonly #replace = (documentId: string, from: number, to: number, replacement: string, options: EditorChangeOptions): boolean => {
    const text = lines(replacement);
    const document = this.#state.documents.find(item => item.id === documentId);
    if (this.#disposed || document?.kind !== 'query' || from < 0 || to > document.sql.length || from > to) return false;
    if (this.#state.kind === 'editor') {
      for (const apply of this.#editors) if (apply(documentId, from, to, text, options)) return true;
    }
    const after = document.sql.slice(0, from) + text + document.sql.slice(to);
    if (this.#state.kind === 'notebook') {
      if (after !== document.sql) {
        const past = this.#promptEdits[this.#promptIndex] === document.sql
          ? this.#promptEdits.slice(0, this.#promptIndex + 1) : [document.sql];
        this.#promptEdits = [...past, after].slice(-51);
        this.#promptIndex = this.#promptEdits.length - 1;
      }
      // The mounted prompt may still show an earlier render. Give it the complete new value.
      for (const apply of this.#editors) if (apply(documentId, 0, document.sql.length, after, options)) return true;
    }
    const selection = this.selectionOf(documentId);
    if (this.#state.kind === 'editor' && after !== document.sql) {
      this.#missedEdits.set(documentId, [...this.#missedEdits.get(documentId) ?? [], { text: document.sql, selection }].slice(-50));
    }
    this.setSelection(documentId, options.keepSelection ?? options.selection
      ?? { from: options.selectFrom ?? from, to: from + text.length });
    this.#dispatch({ type: 'SQL_INPUT_CHANGED', documentId, sql: after });
    return true;
  };

  /** Counts the edits of a query document, so that a result computed from its text can tell whether it still fits; null once closed. */
  readonly revisionOf = (documentId: string): number | null => {
    const document = this.#state.documents.find(item => item.id === documentId);
    return !this.#disposed && document?.kind === 'query' ? document.editRevision : null;
  };

  // Documents with SQL the assistant has put there without taking the user to it, until the user edits, runs or clears them.
  readonly #unasked = new Set<string>();
  /**
   * Whether only the user gives the shown document the keyboard. Asks the state as it is now, which may be ahead of what
   * is rendered: an editor that takes the keyboard keeps it when its document changes.
   */
  readonly showsUnaskedSql = (): boolean => this.#unasked.has(this.#state.activeDocumentId);

  #documentsHidden = false;
  /** The SQL Editor reports when an administration page covers its documents. */
  readonly setDocumentsHidden = (hidden: boolean): void => {
    if (this.#disposed || this.#documentsHidden === hidden) return;
    this.#documentsHidden = hidden;
    for (const listener of [...this.#listeners]) listener();
  };

  /** The query document this SQL Editor shows; null behind a table design or an administration page. */
  shownQuery(): QueryDocument | null {
    const document = activeDocument(this.#state);
    return !this.#disposed && !this.#documentsHidden && this.#state.kind === 'editor' && document.kind === 'query' ? document : null;
  }

  readonly getState = (): SqlWorkspaceState => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  readonly #dispatch = (action: SqlWorkspaceAction): void => {
    if (this.#disposed) return;
    const next = sqlWorkspaceReducer(this.#state, action);
    if (next === this.#state) return;
    if (action.type === 'EXECUTE_SQL_REQUEST' || action.type === 'CLEAR_EXECUTIONS') {
      this.#promptEdits = [];
      this.#promptIndex = 0;
      this.#unasked.delete(action.documentId);
    }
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
    this.#session = sqlApi.createSession(this.#connection.id, password, this.#connection).then(
      (created) => {
        if (current !== this.#generation) {
          // The workspace closed while connecting: nobody will use this session.
          void closeSqlSession(created);
          return null;
        }
        this.#connecting = false;
        this.metadata?.setSession(created.sessionId);
        this.designer?.setSession(created.sessionId);
        this.#dispatch({ type: 'SESSION_CREATE_SUCCESS', session: created });
        this.#onSessionOpened(this.#connection.id);
        return created;
      },
      (error: unknown) => {
        if (current === this.#generation) {
          this.#connecting = false;
          this.metadata?.setSession(null);
          this.designer?.setSession(null);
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
  readonly run = async (request: RunRequest): Promise<RunOutcome> => {
    const session = this.#state.session;
    const total = request.statements.filter((statement) => statement.trim()).length;
    // Guards calls made before React has rendered the pending execution.
    if (this.#executing || this.#disposed || !session || isBusy(this.#state)) return { completed: 0, total };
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
      return { completed: succeeded.length, total };
    } finally { this.#executing = false; }
  };

  /** Runs the active document's whole text as one statement: the Endless Console prompt. */
  readonly execute = async (): Promise<void> => {
    const document = activeQueryDocument(this.#state);
    const sql = document?.sql.trim();
    if (document && sql) await this.run({ documentId: document.id, statements: [sql], sql });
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

  /** What the editor or the prompt holds now, after an edit there. */
  readonly setSql = (sql: string, documentId = this.#state.activeDocumentId): void => {
    const before = this.#state.documents.find(item => item.id === documentId);
    if (this.#disposed || before?.kind !== 'query') return;
    const after = lines(sql);
    if (after !== before.sql) this.#unasked.delete(documentId);
    // An editor that made this change reports its own selection next.
    this.setSelection(documentId, movedRange(this.selectionOf(documentId), before.sql, after));
    this.#dispatch({ type: 'SQL_INPUT_CHANGED', documentId, sql: after });
  };
  readonly clearExecutions = (documentId = this.#state.activeDocumentId): void => this.#dispatch({ type: 'CLEAR_EXECUTIONS', documentId });

  /** Opens a new query document with `sql`, and shows it unless told not to; returns its id. `unasked`: see `showsUnaskedSql`. */
  readonly openDocument = (sql = '', title?: string, { activate = true, unasked = false }: { activate?: boolean; unasked?: boolean } = {}): string => {
    this.#documentNumber += 1;
    const document: SqlDocument = emptyDocument(crypto.randomUUID(), title ?? `Query ${this.#documentNumber}`, lines(sql));
    if (unasked) this.#unasked.add(document.id);
    this.#dispatch({ type: 'DOCUMENT_OPENED', document, activate });
    return document.id;
  };
  /** Opens a Create Table design bound to this workspace's connection and `schema`; returns its document id. */
  readonly openTableDesign = (schema: string, definition?: TableDraft): string => {
    const target = { connectionId: this.#connection.id, connectionName: this.#connection.name, schema };
    const design = definition ? alterTableDesign(target, definition, crypto.randomUUID(), crypto.randomUUID())
      : newTableDesign(target, crypto.randomUUID(), crypto.randomUUID());
    // One design per existing table: altering it again shows the open one.
    const open = definition && this.#state.documents.find((document) => document.kind === 'table' && document.design.original
      && document.design.target.schema === schema && document.design.original.name === definition.name);
    if (open) { this.activateDocument(open.id); return open.id; }
    const document = tableDesignDocument(crypto.randomUUID(), design);
    this.#dispatch({ type: 'DOCUMENT_OPENED', document });
    return document.id;
  };
  readonly changeDesign = (documentId: string, action: TableDesignAction): void => this.#dispatch({ type: 'TABLE_DESIGN_CHANGED', documentId, action });
  readonly activateDocument = (documentId: string): void => this.#dispatch({ type: 'DOCUMENT_ACTIVATED', documentId });
  readonly closeDocument = (documentId: string): void => {
    const replacement = emptyDocument(crypto.randomUUID(), `Query ${this.#documentNumber + 1}`);
    const before = this.#state;
    this.#dispatch({ type: 'DOCUMENT_CLOSED', documentId, replacement });
    if (this.#state !== before) {
      this.#selections.delete(documentId);
      this.#unasked.delete(documentId);
      this.#missedEdits.delete(documentId);
      this.#editorStates.delete(documentId);
    }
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
    this.#editorStates.clear();
    const pending = this.#session;
    this.#session = null;
    void pending?.then((created) => created && closeSqlSession(created));
    for (const listener of [...this.#listeners]) listener();
    this.#listeners.clear();
  }
}

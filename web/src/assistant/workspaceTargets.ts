import type { SqlCell, SqlExecution, SqlSingleResult } from '../models/sql';
import { activeQueryDocument, type QueryDocument } from '../reducers/sqlWorkspaceReducer';
import { splitBatches } from '../sql/batches';
import type { SqlDialect } from '../sql/dialects';
import { parseScript, statementAt } from '../sql/statements';
import type { SqlWorkspaceSession } from '../workspaces/SqlWorkspaceSession';
import { appendQuery } from './appendQuery';
import { bounded, ReadError, type AgentTarget, type Prepared } from './targets';
import { toolLimits, type JsonObject, type JsonValue, type ProposalChange } from './tools';

/** The connection facts a read may share: never host, user, password or connection string. */
export interface WorkspaceFacts { activate?(): void; workspace: string; engine: string; dialect: SqlDialect; /** The workspace tab's label, e.g. "SQL: shop". */ label: string }

const SAMPLE_ROWS = 5;
const SAMPLE_CELL = 200;
const SCHEMA_NAMES = 100;
const TABLE_NAMES = 200;
const COLUMN_TABLES = 30;
const COLUMNS_PER_TABLE = 60;

/** The statement (or T-SQL batch) around `position`, as a range of `sql`. */
function statementRange(dialect: SqlDialect, sql: string, position: number): { from: number; to: number } | null {
  if (dialect.id === 'tsql') {
    const { batches } = splitBatches(sql);
    const batch = batches.find(item => position >= item.from && position <= item.to) ?? batches.filter(item => item.to <= position).at(-1) ?? batches[0];
    return batch ? { from: batch.from, to: batch.to } : null;
  }
  const statement = statementAt(parseScript(sql), position);
  return statement ? { from: statement.from, to: statement.to } : null;
}

/** What an SQL Editor read shares: the selection, else the statement at the caret, else the whole (short) document. */
function sharedRange(session: SqlWorkspaceSession, dialect: SqlDialect, document: QueryDocument) {
  const { from, to } = session.selectionOf(document.id);
  const start = Math.min(from, to, document.sql.length);
  const end = Math.min(Math.max(from, to), document.sql.length);
  if (start !== end) return { scope: 'selection', from: start, to: end } as const;
  const statement = statementRange(dialect, document.sql, start);
  return statement ? { scope: 'statement', ...statement } as const : { scope: 'document', from: 0, to: document.sql.length } as const;
}

/** Schema names, table names and columns the editor already loaded (explorer, completion): no new catalog queries. */
function cachedSchema(session: SqlWorkspaceSession): JsonObject {
  const metadata = session.metadata;
  if (!metadata) return { schemas: [], tables: {}, columns: {}, truncated: false };
  const schemas = metadata.cached('schemas').flatMap(entry => entry.items.map(item => item.name));
  const tables: Record<string, string[]> = {};
  for (const entry of metadata.cached('tables').slice(0, SCHEMA_NAMES)) {
    if (entry.owner.schema) tables[entry.owner.schema] = entry.items.slice(0, TABLE_NAMES).map(item => item.name);
  }
  const columnEntries = metadata.cached('columns').filter(entry => entry.owner.schema && entry.owner.table);
  const columns: Record<string, string[]> = {};
  for (const entry of columnEntries.slice(0, COLUMN_TABLES)) {
    columns[`${entry.owner.schema}.${entry.owner.table}`] = entry.items.slice(0, COLUMNS_PER_TABLE)
      .map(item => `${item.name} ${item.type}${item.nullable === 'NO' ? ' NOT NULL' : ''}${item.columnKey === 'PRI' ? ' PK' : ''}`);
  }
  return { schemas: schemas.slice(0, SCHEMA_NAMES), tables, columns,
    truncated: schemas.length > SCHEMA_NAMES || columnEntries.length > COLUMN_TABLES };
}

/**
 * The agent target of one SQL Editor query document. Reads share the selected SQL (or the statement at the caret), the
 * dialect, the default schema and cached schema metadata. Proposals replace exactly the SQL last shared, at the revision
 * it was shared at, as one undoable editor change, or open a new query document. Applying a proposal never runs SQL.
 */
export function sqlEditorTarget(session: SqlWorkspaceSession, documentId: string, facts: WorkspaceFacts): AgentTarget | null {
  const document = session.getState().documents.find(item => item.id === documentId);
  if (document?.kind !== 'query' || session.getState().kind !== 'editor') return null;
  const binding = session.assistantTarget(facts.workspace, documentId);
  const current = () => {
    const found = session.getState().documents.find(item => item.id === documentId);
    if (found?.kind !== 'query' || session.disposed) throw new ReadError('document_closed', 'The query document was closed.');
    return found;
  };
  // The SQL shared by the last read: proposals replace exactly this range, and only at this revision.
  let shared: { revision: number; from: number; to: number; text: string } | null = null;
  const openQuery = (sql: string, title?: string) => {
    if (binding.revision() === null) return false;
    session.openDocument(sql, title);
    return true;
  };

  return {
    binding, title: `${document.title} · ${facts.label}`,
    goTo: { title: document.title, activate() {
      if (binding.revision() === null) return;
      facts.activate?.();
      session.activateDocument(documentId);
    } },
    replySql: { kind: 'append-query', dialect: facts.dialect.id, engine: facts.engine,
      destination: () => session.shownQuery()?.title ?? null,
      apply(sql) {
        const shown = session.shownQuery();
        if (!shown) return false;
        const edit = appendQuery(shown.sql, sql, facts.dialect.id, facts.engine);
        if (!edit) return 'unfinished';
        return session.replaceText(shown.id, edit.from, shown.sql.length, edit.text, { focus: true, selectFrom: edit.selectFrom });
      },
      openNew(sql) {
        if (!session.shownQuery()) return false;
        session.openDocument(sql);
        return true;
      } },
    connection: () => session.getState().connection,
    defaultSchema: () => session.getState().schemaUnknown ? undefined : session.getState().defaultSchema,
    shares: 'Shares selected or current SQL, dialect, default schema and cached names. Database reads need your permission.',
    async read(tool) {
      if (tool !== 'read_sql_context') throw new ReadError('unknown_tool', 'This target offers read_sql_context.');
      const doc = current();
      const range = sharedRange(session, facts.dialect, doc);
      const text = doc.sql.slice(range.from, range.to);
      if (text.length > toolLimits.sqlChars) {
        throw new ReadError('selection_too_large', `The shared SQL is ${text.length} characters; ask the user to select at most ${toolLimits.sqlChars}.`);
      }
      shared = { revision: doc.editRevision, from: range.from, to: range.to, text };
      const line = doc.sql.slice(0, range.from).split('\n').length;
      return {
        document: { title: doc.title, lines: doc.sql.split('\n').length, characters: doc.sql.length },
        engine: facts.engine, dialect: facts.dialect.id, defaultSchema: session.getState().defaultSchema,
        shared: { scope: range.scope, line, sql: text },
        schema: cachedSchema(session),
      };
    },
    async prepare(change, revision) {
      if (change.tool === 'propose_new_query') {
        return { status: 'ready', review: { kind: 'new-query', title: change.title, sql: change.sql }, apply: () => {
          if (!openQuery(change.sql, change.title.trim())) return { ok: false, decision: 'invalid', detail: 'The query document was closed.' };
          return { ok: true, message: `Opened ${change.title.trim()}.` };
        } };
      }
      if (change.tool !== 'propose_sql_edit') return { status: 'invalid', detail: 'This target accepts SQL edits and new queries only.' };
      const snapshot = shared;
      if (!snapshot) return { status: 'invalid', detail: 'Call read_sql_context first; an edit replaces the SQL it shared.' };
      if (snapshot.revision !== revision || binding.revision() !== revision) return { status: 'stale', detail: 'The query changed after its SQL was shared.' };
      return { status: 'ready', review: { kind: 'sql-edit', before: snapshot.text, after: change.replacement }, apply: () => {
        if (binding.revision() !== snapshot.revision) return { ok: false, decision: 'stale', detail: 'The query changed after its SQL was shared.' };
        if (!session.replaceText(documentId, snapshot.from, snapshot.to, change.replacement)) {
          return { ok: false, decision: 'invalid', detail: 'The query document is no longer open.' };
        }
        shared = null;
        return { ok: true, message: 'Applied to the query. Undo reverts it.' };
      } };
    },
  };
}

const cell = (value: SqlCell): JsonValue => value !== null && typeof value === 'object' ? `<binary ${value.size} bytes>`
  : typeof value === 'string' ? bounded(value, SAMPLE_CELL) : value;

function resultSummary(result: SqlSingleResult, sample: boolean): JsonObject {
  if (result.type === 'command') {
    return { type: 'command', affectedRows: result.affectedRows, warnings: result.warningCount, message: bounded(result.message ?? '', 500) };
  }
  return {
    type: 'rows', columns: result.columns.slice(0, 50).map(column => `${column.name}${column.type ? ` ${column.type}` : ''}`),
    returnedRows: result.returnedRows, totalRows: result.totalRows ?? result.returnedRows, truncated: result.truncated, warnings: result.warningCount,
    ...(sample && { sample: result.rows.slice(0, SAMPLE_ROWS).map(row => row.slice(0, 50).map(cell)) }),
  };
}

function executionSummary(execution: SqlExecution | undefined, sample: boolean): JsonValue {
  if (!execution) return null;
  const results = !execution.result ? execution.partialResults ?? [] : execution.result.type === 'batch' ? execution.result.results : [execution.result];
  return {
    sql: bounded(execution.sql, 2000), status: execution.status,
    error: execution.error ? { message: bounded(execution.error.message, 1000), code: execution.error.code ?? null, sqlState: execution.error.sqlState ?? null } : null,
    results: results.slice(0, 10).map(result => resultSummary(result, sample)),
  };
}

/**
 * The agent target of an Endless Console. Reads share the input buffer and a summary of the last execution: its SQL,
 * status, error and result shape. This summary can include a small opt-in row sample. A proposal replaces the
 * input buffer; the user runs it with the console's own controls.
 */
export function consoleTarget(session: SqlWorkspaceSession, facts: WorkspaceFacts): AgentTarget | null {
  const state = session.getState();
  const document = activeQueryDocument(state);
  if (!document || state.kind !== 'notebook') return null;
  const binding = session.assistantTarget(facts.workspace, document.id);
  let shareSample = false;
  const current = () => {
    const found = session.getState().documents.find(item => item.id === document.id);
    if (found?.kind !== 'query' || session.disposed) throw new ReadError('document_closed', 'The console was closed.');
    return found;
  };
  const replaceInput = (sql: string, focus: boolean) => {
    const input = activeQueryDocument(session.getState());
    return input?.id === document.id && session.replaceText(document.id, 0, input.sql.length, sql, { focus });
  };
  return {
    binding, title: facts.label,
    goTo: facts.activate && { title: facts.label, activate: facts.activate },
    replySql: { kind: 'console-input', dialect: facts.dialect.id, engine: facts.engine, apply: sql => replaceInput(sql, true) },
    connection: () => session.getState().connection,
    defaultSchema: () => session.getState().schemaUnknown ? undefined : session.getState().defaultSchema,
    shares: 'Shares input, dialect and the last execution summary, with an optional row sample. Database reads need your permission.',
    sample: { get: () => shareSample, set: share => { shareSample = share; } },
    async read(tool) {
      if (tool !== 'read_console_context') throw new ReadError('unknown_tool', 'This target offers read_console_context.');
      const doc = current();
      const live = session.getState();
      return {
        engine: facts.engine, dialect: facts.dialect.id, defaultSchema: live.defaultSchema, sessionStatus: live.sessionStatus,
        input: bounded(doc.sql, toolLimits.sqlChars), executions: doc.executions.length,
        lastExecution: executionSummary(doc.executions.at(-1), shareSample),
        sampleShared: shareSample,
      };
    },
    async prepare(change: ProposalChange, revision: number): Promise<Prepared> {
      if (change.tool !== 'propose_console_input') return { status: 'invalid', detail: 'This target accepts console input proposals only.' };
      if (binding.revision() !== revision) return { status: 'stale', detail: 'The console input changed after it was shared.' };
      const before = current().sql;
      return { status: 'ready', review: { kind: 'console-input', before, after: change.sql }, apply: (options) => {
        if (binding.revision() !== revision) return { ok: false, decision: 'stale', detail: 'The console input changed after it was shared.' };
        if (!replaceInput(change.sql, options?.focus ?? false)) return { ok: false, decision: 'invalid', detail: 'The console was closed.' };
        return { ok: true, message: 'Placed in the console input. Run it with the console when ready.' };
      } };
    },
  };
}

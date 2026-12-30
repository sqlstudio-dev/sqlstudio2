import type { SqlCell, SqlExecution, SqlSingleResult } from '../models/sql';
import { activeQueryDocument, type QueryDocument } from '../reducers/sqlWorkspaceReducer';
import { splitBatches } from '../sql/batches';
import type { SqlDialect } from '../sql/dialects';
import { parseScript, statementAt } from '../sql/statements';
import { keptRange } from '../editor/keptRange';
import { lines, type SqlWorkspaceSession, type TextRange } from '../workspaces/SqlWorkspaceSession';
import { appendQuery } from './appendQuery';
import type { TargetBinding } from './contract';
import { bounded, ReadError, type AgentTarget, type Outdated, type Prepared } from './targets';
import { toolLimits, type JsonObject, type JsonValue, type ProposalChange } from './tools';

/** The connection facts a read may share: never host, user, password or connection string. */
export interface WorkspaceFacts { workspace: string; engine: string; dialect: SqlDialect }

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

/**
 * The user's selection once `from`–`to` of `sql` became `text` without taking them there, or null when the edit must wait
 * for them. The next Run may then send only the SQL it would have sent before; the same statement with the edit in it; SQL
 * of the edit, if the edit replaced all that Run would have sent; or nothing. A selection stays around its text, or
 * becomes the new text when it was exactly what is replaced: as a caret it could run the whole statement around it.
 */
function selectionAfterEdit(dialect: SqlDialect, sql: string, selection: TextRange, from: number, to: number, text: string): TextRange | null {
  const after = sql.slice(0, from) + text + sql.slice(to);
  const end = from + text.length;
  const kept = keptRange(selection, from, to, text.length);
  const sent = (script: string, range: TextRange) => {
    const target = dialect.runTarget(script, range, 'current');
    return target && 'statements' in target ? JSON.stringify(target.statements) : null;
  };
  const before = sent(sql, selection);
  if (selection.from !== selection.to) {
    if (selection.from === from && selection.to === to) return text ? { from, to: end } : null;
    if (!kept) return null;
    const now = sent(after, kept);
    return now === null || now === before ? kept : null;
  }

  const target = statementRange(dialect, sql, selection.from);
  const replaced = target ? target.from >= from && target.to <= to : selection.from >= from && selection.from <= to;
  const untouched = target && keptRange(target, from, to, text.length);
  const allowed = (caret: number) => {
    const now = sent(after, { from: caret, to: caret });
    const range = statementRange(dialect, after, caret);
    if (now === null || !range) return true;
    if (replaced && range.from >= from && range.to <= end) return true;
    if (untouched) return now === before && range.from === untouched.from && range.to === untouched.to;
    if (!target || target.from > from || target.to < to) return false;
    // The statement around the edit. Blank space the edit put at its ends does not belong to it.
    const around = after.slice(target.from, target.to + after.length - sql.length);
    return range.from === target.from + around.length - around.trimStart().length && after.slice(range.from, range.to) === around.trim();
  };
  // A caret beside the edit stays there. In it, or at its edge, it can go to the start or the end of the new SQL.
  const beside = selection.from < from || selection.from > to;
  const inside = beside ? [] : [from + Math.max(0, text.search(/\S/)), from + text.trimEnd().length];
  const caret = [...kept ? [kept.from] : [], ...inside].find(allowed);
  return caret === undefined ? null : { from: caret, to: caret };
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
 * The query document an SQL Editor conversation works on, and one revision for the whole conversation. Each document
 * counts its own edits, so two documents can be at the same number. The binding's revision therefore adds an offset that
 * grows with every move: it never repeats a number for another document or another text, and never goes back. It also
 * moves on when the pinned document closes, and is null only once the workspace has closed.
 */
function queryPin(session: SqlWorkspaceSession) {
  let document: string | null = null;
  let offset = 0;
  /** The highest revision handed out so far. */
  let last = -1;
  const pinned = (): QueryDocument | null => {
    const found = session.getState().documents.find(item => item.id === document);
    return found?.kind === 'query' ? found : null;
  };
  const revision = (): number | null => {
    if (session.disposed) return null;
    const found = pinned();
    if (found) last = offset + found.editRevision;
    else if (document !== null) {
      document = null;
      last += 1;
    }
    return Math.max(last, 0);
  };
  return {
    revision, pinned,
    /** Pins the shown query; `moved` tells whether that is another document than before. */
    move(): { title: string; moved: boolean } | null {
      const shown = session.shownQuery();
      if (!shown) return null;
      const moved = shown.id !== document;
      if (moved) {
        revision();
        document = shown.id;
        offset = Math.max(0, last + 1 - shown.editRevision);
      }
      return { title: shown.title, moved };
    },
  };
}

const queryClosed = 'The query this message is about was closed.';
const editHeld = 'Not applied yet, and nothing changed: with your current selection or cursor, Run would then send other SQL than you chose. '
  + '“Apply to query” applies it and selects the new SQL.';

/**
 * The agent target of one SQL Editor. Each message pins the query shown when it is sent. Reads share that query's
 * selected SQL (or the statement at the caret), the dialect, the default schema and cached schema metadata. Edits replace
 * exactly the SQL last shared, in the document and at the revision it was shared from, as one undoable editor change.
 * It is selected only when the user may be taken there, for Run prefers the selection; otherwise it is held when it would
 * change what the next Run is about (`selectionAfterEdit`). A new query opens as its own document and depends on neither.
 * The next Run is for the query that is shown, so it is shown at once only when the user may be taken there, or waits for
 * the answer with the turn's own query in view. Applying a proposal never runs SQL.
 */
export function sqlEditorTarget(session: SqlWorkspaceSession, facts: WorkspaceFacts): AgentTarget | null {
  if (session.getState().kind !== 'editor') return null;
  const query = queryPin(session);
  const binding: TargetBinding = {
    target: { kind: 'sql', workspace: facts.workspace, document: 'shown-query' },
    revision: query.revision, subscribe: session.subscribe,
  };
  interface Shared { document: string; revision: number; from: number; to: number; text: string }
  // The SQL of the last read: edits replace exactly this range, only in this document and at this revision.
  let shared: Shared | null = null;
  /** The new query this turn has shown last: another one may follow it. */
  let opened: string | null = null;
  const closed: Outdated = { decision: 'invalid', detail: `${queryClosed} Nothing was changed.` };
  const closedRead = () => query.pinned() ? null
    : new ReadError('document_closed', `${queryClosed} Use propose_new_query, or answer without it.`);

  return {
    binding,
    closed: change => change.tool === 'propose_sql_edit' && !query.pinned() ? closed : null,
    closedRead,
    pin() {
      const pinned = query.move();
      opened = null;
      if (pinned?.moved) shared = null;
      return pinned?.title ?? null;
    },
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
      shared = null;
      if (tool !== 'read_sql_context') throw new ReadError('unknown_tool', 'This target offers read_sql_context.');
      const doc = query.pinned();
      const revision = query.revision();
      if (!doc || revision === null) throw closedRead() ?? new ReadError('document_closed', queryClosed);
      const range = sharedRange(session, facts.dialect, doc);
      const text = doc.sql.slice(range.from, range.to);
      if (text.length > toolLimits.sqlChars) {
        throw new ReadError('selection_too_large', `The shared SQL is ${text.length} characters; ask the user to select at most ${toolLimits.sqlChars}.`);
      }
      shared = { document: doc.id, revision, from: range.from, to: range.to, text };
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
        const outdated = (): Outdated | null => session.disposed ? { decision: 'invalid', detail: 'The SQL Editor was closed.' } : null;
        return { status: 'ready', review: { kind: 'new-query', title: change.title, sql: change.sql }, outdated, apply: (options) => {
          const reason = outdated();
          if (reason) return { ok: false, ...reason };
          const title = change.title.trim();
          const shown = session.shownQuery()?.id;
          const activate = !!options?.focus || (!!options?.show && !!shown && (shown === query.pinned()?.id || shown === opened));
          const id = session.openDocument(change.sql, title, { activate, unasked: !options?.focus });
          if (activate) opened = id;
          return { ok: true, message: activate ? `Opened ${title}.` : `Opened ${title} in a new tab.` };
        } };
      }
      if (change.tool !== 'propose_sql_edit') return { status: 'invalid', detail: 'This target accepts SQL edits and new queries only.' };
      if (!query.pinned()) return { status: closed.decision, detail: closed.detail };
      const snapshot = shared;
      if (!snapshot) return { status: 'invalid', detail: 'Call read_sql_context first; an edit replaces the SQL it shared.' };
      const outdated = (): Outdated | null => {
        const doc = query.pinned();
        if (!doc) return closed;
        return doc.id === snapshot.document && query.revision() === snapshot.revision ? null
          : { decision: 'stale', detail: 'The query changed after its SQL was shared.' };
      };
      const reason: Outdated | null = outdated();
      if (reason) return { status: reason.decision, detail: reason.detail };
      if (revision !== snapshot.revision) return { status: 'stale', detail: 'The query changed after its SQL was shared.' };
      const replacement = lines(change.replacement);
      const keepSelection = () => selectionAfterEdit(facts.dialect, query.pinned()!.sql, session.selectionOf(snapshot.document), snapshot.from, snapshot.to, replacement);
      const held = () => outdated() || keepSelection() ? null : editHeld;
      return { status: 'ready', review: { kind: 'sql-edit', before: snapshot.text, after: change.replacement }, outdated, held, apply: (options) => {
        const late = outdated();
        if (late) return { ok: false, ...late };
        const kept = options?.focus ? undefined : keepSelection();
        if (kept === null) return { ok: false, decision: 'held', detail: editHeld };
        if (kept) session.markUnasked(snapshot.document);
        if (!session.replaceText(snapshot.document, snapshot.from, snapshot.to, replacement, { keepSelection: kept })) return { ok: false, ...closed };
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
  const binding: TargetBinding = {
    target: { kind: 'console', workspace: facts.workspace, document: document.id },
    revision: () => session.disposed ? null : activeQueryDocument(session.getState())?.editRevision ?? null,
    subscribe: session.subscribe,
  };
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
    binding,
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
      // A read cannot share all of it, so a proposal would replace SQL the agent has never seen.
      if (before.length > toolLimits.sqlChars) {
        return { status: 'invalid', detail: `The console input is longer than the ${toolLimits.sqlChars} characters a read shares, so it cannot be replaced. Show the SQL in your answer instead.` };
      }
      const outdated = (): Outdated | null => binding.revision() === revision ? null
        : { decision: 'stale', detail: 'The console input changed after it was shared.' };
      return { status: 'ready', review: { kind: 'console-input', before, after: change.sql }, outdated, apply: (options) => {
        const late = outdated();
        if (late) return { ok: false, ...late };
        if (!options?.focus) session.markUnasked(document.id);
        if (!replaceInput(change.sql, options?.focus ?? false)) return { ok: false, decision: 'invalid', detail: 'The console was closed.' };
        return { ok: true, message: 'Placed in the console input. Run it with the console when ready.' };
      } };
    },
  };
}

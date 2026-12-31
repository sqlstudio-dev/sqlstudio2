import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import sizes from '../../tests/fixtures/assistant-result-sizes.json';
import inputs from '../../tests/fixtures/assistant-tool-inputs.json';
import { modelsApi } from '../src/api/modelsApi';
import { sqlApi } from '../src/api/sqlApi';
import type { TargetBinding } from '../src/assistant/contract';
import { boundedDatabaseResult, databaseUsed, sameEndpoint } from '../src/assistant/databaseTools';
import { modelTarget } from '../src/assistant/modelTarget';
import { readContext, type AgentTarget, type Review } from '../src/assistant/targets';
import { callProblem, encodedSize, parseChange, toolLimits, type JsonObject, type ModelOperation, type ProposalChange, type TargetKind } from '../src/assistant/tools';
import { visibleText } from '../src/assistant/visibleText';
import { consoleTarget, sqlEditorTarget, type WorkspaceFacts } from '../src/assistant/workspaceTargets';
import { AgentsPanel } from '../src/components/agents/AgentsPanel';
import { ProposalReview } from '../src/components/ProposalReview';
import { CodeEditor, type CodeEditorHandle } from '../src/components/sql-editor/CodeEditor';
import { getEditorSettings } from '../src/editor/persistence';
import type { ModelDocument, ModelEngineeringResult } from '../src/models/modeling';
import type { ConnectionProfile } from '../src/models/sql';
import type { ColumnDraft, TableDraft } from '../src/models/tableDesigner';
import { initialModelingState, modelingReducer, type ModelingState } from '../src/modeling/modelingReducer';
import { tsqlDialect, mysqlDialect } from '../src/sql/dialects';
import { SqlWorkspaceSession } from '../src/workspaces/SqlWorkspaceSession';
import { fixedWorkspace } from './support/agentWorkspace';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: {
  createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn(),
} }));
vi.mock('../src/api/modelsApi', () => ({ modelsApi: { designerCapabilities: vi.fn(), engineer: vi.fn() } }));

const connection: ConnectionProfile = { id: 'c', name: 'Prod', type: 'mysql', host: 'db.internal', port: 3306, username: 'admin',
  database: 'shop', default: false, lastConnected: null, options: {} };
const facts: WorkspaceFacts = { workspace: 'w', engine: 'mysql', dialect: mysqlDialect };
const signal = () => new AbortController().signal;

beforeEach(() => {
  vi.mocked(sqlApi.createSession).mockResolvedValue({ sessionId: 'sess', connectionId: 'c', name: 'Prod', host: 'db.internal', port: 3306, username: 'admin', type: 'mysql' });
  vi.mocked(sqlApi.closeSession).mockResolvedValue(undefined);
});
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

describe('assistant database limits', () => {
  it('counts Unicode characters for input, escaped bytes for the bridge', () => {
    expect(callProblem('sql', 'inspect_schema', { schema: '🛒'.repeat(256) })).toBeNull();
    expect(callProblem('console', 'run_query', { sql: '🛒'.repeat(8192) })).toContain('too large');
    expect(callProblem('sql', 'run_query', { sql: 'x'.repeat(8193) })).toContain('at most 8192');
  });

  it('never measures a value smaller than the Python helper does', () => {
    for (const { helperBytes, value } of sizes) expect(encodedSize(value)).toBeGreaterThanOrEqual(helperBytes);
  });

  it('trims small floats to what the helper accepts, counting its padded exponents', () => {
    const rows = Array.from({ length: 1000 }, () => Array<number>(4).fill(1.23556e-7));
    const result = boundedDatabaseResult({ columns: [], rows, row_count: rows.length, truncated: false }) as { rows: number[][] };
    const helper = JSON.stringify(result).replace(/e-7/g, 'e-07').length;
    expect(result.rows.length).toBeLessThan(rows.length);
    expect(helper).toBeLessThanOrEqual(toolLimits.resultBytes);
  });

  it('keeps the database name when trimming a table list', () => {
    const tables = Array.from({ length: 2000 }, (_, index) => ({ name: `table_${index}_${'x'.repeat(40)}`, kind: 'table' }));
    expect(boundedDatabaseResult({ database: 'staging', schemas: [{ name: 'staging', tables }], object_count: 2000 }))
      .toMatchObject({ database: 'staging', truncated: true });
  });

  it('names where unqualified names resolve, and compares a tab\'s endpoint with the saved one', () => {
    expect(databaseUsed(connection, 'staging')).toBe('staging');
    expect(databaseUsed(connection, null)).toBe('shop');
    expect(databaseUsed({ ...connection, type: 'postgresql' }, 'ignored')).toBe('shop');
    expect(databaseUsed({ ...connection, type: 'sqlite', database: '/private/file.db' }, '/private/file.db')).toBe('main');
    expect(sameEndpoint(connection, { ...connection, name: 'Renamed', tls: null, parameters: {} })).toBe(true);
    for (const change of [{ host: 'x' }, { port: 1 }, { username: 'x' }, { database: 'x' }, { tls: { caFile: 'ca' } }, { parameters: { a: '1' } }]) {
      expect(sameEndpoint(connection, { ...connection, ...change })).toBe(false);
    }
  });

  it('shows every character that hides or reorders text, and nothing else', () => {
    expect(visibleText('a\u202Eb\u2066c\u200Bd\uFEFFe\u0000f\rg\u2028h\u{E0041}i\u3164'))
      .toBe('a⟦U+202E⟧b⟦U+2066⟧c⟦U+200B⟧d⟦U+FEFF⟧e⟦U+0000⟧f⟦U+000D⟧g⟦U+2028⟧h⟦U+E0041⟧i⟦U+3164⟧');
    const plain = "SELECT 'zażółć 🛒'\r\n\tFROM t;\n";
    expect(visibleText(plain)).toBe(plain);
  });

  it('distinguishes hidden identifiers from literal backslashes and escape markers', () => {
    const names = ['a\u200Bb', 'a\\u200Bb', 'a⟦U+200B⟧b'];
    expect(names.map(name => visibleText(`SELECT "${name}"`))).toEqual([
      'SELECT "a⟦U+200B⟧b"', 'SELECT "a\\u200Bb"', 'SELECT "a⟦U+27E6⟧U+200B⟧b"',
    ]);
    expect(visibleText(' \u2800\u00A0\u3000')).toBe(' ⟦U+2800⟧⟦U+00A0⟧⟦U+3000⟧');
  });

  it('labels each proposal by kind and marks SQL actions with the insert icon', () => {
    const cases: [Review, string][] = [
      [{ kind: 'sql-edit', before: 'a', after: 'b' }, 'Suggested change to this query'],
      [{ kind: 'new-query', title: 'Query', sql: 'SELECT 1' }, 'Suggested new query'],
      [{ kind: 'console-input', before: '', after: 'SELECT 1' }, 'Suggested console input'],
      [{ kind: 'model', items: [], issues: [], warnings: [], script: '' }, 'Suggested model changes'],
    ];
    for (const [review, heading] of cases) {
      const view = render(<ProposalReview source="Prod · Query 1" onDecide={vi.fn()} onDismiss={vi.fn()}
        view={{ id: 'p', state: 'ready', summary: 'Change', review }} />);
      expect(screen.getByRole('heading', { name: heading })).toBeTruthy();
      expect(Boolean(view.container.querySelector('.run-button .lucide-arrow-left-to-line'))).toBe(review.kind !== 'model');
      view.unmount();
    }
  });

  it('escapes them in a proposal under review as well', () => {
    const view = render(<ProposalReview source="Prod · Query 1" onDecide={() => undefined} onDismiss={() => undefined}
      view={{ id: 'p', state: 'ready', summary: 'Tidy\u202E', review: { kind: 'sql-edit', before: 'select 1', after: 'select 1 -- \u2066x' } }} />);
    expect(view.container.textContent).toContain('Tidy⟦U+202E⟧');
    expect(view.container.textContent).toContain('select 1 -- ⟦U+2066⟧x');
    expect(view.container.textContent).not.toMatch(/[\u202E\u2066]/);
    view.unmount();
  });

  it('trims complete rows, and refuses one oversized row', () => {
    const row = ['🐈'.repeat(2000), 'ok'];
    const result = boundedDatabaseResult({ columns: [], rows: [row, row, row], row_count: 3, truncated: false });
    expect(result).toEqual({ columns: [], rows: [row, row], row_count: 2, truncated: true, truncated_reason: 'bytes' });
    expect(encodedSize(result)).toBeLessThanOrEqual(toolLimits.resultBytes);
    expect(boundedDatabaseResult({ columns: [], rows: [[...row, ...row, ...row]] })).toMatchObject({ error: 'too_large' });
  });

  it('retains the prefix across schema groups and whole columns within a table', () => {
    const entry = { name: '名'.repeat(200), type: 'int' };
    const first = { name: 'a', tables: [entry] };
    const tables = Array(80).fill(entry);
    const result = boundedDatabaseResult({ schemas: [first, { name: 'b', tables }], object_count: 81 });
    expect(result).toMatchObject({ truncated: true, truncated_reason: 'bytes' });
    expect(result.schemas).toEqual([first, { name: 'b', tables: tables.slice(0, Number(result.object_count) - 1) }]);
    expect(encodedSize(result)).toBeLessThanOrEqual(toolLimits.resultBytes);
    const detail = boundedDatabaseResult({ schema: 'a', table: 't', columns: tables, primary_key: ['id'] });
    expect(detail).toMatchObject({ truncated: true, truncated_reason: 'bytes', primary_key: ['id'] });
    expect(encodedSize(detail)).toBeLessThanOrEqual(toolLimits.resultBytes);
    expect(detail.columns).toContainEqual(entry);
  });
});

describe('editor tool catalog', () => {
  it('accepts and refuses the shared tool inputs exactly as the Python helper does', () => {
    for (const { target, tool, input, error } of inputs) {
      const found = callProblem(target as TargetKind, tool, input);
      if (error === null) expect(found, tool).toBeNull();
      else expect(found, tool).toMatch(new RegExp(`^${error.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    }
  });
  it('types a proposal only when it matches its tool', () => {
    expect(parseChange('propose_console_input', { summary: 's', sql: 'SELECT 1' })).toEqual({ tool: 'propose_console_input', summary: 's', sql: 'SELECT 1' });
    expect(parseChange('propose_console_input', { summary: 's', sql: 'SELECT 1', run: true })).toBeNull();
    expect(parseChange('read_model', {})).toBeNull();
  });
});

/**
 * A desktop bridge running a scripted Codex session. `poll` hands out the scripted events in order; requests are
 * recorded so tests can assert what reached the helper, including that nothing executed SQL.
 */
function codexBridge(target: TargetBinding['target'], script: (requests: { op: string; args: Record<string, unknown> }[]) => unknown[][]) {
  const requests: { op: string; args: Record<string, unknown> }[] = [];
  let seq = 0;
  let deferred: { id: string; op: string; args: Record<string, unknown> } | undefined;
  const steps = script(requests);
  const event = (body: Record<string, unknown>) => ({ session: 's', seq: ++seq, ...body });
  vi.stubGlobal('endlessAssistantRequest', async (frame: string) => {
    let request = JSON.parse(frame);
    if (request.op === 'defer') { deferred = { ...request.args, id: request.id }; return JSON.stringify({ id: request.id, pending: true }); }
    if (request.op === 'collect') { request = deferred; deferred = undefined; }
    const { id, op, args } = request;
    requests.push({ op, args });
    const reply = (...events: Record<string, unknown>[]) => JSON.stringify({ id, events: events.map(event) });
    switch (op) {
      case 'providers': return JSON.stringify({ id, events: [], providers: [{ id: 'codex', state: 'ready' }, { id: 'claude', state: 'claude_missing' }] });
      case 'open': return reply({ type: 'session.opened', target, provider: 'codex' });
      case 'start': return reply({ type: 'turn.started', turn: 't' });
      case 'poll': return reply(...(steps.shift() ?? []) as Record<string, unknown>[]);
      case 'toolResult': return reply({ type: 'tool.answered', turn: 't', call: args.call });
      case 'resolve': return reply({ type: 'proposal.resolved', turn: 't', proposal: args.proposal, outcome: args.decision });
      case 'close': return reply({ type: 'session.closed' });
      default: throw new Error(`Unexpected ${op}`);
    }
  });
  return requests;
}

/** The Agents panel showing `target`, with Codex ready; the first message starts a conversation about it. */
async function openCodex(target: AgentTarget) {
  const view = render(<AgentsPanel open workspaces={[fixedWorkspace(target)]} shown="x:1" onHide={() => undefined} />);
  await waitFor(() => expect(screen.getByLabelText('Message Codex')).toHaveProperty('disabled', false));
  return view;
}

const ask = async (prompt: string) => {
  fireEvent.change(screen.getByLabelText('Message Codex'), { target: { value: prompt } });
  fireEvent.click(await waitFor(() => { const send = screen.getByRole('button', { name: 'Send' }); expect(send).toHaveProperty('disabled', false); return send; }));
};

describe('SQL Editor workflow', () => {
  const editor = (sql: string, caret: number) => {
    const session = new SqlWorkspaceSession('editor', connection, 'secret-password', () => undefined, [{ kind: 'query', title: 'Query 1', sql }]);
    const id = session.getState().documents[0].id;
    session.setSelection(id, { from: caret, to: caret });
    const target = sqlEditorTarget(session, facts)!;
    target.pin!();
    return { session, id, target };
  };
  const rewrite = (revision: number) => [
    [{ type: 'tool.request', turn: 't', call: 'c', tool: 'read_sql_context', revision, input: {} }],
    [{ type: 'proposal', turn: 't', proposal: 'p', tool: 'propose_sql_edit', revision, change: { summary: 'Uppercase the statement.', replacement: 'SELECT 2' } }],
  ];

  it('shares the statement at the caret without connection secrets, previews a diff and applies it once', async () => {
    const { session, id, target } = editor('select 1;\nselect 2;', 12);
    const requests = codexBridge(target.binding.target, () => rewrite(0));
    const view = await openCodex(target);
    try {
      await ask('Uppercase this');
      const apply = await screen.findByRole('button', { name: 'Apply to query' });
      const read = requests.find(request => request.op === 'toolResult')!.args;
      expect(read).toMatchObject({ revision: 0, result: { dialect: 'mysql', shared: { scope: 'statement', sql: 'select 2', line: 2 } } });
      expect(JSON.stringify(read)).not.toMatch(/secret-password|db\.internal|admin/);
      expect(screen.getByLabelText('SQL diff').textContent).toBe('- select 2\n+ SELECT 2\n');
      fireEvent.click(apply);
      fireEvent.click(apply);
      expect(await screen.findByText('Applied to the query. Undo reverts it.')).toBeTruthy();
      expect(session.getState().documents.find(document => document.id === id)).toMatchObject({ sql: 'select 1;\nSELECT 2;', editRevision: 1 });
      expect(requests.filter(request => request.op === 'resolve').map(request => request.args)).toEqual([
        expect.objectContaining({ decision: 'accept', revision: 0, proposal: 'p' })]);
      expect(sqlApi.execute).not.toHaveBeenCalled();
      expect(sqlApi.createSession).not.toHaveBeenCalled();
    } finally { view.unmount(); }
  });

  it('marks the proposal stale when the query is edited after its SQL was shared, and keeps the edit', async () => {
    const { session, id, target } = editor('select 1;', 0);
    const requests = codexBridge(target.binding.target, () => rewrite(0));
    const view = await openCodex(target);
    try {
      await ask('Rewrite');
      await screen.findByRole('button', { name: 'Apply to query' });
      act(() => session.setSql('select 1 from dual;', id));
      expect(await screen.findByText(/Outdated: the document changed/)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Apply to query' })).toBeNull();
      await waitFor(() => expect(requests.find(request => request.op === 'resolve')?.args).toMatchObject({ decision: 'stale', revision: 1 }));
      expect(session.getState().documents[0]).toMatchObject({ sql: 'select 1 from dual;' });
    } finally { view.unmount(); }
  });

  it('opens a proposed query as a new document only on request', async () => {
    const { session, target } = editor('select 1;', 0);
    const prepared = await target.prepare({ tool: 'propose_new_query', summary: 's', title: 'Totals', sql: 'SELECT SUM(x) FROM t;' }, 0, signal());
    expect(session.getState().documents).toHaveLength(1);
    if (prepared.status !== 'ready') throw new Error(prepared.status);
    const active = () => session.getState().documents.find(document => document.id === session.getState().activeDocumentId)?.title;
    expect(prepared.apply()).toEqual({ ok: true, message: 'Opened Totals in a new tab.' });
    expect([session.getState().documents.map(document => document.title), active()]).toEqual([['Query 1', 'Totals'], 'Query 1']);
    expect(prepared.apply({ focus: true })).toEqual({ ok: true, message: 'Opened Totals.' });
    expect(active()).toBe('Totals');
    // Shown to a user who waits for the answer only while the query of the message, or one this turn has shown, is in view.
    const show = { focus: false, show: true };
    target.pin!();
    expect(prepared.apply(show)).toMatchObject({ message: 'Opened Totals.' });
    expect(prepared.apply(show)).toMatchObject({ message: 'Opened Totals.' });
    session.openDocument('SELECT 2');
    expect(prepared.apply(show)).toMatchObject({ message: 'Opened Totals in a new tab.' });
    target.pin!();
    session.openTableDesign('shop');
    expect(prepared.apply(show)).toMatchObject({ message: 'Opened Totals in a new tab.' });
    expect(sqlApi.execute).not.toHaveBeenCalled();
  });

  it('refuses an edit before any SQL was shared and SQL larger than the limit', async () => {
    const { target } = editor('x'.repeat(9000), 0);
    expect(await target.prepare({ tool: 'propose_sql_edit', summary: 's', replacement: '' }, 0, signal())).toMatchObject({ status: 'invalid' });
    expect((await readContext(target, 'read_sql_context', signal())).result).toMatchObject({ error: 'selection_too_large' });
  });

  it.each([
    ['', 'SELECT 2'], ['  \n ', 'SELECT 2'], ['SELECT 1', 'SELECT 1;\n\nSELECT 2'],
    ['SELECT 1; -- done', 'SELECT 1; -- done\n\nSELECT 2'],
    ['SELECT 1 /* ; */\n', 'SELECT 1; /* ; */\n\nSELECT 2'],
    ['-- header', '-- header\n\nSELECT 2'],
  ])('appends to %j without changing existing comments', (before, expected) => {
    const { session, target } = editor(before, 0);
    expect(target.replySql!.apply('SELECT 2')).toBe(true);
    expect(session.getState().documents[0]).toMatchObject({ sql: expected });
  });

  it.each(["SELECT 'open", 'SELECT 1 /* open', 'SELECT $ż$open'])('rejects unfinished SQL in %s', before => {
    const { session, id } = editor(before, 0);
    const target = sqlEditorTarget(session, { ...facts, engine: 'postgresql' })!;
    expect(target.replySql!.apply('SELECT 2')).toBe('unfinished');
    expect(session.getState().documents[0]).toMatchObject({ sql: before });
  });

  // Complete SQL in each engine's own quoting: the insert goes after it, on its own.
  it.each([
    ['timescaledb', "SELECT $$it's$$"], ['timescaledb', "SELECT E'a\\'b'"], ['timescaledb', "SELECT 1 WHERE a LIKE'\\'"],
    ['postgresql', 'SELECT $tag$ $$ it\'s $tag$'], ['duckdb', '/* a /* b */ c */ SELECT 1'],
    ['mysql', "SELECT 'a\\'b'"], ['mysql', 'SELECT `a\\`'],
    ['clickhouse', "SELECT 'a\\'b'"], ['clickhouse', "SELECT $x$it's$x$"], ['databricks', "SELECT 'a\\'b'"], ['databricks', "SELECT r'C:\\'"],
    ['snowflake', "SELECT 'a\\'b'"], ['snowflake', "SELECT $$it's$$"], ['snowflake', 'SELECT "a\\"'], ['h2', "SELECT $$it's$$"], ['h2', "SELECT 'C:\\'"],
    ['access', "SELECT [it's] FROM t"], ['sqlite', "SELECT [it's] FROM t"], ['oracle', "SELECT q'[it's]' FROM dual"],
    ['questdb', "SELECT 'C:\\'"], ['influxdb', "SELECT 'it''s'"], ['unknown', "SELECT 'C:\\'"],
  ])('ends a complete query on %s: %s', (engine, before) => {
    for (const comment of ['', ' -- it\'s done']) {
      const { session, id } = editor(before + comment, 0);
      expect(sqlEditorTarget(session, { ...facts, engine })!.replySql!.apply('SELECT 2')).toBe(true);
      expect(session.getState().documents[0]).toMatchObject({ sql: `${before};${comment}\n\nSELECT 2` });
    }
  });

  it.each([
    ['timescaledb', 'SELECT $$open'], ['timescaledb', 'SELECT 1 /* a /* b */'], ['timescaledb', "SELECT E'a\\'"], ['mysql', "SELECT 'a\\'"],
    ['clickhouse', "SELECT 'a\\'"], ['databricks', "SELECT 'a\\'"], ['snowflake', "SELECT 'a\\'"], ['snowflake', 'SELECT $$open'], ['h2', 'SELECT $$open'],
    ['access', 'SELECT [open'], ['oracle', "SELECT q'[it's'"], ['unknown', 'SELECT 1 /* a /* b */'],
  ])('never inserts into an open literal or comment on %s: %s', (engine, before) => {
    const { session, id } = editor(before, 0);
    expect(sqlEditorTarget(session, { ...facts, engine })!.replySql!.apply('SELECT 2')).toBe('unfinished');
    expect(session.getState().documents[0]).toMatchObject({ sql: before });
  });

  it.each([
    ['snowflake', 'SELECT 1 // it\'s', 'SELECT 1; // it\'s\n\nSELECT 2'], ['clickhouse', 'SELECT 1 # it\'s', 'SELECT 1; # it\'s\n\nSELECT 2'],
    ['oracle', 'BEGIN\n  NULL;\nEND;\n/', 'BEGIN\n  NULL;\nEND;\n/\n\nSELECT 2'],
    ['oracle', 'BEGIN\n  NULL;\nEND;\n/\n-- done\n', 'BEGIN\n  NULL;\nEND;\n/\n-- done\n\nSELECT 2'],
    ['oracle', 'SELECT 4 / 2 FROM dual', 'SELECT 4 / 2 FROM dual;\n\nSELECT 2'],
  ])('keeps the comments and block ends of %s: %s', (engine, before, expected) => {
    const { session, id } = editor(before, 0);
    expect(sqlEditorTarget(session, { ...facts, engine })!.replySql!.apply('SELECT 2')).toBe(true);
    expect(session.getState().documents[0]).toMatchObject({ sql: expected });
  });

  it.each(['mysql', 'mariadb'])('ends an active custom delimiter before the insert on %s', engine => {
    const routine = 'CREATE PROCEDURE p() BEGIN SELECT 1; END';
    for (const [before, statements] of [[`DELIMITER $$\n${routine}$$`, [routine]], [`DELIMITER $$\n${routine}\n`, [routine]],
      [`DELIMITER $$\n${routine}$$ -- done\n`, [routine]], ['DELIMITER $$', []], [`DELIMITER $$\n${routine}$$\nDELIMITER ;\nSELECT 1`, [routine, 'SELECT 1']]] as const) {
      const { session, id } = editor(before, 0);
      const target = sqlEditorTarget(session, { ...facts, engine })!;
      expect(target.replySql!.apply('SELECT 2; SELECT 3;')).toBe(true);
      const document = session.getState().documents[0];
      if (document.kind !== 'query') throw new Error('Expected query');
      const run = mysqlDialect.runTarget(document.sql, { from: 0, to: 0 }, 'all');
      const sent = run && 'statements' in run ? run.statements.map(text => text.replace(/^-- done\s*/, '')) : run;
      expect(sent).toEqual([...statements, 'SELECT 2', 'SELECT 3']);
      expect(mysqlDialect.runTarget(document.sql, session.selectionOf(id), 'current')).toMatchObject({ statements: ['SELECT 2', 'SELECT 3'] });
    }
  });

  it.each(['SELECT 1;', "SELECT [it's] FROM t", 'SELECT [a/*b] FROM t', 'SELECT 1;\nGO', 'SELECT 1;\nGO\n-- next'])('separates SQL Server batches once after %s', before => {
    const { session, id } = editor(before, 0);
    const target = sqlEditorTarget(session, { ...facts, dialect: tsqlDialect, engine: 'mssql' })!;
    expect(target.replySql!.apply('SELECT 2')).toBe(true);
    const doc = session.getState().documents[0];
    if (doc.kind !== 'query') throw new Error('Expected query');
    expect(doc.sql.match(/^GO$/gm)).toHaveLength(1);
    expect(tsqlDialect.runTarget(doc.sql, session.selectionOf(id), 'current')).toMatchObject({ sql: 'SELECT 2' });
  });

  it('selects and focuses just the appended SQL and undoes each click separately', () => {
    const before = 'SELECT 1 -- keep';
    const { session, id, target } = editor(before, 0);
    const ref = createRef<CodeEditorHandle>();
    const view = render(<CodeEditor ref={ref} documentId={id} documentIds={[id]} value={before} label="SQL" settings={getEditorSettings()}
      readOnly={false} completion={() => null} onChange={text => session.setSql(text)} onRun={vi.fn()} onFormat={vi.fn()} onCursor={vi.fn()} />);
    const detach = session.attachEditor((...args) => ref.current!.applyChange(...args));
    try {
      const cm = EditorView.findFromDOM(view.container.querySelector<HTMLElement>('.cm-editor')!)!;
      for (const sql of ['SELECT 2', 'SELECT 3']) {
        expect(target.replySql!.apply(sql)).toBe(true);
        expect(ref.current!.hasFocus()).toBe(true);
        expect(mysqlDialect.runTarget(ref.current!.text(), ref.current!.selection(), 'current')).toEqual({ sql, statements: [sql] });
      }
      expect(ref.current!.text()).toBe('SELECT 1; -- keep\n\nSELECT 2;\n\nSELECT 3');
      undo(cm);
      expect(ref.current!.text()).toBe('SELECT 1; -- keep\n\nSELECT 2');
      undo(cm);
      expect(ref.current!.text()).toBe(before);
      expect(sqlApi.execute).not.toHaveBeenCalled();
    } finally { detach(); view.unmount(); session.dispose(); }
  });

  it('applies through the shown editor as one change that Undo reverts', () => {
    const ref = createRef<CodeEditorHandle>();
    const changes: string[] = [];
    const view = render(<CodeEditor ref={ref} documentId="d" documentIds={['d']} value={'select 1;\nselect 2;'} label="SQL" settings={getEditorSettings()}
      readOnly={false} completion={() => null} onChange={text => changes.push(text)} onRun={() => undefined} onFormat={() => undefined} onCursor={() => undefined} />);
    try {
      expect(ref.current!.applyChange('other', 0, 0, 'x')).toBe(false);
      expect(ref.current!.applyChange('d', 10, 18, 'SELECT 2')).toBe(true);
      const editor = EditorView.findFromDOM(view.container.querySelector<HTMLElement>('.cm-editor')!)!;
      expect(editor.state.doc.toString()).toBe('select 1;\nSELECT 2;');
      undo(editor);
      expect(changes).toEqual(['select 1;\nSELECT 2;', 'select 1;\nselect 2;']);
    } finally { view.unmount(); }
  });
});

describe('Endless Console workflow', () => {
  it('shares the last error without rows, proposes a corrected statement for the input and keeps the history', async () => {
    const session = new SqlWorkspaceSession('notebook', connection, 'secret-password', () => undefined);
    session.start();
    await waitFor(() => expect(session.getState().sessionStatus).toBe('ready'));
    vi.mocked(sqlApi.execute)
      .mockResolvedValueOnce({ type: 'resultset', columns: [{ name: 'id' }], rows: [[1], [2], [3], [4], [5], [6]], returnedRows: 6, truncated: false, executionTimeMs: 1, warningCount: 0 })
      .mockResolvedValueOnce({ type: 'error', error: { message: "Unknown column 'nme' in 'field list'", code: 1054, sqlState: '42S22', executionTimeMs: 1 } });
    for (const sql of ['select id from t', 'select nme from t']) { session.setSql(sql); await session.execute(); }
    const runs = vi.mocked(sqlApi.execute).mock.calls.length;
    const target = consoleTarget(session, facts)!;

    const read = await readContext(target, 'read_console_context', signal());
    expect(read.result).toMatchObject({ input: '', executions: 2, sampleShared: false,
      lastExecution: { sql: 'select nme from t', status: 'error', error: { message: "Unknown column 'nme' in 'field list'", code: 1054 } } });
    expect(JSON.stringify(read.result)).not.toMatch(/secret-password|db\.internal|admin/);

    const prepared = await target.prepare({ tool: 'propose_console_input', summary: 'Fix the column name.', sql: 'select name from t' }, read.revision, signal());
    if (prepared.status !== 'ready') throw new Error(prepared.status);
    expect(prepared.review).toEqual({ kind: 'console-input', before: '', after: 'select name from t' });
    expect(prepared.apply()).toMatchObject({ ok: true });
    const document = session.getState().documents[0];
    expect(document.kind === 'query' && document.sql).toBe('select name from t');
    expect(document.executions.map(execution => execution.sql)).toEqual(['select id from t', 'select nme from t']);
    expect(sqlApi.execute).toHaveBeenCalledTimes(runs);

    expect(await target.prepare({ tool: 'propose_console_input', summary: 's', sql: 'select 1' }, read.revision, signal())).toMatchObject({ status: 'stale' });
    session.dispose();
  });

  it('includes a bounded result sample only after the user turns it on', async () => {
    const session = new SqlWorkspaceSession('notebook', connection, 'p', () => undefined);
    session.start();
    await waitFor(() => expect(session.getState().sessionStatus).toBe('ready'));
    vi.mocked(sqlApi.execute).mockResolvedValueOnce({ type: 'resultset', columns: [{ name: 'note' }], returnedRows: 7, truncated: false, executionTimeMs: 1,
      warningCount: 0, rows: Array.from({ length: 7 }, (_, row) => [`${row}`.repeat(300)]) });
    session.setSql('select note from t');
    await session.execute();
    const target = consoleTarget(session, facts)!;
    const summary = async () => (await target.read('read_console_context', signal())).lastExecution as { results: JsonObject[] };
    expect((await summary()).results[0]).not.toHaveProperty('sample');
    target.sample!.set(true);
    const rows = (await summary()).results[0].sample as string[][];
    expect(rows).toHaveLength(5);
    expect(rows[0][0].length).toBeLessThan(260);
    session.dispose();
  });
});

describe('Database Modeling workflow', () => {
  const column = (id: string, name: string, patch: Partial<ColumnDraft> = {}): ColumnDraft => ({
    id, name, typeId: 'int', params: {}, primaryKey: false, notNull: false, unique: false, default: { kind: 'none', value: '' }, comment: '',
    attributes: {}, computed: null, ...patch,
  });
  const table = (name: string, columns: ColumnDraft[]): TableDraft => ({
    schema: 'shop', name, comment: '', options: {}, columns, indexes: [], foreignKeys: [], triggers: [], partitioning: null,
  });
  /** orders has a composite primary key (id, region); nothing is connected anywhere. */
  const document = (): ModelDocument => ({
    format: 'endless.sqlmodel', version: 1,
    model: { id: 'm1', name: 'Shop', description: '', author: '', engine: { plugin: 'mysql', version: 'mysql-8.4' }, defaultSchema: 'shop', settings: {},
      createdAt: '', modifiedAt: '', revision: 4 },
    schemas: [{ id: 's1', name: 'shop', tables: [{ id: 't1', definition: table('orders', [
      column('o1', 'id', { primaryKey: true, notNull: true }), column('o2', 'region', { primaryKey: true, notNull: true, typeId: 'char', params: { length: 2 } }),
      column('o3', 'note', { typeId: 'varchar', params: { length: 40 } })]) }] }],
    diagrams: [{ id: 'd1', name: 'Main', viewport: { x: 0, y: 0, zoom: 1 }, placements: [{ id: 'p1', kind: 'table', objectId: 't1', x: 0, y: 0 }] }],
  });
  const clean: ModelEngineeringResult = { issues: [], warnings: [], tableCount: 1, script: 'CREATE TABLE `shop`.`order_lines` (...);' };

  /** The modeling reducer behind the four actions an agent target uses. */
  function harness() {
    let state: ModelingState = modelingReducer(initialModelingState, { type: 'MODEL_OPENED', key: 'k',
      opened: { path: 'Shop.sqlmodel', document: document(), summary: { path: 'Shop.sqlmodel', name: 'Shop' }, recovery: null } });
    const listeners = new Set<() => void>();
    const dispatch = (action: Parameters<typeof modelingReducer>[1]) => { state = modelingReducer(state, action); listeners.forEach(listener => listener()); };
    const tab = () => state.tabs.find(item => item.key === 'k') ?? null;
    const actions = {
      tab, assistantView: () => ({ diagramId: 'd1', selected: ['p1'] }),
      edit: (key: string, next: ModelDocument) => dispatch({ type: 'MODEL_EDITED', key, document: next }),
      assistantTarget: (): TargetBinding => ({ target: { kind: 'model', workspace: 'k', document: 'm1' }, revision: () => tab()?.editRevision ?? null,
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; } }),
    };
    return { actions, dispatch, tab, target: modelTarget(actions, 'k')! };
  }
  const lines: ModelOperation[] = [
    { op: 'add_table', ref: 'lines', schemaId: 's1', name: 'order_lines', columns: [
      { ref: 'oid', name: 'order_id', typeId: 'int', notNull: true }, { ref: 'oreg', name: 'order_region', typeId: 'char', params: { length: 2 }, notNull: true },
      { name: 'line_no', typeId: 'int', primaryKey: true }] },
    { op: 'add_foreign_key', child: 'lines', parent: 't1', name: 'fk_lines_orders', columns: [{ child: 'oid', parent: 'o1' }, { child: 'oreg', parent: 'o2' }] },
    { op: 'place_table', diagramId: 'd1', table: 'lines', x: 420, y: 80 },
  ];
  const change = (operations: ModelOperation[]): ProposalChange => ({ tool: 'propose_model_changes', summary: 'Add order lines.', operations });

  beforeEach(() => {
    vi.mocked(modelsApi.designerCapabilities).mockResolvedValue({ type: 'capabilities', capabilities: {
      dialect: 'mysql', serverVersion: '8.4', defaultType: 'int', dataTypes: [{ id: 'int', sqlName: 'INT', category: 'numeric', parameters: [],
        supportedAttributes: [], aliases: [], deprecated: false, description: '' }], columnAttributes: [], tableOptions: [], computed: null,
      expressionDefaults: true, columnComments: true, tableComments: true, maxIdentifierLength: 64, maxColumnComment: 1024, maxTableComment: 2048,
      maxColumns: 4096, caseInsensitiveNames: true, warnings: [],
      foreignKeys: { onDelete: ['RESTRICT', 'CASCADE'], onUpdate: ['RESTRICT', 'CASCADE'], defaultAction: 'RESTRICT', crossSchema: true },
      indexes: { types: [], defaultType: 'BTREE', comments: true, uniqueConstraints: true, maxColumns: 16 } } });
    vi.mocked(modelsApi.engineer).mockResolvedValue(clean);
  });

  it('reads the model and types, then applies a table with a composite foreign key as one undoable edit', async () => {
    const { target, tab, dispatch } = harness();
    const read = await readContext(target, 'read_model', signal());
    expect(read.result).toMatchObject({ model: { engine: 'mysql', version: 'mysql-8.4' }, selectedTableIds: ['t1'], truncated: false,
      schemas: [{ id: 's1', tables: [{ id: 't1', columns: [{ id: 'o1', primaryKey: true }, { id: 'o2' }, { id: 'o3' }] }] }] });
    expect((await readContext(target, 'read_model_types', signal())).result).toMatchObject({ types: [{ id: 'int', sqlName: 'INT' }],
      foreignKeyActions: { default: 'RESTRICT' } });

    const prepared = await target.prepare(change(lines), read.revision, signal());
    if (prepared.status !== 'ready' || prepared.review.kind !== 'model') throw new Error(JSON.stringify(prepared));
    expect(prepared.review.items.map(item => `${item.change} ${item.object} ${item.name}: ${item.detail}`)).toEqual([
      'added table shop.order_lines: 3 columns: order_id int NOT NULL, order_region char(2) NOT NULL, line_no int PK NOT NULL',
      'added foreign key shop.order_lines: fk_lines_orders (order_id, order_region) → shop.orders (id, region)',
      'placed placement shop.order_lines: on Main at 420, 80',
    ]);
    expect(prepared.review.script).toContain('order_lines');
    expect(vi.mocked(modelsApi.engineer).mock.calls.map(call => call[1])).toEqual([false, true]);
    expect(tab()!.document.schemas[0].tables).toHaveLength(1);

    expect(prepared.apply()).toMatchObject({ ok: true });
    const applied = tab()!;
    expect(applied.past).toHaveLength(1);
    const key = applied.document.schemas[0].tables[1].definition.foreignKeys[0];
    expect(key).toMatchObject({ referencedTable: 'orders', onDelete: 'RESTRICT', columns: [{ referencedColumn: 'id' }, { referencedColumn: 'region' }] });
    expect(prepared.apply()).toMatchObject({ ok: false, decision: 'stale' });

    dispatch({ type: 'MODEL_UNDONE', key: 'k' });
    expect(tab()!.document).toEqual(document());
    expect(sqlApi.createSession).not.toHaveBeenCalled();
    expect(sqlApi.execute).not.toHaveBeenCalled();
  });

  it('refuses a proposal that fails offline validation and leaves the model intact', async () => {
    const { target, tab } = harness();
    vi.mocked(modelsApi.engineer).mockResolvedValueOnce(clean).mockResolvedValueOnce({ ...clean, issues: [
      { severity: 'error', objectId: 'x', objectName: 'order_lines', path: 'columns.x.typeId', message: 'Choose a data type.' }] });
    const prepared = await target.prepare(change(lines), 0, signal());
    expect(prepared).toMatchObject({ status: 'invalid', detail: expect.stringContaining('order_lines (columns.x.typeId): Choose a data type.') });
    expect(prepared.status === 'invalid' && prepared.review?.kind === 'model' && prepared.review.issues).toHaveLength(1);
    expect(tab()!.editRevision).toBe(0);
  });

  it('fails the whole proposal when one step cannot be applied', async () => {
    const { target, tab } = harness();
    const notAKey = [lines[0], { ...lines[1], columns: [{ child: 'oid', parent: 'o3' }] }] as ModelOperation[];
    expect(await target.prepare(change(notAKey), 0, signal())).toEqual({ status: 'invalid',
      detail: 'Step 2 (add_foreign_key): the referenced columns of orders must be its primary key or a unique index' });
    expect(await target.prepare(change([{ op: 'remove_column', table: 't1', column: 'o1' }]), 0, signal())).toMatchObject({ status: 'invalid',
      detail: expect.stringContaining('it is part of the primary key') });
    expect(await target.prepare(change([{ op: 'rename_table', table: 'missing', name: 'x' }]), 0, signal())).toMatchObject({ status: 'invalid',
      detail: 'Step 1 (rename_table): no table with id or ref "missing"' });
    expect(tab()!.editRevision).toBe(0);
    expect(modelsApi.engineer).not.toHaveBeenCalled();
  });

  it('turns stale when the model is edited after the proposal was prepared', async () => {
    const { target, actions, tab } = harness();
    const prepared = await target.prepare(change(lines), 0, signal());
    if (prepared.status !== 'ready') throw new Error(prepared.status);
    actions.edit('k', { ...tab()!.document, model: { ...tab()!.document.model, name: 'Renamed' } });
    expect(prepared.apply()).toMatchObject({ ok: false, decision: 'stale' });
    expect(tab()!.document.schemas[0].tables).toHaveLength(1);
    expect(await target.prepare(change(lines), 0, signal())).toMatchObject({ status: 'stale' });
  });
});


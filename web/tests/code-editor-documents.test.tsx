import { StrictMode } from 'react';
import { redo, undo, undoDepth } from '@codemirror/commands';
import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sqlApi } from '../src/api/sqlApi';
import { readContext } from '../src/assistant/targets';
import { sqlEditorTarget } from '../src/assistant/workspaceTargets';
import { formattedRange, withoutLayout } from '../src/editor/formattedRange';
import { formatSql } from '../src/editor/sqlEditorExtensions';
import { WorkspaceView } from '../src/components/workspace/WorkspaceView';
import { ConnectionsContext } from '../src/context/ConnectionsContext';
import type { ConnectionProfile } from '../src/models/sql';
import { newWorkspaceId } from '../src/models/workspace';
import { mysqlDialect, tsqlDialect } from '../src/sql/dialects';
import { SqlWorkspaceSession } from '../src/workspaces/SqlWorkspaceSession';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: {
  createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn(), administrationCatalog: vi.fn(),
} }));

/** Format waits here, as it does while its library loads. */
const formatting = vi.hoisted(() => ({ gate: Promise.resolve(), done: [] as Promise<unknown>[] }));
vi.mock('../src/editor/sqlEditorExtensions', async original => {
  const actual = await original<typeof import('../src/editor/sqlEditorExtensions')>();
  return { ...actual, formatSql: (text: string) => {
    const result = formatting.gate.then(() => actual.formatSql(text));
    formatting.done.push(result);
    return result;
  } };
});

const connection: ConnectionProfile = { id: 'c', name: 'Demo', type: 'mysql', host: 'db', port: 3306, username: 'u', database: 'shop',
  default: false, lastConnected: null, options: {} };
const saved = { state: { status: 'ready' as const, plugins: [], error: null, connections: [connection] },
  reload: vi.fn(), add: vi.fn(), update: vi.fn(), remove: vi.fn(), importXml: vi.fn(), setMcpAccess: vi.fn(), markUsed: vi.fn() };

let session: SqlWorkspaceSession;
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.mocked(sqlApi.closeSession).mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); session.dispose(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

/** The real SQL Editor on two queries; `show(false)` is what showing another workspace does to it. */
async function open(first = 'select 1;', second = 'select 2;') {
  session = new SqlWorkspaceSession('editor', connection, 'p', () => undefined,
    [{ kind: 'query', title: 'A', sql: first }, { kind: 'query', title: 'B', sql: second }]);
  const [a, b] = session.getState().documents.map(document => document.id);
  session.activateDocument(a);
  const id = newWorkspaceId();
  const tree = (shown: boolean) => <StrictMode><ConnectionsContext.Provider value={saved}>
    {shown && <WorkspaceView session={session} labelledBy="editor" tab={{ id, tool: 'sql-editor', connection, connectionId: connection.id, profileRemoved: false }} />}
  </ConnectionsContext.Provider></StrictMode>;
  const rendered = render(tree(true));
  await screen.findByTestId('sql-code-editor');
  const view = () => EditorView.findFromDOM(screen.getByTestId('sql-code-editor').querySelector<HTMLElement>('.cm-editor')!)!;
  const store = (document: string) => { const found = session.getState().documents.find(item => item.id === document); return found?.kind === 'query' ? found : null; };
  return {
    a, b, view, text: () => view().state.doc.toString(), sql: (document: string) => store(document)?.sql, revision: (document: string) => store(document)?.editRevision,
    show: (shown: boolean) => rendered.rerender(tree(shown)), activate: (document: string) => act(() => session.activateDocument(document)),
    step: (command: typeof undo) => act(() => { command(view()); }),
  };
}

describe('a query edited while the editor does not show it', () => {
  it('shows the edited text, also when the query shown before has the same text, and undoes it', async () => {
    const { a, b, text, sql, revision, activate, step } = await open();
    const target = sqlEditorTarget(session, { workspace: 'w', engine: 'mysql', dialect: mysqlDialect })!;
    target.pin!();
    const read = await readContext(target, 'read_sql_context', new AbortController().signal);
    activate(b);
    const prepared = await target.prepare({ tool: 'propose_sql_edit', summary: 's', replacement: 'select 2' }, read.revision, new AbortController().signal);
    if (prepared.status !== 'ready') throw new Error(prepared.status);
    act(() => { expect(prepared.apply()).toEqual({ ok: true, message: 'Applied to the query. Undo reverts it.' }); });
    expect([sql(a), sql(b)]).toEqual(['select 2;', 'select 2;']);
    const before = revision(a);
    activate(a);
    expect([text(), sql(a)]).toEqual(['select 2;', 'select 2;']);
    // Showing it is no edit, so a proposal made since then stays current.
    expect(revision(a)).toBe(before);
    step(undo);
    expect([text(), sql(a)]).toEqual(['select 1;', 'select 1;']);
    step(redo);
    expect([text(), sql(a)]).toEqual(['select 2;', 'select 2;']);
    activate(b);
    expect([text(), sql(b)]).toEqual(['select 2;', 'select 2;']);
  });

  it('shows text set outside the editor on every switch, also when both queries then have the same', async () => {
    const { a, b, text, sql, activate } = await open();
    activate(b);
    act(() => session.setSql('select 2;', a));
    activate(a);
    expect([text(), sql(a)]).toEqual(['select 2;', 'select 2;']);
    act(() => session.setSql('select 3;', b));
    activate(b);
    expect([text(), sql(b)]).toEqual(['select 3;', 'select 3;']);
  });

  it.each(['another workspace', 'another query'])('makes each edit made behind %s one step that Undo reverts on return', async behind => {
    const { a, b, view, text, sql, show, activate, step } = await open();
    act(() => { view().dispatch({ changes: { from: 0, to: 9, insert: 'select 10;' } }); });
    if (behind === 'another workspace') show(false); else activate(b);
    act(() => {
      expect(session.replaceText(a, 7, 9, '11')).toBe(true);
      expect(session.replaceText(a, 0, 6, 'SELECT')).toBe(true);
    });
    expect(sql(a)).toBe('SELECT 11;');
    if (behind === 'another workspace') show(true); else activate(a);
    await screen.findByTestId('sql-code-editor');
    expect([text(), sql(a)]).toEqual(['SELECT 11;', 'SELECT 11;']);
    step(undo);
    expect([text(), sql(a)]).toEqual(['select 11;', 'select 11;']);
    step(undo);
    expect([text(), sql(a)]).toEqual(['select 10;', 'select 10;']);
    // Shown again, the same edits are not recorded twice.
    step(redo); step(redo);
    const depth = undoDepth(view().state);
    activate(b); activate(a);
    expect(undoDepth(view().state)).toBe(depth);
    expect(text()).toBe('SELECT 11;');
  });

  it('undoes an edit to a query the returned editor shows only later', async () => {
    const { b, text, sql, show, activate, step } = await open();
    show(false);
    act(() => { session.replaceText(b, 0, 6, 'SELECT'); });
    show(true);
    await screen.findByTestId('sql-code-editor');
    expect(text()).toBe('select 1;');
    activate(b);
    expect(text()).toBe('SELECT 2;');
    step(undo);
    expect([text(), sql(b)]).toEqual(['select 2;', 'select 2;']);
  });
});

describe('the selection the assistant is shown', () => {
  const two = 'select 1;\nselect 2;';
  const shared = async () => {
    const target = sqlEditorTarget(session, { workspace: 'w', engine: 'mysql', dialect: mysqlDialect })!;
    target.pin!();
    return (await readContext(target, 'read_sql_context', new AbortController().signal)).result.shared;
  };
  type Opened = Awaited<ReturnType<typeof open>>;
  const shown = ({ view }: Opened) => { const { from, to } = view().state.selection.main; return { from, to }; };
  const select = ({ view }: Opened, from: number, to: number) => act(() => { view().dispatch({ selection: { anchor: from, head: to } }); });
  /** Leaves the workspace and comes back. */
  const leave = async ({ show }: Opened) => { show(false); show(true); await screen.findByTestId('sql-code-editor'); };

  it('is the one on screen after its query was restored in another editor', async () => {
    const opened = await open(two);
    const { a, b, activate, view } = opened;
    select(opened, 10, 19);
    activate(b);
    await leave(opened);
    activate(a);
    expect(shown(opened)).toEqual({ from: 10, to: 19 });
    expect(session.selectionOf(a)).toEqual({ from: 10, to: 19 });
    expect(await shared()).toMatchObject({ scope: 'selection', sql: 'select 2;' });
    // Shown when the editor went away, and moved by an edit.
    act(() => { view().dispatch({ changes: { from: 0, insert: 'x ' } }); });
    await leave(opened);
    expect(shown(opened)).toEqual({ from: 12, to: 21 });
    expect(session.selectionOf(a)).toEqual(shown(opened));
  });

  it.each(['another query', 'another workspace'])('is the replacement as soon as SQL was replaced behind %s, and still on return', async behind => {
    const opened = await open('select 1, 2, 3, 4, 5, 6, 7, 8, 9;\nselect 2;');
    const { a, b, activate, show } = opened;
    select(opened, 0, 34);
    if (behind === 'another query') activate(b); else show(false);
    act(() => { session.replaceText(a, 0, 34, 'select 1;\r\n'); });
    if (behind === 'another workspace') {
      // Read before any editor shows it again.
      expect(await shared()).toMatchObject({ scope: 'selection', sql: 'select 1;\n' });
      show(true);
      await screen.findByTestId('sql-code-editor');
    } else {
      expect(session.selectionOf(a)).toEqual({ from: 0, to: 10 });
      activate(a);
    }
    expect(shown(opened)).toEqual({ from: 0, to: 10 });
    expect(session.selectionOf(a)).toEqual({ from: 0, to: 10 });
    expect(await shared()).toMatchObject({ scope: 'selection', sql: 'select 1;\n' });
  });

  it('follows text set outside the editor, whether the query is shown or not', async () => {
    const opened = await open(two);
    const { a, b, activate } = opened;
    select(opened, 10, 19);
    act(() => session.setSql(`-- first\n${two}`, a));
    expect(shown(opened)).toEqual({ from: 19, to: 28 });
    expect(session.selectionOf(a)).toEqual(shown(opened));
    activate(b);
    act(() => session.setSql(two, a));
    expect(session.selectionOf(a)).toEqual({ from: 10, to: 19 });
    act(() => session.setSql('select 1;\nselect 33;', a));
    const { from, to } = session.selectionOf(a);
    expect(to).toBe(from);
    activate(a);
    expect(shown(opened)).toEqual({ from, to });
  });
});

describe('undo of an edit no editor showed', () => {
  it.each(['another workspace', 'another query'])('is exactly one step for SQL with CRLF line breaks replaced behind %s', async behind => {
    const { a, b, view, text, sql, revision, show, activate, step } = await open();
    const before = revision(a)!;
    if (behind === 'another workspace') show(false); else activate(b);
    act(() => { session.replaceText(a, 0, 9, 'select\r\n  1;\r\n'); });
    if (behind === 'another workspace') show(true); else activate(a);
    await screen.findByTestId('sql-code-editor');
    expect([text(), sql(a)]).toEqual(['select\n  1;\n', 'select\n  1;\n']);
    expect([undoDepth(view().state), revision(a)]).toEqual([1, before + 1]);
    step(undo);
    expect([text(), sql(a), undoDepth(view().state)]).toEqual(['select 1;', 'select 1;', 0]);
  });

  it('is one step also when a page only covered the editor', async () => {
    const { a, view, text, sql, revision, step } = await open();
    act(() => session.setDocumentsHidden(true));
    act(() => { session.replaceText(a, 0, 9, 'select\r\n  1;'); });
    act(() => session.setDocumentsHidden(false));
    expect([text(), undoDepth(view().state), revision(a)]).toEqual(['select\n  1;', 1, 1]);
    step(undo);
    expect([text(), sql(a)]).toEqual(['select 1;', 'select 1;']);
  });

  it('restores a saved query with CRLF line breaks without an edit', async () => {
    const { a, view, sql, revision } = await open('select\r\n1;');
    expect([sql(a), revision(a), undoDepth(view().state)]).toEqual(['select\n1;', 0, 0]);
  });

  it('survives leaving the workspace after it was made behind a table design', async () => {
    const { a, view, text, sql, show, activate, step } = await open();
    act(() => { view().dispatch({ changes: { from: 0, to: 6, insert: 'SELECT' } }); });
    let design = '';
    act(() => { design = session.openTableDesign('shop'); });
    act(() => { expect(session.replaceText(a, 7, 8, '9')).toBe(true); });
    show(false); show(true);
    await screen.findByTestId('sql-code-editor');
    expect(session.getState().activeDocumentId).toBe(design);
    activate(a);
    expect([text(), undoDepth(view().state)]).toEqual(['SELECT 9;', 2]);
    step(undo);
    expect([text(), sql(a)]).toEqual(['SELECT 1;', 'SELECT 1;']);
    step(undo);
    expect([text(), sql(a)]).toEqual(['select 1;', 'select 1;']);
    step(redo);
    expect(text()).toBe('SELECT 1;');
  });
});

describe('an edit the user is not taken to', () => {
  const script = 'select 1;\nselect 2;\nselect 3;';
  const [start, end] = [10, 18];
  const replacement = 'DELETE FROM t';
  const facts = (dialect = mysqlDialect) => ({ workspace: 'w', engine: 'mysql', dialect });
  const selected = () => {
    const { from, to } = EditorView.findFromDOM(screen.getByTestId('sql-code-editor').querySelector<HTMLElement>('.cm-editor')!)!.state.selection.main;
    return { from, to };
  };
  const select = (view: EditorView, from: number, to = from) => act(() => { view.dispatch({ selection: { anchor: from, head: to } }); });
  /** The assistant reads `from`–`to` of the shown query and proposes `text` for it. */
  const propose = async (view: EditorView, from: number, to: number, text: string, dialect = mysqlDialect) => {
    const target = sqlEditorTarget(session, facts(dialect))!;
    target.pin!();
    select(view, from, to);
    const { revision } = await readContext(target, 'read_sql_context', new AbortController().signal);
    const prepared = await target.prepare({ tool: 'propose_sql_edit', summary: 's', replacement: text }, revision, new AbortController().signal);
    if (prepared.status !== 'ready') throw new Error(prepared.detail);
    return prepared;
  };

  /** What the user has selected when `select 2` is replaced, what Run then sends, and the selection afterwards; null when the edit is held. */
  const cases: [string, number, number, string, { from: number; to: number } | null, string?][] = [
    ['a caret before it', 3, 3, 'select 1', { from: 3, to: 3 }],
    ['a caret after it', 25, 25, 'select 3', { from: 30, to: 30 }],
    ['a caret in it', 12, 12, replacement, { from: 10, to: 10 }],
    ['a caret at its start, before a new line', 10, 10, replacement, { from: 11, to: 11 }, `\n${replacement}`],
    ['a selection before it', 0, 8, 'select 1', { from: 0, to: 8 }],
    ['a selection up to its start', 0, 10, 'select 1', { from: 0, to: 10 }],
    ['a selection after it', 20, 28, 'select 3', { from: 25, to: 33 }],
    ['a selection from its end', 18, 29, 'select 3', { from: 23, to: 34 }],
    ['exactly it', 10, 18, replacement, { from: 10, to: 23 }],
    ['exactly it, before a new line', 10, 18, replacement, { from: 10, to: 24 }, `\r\n${replacement}`],
    ['exactly it, now a comment', 10, 18, '', { from: 10, to: 14 }, '-- x'],
    ['exactly it, now nothing', 10, 18, 'select 2', null, ''],
    ['a selection of part of it', 12, 15, 'lec', null],
    ['a selection over its start', 0, 14, 'select 1;\nsele', null],
    ['a selection over its end', 14, 29, 'ct 2;\nselect 3', null],
    ['everything', 0, 29, 'select 1;\nselect 2;\nselect 3', null],
  ];
  it.each(cases.flatMap(([name, ...rest]) => ['shown', 'another query', 'another workspace'].map(where => [name, where, ...rest] as const)))(
    'leaves the user %s (%s)', async (_, where, from, to, runs, expected, text = replacement) => {
      const { a, b, view, sql, revision, show, activate, step } = await open(script);
      const prepared = await propose(view(), start, end, text);
      select(view(), from, to);
      const before = revision(a);
      if (where === 'another query') activate(b); else if (where === 'another workspace') show(false);
      expect(prepared.held!() === null).toBe(expected !== null);
      act(() => { expect(prepared.apply()).toMatchObject(expected ? { ok: true } : { ok: false, decision: 'held' }); });
      const known = session.selectionOf(a);
      if (where === 'another query') activate(a); else if (where === 'another workspace') show(true);
      await screen.findByTestId('sql-code-editor');
      expect(known).toEqual(expected ?? { from, to });
      expect(selected()).toEqual(known);
      const target = mysqlDialect.runTarget(sql(a)!, known, 'current');
      expect(target && 'sql' in target ? target.sql.replaceAll(';\n', ';').replaceAll(';', ';\n') : '').toBe(runs);
      expect(undoDepth(view().state)).toBe(expected ? 1 : 0);
      if (!expected) { expect([sql(a), revision(a)]).toEqual([script, before]); return; }
      step(undo);
      expect([sql(a), selected()]).toEqual([script, { from, to }]);
    });

  it('does not scroll, and leaves the direction and further carets of the selection alone', async () => {
    const { a, view } = await open(script);
    const prepared = await propose(view(), start, end, replacement);
    act(() => { view().dispatch({ selection: EditorSelection.create([EditorSelection.cursor(3), EditorSelection.range(28, 20)], 1) }); });
    const dispatched = vi.spyOn(view(), 'dispatch');
    act(() => { expect(prepared.apply().ok).toBe(true); });
    expect(dispatched.mock.lastCall).toEqual([expect.objectContaining({ scrollIntoView: false })]);
    expect(view().state.selection.ranges.map(({ anchor, head }) => [anchor, head])).toEqual([[3, 3], [33, 25]]);
    act(() => { session.replaceText(a, 0, 0, '-- x\n'); });
    expect(dispatched.mock.lastCall).toEqual([expect.objectContaining({ scrollIntoView: true })]);
  });

  it('never joins the caret with another selected range, which Run would then send', async () => {
    const text = 'delete from x;\nselect 2;';
    const { a, view, sql } = await open(text);
    const prepared = await propose(view(), 15, 23, 'select 9');
    act(() => { view().dispatch({ selection: EditorSelection.create([EditorSelection.range(0, 15), EditorSelection.cursor(18)], 1) }); });
    act(() => { expect(prepared.apply().ok).toBe(true); });
    expect(view().state.selection.ranges.map(({ from, to }) => [from, to])).toEqual([[15, 15]]);
    expect(session.selectionOf(a)).toEqual({ from: 15, to: 15 });
    expect(mysqlDialect.runTarget(sql(a)!, session.selectionOf(a), 'current')).toMatchObject({ sql: 'select 9' });
  });

  describe('in generated scripts', () => {
    /** Repeatable random numbers (mulberry32). */
    const random = (seed: number) => () => {
      seed = seed + 0x6D2B79F5 | 0;
      let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
    type Case = { sql: string; from: number; to: number; text: string; selection: { from: number; to: number } };
    /** Every number in a script is another one, so equal SQL is SQL from the same place. */
    const generate = (next: () => number, dialect: typeof mysqlDialect): Case => {
      const int = (below: number) => Math.floor(next() * below);
      const pick = <T,>(items: readonly T[]) => items[int(items.length)];
      let number = 100;
      const id = () => number++;
      const go = dialect.id === 'tsql';
      const statement = () => pick([() => `select ${id()}`, () => `delete from t${id()} where id in (select ${id()})`, () => `-- note ${id()}\nselect ${id()}`,
        () => `select '${id()};' as a`, () => `create procedure p${id()}() begin select ${id()}; end`, () => `/* ${id()} */`])();
      const gap = () => go ? pick(['\nGO\n', '\ngo 2\n', '\n\nGO\n\n', ';\n']) : pick([';\n', ';', ' ;\n\n', ';\n  ', ';\ndelimiter $$\n', '$$\ndelimiter ;\n']);
      let sql = pick(['', '', '\n', '-- head\n']);
      for (let count = int(5); count > 0; count--) sql += statement() + gap();
      if (int(2)) sql += statement();
      const range = () => { const [a, b] = [int(sql.length + 1), int(sql.length + 1)]; return { from: Math.min(a, b), to: Math.max(a, b) }; };
      const text = pick(['', ' ', '\n', `-- gone ${id()}`, `select ${id()} -- open`, `select '${id()}`, `/* ${id()}`, `select ${id()}); delete from u${id()}; select (${id()}`,
        `delimiter $$\ncreate procedure q${id()}() begin select ${id()}; end\n$$\ndelimiter ;`, `select ${id()}${gap()}select ${id()}`, `\n  ${statement()}`,
        statement(), statement(), statement(), statement()]);
      // As a read shares it: the statement at a caret, or else what is selected.
      const at = int(sql.length + 1);
      const { from, to } = int(4) ? { from: at, to: at } : range();
      return { sql, from, to, text, selection: pick([() => range(), () => ({ from, to }), () => { const caret = int(sql.length + 1); return { from: caret, to: caret }; }])() };
    };
    const sent = (dialect: typeof mysqlDialect, sql: string, selection: { from: number; to: number }) => {
      const target = dialect.runTarget(sql, selection, 'current');
      return target && 'sql' in target ? target : null;
    };

    it.each([['mysql', 'shown', 250], ['mysql', 'hidden', 250], ['tsql', 'shown', 250], ['tsql', 'hidden', 250]] as const)(
      'Run never sends SQL the user did not choose, or the edit is held (%s, %s)', async (name, where, rounds) => {
        const dialect = name === 'tsql' ? tsqlDialect : mysqlDialect;
        const next = random(name.length * 1000 + where.length);
        const { a, b, view, sql, revision, activate, step } = await open();
        const seen = { held: 0, same: 0, around: 0, replaced: 0, exact: 0, nothing: 0 };
        for (let round = 0; round < rounds; round++) {
          const sample = generate(next, dialect);
          const { selection } = sample;
          act(() => session.setSql(sample.sql, a));
          const prepared = await propose(view(), sample.from, sample.to, sample.text, dialect);
          const { before: old } = prepared.review as { before: string };
          select(view(), selection.from, selection.to);
          const [depth, counted] = [undoDepth(view().state), revision(a)];
          if (where === 'hidden') activate(b);
          let applied = false;
          act(() => { applied = prepared.apply().ok; });
          if (where === 'hidden') activate(a);
          const about = JSON.stringify({ ...sample, old, after: sql(a), now: selected() });
          expect(selected(), about).toEqual(session.selectionOf(a));
          if (!applied) {
            seen.held++;
            expect([sql(a), selected(), undoDepth(view().state), revision(a)], about).toEqual([sample.sql, selection, depth, counted]);
            continue;
          }
          const [now, text] = [selected(), sql(a)!];
          const [before, after] = [sent(dialect, sample.sql, selection), sent(dialect, text, now)];
          const was = dialect.runTarget(sample.sql, selection, 'current');
          const broken = was !== null && 'error' in was;
          const chosen = sample.sql.slice(selection.from, selection.to);
          if (chosen) {
            // Still selected: the same text, or exactly the new one in place of exactly the old one.
            const exact = chosen === old && text.slice(now.from, now.to) === sample.text;
            expect(now.to > now.from && (exact || text.slice(now.from, now.to) === chosen), about).toBe(true);
            if (exact) seen.exact++;
            else if (after) { seen.same++; expect(after, about).toEqual(before); } else seen.nothing++;
          } else {
            expect(now.from, about).toBe(now.to);
            if (!after) seen.nothing++;
            else if (JSON.stringify(after) === JSON.stringify(before)) seen.same++;
            else if (after.statements.every(item => sample.text.includes(item))) {
              seen.replaced++;
              if (before) expect(before.statements.every(item => old.includes(item)), about).toBe(true);
              else if (!broken && sample.from < sample.to) expect(selection.from >= sample.from && selection.from <= sample.to, about).toBe(true);
            } else {
              seen.around++;
              const run = before?.statements[0] ?? '';
              const edited = [...run].some((_, at) => run.startsWith(old, at) && (run.slice(0, at) + sample.text + run.slice(at + old.length)).trim() === after.statements[0]);
              // Run refuses a broken statement without saying which. Mended by the edit, it has all of the edit in it.
              expect(before ? edited : broken && after.statements[0].includes(sample.text.trim()), about).toBe(true);
            }
          }
          if (text !== sample.sql) {
            step(undo);
            expect([sql(a), selected()], about).toEqual([sample.sql, selection]);
          }
        }
        // Each outcome really occurs.
        for (const [outcome, count] of Object.entries(seen)) expect(count, `${outcome} ${JSON.stringify(seen)}`).toBeGreaterThan(2);
      }, 60_000);
  });
});

describe('Format', () => {
  /** Presses Format, does something else before it is done, and lets it finish. */
  const formatDuring = async (meanwhile: () => void) => {
    const gate = Promise.withResolvers<void>();
    formatting.gate = gate.promise;
    fireEvent.click(screen.getByRole('button', { name: 'Format SQL' }));
    meanwhile();
    await act(async () => { gate.resolve(); await formatting.done.at(-1); });
  };

  it('formats the query it started from, not the one shown when it is done', async () => {
    const { a, b, sql, activate, text, step } = await open('select 1;', 'select 2;');
    await formatDuring(() => activate(b));
    expect([text(), sql(b)]).toEqual(['select 2;', 'select 2;']);
    expect(sql(a)).toBe('SELECT\n  1;');
    activate(a);
    step(undo);
    expect(sql(a)).toBe('select 1;');
  });

  it.each(['typed', 'assistant', 'closed'])('drops its result when the query was changed meanwhile (%s)', async how => {
    const { a, b, sql, view } = await open('select 1;', 'select 2;');
    await formatDuring(() => act(() => {
      if (how === 'typed') view().dispatch({ changes: { from: 9, insert: ' -- mine' } });
      if (how === 'assistant') session.replaceText(a, 7, 8, '9');
      if (how === 'closed') session.closeDocument(a);
    }));
    expect([sql(a), sql(b)]).toEqual([{ typed: 'select 1; -- mine', assistant: 'select 9;', closed: undefined }[how], 'select 2;']);
  });

  it('formats the range that was selected when it started and leaves the caret alone', async () => {
    const { a, sql, view } = await open('select 1;\nselect 2;');
    act(() => { view().dispatch({ selection: { anchor: 10, head: 19 } }); });
    await formatDuring(() => act(() => { view().dispatch({ selection: { anchor: 0 } }); }));
    expect(sql(a)).toBe('select 1;\nSELECT\n  2;');
    expect(view().state.selection.main).toMatchObject({ from: 0, to: 0 });
    expect(session.selectionOf(a)).toEqual({ from: 0, to: 0 });
  });

  const select = (view: () => EditorView, from: number, to = from) => act(() => { view().dispatch({ selection: { anchor: from, head: to } }); });
  /** What Run would send for the query on screen, and what the assistant would be shown, without their layout. */
  const target = async (view: () => EditorView) => {
    const { from, to } = view().state.selection.main;
    const run = mysqlDialect.runTarget(view().state.doc.toString(), { from, to }, 'current');
    const agent = sqlEditorTarget(session, { workspace: 'w', engine: 'mysql', dialect: mysqlDialect })!;
    agent.pin!();
    const { shared } = (await readContext(agent, 'read_sql_context', new AbortController().signal)).result as { shared: { scope: string; sql: string } };
    expect(session.selectionOf(session.getState().activeDocumentId)).toEqual({ from, to });
    return [run && 'sql' in run ? withoutLayout(run.sql) : run, shared.scope, withoutLayout(shared.sql)];
  };

  it.each(['selection', 'caret'])('keeps a %s made while it was formatting on the same statement', async kind => {
    const { a, sql, view, text, step } = await open('delete from x;\nselect 2;');
    await formatDuring(() => (kind === 'caret' ? select(view, 18) : select(view, 15, 23)));
    expect(sql(a)).toBe('DELETE FROM x;\n\nSELECT\n  2;');
    expect(await target(view)).toEqual(['select2', kind === 'caret' ? 'statement' : 'selection', 'select2']);
    step(undo);
    expect([text(), undoDepth(view().state)]).toEqual(['delete from x;\nselect 2;', 0]);
  });

  it.each(['caret', 'selection'])('keeps a %s inside a statement when it is done behind another query', async kind => {
    const { a, b, sql, view, activate, step } = await open('delete from y; insert into x select 2;');
    // Format takes a selection as what to format, so it is made afterwards.
    await formatDuring(() => { select(view, 29, kind === 'caret' ? 29 : 37); activate(b); });
    expect(sql(a)).toBe('DELETE FROM y;\n\nINSERT INTO\n  x\nSELECT\n  2;');
    activate(a);
    expect(await target(view)).toEqual(kind === 'caret' ? ['insertintoxselect2', 'statement', 'insertintoxselect2'] : ['select2', 'selection', 'select2']);
    step(undo);
    expect([sql(a), undoDepth(view().state)]).toEqual(['delete from y; insert into x select 2;', 0]);
  });

  it('keeps a selection that was formatted itself, and the spaces that keep it apart', async () => {
    const { a, sql, view } = await open('insert into x select 2 , 3 ;');
    select(view, 14, 27);
    await formatDuring(() => undefined);
    expect(sql(a)).toBe('insert into x SELECT\n  2,\n  3 ;');
    expect(await target(view)).toEqual(['select2,3', 'selection', 'select2,3']);
    select(view, 13, 14);
    await formatDuring(() => undefined);
    expect(sql(a)).toBe('insert into x SELECT\n  2,\n  3 ;');
  });

  it('does not format when Run would then send more than before', async () => {
    const { a, sql, view } = await open('select 1 ;');
    // The selected space goes away, which would leave a caret in the statement.
    await formatDuring(() => select(view, 8, 9));
    expect(sql(a)).toBe('select 1 ;');
    expect(screen.getByRole('alert').textContent).toMatch(/^Not formatted/);
    expect(view().state.selection.main).toMatchObject({ from: 8, to: 9 });
  });

  it('means the same SQL afterwards wherever the caret or selection is', async () => {
    const script = '  -- c\nselect 1;select 2 ;\n\n/* a\n b */ select \'x  y\', b from t;; select 3 -- end\n';
    const formatted = await formatSql(script);
    if ('error' in formatted) throw new Error(formatted.error);
    const runs = (sql: string, range: { from: number; to: number }) => {
      const found = mysqlDialect.runTarget(sql, range, 'current');
      return found && 'sql' in found ? withoutLayout(found.sql) : null;
    };
    const wrong: string[] = [];
    for (let from = 0; from <= script.length; from += 1) for (let to = from; to <= script.length; to += 1) {
      const kept = formattedRange({ from, to }, 0, script, formatted.text)!;
      const same = withoutLayout(formatted.text.slice(kept.from, kept.to)) === withoutLayout(script.slice(from, to));
      const vanished = from !== to && kept.from === kept.to && !script.slice(from, to).trim();
      if (!same || (!vanished && runs(script, { from, to }) !== runs(formatted.text, kept))) wrong.push(`${from}-${to}`);
    }
    expect(wrong).toEqual([]);
    expect(formattedRange({ from: 0, to: 6 }, 0, 'select 1', 'SELECT 2')).toBeNull();
  });

  it('says nothing about a query that has changed since', async () => {
    const { a, view } = await open("select 'open");
    await formatDuring(() => act(() => { view().dispatch({ changes: { from: 12, insert: "';" } }); }));
    expect(screen.queryByRole('alert')).toBeNull();
    await formatDuring(() => undefined);
    await waitFor(() => expect(session.revisionOf(a)).toBe(2));
  });
});

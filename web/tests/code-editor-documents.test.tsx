import { StrictMode } from 'react';
import { redo, undo, undoDepth } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sqlApi } from '../src/api/sqlApi';
import { readContext } from '../src/assistant/targets';
import { sqlEditorTarget } from '../src/assistant/workspaceTargets';
import { WorkspaceView } from '../src/components/workspace/WorkspaceView';
import { ConnectionsContext } from '../src/context/ConnectionsContext';
import type { ConnectionProfile } from '../src/models/sql';
import { newWorkspaceId } from '../src/models/workspace';
import { mysqlDialect } from '../src/sql/dialects';
import { SqlWorkspaceSession } from '../src/workspaces/SqlWorkspaceSession';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: {
  createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn(), administrationCatalog: vi.fn(),
} }));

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
    target.delivered!();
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

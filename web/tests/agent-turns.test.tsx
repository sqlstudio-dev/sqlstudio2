import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sqlApi } from '../src/api/sqlApi';
import { DEFAULT_AGENT_PREFS } from '../src/assistant/agentTabs';
import type { AgentWorkspace } from '../src/assistant/agentWorkspaces';
import { AgentsPanel } from '../src/components/agents/AgentsPanel';
import { WorkspaceView } from '../src/components/workspace/WorkspaceView';
import { ConnectionsContext } from '../src/context/ConnectionsContext';
import { newWorkspaceId } from '../src/models/workspace';
import type { ConnectionProfile } from '../src/models/sql';
import { SqlWorkspaceSession } from '../src/workspaces/SqlWorkspaceSession';
import { agentWorkspace } from './support/agentWorkspace';
import { FakeAgentHost, read, sqlEdit } from './support/fakeAgentHost';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: { createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn() } }));

const connection: ConnectionProfile = { id: 'c', name: 'Demo', type: 'mysql', host: 'db', port: 3306, username: 'u', database: 'shop',
  default: false, lastConnected: null, options: {}, assistantId: 'grant', assistantAccess: 'read' };
const done = { type: 'turn.completed', turn: 't', status: 'completed' };
const query = { ...read('t', 'q', 0, 'run_query'), input: { sql: 'SELECT 1' } };
const consoleEdit = { type: 'proposal', turn: 't', proposal: 'p', tool: 'propose_console_input', revision: 0, change: { summary: 'Example', sql: 'SELECT 2' } };

const sessions: SqlWorkspaceSession[] = [];
beforeEach(() => {
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(sqlApi.closeSession).mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  for (const session of sessions.splice(0)) session.dispose();
  vi.clearAllMocks(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear();
});

/** An open SQL Editor with the queries "Query 1" and "Query 2", the first shown. */
function editor(first = 'select 1;') {
  const session = new SqlWorkspaceSession('editor', connection, 'p', () => undefined,
    [{ kind: 'query', title: 'Query 1', sql: first }, { kind: 'query', title: 'Query 2', sql: 'select 2;' }]);
  sessions.push(session);
  const [one, two] = session.getState().documents.map(document => document.id);
  session.activateDocument(one);
  const sql = (id: string) => { const found = session.getState().documents.find(item => item.id === id); return found?.kind === 'query' ? found.sql : null; };
  return { session, one, two, sql, workspace: agentWorkspace(session, connection) };
}
function notebook() {
  const session = new SqlWorkspaceSession('notebook', connection, 'p', () => undefined);
  sessions.push(session);
  return { session, workspace: agentWorkspace(session, connection) };
}

const panel = (workspace: AgentWorkspace, open = true) => <AgentsPanel open={open} workspaces={[workspace]} shown={workspace.key} onHide={() => undefined} />;
const saved = { state: { status: 'ready' as const, plugins: [], error: null, connections: [connection] },
  reload: vi.fn(), add: vi.fn(), update: vi.fn(), remove: vi.fn(), importXml: vi.fn(), setMcpAccess: vi.fn(), markUsed: vi.fn() };
/** The console itself beside the panel. */
function withConsole(session: SqlWorkspaceSession, workspace: AgentWorkspace) {
  const id = newWorkspaceId();
  return (open: boolean) => <ConnectionsContext.Provider value={saved}>
    <WorkspaceView session={session} labelledBy="console" tab={{ id, tool: 'console', connection, connectionId: connection.id, profileRemoved: false }} />
    {panel(workspace, open)}
    <input aria-label="Elsewhere" />
  </ConnectionsContext.Provider>;
}

type Name = 'Codex' | 'Claude Code';
const box = (name: Name = 'Codex') => screen.getByRole<HTMLTextAreaElement>('textbox', { name: `Message ${name}` });
const ask = async (text: string, name: Name = 'Codex') => {
  if (name === 'Claude Code') fireEvent.click(screen.getByRole('tab', { name: /Claude Code/ }));
  await waitFor(() => expect(box(name).disabled).toBe(false));
  fireEvent.change(box(name), { target: { value: text } });
  fireEvent.click(await waitFor(() => {
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
    expect(send.disabled).toBe(false);
    return send;
  }));
};
const autoApprove = () => localStorage.setItem('endless.agents.tabs', JSON.stringify({ version: 1, ...DEFAULT_AGENT_PREFS, autoApprove: true }));
const newConversation = () => screen.getByRole<HTMLButtonElement>('button', { name: 'New conversation' });
const card = () => screen.getByRole('region', { name: 'Agent proposal' });

describe('an active turn', () => {
  /** Brings one conversation into one state and nothing else; returns what lets the held request go on. */
  const states: Record<string, { name?: Name; status: string; applied?: boolean; enter: (host: FakeAgentHost) => Promise<void | (() => void)> }> = {
    'opening its session': { status: 'starting', enter: async host => {
      host.held.add('open');
      await ask('Work');
      return () => { host.held.clear(); };
    } },
    'starting its answer': { status: 'starting', enter: async host => {
      host.held.add('start');
      await ask('Work');
      await waitFor(() => expect(host.calls('open')).toHaveLength(1));
      return () => { host.held.clear(); };
    } },
    'running': { status: 'running', enter: async host => {
      host.script('codex', []);
      await ask('Work');
      await waitFor(() => expect(host.calls('poll').length).toBeGreaterThan(0));
    } },
    'waiting for permission': { status: 'permission', enter: async host => {
      host.script('codex', [[query]]);
      await ask('Work');
      await screen.findByRole('button', { name: 'Allow' });
    } },
    'reading the database': { status: 'reading', enter: async host => {
      vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)));
      host.script('codex', [[query]]);
      await ask('Work');
      fireEvent.click(await screen.findByRole('button', { name: 'Allow' }));
    } },
    'checking a proposal': { status: 'review', enter: async host => {
      host.script('codex', [[sqlEdit('t', 'p', 0, 'SELECT 9')]]);
      await ask('Work');
      await screen.findByText('Checking the proposal…');
    } },
    'showing a proposal to review': { status: 'review', enter: async host => {
      host.script('codex', [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'SELECT 9')]]);
      await ask('Work');
      await screen.findByRole('button', { name: 'Apply to query' });
    } },
    'claiming a proposal': { name: 'Claude Code', status: 'review', enter: async host => {
      const claim = Promise.withResolvers<void>();
      host.duringClaim = () => claim.promise;
      host.script('claude', [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'SELECT 9')]]);
      await ask('Work', 'Claude Code');
      fireEvent.click(await screen.findByRole('button', { name: 'Apply to query' }));
      await waitFor(() => expect(host.calls('claimProposal')).toHaveLength(1));
      return () => claim.resolve();
    } },
    'delivering an outcome': { status: 'review', applied: true, enter: async host => {
      const outcome = Promise.withResolvers<void>();
      host.duringResolve = () => outcome.promise;
      host.script('codex', [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'SELECT 9')]]);
      await ask('Work');
      fireEvent.click(await screen.findByRole('button', { name: 'Apply to query' }));
      await waitFor(() => expect(host.duringResolve).toBeUndefined());
      return () => outcome.resolve();
    } },
    'holding an outcome it could not deliver': { status: 'review', applied: true, enter: async host => {
      host.lostOutcomes = 1;
      host.script('codex', [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'SELECT 9')]]);
      await ask('Work');
      fireEvent.click(await screen.findByRole('button', { name: 'Apply to query' }));
      await screen.findByRole('button', { name: 'Send outcome again' });
    } },
  };

  it.each(Object.entries(states))('keeps its conversation and its provider tab while %s, until Stop ends it', async (label, { name = 'Codex', status, applied, enter }) => {
    const { workspace, one, sql } = editor();
    if (label === 'checking a proposal') {
      const { resolve } = workspace;
      workspace.resolve = () => ({ ...resolve()!, prepare: () => new Promise(() => undefined) });
    }
    const host = new FakeAgentHost().install();
    render(panel(workspace));
    const release = await enter(host);
    try {
      const tab = screen.getByRole('tab', { name: new RegExp(name) });
      const close = () => screen.getByRole('button', { name: `Close the ${name} tab` });
      await waitFor(() => expect(tab.querySelector('.agent-dot')?.getAttribute('data-status')).toBe(status));
      expect(close().getAttribute('aria-disabled')).toBe('true');
      expect(close().title).toMatch(/^Stop /);
      fireEvent.click(close());
      fireEvent.keyDown(tab, { key: 'Delete' });
      expect(screen.getAllByRole('tab')).toHaveLength(2);
      expect(newConversation().disabled).toBe(true);
      expect(newConversation().title).toMatch(/^Stop the answer/);
      fireEvent.click(screen.getByRole('button', { name: 'Add' }));
      expect(screen.getByRole('menuitem', { name: 'New conversation' }).getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(screen.getByRole('menuitem', { name: 'New conversation' }));
      expect(screen.getByText('Work')).toBeTruthy();
      expect(host.calls('close')).toHaveLength(0);

      fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    } finally { release?.(); }
    expect(await screen.findByText('Stopped.')).toBeTruthy();
    await waitFor(() => expect(newConversation().disabled).toBe(false));
    expect(screen.getByRole('button', { name: `Close the ${name} tab` }).getAttribute('aria-disabled')).toBe('false');
    expect(screen.queryByRole('button', { name: /Allow|Apply to query|Send outcome again/ })).toBeNull();
    expect(sql(one)).toBe(applied ? 'SELECT 9;' : 'select 1;');
    if (applied) expect(within(card()).getByText('Applied to the query. Undo reverts it.')).toBeTruthy();
    else expect(screen.queryByRole('region', { name: 'Agent proposal' })).toBeNull();
    // A session that opened for a message stopped meanwhile has no use; every other one goes on with the next message.
    if (label === 'opening its session') await waitFor(() => expect(host.calls('close')).toHaveLength(1));
    else expect(host.calls('cancel')).toHaveLength(1);
    expect(host.calls('start')).toHaveLength(label === 'opening its session' ? 0 : 1);
    await ask('Next', name);
    await waitFor(() => expect(host.calls('start').at(-1)?.args.prompt).toBe('Next'));
    expect(host.calls('open')).toHaveLength(label === 'opening its session' ? 2 : 1);
    await waitFor(() => expect(host.calls('poll').length).toBeGreaterThan(0));
  });

  it('leaves nothing locked or to be sent when the answer ends before its outcome was delivered', async () => {
    const { workspace } = editor();
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'SELECT 9')]]);
    host.lostOutcomes = 1;
    render(panel(workspace));
    await ask('Work');
    fireEvent.click(await screen.findByRole('button', { name: 'Apply to query' }));
    await screen.findByRole('button', { name: 'Send outcome again' });
    host.push('codex1', [{ ...done, status: 'cancelled' }]);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Send outcome again' })).toBeNull());
    expect(within(card()).getByText('Applied to the query. Undo reverts it.')).toBeTruthy();
    expect(screen.getByText('The change was applied, but the agent stopped before it heard that.')).toBeTruthy();
    expect(newConversation().disabled).toBe(false);
    fireEvent.click(within(card()).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('is about the query shown when the first message was sent, even if another one is shown at once', async () => {
    const { workspace, session, two } = editor();
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'c', 0)]]);
    render(panel(workspace));
    await waitFor(() => expect(box().disabled).toBe(false));
    fireEvent.change(box(), { target: { value: 'Explain' } });
    act(() => {
      box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      session.activateDocument(two);
    });
    expect(document.querySelector('.agent-about')?.textContent).toBe('About Query 1');
    await waitFor(() => expect(host.calls('toolResult')[0]?.args.result).toMatchObject({ document: { title: 'Query 1' } }));
  });
});

describe('what a proposal is shown for', () => {
  it('keeps the query and the applied outcome of a failed session, which nothing can send any more', async () => {
    const { workspace, session, one, two, sql } = editor();
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'SELECT 9')]]).script('codex', []);
    host.lostOutcomes = 1;
    render(panel(workspace));
    await ask('Rewrite');
    fireEvent.click(await screen.findByRole('button', { name: 'Apply to query' }));
    await screen.findByRole('button', { name: 'Send outcome again' });
    act(() => session.activateDocument(two));
    host.lostPolls = 1;
    await screen.findByText(/Could not reach Codex/);
    expect(within(card()).getByText('Demo · Query 1')).toBeTruthy();
    expect(within(card()).getByText('Applied to the query. Undo reverts it.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send outcome again' })).toBeNull();

    await ask('And this one');
    await waitFor(() => expect(host.calls('start')).toHaveLength(2));
    expect(screen.queryByRole('button', { name: 'Send outcome again' })).toBeNull();
    expect(screen.queryByText('Demo · Query 2')).toBeNull();
    expect(host.calls('resolve')).toHaveLength(0);
    expect([sql(one), sql(two)]).toEqual(['SELECT 9;', 'select 2;']);
  });
});

describe('SQL the agent never received', () => {
  it.each(['too large', 'late'])('cannot be replaced after a read that was %s, not even by Auto', async how => {
    autoApprove();
    const long = 'ż'.repeat(8192);
    const { workspace, session, one, sql } = editor(`select 1;\n${long}`);
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'c', 0)]]);
    render(panel(workspace));
    await ask('Rewrite');
    // The first read arrives, so an older range is there to be used by mistake.
    await waitFor(() => expect(host.calls('toolResult')[0]?.args.result).toMatchObject({ shared: { sql: 'select 1' } }));
    if (how === 'late') host.lateResults = 1;
    else session.setSelection(one, { from: 10, to: 10 + long.length });
    host.push('codex1', [read('t', 'd', 0)], [sqlEdit('t', 'p', 0, 'SELECT 9')]);
    await waitFor(() => expect(host.calls('resolve').map(call => call.args)).toEqual([
      expect.objectContaining({ decision: 'invalid', detail: 'Call read_sql_context first; an edit replaces the SQL it shared.' })]));
    if (how === 'too large') expect(host.calls('toolResult')[1].args.result).toMatchObject({ error: 'too_large' });
    expect(sql(one)).toBe(`select 1;\n${long}`);
  });
});

describe('beside the console', () => {
  it('runs console SQL only from the console, whatever is pressed in the panel', async () => {
    const { session, workspace } = notebook();
    vi.mocked(sqlApi.createSession).mockResolvedValue({ ...connection, sessionId: 'live', connectionId: connection.id });
    vi.mocked(sqlApi.execute).mockResolvedValue({ type: 'resultset', columns: [], rows: [], returnedRows: 0, truncated: false, warningCount: 0, executionTimeMs: 1 });
    await act(async () => session.start());
    session.setSql('select 123;');
    const host = new FakeAgentHost().install().script('codex', [[done], [done], [done]]);
    render(withConsole(session, workspace)(true));
    const keys = [{ ctrlKey: true }, { metaKey: true }, { ctrlKey: true, shiftKey: true }, { metaKey: true, shiftKey: true }];
    const pressEverywhere = () => {
      for (const control of within(document.getElementById('agents-panel')!).getAllByRole('button')) for (const key of keys) fireEvent.keyDown(control, { key: 'Enter', ...key });
      // A control that went away leaves the focus on the page itself.
      for (const key of keys) fireEvent.keyDown(document.body, { key: 'Enter', ...key });
    };
    await waitFor(() => expect(box().disabled).toBe(false));
    pressEverywhere();
    // The first message, and one in an established conversation.
    for (const [index, key] of keys.slice(0, 2).entries()) {
      fireEvent.change(box(), { target: { value: `Message ${index}` } });
      fireEvent.keyDown(box(), { key: 'Enter', ...key });
      await waitFor(() => expect(host.calls('start')).toHaveLength(index + 1));
      await screen.findByRole('button', { name: 'Send again' });
    }
    for (const key of keys) fireEvent.keyDown(box(), { key: 'Enter', ...key });
    pressEverywhere();
    expect(sqlApi.execute).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByLabelText('SQL command'), { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(vi.mocked(sqlApi.execute).mock.calls.map(call => call.slice(0, 2))).toEqual([['live', 'select 123;']]));
  });

  it('shows one row-sharing choice, the current conversation\'s, after each New conversation', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { workspace } = notebook();
    const context = read('t', 'c', 0, 'read_console_context');
    const host = new FakeAgentHost().install();
    for (let index = 0; index < 3; index++) host.script('codex', [[context], [done], [{ ...context, call: 'd' }], [done]]);
    render(panel(workspace));
    const shared = () => host.calls('toolResult').map(call => (call.args.result as { sampleShared: boolean }).sampleShared);
    for (let round = 0; round < 3; round++) {
      expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
      await ask('First');
      await screen.findByRole('button', { name: 'Send again' });
      const [toggle, ...others] = screen.getAllByRole<HTMLInputElement>('checkbox');
      expect([toggle.checked, others.length]).toEqual([false, 0]);
      fireEvent.click(toggle);
      expect(toggle.checked).toBe(true);
      await ask('Second');
      await waitFor(() => expect(shared()).toHaveLength(round * 2 + 2));
      await screen.findByRole('button', { name: 'Send again' });
      await waitFor(() => expect(newConversation().disabled).toBe(false));
      fireEvent.click(newConversation());
    }
    expect(shared()).toEqual([false, true, false, true, false, true]);
    expect(errors.mock.calls.filter(call => String(call[0]).includes('same key'))).toEqual([]);
  });

  it.each(['shown', 'panel hidden', 'other provider'])('applies an accepted edit after a slow confirmation, taking focus only when still on screen (%s)', async where => {
    const { session, workspace } = notebook();
    const host = new FakeAgentHost().install().script('claude', [[consoleEdit]]);
    const claim = Promise.withResolvers<void>();
    host.duringClaim = () => claim.promise;
    const tree = withConsole(session, workspace);
    const view = render(tree(true));
    await ask('SQL', 'Claude Code');
    fireEvent.click(await screen.findByRole('button', { name: 'Put in console input' }));
    await waitFor(() => expect(host.calls('claimProposal')).toHaveLength(1));
    if (where === 'panel hidden') view.rerender(tree(false));
    if (where === 'other provider') fireEvent.click(screen.getByRole('tab', { name: /Codex/ }));
    const elsewhere = screen.getByLabelText('Elsewhere');
    elsewhere.focus();
    claim.resolve();
    const input = screen.getByLabelText('SQL command');
    await waitFor(() => expect(input).toHaveProperty('value', 'SELECT 2'));
    await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual(['accept']));
    expect(document.activeElement).toBe(where === 'shown' ? input : elsewhere);
  });
});

import { StrictMode } from 'react';
import { undo, undoDepth } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sqlApi } from '../src/api/sqlApi';
import { DEFAULT_AGENT_PREFS } from '../src/assistant/agentTabs';
import { assistantClient, BoundSession } from '../src/assistant/client';
import type { AgentTarget } from '../src/assistant/targets';
import type { AgentWorkspace } from '../src/assistant/agentWorkspaces';
import { AgentsPanel } from '../src/components/agents/AgentsPanel';
import { WorkspaceView } from '../src/components/workspace/WorkspaceView';
import { ConnectionsContext } from '../src/context/ConnectionsContext';
import { newWorkspaceId } from '../src/models/workspace';
import type { ConnectionProfile } from '../src/models/sql';
import { SqlWorkspaceSession } from '../src/workspaces/SqlWorkspaceSession';
import { agentWorkspace, fixedWorkspace } from './support/agentWorkspace';
import { consoleRead, FakeAgentHost, read, sqlEdit } from './support/fakeAgentHost';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: { createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn(), administrationCatalog: vi.fn() } }));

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

const panel = (workspace: AgentWorkspace, open = true, shown: string | null = workspace.key) =>
  <AgentsPanel open={open} workspaces={[workspace]} shown={shown} onHide={() => undefined} />;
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
/** Waits until the card says so: the helper has heard an outcome before the page shows it. */
const told = (text: string) => waitFor(() => expect(within(card()).getByText(text)).toBeTruthy());

describe('an active turn', () => {
  /** Brings one conversation into one state and nothing else; returns what lets the held request go on. */
  const states: Record<string, { name?: Name; status: string; applied?: boolean; enter: (host: FakeAgentHost) => Promise<void | (() => void)> }> = {
    'opening its session': { status: 'starting', enter: async host => {
      host.held.add('open');
      await ask('Work');
      await waitFor(() => expect(host.working).toBe('open'));
      return () => { host.held.clear(); };
    } },
    'starting its answer': { status: 'starting', enter: async host => {
      host.held.add('start');
      await ask('Work');
      await waitFor(() => expect(host.working).toBe('start'));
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
      host.script('codex', [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'SELECT 9')]]);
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
    await waitFor(() => expect(screen.getByRole('button', { name: `Close the ${name} tab` }).getAttribute('aria-disabled')).toBe('false'));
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

  it('is cancelled when Stop is pressed after the answer started but before the page shows that', async () => {
    const { workspace } = editor();
    const host = new FakeAgentHost().install();
    host.held.add('start');
    render(<StrictMode>{panel(workspace)}</StrictMode>);
    await ask('Work');
    await waitFor(() => expect(host.working).toBe('start'));
    const stop = screen.getByRole('button', { name: 'Stop' });
    // Inside act nothing renders until it ends, so the button pressed still belongs to the starting state.
    await act(async () => {
      host.held.clear();
      while (!host.calls('start').length) await new Promise(resolve => setTimeout(resolve, 5));
      await new Promise(resolve => setTimeout(resolve));
      expect(screen.getByText('Starting Codex…')).toBeTruthy();
      stop.click();
    });
    expect(await screen.findByText('Stopped.')).toBeTruthy();
    expect(host.calls('cancel')).toHaveLength(1);
    await waitFor(() => expect(newConversation().disabled).toBe(false));
    await ask('Next');
    await waitFor(() => expect(host.calls('poll').length).toBeGreaterThan(0));
    expect(host.calls('open')).toHaveLength(1);
  });

  it.each(['the same conversation', 'a new conversation'])('closes an abandoned session before %s opens another one, with a single free place', async where => {
    const { workspace } = editor();
    const host = new FakeAgentHost().install();
    host.capacity = 1;
    host.held.add('open');
    render(panel(workspace));
    await ask('Work');
    await waitFor(() => expect(host.working).toBe('open'));
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    if (where === 'a new conversation') fireEvent.click(newConversation());
    // Sent at once, while the first session is still opening.
    fireEvent.change(box(), { target: { value: 'Next' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(screen.getByText('Next')).toBeTruthy();
    host.held.clear();
    await waitFor(() => expect(host.calls('poll').length).toBeGreaterThan(0));
    expect(host.requests.map(request => request.op).filter(op => /open|close|start/.test(op))).toEqual(['open', 'close', 'open', 'start']);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['the bar', 'the + menu'])('is not dropped by New conversation in %s right after sending, before the page shows the turn', async where => {
    const { workspace } = editor();
    const host = new FakeAgentHost().install().script('codex', [[done]]);
    render(panel(workspace));
    await ask('One');
    await screen.findByRole('button', { name: 'Send again' });
    await waitFor(() => expect(newConversation().disabled).toBe(false));
    fireEvent.change(box(), { target: { value: 'Two' } });
    if (where === 'the + menu') fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    const drop = where === 'the bar' ? newConversation() : screen.getByRole('menuitem', { name: 'New conversation' });
    const send = screen.getByRole('button', { name: 'Send' });
    // Inside act nothing renders until it ends, so the control pressed still belongs to the idle conversation.
    act(() => { send.click(); expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull(); drop.click(); });
    expect(screen.getByText('Two', { selector: '.agent-user' })).toBeTruthy();
    expect(newConversation().disabled).toBe(true);
    await waitFor(() => expect(host.calls('start')).toHaveLength(2));
    expect(host.calls('close')).toHaveLength(0);
    host.push('codex1', [done]);
    await screen.findByRole('button', { name: 'Send again' });
    fireEvent.click(newConversation());
    expect(screen.queryByText('Two')).toBeNull();
    await ask('Three');
    await waitFor(() => expect(host.calls('start')).toHaveLength(3));
  });

  it.each(['Send', 'Send again'])('does not start with %s right after New conversation, before the page shows the empty one', async how => {
    const { workspace } = editor();
    const host = new FakeAgentHost().install().script('codex', [[done]]);
    render(panel(workspace));
    await ask('One');
    const again = await screen.findByRole('button', { name: 'Send again' });
    await waitFor(() => expect(newConversation().disabled).toBe(false));
    fireEvent.change(box(), { target: { value: 'Two' } });
    const send = how === 'Send' ? screen.getByRole('button', { name: 'Send' }) : again;
    // Inside act nothing renders until it ends, so the button pressed still belongs to the conversation that is let go.
    act(() => { newConversation().click(); expect(again.isConnected).toBe(true); send.click(); });
    expect([screen.queryByText('One'), screen.queryByRole('button', { name: 'Stop' }), box().value]).toEqual([null, null, 'Two']);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(screen.getByText('Two', { selector: '.agent-user' })).toBeTruthy();
    await waitFor(() => expect(host.calls('start').map(call => call.args.prompt)).toEqual(['One', 'Two']));
    expect(host.calls('open')).toHaveLength(2);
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
      expect.objectContaining({ decision: 'invalid', detail: 'Call read_sql_context first; a proposal can only change what that read has shared.' })]));
    if (how === 'too large') expect(host.calls('toolResult')[1].args.result).toMatchObject({ error: 'too_large' });
    expect(sql(one)).toBe(`select 1;\n${long}`);
  });
});

describe('content this session never received', () => {
  const proposal = (tool: string, change: object) => ({ type: 'proposal', turn: 't', proposal: 'p', tool, revision: 0, change: { summary: 'Example', ...change } });
  const kinds = {
    sql: { read: 'read_sql_context', change: proposal('propose_sql_edit', { replacement: 'SELECT 9' }), open: () => {
      const { workspace, one, sql } = editor();
      return { workspace, content: () => sql(one), before: 'select 1;', after: 'SELECT 9;' };
    } },
    console: { read: 'read_console_context', change: proposal('propose_console_input', { sql: 'SELECT 9' }), open: () => {
      // Empty: that is content as well, and has to be read like any other.
      const { workspace, session } = notebook();
      return { workspace, content: () => (session.getState().documents[0] as { sql: string }).sql, before: '', after: 'SELECT 9' };
    } },
    model: { read: 'read_model', change: proposal('propose_model_changes', { operations: [{ op: 'rename_table', table: 't1', name: 'new' }] }), open: () => {
      let content = 'model';
      const target: AgentTarget = {
        shares: 'Model', read: async () => ({ model: {} }),
        binding: { target: { kind: 'model', workspace: 'k', document: 'm1' }, revision: () => 0, subscribe: () => () => undefined },
        prepare: async () => ({ status: 'ready', review: { kind: 'model', items: [], warnings: [], issues: [], script: '' }, outdated: () => null,
          apply: () => { content = 'changed'; return { ok: true, message: 'Applied.' }; } }),
      };
      return { workspace: fixedWorkspace(target), content: () => content, before: 'model', after: 'changed' };
    } },
  };

  it.each(['sql', 'console', 'model'] as const)('cannot be changed in the %s, but can after a read', async kind => {
    autoApprove();
    const { read: tool, change, open } = kinds[kind];
    const { workspace, content, before, after } = open();
    const host = new FakeAgentHost().install().script('codex', [[change]]);
    render(panel(workspace));
    await ask('Rewrite');
    await waitFor(() => expect(host.calls('resolve').map(call => call.args)).toEqual([
      expect.objectContaining({ decision: 'invalid', detail: `Call ${tool} first; a proposal can only change what that read has shared.` })]));
    expect(content()).toBe(before);
    host.push('codex1', [read('t', 'c', 0, tool)], [{ ...change, proposal: 'p2' }]);
    await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual(['invalid', 'accept']));
    expect(content()).toBe(after);
  });

  it.each(['sql', 'console', 'model'] as const)('cannot be changed in the %s by a session that replaced the one that read it', async kind => {
    autoApprove();
    const { read: tool, change, open } = kinds[kind];
    const { workspace, content, before } = open();
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'c', 0, tool)]]).script('codex', [[change]]);
    render(panel(workspace));
    await ask('Explain');
    await waitFor(() => expect(host.calls('toolResult')).toHaveLength(1));
    host.lostPolls = 1;
    await screen.findByText(/Could not reach Codex/);
    await ask('Rewrite');
    await waitFor(() => expect(host.calls('resolve', 'codex').map(call => [call.session, call.args.decision])).toEqual([['codex2', 'invalid']]));
    expect(content()).toBe(before);
  });

  it.each(['sql', 'console', 'model'] as const)('cannot be changed in the %s after a read that failed at the same revision', async kind => {
    autoApprove();
    const { read: tool, change, open } = kinds[kind];
    const { workspace, content, before } = open();
    const { resolve } = workspace;
    let size = 1;
    workspace.resolve = () => { const target = resolve()!; return { ...target, read: async (...args) => ({ ...await target.read(...args), padding: 'x'.repeat(size) }) }; };
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'c', 0, tool)]]);
    render(panel(workspace));
    await ask('Rewrite');
    await waitFor(() => expect(host.calls('toolResult')).toHaveLength(1));
    size = 60_000;
    host.push('codex1', [read('t', 'd', 0, tool)], [change]);
    await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual(['invalid']));
    expect(host.calls('toolResult')[1].args.result).toMatchObject({ error: 'too_large' });
    expect(content()).toBe(before);
  });

  it('neither becomes known nor is forgotten through reads of something else', async () => {
    autoApprove();
    const { read: tool, change, open } = kinds.model;
    const { workspace, content, before, after } = open();
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'a', 0, 'read_model_types')], [change]]);
    render(panel(workspace));
    await ask('Rename');
    await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual(['invalid']));
    expect(content()).toBe(before);
    host.push('codex1', [read('t', 'b', 0, tool)], [read('t', 'c', 0, 'read_model_types')],
      [{ ...read('t', 'd', 0, 'run_query'), input: { sql: 'SELECT 1' } }], [{ ...change, proposal: 'p2' }]);
    await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual(['invalid', 'accept']));
    expect(host.calls('toolResult')).toHaveLength(4);
    expect(content()).toBe(after);
  });

  it('includes the part of a long console input that a read cuts off', async () => {
    autoApprove();
    const { workspace, session } = notebook();
    const long = `select '${'x'.repeat(9_000)}'`;
    session.setSql(long);
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'c', 1, 'read_console_context')], [{ ...kinds.console.change, revision: 1 }]]);
    render(panel(workspace));
    await ask('Rewrite');
    await waitFor(() => expect(host.calls('resolve').map(call => call.args)).toEqual([
      expect.objectContaining({ decision: 'invalid', detail: expect.stringMatching(/longer than the 8192 characters/) })]));
    expect(session.getState().documents[0]).toMatchObject({ sql: long });
  });

  it('is not needed to propose a new query', async () => {
    const { workspace } = editor();
    new FakeAgentHost().install().script('codex', [[proposal('propose_new_query', { title: 'Fresh', sql: 'SELECT 9' })]]);
    render(panel(workspace));
    await ask('Write one');
    expect(await screen.findByRole('button', { name: 'Reject' })).toBeTruthy();
  });
});

describe('beside the console', () => {
  /** A connected console with `sql` running until the returned function is called. */
  const running = async (session: SqlWorkspaceSession, workspace: AgentWorkspace, sql: string) => {
    const result = { type: 'resultset' as const, columns: [], rows: [], returnedRows: 0, truncated: false, warningCount: 0, executionTimeMs: 1 };
    const execution = Promise.withResolvers<typeof result>();
    vi.mocked(sqlApi.createSession).mockResolvedValue({ ...connection, sessionId: 'live', connectionId: connection.id });
    vi.mocked(sqlApi.execute).mockReturnValueOnce(execution.promise).mockResolvedValue(result);
    await act(async () => session.start());
    new FakeAgentHost().install();
    render(withConsole(session, workspace)(true));
    await waitFor(() => expect(box().disabled).toBe(false));
    const prompt = screen.getByLabelText<HTMLTextAreaElement>('SQL command');
    prompt.focus();
    fireEvent.change(prompt, { target: { value: sql } });
    fireEvent.keyDown(prompt, { key: 'Enter', ctrlKey: true });
    expect(sqlApi.execute).toHaveBeenCalledTimes(1);
    return { prompt, finish: () => act(async () => { execution.resolve(result); }) };
  };

  it('leaves the keyboard where the user moved it while SQL ran, so that Ctrl+Enter there runs nothing', async () => {
    const { session, workspace } = notebook();
    const { prompt, finish } = await running(session, workspace, 'select 123;');
    fireEvent.change(prompt, { target: { value: 'select 456;' } });
    box().focus();
    await finish();
    expect(document.activeElement).toBe(box());
    fireEvent.keyDown(document.activeElement!, { key: 'Enter', ctrlKey: true });
    expect(sqlApi.execute).toHaveBeenCalledTimes(1);
  });

  it.each(['the prompt', 'the Run button', 'nowhere'])('goes back to the prompt after a run when the keyboard is in %s', async where => {
    const { session, workspace } = notebook();
    const { prompt, finish } = await running(session, workspace, 'select 123;');
    fireEvent.change(prompt, { target: { value: 'select 456;' } });
    if (where === 'nowhere') prompt.blur();
    if (where === 'the Run button') {
      const button = screen.getByRole<HTMLButtonElement>('button', { name: /^Run/ });
      button.disabled = false;
      button.focus();
      expect(document.activeElement).toBe(button);
    }
    await finish();
    expect(document.activeElement).toBe(prompt);
  });

  it('does not take the keyboard when the connection opens after the user moved on', async () => {
    const { session, workspace } = notebook();
    const opened = Promise.withResolvers<never>();
    vi.mocked(sqlApi.createSession).mockReturnValue(opened.promise);
    session.start();
    new FakeAgentHost().install();
    render(withConsole(session, workspace)(true));
    await waitFor(() => expect(box().disabled).toBe(false));
    box().focus();
    await act(async () => { opened.resolve({ ...connection, sessionId: 'live', connectionId: connection.id } as never); });
    expect(session.getState().sessionStatus).toBe('ready');
    expect(document.activeElement).toBe(box());
  });

  it.each(['nowhere', 'on the Run button'])('does not give the keyboard to an input placed by Auto when a run finishes while it is %s, until the user runs it', async where => {
    autoApprove();
    const { session, workspace } = notebook();
    const { prompt, finish } = await running(session, workspace, 'select 123;');
    const revision = session.revisionOf(session.getState().activeDocumentId)!;
    const host = new FakeAgentHost().install().script('codex', [[consoleRead(revision)], [{ ...consoleEdit, revision }]]);
    await ask('Write one');
    act(() => (document.activeElement as HTMLElement).blur());
    await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual(['accept']));
    expect(prompt.value).toBe('SELECT 2');
    const run = screen.getByRole<HTMLButtonElement>('button', { name: /^Run/ });
    if (where !== 'nowhere') { run.disabled = false; run.focus(); }
    await finish();
    expect(document.activeElement).toBe(where === 'nowhere' ? document.body : run);
    fireEvent.click(run);
    await waitFor(() => expect(document.activeElement).toBe(prompt));
    expect(vi.mocked(sqlApi.execute).mock.calls.map(call => call[1])).toEqual(['select 123;', 'SELECT 2']);
  });

  it.each(['writes other SQL', 'undoes it', 'was given the SQL they had'])('gives the keyboard to the prompt when a run finishes after Auto placed an input and the user %s', async what => {
    autoApprove();
    const { session, workspace } = notebook();
    const { prompt, finish } = await running(session, workspace, 'select 123;');
    if (what.startsWith('was given')) fireEvent.change(prompt, { target: { value: 'SELECT 2' } });
    const revision = session.revisionOf(session.getState().activeDocumentId)!;
    const host = new FakeAgentHost().install().script('codex', [[consoleRead(revision)], [{ ...consoleEdit, revision }]]);
    await ask('Write one');
    await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual(['accept']));
    expect(prompt.value).toBe('SELECT 2');
    if (what === 'writes other SQL') fireEvent.change(prompt, { target: { value: 'select 456;' } });
    if (what === 'undoes it') { fireEvent.keyDown(prompt, { key: 'z', ctrlKey: true }); expect(prompt.value).not.toBe('SELECT 2'); }
    act(() => (document.activeElement as HTMLElement).blur());
    await finish();
    expect(document.activeElement).toBe(prompt);
  });

  it('runs SQL from the keyboard only in the prompt and on the Run button', async () => {
    const { session, workspace } = notebook();
    const { prompt, finish } = await running(session, workspace, 'select 1;');
    await finish();
    fireEvent.change(prompt, { target: { value: 'select 456;' } });
    const run = screen.getByRole('button', { name: /^Run/ });
    for (const control of within(screen.getByRole('main')).getAllByRole('button')) if (control !== run) fireEvent.keyDown(control, { key: 'Enter', metaKey: true });
    fireEvent.keyDown(screen.getByRole('main'), { key: 'Enter', ctrlKey: true });
    expect(sqlApi.execute).toHaveBeenCalledTimes(1);
    // Handled here, so the browser does not press the button a second time.
    expect(fireEvent.keyDown(run, { key: 'Enter', metaKey: true })).toBe(false);
    await waitFor(() => expect(sqlApi.execute).toHaveBeenCalledTimes(2));
  });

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

  /** What the user does between pressing Apply and the end of the confirmation, and whether they are then still taken to the console. */
  const meanwhile: Record<string, { taken: boolean; act: (show: (open: boolean) => void) => void }> = {
    'nothing': { taken: true, act: () => undefined },
    'writes the next message': { taken: false, act: () => { box('Claude Code').focus(); fireEvent.change(box('Claude Code'), { target: { value: 'And then' } }); } },
    // The keyboard may have stayed in the composer: WebKit does not move it to a button that is clicked.
    'types on where the keyboard already was': { taken: false, act: () => { fireEvent.keyDown(document.activeElement!, { key: 'a' }); } },
    'goes to another control': { taken: false, act: () => screen.getByLabelText('Elsewhere').focus() },
    'clicks something that takes no focus': { taken: false, act: () => { fireEvent.pointerDown(screen.getByRole('main')); } },
    // As assistive technology does: no pointer, no key.
    'activates something with a click alone': { taken: false, act: () => { fireEvent.click(screen.getByRole('main')); } },
    'hides the panel': { taken: false, act: show => show(false) },
    'shows the other provider': { taken: false, act: () => { fireEvent.click(screen.getByRole('tab', { name: /Codex/ })); } },
  };
  it.each(Object.keys(meanwhile))('applies an accepted edit after a slow confirmation, and Ctrl+Enter then runs nothing unless the user still waited for it (%s)', async what => {
    const { taken, act: action } = meanwhile[what];
    const { session, workspace } = notebook();
    vi.mocked(sqlApi.createSession).mockResolvedValue({ ...connection, sessionId: 'live', connectionId: connection.id });
    vi.mocked(sqlApi.execute).mockResolvedValue({ type: 'resultset', columns: [], rows: [], returnedRows: 0, truncated: false, warningCount: 0, executionTimeMs: 1 });
    await act(async () => session.start());
    const host = new FakeAgentHost().install().script('claude', [[consoleRead()], [consoleEdit]]);
    const claim = Promise.withResolvers<void>();
    host.duringClaim = () => claim.promise;
    const tree = withConsole(session, workspace);
    const view = render(tree(true));
    await ask('SQL', 'Claude Code');
    const apply = await screen.findByRole('button', { name: 'Put in console input' });
    if (what.startsWith('types on')) box('Claude Code').focus(); else apply.focus();
    fireEvent.click(apply);
    await waitFor(() => expect(host.calls('claimProposal')).toHaveLength(1));
    action(open => view.rerender(tree(open)));
    const keyboard = document.activeElement;
    claim.resolve();
    const input = screen.getByLabelText('SQL command');
    await waitFor(() => expect(input).toHaveProperty('value', 'SELECT 2'));
    await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual(['accept']));
    if (taken) { expect(document.activeElement).toBe(input); return; }
    // A card that is settled has no Apply button any more; the keyboard is then nowhere.
    expect(document.activeElement).toBe(keyboard?.isConnected ? keyboard : document.body);
    fireEvent.keyDown(document.activeElement!, { key: 'Enter', ctrlKey: true });
    expect(sqlApi.execute).not.toHaveBeenCalled();
  });

  it.each(['the mouse', 'Enter', 'Space'])('takes the user to an edit applied with %s, whose own events are not moving on', async how => {
    const { session, workspace } = notebook();
    const host = new FakeAgentHost().install().script('claude', [[consoleRead()], [consoleEdit]]);
    const claim = Promise.withResolvers<void>();
    host.duringClaim = () => claim.promise;
    render(withConsole(session, workspace)(true));
    await ask('SQL', 'Claude Code');
    const apply = await screen.findByRole('button', { name: 'Put in console input' });
    if (how === 'the mouse') {
      fireEvent.pointerDown(apply); fireEvent.mouseDown(apply);
      apply.focus();
      fireEvent.pointerUp(apply); fireEvent.mouseUp(apply); fireEvent.click(apply, { detail: 1 });
    } else {
      const key = how === 'Enter' ? 'Enter' : ' ';
      apply.focus();
      fireEvent.keyDown(apply, { key });
      if (how === 'Space') fireEvent.keyUp(apply, { key });
      fireEvent.click(apply, { detail: 0 });
      if (how === 'Enter') fireEvent.keyUp(apply, { key });
    }
    await waitFor(() => expect(host.calls('claimProposal')).toHaveLength(1));
    claim.resolve();
    const input = screen.getByLabelText('SQL command');
    await waitFor(() => expect(input).toHaveProperty('value', 'SELECT 2'));
    expect(document.activeElement).toBe(input);
  });
});

const result = { type: 'resultset' as const, columns: [], rows: [], returnedRows: 0, truncated: false, warningCount: 0, executionTimeMs: 1 };
/** The connected SQL Editor itself beside the panel. */
const withEditor = async (first?: string, strict = false, connected?: Promise<void>) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.mocked(sqlApi.createSession).mockImplementation(async () => { await connected; return { ...connection, sessionId: 'live', connectionId: connection.id }; });
  vi.mocked(sqlApi.execute).mockResolvedValue(result);
  vi.mocked(sqlApi.metadata).mockReturnValue(new Promise(() => undefined));
  const opened = editor(first);
  await act(async () => opened.session.start());
  const id = newWorkspaceId();
  const tree = (open: boolean, shown?: null) => <ConnectionsContext.Provider value={saved}>
    <WorkspaceView session={opened.session} labelledBy="editor" tab={{ id, tool: 'sql-editor', connection, connectionId: connection.id, profileRemoved: false }} />
    {panel(opened.workspace, open, shown)}
  </ConnectionsContext.Provider>;
  const view = render(tree(true), { reactStrictMode: strict });
  await screen.findByTestId('sql-code-editor');
  const content = () => screen.getByTestId('sql-code-editor').querySelector<HTMLElement>('.cm-content')!;
  const cm = () => EditorView.findFromDOM(content())!;
  const { session } = opened;
  return { ...opened, content, cm,
    select: (from: number, to = from) => act(() => { content().focus(); cm().dispatch({ selection: { anchor: from, head: to } }); }),
    show: (open: boolean, shown?: null) => view.rerender(tree(open, shown)),
    unmount: view.unmount,
    active: () => session.getState().documents.find(item => item.id === session.getState().activeDocumentId)!.title,
    titles: () => session.getState().documents.map(item => item.title),
    runs: async () => {
      fireEvent.keyDown(document.activeElement!, { key: 'Enter', ctrlKey: true });
      await waitFor(() => expect(sqlApi.execute).toHaveBeenCalled());
      return vi.mocked(sqlApi.execute).mock.calls.map(call => call[1]);
    } };
};

describe('the message box', () => {
  const senders: Record<string, () => void> = {
    'Enter': () => { shownBox().focus(); fireEvent.change(shownBox(), { target: { value: 'One' } }); fireEvent.keyDown(shownBox(), { key: 'Enter' }); fireEvent.keyDown(document.activeElement!, { key: 'Enter', repeat: true }); },
    'a click on Send that takes the focus': () => { fireEvent.change(shownBox(), { target: { value: 'One' } }); const send = sendButton(); fireEvent.pointerDown(send); send.focus(); fireEvent.click(send); },
    'a click on Send in WebKit': () => { fireEvent.change(shownBox(), { target: { value: 'One' } }); fireEvent.pointerDown(sendButton()); fireEvent.click(sendButton()); },
    'Enter on Send': () => {
      fireEvent.change(shownBox(), { target: { value: 'One' } });
      const send = sendButton();
      send.focus();
      fireEvent.keyDown(send, { key: 'Enter' }); fireEvent.click(send, { detail: 0 });
      fireEvent.keyDown(document.activeElement!, { key: 'Enter', repeat: true });
    },
    'a quick request and Enter': () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add' }));
      const item = screen.getByRole('menuitem', { name: 'Explain this query' });
      item.focus();
      fireEvent.keyDown(item, { key: 'Enter' }); fireEvent.click(item, { detail: 0 });
      // Still held: it chose the request and does not send it.
      fireEvent.keyDown(document.activeElement!, { key: 'Enter', repeat: true });
      expect([document.activeElement, shownBox().value]).toEqual([shownBox(), 'Explain what this query does.']);
      expect(shownBox().selectionStart).toBe(shownBox().value.length);
      fireEvent.keyDown(shownBox(), { key: 'Enter' });
    },
  };
  /** The box of whichever provider is shown. */
  const shownBox = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Message / });
  const sendButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });

  it.each((['Codex', 'Claude Code'] as const).flatMap(name => Object.keys(senders).map(how => [name, how] as const)))('is the same one, with the keyboard, after the first message (%s, %s)', async (name, how) => {
    const host = new FakeAgentHost().install().script(name === 'Codex' ? 'codex' : 'claude', [[done]]);
    render(panel(editor().workspace));
    if (name === 'Claude Code') fireEvent.click(screen.getByRole('tab', { name: /Claude Code/ }));
    await waitFor(() => expect(box(name).disabled).toBe(false));
    const before = box(name);
    senders[how]();
    expect([box(name), document.activeElement, before.value]).toEqual([before, before, '']);
    fireEvent.change(before, { target: { value: 'And then' } });
    await screen.findByRole('button', { name: 'Send again' });
    expect([box(name), document.activeElement, before.value]).toEqual([before, before, 'And then']);
    expect([host.calls('start').length, host.calls('cancel').length]).toEqual([1, 0]);

    // A click in WebKit: the keyboard and the caret stay where they are.
    before.setSelectionRange(3, 3);
    await waitFor(() => expect(newConversation().disabled).toBe(false));
    fireEvent.click(newConversation());
    expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull();
    expect([box(name), document.activeElement, before.value, before.selectionStart]).toEqual([before, before, 'And then', 3]);
  });

  it.each(['waits', 'goes elsewhere', 'goes elsewhere and hides the panel'])('takes no keyboard back when the start fails after the user %s', async what => {
    const host = new FakeAgentHost().install();
    host.capacity = 0;
    host.held.add('open');
    const { workspace } = editor();
    const tree = (open: boolean) => <>{panel(workspace, open)}<input aria-label="Elsewhere" /></>;
    const view = render(tree(true));
    await ask('One');
    const before = box();
    expect(document.activeElement).toBe(before);
    if (what !== 'waits') screen.getByLabelText('Elsewhere').focus();
    if (what.endsWith('hides the panel')) view.rerender(tree(false));
    host.held.clear();
    await screen.findByText(/^Too many agent conversations are open/);
    expect(before.isConnected).toBe(true);
    expect(document.activeElement).toBe(what === 'waits' ? before : screen.getByLabelText('Elsewhere'));
  });
});

describe('a proposed new query', () => {
  const fresh = { type: 'proposal', turn: 't', proposal: 'p', tool: 'propose_new_query', revision: 0, change: { summary: 'New', title: 'Fresh', sql: 'SELECT 999;' } };
  it.each(['hidden', 'shown'])('applied by Auto in a %s conversation, once the user went to another query, leaves that query, the keyboard and what Run executes alone', async where => {
    autoApprove();
    const host = new FakeAgentHost().install().script('codex', []);
    const { session, two, content, show, active, titles, runs } = await withEditor();
    await ask('Write one');
    await waitFor(() => expect(host.calls('poll').length).toBeGreaterThan(0));
    if (where === 'hidden') show(false);
    act(() => session.activateDocument(two));
    content().focus();
    expect(document.activeElement).toBe(content());
    host.push('codex1', [fresh]);
    await waitFor(() => expect(host.calls('resolve').map(call => call.args)).toEqual([
      expect.objectContaining({ decision: 'accept', detail: 'Opened Fresh in a new tab.' })]));
    expect(titles()).toEqual(['Query 1', 'Query 2', 'Fresh']);
    expect([active(), content().textContent]).toEqual(['Query 2', 'select 2;']);
    expect(document.activeElement).toBe(content());
    expect(await runs()).toEqual(['select 2']);
    show(true);
    await told('Opened Fresh in a new tab.');
  });

  it('is shown when the user opened it, but not once they went on to another query during the confirmation', async () => {
    const host = new FakeAgentHost().install().script('claude', [[fresh]]);
    const { session, one, two, content, active, titles, runs } = await withEditor();
    const open = async () => { fireEvent.click(await screen.findByRole('button', { name: 'Open as new query' })); };
    await ask('Write one', 'Claude Code');
    await open();
    await waitFor(() => expect(active()).toBe('Fresh'));
    expect(await within(card()).findByText('Opened Fresh.')).toBeTruthy();

    act(() => session.activateDocument(one));
    const claim = Promise.withResolvers<void>();
    host.duringClaim = () => claim.promise;
    host.push('claude1', [{ ...fresh, proposal: 'p2', change: { ...fresh.change, title: 'Later' } }]);
    await open();
    await waitFor(() => expect(host.calls('claimProposal')).toHaveLength(2));
    act(() => session.activateDocument(two));
    content().focus();
    claim.resolve();
    expect(await within(card()).findByText('Opened Later in a new tab.')).toBeTruthy();
    expect(titles()).toEqual(['Query 1', 'Query 2', 'Fresh', 'Later']);
    expect(active()).toBe('Query 2');
    expect(await runs()).toEqual(['select 2']);
  });

  const named = (title: string, proposal = title) => ({ ...fresh, proposal, change: { ...fresh.change, title, sql: `SELECT '${title}';` } });
  const outcomes = (host: FakeAgentHost) => host.calls('resolve').map(call => call.args.detail);
  const providers = [['Codex', 'codex1'], ['Claude Code', 'claude1']] as const;
  /** With Auto, a message about Query 1 is being answered, sent from the message box by Enter or by a click that takes no focus. */
  const waiting = async (name: Name = 'Codex', how: 'Enter' | 'Send' = 'Enter', { strict = false, from }: { strict?: boolean; from?: () => HTMLElement } = {}) => {
    autoApprove();
    const host = new FakeAgentHost().install().script(name === 'Codex' ? 'codex' : 'claude', [[done]]);
    const opened = await withEditor(undefined, strict);
    await ask('Hello', name);
    await screen.findByRole('button', { name: 'Send again' });
    const send = async (text: string) => {
      const before = host.calls('start').length;
      (from?.() ?? box(name)).focus();
      fireEvent.change(box(name), { target: { value: text } });
      if (how === 'Enter') fireEvent.keyDown(box(name), { key: 'Enter' });
      else { const button = screen.getByRole('button', { name: 'Send' }); fireEvent.pointerDown(button); fireEvent.click(button); }
      await waitFor(() => expect(host.calls('start')).toHaveLength(before + 1));
    };
    await send('Write one');
    return { ...opened, host, send, push: (...events: Record<string, unknown>[]) => host.push(name === 'Codex' ? 'codex1' : 'claude1', ...events.map(event => [event])) };
  };
  type Waiting = Awaited<ReturnType<typeof waiting>>;

  it.each(providers.flatMap(([name]) => [[name, 'Enter'], [name, 'Send']] as const))('is shown by Auto to a user who waits, without the keyboard, and the next message is about it (%s, %s)', async (name, how) => {
    const { host, push, send, active, titles, content, one, sql } = await waiting(name, how);
    expect(document.activeElement).toBe(box(name));
    push(fresh);
    expect(await within(await screen.findByRole('region', { name: 'Agent proposal' })).findByText('Opened Fresh.')).toBeTruthy();
    expect([active(), titles(), content().textContent]).toEqual(['Fresh', ['Query 1', 'Query 2', 'Fresh'], 'SELECT 999;']);
    expect(document.activeElement).toBe(box(name));
    fireEvent.keyDown(document.activeElement!, { key: 'Enter', ctrlKey: true });
    // The running turn goes on with the query it is about.
    push(read('t', 'c', 0));
    await waitFor(() => expect(host.calls('toolResult')[0]?.args.result).toMatchObject({ document: { title: 'Query 1' }, shared: { sql: 'select 1' } }));
    push(sqlEdit('t', 'e', 0, 'select 11'));
    await waitFor(() => expect(outcomes(host)).toHaveLength(2));
    expect(sql(one)).toBe('select 11;');
    push(done);
    expect(active()).toBe('Fresh');
    await screen.findByRole('button', { name: 'Send again' });

    await send('Explain it');
    expect(screen.getByText('Explain it').parentElement!.querySelector('.agent-about')?.textContent).toBe('About Fresh');
    push(read('t', 'c2', 0));
    await waitFor(() => expect(host.calls('toolResult')[1]?.args.result).toMatchObject({ document: { title: 'Fresh' }, shared: { sql: 'SELECT 999' } }));
    expect(sqlApi.execute).not.toHaveBeenCalled();
  });

  it('is shown by Auto for the first message, also when effects run twice', async () => {
    autoApprove();
    new FakeAgentHost().install().script('codex', [[fresh]]);
    const { active } = await withEditor(undefined, true);
    await ask('Write one');
    await waitFor(() => expect(active()).toBe('Fresh'));
  });

  /** Ways to use the conversation while it answers. */
  const using: Record<string, () => void> = {
    'selects text in the transcript': () => {
      const text = screen.getByText('Write one');
      fireEvent.pointerDown(text);
      // The browser gives the keyboard to the nearest panel around the text.
      text.closest<HTMLElement>('[role="tabpanel"]')!.focus();
      fireEvent.click(text);
      getSelection()!.selectAllChildren(text);
      fireEvent.keyDown(document.activeElement!, { key: 'Control' });
      fireEvent.keyDown(document.activeElement!, { key: 'c', metaKey: true });
    },
    'scrolls the transcript': () => {
      const list = screen.getByText('Write one').closest('.agent-transcript')!;
      fireEvent.pointerDown(list); fireEvent.wheel(list); fireEvent.scroll(list);
    },
    'goes through the panel with Tab': () => { fireEvent.keyDown(box(), { key: 'Tab' }); screen.getByRole('button', { name: 'Stop' }).focus(); },
    'switches to another application and back': () => { fireEvent.keyDown(box(), { key: 'Meta' }); fireEvent.blur(window); fireEvent.focusIn(box()); },
    'holds the Enter that sent it': () => { fireEvent.keyDown(box(), { key: 'Enter', repeat: true }); },
    'holds an Enter whose button is gone': () => { box().blur(); fireEvent.keyDown(document.body, { key: 'Enter', repeat: true }); },
    'goes on with Tab from a button that is gone': () => { box().blur(); fireEvent.keyDown(document.body, { key: 'Shift' }); fireEvent.keyDown(document.body, { key: 'Tab', shiftKey: true }); },
  };
  it.each(Object.keys(using))('is shown by Auto to a user who only %s', async what => {
    const { push, active } = await waiting();
    act(using[what]);
    push(fresh);
    await waitFor(() => expect(active()).toBe('Fresh'));
  });

  it.each(['Allow', "Don't allow"])('is shown by Auto after the user pressed %s', async answer => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ columns: [{ name: 'id' }], rows: [[1]], row_count: 1, truncated: false })));
    const { host, push, active } = await waiting();
    push(query);
    const button = await screen.findByRole('button', { name: answer });
    fireEvent.pointerDown(button);
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(host.calls('toolResult')).toHaveLength(1));
    expect(button.isConnected).toBe(false);
    push(fresh);
    await waitFor(() => expect(active()).toBe('Fresh'));
    expect(outcomes(host)).toEqual(['Opened Fresh.']);
  });

  it('is shown when the user turns Auto on while it waits for review', async () => {
    const host = new FakeAgentHost().install().script('codex', [[fresh]]);
    const { active, titles } = await withEditor();
    await ask('Write one');
    await screen.findByRole('button', { name: 'Open as new query' });
    expect(titles()).not.toContain('Fresh');
    const auto = screen.getByRole('button', { name: 'Auto' });
    expect(auto.title).toContain('An SQL edit waits for Apply if Run could then switch to another statement or reach beyond your selection.');
    fireEvent.pointerDown(auto); fireEvent.click(auto);
    await waitFor(() => expect(outcomes(host)).toEqual(['Opened Fresh.']));
    expect(active()).toBe('Fresh');
  });

  /** Ways to move on, and the query then shown when it is not Query 1. */
  const leaving: Record<string, { shows?: string; act: (opened: Waiting) => void }> = {
    'presses in the results': { act: () => { fireEvent.pointerDown(screen.getByRole('region', { name: 'Results' })); } },
    'activates something with a click alone': { act: () => { fireEvent.click(screen.getByRole('main')); } },
    'scrolls the results with the wheel alone': { act: () => { fireEvent.wheel(screen.getByRole('region', { name: 'Results' })); } },
    'scrolls the SQL with the wheel alone': { act: ({ content }) => { fireEvent.wheel(content()); } },
    'presses a key while no control has the keyboard': { act: () => { box().blur(); fireEvent.keyDown(document.body, { key: 'x' }); } },
    'presses Enter while no control has the keyboard': { act: () => { box().blur(); fireEvent.keyDown(document.body, { key: 'Enter' }); } },
    'copies what is selected elsewhere': { act: () => {
      box().blur(); getSelection()!.selectAllChildren(screen.getByRole('region', { name: 'Results' }));
      fireEvent.keyDown(document.body, { key: 'c', ctrlKey: true });
    } },
    'presses a key in the navigator': { act: () => { fireEvent.keyDown(screen.getByRole('tab', { name: 'Schemas' }), { key: 'ArrowRight' }); } },
    'goes to the editor': { act: ({ content }) => act(() => content().focus()) },
    'goes to the editor and back to the message box': { act: ({ content }) => act(() => { content().focus(); box().focus(); }) },
    'looks at another query and comes back': { act: () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Query 2' })); fireEvent.click(screen.getByRole('tab', { name: 'Query 1' })); box().focus();
    } },
    'opens a dialog': { act: () => { fireEvent.click(screen.getByRole('button', { name: 'Close Query 2' })); expect(screen.getByRole('dialog')).toBeTruthy(); } },
    'writes the next message': { act: () => { fireEvent.change(box(), { target: { value: 'And' } }); } },
    'writes something and deletes it': { act: () => { fireEvent.change(box(), { target: { value: 'A' } }); fireEvent.change(box(), { target: { value: '' } }); } },
    'chooses a quick request': { act: () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add' })); fireEvent.click(screen.getByRole('menuitem', { name: 'Explain this query' }));
    } },
    'hides the panel': { act: ({ show }) => show(false) },
    'shows another workspace': { act: ({ show }) => show(true, null) },
    'shows the other provider': { act: () => { fireEvent.click(screen.getByRole('tab', { name: /Claude Code/ })); } },
    // Without any event on the page, as from a native menu.
    'shows another query': { shows: 'Query 2', act: ({ session, two }) => act(() => session.activateDocument(two)) },
  };
  it.each(Object.keys(leaving))('stays in the background with Auto when the user %s', async what => {
    const opened = await waiting();
    const { host, push, active, titles, show, content } = opened;
    leaving[what].act(opened);
    const keyboard = document.activeElement;
    push(fresh);
    await waitFor(() => expect(outcomes(host)).toEqual(['Opened Fresh in a new tab.']));
    expect(titles()).toEqual(['Query 1', 'Query 2', 'Fresh']);
    expect(active()).toBe(leaving[what].shows ?? 'Query 1');
    expect(content().textContent).toBe(leaving[what].shows ? 'select 2;' : 'select 1;');
    expect(document.activeElement).toBe(keyboard);
    show(true);
    fireEvent.click(screen.getByRole('tab', { name: /Codex/ }));
    await told('Opened Fresh in a new tab.');
  });

  it('stays in the background with Auto while the keyboard is still in the editor, where Ctrl+Enter runs the user\'s SQL', async () => {
    let editorContent: HTMLElement | undefined;
    const { host, push, active, content, runs } = await waiting('Codex', 'Send', { from: () => editorContent ??= screen.getByTestId('sql-code-editor').querySelector<HTMLElement>('.cm-content')! });
    expect(document.activeElement).toBe(content());
    push(fresh);
    await waitFor(() => expect(outcomes(host)).toEqual(['Opened Fresh in a new tab.']));
    expect(active()).toBe('Query 1');
    expect(await runs()).toEqual(['select 1']);
  });

  it('stays in the background when the user moves on while Auto waits for the confirmation', async () => {
    const { host, push, active, content } = await waiting('Claude Code');
    const claim = Promise.withResolvers<void>();
    host.duringClaim = () => claim.promise;
    push(fresh);
    await waitFor(() => expect(host.calls('claimProposal')).toHaveLength(1));
    fireEvent.pointerDown(content());
    claim.resolve();
    await waitFor(() => expect(outcomes(host)).toEqual(['Opened Fresh in a new tab.']));
    expect(active()).toBe('Query 1');
  });

  it.each(providers)('is followed by the next one of the same turn, until the user moves on; Send again starts anew (%s)', async name => {
    const { host, push, active, content } = await waiting(name);
    push(named('A'));
    await waitFor(() => expect(outcomes(host)).toEqual(['Opened A.']));
    push(named('B'));
    await waitFor(() => expect(outcomes(host)).toEqual(['Opened A.', 'Opened B.']));
    expect([active(), document.activeElement]).toEqual(['B', box(name)]);
    fireEvent.pointerDown(content());
    push(named('C'));
    await waitFor(() => expect(outcomes(host).at(-1)).toBe('Opened C in a new tab.'));
    push(done);
    expect(active()).toBe('B');

    fireEvent.click(await screen.findByRole('button', { name: 'Send again' }));
    push(named('D'));
    await waitFor(() => expect(outcomes(host).at(-1)).toBe('Opened D.'));
    expect(active()).toBe('D');
    expect(sqlApi.execute).not.toHaveBeenCalled();
  });

  it.each(['before the conversation is on screen', 'before its first answer'])('stays in the background for the first message when the user moves on %s', async when => {
    autoApprove();
    const host = new FakeAgentHost().install();
    host.held.add('open');
    host.script('codex', [[fresh]]);
    const { active, content } = await withEditor(undefined, true);
    await waitFor(() => expect(box().disabled).toBe(false));
    box().focus();
    fireEvent.change(box(), { target: { value: 'Write one' } });
    const enter = () => box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    const leave = () => content().dispatchEvent(new Event('pointerdown', { bubbles: true }));
    // Inside act nothing renders until it ends.
    if (when.startsWith('before the conversation')) act(() => { enter(); leave(); expect(screen.queryByText('Write one', { selector: '.agent-user' })).toBeNull(); });
    else { act(() => { enter(); }); act(() => { leave(); }); }
    host.held.clear();
    await waitFor(() => expect(outcomes(host)).toEqual(['Opened Fresh in a new tab.']));
    expect(active()).toBe('Query 1');
  });

  it.each(['opens and dismisses', 'presses beside', 'clicks the padding of', 'chooses from'])('takes the insert menu of a reply for a part of its conversation, unless the user chooses from it (%s)', async what => {
    autoApprove();
    const host = new FakeAgentHost().install().script('codex', [[{ type: 'text.delta', turn: 't', text: '```sql\nSELECT 7;\n```' }, done]]);
    const { active, session, one } = await withEditor();
    await ask('Query');
    await screen.findByRole('button', { name: 'Send again' });
    await ask('Write one');
    const more = screen.getByRole('button', { name: 'More ways to insert this SQL' });
    fireEvent.pointerDown(more); fireEvent.click(more);
    const item = screen.getByRole('menuitem', { name: 'Open in a new tab' });
    expect(more.closest('[data-agent-workspace]')!.contains(item)).toBe(false);
    fireEvent.wheel(item);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    if (what === 'chooses from') {
      fireEvent.click(item);
      const opened = session.getState().activeDocumentId;
      expect(opened).not.toBe(one);
      act(() => session.closeDocument(opened));
      act(() => session.activateDocument(one));
    } else if (what === 'presses beside') { fireEvent.pointerDown(screen.getByText('Write one')); } else if (what.startsWith('clicks')) {
      const menu = screen.getByRole('menu');
      fireEvent.pointerDown(menu);
      // Nothing in the menu's padding takes the keyboard, so the browser gives it to the page.
      act(() => (document.activeElement as HTMLElement).blur());
      fireEvent.click(menu);
      expect(screen.getByRole('menu')).toBe(menu);
      fireEvent.keyDown(document.body, { key: 'Escape' });
    } else fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    host.push('codex1', [fresh]);
    await waitFor(() => expect(outcomes(host)).toHaveLength(1));
    expect(active()).toBe(what === 'chooses from' ? 'Query 1' : 'Fresh');
  });

  it.each(['a new query', 'an edit', 'nothing'].flatMap(what => [[what, 'nowhere'], [what, 'on a toolbar control']]))('by Auto does not get the keyboard when the connection opens after it, but the user\'s own SQL does (%s, keyboard %s)', async (what, where) => {
    autoApprove();
    const connected = Promise.withResolvers<void>();
    const host = new FakeAgentHost().install().script('codex', what === 'an edit' ? [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'select 9')]] : [what === 'nothing' ? [] : [fresh]]);
    const { active, content, sql, one, session } = await withEditor(undefined, false, connected.promise);
    await ask('Write one');
    // As after a button that went away: the keyboard is nowhere.
    act(() => (document.activeElement as HTMLElement).blur());
    if (what === 'nothing') await waitFor(() => expect(host.calls('poll').length).toBeGreaterThan(0));
    else await waitFor(() => expect(outcomes(host)).toHaveLength(1));
    expect([active(), sql(one)]).toEqual([what === 'a new query' ? 'Fresh' : 'Query 1', what === 'an edit' ? 'select 9;' : 'select 1;']);
    const keyboard = where === 'nowhere' ? document.body : screen.getByRole('button', { name: 'Word wrap' });
    act(() => keyboard.focus());
    await act(async () => { connected.resolve(); });
    await waitFor(() => expect(session.getState().sessionStatus).toBe('ready'));
    expect(document.activeElement).toBe(what === 'nothing' ? content() : keyboard);
    if (what === 'nothing') return;
    fireEvent.keyDown(document.activeElement!, { key: 'Enter', ctrlKey: true });
    expect(sqlApi.execute).not.toHaveBeenCalled();
  });

  /** What happens to a query the assistant edits, and whether the user has then taken note of its SQL. */
  const touching: Record<string, { sql?: string; noted: boolean; act?: (opened: Awaited<ReturnType<typeof withEditor>>) => void }> = {
    'undoes it': { noted: true, act: ({ cm }) => act(() => { undo(cm()); }) },
    'types in it': { noted: true, act: ({ cm }) => act(() => cm().dispatch({ changes: { from: 0, insert: '-- mine\n' }, userEvent: 'input.type' })) },
    'already had the same SQL': { sql: 'select 1', noted: true },
    'only formats it': { noted: false, act: () => { fireEvent.click(screen.getByRole('button', { name: 'Format SQL' })); } },
    'only looks at another query': { noted: false, act: ({ session, one, two }) => { act(() => session.activateDocument(two)); act(() => session.activateDocument(one)); } },
  };
  it.each(Object.keys(touching))('does not keep the keyboard from an edited query once the user has taken note of its SQL (the user %s)', async what => {
    autoApprove();
    const { sql: edit = 'select 9, 10', noted, act: touch } = touching[what];
    const connected = Promise.withResolvers<void>();
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, edit)]]);
    const opened = await withEditor(undefined, false, connected.promise);
    const { content, sql, one, session } = opened;
    await ask('Write one');
    await waitFor(() => expect(outcomes(host)).toHaveLength(1));
    expect(sql(one)).toBe(`${edit};`);
    touch?.(opened);
    if (what.includes('formats')) await waitFor(() => expect(sql(one)).toMatch(/select\s*\n/i));
    act(() => (document.activeElement as HTMLElement).blur());
    await act(async () => { connected.resolve(); });
    await waitFor(() => expect(session.getState().sessionStatus).toBe('ready'));
    expect(document.activeElement).toBe(noted ? content() : document.body);
  });

  it.each(['the editor', 'Run'])('stays in the background with Auto while a dialog is open, which gives the keyboard back to %s with the user\'s own query', async where => {
    const { host, push, send, active, content } = await waiting();
    push(done);
    await screen.findByRole('button', { name: 'Send again' });
    const origin = where === 'Run' ? screen.getByRole('button', { name: /^Run Ctrl/ }) : content();
    act(() => origin.focus());
    fireEvent.click(screen.getByRole('button', { name: 'Close Query 2' }));
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
    // The page behind the dialog can still be reached with the keyboard.
    await send('Another one');
    push(fresh);
    await waitFor(() => expect(outcomes(host)).toEqual(['Opened Fresh in a new tab.']));
    await told('Opened Fresh in a new tab.');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect([active(), document.activeElement]).toEqual(['Query 1', origin]);
    if (where === 'Run') fireEvent.click(origin); else fireEvent.keyDown(origin, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(vi.mocked(sqlApi.execute).mock.calls.map(call => call[1])).toEqual(['select 1']));
  });

  /** Presses Ctrl+Enter and Enter where the keyboard is, as a browser does: Enter also clicks a button. */
  const pressRunKeys = () => {
    fireEvent.keyDown(document.activeElement!, { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    if (document.activeElement instanceof HTMLButtonElement) fireEvent.click(document.activeElement, { detail: 0 });
  };
  const runButton = () => screen.getByRole<HTMLButtonElement>('button', { name: /^Run Ctrl/ });
  const origins = ['the editor', 'Run'];
  it.each(origins.flatMap(where => [[where, 'confirming'], [where, 'nothing to confirm']]))('behind the query the user closes does not get the keyboard from %s, but runs once they go to it (%s)', async (where, how) => {
    const { host, push, send, active, content, session, two } = await waiting();
    push(done);
    await screen.findByRole('button', { name: 'Send again' });
    // The last query, so that the next one takes its place. Without SQL it closes at once.
    act(() => { session.activateDocument(two); if (how !== 'confirming') session.setSql('', two); });
    const origin = where === 'Run' ? runButton() : content();
    await send('Another one');
    if (how === 'confirming') {
      act(() => origin.focus());
      // As in WebKit: the click leaves the keyboard where it is.
      fireEvent.click(screen.getByRole('button', { name: 'Close Query 2' }));
      push(fresh);
      await waitFor(() => expect(outcomes(host)).toEqual(['Opened Fresh in a new tab.']));
      fireEvent.click(screen.getByRole('button', { name: 'Discard and close' }));
    } else {
      // Run cannot be pressed in an empty query, but keeps the keyboard it had before the SQL was deleted.
      if (where === 'Run') runButton().disabled = false;
      act(() => origin.focus());
      push(fresh);
      await waitFor(() => expect(outcomes(host)).toEqual(['Opened Fresh in a new tab.']));
      fireEvent.click(screen.getByRole('button', { name: 'Close Query 2' }));
    }
    expect(screen.queryByRole('dialog')).toBeNull();
    // The very elements that had the keyboard now belong to the assistant's SQL.
    expect([active(), content().textContent, origin.isConnected]).toEqual(['Fresh', 'SELECT 999;', true]);
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Fresh' }));
    pressRunKeys();
    expect(sqlApi.execute).not.toHaveBeenCalled();
    act(() => content().focus());
    fireEvent.keyDown(content(), { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(vi.mocked(sqlApi.execute).mock.calls.map(call => call[1])).toEqual(['SELECT 999']));
  });

  it.each(origins)('leaves the keyboard on %s when the user closes a query in front of another one of their own', async where => {
    const { active, content, session, two } = await withEditor();
    act(() => session.activateDocument(two));
    const origin = where === 'Run' ? runButton() : content();
    act(() => origin.focus());
    fireEvent.click(screen.getByRole('button', { name: 'Close Query 2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard and close' }));
    expect([active(), document.activeElement]).toEqual(['Query 1', origin]);
  });

  it.each(['when the message is sent', 'when the query arrives'])('stays in the background with Auto when a dialog is open only %s', async when => {
    const { host, push, send, active } = await waiting();
    push(done);
    await screen.findByRole('button', { name: 'Send again' });
    // Opens and closes without any event on the page, as one that waits for an answer from elsewhere does.
    const dialog = document.createElement('dialog');
    dialog.open = true;
    if (when.includes('sent')) document.body.append(dialog);
    await send('Another one');
    if (when.includes('sent')) dialog.remove(); else document.body.append(dialog);
    push(fresh);
    await waitFor(() => expect(outcomes(host)).toEqual(['Opened Fresh in a new tab.']));
    dialog.remove();
    expect(active()).toBe('Query 1');
  });

  /** How many watchers listen on the page. */
  const watchers = () => {
    const add = vi.spyOn(document, 'addEventListener');
    return () => add.mock.calls.flatMap(([type, , options]) =>
      type === 'pointerdown' && typeof options === 'object' && options.signal && !options.signal.aborted ? [type] : []);
  };
  it.each(['a failed confirmation', 'an expiry', 'Stop during the confirmation', 'closing the panel during the confirmation'])('that the user accepted leaves nothing of the press listening after %s', async how => {
    const watching = watchers();
    const host = new FakeAgentHost().install().script('claude', [[fresh]]);
    const { unmount, titles } = await withEditor();
    await ask('Write one', 'Claude Code');
    const open = await screen.findByRole('button', { name: 'Open as new query' });
    const claim = Promise.withResolvers<void>();
    host.duringClaim = () => claim.promise;
    if (how === 'an expiry') host.expireOn = 'claimProposal';
    expect(watching()).toHaveLength(1);
    // As assistive technology does, so that the message's own watcher does not see a press.
    fireEvent.click(open);
    await waitFor(() => expect(host.calls('claimProposal')).toHaveLength(1));
    expect(watching()).toHaveLength(2);
    if (how === 'a failed confirmation') {
      claim.reject(new Error('lost'));
      await screen.findByText('Could not confirm the proposal. Try again.');
    } else if (how === 'an expiry') {
      claim.resolve();
      await screen.findByRole('region', { name: 'Expired proposal' });
    } else if (how.startsWith('Stop')) fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    else unmount();
    // The message's own watcher stays until its answer has ended, which waits for the confirmation.
    expect(watching()).toHaveLength(how.startsWith('closing') ? 0 : 1);
    await act(async () => claim.resolve());
    if (how.startsWith('Stop')) await screen.findByText('Stopped.');
    expect(titles()).not.toContain('Fresh');
  });

  it.each(['the end of the answer', 'Stop', 'closing the panel'])('leaves nothing listening on the page after %s', async how => {
    const watching = watchers();
    const { push, unmount } = await waiting();
    expect(watching()).toHaveLength(1);
    if (how === 'Stop') fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    else if (how === 'closing the panel') unmount();
    else push(done);
    await waitFor(() => expect(watching()).toHaveLength(0));
  });
});

describe('an applied SQL edit', () => {
  const script = 'select 1 from a;\nselect 2 from b;';
  const second = script.indexOf('select 2');
  const change = sqlEdit('t', 'p', 0, 'DELETE FROM a');
  const applied = async (host: FakeAgentHost) => {
    await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual(['accept']));
  };
  /** The assistant has read the first statement. */
  const asked = async (name: Name = 'Codex') => {
    const host = new FakeAgentHost().install().script(name === 'Codex' ? 'codex' : 'claude', [[read('t', 'c', 0)]]);
    const opened = await withEditor(script);
    await ask('Change it', name);
    await waitFor(() => expect(host.calls('toolResult')).toHaveLength(1));
    expect(host.calls('toolResult')[0].args.result).toMatchObject({ shared: { sql: 'select 1 from a' } });
    return { ...opened, host, propose: () => host.push(name === 'Codex' ? 'codex1' : 'claude1', [change]) };
  };

  it.each(['shown', 'hidden'])('by Auto leaves Run with the statement the user went to, with its query %s', async where => {
    autoApprove();
    const { host, propose, session, one, two, sql, select, cm, runs, content } = await asked();
    select(second + 3);
    if (where === 'hidden') act(() => session.activateDocument(two));
    propose();
    await applied(host);
    expect(sql(one)).toBe('DELETE FROM a;\nselect 2 from b;');
    if (where === 'hidden') act(() => session.activateDocument(one));
    content().focus();
    expect(undoDepth(cm().state)).toBe(1);
    expect(await runs()).toEqual(['select 2 from b']);
    act(() => { undo(cm()); });
    expect([sql(one), cm().state.selection.main.from, cm().state.selection.main.empty]).toEqual([script, second + 3, true]);
  });

  it('by Auto lets the user type on where they are', async () => {
    autoApprove();
    const { host, propose, one, sql, select, cm } = await asked();
    select(script.length - 1);
    propose();
    await applied(host);
    act(() => { cm().dispatch(cm().state.replaceSelection('x')); });
    expect(sql(one)).toBe('DELETE FROM a;\nselect 2 from bx;');
  });

  it('is not selected when the user went to another statement during the confirmation', async () => {
    const { host, propose, one, sql, select, runs, content } = await asked('Claude Code');
    const claim = Promise.withResolvers<void>();
    host.duringClaim = () => claim.promise;
    propose();
    fireEvent.click(await screen.findByRole('button', { name: 'Apply to query' }));
    await waitFor(() => expect(host.calls('claimProposal')).toHaveLength(1));
    select(second);
    claim.resolve();
    await applied(host);
    expect([sql(one), document.activeElement]).toEqual(['DELETE FROM a;\nselect 2 from b;', content()]);
    expect(await runs()).toEqual(['select 2 from b']);
  });

  it.each(['shown', 'hidden'])('is selected when the user pressed Apply and waited, with its query %s', async where => {
    const { host, propose, session, one, two, select, cm } = await asked('Claude Code');
    select(second);
    if (where === 'hidden') act(() => session.activateDocument(two));
    propose();
    fireEvent.click(await screen.findByRole('button', { name: 'Apply to query' }));
    await applied(host);
    expect(session.selectionOf(one)).toEqual({ from: 0, to: 13 });
    if (where === 'hidden') act(() => session.activateDocument(one));
    expect(cm().state.selection.main).toMatchObject({ from: 0, to: 13 });
  });

  const inner = 'SELECT id FROM old_orders';
  const orders = `DELETE FROM orders WHERE id IN (${inner});`;
  const logs = 'DELETE FROM logs;\nselect 1 from a;\nselect 2 from b;';
  const drop = 'DROP PROCEDURE IF EXISTS p;\nCREATE PROCEDURE p() SELECT 1;';
  const body = 'CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND';
  /** `shared` is what the assistant read and replaces by `text`; `at` is what the user has selected by then, a caret when it is a number. */
  interface Edit { sql: string; shared: string; at: string | number; text: string; runs: string; held?: true }
  const edits: Record<string, Edit> = {
    'the selected subquery of a DELETE': { sql: orders, shared: inner, at: inner, text: `${inner} WHERE y < 2020`, runs: `${inner} WHERE y < 2020` },
    'a DELETE whose subquery is selected': { sql: orders, shared: orders.slice(0, -1), at: inner, text: 'DELETE FROM orders', runs: inner, held: true },
    'SQL that is partly selected': { sql: orders, shared: inner, at: 'id FROM old_orders)', text: 'SELECT 9', runs: 'id FROM old_orders)', held: true },
    'SQL within a larger selection': { sql: orders, shared: inner, at: orders, text: 'SELECT 9', runs: orders.slice(0, -1), held: true },
    'a procedure after its DROP, now with DELIMITER': { sql: drop, shared: 'CREATE PROCEDURE p() SELECT 1', at: drop.indexOf('p()'), text: `DELIMITER $$\n${body}\n$$\nDELIMITER ;`, runs: body },
    'the statement at the caret by a comment': { sql: logs, shared: 'select 1 from a', at: logs.indexOf('1'), text: '-- not needed', runs: 'select 1 from a', held: true },
    'the statement at the caret by nothing': { sql: logs, shared: 'select 1 from a', at: logs.indexOf('1'), text: '', runs: 'select 1 from a', held: true },
    'the selected statement by nothing': { sql: logs, shared: 'select 1 from a', at: 'select 1 from a', text: '', runs: 'select 1 from a', held: true },
    'the statement at the caret, with a comment that swallows the next': { sql: logs, shared: 'select 1 from a', at: logs.indexOf('1'), text: 'select 9 -- all', runs: 'select 1 from a', held: true },
    'the statement before the caret, with a comment that swallows its own': { sql: logs, shared: 'select 1 from a', at: logs.indexOf('2'), text: 'select 9 -- all', runs: 'select 2 from b', held: true },
    'another statement than the one at the caret': { sql: logs, shared: 'select 1 from a', at: logs.indexOf('2'), text: 'DELETE FROM a', runs: 'select 2 from b' },
    'the statement at the caret': { sql: logs, shared: 'select 1 from a', at: logs.indexOf('1'), text: 'select 9 from a', runs: 'select 9 from a' },
    'a part of the statement at the caret': { sql: orders, shared: inner, at: 3, text: 'SELECT 9', runs: 'DELETE FROM orders WHERE id IN (SELECT 9)' },
  };
  /** The assistant has read `shared`; `place` then selects what the user has selected, and `propose` sends the edit. */
  const about = async ({ sql, shared, at, text }: Edit, name: Name = 'Codex') => {
    const provider = name === 'Codex' ? 'codex' : 'claude';
    const host = new FakeAgentHost().install().script(provider, [[read('t', 'c', 0)]]);
    const opened = await withEditor(sql);
    const from = sql.indexOf(shared);
    opened.select(from, from + shared.length);
    await ask('Change it', name);
    await waitFor(() => expect(host.calls('toolResult').map(call => call.args.result)).toEqual([expect.objectContaining({ shared: expect.objectContaining({ sql: shared }) })]));
    const [start, end] = typeof at === 'number' ? [at, at] : [sql.indexOf(at), sql.indexOf(at) + at.length];
    const { cm, session, one } = opened;
    return { ...opened, host, range: { from: start, to: end }, place: () => opened.select(start, end), after: sql.replace(shared, () => text),
      propose: () => host.push(`${provider}1`, [sqlEdit('t', 'p', 0, text)]),
      state: () => ({ sql: opened.sql(one), from: cm().state.selection.main.from, to: cm().state.selection.main.to, undo: undoDepth(cm().state), revision: session.revisionOf(one) }) };
  };
  const reason = /^Not applied yet, and nothing changed/;
  const apply = () => screen.getByRole('button', { name: 'Apply to query' });
  const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 250)));

  it.each(Object.keys(edits).flatMap(what => [[what, 'shown'], [what, 'hidden']]))('by Auto never makes Run send what the user did not choose: %s (%s)', async (what, where) => {
    autoApprove();
    const { runs, held, sql: script } = edits[what];
    const { host, propose, place, after, state, range, session, one, two, content, cm, runs: run } = await about(edits[what]);
    place();
    if (where === 'hidden') act(() => session.activateDocument(two));
    propose();
    if (held) await screen.findByText(reason); else await applied(host);
    if (where === 'hidden') act(() => session.activateDocument(one));
    content().focus();
    if (held) {
      expect(state()).toEqual({ sql: script, ...range, undo: 0, revision: 0 });
      expect(host.calls('resolve')).toHaveLength(0);
      expect(apply()).toBeTruthy();
    } else expect(state()).toMatchObject({ sql: after, undo: 1 });
    expect(await run()).toEqual([runs]);
    if (held) return;
    act(() => { undo(cm()); });
    expect(state()).toMatchObject({ sql: script, ...range, undo: 0 });
  });

  it.each(['Codex', 'Claude Code'] as const)('that was held is applied and selected by Apply only, not by Auto again (%s)', async name => {
    autoApprove();
    const { host, propose, place, after, state, select, runs } = await about(edits['a DELETE whose subquery is selected'], name);
    place();
    propose();
    await screen.findByText(reason);
    expect(host.calls('claimProposal')).toHaveLength(0);
    // Now nothing would be in the way any more.
    select(3);
    await settle();
    expect([state().sql, host.calls('resolve').length]).toEqual([orders, 0]);
    fireEvent.click(apply());
    await applied(host);
    expect(state()).toMatchObject({ sql: after, from: 0, to: after.length - 1, undo: 1 });
    await waitFor(() => expect(screen.queryByText(reason)).toBeNull());
    expect(await runs()).toEqual(['DELETE FROM orders']);
  });

  it.each(['Apply', 'Auto'])('is held when the user selects a part of it during the confirmation, and can be applied after that (%s)', async how => {
    if (how === 'Auto') autoApprove();
    const { host, propose, place, after, state, select, range, content } = await about(edits['a DELETE whose subquery is selected'], 'Claude Code');
    const claim = Promise.withResolvers<void>();
    host.duringClaim = () => claim.promise;
    select(3);
    propose();
    if (how === 'Apply') fireEvent.click(await screen.findByRole('button', { name: 'Apply to query' }));
    await waitFor(() => expect(host.calls('claimProposal')).toHaveLength(1));
    fireEvent.pointerDown(content());
    place();
    claim.resolve();
    await screen.findByText(reason);
    await settle();
    expect(state()).toEqual({ sql: orders, ...range, undo: 0, revision: 0 });
    expect([host.calls('resolve').length, host.calls('claimProposal').length]).toEqual([0, 1]);
    fireEvent.click(apply());
    await applied(host);
    expect(host.calls('claimProposal')).toHaveLength(2);
    expect(state()).toMatchObject({ sql: after, from: 0, to: after.length - 1, undo: 1 });
  });

  it.each(['Stop', 'Reject', 'an edit'])('that is held goes away with %s and changes nothing', async how => {
    autoApprove();
    const { host, propose, place, state, one, session } = await about(edits['a DELETE whose subquery is selected'], 'Claude Code');
    place();
    propose();
    await screen.findByText(reason);
    if (how === 'an edit') act(() => session.setSql(`${orders} `, one));
    else fireEvent.click(screen.getByRole('button', { name: how }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Apply to query' })).toBeNull());
    if (how === 'Stop') { await screen.findByText('Stopped.'); expect(host.calls('cancel')).toHaveLength(1); }
    else await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual([how === 'Reject' ? 'reject' : 'stale']));
    if (how === 'Stop') expect(host.calls('resolve')).toHaveLength(0);
    expect(state().sql).toBe(how === 'an edit' ? `${orders} ` : orders);
  });

  it('writes the first SQL into an empty query by Auto', async () => {
    autoApprove();
    const { host, propose, state } = await about({ sql: '', shared: '', at: 0, text: 'select 9', runs: 'select 9' });
    propose();
    await applied(host);
    expect(state()).toMatchObject({ sql: 'select 9', from: 0, to: 0 });
  });
});

describe('a document read that waits in the queue', () => {
  /** Codex reads the document while a request for the models holds the queue; `release` lets the queue go on. */
  const queued = async (kind: 'sql' | 'console', next: (revision: number) => Record<string, unknown> = () => done) => {
    vi.mocked(sqlApi.createSession).mockResolvedValue({ ...connection, sessionId: 'live', connectionId: connection.id });
    vi.mocked(sqlApi.execute).mockResolvedValue({ ...result, columns: [{ name: 'id' }], rows: [[987654]], returnedRows: 1 });
    const { session, workspace } = kind === 'sql' ? editor() : notebook();
    if (kind === 'console') {
      await act(async () => session.start());
      session.setSql('select id from t');
      await act(() => session.execute());
    }
    const revision = session.revisionOf(session.getState().activeDocumentId)!;
    const target = workspace.resolve()!;
    const reading = Promise.withResolvers<void>();
    const host = new FakeAgentHost().install().script('codex', [[done], [read('t', 'c', revision, `read_${kind}_context`)], [next(revision)]]);
    render(panel(fixedWorkspace({ ...target, read: async (tool, signal) => { await reading.promise; return target.read(tool, signal); } })));
    await ask('First');
    await screen.findByRole('button', { name: 'Send again' });
    if (kind === 'console') fireEvent.click(screen.getByRole('checkbox'));
    await ask('Second');
    await screen.findByText(/^… Reading the/);
    host.held.add('models');
    const models = assistantClient.models('claude');
    await waitFor(() => expect(host.working).toBe('models'));
    const answer = vi.spyOn(BoundSession.prototype, 'answer');
    await act(async () => reading.resolve());
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
    expect(host.calls('toolResult')).toHaveLength(0);
    return { host, session, revision, release: async () => { host.held.clear(); await models; } };
  };
  const answers = (host: FakeAgentHost) => host.calls('toolResult').map(call => call.args.result);

  it('is delivered when nothing changed, with the rows the user shares, and lets the assistant propose', async () => {
    const { host, release } = await queued('console', revision => ({ ...consoleEdit, revision }));
    await release();
    await waitFor(() => expect(answers(host)).toEqual([expect.objectContaining({ sampleShared: true })]));
    expect(JSON.stringify(answers(host))).toContain('987654');
    expect(await screen.findByRole('button', { name: 'Put in console input' })).toBeTruthy();
  });

  it.each(['sql', 'console'] as const)('is not sent after Stop (%s)', async kind => {
    const { host, release } = await queued(kind);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await release();
    await screen.findByText('Stopped.');
    expect(host.calls('cancel')).toHaveLength(1);
    expect(answers(host)).toEqual([]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(host.calls('close')).toHaveLength(0);
  });

  it('is not sent once the conversation closed', async () => {
    const { host, release } = await queued('sql');
    cleanup();
    await release();
    await waitFor(() => expect(host.calls('close')).toHaveLength(1));
    expect(answers(host)).toEqual([]);
  });

  it('has no rows once the user stopped sharing them, and then counts as no read', async () => {
    const { host, release } = await queued('console', revision => ({ ...consoleEdit, revision }));
    fireEvent.click(screen.getByRole('checkbox'));
    await release();
    await waitFor(() => expect(answers(host)).toEqual([expect.objectContaining({ error: 'sharing_changed' })]));
    expect(JSON.stringify(host.requests)).not.toContain('987654');
    await waitFor(() => expect(host.calls('resolve').map(call => call.args)).toEqual([
      expect.objectContaining({ decision: 'invalid', detail: expect.stringContaining('Call read_console_context first') })]));
  });

  it('has no SQL once its query was closed, and then counts as no read', async () => {
    const { host, session, release } = await queued('sql', revision => sqlEdit('t', 'p', revision, 'DELETE FROM a'));
    act(() => session.closeDocument(session.getState().activeDocumentId));
    await release();
    await waitFor(() => expect(answers(host)).toEqual([{ error: 'document_closed', message: expect.stringContaining('was closed') }]));
    expect(JSON.stringify(host.calls('toolResult'))).not.toContain('select 1');
    await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual(['invalid']));
  });

  it('keeps the revision it was read at, so an edit made meanwhile is never overwritten', async () => {
    const { host, session, revision, release } = await queued('sql', at => sqlEdit('t', 'p', at, 'DELETE FROM a'));
    act(() => session.setSql('select 1, 2;'));
    await release();
    await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual(['stale']));
    expect(host.calls('toolResult')[0].args).toMatchObject({ revision, result: { shared: { sql: 'select 1' } } });
    expect(session.shownQuery()!.sql).toBe('select 1, 2;');
  });
});

describe('a database answer that waits in the queue', () => {
  const rows = { columns: [{ name: 'id' }], rows: [[987654]], row_count: 1, truncated: false };
  /** Reads the database for Codex while a request for the models holds the queue; `release` lets the queue go on. */
  const queued = async (response: () => Response = () => Response.json(rows)) => {
    vi.stubGlobal('fetch', vi.fn(async () => response()));
    const { workspace } = editor();
    const host = new FakeAgentHost().install().script('codex', [[query]]);
    const tree = (change: Partial<ConnectionProfile>) => <ConnectionsContext.Provider
      value={{ ...saved, state: { ...saved.state, connections: [{ ...connection, ...change }] } }}>{panel(workspace)}</ConnectionsContext.Provider>;
    const view = render(tree({}));
    await ask('Check');
    const allow = await screen.findByRole('button', { name: 'Allow' });
    host.held.add('models');
    const models = assistantClient.models('claude');
    await waitFor(() => expect(host.working).toBe('models'));
    fireEvent.click(allow);
    await screen.findByText(/^run_query .*(1 rows|database_error|quoted)/);
    expect(host.calls('toolResult')).toHaveLength(0);
    return { host, save: (change: Partial<ConnectionProfile>) => view.rerender(tree(change)),
      release: async () => { host.held.clear(); await models; } };
  };
  const answers = (host: FakeAgentHost) => host.calls('toolResult').map(call => call.args.result);

  it('is delivered when nothing changed', async () => {
    const { host, release } = await queued();
    await release();
    await waitFor(() => expect(answers(host)).toEqual([{ database: 'shop', ...rows }]));
  });

  it.each([
    ['sharing was turned off', { assistantAccess: 'none' as const }, 'not_shared'],
    ['sharing was granted anew', { assistantId: 'other' }, 'connection_changed'],
    ['the connection was edited', { host: 'elsewhere' }, 'connection_changed'],
  ])('is replaced by a refusal when %s', async (_, change, error) => {
    const { host, save, release } = await queued();
    save(change);
    await release();
    await waitFor(() => expect(answers(host)).toEqual([expect.objectContaining({ error })]));
    expect(JSON.stringify(host.requests)).not.toContain('987654');
    // The history says what the assistant got, not what was read.
    await waitFor(() => expect(screen.queryByText(/1 rows/)).toBeNull());
    // The call was answered, so the conversation goes on.
    host.push('codex1', [done]);
    await screen.findByRole('button', { name: 'Send again' });
    expect(host.calls('close')).toHaveLength(0);
  });

  it('is replaced as well when it is an error text of the database, which can quote a value', async () => {
    const { host, save, release } = await queued(() => Response.json({ detail: 'Invalid value quoted 987654.' }, { status: 422 }));
    save({ assistantAccess: 'none' });
    await release();
    await waitFor(() => expect(answers(host)).toEqual([expect.objectContaining({ error: 'not_shared' })]));
    expect(JSON.stringify(host.requests)).not.toContain('987654');
  });

  it('is refused once its time is over', async () => {
    const { host, release } = await queued();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 106_000);
    await release();
    await waitFor(() => expect(answers(host)).toEqual([expect.objectContaining({ error: 'expired' })]));
  });

  it.each(['Stop', 'closing the conversation'])('is withdrawn by %s', async how => {
    const { host, release } = await queued();
    if (how === 'Stop') fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    else cleanup();
    await release();
    await waitFor(() => expect(host.calls(how === 'Stop' ? 'cancel' : 'close')).toHaveLength(1));
    expect(answers(host)).toEqual([]);
    if (how !== 'Stop') return;
    await screen.findByText('Stopped.');
    expect(screen.getByText(/Database request cancelled\./)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(host.calls('close')).toHaveLength(0);
  });
});

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelsApi } from '../src/api/modelsApi';
import { sqlApi } from '../src/api/sqlApi';
import { agentTabsReducer, initialAgentTabs, MAX_AGENT_TABS } from '../src/assistant/agentTabs';
import type { TargetBinding } from '../src/assistant/contract';
import { modelTarget } from '../src/assistant/modelTarget';
import type { AgentTarget } from '../src/assistant/targets';
import { consoleTarget, sqlEditorTarget, type WorkspaceFacts } from '../src/assistant/workspaceTargets';
import { AgentsPanel, type CurrentTarget } from '../src/components/agents/AgentsPanel';
import type { ModelDocument } from '../src/models/modeling';
import type { ConnectionProfile } from '../src/models/sql';
import { initialModelingState, modelingReducer, type ModelingState } from '../src/modeling/modelingReducer';
import { mysqlDialect } from '../src/sql/dialects';
import { SqlWorkspaceSession } from '../src/workspaces/SqlWorkspaceSession';
import { FakeAgentHost, read, sqlEdit } from './support/fakeAgentHost';

const terminal = vi.hoisted(() => ({ dispose: vi.fn() }));
vi.mock('@xterm/xterm', () => ({ Terminal: class {
  loadAddon() {} open() {} focus() {} resize() {} onResize() {} onData() {} write() {}
  dispose = terminal.dispose;
} }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { proposeDimensions() { return { cols: 80, rows: 24 }; } } }));
vi.mock('../src/api/sqlApi', () => ({ sqlApi: { createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn() } }));
vi.mock('../src/api/modelsApi', () => ({ modelsApi: { designerCapabilities: vi.fn(), engineer: vi.fn() } }));

const connection: ConnectionProfile = { id: 'c', name: 'Prod', type: 'mysql', host: 'db', port: 3306, username: 'u', database: 'shop',
  default: false, lastConnected: null, options: {} };
const facts: WorkspaceFacts = { workspace: 'w', engine: 'mysql', dialect: mysqlDialect, label: 'SQL: Prod' };

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.mocked(sqlApi.closeSession).mockResolvedValue(undefined);
});
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

/** A SQL Editor workspace with two query documents, the first shown, nothing connected. */
function workspace() {
  const session = new SqlWorkspaceSession('editor', connection, 'p', () => undefined,
    [{ kind: 'query', title: 'Orders', sql: 'select 1;' }, { kind: 'query', title: 'Customers', sql: 'select 2;' }]);
  const [orders, customers] = session.getState().documents.map(document => document.id);
  session.activateDocument(orders);
  const current: CurrentTarget = {
    describe: () => { const id = session.getState().activeDocumentId; return session.getState().documents.find(item => item.id === id)?.title ?? null; },
    resolve: () => sqlEditorTarget(session, session.getState().activeDocumentId, facts),
    subscribe: session.subscribe,
  };
  const sql = (id: string) => { const document = session.getState().documents.find(item => item.id === id); return document?.kind === 'query' ? document.sql : null; };
  return { session, orders, customers, current, sql };
}

const panel = (current: CurrentTarget) => render(<AgentsPanel open current={current} onHide={() => undefined} />);
const openAgent = async (name: 'Codex' | 'Claude Code') => {
  const button = await screen.findByRole('button', { name: `Open ${name}` });
  await waitFor(() => expect(button).toHaveProperty('disabled', false));
  fireEvent.click(button);
};
const tab = (name: RegExp) => screen.getByRole('tab', { name });
const inPanel = (name: RegExp) => within(document.getElementById(tab(name).getAttribute('aria-controls')!)!);
const ask = async (prompt: string) => {
  fireEvent.change(await screen.findByLabelText('Ask Codex'), { target: { value: prompt } });
  fireEvent.click(screen.getByText('Send to Codex'));
};

describe('agent tabs', () => {
  it('opens each conversation in its own tab, closes to the neighbour and bounds the count', () => {
    const target = {} as AgentTarget;
    let state = initialAgentTabs;
    for (const id of ['a', 'b', 'c']) state = agentTabsReducer(state, { type: 'TAB_OPENED', tab: { id, provider: 'codex', target } });
    state = agentTabsReducer(state, { type: 'TAB_ACTIVATED', id: 'b' });
    state = agentTabsReducer(state, { type: 'STATUS_CHANGED', id: 'a', status: 'review' });
    state = agentTabsReducer(state, { type: 'TAB_CLOSED', id: 'b' });
    expect(state).toMatchObject({ activeId: 'c', tabs: [{ id: 'a', status: 'review' }, { id: 'c', status: 'idle' }] });
    for (let index = 0; index < MAX_AGENT_TABS + 2; index += 1) state = agentTabsReducer(state, { type: 'TAB_OPENED', tab: { id: `x${index}`, provider: 'claude', target } });
    expect(state.tabs).toHaveLength(MAX_AGENT_TABS);
  });
});

describe('Agents panel', () => {
  it('runs Codex and Claude Code side by side on one query: applying one proposal makes the other stale', async () => {
    const { current, orders, sql } = workspace();
    const host = new FakeAgentHost().install()
      .script('codex', [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'SELECT 1')]])
      .script('claude', [[{ type: 'turn.started', turn: 'u' }, read('u', 'k', 0)], [{ type: 'turn.started', turn: 'v' }, sqlEdit('v', 'q', 0, 'select 1 -- claude')]]);
    const view = panel(current);
    try {
      await openAgent('Codex');
      await ask('Uppercase');
      await screen.findByRole('button', { name: 'Apply to query' });
      await openAgent('Claude Code');
      expect(tab(/Codex · Orders/)).toBeTruthy();
      expect(tab(/Claude Code · Orders/).getAttribute('aria-selected')).toBe('true');
      await waitFor(() => expect(inPanel(/Claude Code/).getByRole('button', { name: 'Apply to query' })).toBeTruthy());
      // Both conversations stay mounted: Codex's proposal is still there while Claude's tab is shown.
      expect(inPanel(/Codex/).getByRole('button', { name: 'Apply to query', hidden: true })).toBeTruthy();
      expect(within(tab(/Codex/)).getByText('Proposal to review')).toBeTruthy();

      fireEvent.click(tab(/Codex/));
      fireEvent.click(inPanel(/Codex/).getByRole('button', { name: 'Apply to query' }));
      expect(sql(orders)).toBe('SELECT 1;');
      await waitFor(() => expect(host.calls('resolve', 'claude').map(call => call.args.decision)).toEqual(['stale']));
      expect(host.calls('resolve', 'codex').map(call => call.args)).toEqual([expect.objectContaining({ decision: 'accept', revision: 0 })]);
      expect(inPanel(/Claude Code/).getByText(/Outdated: the document changed/, { ignore: 'script' })).toBeTruthy();
      expect(sql(orders)).toBe('SELECT 1;');
      expect(terminal.dispose).not.toHaveBeenCalled();
      expect(sqlApi.execute).not.toHaveBeenCalled();
    } finally { view.unmount(); }
  });

  it('keeps proposals on different documents independent and each tab on the document it was opened on', async () => {
    const { session, current, orders, customers, sql } = workspace();
    const host = new FakeAgentHost().install()
      .script('codex', [[read('t', 'c', 0)], [], [], [sqlEdit('t', 'p', 0, 'SELECT 1')]])
      .script('claude', [[{ type: 'turn.started', turn: 'u' }, read('u', 'k', 0)], [{ type: 'turn.started', turn: 'v' }, sqlEdit('v', 'q', 0, 'SELECT 2')]]);
    const view = panel(current);
    try {
      await openAgent('Codex');
      await ask('Uppercase');
      await waitFor(() => expect(host.calls('toolResult', 'codex')).toHaveLength(1));
      // Switch documents mid-turn, then open Claude Code on the newly shown one.
      act(() => session.activateDocument(customers));
      await openAgent('Claude Code');
      expect(tab(/Claude Code · Customers/)).toBeTruthy();
      expect(tab(/Codex · Orders/)).toBeTruthy();
      fireEvent.click(await waitFor(() => inPanel(/Claude Code/).getByRole('button', { name: 'Apply to query' })));
      expect(sql(customers)).toBe('SELECT 2;');

      fireEvent.click(tab(/Codex/));
      fireEvent.click(await waitFor(() => inPanel(/Codex/).getByRole('button', { name: 'Apply to query' })));
      expect(sql(orders)).toBe('SELECT 1;');
      await waitFor(() => expect(host.calls('resolve').map(call => `${call.provider}:${call.args.decision}`).sort()).toEqual(['claude:accept', 'codex:accept']));
    } finally { view.unmount(); }
  });

  it('stops one provider without disturbing the other, and hiding the panel keeps both running', async () => {
    const { current } = workspace();
    const host = new FakeAgentHost().install().script('codex', []).script('claude', []);
    const hide = vi.fn();
    const view = render(<AgentsPanel open current={current} onHide={hide} />);
    try {
      await openAgent('Codex');
      await ask('Think for a while');
      await openAgent('Claude Code');
      await waitFor(() => expect(host.calls('poll', 'claude').length).toBeGreaterThan(0));
      fireEvent.click(tab(/Codex/));
      fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
      expect(await screen.findByText(/Turn stopped/)).toBeTruthy();
      expect(host.calls('cancel').map(call => call.provider)).toEqual(['codex']);
      const polls = host.calls('poll', 'claude').length;
      await waitFor(() => expect(host.calls('poll', 'claude').length).toBeGreaterThan(polls));

      fireEvent.click(screen.getByRole('button', { name: 'Hide Agents panel' }));
      expect(hide).toHaveBeenCalledOnce();
      view.rerender(<AgentsPanel open={false} current={current} onHide={hide} />);
      expect(screen.queryByRole('complementary', { name: 'Agents' })).toBeNull();
      expect(host.calls('close')).toHaveLength(0);
      view.rerender(<AgentsPanel open current={current} onHide={hide} />);
      expect(within(tab(/Codex/)).getByText('Stopped')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: /^Close Codex/ }));
      await waitFor(() => expect(host.calls('close').map(call => call.provider)).toEqual(['codex']));
      expect(tab(/Claude Code/).getAttribute('aria-selected')).toBe('true');
    } finally { view.unmount(); }
  });

  it('keeps editing queries when the database is unreachable, and ends agents whose workspace closes', async () => {
    vi.mocked(sqlApi.createSession).mockRejectedValue(new Error('Connection refused'));
    const { session, current, orders, sql } = workspace();
    session.start();
    await waitFor(() => expect(session.getState().sessionStatus).toBe('error'));
    const host = new FakeAgentHost().install()
      .script('codex', [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'SELECT 1')]])
      // Claude reads the query after Codex's edit was applied: revision 1.
      .script('claude', [[{ type: 'turn.started', turn: 'u' }, read('u', 'k', 1)], [{ type: 'turn.started', turn: 'v' }, sqlEdit('v', 'q', 1, 'SELECT 9')]]);
    const view = panel(current);
    try {
      await openAgent('Codex');
      await ask('Fix it');
      fireEvent.click(await screen.findByRole('button', { name: 'Apply to query' }));
      expect(sql(orders)).toBe('SELECT 1;');

      await openAgent('Claude Code');
      await waitFor(() => expect(inPanel(/Claude Code/).getByRole('button', { name: 'Apply to query' })).toBeTruthy());
      act(() => session.dispose());
      await waitFor(() => expect(host.calls('close').map(call => call.provider).sort()).toEqual(['claude', 'codex']));
      expect(within(tab(/Claude Code/)).getByText('Document closed')).toBeTruthy();
      expect(inPanel(/Claude Code/).getByText('The document was closed; nothing was applied.')).toBeTruthy();
      expect(inPanel(/Claude Code/).queryByRole('button', { name: 'Apply to query' })).toBeNull();
      expect(host.calls('resolve', 'claude')).toHaveLength(0);
      expect(sqlApi.execute).not.toHaveBeenCalled();
    } finally { view.unmount(); }
  });

  it('shares console result rows only after the visible opt-in', async () => {
    const session = new SqlWorkspaceSession('notebook', connection, 'p', () => undefined);
    const target = consoleTarget(session, facts)!;
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'c', 0, 'read_console_context')]]);
    const view = panel({ describe: () => 'SQL: Prod', resolve: () => target, subscribe: () => () => undefined });
    try {
      await openAgent('Codex');
      const optIn = screen.getByLabelText('Also share up to 5 rows of the last result');
      expect(optIn).toHaveProperty('checked', false);
      fireEvent.click(optIn);
      await ask('Why did it fail?');
      await waitFor(() => expect(host.calls('toolResult')[0]?.args.result).toMatchObject({ sampleShared: true }));
    } finally { view.unmount(); session.dispose(); }
  });

  it('drops a pending model proposal when its model closes, applying nothing', async () => {
    vi.mocked(modelsApi.designerCapabilities).mockResolvedValue({ type: 'error', error: { reason: 'failed', message: 'offline' } });
    const document: ModelDocument = { format: 'endless.sqlmodel', version: 1, schemas: [{ id: 's1', name: 'shop', tables: [] }], diagrams: [],
      model: { id: 'm1', name: 'Shop', description: '', author: '', engine: { plugin: 'mysql', version: 'mysql-8.4' }, defaultSchema: 'shop',
        settings: {}, createdAt: '', modifiedAt: '', revision: 1 } };
    let state: ModelingState = modelingReducer(initialModelingState, { type: 'MODEL_OPENED', key: 'k',
      opened: { path: 'Shop.sqlmodel', document, summary: { path: 'Shop.sqlmodel', name: 'Shop' }, recovery: null } });
    const listeners = new Set<() => void>();
    const tabOf = () => state.tabs.find(item => item.key === 'k') ?? null;
    const edit = vi.fn();
    const actions = {
      tab: tabOf, assistantView: () => null, edit,
      assistantTarget: (): TargetBinding => ({ target: { kind: 'model', workspace: 'k', document: 'm1' }, revision: () => tabOf()?.editRevision ?? null,
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; } }),
    };
    // The proposal stays in review while the offline check is in flight; the model closes meanwhile.
    let finishCheck: (value: never) => void = () => undefined;
    vi.mocked(modelsApi.designerCapabilities).mockReturnValue(new Promise(resolve => { finishCheck = resolve; }));
    const host = new FakeAgentHost().install().script('codex', [[{ type: 'proposal', turn: 't', proposal: 'p', tool: 'propose_model_changes', revision: 0,
      change: { summary: 'Add a table.', operations: [{ op: 'add_table', ref: 'x', schemaId: 's1', name: 'x', columns: [{ name: 'id', typeId: 'int' }] }] } }]]);
    const view = panel({ describe: () => 'Shop', resolve: () => modelTarget(actions, 'k'), subscribe: () => () => undefined });
    try {
      await openAgent('Codex');
      await ask('Add a table');
      expect(await screen.findByText('Checking the proposal…')).toBeTruthy();
      act(() => { state = modelingReducer(state, { type: 'MODEL_CLOSED', key: 'k' }); listeners.forEach(listener => listener()); });
      expect(await screen.findByText('The document was closed; nothing was applied.')).toBeTruthy();
      await waitFor(() => expect(host.calls('close')).toHaveLength(1));
      finishCheck(undefined as never);
      expect(edit).not.toHaveBeenCalled();
      expect(host.calls('resolve')).toHaveLength(0);
      expect(within(tab(/Codex · Shop/)).getByText('Document closed')).toBeTruthy();
    } finally { view.unmount(); }
  });

  it('is keyboard accessible: tabs move with arrow keys and the width follows the separator', async () => {
    const { current } = workspace();
    new FakeAgentHost().install().script('codex', []).script('codex', []);
    const view = panel(current);
    try {
      await openAgent('Codex');
      await openAgent('Codex');
      const [first, second] = screen.getAllByRole('tab');
      expect(second.getAttribute('aria-selected')).toBe('true');
      fireEvent.keyDown(second, { key: 'ArrowRight' });
      expect(first.getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(first);
      fireEvent.keyDown(first, { key: 'End' });
      expect(second.getAttribute('aria-selected')).toBe('true');
      const separator = screen.getByRole('separator', { name: 'Agents panel width' });
      const before = Number(separator.getAttribute('aria-valuenow'));
      fireEvent.keyDown(separator, { key: 'ArrowLeft' });
      expect(Number(separator.getAttribute('aria-valuenow'))).toBe(before + 20);
    } finally { view.unmount(); }
  });

  it('explains that local agents need the desktop app', async () => {
    const { current } = workspace();
    const view = panel(current);
    try {
      expect(await screen.findByText('Local agents require the desktop app.')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Open Codex' })).toHaveProperty('disabled', true);
    } finally { view.unmount(); }
  });
});

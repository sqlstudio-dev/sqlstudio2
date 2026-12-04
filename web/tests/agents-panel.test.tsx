import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelsApi } from '../src/api/modelsApi';
import { sqlApi } from '../src/api/sqlApi';
import { closeTab, DEFAULT_AGENT_PREFS, effectiveChoice, openTabs, readAgentPrefs, reopenTab } from '../src/assistant/agentTabs';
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

vi.mock('../src/api/sqlApi', () => ({ sqlApi: { createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn() } }));
vi.mock('../src/api/modelsApi', () => ({ modelsApi: { designerCapabilities: vi.fn(), engineer: vi.fn() } }));

const connection: ConnectionProfile = { id: 'c', name: 'Prod', type: 'mysql', host: 'db', port: 3306, username: 'u', database: 'shop',
  default: false, lastConnected: null, options: {} };
const facts: WorkspaceFacts = { workspace: 'w', engine: 'mysql', dialect: mysqlDialect, label: 'SQL: Prod' };

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.mocked(sqlApi.closeSession).mockResolvedValue(undefined);
});
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

/** A SQL Editor workspace with two query documents, the first shown, nothing connected. */
function workspace() {
  const session = new SqlWorkspaceSession('editor', connection, 'p', () => undefined,
    [{ kind: 'query', title: 'Orders', sql: 'select 1;' }, { kind: 'query', title: 'Customers', sql: 'select 2;' }]);
  const [orders, customers] = session.getState().documents.map(document => document.id);
  session.activateDocument(orders);
  const current: CurrentTarget = {
    describe: () => { const id = session.getState().activeDocumentId; return session.getState().documents.find(item => item.id === id)?.title ?? null; },
    key: () => `sql:w:${session.getState().activeDocumentId}`,
    resolve: () => sqlEditorTarget(session, session.getState().activeDocumentId, facts),
    subscribe: session.subscribe,
  };
  const sql = (id: string) => { const document = session.getState().documents.find(item => item.id === id); return document?.kind === 'query' ? document.sql : null; };
  return { session, orders, customers, current, sql };
}

const panel = (current: CurrentTarget) => render(<AgentsPanel open current={current} onHide={() => undefined} />);
/** A fixed current target, as App gives for a console or a model. */
const fixed = (target: AgentTarget, key = 'x:1'): CurrentTarget => ({ describe: () => target.title, key: () => key, resolve: () => target, subscribe: () => () => undefined });
const tab = (name: RegExp) => screen.getByRole('tab', { name });
const inPanel = (name: RegExp) => within(document.getElementById(tab(name).getAttribute('aria-controls')!)!);
/** Sends a message from the provider tab's composer, once the provider is ready. */
const ask = async (prompt: string, provider: 'Codex' | 'Claude Code' = 'Codex') => {
  if (provider === 'Claude Code') fireEvent.click(tab(/Claude Code/));
  const box = await waitFor(() => { const element = inPanel(new RegExp(provider)).getByLabelText(`Message ${provider}`); expect(element).toHaveProperty('disabled', false); return element; });
  fireEvent.change(box, { target: { value: prompt } });
  fireEvent.click(await waitFor(() => { const send = inPanel(new RegExp(provider)).getByRole('button', { name: 'Send' }); expect(send).toHaveProperty('disabled', false); return send; }));
};

describe('agent tab preferences', () => {
  it('keeps one tab open, reopens a closed one as the active tab, and drops damaged saved values', () => {
    let prefs = closeTab(DEFAULT_AGENT_PREFS, 'codex');
    expect(openTabs(prefs)).toEqual(['claude']);
    expect(closeTab(prefs, 'claude')).toBe(prefs);
    prefs = reopenTab(prefs, 'codex');
    expect(prefs).toMatchObject({ closed: [], active: 'codex' });
    localStorage.setItem('endless.agents.tabs', JSON.stringify({ version: 1, closed: ['claude', 'nope'], active: 'claude', autoApprove: 'yes',
      choices: { codex: { model: 'gpt b', effort: 'high' }, claude: { model: 'sonnet' } } }));
    expect(readAgentPrefs()).toEqual({ closed: ['claude'], active: 'claude', autoApprove: false, choices: { codex: { effort: 'high' }, claude: { model: 'sonnet' } } });
    localStorage.setItem('endless.agents.tabs', '{');
    expect(readAgentPrefs()).toEqual(DEFAULT_AGENT_PREFS);
  });

  it('sends only a choice the account still offers, and shows the provider default otherwise', () => {
    const models = [{ id: 'a', name: 'A', efforts: ['low', 'high'], defaultEffort: 'low', isDefault: true }, { id: 'b', name: 'B' }];
    expect(effectiveChoice(models, { model: 'b' })).toMatchObject({ model: { id: 'b' }, effort: undefined, send: { model: 'b' } });
    expect(effectiveChoice(models, { model: 'gone', effort: 'high' })).toMatchObject({ model: { id: 'a' }, effort: 'high', send: { effort: 'high' } });
    expect(effectiveChoice(models, { model: 'a', effort: 'max' })).toMatchObject({ effort: 'low', send: { model: 'a' } });
    expect(effectiveChoice('failed', { model: 'a' })).toEqual({ model: undefined, effort: undefined, send: {} });
  });
});

describe('Agents panel', () => {
  it('runs Codex and Claude Code side by side on one query: applying one proposal makes the other stale', async () => {
    const { current, orders, sql } = workspace();
    const host = new FakeAgentHost().install()
      .script('codex', [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'SELECT 1')]])
      .script('claude', [[read('t', 'k', 0)], [sqlEdit('t', 'q', 0, 'select 1 -- claude')]]);
    const view = panel(current);
    try {
      expect(screen.getAllByRole('tab').map(item => item.textContent)).toEqual(['CodexReady', 'Claude CodeReady']);
      await ask('Uppercase');
      await waitFor(() => inPanel(/Codex/).getByRole('button', { name: 'Apply to query' }));
      await ask('Review', 'Claude Code');
      expect(tab(/Claude Code/).getAttribute('aria-selected')).toBe('true');
      expect(inPanel(/Claude Code/).getByText(/^Orders/, { selector: 'strong' })).toBeTruthy();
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
      expect(sqlApi.execute).not.toHaveBeenCalled();
    } finally { view.unmount(); }
  });

  it('keeps a conversation on the document it started on, and a new conversation takes the shown one', async () => {
    const { session, current, orders, customers, sql } = workspace();
    const host = new FakeAgentHost().install()
      .script('codex', [[read('t', 'c', 0)], [], [], [sqlEdit('t', 'p', 0, 'SELECT 1')], [{ type: 'turn.completed', turn: 't', status: 'completed' }]])
      .script('codex', [[{ type: 'turn.completed', turn: 't', status: 'completed' }]]);
    const view = panel(current);
    try {
      await ask('Uppercase');
      await waitFor(() => expect(host.calls('toolResult', 'codex')).toHaveLength(1));
      // Switch documents mid-turn: the turn goes on with Orders, and sending waits for a switch back or a new conversation.
      act(() => session.activateDocument(customers));
      fireEvent.click(await waitFor(() => inPanel(/Codex/).getByRole('button', { name: 'Apply to query' })));
      expect(sql(orders)).toBe('SELECT 1;');
      expect(sql(customers)).toBe('select 2;');
      expect(inPanel(/Codex/).getByRole('note').textContent).toMatch(/^This conversation is about “Orders.*”\. Switch back to it, or start a new conversation about “Customers”\.$/);
      fireEvent.change(inPanel(/Codex/).getByLabelText('Message Codex'), { target: { value: 'More' } });
      await waitFor(() => expect(inPanel(/Codex/).getByRole('button', { name: 'Send' })).toHaveProperty('disabled', true));
      fireEvent.click(await waitFor(() => { const button = inPanel(/Codex/).getByRole('button', { name: 'New conversation' }); expect(button).toHaveProperty('disabled', false); return button; }));
      await waitFor(() => expect(host.calls('close', 'codex')).toHaveLength(1));
      expect(inPanel(/Codex/).getByLabelText('Message Codex')).toHaveProperty('value', 'More');
      await ask('More');
      await waitFor(() => expect(host.calls('open', 'codex').map(call => (call.args.target as { document: string }).document)).toEqual([orders, customers]));
    } finally { view.unmount(); }
  });

  it('stops one provider without disturbing the other; hiding keeps both running; closing a tab ends its conversation', async () => {
    const { current } = workspace();
    const host = new FakeAgentHost().install().script('codex', []).script('claude', []);
    const hide = vi.fn();
    const view = render(<AgentsPanel open current={current} onHide={hide} />);
    try {
      await ask('Think for a while');
      await ask('Think too', 'Claude Code');
      await waitFor(() => expect(host.calls('poll', 'claude').length).toBeGreaterThan(0));
      fireEvent.click(tab(/Codex/));
      // A working tab cannot be closed.
      expect(screen.getByRole('button', { name: 'Close the Codex tab' }).getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(await waitFor(() => inPanel(/Codex/).getByRole('button', { name: 'Stop' })));
      expect(await waitFor(() => inPanel(/Codex/).getByText('Stopped.'))).toBeTruthy();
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

      fireEvent.click(screen.getByRole('button', { name: 'Close the Codex tab' }));
      await waitFor(() => expect(host.calls('close').map(call => call.provider)).toEqual(['codex']));
      expect(screen.getAllByRole('tab')).toHaveLength(1);
      expect(tab(/Claude Code/).getAttribute('aria-selected')).toBe('true');
      // The last tab has no ×; + reopens the closed one, which stays closed across a reload until then.
      expect(screen.queryByRole('button', { name: 'Close the Claude Code tab' })).toBeNull();
      expect(readAgentPrefs().closed).toEqual(['codex']);
      fireEvent.click(screen.getByRole('button', { name: 'Open an agent tab' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Codex' }));
      expect(tab(/Codex/).getAttribute('aria-selected')).toBe('true');
      expect(readAgentPrefs()).toMatchObject({ closed: [], active: 'codex' });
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
      .script('claude', [[read('t', 'k', 1)], [sqlEdit('t', 'q', 1, 'SELECT 9')]]);
    const view = panel(current);
    try {
      await ask('Fix it');
      fireEvent.click(await waitFor(() => inPanel(/Codex/).getByRole('button', { name: 'Apply to query' })));
      expect(sql(orders)).toBe('SELECT 1;');

      await ask('Review', 'Claude Code');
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
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'c', 0, 'read_console_context')],
      [{ type: 'turn.completed', turn: 't', status: 'completed' }], [read('t', 'd', 0, 'read_console_context')]]);
    const view = panel(fixed(target, 'console:w'));
    try {
      await ask('Why did it fail?');
      await waitFor(() => expect(host.calls('toolResult')[0]?.args.result).toMatchObject({ sampleShared: false }));
      const optIn = inPanel(/Codex/).getByLabelText('Also share up to 5 rows of the last result');
      expect(optIn).toHaveProperty('checked', false);
      fireEvent.click(optIn);
      await ask('And now?');
      await waitFor(() => expect(host.calls('toolResult')[1]?.args.result).toMatchObject({ sampleShared: true }));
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
    const view = panel({ describe: () => 'Shop', key: () => 'model:k', resolve: () => modelTarget(actions, 'k'), subscribe: () => () => undefined });
    try {
      await ask('Add a table');
      expect(await screen.findByText('Checking the proposal…')).toBeTruthy();
      act(() => { state = modelingReducer(state, { type: 'MODEL_CLOSED', key: 'k' }); listeners.forEach(listener => listener()); });
      expect(await screen.findByText('The document was closed; nothing was applied.')).toBeTruthy();
      await waitFor(() => expect(host.calls('close')).toHaveLength(1));
      finishCheck(undefined as never);
      expect(edit).not.toHaveBeenCalled();
      expect(host.calls('resolve')).toHaveLength(0);
      expect(within(tab(/Codex/)).getByText('Document closed')).toBeTruthy();
    } finally { view.unmount(); }
  });

  it('shows the Codex conversation as a chat: Enter sends, turns stay in the transcript, New conversation starts over', async () => {
    const { current } = workspace();
    const host = new FakeAgentHost().install()
      .script('codex', [[{ type: 'text.delta', turn: 't', text: 'First ' }, { type: 'text.delta', turn: 't', text: 'answer' }, { type: 'turn.completed', turn: 't', status: 'completed' }],
        [{ type: 'text.delta', turn: 't', text: 'Second answer' }, { type: 'turn.completed', turn: 't', status: 'completed' }]])
      .script('codex', []);
    const view = panel(current);
    try {
      const box = await waitFor(() => { const element = screen.getByLabelText('Message Codex'); expect(element).toHaveProperty('disabled', false); return element; });
      fireEvent.change(box, { target: { value: 'One' } });
      fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
      expect(host.calls('open')).toHaveLength(0);
      fireEvent.keyDown(box, { key: 'Enter' });
      expect(await screen.findByText('First answer')).toBeTruthy();
      await ask('Two');
      expect(await screen.findByText('Second answer')).toBeTruthy();
      expect(screen.getByText('One')).toBeTruthy();
      expect(host.calls('open', 'codex')).toHaveLength(1);

      // + offers quick requests for the document kind, and a new conversation.
      fireEvent.click(inPanel(/Codex/).getByRole('button', { name: 'Add' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Explain this query' }));
      expect(screen.getByLabelText('Message Codex')).toHaveProperty('value', 'Explain what this query does.');
      fireEvent.click(inPanel(/Codex/).getByRole('button', { name: 'Add' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'New conversation' }));
      await waitFor(() => expect(host.calls('close', 'codex')).toHaveLength(1));
      expect(screen.queryByText('First answer')).toBeNull();
      await ask('Three');
      await waitFor(() => expect(host.calls('open', 'codex')).toHaveLength(2));
    } finally { view.unmount(); }
  });

  it('lists each provider’s models, sends the chosen model and effort, and remembers them', async () => {
    const { current } = workspace();
    const host = new FakeAgentHost().install().script('codex', []).script('claude', []);
    const view = panel(current);
    try {
      const picker = await waitFor(() => { const button = inPanel(/Codex/).getByRole('button', { name: 'Model and reasoning effort' }); expect(button.textContent).toBe('GPT ALow'); return button; });
      fireEvent.click(picker);
      expect(screen.getAllByRole('menuitemradio').map(item => [item.textContent, item.getAttribute('aria-checked')])).toEqual([
        ['GPT ADefault', 'true'], ['GPT B', 'false'], ['Low', 'true'], ['High', 'false']]);
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'High' }));
      await ask('Hi');
      // Choosing an effort keeps the model it was chosen for.
      await waitFor(() => expect(host.calls('start', 'codex')[0]?.args).toMatchObject({ prompt: 'Hi', model: 'gpt-a', effort: 'high' }));
      fireEvent.click(inPanel(/Codex/).getByRole('button', { name: 'Model and reasoning effort' }));
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'GPT B' }));
      expect(readAgentPrefs().choices.codex).toEqual({ model: 'gpt-b' });

      // Claude Code starts with the chosen model and takes it with each message too.
      fireEvent.click(tab(/Claude Code/));
      fireEvent.click(await waitFor(() => { const button = inPanel(/Claude Code/).getByRole('button', { name: 'Model and reasoning effort' }); expect(button.textContent).toContain('Default (recommended)'); return button; }));
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'Sonnet' }));
      await ask('Hello', 'Claude Code');
      await waitFor(() => expect(host.calls('open', 'claude')[0]?.args).toMatchObject({ model: 'sonnet', revision: 0 }));
      await waitFor(() => expect(host.calls('start', 'claude')[0]?.args).toMatchObject({ prompt: 'Hello', model: 'sonnet' }));
      expect(host.calls('models').map(call => call.provider).sort()).toEqual(['claude', 'codex']);
    } finally { view.unmount(); }
  });

  it('offers the default model when a provider lists none, and asks again from the picker', async () => {
    const { current } = workspace();
    const host = new FakeAgentHost().install();
    delete host.models.codex;
    const view = panel(current);
    try {
      const picker = await waitFor(() => { const button = inPanel(/Codex/).getByRole('button', { name: 'Model and reasoning effort' }); expect(button.textContent).toBe('Default model'); return button; });
      await waitFor(() => expect(host.calls('models', 'codex')).toHaveLength(1));
      host.models.codex = [{ id: 'gpt-c', name: 'GPT C' }];
      fireEvent.click(picker);
      await waitFor(() => expect(picker.textContent).toBe('GPT C'));
    } finally { view.unmount(); }
  });

  it('applies proposals at once with Auto', async () => {
    const { current, orders, sql } = workspace();
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'SELECT 1')]]);
    const view = panel(current);
    try {
      const auto = await waitFor(() => inPanel(/Codex/).getByRole('button', { name: 'Auto' }));
      fireEvent.click(auto);
      expect(auto.getAttribute('aria-pressed')).toBe('true');
      expect(readAgentPrefs().autoApprove).toBe(true);
      await ask('Uppercase');
      await waitFor(() => expect(sql(orders)).toBe('SELECT 1;'));
      expect(host.calls('resolve', 'codex').map(call => call.args.decision)).toEqual(['accept']);
    } finally { view.unmount(); }
  });

  it('chats with Claude Code like Codex: streamed replies, Esc stops, and a failed turn says why', async () => {
    const { current } = workspace();
    const host = new FakeAgentHost().install().script('claude', [
      [{ type: 'text.delta', turn: 't', text: 'Hello from ' }, { type: 'text.delta', turn: 't', text: 'Claude' }, { type: 'turn.completed', turn: 't', status: 'completed' }],
      [], [], [{ type: 'turn.completed', turn: 't', status: 'failed', reason: 'claude_signed_out' }]]);
    const view = panel(current);
    try {
      await ask('Describe it', 'Claude Code');
      expect(await inPanel(/Claude Code/).findByText('Hello from Claude')).toBeTruthy();
      expect(inPanel(/Claude Code/).queryByRole('textbox', { name: /terminal/i })).toBeNull();
      await ask('Think', 'Claude Code');
      await waitFor(() => expect(inPanel(/Claude Code/).getByRole('button', { name: 'Stop' })).toBeTruthy());
      fireEvent.keyDown(inPanel(/Claude Code/).getByLabelText('Message Claude Code'), { key: 'Escape' });
      expect(await inPanel(/Claude Code/).findByText('Stopped.')).toBeTruthy();
      expect(host.calls('cancel').map(call => call.provider)).toEqual(['claude']);
      await ask('Again', 'Claude Code');
      expect(await inPanel(/Claude Code/).findByText('Claude Code is not signed in. Sign in with your Claude account and send again.')).toBeTruthy();
      expect(host.calls('open', 'claude')).toHaveLength(1);
    } finally { view.unmount(); }
  });

  it('is keyboard accessible: provider tabs move with arrow keys, Delete closes one, and the width follows the separator', async () => {
    const { current } = workspace();
    new FakeAgentHost().install();
    const view = panel(current);
    try {
      const [codex, claude] = screen.getAllByRole('tab');
      expect(codex.getAttribute('aria-selected')).toBe('true');
      fireEvent.keyDown(codex, { key: 'ArrowRight' });
      expect(claude.getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(claude);
      fireEvent.keyDown(claude, { key: 'Home' });
      expect(codex.getAttribute('aria-selected')).toBe('true');
      fireEvent.keyDown(codex, { key: 'Delete' });
      expect(screen.getAllByRole('tab').map(item => item.getAttribute('data-agent-tab'))).toEqual(['claude']);
      const separator = screen.getByRole('separator', { name: 'Agents panel width' });
      const before = Number(separator.getAttribute('aria-valuenow'));
      fireEvent.keyDown(separator, { key: 'ArrowLeft' });
      expect(Number(separator.getAttribute('aria-valuenow'))).toBe(before + 20);
    } finally { view.unmount(); }
  });

  it('shows setup for a provider that is not ready, and explains that local agents need the desktop app', async () => {
    const { current } = workspace();
    const host = new FakeAgentHost().install();
    host.providers = [{ id: 'codex', state: 'signed_out' }, { id: 'claude', state: 'claude_missing' }];
    let view = panel(current);
    try {
      expect(await waitFor(() => inPanel(/Codex/).getByRole('button', { name: 'Sign in with ChatGPT' }))).toBeTruthy();
      expect(inPanel(/Codex/).getByText('Sign-in needed')).toBeTruthy();
      expect(inPanel(/Codex/).getByLabelText('Message Codex')).toHaveProperty('disabled', true);
      expect(inPanel(/Claude Code/).getByText('Install the Claude Code CLI, then check again.', { ignore: 'script' })).toBeTruthy();
    } finally { view.unmount(); }
    host.providers = [{ id: 'codex', state: 'ready' }, { id: 'claude', state: 'claude_signed_out' }];
    view = panel(current);
    try {
      fireEvent.click(await waitFor(() => inPanel(/Claude Code/).getByRole('button', { name: 'Sign in with Claude', hidden: true })));
      await waitFor(() => expect(host.calls('signIn').map(call => call.provider)).toEqual(['claude']));
      expect(await waitFor(() => inPanel(/Claude Code/).getByText('Complete sign-in in your browser.', { ignore: 'script' }))).toBeTruthy();
    } finally { view.unmount(); }
    vi.unstubAllGlobals();
    view = panel(current);
    try {
      expect(await screen.findByText('Local agents require the desktop app.')).toBeTruthy();
    } finally { view.unmount(); }
  });
});

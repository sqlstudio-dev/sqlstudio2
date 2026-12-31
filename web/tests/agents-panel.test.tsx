import { readFileSync } from 'node:fs';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelsApi } from '../src/api/modelsApi';
import { sqlApi } from '../src/api/sqlApi';
import { closeTab, DEFAULT_AGENT_PREFS, effectiveChoice, openTabs, readAgentPrefs, reopenTab } from '../src/assistant/agentTabs';
import type { TargetBinding } from '../src/assistant/contract';
import type { AgentWorkspace } from '../src/assistant/agentWorkspaces';
import type { AgentTarget } from '../src/assistant/targets';
import { consoleTarget, type WorkspaceFacts } from '../src/assistant/workspaceTargets';
import { AgentsPanel } from '../src/components/agents/AgentsPanel';
import { WorkspaceView } from '../src/components/workspace/WorkspaceView';
import { ConnectionsContext } from '../src/context/ConnectionsContext';
import { newWorkspaceId } from '../src/models/workspace';
import type { ModelDocument } from '../src/models/modeling';
import type { ConnectionProfile } from '../src/models/sql';
import { initialModelingState, modelingReducer, type ModelingState } from '../src/modeling/modelingReducer';
import { mysqlDialect } from '../src/sql/dialects';
import { SqlWorkspaceSession } from '../src/workspaces/SqlWorkspaceSession';
import { agentWorkspace, fixedWorkspace, modelAgentWorkspace } from './support/agentWorkspace';
import { consoleRead, FakeAgentHost, read, sqlEdit } from './support/fakeAgentHost';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: { createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn() } }));
vi.mock('../src/api/modelsApi', () => ({ modelsApi: { designerCapabilities: vi.fn(), engineer: vi.fn() } }));

const connection: ConnectionProfile = { id: 'c', name: 'Prod', type: 'mysql', host: 'db', port: 3306, username: 'u', database: 'shop',
  default: false, lastConnected: null, options: {} };
const facts: WorkspaceFacts = { workspace: 'w', engine: 'mysql', dialect: mysqlDialect };

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.mocked(sqlApi.closeSession).mockResolvedValue(undefined);
});
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

/** A SQL Editor workspace with two query documents, the first shown, nothing connected. */
function workspace(id = 'w', profile = connection, activate?: () => void) {
  const session = new SqlWorkspaceSession('editor', profile, 'p', () => undefined,
    [{ kind: 'query', title: 'Orders', sql: 'select 1;' }, { kind: 'query', title: 'Customers', sql: 'select 2;' }]);
  const [orders, customers] = session.getState().documents.map(document => document.id);
  session.activateDocument(orders);
  const current = agentWorkspace(session, profile, { id, activate });
  const sql = (id: string) => { const document = session.getState().documents.find(item => item.id === id); return document?.kind === 'query' ? document.sql : null; };
  return { session, orders, customers, current, sql };
}

const agents = (current: AgentWorkspace, open = true, onHide = () => undefined) => <AgentsPanel open={open} workspaces={[current]} shown={current.key} onHide={onHide} />;
const panel = (current: AgentWorkspace) => render(agents(current));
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
      expect(inPanel(/Claude Code/).getByText('Orders', { selector: '.agent-about' })).toBeTruthy();
      await waitFor(() => expect(inPanel(/Claude Code/).getByRole('button', { name: 'Apply to query' })).toBeTruthy());
      // Both conversations stay mounted: Codex's proposal is still there while Claude's tab is shown.
      expect(inPanel(/Codex/).getByRole('button', { name: 'Apply to query', hidden: true })).toBeTruthy();
      expect(within(tab(/Codex/)).getByText('Proposal to review')).toBeTruthy();

      fireEvent.click(tab(/Codex/));
      fireEvent.click(inPanel(/Codex/).getByRole('button', { name: 'Apply to query' }));
      expect(sql(orders)).toBe('SELECT 1;');
      await waitFor(() => expect(host.calls('resolve', 'claude').map(call => call.args.decision)).toEqual(['stale']));
      await waitFor(() => expect(host.calls('resolve', 'codex').map(call => call.args)).toEqual([expect.objectContaining({ decision: 'accept', revision: 0 })]));
      expect(await inPanel(/Claude Code/).findByText(/Outdated: the document changed/, { ignore: 'script' })).toBeTruthy();
      expect(sqlApi.execute).not.toHaveBeenCalled();
    } finally { view.unmount(); }
  });

  it('stops one provider without disturbing the other; hiding keeps both running; closing a tab ends its conversation', async () => {
    const { current } = workspace();
    const host = new FakeAgentHost().install().script('codex', []).script('claude', []);
    const hide = vi.fn();
    const view = render(agents(current, true, hide));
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
      view.rerender(agents(current, false, hide));
      expect(screen.queryByRole('complementary', { name: 'Agents' })).toBeNull();
      expect(host.calls('close')).toHaveLength(0);
      view.rerender(agents(current, true, hide));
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

  it.each(['permission', 'review'])('keeps a provider open that another window closes while its turn waits for %s', async state => {
    const { session, current } = workspace('w', { ...connection, assistantId: 'grant', assistantAccess: 'read' });
    const host = new FakeAgentHost().install().script('codex', state === 'review' ? [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'SELECT 1')]]
      : [[{ ...read('t', 'q', 0, 'run_query'), input: { sql: 'SELECT 1' } }]]);
    const view = panel(current);
    const closedElsewhere = (key: string | null = 'endless.agents.tabs') => {
      localStorage.setItem('endless.agents.tabs', JSON.stringify({ version: 1, ...DEFAULT_AGENT_PREFS, closed: ['codex'], active: 'claude', autoApprove: true }));
      act(() => { window.dispatchEvent(new StorageEvent('storage', { key })); });
    };
    try {
      await ask('Rewrite');
      await inPanel(/Codex/).findByRole('button', { name: state === 'review' ? 'Reject' : "Don't allow" });
      closedElsewhere();
      closedElsewhere(null);
      expect(screen.getAllByRole('tab')).toHaveLength(2);
      expect(inPanel(/Codex/).getByText('Rewrite')).toBeTruthy();
      // The other choices still arrive.
      expect(tab(/Claude Code/).getAttribute('aria-selected')).toBe('true');
      expect(host.calls('close')).toHaveLength(0);
      fireEvent.click(inPanel(/Codex/).getByRole('button', { name: 'Stop', hidden: true }));
      await inPanel(/Codex/).findByText('Stopped.');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Close the Codex tab' }).getAttribute('aria-disabled')).toBe('false'));
      closedElsewhere();
      expect(screen.getAllByRole('tab')).toHaveLength(1);
      await waitFor(() => expect(host.calls('close')).toHaveLength(1));
    } finally { view.unmount(); session.dispose(); }
  });

  it('cuts or wraps long model and effort names instead of widening the panel', async () => {
    const style = document.createElement('style');
    style.textContent = readFileSync('src/console.css', 'utf-8');
    document.head.append(style);
    const { session, current } = workspace();
    const host = new FakeAgentHost().install();
    host.models.codex = [{ id: 'long', name: 'M'.repeat(100), description: 'D'.repeat(200), efforts: ['e'.repeat(20)], defaultEffort: 'e'.repeat(20), isDefault: true }];
    const view = panel(current);
    try {
      const button = await waitFor(() => { const found = inPanel(/Codex/).getByRole('button', { name: 'Model and reasoning effort' }); expect(found.textContent).toContain('MMM'); return found; });
      for (const label of button.querySelectorAll('span')) {
        const { minWidth, overflow, textOverflow } = getComputedStyle(label);
        expect([parseFloat(minWidth), overflow, textOverflow]).toEqual([0, 'hidden', 'ellipsis']);
      }
      fireEvent.click(button);
      const options = inPanel(/Codex/).getAllByRole('menuitemradio').map(item => item.querySelector('.composer-option'));
      expect(options).toHaveLength(2);
      for (const option of options) {
        const { minWidth, overflowWrap } = getComputedStyle(option!);
        expect([parseFloat(minWidth), overflowWrap]).toEqual([0, 'anywhere']);
      }
    } finally { view.unmount(); session.dispose(); style.remove(); }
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
      const apply = inPanel(/Claude Code/).getByRole('button', { name: 'Apply to query' });
      act(() => session.dispose());
      fireEvent.click(apply);
      view.rerender(<AgentsPanel open workspaces={[]} shown={null} onHide={() => undefined} />);
      await waitFor(() => expect(host.calls('close').map(call => call.provider).sort()).toEqual(['claude', 'codex']));
      for (const name of [/Codex/, /Claude Code/]) expect(within(tab(name)).getByText('Ready')).toBeTruthy();
      expect(inPanel(/Claude Code/).getByText('Open a query, a console or a model to work on it with Claude Code.')).toBeTruthy();
      expect(inPanel(/Claude Code/).queryByRole('textbox')).toBeNull();
      expect(sql(orders)).toBe('SELECT 1;');
      expect(host.calls('resolve', 'claude')).toHaveLength(0);
      expect(sqlApi.execute).not.toHaveBeenCalled();
    } finally { view.unmount(); }
  });

  it('shares console result rows only after the visible opt-in', async () => {
    const session = new SqlWorkspaceSession('notebook', connection, 'p', () => undefined);
    const target = consoleTarget(session, facts)!;
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'c', 0, 'read_console_context')],
      [{ type: 'turn.completed', turn: 't', status: 'completed' }], [read('t', 'd', 0, 'read_console_context')]]);
    const view = panel(fixedWorkspace(target, 'console:w'));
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
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'c', 0, 'read_model')], [{ type: 'proposal', turn: 't', proposal: 'p', tool: 'propose_model_changes', revision: 0,
      change: { summary: 'Add a table.', operations: [{ op: 'add_table', ref: 'x', schemaId: 's1', name: 'x', columns: [{ name: 'id', typeId: 'int' }] }] } }]]);
    const view = panel(modelAgentWorkspace(actions, tabOf()!, () => undefined));
    try {
      expect(within(screen.getByRole('group', { name: 'Model' })).getByText('Offline model')).toBeTruthy();
      await ask('Add a table');
      expect(await screen.findByText('Checking the proposal…')).toBeTruthy();
      expect(screen.getByRole('region', { name: 'Agent proposal' }).textContent).toContain('Shop');
      act(() => { state = modelingReducer(state, { type: 'MODEL_CLOSED', key: 'k' }); listeners.forEach(listener => listener()); });
      expect(screen.queryByRole('region', { name: 'Agent proposal' })).toBeNull();
      view.rerender(<AgentsPanel open workspaces={[]} shown={null} onHide={() => undefined} />);
      await waitFor(() => expect(host.calls('close')).toHaveLength(1));
      finishCheck(undefined as never);
      expect(edit).not.toHaveBeenCalled();
      expect(host.calls('resolve')).toHaveLength(0);
      expect(within(tab(/Codex/)).getByText('Ready')).toBeTruthy();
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

  it('repeats only the latest finished prompt once with the current model and keeps the draft', async () => {
    const { current } = workspace();
    const done = { type: 'turn.completed', turn: 't', status: 'completed' };
    const host = new FakeAgentHost().install().script('codex', [[done], [done]]);
    const view = panel(current);
    try {
      await ask('First');
      await screen.findByRole('button', { name: 'Send again' });
      await ask('Latest');
      const repeat = await screen.findByRole('button', { name: 'Send again' });
      expect(repeat.title).toBe('Send again');
      expect(repeat.closest('.agent-turn')?.textContent).toContain('Latest');
      fireEvent.change(screen.getByLabelText('Message Codex'), { target: { value: 'Unfinished draft' } });
      fireEvent.click(screen.getByRole('button', { name: 'Model and reasoning effort' }));
      fireEvent.click(screen.getByRole('menuitemradio', { name: 'GPT B' }));
      fireEvent.click(repeat);
      fireEvent.click(repeat);
      await waitFor(() => expect(host.calls('start')).toHaveLength(3));
      expect(host.calls('start')[2].args).toMatchObject({ prompt: 'Latest', model: 'gpt-b' });
      expect(host.calls('open')).toHaveLength(1);
      expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull();
      expect(screen.getByLabelText('Message Codex')).toHaveProperty('value', 'Unfinished draft');
      expect(screen.getAllByText('Latest')).toHaveLength(2);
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
      // Not "Loading models…" any more: only then does the picker ask again.
      await waitFor(() => expect(picker.textContent).toBe('Default model'));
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
      expect(inPanel(/Claude Code/).getByRole('button', { name: 'Send again' })).toBeTruthy();
      expect(host.calls('cancel').map(call => call.provider)).toEqual(['claude']);
      await ask('Again', 'Claude Code');
      expect(await inPanel(/Claude Code/).findByText('Claude Code is not signed in. Sign in with your Claude account and send again.')).toBeTruthy();
      expect(host.calls('open', 'claude')).toHaveLength(1);
      fireEvent.click(inPanel(/Claude Code/).getByRole('button', { name: 'Send again' }));
      await waitFor(() => expect(host.calls('start', 'claude')).toHaveLength(4));
      expect(host.calls('open', 'claude')).toHaveLength(1);
      expect(inPanel(/Claude Code/).getByText('Hello from Claude')).toBeTruthy();
      expect(host.calls('start', 'claude')[3].args.prompt).toBe('Again');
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

describe('actions on completed replies', () => {
  const delta = (text: string) => ({ type: 'text.delta', turn: 't', text });
  const done = { type: 'turn.completed', turn: 't', status: 'completed' };

  function showConsole(session: SqlWorkspaceSession) {
    const target = consoleTarget(session, facts)!;
    const current = fixedWorkspace(target, 'console:w');
    const scroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    const id = newWorkspaceId();
    const tree = (shown: boolean) => <ConnectionsContext.Provider value={{
      state: { status: 'ready', plugins: [], error: null, connections: [connection] },
      reload: vi.fn(), add: vi.fn(), update: vi.fn(), remove: vi.fn(), importXml: vi.fn(), setMcpAccess: vi.fn(), markUsed: vi.fn(),
    }}>
      {shown && <WorkspaceView session={session} labelledBy="console" tab={{ id, tool: 'console', connection, connectionId: connection.id, profileRemoved: false }} />}
      {agents(current)}
    </ConnectionsContext.Provider>;
    const view = render(tree(true));
    return {
      target,
      show: (shown: boolean) => view.rerender(tree(shown)),
      close() { view.unmount(); session.dispose(); Element.prototype.scrollIntoView = scroll; },
    };
  }

  it.each(['cancelled', 'failed', 'completed'])('leaves unclosed SQL visible without actions after a %s turn', async status => {
    const { current, session } = workspace();
    new FakeAgentHost().install().script('codex', [[delta('```sql\nSELECT 1;\nDELETE FROM orders'),
      { ...done, status, ...(status === 'failed' && { reason: 'provider_failed' }) }]]);
    const view = panel(current);
    try {
      await ask('Example');
      await screen.findByRole('button', { name: 'Send again' });
      expect(screen.getByText(/DELETE FROM orders/, { selector: 'pre' }).closest('.agent-turn')?.getAttribute('data-turn')).toBe(status);
      expect(screen.queryByRole('button', { name: /Add to|More ways/ })).toBeNull();
    } finally { view.unmount(); session.dispose(); }
  });

  it('uses the connection engine even when the fence and fallback dialect both say mysql', async () => {
    const session = new SqlWorkspaceSession('notebook', { ...connection, type: 'sqlite' }, 'p', () => undefined);
    const sql = 'SELECT 1; --cleanup; DROP TABLE t;\nSELECT 2;';
    new FakeAgentHost().install().script('codex', [[delta('```mysql\n' + sql + '\n```'), done]]);
    const view = panel(fixedWorkspace(consoleTarget(session, { ...facts, engine: 'sqlite' })!, 'console:w'));
    try {
      await ask('Example');
      fireEvent.click(await screen.findByRole('button', { name: /Put in console input/ }));
      expect(session.getState().documents[0]).toMatchObject({ sql });
    } finally { view.unmount(); session.dispose(); }
  });

  it('streams a block, then replaces console input in one undoable step without calling the agent or database', async () => {
    const host = new FakeAgentHost().install().script('codex', [[delta('```sql\n-- first\nSHOW TABLES FROM x;')]]);
    const session = new SqlWorkspaceSession('notebook', connection, 'p', () => undefined);
    vi.mocked(sqlApi.createSession).mockResolvedValueOnce({ ...connection, sessionId: 'live', connectionId: connection.id });
    await session.start();
    const view = showConsole(session);
    try {
      const input = screen.getByLabelText('SQL command');
      fireEvent.change(input, { target: { value: 'original draft' } });
      await ask('Show tables');
      await screen.findByText(/SHOW TABLES FROM x;/, { selector: 'pre' });
      const id = host.sessionIds('codex')[0];
      host.push(id, [delta('\n-- second\nSHOW FULL TABLES;\n-- third\nSELECT 42;\n```')]);
      await screen.findByText(/SELECT 42;/, { selector: 'pre' });
      expect(screen.queryByRole('button', { name: /Put in console input/ })).toBeNull();
      host.push(id, [done]);
      await screen.findByRole('button', { name: 'Send again' });
      const buttons = screen.getAllByRole('button', { name: /Put in console input/ });
      expect(buttons).toHaveLength(3);
      expect(buttons[1].getAttribute('aria-label')).toContain('SHOW FULL TABLES;');
      const requests = host.requests.length;
      fireEvent.keyDown(buttons[1], { key: 'Enter', ctrlKey: true });
      fireEvent.click(buttons[1]);
      expect(input).toHaveProperty('value', '-- second\nSHOW FULL TABLES;');
      expect(buttons[1].querySelector('.lucide-check')).toBeTruthy();
      expect(screen.getByText('Added to console.').getAttribute('role')).toBe('status');
      expect(document.activeElement).toBe(input);
      fireEvent.keyDown(document.activeElement!, { key: 'z', metaKey: true });
      expect(input).toHaveProperty('value', 'original draft');
      fireEvent.keyDown(input, { key: 'Z', shiftKey: true, ctrlKey: true });
      expect(input).toHaveProperty('value', '-- second\nSHOW FULL TABLES;');
      expect(sqlApi.execute).not.toHaveBeenCalled();
      expect(host.requests).toHaveLength(requests);
      expect(screen.queryByRole('region', { name: 'Database access' })).toBeNull();
      view.show(false);
      expect(screen.queryByLabelText('SQL command')).toBeNull();
      view.show(true);
      const restored = screen.getByLabelText('SQL command');
      fireEvent.keyDown(restored, { key: 'z', ctrlKey: true });
      expect(restored).toHaveProperty('value', 'original draft');
    } finally { view.close(); }
  });

  it.each([false, true])('handles focus and undo for console proposals with Auto set to %s', async auto => {
    const session = new SqlWorkspaceSession('notebook', connection, 'p', () => undefined);
    session.setSql('draft');
    const host = new FakeAgentHost().install().script('codex', [[delta('Proposing SQL')]]);
    const view = showConsole(session);
    try {
      if (auto) fireEvent.click(await inPanel(/Codex/).findByRole('button', { name: 'Auto' }));
      await ask('Propose SQL');
      await screen.findByText('Proposing SQL');
      const composer = inPanel(/Codex/).getByLabelText('Message Codex');
      composer.focus();
      expect(document.activeElement).toBe(composer);
      host.push(host.sessionIds('codex')[0], [consoleRead(1)], [{ type: 'proposal', turn: 't', proposal: 'p', tool: 'propose_console_input', revision: 1,
        change: { summary: 'Replace input.', sql: 'SELECT 2;' } }]);
      if (!auto) fireEvent.click(await screen.findByRole('button', { name: 'Put in console input' }));
      await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual(['accept']));
      const input = screen.getByLabelText('SQL command');
      expect(input).toHaveProperty('value', 'SELECT 2;');
      expect(document.activeElement).toBe(auto ? composer : input);
      input.focus();
      fireEvent.keyDown(input, { key: 'z', ctrlKey: true });
      expect(input).toHaveProperty('value', 'draft');
      expect(sqlApi.execute).not.toHaveBeenCalled();
    } finally { view.close(); }
  });

  it('replaces the latest session text even before the textarea has re-rendered', () => {
    const session = new SqlWorkspaceSession('notebook', connection, 'p', () => undefined);
    session.setSql('a much longer earlier draft');
    const view = showConsole(session);
    try {
      const input = screen.getByLabelText('SQL command');
      act(() => {
        session.setSql('new');
        expect(view.target.replySql!.apply('SELECT 1;')).toBe(true);
        expect(view.target.replySql!.apply('SELECT 2;')).toBe(true);
      });
      expect(input).toHaveProperty('value', 'SELECT 2;');
      fireEvent.keyDown(input, { key: 'z', ctrlKey: true });
      expect(input).toHaveProperty('value', 'SELECT 1;');
      fireEvent.keyDown(input, { key: 'z', ctrlKey: true });
      expect(input).toHaveProperty('value', 'new');
    } finally { view.close(); }
  });

  /** A finished reply with two statements, about Orders. */
  const twoStatements = [delta('```postgresql\nSELECT 4;\n-- next\nSELECT 5;\n```'), done];
  const moreButtons = () => screen.getAllByRole('button', { name: 'More ways to insert this SQL' });

  it('appends statements to the shown query in click order, also when the message was about another one', async () => {
    const { session, current, orders, customers, sql } = workspace();
    const host = new FakeAgentHost().install().script('codex', [twoStatements]);
    const view = panel(current);
    try {
      await ask('Queries');
      const button = await screen.findByRole('button', { name: /Add to Orders.*SELECT 5/s });
      expect(button.title).toBe('Add to Orders');
      expect(button.textContent).toBe('');
      expect(button.querySelector('.lucide-arrow-left-to-line')).toBeTruthy();
      fireEvent.click(button);
      expect(button.querySelector('.lucide-check')).toBeTruthy();
      expect(screen.getByText('Added to Orders.').getAttribute('role')).toBe('status');
      act(() => session.activateDocument(customers));
      expect(button.title).toBe('Add to Customers');
      expect(button).toHaveProperty('disabled', false);
      fireEvent.click(button);
      fireEvent.click(screen.getByRole('button', { name: /Add to Customers.*SELECT 4/ }));
      expect(sql(customers)).toBe('select 2;\n\n-- next\nSELECT 5;\n\nSELECT 4;');
      expect(sql(orders)).toBe('select 1;\n\n-- next\nSELECT 5;');
      act(() => session.closeDocument(orders));
      expect(button).toHaveProperty('disabled', false);
      expect(session.getState().documents).toHaveLength(1);
      expect(host.calls('resolve')).toHaveLength(0);
      expect(sqlApi.execute).not.toHaveBeenCalled();
      act(() => session.dispose());
      expect(button).toHaveProperty('disabled', true);
    } finally { view.unmount(); session.dispose(); }
  });

  it('opens a statement in a new tab from the keyboard, and adds to the shown query from the same menu', async () => {
    const { session, current, customers, sql } = workspace();
    new FakeAgentHost().install().script('codex', [twoStatements]);
    const view = panel(current);
    try {
      await ask('Queries');
      await screen.findByRole('button', { name: 'Send again' });
      act(() => session.activateDocument(customers));
      const [more] = moreButtons();
      expect(more.getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(more);
      expect(more.getAttribute('aria-expanded')).toBe('true');
      const menu = screen.getByRole('menu', { name: 'More ways to insert this SQL' });
      expect(menu.closest('.agents-panel')).toBeNull();
      expect(within(menu).getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Add to Customers', 'Open in a new tab']);
      expect(document.activeElement?.textContent).toBe('Add to Customers');
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
      fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).toBe(more);
      const { documents, activeDocumentId } = session.getState();
      expect(documents).toHaveLength(3);
      expect(documents[2]).toMatchObject({ id: activeDocumentId, kind: 'query', sql: 'SELECT 4;', executions: [] });
      expect(screen.getByText('Opened in a new tab.').getAttribute('role')).toBe('status');
      expect(sql(customers)).toBe('select 2;');

      act(() => session.activateDocument(customers));
      fireEvent.click(more);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Add to Customers' }));
      expect(sql(customers)).toBe('select 2;\n\nSELECT 4;');
      expect(session.getState().documents).toHaveLength(3);
      expect(sqlApi.execute).not.toHaveBeenCalled();
    } finally { view.unmount(); session.dispose(); }
  });

  it('closes the insert menu with Escape, a press outside or its own button, and keeps one open at a time', async () => {
    const { session, current, customers } = workspace();
    new FakeAgentHost().install().script('codex', [twoStatements]);
    const view = panel(current);
    const press = (element: Element) => { fireEvent.pointerDown(element); fireEvent.click(element); };
    try {
      await ask('Queries');
      await screen.findByRole('button', { name: 'Send again' });
      const [first, second] = moreButtons();
      press(first);
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).toBe(first);
      press(first);
      press(second);
      expect(screen.getAllByRole('menu')).toHaveLength(1);
      expect([first, second].map(button => button.getAttribute('aria-expanded'))).toEqual(['false', 'true']);
      press(second);
      expect(screen.queryByRole('menu')).toBeNull();
      press(second);
      fireEvent.pointerDown(document.body);
      expect(screen.queryByRole('menu')).toBeNull();
      // The menu goes away with the query it adds to, and does not come back by itself.
      press(first);
      act(() => { session.openTableDesign('shop'); });
      expect(screen.queryByRole('menu')).toBeNull();
      act(() => session.activateDocument(customers));
      expect(screen.queryByRole('menu')).toBeNull();
    } finally { view.unmount(); session.dispose(); }
  });

  it('offers no insert and sends nothing while the workspace shows a table design, and no insert while another one is shown', async () => {
    const { session, current, orders, customers, sql } = workspace();
    const other = workspace('w2');
    const host = new FakeAgentHost().install().script('codex', [twoStatements]);
    const two = (shown: string) => <AgentsPanel open workspaces={[current, other.current]} shown={shown} onHide={() => undefined} />;
    const view = render(two('w'));
    try {
      await ask('Queries');
      await screen.findByRole('button', { name: 'Send again' });
      const add = screen.getByRole('button', { name: /SELECT 4/ });
      const [more] = moreButtons();
      const states = () => [add, more].map(button => (button as HTMLButtonElement).disabled);
      expect(states()).toEqual([false, false]);
      act(() => { session.openTableDesign('shop'); });
      expect(states()).toEqual([true, true]);
      fireEvent.click(add);
      fireEvent.change(screen.getByLabelText('Message Codex'), { target: { value: 'Not now' } });
      expect(screen.getByText('Show a query in this SQL Editor to send a message.')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Send' })).toHaveProperty('disabled', true);
      expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull();
      fireEvent.keyDown(screen.getByLabelText('Message Codex'), { key: 'Enter' });
      act(() => session.activateDocument(customers));
      expect(states()).toEqual([false, false]);
      expect(screen.getByRole('button', { name: 'Send' })).toHaveProperty('disabled', false);
      fireEvent.click(more);
      view.rerender(two('w2'));
      expect(screen.queryByRole('menu')).toBeNull();
      expect(states()).toEqual([true, true]);
      fireEvent.click(add);
      expect([sql(orders), sql(customers), other.sql(other.orders)]).toEqual(['select 1;', 'select 2;', 'select 1;']);
      expect(host.calls('start')).toHaveLength(1);
    } finally { view.unmount(); session.dispose(); other.session.dispose(); }
  });

  it('keeps Auto and accepted proposals on the query the message was about while another one is shown', async () => {
    localStorage.setItem('endless.agents.tabs', JSON.stringify({ version: 1, ...DEFAULT_AGENT_PREFS, autoApprove: true }));
    const { session, current, orders, customers, sql } = workspace();
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'c', 0)]]);
    const view = panel(current);
    try {
      await ask('Rewrite');
      await waitFor(() => expect(host.calls('toolResult')).toHaveLength(1));
      act(() => session.activateDocument(customers));
      host.push(host.sessionIds('codex')[0], [sqlEdit('t', 'p', 0, 'SELECT 9')]);
      await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual(['accept']));
      expect([sql(orders), sql(customers)]).toEqual(['SELECT 9;', 'select 2;']);
      expect(session.getState().activeDocumentId).toBe(customers);
    } finally { view.unmount(); session.dispose(); }
  });

  it.each(['claimProposal', 'resolve'] as const)('handles expiry racing %s and accepts the next proposal', async op => {
    const session = new SqlWorkspaceSession('notebook', connection, 'p', () => undefined);
    const proposal = { type: 'proposal', turn: 't', proposal: 'p', tool: 'propose_console_input', revision: 0,
      change: { summary: 'Example', sql: 'SELECT 1' } };
    const host = new FakeAgentHost().install().script('claude', [[consoleRead()], [proposal]]);
    host.expireOn = op;
    const view = showConsole(session);
    try {
      await ask('SQL', 'Claude Code');
      const button = await screen.findByRole('button', { name: op === 'claimProposal' ? 'Put in console input' : 'Reject' });
      fireEvent.click(button);
      fireEvent.click(button);
      const expired = await screen.findByRole('region', { name: 'Expired proposal' });
      expect(expired.textContent).toContain('The assistant stopped waiting for your answer. You can still use the SQL below.');
      expect(screen.getByLabelText('SQL command')).toHaveProperty('value', '');
      expect(host.calls(op)).toHaveLength(1);
      expect(host.calls('resolve').map(call => call.args.decision)).toEqual(op === 'resolve' ? ['reject'] : []);
      host.push(host.sessionIds('claude')[0], [{ ...proposal, proposal: 'second', change: { summary: 'Next', sql: 'SELECT 2' } }]);
      fireEvent.click(await screen.findByRole('button', { name: 'Put in console input' }));
      await waitFor(() => expect(screen.getByLabelText('SQL command')).toHaveProperty('value', 'SELECT 2'));
      await waitFor(() => expect(host.calls('resolve').at(-1)?.args.decision).toBe('accept'));
      fireEvent.click(within(expired).getByRole('button', { name: /Put in console input/ }));
      expect(screen.getByLabelText('SQL command')).toHaveProperty('value', 'SELECT 1');
      expect(sqlApi.execute).not.toHaveBeenCalled();
    } finally { view.close(); }
  });

  it.each(['retry', 'expiry'] as const)('does not apply on a confirmation that came too late, then allows a %s', async next => {
    const session = new SqlWorkspaceSession('notebook', connection, 'p', () => undefined);
    const host = new FakeAgentHost().install().script('claude', [[consoleRead()], [{ type: 'proposal', turn: 't', proposal: 'p',
      tool: 'propose_console_input', revision: 0, change: { summary: 'Example', sql: 'SELECT 1' } }]]);
    host.claimDeadline = Date.now() - 1;
    const view = showConsole(session);
    try {
      await ask('SQL', 'Claude Code');
      fireEvent.click(await screen.findByRole('button', { name: 'Put in console input' }));
      await screen.findByText('Could not confirm the proposal. Try again.');
      expect(screen.getByLabelText('SQL command')).toHaveProperty('value', '');
      expect(screen.queryByRole('region', { name: 'Expired proposal' })).toBeNull();
      host.claimDeadline = undefined;
      if (next === 'retry') {
        fireEvent.click(screen.getByRole('button', { name: 'Put in console input' }));
        await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual(['accept']));
        expect(screen.getByLabelText('SQL command')).toHaveProperty('value', 'SELECT 1');
      } else {
        host.push(host.sessionIds('claude')[0], [{ type: 'proposal.expired', turn: 't', proposal: 'p' }]);
        await screen.findByRole('region', { name: 'Expired proposal' });
        expect(screen.getByLabelText('SQL command')).toHaveProperty('value', '');
        expect(host.calls('resolve')).toHaveLength(0);
      }
      expect(screen.queryByText('Could not confirm the proposal. Try again.')).toBeNull();
    } finally { view.close(); }
  });

  const proposed = { type: 'proposal', turn: 't', proposal: 'p', tool: 'propose_console_input', revision: 0,
    change: { summary: 'Example', sql: 'SELECT 1' } };

  it.each(['click', 'Auto'])('applies nothing when Stop comes before the claim of a proposal returns (%s)', async how => {
    if (how === 'Auto') localStorage.setItem('endless.agents.tabs', JSON.stringify({ version: 1, ...DEFAULT_AGENT_PREFS, autoApprove: true }));
    const session = new SqlWorkspaceSession('notebook', connection, 'p', () => undefined);
    const host = new FakeAgentHost().install().script('claude', [[consoleRead()], [proposed]]);
    const claim = Promise.withResolvers<void>();
    host.duringClaim = () => claim.promise;
    const view = showConsole(session);
    try {
      await ask('SQL', 'Claude Code');
      if (how === 'click') fireEvent.click(await screen.findByRole('button', { name: 'Put in console input' }));
      await waitFor(() => expect(host.calls('claimProposal')).toHaveLength(1));
      fireEvent.click(screen.getByRole('button', { name: /^Stop/ }));
      expect(screen.queryByRole('region', { name: 'Agent proposal' })).toBeNull();
      claim.resolve();
      await screen.findByText('Stopped.');
      expect(screen.getByLabelText('SQL command')).toHaveProperty('value', '');
      expect(host.calls('cancel')).toHaveLength(1);
      expect(host.calls('resolve')).toHaveLength(0);
      expect(screen.queryByRole('alert')).toBeNull();
      // The conversation goes on, and its next proposal works as usual.
      host.push(host.sessionIds('claude')[0], [consoleRead(0, 'd')], [{ ...proposed, proposal: 'next', change: { summary: 'Next', sql: 'SELECT 2' } }]);
      await ask('Again', 'Claude Code');
      if (how === 'click') fireEvent.click(await screen.findByRole('button', { name: 'Put in console input' }));
      await waitFor(() => expect(screen.getByLabelText('SQL command')).toHaveProperty('value', 'SELECT 2'));
      expect(host.calls('open')).toHaveLength(1);
    } finally { view.close(); }
  });

  it.each(['accept', 'reject', 'stale'] as const)('sends a lost %s again without applying the edit twice', async decision => {
    const session = new SqlWorkspaceSession('notebook', connection, 'p', () => undefined);
    const host = new FakeAgentHost().install().script('claude', [[consoleRead()], [proposed]]);
    host.lostOutcomes = 2;
    const view = showConsole(session);
    const input = () => screen.getByLabelText<HTMLTextAreaElement>('SQL command').value;
    try {
      await ask('SQL', 'Claude Code');
      const apply = await screen.findByRole('button', { name: 'Put in console input' });
      if (decision === 'stale') fireEvent.change(screen.getByLabelText('SQL command'), { target: { value: 'typed' } });
      else fireEvent.click(decision === 'accept' ? apply : screen.getByRole('button', { name: 'Reject' }));
      const again = await screen.findByRole('button', { name: 'Send outcome again' });
      expect(screen.getByRole('alert').textContent).toContain('Could not tell the agent the outcome.');
      expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
      // SQL that was not applied can be inserted before the agent heard the outcome.
      const insert = within(screen.getByRole('region', { name: 'Agent proposal' })).queryByRole('button', { name: /^Put in console input/ });
      if (decision === 'accept') expect(insert).toBeNull();
      else {
        fireEvent.click(insert!);
        expect(input()).toBe('SELECT 1');
        expect(host.calls('resolve')).toHaveLength(0);
      }
      // An edit made in the meantime shows whether anything is applied a second time.
      fireEvent.change(screen.getByLabelText('SQL command'), { target: { value: 'my own edit' } });
      fireEvent.click(again);
      await waitFor(() => expect(host.lostOutcomes).toBe(0));
      expect(host.calls('resolve')).toHaveLength(0);
      await waitFor(() => {
        const button = screen.queryByRole('button', { name: 'Send outcome again' });
        if (button) fireEvent.click(button);
        expect(host.calls('resolve')).toHaveLength(1);
      });
      expect(host.calls('resolve')[0].args).toMatchObject({ decision, proposal: 'p', ...(decision === 'accept' && { revision: 0 }) });
      await screen.findByRole('button', { name: 'Dismiss' });
      expect(screen.queryByRole('alert')).toBeNull();
      expect(input()).toBe('my own edit');
      expect(host.calls('claimProposal')).toHaveLength(decision === 'accept' ? 1 : 0);
      expect(host.calls('close')).toHaveLength(0);
    } finally { view.close(); }
  });

  it('shows an applied edit as applied when the agent stopped waiting before it heard so', async () => {
    const session = new SqlWorkspaceSession('notebook', connection, 'p', () => undefined);
    const host = new FakeAgentHost().install().script('claude', [[consoleRead()], [proposed]]);
    host.lostOutcomes = 1;
    const view = showConsole(session);
    try {
      await ask('SQL', 'Claude Code');
      fireEvent.click(await screen.findByRole('button', { name: 'Put in console input' }));
      await screen.findByRole('button', { name: 'Send outcome again' });
      host.push(host.sessionIds('claude')[0], [{ type: 'proposal.expired', turn: 't', proposal: 'p' }]);
      await screen.findByText(/The change was applied, but the agent stopped waiting/);
      expect(screen.queryByRole('region', { name: 'Expired proposal' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Send outcome again' })).toBeNull();
      expect(screen.getByLabelText('SQL command')).toHaveProperty('value', 'SELECT 1');
    } finally { view.close(); }
  });

  it('never applies an expired model proposal or offers it as SQL, even with Auto on', async () => {
    localStorage.setItem('endless.agents.tabs', JSON.stringify({ version: 1, ...DEFAULT_AGENT_PREFS, autoApprove: true }));
    const apply = vi.fn();
    const target: AgentTarget = {
      shares: 'Model', read: async () => ({ model: {} }),
      binding: { target: { kind: 'model', workspace: 'k', document: 'm1' }, revision: () => 0, subscribe: () => () => undefined },
      prepare: async () => ({ status: 'ready', review: { kind: 'model', items: [], warnings: [], issues: [], script: '' }, outdated: () => null, apply }),
    };
    const host = new FakeAgentHost().install().script('claude', [[read('t', 'c', 0, 'read_model')], [{ type: 'proposal', turn: 't', proposal: 'p',
      tool: 'propose_model_changes', revision: 0, change: { summary: 'Rename', operations: [{ op: 'rename_table', table: 't1', name: 'new' }] } }]]);
    host.expireOn = 'claimProposal';
    const view = panel(fixedWorkspace(target));
    try {
      await ask('Rename', 'Claude Code');
      const card = await screen.findByRole('region', { name: 'Expired proposal' });
      expect(card.textContent).toContain('The assistant stopped waiting for your answer.');
      expect(card.querySelector('button')).toBeNull();
      expect(apply).not.toHaveBeenCalled();
      expect(host.calls('resolve')).toHaveLength(0);
    } finally { view.unmount(); }
  });

  it.each(['reject', 'stale', 'invalid', 'accept'] as const)('offers the SQL of a settled proposal only when it was not applied (%s)', async decision => {
    const { session, current, orders, sql } = workspace();
    const host = new FakeAgentHost().install().script('codex', [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'SELECT 9')]]);
    if (decision === 'invalid') {
      const resolve = current.resolve;
      current.resolve = () => ({ ...resolve()!, prepare: async () => ({ status: 'invalid', detail: 'No such table.' }) });
    }
    const view = panel(current);
    const card = () => screen.getByRole('region', { name: 'Agent proposal' });
    try {
      await ask('Rewrite');
      if (decision !== 'invalid') {
        const apply = await screen.findByRole('button', { name: 'Apply to query' });
        expect(card().querySelector('.agent-insert')).toBeNull();
        if (decision === 'stale') act(() => session.setSql('select 3;'));
        else fireEvent.click(decision === 'accept' ? apply : screen.getByRole('button', { name: 'Reject' }));
      }
      await screen.findByRole('button', { name: 'Dismiss' });
      expect(host.calls('resolve').map(call => call.args.decision)).toEqual([decision]);
      if (decision === 'accept') {
        expect(card().querySelector('.agent-insert')).toBeNull();
        return;
      }
      const before = sql(orders);
      const add = within(card()).getByRole('button', { name: 'Add the proposed SQL to Orders — SELECT 9' });
      expect(add.title).toBe('Add the proposed SQL to Orders');
      fireEvent.click(add);
      expect(sql(orders)).toBe(`${before}\n\nSELECT 9`);
      expect(host.calls('resolve')).toHaveLength(1);
      expect(sqlApi.execute).not.toHaveBeenCalled();
    } finally { view.unmount(); session.dispose(); }
  });

  it('retains expired SQL when a new proposal and the end arrive in sequence', async () => {
    const { session, current, orders, sql } = workspace();
    const proposal = { type: 'proposal', turn: 't', proposal: 'p', tool: 'propose_new_query', revision: 0,
      change: { summary: 'New', title: 'Query', sql: 'SELECT 2' } };
    const expiry = { type: 'proposal.expired', turn: 't', proposal: 'p' };
    const host = new FakeAgentHost().install().script('claude', [[proposal]]);
    const view = panel(current);
    try {
      await ask('SQL', 'Claude Code');
      const stale = await screen.findByRole('button', { name: 'Open as new query' });
      const id = host.sessionIds('claude')[0];
      host.push(id, [expiry, { ...proposal, proposal: 'p2', change: { ...proposal.change, summary: 'Next' } }]);
      await screen.findByText('Next');
      fireEvent.click(stale);
      host.push(id, [{ ...expiry, proposal: 'p2' }, done]);
      await screen.findByRole('button', { name: 'Send again' });
      expect(screen.getAllByRole('region', { name: 'Expired proposal' })).toHaveLength(2);
      expect(host.calls('resolve')).toHaveLength(0);
      expect(sql(orders)).toBe('select 1;');
      fireEvent.click(screen.getAllByRole('button', { name: /Add to Orders/ })[0]);
      expect(sql(orders)).toBe('select 1;\n\nSELECT 2');
      expect(host.calls('close')).toHaveLength(0);
    } finally { view.unmount(); session.dispose(); }
  });

  it('makes a pending console proposal stale just like typing in the prompt', async () => {
    const session = new SqlWorkspaceSession('notebook', connection, 'p', () => undefined);
    const host = new FakeAgentHost().install().script('codex', [[delta('```sql\nSELECT 1;\n```'), done],
      [consoleRead()], [{ type: 'proposal', turn: 't', proposal: 'p', tool: 'propose_console_input', revision: 0,
        change: { summary: 'Replace input.', sql: 'SELECT 2;' } }]]);
    const view = panel(fixedWorkspace(consoleTarget(session, facts)!, 'console:w'));
    try {
      await ask('Example');
      const insert = await screen.findByRole('button', { name: /Put in console input.*SELECT 1/ });
      await ask('Propose another');
      await screen.findByRole('button', { name: 'Reject' });
      fireEvent.click(insert);
      await waitFor(() => expect(host.calls('resolve').map(call => call.args.decision)).toEqual(['stale']));
      expect(session.getState().documents[0]).toMatchObject({ sql: 'SELECT 1;' });
      expect(sqlApi.execute).not.toHaveBeenCalled();
    } finally { view.unmount(); session.dispose(); }
  });
});

describe('database tools in a conversation', () => {
  const profile: ConnectionProfile = { ...connection, id: 'private-id', assistantId: '0123456789abcdef', assistantAccess: 'read' };
  const sql = 'SELECT  id, name\nFROM customers WHERE id = 1;';
  const query = (call: string) => ({ ...read('t', call, 0, 'run_query'), input: { sql, max_rows: 2 } });
  const inspect = (call: string) => ({ ...read('t', call, 0, 'inspect_schema'), input: { schema: 'main', table: 'items' } });
  const done = { type: 'turn.completed', turn: 't', status: 'completed' };
  const rows = { columns: [{ name: 'id' }], rows: [[1], [2]], row_count: 2, truncated: true, truncated_reason: 'rows' };
  const allow = () => screen.findByRole('button', { name: 'Allow' });
  const turn = (host: FakeAgentHost, ...events: Record<string, unknown>[]) => host.push(host.sessionIds('codex')[0], ...events.map(e => [e]));
  const setup = (saved = profile) => {
    const session = new SqlWorkspaceSession('notebook', saved, 'private-password', () => undefined);
    const target = consoleTarget(session, facts)!;
    const view = panel(fixedWorkspace(target, 'console:w'));
    return { session, target, view };
  };

  it('uses the current saved grant in an older editor tab and never retries a successful read after an edit', async () => {
    const host = new FakeAgentHost().install().script('codex', [[query('one')]]);
    const pending = Promise.withResolvers<Response>();
    const fetch = vi.fn(() => pending.promise);
    vi.stubGlobal('fetch', fetch);
    const { session, current } = workspace();
    const renderPanel = (grant: string, assistantUsername: string) => <ConnectionsContext.Provider value={{
      state: { status: 'ready', plugins: [], error: null, connections: [
        { ...profile, id: connection.id, assistantId: grant, assistantUsername, mcpUsername: 'external_reader' },
      ] },
      reload: vi.fn(), add: vi.fn(), update: vi.fn(), remove: vi.fn(), importXml: vi.fn(), setMcpAccess: vi.fn(), markUsed: vi.fn(),
    }}>{agents(current)}</ConnectionsContext.Provider>;
    const view = render(renderPanel('0123456789abcdef', 'app_reader'));
    try {
      await ask('Check');
      fireEvent.click(await allow());
      expect(screen.getByRole('region', { name: 'Database access' }).textContent).toContain('db:3306 as app_reader');
      act(() => session.setSql('SELECT 2'));
      pending.resolve(Response.json(rows));
      await waitFor(() => expect(host.calls('toolResult')[0]?.args).toMatchObject({ result: rows, revision: 0 }));
      view.rerender(renderPanel('fedcba9876543210', 'new_reader'));
      turn(host, query('two'));
      expect(await allow()).toBeTruthy();
      expect(screen.getByRole('region', { name: 'Database access' }).textContent).toContain('db:3306 as new_reader');
      expect(view.container.querySelector('.agent-database')?.textContent).toContain('db:3306 as app_reader');
      expect(JSON.stringify(host.requests)).not.toContain('app_reader');
      expect(fetch).toHaveBeenCalledOnce();
    } finally { view.unmount(); session.dispose(); }
  });

  it('requires explicit consent even with Auto, shows exact SQL, and reuses permission across turns without sharing the connection', async () => {
    localStorage.setItem('endless.agents.tabs', JSON.stringify({ version: 1, ...DEFAULT_AGENT_PREFS, autoApprove: true }));
    const host = new FakeAgentHost().install().script('codex', [[query('one')]]);
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ...rows, host: 'private-host' }))
      .mockResolvedValueOnce(Response.json({ detail: 'Table not found.' }, { status: 422 }));
    vi.stubGlobal('fetch', fetch);
    const { session, view } = setup();
    try {
      await ask('Check this');
      const button = await allow();
      const confirmation = screen.getByRole('region', { name: 'Database access' });
      expect(confirmation.textContent).toContain('run_query · Prod');
      expect(confirmation.textContent).toContain('db:3306 as u');
      expect(confirmation.textContent).toContain('sent to the model provider');
      expect(confirmation.querySelector('pre')?.textContent).toBe(sql);
      expect(fetch).not.toHaveBeenCalled();
      fireEvent.click(button);
      await waitFor(() => expect(host.calls('toolResult')[0]?.args.result).toEqual({ database: 'shop', ...rows }));
      expect(fetch.mock.calls[0][0]).toMatch(/\/api\/agent\/connections\/private-id\/query$/);
      expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ sql, max_rows: 2, assistant_id: profile.assistantId, default_schema: 'shop' });
      turn(host, done);
      await screen.findByRole('button', { name: 'Send' });
      turn(host, inspect('two'));
      await ask('What columns?');
      await waitFor(() => expect(host.calls('toolResult')[1]?.args.result).toEqual({ error: 'database_error', message: 'Table not found.', database: 'shop' }));
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls[1][0]).toMatch(/\/private-id\/schema$/);
      expect(screen.getByText('run_query · shop · max_rows 2 · 2 rows · truncated')).toBeTruthy();
      expect(await screen.findByText('inspect_schema · shop · Table not found.')).toBeTruthy();
      expect(view.container.querySelector('.agent-database pre')?.textContent).toBe(sql);
      expect(JSON.stringify(host.requests)).not.toMatch(/private-|0123456789abcdef|Prod/);
    } finally { view.unmount(); session.dispose(); }
  });

  it('declines further reads in the same turn, then asks again on the next turn', async () => {
    const host = new FakeAgentHost().install().script('codex', [[inspect('one')]]);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { session, view } = setup();
    try {
      await ask('Inspect');
      const decline = await screen.findByRole('button', { name: "Don't allow" });
      expect(screen.getByRole('region', { name: 'Database access' }).textContent).toContain('items');
      fireEvent.click(decline);
      await waitFor(() => expect(host.calls('toolResult')).toHaveLength(1));
      turn(host, query('two'));
      await waitFor(() => expect(host.calls('toolResult')).toHaveLength(2));
      for (const call of host.calls('toolResult')) expect(call.args.result).toMatchObject({ error: 'declined' });
      turn(host, done);
      await screen.findByRole('button', { name: 'Send' });
      turn(host, query('three'));
      await ask('Try again');
      expect(await allow()).toBeTruthy();
      expect(fetch).not.toHaveBeenCalled();
    } finally { view.unmount(); session.dispose(); }
  });

  it('adds a query the assistant ran to the shown query or a new tab, whole and unexecuted, while the turn runs', async () => {
    const whole = 'SELECT 1;\n-- both\nSELECT 2;';
    const host = new FakeAgentHost().install().script('codex', [[{ ...query('one'), input: { sql: whole } }]]);
    const fetch = vi.fn().mockResolvedValue(Response.json(rows));
    vi.stubGlobal('fetch', fetch);
    const { session, current, orders, customers, sql: text } = workspace();
    const view = render(<ConnectionsContext.Provider value={{
      state: { status: 'ready', plugins: [], error: null, connections: [{ ...profile, id: connection.id }] },
      reload: vi.fn(), add: vi.fn(), update: vi.fn(), remove: vi.fn(), importXml: vi.fn(), setMcpAccess: vi.fn(), markUsed: vi.fn(),
    }}>{agents(current)}</ConnectionsContext.Provider>);
    try {
      await ask('Read');
      const button = await allow();
      // Inserting from the prompt decides nothing.
      const prompt = screen.getByRole('region', { name: 'Database access' });
      fireEvent.click(within(prompt).getByRole('button', { name: /^Add to Orders/ }));
      expect(text(orders)).toBe(`select 1;\n\n${whole}`);
      expect(screen.getByRole('button', { name: 'Allow' })).toBe(button);
      expect(host.calls('toolResult')).toHaveLength(0);
      expect(fetch).not.toHaveBeenCalled();
      act(() => session.replaceText(orders, 0, text(orders)!.length, 'select 1;'));
      fireEvent.click(button);
      await waitFor(() => expect(screen.queryByRole('region', { name: 'Database access' })).toBeNull());
      const add = await screen.findByRole('button', { name: /^Add to Orders/ });
      const more = screen.getByRole('button', { name: 'More ways to insert this SQL' });
      expect(add.closest('.agent-database')).toBeTruthy();
      expect(add.closest('.agent-turn')?.getAttribute('data-turn')).toBe('running');
      await waitFor(() => expect(host.calls('toolResult')).toHaveLength(1));
      const requests = host.requests.length;

      fireEvent.click(add);
      expect(text(orders)).toBe(`select 1;\n\n${whole}`);
      act(() => session.activateDocument(customers));
      fireEvent.click(more);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open in a new tab' }));
      expect(session.getState().documents.at(-1)).toMatchObject({ kind: 'query', sql: whole });
      expect(text(customers)).toBe('select 2;');

      expect(host.requests.slice(requests).filter(request => request.op !== 'poll')).toEqual([]);
      expect(fetch).toHaveBeenCalledOnce();
      expect(sqlApi.execute).not.toHaveBeenCalled();
    } finally { view.unmount(); session.dispose(); }
  });

  it('puts declined and failed queries in the console input, and offers no insert for inspect_schema', async () => {
    const host = new FakeAgentHost().install().script('codex', [[query('one')]]);
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(Response.json({ detail: 'Table not found.' }, { status: 422 })));
    vi.stubGlobal('fetch', fetch);
    const { session, view } = setup();
    const input = () => session.getState().documents[0];
    const inserts = () => screen.queryAllByRole('button', { name: /^Put in console input/ });
    try {
      await ask('Read');
      fireEvent.click(await screen.findByRole('button', { name: "Don't allow" }));
      const declined = await screen.findByRole('button', { name: /^Put in console input/ });
      expect(declined.closest('.agent-database')?.textContent).toContain('declined');
      expect(screen.queryByRole('button', { name: 'More ways to insert this SQL' })).toBeNull();
      fireEvent.click(declined);
      expect(input()).toMatchObject({ sql });

      turn(host, inspect('two'));
      await waitFor(() => expect(view.container.querySelectorAll('.agent-database')).toHaveLength(2));
      expect(inserts()).toHaveLength(1);
      turn(host, done);
      await screen.findByRole('button', { name: 'Send' });
      turn(host, inspect('schema'));
      await ask('Inspect');
      const prompt = await screen.findByRole('region', { name: 'Database access' });
      expect(prompt.querySelector('.agent-insert')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: "Don't allow" }));
      turn(host, done);
      await screen.findByRole('button', { name: 'Send' });

      const failing = 'SELECT * FROM missing';
      turn(host, { ...query('three'), input: { sql: failing } });
      await ask('Again');
      fireEvent.click(await allow());
      await screen.findByText(/Table not found/);
      expect(inserts()).toHaveLength(2);
      fireEvent.click(inserts()[1]);
      expect(input()).toMatchObject({ sql: failing });
      expect(fetch).toHaveBeenCalledOnce();
      expect(sqlApi.execute).not.toHaveBeenCalled();
    } finally { view.unmount(); session.dispose(); }
  });

  it.each([false, true])('explains sharing when refused (backend refusal %s)', async backend => {
    const host = new FakeAgentHost().install().script('codex', [[query('one')]]);
    const fetch = vi.fn().mockResolvedValue(Response.json({ detail: 'denied' }, { status: 403 }));
    vi.stubGlobal('fetch', fetch);
    const { session, view } = setup(backend ? profile : connection);
    try {
      await ask('Try');
      if (backend) fireEvent.click(await allow());
      await waitFor(() => expect(host.calls('toolResult')[0]?.args.result).toMatchObject({
        error: 'not_shared', message: expect.stringContaining('Turn on AI agent sharing'),
      }));
      expect(screen.getByText(/Turn on AI agent sharing/)).toBeTruthy();
      expect(fetch).toHaveBeenCalledTimes(backend ? 1 : 0);
    } finally { view.unmount(); session.dispose(); }
  });

  it('asks again if the bound connection changes or a new conversation starts', async () => {
    const host = new FakeAgentHost().install().script('codex', [[query('one')]]).script('codex', [[query('new')]]);
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(Response.json(rows)));
    vi.stubGlobal('fetch', fetch);
    const { session, target, view } = setup();
    let shown = profile;
    target.connection = () => shown;
    try {
      await ask('Read');
      fireEvent.click(await allow());
      await waitFor(() => expect(host.calls('toolResult')).toHaveLength(1));
      shown = { ...profile, id: 'other', name: 'Other' };
      act(() => session.setSql('changed'));
      turn(host, query('two'));
      const again = await allow();
      expect(screen.getByText('run_query · Other')).toBeTruthy();
      fireEvent.click(again);
      await waitFor(() => expect(host.calls('toolResult')).toHaveLength(2));
      turn(host, done);
      await screen.findByRole('button', { name: 'Send' });
      await waitFor(() => expect(screen.getByRole('button', { name: 'New conversation' })).toHaveProperty('disabled', false));
      fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
      await waitFor(() => expect(host.calls('close')).toHaveLength(1));
      await ask('Read again');
      await waitFor(() => expect(host.calls('open')).toHaveLength(2));
      expect(await allow()).toBeTruthy();
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { view.unmount(); session.dispose(); }
  });

  it.each(['stop', 'workspace', 'turn', 'expiry'])('aborts on %s and never reruns a query after an edit', async reason => {
    const host = new FakeAgentHost().install().script('codex', [[query('one')]]);
    const fetch = vi.fn((_url: string, options: RequestInit) => new Promise<Response>((_, reject) => {
      options.signal!.addEventListener('abort', () => reject(new Error('cancelled')));
    }));
    vi.stubGlobal('fetch', fetch);
    const { session, view } = setup();
    try {
      await ask('Read');
      fireEvent.click(await allow());
      const signal = fetch.mock.calls[0][1].signal!;
      act(() => session.setSql('new text'));
      expect(signal.aborted).toBe(false);
      if (reason === 'stop') fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
      if (reason === 'workspace') act(() => session.dispose());
      if (reason === 'turn') turn(host, done);
      if (reason === 'expiry') turn(host, { type: 'tool.expired', turn: 't', call: 'one' });
      await waitFor(() => expect(signal.aborted).toBe(true));
      expect(fetch).toHaveBeenCalledOnce();
      expect(host.calls('toolResult')).toHaveLength(0);
    } finally { view.unmount(); session.dispose(); }
  });

  async function connect(session: SqlWorkspaceSession) {
    vi.mocked(sqlApi.createSession).mockResolvedValueOnce({ ...profile, connectionId: profile.id, sessionId: 'live' });
    vi.mocked(sqlApi.execute).mockResolvedValue({ type: 'resultset', columns: [], rows: [], returnedRows: 0,
      truncated: false, warningCount: 0, executionTimeMs: 1 });
    await act(async () => session.start());
  }

  async function execute(session: SqlWorkspaceSession, statement: string) {
    await act(async () => {
      expect((await session.run({ sql: statement, statements: [statement] })).completed).toBe(1);
    });
    expect(vi.mocked(sqlApi.execute).mock.calls.at(-1)?.[1]).toBe(statement);
  }

  it('runs in the tab\'s current default schema without asking again, and names it in the prompt and history', async () => {
    const host = new FakeAgentHost().install().script('codex', [[query('one')]]);
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(Response.json(rows)));
    vi.stubGlobal('fetch', fetch);
    const { session, view } = setup();
    await connect(session);
    await execute(session, '/* first */ # before\n USE/* switch */ -- db\n żółć /* after */; # end');
    await execute(session, '/*!40101 SET NAMES utf8 */');
    try {
      await ask('Count');
      const button = await allow();
      const prompt = screen.getByRole('region', { name: 'Database access' }).textContent;
      expect(prompt).toContain('db:3306 as u');
      expect(prompt).toContain('Unqualified names resolve in żółć. max_rows: 2.');
      await execute(session, 'USE archive');
      fireEvent.click(button);
      await waitFor(() => expect(host.calls('toolResult')[0]?.args.result).toMatchObject({ database: 'żółć' }));
      turn(host, query('two'));
      await waitFor(() => expect(host.calls('toolResult')).toHaveLength(2));
      expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
      expect(fetch.mock.calls.map(call => JSON.parse(call[1].body).default_schema)).toEqual(['żółć', 'archive']);
      expect(await screen.findByText('run_query · żółć · max_rows 2 · 2 rows · truncated')).toBeTruthy();
      expect(await screen.findByText('run_query · archive · max_rows 2 · 2 rows · truncated')).toBeTruthy();
    } finally { view.unmount(); session.dispose(); }
  });

  it.each(['USE "other"', '/*!50000 USE staging */', '/*M! USE other */'])('blocks reads after %s until a known switch', async statement => {
    const host = new FakeAgentHost().install().script('codex', [[query('one')]]);
    const { session, view } = setup();
    try {
      await connect(session);
      await execute(session, statement);
      await ask('Read');
      await waitFor(() => expect(host.calls('toolResult')[0]?.args.result).toMatchObject({ message: expect.stringContaining('USE name') }));
      expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
      await act(async () => { expect(await session.useSchema('known')).toBeNull(); });
      turn(host, inspect('two'));
      await allow();
      expect(screen.getByRole('region', { name: 'Database access' }).textContent).toContain('known');
    } finally { view.unmount(); session.dispose(); }
  });

  it.each([query, inspect])('refuses a blank PostgreSQL database before consent (%#)', async tool => {
    const host = new FakeAgentHost().install().script('codex', [[tool('one')]]);
    const { session, view } = setup({ ...profile, type: 'postgresql', database: ' ' });
    try {
      await ask('Read');
      await waitFor(() => expect(host.calls('toolResult')[0]?.args.result).toMatchObject({ message: expect.stringContaining('Set the database') }));
      expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
      await waitFor(() => expect(view.container.textContent).toContain('Set the database'));
    } finally { view.unmount(); session.dispose(); }
  });

  it.each(['sqlite', 'duckdb'])('does not send a long %s path as a schema', async type => {
    const host = new FakeAgentHost().install().script('codex', [[query('one')]]);
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(Response.json(rows)));
    vi.stubGlobal('fetch', fetch);
    const { session, view } = setup({ ...profile, type, database: '/folder'.repeat(40) + '/data.db' });
    try {
      await ask('Read');
      fireEvent.click(await allow());
      await waitFor(() => expect(host.calls('toolResult')).toHaveLength(1));
      turn(host, inspect('two'));
      await waitFor(() => expect(host.calls('toolResult')).toHaveLength(2));
      expect(fetch).toHaveBeenCalledTimes(2);
      for (const [, request] of fetch.mock.calls) expect(JSON.parse(request.body)).not.toHaveProperty('default_schema');
    } finally { view.unmount(); session.dispose(); }
  });

  it('asks for the tab to be reopened once the saved connection has another endpoint', async () => {
    const host = new FakeAgentHost().install().script('codex', [[query('one')]]);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { session, current } = workspace();
    const view = render(<ConnectionsContext.Provider value={{
      state: { status: 'ready', plugins: [], error: null, connections: [{ ...profile, id: connection.id, host: 'elsewhere' }] },
      reload: vi.fn(), add: vi.fn(), update: vi.fn(), remove: vi.fn(), importXml: vi.fn(), setMcpAccess: vi.fn(), markUsed: vi.fn(),
    }}>{agents(current)}</ConnectionsContext.Provider>);
    try {
      await ask('Check');
      await waitFor(() => expect(host.calls('toolResult')[0]?.args.result).toMatchObject({
        error: 'connection_changed', message: expect.stringContaining('Reopen the tab'),
      }));
      expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
    } finally { view.unmount(); session.dispose(); }
  });

  it('answers a result the helper refuses as too large and keeps the conversation', async () => {
    const host = new FakeAgentHost().install().script('codex', [[query('one')]]);
    host.refusedResults.push('bad_result');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(rows)));
    const { session, view } = setup();
    try {
      await ask('Read');
      fireEvent.click(await allow());
      await waitFor(() => expect(host.calls('toolResult')).toHaveLength(2));
      expect(host.calls('toolResult')[1].args.result).toMatchObject({ error: 'too_large' });
      expect(await screen.findByText(/run_query · shop · max_rows 2 · The result is too large/)).toBeTruthy();
      expect(view.container.querySelectorAll('.agent-database')).toHaveLength(1);
      expect(host.calls('close')).toHaveLength(0);
      expect(screen.queryByRole('alert')).toBeNull();
    } finally { view.unmount(); session.dispose(); }
  });

  it('keeps the session and database consent when repeating a provider-reported failure', async () => {
    const host = new FakeAgentHost().install().script('codex', [[query('one')]]);
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(Response.json(rows))));
    const { session, view } = setup();
    try {
      await ask('Read');
      fireEvent.click(await allow());
      await waitFor(() => expect(host.calls('toolResult')).toHaveLength(1));
      turn(host, { ...done, status: 'failed', reason: 'provider_failed' });
      const repeat = await screen.findByRole('button', { name: 'Send again' });
      turn(host, query('two'));
      fireEvent.click(repeat);
      await waitFor(() => expect(host.calls('toolResult')).toHaveLength(2));
      expect(host.calls('open')).toHaveLength(1);
      expect(host.calls('close')).toHaveLength(0);
      expect(host.calls('start').map(call => call.args.prompt)).toEqual(['Read', 'Read']);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { view.unmount(); session.dispose(); }
  });

  it('ends a twice-rejected tool result and asks for consent again on explicit repeat', async () => {
    const host = new FakeAgentHost().install().script('codex', [[query('one')]]).script('codex', [[query('two')]]);
    host.refusedResults.push('bad_result', 'bad_result');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(rows)));
    const { session, view } = setup();
    try {
      await ask('Read');
      fireEvent.click(await allow());
      await waitFor(() => expect(host.calls('close')).toHaveLength(1));
      expect(host.calls('toolResult')).toHaveLength(2);
      expect(host.calls('toolResult')[1].args.result).toMatchObject({ error: 'too_large' });
      fireEvent.click(await screen.findByRole('button', { name: 'Send again' }));
      await allow();
      expect(host.calls('open')).toHaveLength(2);
      expect(host.calls('start')[1].session).not.toBe(host.calls('start')[0].session);
      expect(host.calls('start').map(call => call.args.prompt)).toEqual(['Read', 'Read']);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { view.unmount(); session.dispose(); }
  });

  it('does not carry an insert check mark over to the next permission prompt', async () => {
    const host = new FakeAgentHost().install().script('codex', [[query('one')]]);
    const { session, view } = setup();
    const prompt = () => within(screen.getByRole('region', { name: 'Database access' }));
    try {
      await ask('Read');
      await allow();
      fireEvent.click(prompt().getByRole('button', { name: /^Put in console input/ }));
      expect(prompt().getByText('Added to console.')).toBeTruthy();
      // Both arrive in one poll, so the next prompt replaces this one directly.
      host.push(host.sessionIds('codex')[0], [{ type: 'tool.expired', turn: 't', call: 'one' },
        { ...query('two'), input: { sql: 'SELECT 2' } }]);
      await screen.findByRole('button', { name: 'Put in console input — SELECT 2' });
      expect(prompt().queryByText('Added to console.')).toBeNull();
      expect(prompt().getByRole('button', { name: /^Put in console input/ }).querySelector('.lucide-check')).toBeNull();
    } finally { view.unmount(); session.dispose(); }
  });

  it.each(['scrollHeight', 'scrollWidth'])('shows escapes and clipping for %s and sends unchanged SQL', async dimension => {
    const hidden = "SELECT '\u202Eb' AS a\u200B\n-- end";
    const host = new FakeAgentHost().install().script('codex', [[{ ...query('one'), input: { sql: hidden } }]]);
    const fetch = vi.fn().mockResolvedValue(Response.json(rows));
    vi.stubGlobal('fetch', fetch);
    Object.defineProperty(HTMLPreElement.prototype, dimension, { configurable: true, get: () => 500 });
    const { session, view } = setup();
    try {
      await ask('Read');
      const button = await allow();
      const prompt = screen.getByRole('region', { name: 'Database access' });
      expect(prompt.querySelector('pre')?.textContent).toBe("SELECT '⟦U+202E⟧b' AS a⟦U+200B⟧\n-- end");
      expect(prompt.textContent).toContain(`2 lines, ${hidden.length} characters`);
      expect(within(prompt).getByText(/Hidden characters are shown as escapes/)).toBeTruthy();
      fireEvent.click(button);
      await waitFor(() => expect(host.calls('toolResult')).toHaveLength(1));
      expect(JSON.parse(fetch.mock.calls[0][1].body).sql).toBe(hidden);
      expect(view.container.querySelector('.agent-database pre')?.textContent).toContain('⟦U+202E⟧');
      expect(view.container.querySelector('.agent-database')?.textContent).toContain('2 lines');
      expect(view.container.querySelector('.agent-database')?.textContent).toContain('Hidden characters are shown as escapes');
    } finally {
      Reflect.deleteProperty(HTMLPreElement.prototype, dimension);
      view.unmount(); session.dispose();
    }
  });

  it('keeps the session and database consent after proposal expiry at turn end', async () => {
    const host = new FakeAgentHost().install().script('claude', [[query('one')]]);
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(Response.json(rows))));
    const { session, view } = setup();
    try {
      await ask('First', 'Claude Code');
      fireEvent.click(await allow());
      await waitFor(() => expect(host.calls('toolResult')).toHaveLength(1));
      const id = host.sessionIds('claude')[0];
      host.push(id, [consoleRead(0, 'read')], [{ type: 'proposal', turn: 't', proposal: 'p', tool: 'propose_console_input', revision: 0,
        change: { summary: 'Replace', sql: 'SELECT 3' } }]);
      await screen.findByRole('button', { name: 'Reject' });
      host.push(id, [{ type: 'proposal.expired', turn: 't', proposal: 'p' }, done]);
      await screen.findByRole('button', { name: 'Send again' });
      host.push(id, [query('two')]);
      await ask('Second', 'Claude Code');
      await waitFor(() => expect(host.calls('toolResult')).toHaveLength(3));
      expect(host.calls('open')).toHaveLength(1);
      expect(screen.getByText('First')).toBeTruthy();
      expect(screen.getByRole('region', { name: 'Expired proposal' })).toBeTruthy();
    } finally { view.unmount(); session.dispose(); }
  });

  it('removes expired Claude permissions while polling and ignores stale clicks', async () => {
    const host = new FakeAgentHost().install().script('claude', [[query('old')]]);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { session, view } = setup();
    try {
      await ask('Read', 'Claude Code');
      const stale = await allow();
      host.push(host.sessionIds('claude')[0], [{ type: 'tool.expired', turn: 't', call: 'old' }],
        [{ ...query('late'), expiresAt: Date.now() - 1 }]);
      await waitFor(() => expect(host.calls('toolResult')[0]?.args.result).toMatchObject({ error: 'expired' }));
      expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
      fireEvent.click(stale);
      expect(fetch).not.toHaveBeenCalled();
    } finally { view.unmount(); session.dispose(); }
  });
});

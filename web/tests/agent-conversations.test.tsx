import { StrictMode, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { AppProviders } from '../src/AppProviders';
import { sqlApi } from '../src/api/sqlApi';
import type { AgentWorkspace } from '../src/assistant/agentWorkspaces';
import { mostUrgent } from '../src/assistant/agentTabs';
import { readContext, type AgentTarget } from '../src/assistant/targets';
import type { ProposalChange } from '../src/assistant/tools';
import { sqlEditorTarget } from '../src/assistant/workspaceTargets';
import { AgentsPanel } from '../src/components/agents/AgentsPanel';
import { CONNECTION_ACCENTS, connectionAccent } from '../src/models/connectionAccent';
import type { ConnectionProfile } from '../src/models/sql';
import { mysqlDialect } from '../src/sql/dialects';
import { SqlWorkspaceSession } from '../src/workspaces/SqlWorkspaceSession';
import { agentWorkspace } from './support/agentWorkspace';
import { FakeAgentHost, read, sqlEdit } from './support/fakeAgentHost';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: {
  listPlugins: vi.fn(), listConnections: vi.fn(), createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn(),
  administrationCatalog: vi.fn(),
} }));

const profile = (id: string, name: string): ConnectionProfile => ({ id, name, type: 'mysql', host: `${id}.internal`, port: 3306, username: 'u', database: `${id}_db`,
  default: false, lastConnected: null, options: {}, assistantId: `grant-${id}`, assistantAccess: 'read' });
const delta = (text: string) => ({ type: 'text.delta', turn: 't', text });
const done = { type: 'turn.completed', turn: 't', status: 'completed' };
const query = (call: string) => ({ ...read('t', call, 0, 'run_query'), input: { sql: `SELECT ${call}` } });

const sessions: SqlWorkspaceSession[] = [];
beforeEach(() => {
  localStorage.clear();
  vi.mocked(sqlApi.closeSession).mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  for (const session of sessions.splice(0)) session.dispose();
  vi.clearAllMocks(); vi.unstubAllGlobals(); localStorage.clear();
});

/** An open SQL Editor with the queries "Query 1" and "Query 2", the first shown. */
function editor(id: string, name = id, label?: string) {
  const saved = profile(id, name);
  const session = new SqlWorkspaceSession('editor', saved, 'p', () => undefined,
    [{ kind: 'query', title: 'Query 1', sql: 'select 1;' }, { kind: 'query', title: 'Query 2', sql: 'select 2;' }]);
  sessions.push(session);
  const [first, second] = session.getState().documents.map(document => document.id);
  session.activateDocument(first);
  const activate = vi.fn();
  const sql = (document: string) => { const found = session.getState().documents.find(item => item.id === document); return found?.kind === 'query' ? found.sql : null; };
  return { session, first, second, activate, sql, workspace: agentWorkspace(session, saved, { id: `tab-${sessions.length}`, label, activate }) };
}

function mount(initial: AgentWorkspace[], shown: string | null = initial[0].key) {
  let state = { workspaces: initial, shown };
  const tree = () => <AgentsPanel open workspaces={state.workspaces} shown={state.shown} onHide={() => undefined} />;
  const view = render(tree());
  const update = (next: Partial<typeof state>) => { state = { ...state, ...next }; view.rerender(tree()); };
  return { ...view, show: (workspace: AgentWorkspace | null) => update({ shown: workspace?.key ?? null }), update };
}

/** The composer on screen; hidden conversations have their own. */
const box = (provider = 'Codex') => screen.getByRole<HTMLTextAreaElement>('textbox', { name: `Message ${provider}` });
const type = (text: string, provider?: string) => fireEvent.change(box(provider), { target: { value: text } });
const ask = async (text: string, provider?: string) => {
  await waitFor(() => expect(box(provider).disabled).toBe(false));
  type(text, provider);
  fireEvent.click(await waitFor(() => {
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
    expect(send.disabled).toBe(false);
    return send;
  }));
};
const others = () => screen.queryByRole('navigation', { name: 'Other conversations' });
const row = (name: RegExp) => within(others()!).getByRole('button', { name });
const providerTab = (name: RegExp) => screen.getByRole('tab', { name });
const connection = () => screen.getByRole('group', { name: 'Connection' });

describe('a conversation per workspace', () => {
  it('switches with the workspace and back, keeping the transcript, the unsent message and the session', async () => {
    const a = editor('a', 'Demo PG'), b = editor('b', 'Shop');
    const host = new FakeAgentHost().install().script('codex', [[delta('Answer A'), done], [delta('Again A'), done]]).script('codex', [[delta('Answer B'), done]]);
    const view = mount([a.workspace, b.workspace]);
    expect(within(connection()).getByText('Demo PG').title).toBe('Demo PG');
    expect(within(connection()).getByText('mysql · a_db')).toBeTruthy();
    expect(connection().dataset.accent).toBe(String(connectionAccent('a')));
    await ask('First');
    expect(await screen.findByText('Answer A')).toBeTruthy();
    expect(box().placeholder).toMatch(/^Ask about Demo PG…/);
    type('For Demo only');

    view.show(b.workspace);
    expect(within(connection()).getByText('Shop')).toBeTruthy();
    expect(box().value).toBe('');
    expect(box().placeholder).toMatch(/^Ask about Shop…/);
    expect(screen.queryByText('Answer A')?.closest('[hidden]')).toBeTruthy();
    await ask('Second');
    expect(await screen.findByText('Answer B')).toBeTruthy();
    // Finished conversations are not listed.
    expect(others()).toBeNull();

    view.show(null);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getAllByText('Open a query, a console or a model to work on it with Codex.')).toHaveLength(1);

    view.show(a.workspace);
    expect(box().value).toBe('For Demo only');
    expect(screen.getByText('Answer A').closest('[hidden]')).toBeNull();
    await ask('Third');
    expect(await screen.findByText('Again A')).toBeTruthy();
    expect(host.calls('start').map(call => [call.session, call.args.prompt])).toEqual([['codex1', 'First'], ['codex2', 'Second'], ['codex1', 'Third']]);
    expect(host.calls('open').map(call => call.args.target)).toEqual([
      { kind: 'sql', workspace: a.workspace.key, document: 'shown-query' }, { kind: 'sql', workspace: b.workspace.key, document: 'shown-query' }]);
    expect(host.calls('close')).toHaveLength(0);
    expect(JSON.stringify(host.requests)).not.toMatch(/Demo PG|Shop|internal|grant-/);
  });

  it('drops only the shown conversation with New conversation, and only the closed workspace\'s with its message', async () => {
    const a = editor('a'), b = editor('b');
    const host = new FakeAgentHost().install().script('codex', [[delta('Answer A'), done]]).script('codex', [[delta('Answer B'), done]]);
    const view = mount([a.workspace, b.workspace]);
    await ask('A');
    await screen.findByText('Answer A');
    type('draft A');
    view.show(b.workspace);
    await ask('B');
    await screen.findByText('Answer B');
    type('draft B');
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    await waitFor(() => expect(host.calls('close').map(call => call.session)).toEqual(['codex2']));
    expect(screen.queryByText('Answer B')).toBeNull();
    expect(screen.getByText('Answer A')).toBeTruthy();
    expect(box().value).toBe('draft B');

    a.session.dispose();
    view.update({ workspaces: [b.workspace] });
    await waitFor(() => expect(host.calls('close').map(call => call.session)).toEqual(['codex2', 'codex1']));
    expect(screen.queryByText('Answer A')).toBeNull();
    expect(box().value).toBe('draft B');
    // Nothing of a closed workspace is left to come back.
    view.update({ workspaces: [a.workspace, b.workspace], shown: a.workspace.key });
    expect(box().value).toBe('');
  });

  it('keeps two tabs of one connection apart, by their labels', async () => {
    const one = editor('a', 'Demo', 'SQL: Demo'), two = editor('a', 'Demo', 'SQL: Demo (2)');
    const host = new FakeAgentHost().install().script('codex', []);
    const view = mount([one.workspace, two.workspace]);
    await ask('Work');
    // The client is shared by all tests: a session still opening would reach the next test's host.
    await waitFor(() => expect(host.calls('poll').length).toBeGreaterThan(0));
    view.show(two.workspace);
    expect(await waitFor(() => row(/^SQL: Demo\s*Working$/))).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New conversation' })).toHaveProperty('disabled', true);
  });

  it('lists a hidden conversation that needs the user, without taking focus or announcing it', async () => {
    const a = editor('a', 'Demo'), b = editor('b', 'Shop');
    const host = new FakeAgentHost().install().script('codex', []).script('claude', []);
    const view = mount([a.workspace, b.workspace]);
    await ask('Work');
    await waitFor(() => expect(host.calls('poll').length).toBeGreaterThan(0));
    view.show(b.workspace);
    expect(within(row(/Demo/)).getByText('Working')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Close the Codex tab' }).getAttribute('aria-disabled')).toBe('true');
    type('Typing here');
    box().focus();
    host.push('codex1', [query('one')]);
    await waitFor(() => expect(others()?.querySelector('[data-status]')?.textContent).toBe('Waiting for your permission'));
    expect(document.activeElement).toBe(box());
    expect(screen.queryByRole('region', { name: 'Database access' })).toBeNull();
    const hidden = screen.getByText('Work').closest('.agent-transcript')!;
    expect(hidden.getAttribute('aria-live')).toBe('off');
    expect(hidden.closest('[hidden]')).toBeTruthy();
    expect(providerTab(/Codex/).querySelector('.agent-dot')?.getAttribute('data-status')).toBe('permission');
    // The header is about the shown conversation, and the other provider lists only its own.
    expect(document.querySelector('[data-agent-provider="codex"] [data-agent-status]')?.textContent).toBe('Ready');
    fireEvent.click(providerTab(/Claude Code/));
    expect(others()).toBeNull();
    fireEvent.click(providerTab(/Codex/));

    fireEvent.click(row(/Demo/));
    expect(a.activate).toHaveBeenCalledOnce();
    view.show(a.workspace);
    expect(others()).toBeNull();
    expect(screen.getByRole('region', { name: 'Database access' }).textContent).toContain('run_query · Demo');
    expect(hidden.getAttribute('aria-live')).toBe('polite');
  });

  it('shows the most urgent status of a provider, and closes its tab only when none of its conversations works', async () => {
    expect(mostUrgent(['running', 'failed', 'review', 'permission'])).toBe('permission');
    expect(mostUrgent(['running', 'failed', 'review'])).toBe('review');
    expect(mostUrgent(['stopped', 'running', 'failed'])).toBe('failed');
    expect(mostUrgent([])).toBe('idle');
    const a = editor('a', 'Demo'), b = editor('b', 'Shop'), c = editor('c', 'Third');
    const host = new FakeAgentHost().install().script('codex', []).script('codex', [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'SELECT 1')]]);
    const view = mount([a.workspace, b.workspace, c.workspace]);
    const dot = () => providerTab(/Codex/).querySelector('.agent-dot')?.getAttribute('data-status');
    const close = () => screen.getByRole('button', { name: 'Close the Codex tab' });
    await ask('Work');
    await waitFor(() => expect(dot()).toBe('running'));
    view.show(b.workspace);
    await ask('Rewrite');
    await waitFor(() => expect(dot()).toBe('review'));
    view.show(c.workspace);
    expect(within(others()!).getAllByRole('button').map(button => button.textContent)).toEqual(['SQL: DemoWorking', 'SQL: ShopProposal to review']);
    fireEvent.click(close());
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    host.push('codex1', [{ ...done, status: 'failed', reason: 'provider_failed' }]);
    await waitFor(() => expect(within(row(/Demo/)).getByText('Needs attention')).toBeTruthy());
    host.push('codex2', [{ ...done, status: 'cancelled' }]);
    await waitFor(() => expect(within(others()!).getAllByRole('button')).toHaveLength(1));
    expect(dot()).toBe('failed');
    fireEvent.click(close());
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    await waitFor(() => expect(host.calls('close').map(call => call.session).sort()).toEqual(['codex1', 'codex2']));
    expect(others()).toBeNull();
  });

  it('follows the end when shown again, unless the user had scrolled up', async () => {
    const a = editor('a'), b = editor('b');
    const host = new FakeAgentHost().install().script('codex', []);
    const view = mount([a.workspace, b.workspace]);
    await ask('Work');
    await waitFor(() => expect(host.calls('poll').length).toBeGreaterThan(0));
    const transcript = screen.getByText('Work').closest<HTMLElement>('.agent-transcript')!;
    let height = 500;
    Object.defineProperty(transcript, 'scrollHeight', { get: () => transcript.closest('[hidden]') ? 0 : height });
    Object.defineProperty(transcript, 'clientHeight', { get: () => transcript.closest('[hidden]') ? 0 : 100 });
    const hideWhile = async (text: string) => {
      view.show(b.workspace);
      transcript.scrollTop = 0;
      fireEvent.scroll(transcript);
      host.push('codex1', [delta(text)]);
      await waitFor(() => expect(transcript.textContent).toContain(text));
      height += 300;
      view.show(a.workspace);
    };
    await hideWhile('one ');
    expect(transcript.scrollTop).toBe(800);
    transcript.scrollTop = 120;
    fireEvent.scroll(transcript);
    await hideWhile('two ');
    expect(transcript.scrollTop).toBe(120);
    host.push('codex1', [delta('three ')]);
    await waitFor(() => expect(transcript.textContent).toContain('three'));
    expect(transcript.scrollTop).toBe(120);
  });

  it('reads each conversation\'s own connection when two answer at once, and never carries permission over', async () => {
    const a = editor('a', 'Demo'), b = editor('b', 'Shop');
    const host = new FakeAgentHost().install().script('codex', [[query('one')]]).script('codex', [[query('two')]]).script('claude', [[query('three')]]);
    const replies = new Map<string, PromiseWithResolvers<Response>>();
    const fetch = vi.fn((url: string) => { const reply = Promise.withResolvers<Response>(); replies.set(/connections\/(\w+)\//.exec(url)![1], reply); return reply.promise; });
    vi.stubGlobal('fetch', fetch);
    const view = mount([a.workspace, b.workspace]);
    await ask('Read A');
    fireEvent.click(await screen.findByRole('button', { name: 'Allow' }));
    view.show(b.workspace);
    await ask('Read B');
    const allow = await screen.findByRole('button', { name: 'Allow' });
    expect(screen.getByRole('region', { name: 'Database access' }).textContent).toContain('run_query · Shop');
    expect(fetch).toHaveBeenCalledOnce();
    fireEvent.click(allow);
    const answer = (name: string) => Response.json({ columns: [{ name }], rows: [[name]], row_count: 1, truncated: false });
    replies.get('b')!.resolve(answer('from b'));
    replies.get('a')!.resolve(answer('from a'));
    await waitFor(() => expect(host.calls('toolResult')).toHaveLength(2));
    expect(Object.fromEntries(host.calls('toolResult').map(call => [call.session, (call.args.result as { rows: string[][] }).rows[0][0]])))
      .toEqual({ codex1: 'from a', codex2: 'from b' });
    expect(fetch.mock.calls.map(call => JSON.parse((call as unknown as [string, RequestInit])[1].body as string)).map(body => [body.assistant_id, body.default_schema]))
      .toEqual([['grant-a', 'a_db'], ['grant-b', 'b_db']]);
    // The other provider asks for itself about the same connection.
    fireEvent.click(providerTab(/Claude Code/));
    await ask('Read too', 'Claude Code');
    expect(await screen.findByRole('button', { name: 'Allow' })).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('says how to free a place when too many conversations are open', async () => {
    const a = editor('a');
    const host = new FakeAgentHost().install();
    const bridge = (window as unknown as { endlessAssistantRequest: (frame: string) => Promise<string> }).endlessAssistantRequest;
    vi.stubGlobal('endlessAssistantRequest', async (frame: string) => {
      const { id, op, args } = JSON.parse(frame);
      return op === 'defer' && args.op === 'open' ? JSON.stringify({ id, error: 'session_limit' }) : bridge(frame);
    });
    mount([a.workspace]);
    await ask('One more');
    expect((await screen.findByRole('alert')).textContent).toMatch(/End one with “New conversation” in its workspace, or close its workspace tab/);
    expect(host.calls('start')).toHaveLength(0);
  });
});

describe('the query a message is about', () => {
  it('reads and edits the query shown when the message was sent, whichever is shown later', async () => {
    const a = editor('a', 'Demo');
    const host = new FakeAgentHost().install().script('codex', []);
    mount([a.workspace]);
    await ask('Uppercase');
    await waitFor(() => expect(host.calls('poll').length).toBeGreaterThan(0));
    act(() => a.session.activateDocument(a.second));
    host.push('codex1', [read('t', 'c', 0)]);
    await waitFor(() => expect(host.calls('toolResult')[0]?.args).toMatchObject({ revision: 0, result: { document: { title: 'Query 1' }, shared: { sql: 'select 1' } } }));
    host.push('codex1', [sqlEdit('t', 'p', 0, 'SELECT 1')]);
    const card = await screen.findByRole('region', { name: 'Agent proposal' });
    expect(within(card).getByText('Demo · Query 1')).toBeTruthy();
    // Typing in the query now shown does not touch a proposal for the other one.
    act(() => a.session.setSql('select 22;', a.second));
    fireEvent.click(screen.getByRole('button', { name: 'Apply to query' }));
    expect([a.sql(a.first), a.sql(a.second)]).toEqual(['SELECT 1;', 'select 22;']);
    host.push('codex1', [done]);

    // The next message is about the query shown now, at a revision the conversation never used before.
    await ask('And this one');
    await waitFor(() => expect(host.calls('start')).toHaveLength(2));
    const revision = host.calls('start')[1].args.revision as number;
    expect(revision).toBeGreaterThan(1);
    host.push('codex1', [read('t', 'd', revision)]);
    await waitFor(() => expect(host.calls('toolResult')[1]?.args).toMatchObject({ revision, result: { document: { title: 'Query 2' }, shared: { sql: 'select 22' } } }));
    expect([...document.querySelectorAll('.agent-about')].map(item => item.textContent)).toEqual(['About Query 1', 'About Query 2']);
    host.push('codex1', [done]);
    act(() => a.session.activateDocument(a.first));
    fireEvent.click(await screen.findByRole('button', { name: 'Send again' }));
    await waitFor(() => expect(host.calls('start')).toHaveLength(3));
    expect(host.calls('start')[2].args.prompt).toBe('And this one');
    expect([...document.querySelectorAll('.agent-about')].at(-1)?.textContent).toBe('About Query 1');
    expect(host.calls('open')).toHaveLength(1);
  });

  it('withdraws an edit when its query closes, keeps the conversation, and uses the shown query next', async () => {
    const a = editor('a', 'Demo');
    const host = new FakeAgentHost().install().script('claude', [[read('t', 'c', 0)], [sqlEdit('t', 'p', 0, 'SELECT 1')]]);
    mount([a.workspace]);
    fireEvent.click(providerTab(/Claude Code/));
    await ask('Uppercase', 'Claude Code');
    const apply = await screen.findByRole('button', { name: 'Apply to query' });
    act(() => a.session.closeDocument(a.first));
    fireEvent.click(apply);
    await waitFor(() => expect(host.calls('resolve').map(call => call.args)).toEqual([
      expect.objectContaining({ decision: 'invalid', detail: 'The query this message is about was closed. Nothing was changed.' })]));
    expect(within(screen.getByRole('region', { name: 'Agent proposal' })).getByText('Demo · Query 1')).toBeTruthy();
    expect(a.sql(a.second)).toBe('select 2;');

    host.push('claude1', [read('t', 'd', 0)]);
    await waitFor(() => expect(host.calls('toolResult')[1]?.args.result).toMatchObject({ error: 'document_closed' }));
    host.push('claude1', [sqlEdit('t', 'q', host.calls('toolResult')[1].args.revision as number, 'SELECT 9')]);
    await waitFor(() => expect(host.calls('resolve')).toHaveLength(2));
    // Not to read first: no read can bring the closed query back.
    expect(host.calls('resolve')[1].args).toMatchObject({ decision: 'invalid', detail: 'The query this message is about was closed. Nothing was changed.' });
    host.push('claude1', [{ type: 'proposal', turn: 't', proposal: 'n', tool: 'propose_new_query', revision: 1, change: { summary: 'New', title: 'Totals', sql: 'SELECT 3' } }]);
    fireEvent.click(await screen.findByRole('button', { name: 'Open as new query' }));
    await waitFor(() => expect(a.session.getState().documents.map(document => document.title)).toEqual(['Query 2', 'Totals']));
    await waitFor(() => expect(host.calls('resolve').at(-1)?.args.decision).toBe('accept'));
    expect(host.calls('close')).toHaveLength(0);

    host.push('claude1', [done]);
    act(() => a.session.activateDocument(a.second));
    await ask('Next', 'Claude Code');
    await waitFor(() => expect(host.calls('start')).toHaveLength(2));
    host.push('claude1', [read('t', 'e', 0)]);
    await waitFor(() => expect(host.calls('toolResult')[2]?.args.result).toMatchObject({ document: { title: 'Query 2' } }));
    expect(host.calls('open')).toHaveLength(1);
  });

  it('keeps a proposed new query under review when the query it was asked about closes or changes', async () => {
    const a = editor('a');
    const host = new FakeAgentHost().install().script('codex', [[{ type: 'proposal', turn: 't', proposal: 'n', tool: 'propose_new_query', revision: 0,
      change: { summary: 'New', title: 'Totals', sql: 'SELECT 3' } }]]);
    mount([a.workspace]);
    await ask('Totals');
    const open = await screen.findByRole('button', { name: 'Open as new query' });
    act(() => { a.session.setSql('select 11;', a.first); a.session.closeDocument(a.first); });
    fireEvent.click(open);
    await waitFor(() => expect(host.calls('resolve').map(call => call.args)).toEqual([expect.objectContaining({ decision: 'accept', revision: 0 })]));
    expect(a.session.getState().documents.map(document => document.title)).toEqual(['Query 2', 'Totals']);
  });

  const signal = () => new AbortController().signal;
  const edit: ProposalChange = { tool: 'propose_sql_edit', summary: 's', replacement: 'SELECT 9' };
  const target = (session: SqlWorkspaceSession): AgentTarget => sqlEditorTarget(session, { workspace: 'w', engine: 'mysql', dialect: mysqlDialect })!;

  it('never uses one revision for two documents, and never goes back', () => {
    const { session, first, second } = editor('a');
    const bound = target(session);
    const seen: number[] = [];
    const note = () => { seen.push(bound.binding.revision()!); };
    expect(bound.pin!()).toBe('Query 1');
    note();
    session.setSql('a', first); note();
    // Both documents are at edit revision 1 now.
    session.setSql('b', second); expect(bound.binding.revision()).toBe(seen.at(-1));
    session.activateDocument(second);
    expect(bound.binding.revision()).toBe(seen.at(-1));
    expect(bound.pin!()).toBe('Query 2'); note();
    expect(bound.pin!()).toBe('Query 2'); expect(bound.binding.revision()).toBe(seen.at(-1));
    session.activateDocument(first); bound.pin!(); note();
    session.setSql('c', first); session.closeDocument(first); note();
    expect(bound.binding.revision()).toBe(seen.at(-1));
    bound.pin!(); note();
    expect(seen).toEqual([...new Set(seen)].sort((x, y) => x - y));
    session.openTableDesign('shop');
    expect(bound.pin!()).toBeNull();
    session.dispose();
    expect(bound.binding.revision()).toBeNull();
  });

  it('refuses a range shared from another document, also when both are at the same revision or the first is pinned again', async () => {
    const { session, first, second, sql } = editor('a');
    const bound = target(session);
    bound.pin!();
    const { revision } = await readContext(bound, 'read_sql_context', signal());
    const prepared = await bound.prepare(edit, revision, signal());
    if (prepared.status !== 'ready') throw new Error(prepared.status);
    session.activateDocument(second);
    bound.pin!();
    expect(prepared.apply()).toMatchObject({ ok: false, decision: 'stale' });
    for (const claimed of [revision, bound.binding.revision()!]) expect(await bound.prepare(edit, claimed, signal())).toMatchObject({ status: 'invalid' });
    session.activateDocument(first);
    bound.pin!();
    expect(prepared.apply()).toMatchObject({ ok: false });
    for (const claimed of [revision, bound.binding.revision()!]) expect(await bound.prepare(edit, claimed, signal())).toMatchObject({ status: 'invalid' });
    expect([sql(first), sql(second)]).toEqual(['select 1;', 'select 2;']);
    // Read again, it applies once.
    const again = await readContext(bound, 'read_sql_context', signal());
    const next = await bound.prepare(edit, again.revision, signal());
    if (next.status !== 'ready') throw new Error(next.status);
    expect([next.apply().ok, next.apply().ok]).toEqual([true, false]);
    expect(sql(first)).toBe('SELECT 9;');
  });
});

describe('in the app', () => {
  it('shows the conversation of the open tab, goes to another one from its row, and drops it with the tab', async () => {
    vi.mocked(sqlApi.listPlugins).mockResolvedValue([{ id: 'mysql', name: 'MySQL', defaultPort: 3306, watermark: 'mysql', driver: 'PyMySQL', aliases: [], available: true, unavailableReason: null }]);
    vi.mocked(sqlApi.listConnections).mockResolvedValue([profile('a', 'Demo'), profile('b', 'Shop')]);
    vi.mocked(sqlApi.administrationCatalog).mockResolvedValue([]);
    vi.mocked(sqlApi.createSession).mockRejectedValue(new Error('offline'));
    Element.prototype.scrollIntoView = vi.fn();
    const host = new FakeAgentHost().install().script('codex', []);
    const tree = (app: ReactNode) => <StrictMode><AppProviders>{app}</AppProviders></StrictMode>;
    render(tree(<App />));
    const open = async (name: string) => {
      fireEvent.click(within(screen.getByRole('complementary', { name: 'Workspace' })).getByRole('button', { name: 'Connections' }));
      fireEvent.click(await screen.findByRole('button', { name: `Open ${name}` }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open in Endless Console' }));
      fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'p' } });
      fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
      return screen.findByRole('tab', { name: `Console: ${name}` });
    };
    const demo = await open('Demo');
    expect(demo.closest<HTMLElement>('[data-accent]')?.dataset.accent).toBe(String(connectionAccent('a')));
    fireEvent.click(screen.getByRole('button', { name: 'Agents' }));
    await ask('Work');
    await waitFor(() => expect(host.calls('poll').length).toBeGreaterThan(0));
    expect(within(connection()).getByText('MySQL · a_db')).toBeTruthy();
    const shop = await open('Shop');
    expect(within(connection()).getByText('Shop')).toBeTruthy();
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Workspace' })).getByRole('button', { name: 'Database Modeling' }));
    expect(screen.getByText('Open a query, a console or a model to work on it with Codex.')).toBeTruthy();
    fireEvent.click(row(/Console: Demo/));
    expect((await screen.findByRole('tab', { name: 'Console: Demo' })).getAttribute('aria-selected')).toBe('true');
    expect(within(connection()).getByText('Demo')).toBeTruthy();
    expect(screen.getByText('Work').closest('[hidden]')).toBeNull();
    expect(shop).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close Console: Demo' }));
    await waitFor(() => expect(host.calls('close')).toHaveLength(1));
    expect(screen.queryByText('Work')).toBeNull();
    expect(host.calls('open')).toHaveLength(1);
  });

  it('gives a connection the same accent every time, within the palette', () => {
    const accents = Array.from({ length: 200 }, (_, index) => connectionAccent(`connection-${index}`));
    expect(connectionAccent('connection-7')).toBe(accents[7]);
    expect(new Set(accents).size).toBe(CONNECTION_ACCENTS);
    expect(accents.every(accent => Number.isInteger(accent) && accent >= 0 && accent < CONNECTION_ACCENTS)).toBe(true);
  });
});

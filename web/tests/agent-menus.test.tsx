import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sqlApi } from '../src/api/sqlApi';
import { DEFAULT_AGENT_PREFS } from '../src/assistant/agentTabs';
import { AgentsPanel } from '../src/components/agents/AgentsPanel';
import { WorkspaceView } from '../src/components/workspace/WorkspaceView';
import { ConnectionsContext } from '../src/context/ConnectionsContext';
import type { ConnectionProfile } from '../src/models/sql';
import { newWorkspaceId } from '../src/models/workspace';
import { SqlWorkspaceSession } from '../src/workspaces/SqlWorkspaceSession';
import { agentWorkspace } from './support/agentWorkspace';
import { FakeAgentHost } from './support/fakeAgentHost';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: { createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn(), administrationCatalog: vi.fn() } }));

const connection: ConnectionProfile = { id: 'c', name: 'Demo', type: 'mysql', host: 'db', port: 3306, username: 'u', database: 'shop',
  default: false, lastConnected: null, options: {} };
const saved = { state: { status: 'ready' as const, plugins: [], error: null, connections: [connection] },
  reload: vi.fn(), add: vi.fn(), update: vi.fn(), remove: vi.fn(), importXml: vi.fn(), setMcpAccess: vi.fn(), markUsed: vi.fn() };
const done = { type: 'turn.completed', turn: 't', status: 'completed' };
const PREFS = 'endless.agents.tabs';
const prefs = (closed: string[]) => JSON.stringify({ version: 1, ...DEFAULT_AGENT_PREFS, closed, active: 'codex' });

let session: SqlWorkspaceSession;
beforeEach(() => {
  localStorage.clear();
  // One tab is closed, so that the + of the provider tabs is there.
  localStorage.setItem(PREFS, prefs(['claude']));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(sqlApi.closeSession).mockResolvedValue(undefined);
  vi.mocked(sqlApi.createSession).mockResolvedValue({ ...connection, sessionId: 'live', connectionId: connection.id });
  vi.mocked(sqlApi.metadata).mockReturnValue(new Promise(() => undefined));
});
afterEach(() => { cleanup(); session.dispose(); vi.clearAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

const ADD = 'Add';
const MODEL = 'Model and reasoning effort';
const TABS = 'Open an agent tab';
const INSERT = 'More ways to insert this SQL';
const MENUS = [ADD, MODEL, TABS, INSERT];

const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message Codex' });
const content = () => screen.getByTestId('sql-code-editor').querySelector<HTMLElement>('.cm-content')!;
/** The names of the triggers whose menu is open; each has its one menu on screen. */
const opened = () => {
  const names = MENUS.filter(name => screen.queryByRole('button', { name })?.getAttribute('aria-expanded') === 'true');
  expect(screen.queryAllByRole('menu')).toHaveLength(names.length);
  return names;
};
/** A mouse click as in WebKit: the button does not get the focus. */
const press = (element: Element) => {
  fireEvent.pointerDown(element); fireEvent.mouseDown(element); fireEvent.pointerUp(element); fireEvent.mouseUp(element); fireEvent.click(element);
};
/** Presses Escape where the keyboard is and says whether anything beyond the menu saw it. */
const escape = (init = {}) => {
  const seen = vi.fn();
  document.body.addEventListener('keydown', seen);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', ...init });
  document.body.removeEventListener('keydown', seen);
  return seen.mock.calls.length > 0;
};
const release = () => fireEvent.keyUp(document.activeElement ?? document.body, { key: 'Escape' });
const arrow = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
const blur = () => act(() => (document.activeElement as HTMLElement).blur());

/** The SQL Editor beside a conversation with one finished reply, which has an insert menu; or, not `started`, beside an empty one. */
async function setup(started = true) {
  const host = new FakeAgentHost().install().script('codex', [[{ type: 'text.delta', turn: 't', text: '```sql\nSELECT 7;\n```' }, done]]);
  session = new SqlWorkspaceSession('editor', connection, 'p', () => undefined, [{ kind: 'query', title: 'Query 1', sql: 'select 1;' }]);
  await act(async () => session.start());
  const workspace = agentWorkspace(session, connection);
  const id = newWorkspaceId();
  const tree = (open = true, shown: string | null = workspace.key) => <ConnectionsContext.Provider value={saved}>
    <WorkspaceView session={session} labelledBy="editor" tab={{ id, tool: 'sql-editor', connection, connectionId: connection.id, profileRemoved: false }} />
    <AgentsPanel open={open} workspaces={[workspace]} shown={shown} onHide={() => undefined} />
    <button type="button">Elsewhere</button>
  </ConnectionsContext.Provider>;
  const view = render(tree());
  await screen.findByTestId('sql-code-editor');
  const send = async (text: string) => {
    await waitFor(() => expect(box().disabled).toBe(false));
    fireEvent.change(box(), { target: { value: text } });
    await waitFor(() => expect(button('Send').disabled).toBe(false));
    fireEvent.click(button('Send'));
  };
  if (started) {
    await send('Query');
    await screen.findByRole('button', { name: 'Send again' });
  } else await waitFor(() => expect(box().disabled).toBe(false));
  return { host, view, show: (open: boolean, shown?: string | null) => view.rerender(tree(open, shown)),
    run: async () => { await send('Think'); await screen.findByRole('button', { name: 'Stop' }); } };
}

describe.each(MENUS)('the menu "%s" opened with the mouse in WebKit', name => {
  it('closes on Escape while nothing has the focus, and the next Escape goes on', async () => {
    await setup();
    press(button(name));
    expect(opened()).toEqual([name]);
    blur();
    expect(document.activeElement).toBe(document.body);
    expect(opened()).toEqual([name]);
    expect(escape()).toBe(false);
    expect(opened()).toEqual([]);
    expect(document.activeElement).toBe(button(name));
    expect(escape()).toBe(true);
  });

  it('closes on a press outside, which works and keeps its focus', async () => {
    await setup();
    const clicked = vi.fn();
    screen.getByRole('button', { name: 'Elsewhere' }).addEventListener('click', clicked);
    for (const target of [() => document.body, content, () => screen.getByRole('button', { name: 'Elsewhere' })]) {
      press(button(name));
      expect(opened()).toEqual([name]);
      fireEvent.pointerDown(target());
      expect(opened()).toEqual([]);
      expect(document.activeElement).not.toBe(button(name));
      fireEvent.click(target());
      expect(opened()).toEqual([]);
    }
    expect(clicked).toHaveBeenCalledOnce();
    press(button(name));
    act(() => content().focus());
    expect(opened()).toEqual([]);
    expect(document.activeElement).toBe(content());
  });

  it('closes when its button is pressed again, and when another menu opens', async () => {
    await setup();
    press(button(name));
    press(button(name));
    expect(opened()).toEqual([]);
    for (const other of MENUS.filter(item => item !== name)) {
      press(button(name));
      press(button(other));
      expect(opened()).toEqual([other]);
      press(button(other));
      expect(opened()).toEqual([]);
      // Assistive technology clicks without a press.
      fireEvent.click(button(name));
      fireEvent.click(button(other));
      expect(opened()).toEqual([other]);
      fireEvent.click(button(other));
    }
  });

  it('is walked with the arrow keys, and stays open for a press or a scroll inside it', async () => {
    await setup();
    press(button(name));
    blur();
    const items = within(screen.getByRole('menu')).getAllByRole(name === MODEL ? 'menuitemradio' : 'menuitem');
    arrow('ArrowDown');
    expect(document.activeElement).toBe(items[0]);
    arrow('ArrowUp');
    expect(document.activeElement).toBe(items.at(-1));
    // WebKit takes the focus from the item at the press, before the click that chooses.
    fireEvent.pointerDown(screen.getByRole('menu'));
    blur();
    fireEvent.scroll(screen.getByRole('menu'));
    expect(opened()).toEqual([name]);
    arrow('ArrowUp');
    expect(document.activeElement).toBe(items.at(-1));
  });

  it('does not stay open, or take an Escape, once the panel or the menu’s place in it is gone', async () => {
    const { show, view } = await setup();
    press(button(name));
    show(false);
    expect(screen.queryByRole('menu', { hidden: true })).toBeNull();
    expect(escape()).toBe(true);
    show(true);
    expect(opened()).toEqual([]);
    if (name !== TABS) {
      press(button(name));
      show(true, null);
      expect(screen.queryByRole('menu', { hidden: true })).toBeNull();
      expect(escape()).toBe(true);
      show(true);
      expect(opened()).toEqual([]);
    }
    press(button(name));
    view.unmount();
    expect(escape()).toBe(true);
  });
});

describe.each([ADD, MODEL, TABS])('Escape for the open menu "%s"', name => {
  it('leaves the keyboard in the message box and a running answer alone, also when held', async () => {
    const { host, run } = await setup();
    await run();
    box().focus();
    press(button(name));
    expect(opened()).toEqual([name]);
    expect(document.activeElement).toBe(box());
    escape();
    expect(opened()).toEqual([]);
    expect(document.activeElement).toBe(box());
    escape({ repeat: true });
    expect(host.calls('cancel')).toHaveLength(0);
    escape();
    await waitFor(() => expect(host.calls('cancel')).toHaveLength(1));
  });

  it('does not reach the SQL editor, whose arrow keys stay its own', async () => {
    await setup();
    content().focus();
    press(button(name));
    arrow('ArrowDown');
    expect(document.activeElement).toBe(content());
    const seen = vi.fn();
    content().addEventListener('keydown', seen);
    expect(escape()).toBe(false);
    expect(seen).not.toHaveBeenCalled();
    expect(opened()).toEqual([]);
    expect(document.activeElement).toBe(button(name));
  });
});

describe.each(MENUS)('the held Escape that closed the menu "%s"', name => {
  it('reaches nothing else until it is released or pressed again', async () => {
    await setup();
    press(button(name));
    expect(escape()).toBe(false);
    for (let i = 0; i < 3; i++) expect(escape({ repeat: true })).toBe(false);
    // Another key, or the focus moving in the page, does not release it.
    fireEvent.keyDown(document.activeElement!, { key: 'Shift' });
    act(() => content().focus());
    expect(escape({ repeat: true })).toBe(false);
    release();
    expect(escape({ repeat: true })).toBe(true);

    press(button(name));
    escape();
    expect(escape()).toBe(true);
    expect(escape({ repeat: true })).toBe(true);
  });

  it('is let go when the window loses the keyboard', async () => {
    await setup();
    press(button(name));
    escape();
    fireEvent.blur(window);
    expect(escape({ repeat: true })).toBe(true);
  });

  it('stays consumed after the menu’s component is gone', async () => {
    const { view } = await setup();
    press(button(name));
    escape();
    view.unmount();
    expect(escape({ repeat: true })).toBe(false);
    release();
    expect(escape({ repeat: true })).toBe(true);
  });
});

// Safari ends the composition before it sends the key, which then has only its key code to tell.
describe.each([['while composing', { isComposing: true }], ['in Safari', { keyCode: 229 }]])('a key of text composition %s', (_, composing) => {
  it('as Escape ends the composition only: the next one closes the menu, the one after it stops the answer', async () => {
    const { host, run } = await setup();
    await run();
    box().focus();
    press(button(MODEL));
    escape(composing);
    // Still held: the composition is over, but this is not a new press.
    expect(escape({ repeat: true })).toBe(false);
    expect(opened()).toEqual([MODEL]);
    release();
    escape();
    release();
    expect(opened()).toEqual([]);
    escape(composing);
    escape({ repeat: true });
    release();
    expect(host.calls('cancel')).toHaveLength(0);
    expect(button('Stop').disabled).toBe(false);
    escape();
    await waitFor(() => expect(host.calls('cancel')).toHaveLength(1));
  });

  it.each([['an empty', false], ['a started', true]])('as Enter does not send in %s conversation', async (_kind, started) => {
    const { host } = await setup(started);
    const enter = (init = {}) => fireEvent.keyDown(box(), { key: 'Enter', ...init });
    const starts = host.calls('start').length;
    fireEvent.change(box(), { target: { value: 'にほん' } });
    await waitFor(() => expect(button('Send').disabled).toBe(false));
    enter(composing);
    expect(box().value).toBe('にほん');
    expect(host.calls('start')).toHaveLength(starts);
    enter();
    await waitFor(() => expect(box().value).toBe(''));
  });
});

it('keeps the insert menu’s Escape from a running answer', async () => {
  const { host, run } = await setup();
  await run();
  press(button(INSERT));
  escape();
  expect(opened()).toEqual([]);
  expect(document.activeElement).toBe(button(INSERT));
  expect(host.calls('cancel')).toHaveLength(0);
});

it('stays open while the panel around the button takes the focus, as WebKit does at a press', async () => {
  await setup();
  box().focus();
  act(() => box().closest<HTMLElement>('[role="tabpanel"]')!.focus());
  press(button(MODEL));
  act(() => (document.activeElement as HTMLElement).blur());
  act(() => box().closest<HTMLElement>('[role="tabpanel"]')!.focus());
  expect(opened()).toEqual([MODEL]);
  arrow('ArrowDown');
  expect(document.activeElement?.textContent).toContain('GPT A');
});

it('takes no Escape after another window reopened the last closed tab', async () => {
  await setup();
  press(button(TABS));
  localStorage.setItem(PREFS, prefs([]));
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: PREFS })); });
  expect(screen.queryByRole('button', { name: TABS })).toBeNull();
  expect(escape()).toBe(true);
});

it('removes every listener it added', async () => {
  await setup();
  const active = new Set<AbortSignal>();
  const add = window.addEventListener.bind(window);
  const spy = vi.spyOn(window, 'addEventListener').mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (typeof options === 'object' && options.signal) active.add(options.signal);
    add(type, listener, options);
  });
  try {
    const ends = [release, () => fireEvent.blur(window), release, () => fireEvent.blur(window)];
    MENUS.forEach((name, index) => { press(button(name)); escape(); ends[index](); });
    // One for the open menu and one for the Escape that closed it.
    expect(active.size).toBe(MENUS.length * 2);
    expect([...active].every(signal => signal.aborted)).toBe(true);
  } finally { spy.mockRestore(); }
});

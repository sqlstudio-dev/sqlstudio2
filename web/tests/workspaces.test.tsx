/*
 * Copyright (c) 2026 dev4fun. All rights reserved.
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License, version 2.0,
 * as published by the Free Software Foundation.
 *
 * This program is designed to work with certain software (including
 * but not limited to OpenSSL) that is licensed under separate terms, as
 * designated in a particular file or component or in included license
 * documentation.  The authors of MySQL hereby grant you an additional
 * permission to link the program and your derivative works with the
 * separately licensed software that they have either included with
 * the program or referenced in the documentation.
 * This program is distributed in the hope that it will be useful,  but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
 * the GNU General Public License, version 2.0, for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, write to the Free Software Foundation, Inc.,
 * 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA
 */

import { StrictMode } from 'react';
import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { createEvent, act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { AppProviders } from '../src/AppProviders';
import { reloadEditorSettings } from '../src/editor/persistence';
import { sqlApi, type AdministrationSample } from '../src/api/sqlApi';
import { AdministrationContent } from '../src/components/sql-editor/Administration';
import type { ConnectionProfile, ConnectorPlugin, SqlExecution, SqlExecutionResponse, SqlSession, SqlSingleResult } from '../src/models/sql';
import { tabLabels, type WorkspaceId, type WorkspaceTab } from '../src/models/workspace';
import { connectionsReducer, initialConnectionsState } from '../src/reducers/connectionsReducer';
import { activeDocument, emptyDocument, initialSqlWorkspaceState, isBusy, sqlWorkspaceReducer } from '../src/reducers/sqlWorkspaceReducer';
import { initialWorkspaceTabsState, workspaceTabsReducer } from '../src/reducers/workspaceTabsReducer';
import { FakeAgentHost } from './support/fakeAgentHost';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: {
  listPlugins: vi.fn(), listConnections: vi.fn(), createConnection: vi.fn(), updateConnection: vi.fn(), deleteConnection: vi.fn(), importConnections: vi.fn(),
  administrationCatalog: vi.fn(), administrationPage: vi.fn(),
  createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(),
} }));

const plugins: ConnectorPlugin[] = [
  { id: 'mysql', name: 'MySQL', defaultPort: 3306, watermark: 'mysql', driver: 'PyMySQL', aliases: [], available: true, unavailableReason: null },
];
const profile = (over: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: 'c1', name: 'test', type: 'mysql', host: 'localhost', port: 3306, username: 'root', database: 'sakila', default: true, lastConnected: null, options: {}, ...over,
});
const sessionFor = (sessionId: string, connectionId = 'c1'): SqlSession => ({
  sessionId, connectionId, name: 'test', database: 'sakila', host: 'localhost', port: 3306, username: 'root', type: 'mysql',
});
// Each session answers with its own number, so results show which session ran the query.
const rows = (sessionId: string): SqlExecutionResponse => ({
  type: 'resultset', columns: [{ name: 'session' }], rows: [[`from ${sessionId}`]], returnedRows: 1, truncated: false, warningCount: 0, executionTimeMs: 2,
});

const mount = () => render(<StrictMode><AppProviders><App /></AppProviders></StrictMode>);
const rail = () => within(screen.getByRole('complementary', { name: 'Workspace' }));
const tile = (name: string) => screen.findByRole('button', { name: `Open ${name}` });
/** Opens a tool from a connection tile and its popup menu. */
const openFromTile = async (tool: 'Endless Console' | 'SQL Editor', name = 'test', password = 'pw') => {
  fireEvent.click(rail().getByRole('button', { name: 'Connections' }));
  fireEvent.click(await tile(name));
  fireEvent.click(screen.getByRole('menuitem', { name: `Open in ${tool}` }));
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
};
const tab = (name: string) => screen.getByRole('tab', { name });
/** The SQL Editor's CodeMirror view: tests type and read through it, as the user's keystrokes would. */
const editorView = () => EditorView.findFromDOM(screen.getByTestId('sql-code-editor').querySelector<HTMLElement>('.cm-editor')!)!;
const editorText = () => editorView().state.doc.toString();
const typeInEditor = (sql: string) => act(() => {
  const view = editorView();
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: sql }, selection: { anchor: sql.length } });
});
/** Types SQL and presses Ctrl+Enter in the editor: runs the statement at the cursor. */
const runInEditor = (sql: string) => {
  typeInEditor(sql);
  fireEvent.keyDown(editorView().contentDOM, { key: 'Enter', ctrlKey: true });
};
const runButton = () => screen.getByRole('button', { name: /^Run Ctrl/ }) as HTMLButtonElement;
const consoleInput = () => screen.getByRole('textbox', { name: 'SQL command' }) as HTMLTextAreaElement;
const run = (input: HTMLTextAreaElement, sql: string) => {
  fireEvent.change(input, { target: { value: sql } });
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
};
const closedSessions = () => vi.mocked(sqlApi.closeSession).mock.calls.map(([id]) => id);

beforeEach(() => {
  vi.clearAllMocks();
  // Saved documents, editor settings and tree state must not leak between tests.
  localStorage.clear();
  reloadEditorSettings();
  vi.mocked(sqlApi.administrationCatalog).mockResolvedValue([
    { id: 'server-status', group: 'Management', kind: 'metrics', label: 'Server Status' },
    { id: 'dashboard', group: 'Performance', kind: 'planned', label: 'Dashboard' },
    { id: 'startup-shutdown', group: 'Instance', kind: 'metrics', label: 'Startup / Shutdown' },
  ]);
  vi.mocked(sqlApi.administrationPage).mockResolvedValue({ sampledAt: '2026-12-06T10:00:00Z',
    metrics: [{ label: 'Hostname', value: 'server-one', unit: '', restriction: '' }] });
  vi.mocked(sqlApi.listPlugins).mockResolvedValue(plugins);
  vi.mocked(sqlApi.listConnections).mockResolvedValue([profile(), profile({ id: 'c2', name: 'analytics', default: false })]);
  let sessions = 0;
  vi.mocked(sqlApi.createSession).mockImplementation(async (connectionId) => sessionFor(`s${++sessions}`, connectionId));
  vi.mocked(sqlApi.closeSession).mockResolvedValue(undefined);
  vi.mocked(sqlApi.execute).mockImplementation(async (sessionId) => rows(sessionId));
  Element.prototype.scrollIntoView = vi.fn();
});
// Unmounting closes sessions on a timer; let that finish before the next test resets the mocks.
afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

describe('Shared connections', () => {
  it('opens Settings above Add connection and dismisses only Settings on Escape', async () => {
    mount();
    await tile('test');
    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }));
    const connection = screen.getByRole('dialog', { name: 'Add connection' });
    fireEvent.keyDown(connection, { key: ',', ctrlKey: true });
    const settings = await screen.findByRole('dialog', { name: 'Settings' });
    expect(screen.getAllByRole('dialog').at(-1)).toBe(settings);
    fireEvent.keyDown(settings, { key: 'Escape' });
    expect(settings.isConnected).toBe(false);
    expect(connection.isConnected).toBe(true);
  });

  it('reflects adds, imports and deletions in the shared connection tiles', async () => {
    mount();
    await tile('test');
    vi.mocked(sqlApi.createConnection).mockResolvedValue(profile({ id: 'c3', name: 'warehouse', default: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Add connection' }));
    fireEvent.change(dialog.getByLabelText('Name'), { target: { value: 'warehouse' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save connection' }));
    await screen.findByRole('button', { name: 'Open warehouse' });
    expect(await tile('warehouse')).toBeTruthy();

    vi.mocked(sqlApi.importConnections).mockResolvedValue({ imported: 1, duplicates: 0, skipped: 0, connections: [profile({ id: 'c4', name: 'imported', default: false })] });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Connections XML file'), { target: { files: [new File(['<data/>'], 'connections.xml')] } });
    });
    expect(await tile('imported')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open imported' })).toBeTruthy();

    vi.mocked(sqlApi.deleteConnection).mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Remove analytics' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Open analytics' })).toBeNull());
    expect(screen.queryByRole('button', { name: 'Open analytics' })).toBeNull();
    expect(within(screen.getByRole('region', { name: 'MySQL connections' })).getAllByRole('button', { name: /^Open / })).toHaveLength(3);
    expect(sqlApi.listConnections).toHaveBeenCalledTimes(1);
  });

  it('asks before deleting a profile that open tabs use, and keeps those tabs working', async () => {
    vi.mocked(sqlApi.deleteConnection).mockResolvedValue(undefined);
    mount();
    await openFromTile('SQL Editor');
    await screen.findByText('CONNECTED');
    typeInEditor('SELECT kept');
    fireEvent.click(rail().getByRole('button', { name: 'Connections' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Remove test' }));
    const confirm = within(screen.getByRole('dialog', { name: 'Remove test?' }));
    fireEvent.click(confirm.getByRole('button', { name: 'Cancel' }));
    expect(sqlApi.deleteConnection).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Remove test' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Remove test?' })).getByRole('button', { name: 'Remove connection' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Open test' })).toBeNull());
    fireEvent.click(tab('SQL: test'));
    expect(editorText()).toBe('SELECT kept');
    expect(screen.getByText('PROFILE REMOVED')).toBeTruthy();
    runInEditor('SELECT kept');
    await screen.findByText('from s1');
    expect(sqlApi.closeSession).not.toHaveBeenCalled();
  });
});

describe('Connection tile menu', () => {
  it('opens the connection panel from the rail without discarding editor work', async () => {
    mount();
    await openFromTile('SQL Editor');
    await screen.findByText('CONNECTED');
    typeInEditor('SELECT draft');
    const connections = rail().getByRole('button', { name: 'Connections' });
    expect(connections.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(connections);
    expect(connections.getAttribute('aria-pressed')).toBe('true');
    expect(await tile('test')).toBeTruthy();
    expect(screen.queryByRole('complementary', { name: 'Connections sidebar' })).toBeNull();
    fireEvent.click(tab('SQL: test'));
    expect(editorText()).toBe('SELECT draft');
    expect(sqlApi.closeSession).not.toHaveBeenCalled();
  });

  it('chooses a destination before authentication and returns focus on cancel', async () => {
    mount();
    const trigger = await tile('test');
    trigger.focus();
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sqlApi.createSession).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Open in Endless Console' }));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Open in SQL Editor' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(document.activeElement).toBe(trigger);
    expect(sqlApi.createSession).not.toHaveBeenCalled();
    expect(screen.queryByRole('tab', { name: 'SQL: test' })).toBeNull();
  });

  it('edits an existing file profile without asking for network credentials', async () => {
    const saved = profile({ type: 'sqlite', host: 'localhost', port: 0, username: '', database: 'before.sqlite' });
    vi.mocked(sqlApi.listConnections).mockResolvedValue([saved]);
    vi.mocked(sqlApi.listPlugins).mockResolvedValue([{ ...plugins[0], id: 'sqlite', name: 'SQLite', defaultPort: 0 }]);
    vi.mocked(sqlApi.updateConnection).mockResolvedValue({ ...saved, database: 'after.sqlite' });
    mount();
    fireEvent.click(await tile('test'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit connection' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Edit connection' }));
    expect(dialog.queryByLabelText('Host')).toBeNull();
    expect(dialog.queryByLabelText('Username')).toBeNull();
    fireEvent.change(dialog.getByLabelText('Database file'), { target: { value: 'after.sqlite' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save connection' }));
    await screen.findByText('after.sqlite');
    expect(sqlApi.updateConnection).toHaveBeenCalledWith(saved.id, expect.objectContaining({ database: 'after.sqlite', port: 0 }));
    expect(sqlApi.createConnection).not.toHaveBeenCalled();
  });

  it('dismisses the menu with Escape or outside pointer without creating a session', async () => {
    mount();
    const trigger = await tile('test');
    fireEvent.click(trigger);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.pointerDown(screen.getByRole('heading', { name: 'Connections' }));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(sqlApi.createSession).not.toHaveBeenCalled();
  });

  it('removes a tile without opening the menu or authentication', async () => {
    vi.mocked(sqlApi.deleteConnection).mockResolvedValue(undefined);
    mount();
    await tile('analytics');
    fireEvent.click(screen.getByRole('button', { name: 'Remove analytics' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Open analytics' })).toBeNull());
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sqlApi.createSession).not.toHaveBeenCalled();
  });
});

describe('Connection tile double click', () => {
  const at = { clientX: 40, clientY: 60 };
  /** What the browser would hit at the pointer: a dialog covers everything, and the menu covers the tile. */
  const underPointer = (openTile: HTMLElement): HTMLElement => {
    const dialog = screen.queryByRole('dialog');
    if (dialog) return dialog.parentElement!;
    const menu = screen.queryByRole('menu');
    return menu ? within(menu).getAllByRole('menuitem')[0] : openTile;
  };
  /** Clicks in one place without moving the pointer, with the events and click counts a browser sends. */
  const clicks = (openTile: HTMLElement, count: number) => {
    for (let detail = 1; detail <= count; detail++) {
      const target = underPointer(openTile);
      fireEvent.pointerDown(target, at);
      fireEvent.mouseDown(target, { ...at, detail });
      fireEvent.click(target, { ...at, detail });
      if (detail === 2) fireEvent.dblClick(target, { ...at, detail });
    }
  };
  const redis: ConnectorPlugin = { ...plugins[0], id: 'redis', name: 'Redis', defaultPort: 6379, sql: false, keyspace: true };

  /** One click of a chain on a given element. */
  const click = (target: HTMLElement, detail: number) => {
    fireEvent.pointerDown(target);
    fireEvent.mouseDown(target, { detail });
    fireEvent.click(target, { detail });
  };

  it('opens the menu at once on a single click, and a new click chooses an item', async () => {
    mount();
    clicks(await tile('test'), 1);
    expect(screen.queryByRole('dialog')).toBeNull();
    click(screen.getByRole('menuitem', { name: 'Edit connection' }), 1);
    expect(screen.getByRole('dialog', { name: 'Edit connection' })).toBeTruthy();
  });

  it('opens SQL Editor when the second click lands on the tile beside the menu', async () => {
    mount();
    const openTile = await tile('test');
    click(openTile, 1);
    click(openTile, 2);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(await screen.findByRole('tab', { name: 'SQL: test' })).toBeTruthy();
  });

  it('keeps the menu and its focus on another single click on the tile', async () => {
    mount();
    const openTile = await tile('test');
    click(openTile, 1);
    // False: the default action, which moves the focus to the tile, is prevented.
    expect(fireEvent.mouseDown(openTile, { detail: 1 })).toBe(false);
    click(openTile, 1);
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Open in Endless Console' }));
  });

  /** A tap of a touch screen on an element, with the click count of the tap chain. */
  const tap = (target: HTMLElement, detail: number) => {
    const event = createEvent.click(target, { detail });
    Object.defineProperty(event, 'pointerType', { value: 'touch' });
    fireEvent(target, event);
  };

  it('opens SQL Editor on a double tap that lands on a menu item', async () => {
    mount();
    tap(await tile('test'), 1);
    tap(screen.getByRole('menuitem', { name: 'Edit connection' }), 2);
    expect(screen.queryByRole('dialog', { name: 'Edit connection' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(await screen.findByRole('tab', { name: 'SQL: test' })).toBeTruthy();
  });

  it('chooses the menu item on a single tap', async () => {
    mount();
    tap(await tile('test'), 1);
    tap(screen.getByRole('menuitem', { name: 'Edit connection' }), 1);
    expect(screen.getByRole('dialog', { name: 'Edit connection' })).toBeTruthy();
  });

  it.each(['Cancel', 'Close dialog', 'backdrop'])('opens nothing when a double click starts on %s and ends on a tile', async (name) => {
    mount();
    const openTile = await tile('test');
    clicks(openTile, 2);
    click(name === 'backdrop' ? screen.getByRole('dialog').parentElement! : screen.getByRole('button', { name }), 1);
    expect(screen.queryByRole('dialog')).toBeNull();
    click(openTile, 2);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('menu')).toBeNull();
    click(openTile, 1);
    expect(screen.getByRole('menu')).toBeTruthy();
  });

  it('drops only the clicks that began before the dialog opened', async () => {
    mount();
    clicks(await tile('test'), 2);
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    click(cancel, 3);
    expect(screen.getByRole('dialog')).toBeTruthy();
    // False: the default action, which moves the focus out of the password field, is prevented.
    expect(fireEvent.mouseDown(cancel, { detail: 3 })).toBe(false);
    expect(fireEvent.mouseDown(screen.getByLabelText('Password'), { detail: 1 })).toBe(true);
    expect(fireEvent.mouseDown(screen.getByLabelText('Password'), { detail: 2 })).toBe(true);
    click(cancel, 1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([['double', 2], ['triple', 3]])('opens one SQL Editor through the password dialog on a %s click', async (_, count) => {
    mount();
    const openTile = await tile('test');
    clicks(openTile, count);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    const password = screen.getByLabelText('Password');
    expect(document.activeElement).toBe(password);
    expect(sqlApi.createSession).not.toHaveBeenCalled();
    fireEvent.change(password, { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await screen.findByText('CONNECTED');
    expect(tab('SQL: test')).toBeTruthy();
    expect(screen.queryByRole('tab', { name: /^SQL: test \(2\)|^Console: / })).toBeNull();
    expect(sqlApi.createSession).toHaveBeenCalledTimes(1);
  });

  it('returns focus to the tile when the password dialog is cancelled', async () => {
    mount();
    const openTile = await tile('test');
    clicks(openTile, 2);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(document.activeElement).toBe(openTile);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens the Key Browser for an engine without SQL Editor', async () => {
    vi.mocked(sqlApi.listPlugins).mockResolvedValue([redis]);
    vi.mocked(sqlApi.listConnections).mockResolvedValue([profile({ name: 'cache', type: 'redis', port: 6379 })]);
    mount();
    clicks(await tile('cache'), 2);
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(await screen.findByRole('tab', { name: 'Keys: cache' })).toBeTruthy();
  });

  it('gives the same result as the menu item when the driver is unavailable', async () => {
    vi.mocked(sqlApi.listPlugins).mockResolvedValue([{ ...plugins[0], available: false, unavailableReason: 'PyMySQL is not installed' }]);
    vi.mocked(sqlApi.createSession).mockRejectedValue(new Error('PyMySQL is not installed'));
    /** Connects from the open password dialog and returns what the user then sees. */
    const outcome = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
      const alert = (await screen.findByRole('alert')).textContent;
      return { alert, tabs: screen.getAllByRole('tab', { name: /test/ }).map((item) => item.textContent) };
    };
    const first = mount();
    fireEvent.click(await tile('test'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in SQL Editor' }));
    const fromMenu = await outcome();
    first.unmount();
    mount();
    clicks(await tile('test'), 2);
    expect(await outcome()).toEqual(fromMenu);
    expect(fromMenu.alert).toContain('PyMySQL is not installed');
  });

  it('opens nothing when a double click starts on Remove and ends on the tile that moved there', async () => {
    vi.mocked(sqlApi.deleteConnection).mockResolvedValue(undefined);
    mount();
    const openTile = await tile('test');
    // The menu of the other tile is open, so only the first click can tell that this is no double click on it.
    click(openTile, 1);
    click(screen.getByRole('button', { name: 'Remove analytics' }), 1);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Open analytics' })).toBeNull());
    click(openTile, 2);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('removes one connection when the second click lands on the Remove button that moved there', async () => {
    vi.mocked(sqlApi.deleteConnection).mockClear().mockResolvedValue(undefined);
    mount();
    await tile('test');
    click(screen.getByRole('button', { name: 'Remove analytics' }), 1);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Open analytics' })).toBeNull());
    click(screen.getByRole('button', { name: 'Remove test' }), 2);
    expect(sqlApi.deleteConnection).toHaveBeenCalledTimes(1);
  });

  it('keeps opening the menu from the keyboard, ready to use at once', async () => {
    mount();
    const openTile = await tile('test');
    // Browsers turn Enter and Space on a button into a click with no click count.
    for (let press = 0; press < 2; press++) {
      openTile.focus();
      fireEvent.click(openTile, { detail: 0 });
      expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Open in Endless Console' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    }
  });
});

describe('Workspace tabs', () => {
  it('opens both tools from tiles with independent sessions on one profile, and keeps each tab\'s work', async () => {
    mount();
    await openFromTile('SQL Editor');
    await screen.findByText('CONNECTED');
    runInEditor('SELECT a');
    await screen.findByText('from s1');

    await openFromTile('SQL Editor');
    await screen.findByText('CONNECTED');
    expect(tab('SQL: test (2)').getAttribute('aria-selected')).toBe('true');
    expect(editorText()).toBe('');
    runInEditor('SELECT b');
    await screen.findByText('from s2');

    await openFromTile('Endless Console');
    await screen.findByText('CONNECTED');
    run(consoleInput(), 'SELECT c');
    await screen.findByText('from s3');
    expect(sqlApi.createSession).toHaveBeenCalledTimes(3);

    fireEvent.click(tab('SQL: test'));
    expect(editorText()).toBe('SELECT a');
    expect(screen.getByText('from s1')).toBeTruthy();
    fireEvent.click(tab('SQL: test (2)'));
    expect(editorText()).toBe('SELECT b');
    expect(screen.getByText('from s2')).toBeTruthy();
    fireEvent.click(tab('Console: test'));
    expect(screen.getByText('from s3')).toBeTruthy();
    expect(sqlApi.closeSession).not.toHaveBeenCalled();
  });

  it('closes only the closed tab, asks before discarding editor text, and moves focus to the next tab', async () => {
    mount();
    await openFromTile('Endless Console');
    await screen.findByText('CONNECTED');
    await openFromTile('SQL Editor');
    await screen.findByText('CONNECTED');
    typeInEditor('SELECT unsaved');

    fireEvent.click(screen.getByRole('button', { name: 'Close SQL: test' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Close SQL: test?' })).getByRole('button', { name: 'Keep editing' }));
    expect(editorText()).toBe('SELECT unsaved');
    expect(sqlApi.closeSession).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Close SQL: test' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Close SQL: test?' })).getByRole('button', { name: 'Discard and close' }));
    await waitFor(() => expect(closedSessions()).toEqual(['s2']));
    expect(screen.queryByRole('tab', { name: 'SQL: test' })).toBeNull();
    expect(tab('Console: test').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tab('Console: test'));
    run(consoleInput(), 'SELECT still');
    await screen.findByText('from s1');
  });

  it('moves between tabs with the keyboard and closes the focused tab with Delete', async () => {
    mount();
    await openFromTile('Endless Console');
    await screen.findByText('CONNECTED');
    await openFromTile('Endless Console', 'analytics');
    await screen.findByText('CONNECTED');
    const second = tab('Console: analytics');
    second.focus();
    fireEvent.keyDown(second, { key: 'ArrowLeft' });
    expect(tab('Console: test').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tab('Console: test'));
    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    expect(tab('Connections').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('button', { name: 'Add connection' })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(tab('Console: analytics').getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(document.activeElement!, { key: 'Delete' });
    await waitFor(() => expect(closedSessions()).toEqual(['s2']));
    expect(document.activeElement).toBe(tab('Console: test'));
  });

  it('leaves existing work intact when authentication is cancelled or a new connection fails', async () => {
    mount();
    await openFromTile('SQL Editor');
    await screen.findByText('CONNECTED');
    typeInEditor('SELECT mine');

    fireEvent.click(rail().getByRole('button', { name: 'Connections' }));
    fireEvent.click(await tile('analytics'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in Endless Console' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(tab('SQL: test'));
    expect(editorText()).toBe('SELECT mine');

    vi.mocked(sqlApi.createSession).mockRejectedValueOnce(new Error('Connection refused'));
    await openFromTile('Endless Console', 'analytics', 'wrong');
    expect((await screen.findByRole('alert')).textContent).toContain('Connection refused');
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await screen.findByText('CONNECTED');
    expect(sqlApi.createSession).toHaveBeenLastCalledWith('c2', 'wrong', expect.objectContaining({ id: 'c2' }));

    fireEvent.click(tab('SQL: test'));
    expect(editorText()).toBe('SELECT mine');
    expect(screen.getByText('CONNECTED')).toBeTruthy();
    expect(sqlApi.closeSession).not.toHaveBeenCalled();
  });

  it('closes a session that finishes opening after its tab was closed', async () => {
    let finish!: (session: SqlSession) => void;
    vi.mocked(sqlApi.createSession).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    mount();
    await openFromTile('SQL Editor');
    expect(screen.getByRole('progressbar', { name: 'Opening database session' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close SQL: test' }));
    expect(screen.queryByRole('tab', { name: 'SQL: test' })).toBeNull();
    await act(async () => finish(sessionFor('late')));
    await waitFor(() => expect(closedSessions()).toEqual(['late']));
    expect(screen.getByRole('button', { name: 'Add connection' })).toBeTruthy();
  });

  it('ignores the answer of a query whose tab was closed while it ran', async () => {
    let answer!: (response: SqlExecutionResponse) => void;
    mount();
    await openFromTile('SQL Editor');
    await screen.findByText('CONNECTED');
    vi.mocked(sqlApi.execute).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    runInEditor('SELECT slow');
    expect(screen.getByRole('progressbar', { name: 'Query result loading' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close SQL: test' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard and close' }));
    await waitFor(() => expect(closedSessions()).toEqual(['s1']));
    await act(async () => answer(rows('s1')));
    expect(screen.queryByText('from s1')).toBeNull();
    expect(screen.queryByRole('tab', { name: 'SQL: test' })).toBeNull();
  });

  it('closes every open session when the app unmounts', async () => {
    const view = mount();
    await openFromTile('Endless Console');
    await screen.findByText('CONNECTED');
    await openFromTile('SQL Editor');
    await screen.findByText('CONNECTED');
    view.unmount();
    await waitFor(() => expect(closedSessions().sort()).toEqual(['s1', 's2']));
  });
});

describe('SQL Editor states', () => {
  it('filters a client connection sample locally and retains the filter on refresh', async () => {
    const table = { columns: ['ID', 'User'], rows: [[12, 'writer'], [34, 'reader']], truncated: false, scope: 'Visible sessions' };
    vi.mocked(sqlApi.administrationPage).mockResolvedValue({ sampledAt: '2026-12-06T10:00:00Z', table });
    render(<AdministrationContent session="active" page={{ id: 'client-connections', kind: 'table', label: 'Client Connections', group: 'Management' }} />);
    await screen.findByText('reader');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter rows' }), { target: { value: 'READ' } });
    expect(screen.queryByText('writer')).toBeNull();
    expect(screen.getByText('reader')).toBeTruthy();
    expect(sqlApi.administrationPage).toHaveBeenCalledTimes(1);
    vi.mocked(sqlApi.administrationPage).mockResolvedValueOnce({ sampledAt: '2026-12-06T10:01:00Z', table: { ...table, rows: [] } });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('No matching rows.');
  });

  it('ignores a late administration sample after changing sessions', async () => {
    let finish!: (sample: AdministrationSample) => void;
    vi.mocked(sqlApi.administrationPage).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const page = { id: 'status', label: 'Database status', group: 'Management', kind: 'metrics' } as const;
    const view = render(<AdministrationContent session="old" page={page} />);
    await waitFor(() => expect(sqlApi.administrationPage).toHaveBeenCalledWith('old', 'status', expect.anything()));
    view.rerender(<AdministrationContent session="new" page={page} />);
    await screen.findByText('server-one');
    await act(async () => finish({ sampledAt: '2026-12-05T00:00:00Z',
      metrics: [{ label: 'Hostname', value: 'old-host', restriction: '', unit: '' }] }));
    expect(screen.queryByText('old-host')).toBeNull();
    expect(screen.getByText('server-one')).toBeTruthy();
  });

  it('switches navigator tabs and administration views while retaining SQL and results', async () => {
    mount();
    await openFromTile('SQL Editor');
    await screen.findByText('CONNECTED');
    runInEditor('SELECT retained');
    await screen.findByText('from s1');
    const navigator = within(screen.getByRole('complementary', { name: 'SQL Editor navigator' }));
    expect(navigator.getByText('Schema browser unavailable')).toBeTruthy();
    const schemas = navigator.getByRole('tab', { name: 'Schemas' });
    schemas.focus();
    fireEvent.keyDown(schemas, { key: 'ArrowRight' });
    expect(navigator.getByRole('tab', { name: 'Administration' }).getAttribute('aria-selected')).toBe('true');
    const statusButton = await navigator.findByRole('button', { name: 'Server Status' });
    expect(navigator.queryByRole('button', { name: 'Startup / Shutdown' })).toBeNull();
    const dashboard = navigator.getByRole<HTMLButtonElement>('button', { name: /Dashboard.*Planned/ });
    expect(dashboard.disabled).toBe(true);
    expect(dashboard.querySelector('path')?.getAttribute('d')).not.toBe(statusButton.querySelector('path')?.getAttribute('d'));
    fireEvent.click(statusButton);
    expect(screen.getByRole('heading', { name: 'Server Status' })).toBeTruthy();
    await screen.findByText('server-one');
    vi.mocked(sqlApi.administrationPage).mockResolvedValueOnce({ sampledAt: '2026-12-06T10:01:00Z',
      metrics: [{ label: 'Uptime', value: 65, unit: 'seconds', restriction: '' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('65 seconds');
    expect(sqlApi.administrationPage).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('textbox', { name: 'SQL editor' })).toBeNull();
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });
    expect(sqlApi.execute).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(tab('Administration — Server Status'), { key: 'Home' });
    expect(editorText()).toBe('SELECT retained');
    expect(screen.getByText('from s1')).toBeTruthy();
    fireEvent.click(tab('Administration — Server Status'));
    fireEvent.click(screen.getByRole('button', { name: 'Close administration view' }));
    expect(document.activeElement).toBe(tab('Query 1'));
    expect(editorText()).toBe('SELECT retained');
    fireEvent.click(schemas);
    expect(navigator.getByText('Schema browser unavailable')).toBeTruthy();
    expect(sqlApi.closeSession).not.toHaveBeenCalled();
  });

  it('inserts reply SQL into the shown query with its own undo step, and not behind an administration page', async () => {
    new FakeAgentHost().install().script('codex', [[{ type: 'text.delta', turn: 't', text: '```sql\nSELECT 7;\n```' },
      { type: 'turn.completed', turn: 't', status: 'completed' }]]);
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    try {
      mount();
      await openFromTile('SQL Editor');
      await screen.findByText('CONNECTED');
      typeInEditor('SELECT 1;');
      fireEvent.click(rail().getByRole('button', { name: 'Agents' }));
      const message = await screen.findByLabelText('Message Codex');
      await waitFor(() => expect(message).toHaveProperty('disabled', false));
      fireEvent.change(message, { target: { value: 'Query' } });
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      const add = await screen.findByRole('button', { name: 'Add to Query 1 — SELECT 7;' });
      fireEvent.click(screen.getByRole('button', { name: 'New query' }));
      expect(add.title).toBe('Add to Query 2');
      typeInEditor('SELECT 2;');
      fireEvent.click(add);
      expect(editorText()).toBe('SELECT 2;\n\nSELECT 7;');
      expect(editorView().hasFocus).toBe(true);
      act(() => { undo(editorView()); });
      expect(editorText()).toBe('SELECT 2;');
      fireEvent.click(tab('Query 1'));
      expect(editorText()).toBe('SELECT 1;');

      fireEvent.click(screen.getByRole('tab', { name: 'Administration' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Server Status' }));
      expect(add).toHaveProperty('disabled', true);
      fireEvent.click(tab('Query 1'));
      expect(add).toHaveProperty('disabled', false);
      fireEvent.click(screen.getByRole('button', { name: 'More ways to insert this SQL' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open in a new tab' }));
      expect(tab('Query 3').getAttribute('aria-selected')).toBe('true');
      expect(editorText()).toBe('SELECT 7;');
      expect(sqlApi.execute).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('keeps one query height across query documents and SQL Editor tabs, and gives the console none', async () => {
    const heights = () => [...document.querySelectorAll<HTMLElement>('.sql-editor-pane')].map((pane) => pane.style.flexBasis);
    mount();
    await openFromTile('SQL Editor');
    await screen.findByText('CONNECTED');
    fireEvent.keyDown(screen.getByRole('separator', { name: 'Query and results height' }), { key: 'Home' });
    expect(heights()).toEqual(['120px']);
    fireEvent.click(screen.getByRole('button', { name: 'New query' }));
    expect(heights()).toEqual(['120px']);
    fireEvent.click(tab('Query 1'));
    expect(heights()).toEqual(['120px']);
    await openFromTile('SQL Editor');
    await waitFor(() => expect(screen.getAllByRole('tab', { name: /^SQL: test/ })).toHaveLength(2));
    expect(heights()).toEqual(['120px']);
    fireEvent.doubleClick(screen.getByRole('separator', { name: 'Query and results height' }));
    expect(heights()).toEqual(['']);
    fireEvent.click(screen.getAllByRole('tab', { name: /^SQL: test/ })[0]);
    expect(heights()).toEqual(['']);
    await openFromTile('Endless Console');
    await waitFor(() => expect(consoleInput()).toBeTruthy());
    expect(screen.queryByRole('separator', { name: 'Query and results height' })).toBeNull();
  });

  it('fits a single long grid to the results part, but not short results or several grids', async () => {
    const grid = (count: number) => ({ ...rows('s1'), rows: Array.from({ length: count }, (_, index) => [index]), returnedRows: count }) as SqlSingleResult;
    const command: SqlSingleResult = { type: 'command', affectedRows: 0, warningCount: 0, executionTimeMs: 1 };
    const fits = async (response: SqlExecutionResponse) => {
      vi.mocked(sqlApi.execute).mockResolvedValueOnce(response);
      const runs = vi.mocked(sqlApi.execute).mock.calls.length;
      runInEditor('SELECT 1');
      await waitFor(() => expect(vi.mocked(sqlApi.execute).mock.calls).toHaveLength(runs + 1));
      await waitFor(() => expect(runButton().disabled).toBe(false));
      return document.querySelector('.sql-editor-results > .notebook-content')!.classList.contains('fit-grid');
    };
    mount();
    await openFromTile('SQL Editor');
    await screen.findByText('CONNECTED');
    expect(await fits(grid(50))).toBe(true);
    expect(await fits(grid(3))).toBe(false);
    expect(await fits({ type: 'batch', results: [command, grid(50)], executionTimeMs: 1 })).toBe(true);
    expect(await fits({ type: 'batch', results: [grid(50), grid(50)], executionTimeMs: 1 })).toBe(false);
    expect(await fits({ type: 'error', error: { message: 'Failed', executionTimeMs: 1 }, partialResults: [grid(50)] })).toBe(true);
  });

  it('resizes the navigator using the keyboard within its bounds', async () => {
    mount();
    await openFromTile('SQL Editor');
    const separator = screen.getByRole('separator', { name: 'Navigator width' });
    fireEvent.keyDown(separator, { key: 'ArrowRight' });
    expect(separator.getAttribute('aria-valuenow')).toBe('270');
    fireEvent.keyDown(separator, { key: 'Home' });
    fireEvent.keyDown(separator, { key: 'ArrowLeft' });
    expect(separator.getAttribute('aria-valuenow')).toBe('180');
    fireEvent.keyDown(separator, { key: 'End' });
    fireEvent.keyDown(separator, { key: 'ArrowRight' });
    expect(separator.getAttribute('aria-valuenow')).toBe('480');
  });

  it('keeps the navigator out of Endless Console and adapts administration to the engine', async () => {
    vi.mocked(sqlApi.administrationCatalog).mockResolvedValue([{ id: 'roles', label: 'Roles and Privileges', group: 'Access', kind: 'metrics' }]);
    vi.mocked(sqlApi.listConnections).mockResolvedValue([profile({ type: 'postgresql' })]);
    mount();
    await openFromTile('Endless Console');
    await screen.findByText('CONNECTED');
    expect(screen.queryByRole('complementary', { name: 'SQL Editor navigator' })).toBeNull();
    await openFromTile('SQL Editor');
    fireEvent.click(tab('Administration'));
    expect(await screen.findByRole('button', { name: 'Roles and Privileges' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Server Status' })).toBeNull();
  });

  it('shows loading, then a query error, and lets the user correct and rerun', async () => {
    let fail!: (response: SqlExecutionResponse) => void;
    vi.mocked(sqlApi.execute).mockImplementationOnce(() => new Promise((resolve) => { fail = resolve; }));
    mount();
    await openFromTile('SQL Editor');
    await screen.findByText('Run a query to see its results here.');
    runInEditor('SELECT * FROM missing');
    expect(screen.getByRole('progressbar', { name: 'Query result loading' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Results' }).getAttribute('aria-busy')).toBe('true');
    expect(runButton().disabled).toBe(true);
    await act(async () => fail({ type: 'error', error: { message: 'Table does not exist', code: 1146, executionTimeMs: 1 } }));
    expect(screen.getByRole('alert').textContent).toContain('Table does not exist');
    expect(editorText()).toBe('SELECT * FROM missing');
    typeInEditor('SELECT 2');
    fireEvent.click(runButton());
    await screen.findByText('from s1');
    expect(sqlApi.execute).toHaveBeenLastCalledWith('s1', 'SELECT 2');
    expect(screen.queryByText('Table does not exist')).toBeNull();
  });
});

describe('Reducers', () => {
  const tabOf = (id: string, over: Partial<WorkspaceTab> = {}): WorkspaceTab => ({
    id: id as WorkspaceId, tool: 'sql-editor', connectionId: 'c1', connection: profile(), profileRemoved: false, ...over,
  });
  const execution = (id: string, status: SqlExecution['status'] = 'pending'): SqlExecution => ({ id, sql: 'SELECT 1', startedAt: '', status });

  it('workspace tabs: open, activate, close with neighbour selection, management and profile removal', () => {
    let state = initialWorkspaceTabsState;
    for (const id of ['a', 'b', 'c']) state = workspaceTabsReducer(state, { type: 'WORKSPACE_OPENED', tab: tabOf(id, id === 'c' ? { connectionId: 'c2' } : {}) });
    expect(state.activeId).toBe('c');
    expect(workspaceTabsReducer(state, { type: 'WORKSPACE_OPENED', tab: tabOf('a') })).toBe(state);
    state = workspaceTabsReducer(state, { type: 'WORKSPACE_ACTIVATED', id: 'b' as WorkspaceId });
    expect(workspaceTabsReducer(state, { type: 'WORKSPACE_ACTIVATED', id: 'missing' as WorkspaceId })).toBe(state);
    // Closing the shown tab shows its right neighbour; closing the last one shows its left one.
    expect(workspaceTabsReducer(state, { type: 'WORKSPACE_CLOSED', id: 'b' as WorkspaceId }).activeId).toBe('c');
    const lastClosed = workspaceTabsReducer({ ...state, activeId: 'c' as WorkspaceId }, { type: 'WORKSPACE_CLOSED', id: 'c' as WorkspaceId });
    expect(lastClosed.activeId).toBe('b');
    // Closing another tab keeps the shown one.
    expect(workspaceTabsReducer(state, { type: 'WORKSPACE_CLOSED', id: 'a' as WorkspaceId }).activeId).toBe('b');
    expect(workspaceTabsReducer(state, { type: 'WORKSPACE_CLOSED', id: 'missing' as WorkspaceId })).toBe(state);
    const management = workspaceTabsReducer(state, { type: 'MANAGEMENT_SHOWN' });
    expect(management.activeId).toBeNull();
    expect(management.tabs).toBe(state.tabs);
    let single = workspaceTabsReducer(initialWorkspaceTabsState, { type: 'WORKSPACE_OPENED', tab: tabOf('only') });
    single = workspaceTabsReducer(single, { type: 'WORKSPACE_CLOSED', id: 'only' as WorkspaceId });
    expect(single).toEqual(initialWorkspaceTabsState);
    const removed = workspaceTabsReducer(state, { type: 'PROFILE_REMOVED', connectionId: 'c1' });
    expect(removed.tabs.map((item) => item.profileRemoved)).toEqual([true, true, false]);
    expect(removed.tabs[2]).toBe(state.tabs[2]);
    expect(workspaceTabsReducer(removed, { type: 'PROFILE_REMOVED', connectionId: 'c1' })).toBe(removed);
  });

  it('tab labels name the tool and connection, numbering repeats', () => {
    const labels = tabLabels([tabOf('a'), tabOf('b', { tool: 'console' }), tabOf('c'), tabOf('d', { connection: profile({ name: 'other' }) })]);
    expect([...labels.values()]).toEqual(['SQL: test', 'Console: test', 'SQL: test (2)', 'SQL: other']);
  });

  it('workspace: notebooks append and clear the prompt; editors keep their text and the latest run', () => {
    const open = (kind: 'notebook' | 'editor') => {
      const opened = sqlWorkspaceReducer(initialSqlWorkspaceState(kind), { type: 'WORKSPACE_OPENED', connection: profile(), documents: [{ ...emptyDocument('d', 'Query 1', 'SELECT 1'), executions: [execution('a', 'success')] }] });
      return sqlWorkspaceReducer(opened, { type: 'EXECUTE_SQL_REQUEST', documentId: 'd', execution: execution('b') });
    };
    const notebook = activeDocument(open('notebook'));
    expect(notebook.executions.map((item) => item.id)).toEqual(['a', 'b']);
    expect(notebook.sql).toBe('');
    const editor = activeDocument(open('editor'));
    expect(editor.executions.map((item) => item.id)).toEqual(['b']);
    expect(editor.sql).toBe('SELECT 1');
  });

  it('workspace: documents open, switch and close, never losing a running query or the last document', () => {
    let state = sqlWorkspaceReducer(initialSqlWorkspaceState('editor'), { type: 'WORKSPACE_OPENED', connection: profile(), documents: [] });
    const first = state.activeDocumentId;
    state = sqlWorkspaceReducer(state, { type: 'DOCUMENT_OPENED', document: emptyDocument('q2', 'Query 2', 'SELECT 2') });
    expect(state.activeDocumentId).toBe('q2');
    state = sqlWorkspaceReducer(state, { type: 'SQL_INPUT_CHANGED', documentId: first, sql: 'SELECT 1' });
    expect(state.documents.map((document) => document.sql)).toEqual(['SELECT 1', 'SELECT 2']);
    state = sqlWorkspaceReducer(state, { type: 'EXECUTE_SQL_REQUEST', documentId: 'q2', execution: execution('run') });
    expect(isBusy(state)).toBe(true);
    expect(sqlWorkspaceReducer(state, { type: 'DOCUMENT_CLOSED', documentId: 'q2', replacement: emptyDocument('r', 'Query 3') })).toBe(state);
    state = sqlWorkspaceReducer(state, { type: 'EXECUTE_SQL_SUCCESS', documentId: 'q2', id: 'run', execution: execution('run', 'success') });
    state = sqlWorkspaceReducer(state, { type: 'DOCUMENT_CLOSED', documentId: 'q2', replacement: emptyDocument('r', 'Query 3') });
    expect(state.activeDocumentId).toBe(first);
    state = sqlWorkspaceReducer(state, { type: 'DOCUMENT_CLOSED', documentId: first, replacement: emptyDocument('r', 'Query 3') });
    expect(state.documents.map((document) => document.id)).toEqual(['r']);
    expect(state.activeDocumentId).toBe('r');
  });

  it('workspace: ignores a session for a connection it no longer shows, and tracks the default schema', () => {
    const opened = sqlWorkspaceReducer(initialSqlWorkspaceState('editor'), { type: 'WORKSPACE_OPENED', connection: profile({ id: 'c2', database: 'app' }), documents: [] });
    expect(opened.defaultSchema).toBe('app');
    expect(sqlWorkspaceReducer(opened, { type: 'SESSION_CREATE_SUCCESS', session: sessionFor('old', 'c1') })).toBe(opened);
    expect(sqlWorkspaceReducer(opened, { type: 'DEFAULT_SCHEMA_CHANGED', schema: 'sys' }).defaultSchema).toBe('sys');
  });

  it('connections: records use without touching other profiles', () => {
    const loaded = connectionsReducer(initialConnectionsState, { type: 'CONNECTIONS_LOAD_SUCCESS', connections: [profile(), profile({ id: 'c2' })], plugins });
    const used = connectionsReducer(loaded, { type: 'CONNECTION_USED', id: 'c2', at: 42 });
    expect(used.connections.map((item) => item.lastConnected)).toEqual([null, 42]);
    expect(used.connections[0]).toBe(loaded.connections[0]);
  });
});

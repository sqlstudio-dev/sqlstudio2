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

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { setMcpAccess as setMcpAccessAction } from '../src/actions/connectionsActions';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sqlApi } from '../src/api/sqlApi';
import { McpAccessDialog } from '../src/components/connections/McpAccessDialog';
import { ConnectionTile } from '../src/components/connections/ConnectionTile';
import { ConnectionsContext, type ConnectionsContextValue } from '../src/context/ConnectionsContext';
import { initialConnectionsState } from '../src/reducers/connectionsReducer';
import type { ConnectionProfile, McpAccessInput } from '../src/models/sql';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const profile: ConnectionProfile = {
  id: 'c1', name: 'prod', type: 'postgresql', host: 'db.internal', port: 5432, username: 'app', database: 'main',
  default: false, lastConnected: null, options: {}, mcpAccess: 'none', mcpLabel: '', mcpId: '',
};

const expected = { host: 'db.internal', port: 5432, username: 'app', database: 'main', tls: null, parameters: {} };

function renderDialog(connection: ConnectionProfile, setMcpAccess = vi.fn(), onClose = vi.fn()) {
  const value = { state: { ...initialConnectionsState, status: 'ready', connections: [connection] }, setMcpAccess } as unknown as ConnectionsContextValue;
  render(<ConnectionsContext.Provider value={value}><McpAccessDialog connectionId={connection.id} onClose={onClose} /></ConnectionsContext.Provider>);
  return setMcpAccess;
}

const inside = 'Assistant in this app';
const external = 'External AI assistants (MCP)';
const section = (name: string) => within(screen.getByRole('group', { name }));
const toggle = (name: string) => fireEvent.click(screen.getByRole('switch', { name }));
const userLabel = 'Database user (optional)';
const userField = (name: string) => section(name).getByLabelText<HTMLInputElement>(userLabel);
const changeUser = (name: string, value: string) => fireEvent.change(userField(name), { target: { value } });
const passwordField = (name: string) => section(name).getByLabelText<HTMLInputElement>('Password (optional)');
const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });

describe('read-only user help', () => {
  const name = 'How to create a read-only user';
  const trigger = (target = inside) => section(target).getByRole('button', { name });

  it.each(['postgres', 'postgresql', 'mysql', 'MariaDB', 'sqlite', 'duckdb', 'other'])('checks support for %s', type => {
    renderDialog({ ...profile, type });
    expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByLabelText(userLabel)).toBeNull();
    toggle(inside);
    toggle(external);
    if (['sqlite', 'duckdb', 'other'].includes(type)) {
      expect(screen.queryByRole('button', { name })).toBeNull();
      expect(screen.queryByLabelText(userLabel)).toBeNull();
      return;
    }
    for (const target of [inside, external]) {
      const field = userField(target);
      expect(field.autocomplete).toBe('off');
      expect(field.maxLength).toBe(128);
      expect(field.value).toBe('');
      expect(document.getElementById(field.getAttribute('aria-describedby')!)?.textContent).toContain('connection’s user (app)');
      expect(field.compareDocumentPosition(passwordField(target)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(trigger().title).toBe(name);
    fireEvent.click(trigger());
    expect(screen.getByLabelText('Read-only user SQL').textContent).toContain(type.startsWith('postgres') ? 'CREATE ROLE' : 'CREATE USER');
  });

  it.each([['Escape', inside], ['outside', external], ['Close', inside]])('dismisses only help with %s and restores focus to %s', (action, target) => {
    const close = vi.fn();
    const update = renderDialog(profile, vi.fn(), close);
    toggle(inside);
    toggle(external);
    fireEvent.input(passwordField(inside), { target: { value: 'keep me' } });
    const button = trigger(target);
    fireEvent.click(button);
    const help = screen.getByRole('dialog', { name });
    expect(help.closest('form')).toBeNull();
    expect(help.querySelector('bdi')?.textContent).toBe('app');
    expect(help.textContent).toContain('enter ai_reader and its password in AI agent access');
    expect(help.textContent).toContain('Your own work keeps using the connection’s user');
    if (action === 'Escape') fireEvent.keyDown(document, { key: 'Escape' });
    else if (action === 'outside') {
      const backdrop = help.parentElement!;
      expect(fireEvent.mouseDown(help)).toBe(true);
      expect(fireEvent.mouseDown(backdrop)).toBe(false);
    } else fireEvent.click(within(help).getByRole('button', { name: 'Close' }));
    expect(help.isConnected).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(passwordField(inside).value).toBe('keep me');
    expect(document.activeElement).toBe(button);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(close).toHaveBeenCalledOnce();
  });

  it('copies the displayed script, reports failures and generates a new password only on reopening', async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      const update = renderDialog(profile);
      toggle(inside);
      fireEvent.click(trigger());
      const script = () => screen.getByLabelText('Read-only user SQL').textContent;
      const first = script();
      toggle(external); // Re-render AccessForm while the help window is open.
      expect(script()).toBe(first);
      const copy = screen.getByRole('button', { name: 'Copy' });
      fireEvent.click(copy);
      await screen.findByText('Could not copy the script.');
      fireEvent.click(copy);
      await screen.findByText('Copied');
      expect(writeText).toHaveBeenLastCalledWith(first);
      expect(script()).toBe(first);
      expect(update).not.toHaveBeenCalled();
      fireEvent.keyDown(document, { key: 'Escape' });
      fireEvent.click(trigger());
      expect(script()).not.toBe(first);
      expect(screen.queryByText('Copied')).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('AI agent access dialog', () => {
  it('lets the user revoke a legacy external grant without changing the app switch', async () => {
    const update = renderDialog({ ...profile, mcpAccess: 'write', mcpId: 'a'.repeat(16) }, vi.fn().mockResolvedValue(profile));
    expect(screen.getByRole('switch', { name: external, checked: true })).toBeTruthy();
    expect(save().disabled).toBe(true);
    toggle(external);
    fireEvent.click(save());
    expect((await screen.findByRole('status')).textContent).toBe('Sharing is off.');
    expect(update).toHaveBeenCalledWith('c1', { target: 'mcp', access: 'none' });
    expect(screen.getByRole('switch', { name: inside, checked: false })).toBeTruthy();
    expect(save().disabled).toBe(true);
  });

  it('keeps passwords and success messages separate and clears each submitted password', async () => {
    const update = renderDialog(profile, vi.fn().mockResolvedValue({ ...profile, mcpLabel: 'Reports' }));
    expect(screen.getByRole('dialog', { name: 'AI agent access' }).textContent).toContain('SQL Editor and Endless Console');
    expect(screen.getAllByRole('button', { name: 'Save' })).toHaveLength(1);
    expect(save().disabled).toBe(true);
    toggle(inside);
    toggle(external);
    expect(save().disabled).toBe(false);
    fireEvent.input(passwordField(inside), { target: { value: 'inside-only' } });
    fireEvent.input(passwordField(external), { target: { value: 'outside-only' } });
    fireEvent.change(screen.getByLabelText('Client-visible label'), { target: { value: 'Reports' } });
    fireEvent.click(save());
    expect((await section(inside).findByRole('status')).textContent).toContain('Open the Agents panel');
    expect(update).toHaveBeenCalledWith('c1', { target: 'assistant', access: 'read', password: 'inside-only', expected });
    expect(passwordField(inside).value).toBe('');
    expect((await section(external).findByRole('status')).textContent).toContain('Paste the client configuration');
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'mcp', access: 'read', password: 'outside-only', label: 'Reports', expected });
    expect(passwordField(external).value).toBe('');
    expect(save().disabled).toBe(true);
    expect(screen.getAllByRole('status')).toHaveLength(2);
    expect(screen.queryByRole('note')).toBeNull();
    fireEvent.click(save());
    expect(update).toHaveBeenCalledTimes(2);
  });

  it('submits only the edited grant through the shared form on Enter', async () => {
    const update = renderDialog({ ...profile, assistantAccess: 'read', mcpAccess: 'read' }, vi.fn().mockResolvedValue(profile));
    const input = passwordField(inside);
    fireEvent.input(input, { target: { value: 'new' } });
    expect(input.form).toBe(save().form);
    expect(passwordField(external).form).toBe(input.form);
    expect(screen.getByLabelText<HTMLInputElement>('Client-visible label').form).toBe(input.form);
    expect(save().type).toBe('submit');
    // jsdom does not perform the browser's implicit submission on Enter.
    if (fireEvent.keyDown(input, { key: 'Enter' })) fireEvent.submit(input.form!);
    await section(inside).findByRole('status');
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('c1', { target: 'assistant', access: 'read', password: 'new', expected });
  });

  it('finishes revoking external access before attempting a grant that fails', async () => {
    let finish!: (value: ConnectionProfile) => void;
    const pending = new Promise<ConnectionProfile>(resolve => { finish = resolve; });
    const update = renderDialog({ ...profile, mcpAccess: 'read' },
      vi.fn().mockReturnValueOnce(pending).mockRejectedValueOnce(new Error('Grant failed')));
    toggle(inside);
    toggle(external);
    fireEvent.click(save());
    expect(save().disabled).toBe(true);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('c1', { target: 'mcp', access: 'none' });
    finish(profile);
    expect((await section(inside).findByRole('alert')).textContent).toContain('Grant failed');
    expect(section(external).getByRole('status').textContent).toBe('Sharing is off.');
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'assistant', access: 'read', expected });
    expect(save().disabled).toBe(false);
  });

  it.each([true, false])('after unmount only finishes revokes (external revoke: %s)', async revoke => {
    let finish!: (value: ConnectionProfile) => void;
    const pending = new Promise<ConnectionProfile>(resolve => { finish = resolve; });
    const update = renderDialog({ ...profile, assistantAccess: 'read', mcpAccess: revoke ? 'read' : 'none' },
      vi.fn().mockReturnValueOnce(pending).mockResolvedValue(profile));
    toggle(inside);
    toggle(external);
    if (!revoke) fireEvent.input(passwordField(external), { target: { value: 'private' } });
    fireEvent.click(save());
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('c1', { target: 'assistant', access: 'none' });
    cleanup();
    await act(async () => { finish(profile); });
    expect(update).toHaveBeenCalledTimes(revoke ? 2 : 1);
    if (revoke) expect(update).toHaveBeenLastCalledWith('c1', { target: 'mcp', access: 'none' });
  });

  it.each([true, false])('restores lost Save focus without overriding moved focus (moved: %s)', async moved => {
    let finish!: (value: ConnectionProfile) => void;
    const pending = new Promise<ConnectionProfile>(resolve => { finish = resolve; });
    renderDialog(profile, vi.fn().mockReturnValue(pending));
    toggle(inside);
    const button = save();
    button.focus();
    fireEvent.click(button);
    const headerClose = screen.getByRole('button', { name: 'Close dialog' });
    if (moved) headerClose.focus();
    else button.blur(); // jsdom can keep focus on a disabled button.
    finish(profile);
    await screen.findByRole('status');
    expect(document.activeElement).toBe(moved ? headerClose : screen.getByRole('button', { name: 'Close' }));
  });

  it('skips a failed label and password change when saving assistant access', async () => {
    const update = renderDialog({ ...profile, mcpAccess: 'read', mcpLabel: 'Old' },
      vi.fn().mockRejectedValueOnce(new Error('Keychain failed')).mockResolvedValue({ ...profile, mcpLabel: 'New' }));
    fireEvent.change(screen.getByLabelText('Client-visible label'), { target: { value: 'New' } });
    fireEvent.input(passwordField(external), { target: { value: 'first' } });
    fireEvent.click(save());
    await section(external).findByRole('alert');
    expect(save().disabled).toBe(true);
    toggle(inside);
    fireEvent.click(save());
    await section(inside).findByRole('status');
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'assistant', access: 'read', expected });
    expect(section(external).getByRole('alert').textContent).toContain('Save skips this section');
    fireEvent.input(passwordField(external), { target: { value: 'retry' } });
    expect(section(external).getByRole('alert').textContent).not.toContain('Password cleared');
    fireEvent.click(save());
    await section(external).findByRole('status');
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'mcp', access: 'read', label: 'New', password: 'retry', expected });
  });

  it('revokes external access without retrying a failed first assistant grant until toggled off and on', async () => {
    const update = renderDialog({ ...profile, mcpAccess: 'read' },
      vi.fn().mockRejectedValueOnce(new Error('Keychain failed')).mockResolvedValue(profile));
    toggle(inside);
    fireEvent.input(passwordField(inside), { target: { value: 'first' } });
    fireEvent.click(save());
    await section(inside).findByRole('alert');
    toggle(external);
    fireEvent.click(save());
    await section(external).findByRole('status');
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'mcp', access: 'none' });
    expect(save().disabled).toBe(true);
    toggle(inside);
    toggle(inside);
    fireEvent.click(save());
    await section(inside).findByRole('status');
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'assistant', access: 'read', expected });
  });

  it('continues after a password-only failure and retries only the failed section', async () => {
    const update = renderDialog({ ...profile, assistantAccess: 'read' },
      vi.fn().mockRejectedValueOnce(new Error('Keychain failed')).mockResolvedValue(profile));
    toggle(external);
    fireEvent.input(passwordField(inside), { target: { value: 'first' } });
    fireEvent.input(passwordField(external), { target: { value: 'second' } });
    fireEvent.click(save());
    await section(external).findByRole('status');
    expect(section(inside).getByRole('alert').textContent).toContain('Password cleared');
    expect(passwordField(inside).value).toBe('');
    expect(passwordField(external).value).toBe('');
    expect(save().disabled).toBe(true);
    fireEvent.input(passwordField(external), { target: { value: 'updated' } });
    fireEvent.click(save());
    await section(external).findByRole('status');
    expect(update).toHaveBeenCalledTimes(3);
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'mcp', access: 'read', label: '', password: 'updated', expected });
    expect(section(inside).getByRole('alert').textContent).toContain('Password cleared');
    fireEvent.input(passwordField(inside), { target: { value: 'retry' } });
    fireEvent.click(save());
    await section(inside).findByRole('status');
    expect(update).toHaveBeenCalledTimes(4);
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'assistant', access: 'read', password: 'retry', expected });
    expect(screen.getAllByRole('status')).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(save().disabled).toBe(true);
  });

  it.each(['postgresql', 'sqlite'])('warns only for passwordless server grants (%s)', async type => {
    renderDialog({ ...profile, type }, vi.fn().mockResolvedValue(profile));
    toggle(inside);
    fireEvent.click(save());
    await screen.findByRole('status');
    expect(Boolean(screen.queryByText(/Saved without a password/))).toBe(type === 'postgresql');
  });

  const savedHint = 'A password is saved in the system keychain. Leave this empty to keep it.';
  const shared: ConnectionProfile = { ...profile, assistantAccess: 'read', assistantPasswordSaved: true,
    mcpAccess: 'read', mcpLabel: 'Old', mcpPasswordSaved: true };
  const dots = (name: string) => section(name).queryByText('••••••••');
  const rename = (label: string) => fireEvent.change(screen.getByLabelText('Client-visible label'), { target: { value: label } });

  it('restores a saved login when an edit is undone and keeps the sections independent', async () => {
    const saved = { ...shared, assistantUsername: 'app_reader', mcpUsername: 'client_reader' };
    const update = renderDialog(saved, vi.fn().mockResolvedValue({ ...saved, mcpLabel: 'New' }));
    expect(userField(inside).value).toBe('app_reader');
    expect(userField(external).value).toBe('client_reader');
    changeUser(external, 'other');
    expect(save().disabled).toBe(false);
    expect(dots(inside)).toBeTruthy();
    expect(dots(external)).toBeNull();
    expect(section(external).getByText(/Enter the password for this database user/)).toBeTruthy();
    changeUser(external, ' client_reader ');
    expect(dots(external)).toBeTruthy();
    expect(save().disabled).toBe(true);
    rename('New');
    fireEvent.click(save());
    await section(external).findByRole('status');
    expect(update.mock.calls).toEqual([['c1', { target: 'mcp', access: 'read', label: 'New', username: 'client_reader',
      keepPassword: true, expected }]]);
  });

  it('saves different logins, dropping a password only for the user changed without a replacement', async () => {
    const saved = { ...shared, mcpUsername: 'previous' };
    const updated = { ...shared, assistantUsername: 'reader', mcpUsername: 'reports', mcpPasswordSaved: false };
    const update = renderDialog(saved, vi.fn().mockResolvedValue(updated));
    changeUser(inside, ' reader ');
    changeUser(external, 'reports');
    fireEvent.input(passwordField(inside), { target: { value: 'replacement' } });
    fireEvent.click(save());
    await section(external).findByRole('status');
    expect(update.mock.calls).toEqual([
      ['c1', { target: 'assistant', access: 'read', username: 'reader', password: 'replacement', expected }],
      ['c1', { target: 'mcp', access: 'read', label: 'Old', username: 'reports', keepPassword: false, expected }],
    ]);
    expect(userField(inside).value).toBe('reader');
    expect(dots(inside)).toBeTruthy();
    expect(dots(external)).toBeNull();
    expect(save().disabled).toBe(true);
    changeUser(inside, '');
    fireEvent.click(save());
    await waitFor(() => expect(update).toHaveBeenLastCalledWith('c1', {
      target: 'assistant', access: 'read', username: '', keepPassword: false, expected,
    }));
  });

  it('can keep a password when entering the current connection user explicitly', async () => {
    const update = renderDialog(shared, vi.fn().mockResolvedValue({ ...shared, assistantUsername: 'app' }));
    changeUser(inside, 'app');
    expect(dots(inside)).toBeTruthy();
    fireEvent.click(save());
    await section(inside).findByRole('status');
    expect(update).toHaveBeenCalledWith('c1', { target: 'assistant', access: 'read', username: 'app', keepPassword: true, expected });
  });

  it.each(['assistant', 'mcp'] as const)('sends the %s user separately from the expected endpoint', async target => {
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(profile));
    const input = { access: 'read', username: 'reader', expected, keepPassword: false } as const;
    await sqlApi.setMcpAccess('c1', { target, ...input });
    expect(String(fetched.mock.calls[0][0])).toMatch(new RegExp('/api/connections/c1/' + target + '$'));
    expect(JSON.parse(String(fetched.mock.calls[0][1]?.body))).toEqual(input);
  });

  it('shows a saved password as dots that are never a value and describes it in words', () => {
    renderDialog({ ...shared, mcpPasswordSaved: undefined });
    const input = passwordField(inside);
    expect(input.value).toBe('');
    expect(input.placeholder).toBe('');
    expect(dots(inside)?.getAttribute('aria-hidden')).toBe('true');
    expect(document.getElementById(input.getAttribute('aria-describedby')!)?.textContent).toBe(savedHint);
    expect(dots(external)).toBeNull();
    expect(section(external).queryByText(savedHint)).toBeNull();
    expect(screen.queryByText(/Enter the password again/)).toBeNull();
    expect(save().disabled).toBe(true);
    fireEvent.input(input, { target: { value: 'x' } });
    expect(dots(inside)).toBeNull();
    expect(section(inside).queryByText(savedHint)).toBeNull();
    fireEvent.input(input, { target: { value: '' } });
    expect(dots(inside)).toBeTruthy();
    expect(save().disabled).toBe(true);
  });

  it('keeps the saved password on a label change and never sends the dots', async () => {
    const update = renderDialog(shared, vi.fn().mockResolvedValue({ ...shared, mcpLabel: 'New' }));
    rename('New');
    fireEvent.click(save());
    await section(external).findByRole('status');
    expect(update.mock.calls).toEqual([['c1', { target: 'mcp', access: 'read', label: 'New', keepPassword: true, expected }]]);
    expect(JSON.stringify(update.mock.calls)).not.toContain('•');
    expect(screen.queryByRole('note')).toBeNull();
    expect(dots(external)).toBeTruthy();
  });

  it('asks to keep the password of an older grant and shows it once the backend confirms it', async () => {
    const update = renderDialog({ ...shared, mcpPasswordSaved: undefined }, vi.fn().mockResolvedValue({ ...shared, mcpLabel: 'New' }));
    rename('New');
    fireEvent.click(save());
    await section(external).findByRole('status');
    expect(update).toHaveBeenCalledWith('c1', { target: 'mcp', access: 'read', label: 'New', keepPassword: true, expected });
    expect(dots(external)).toBeTruthy();
  });

  it('replaces a saved password without asking to keep it', async () => {
    const update = renderDialog(shared, vi.fn().mockResolvedValue(shared));
    fireEvent.input(passwordField(inside), { target: { value: 'new' } });
    fireEvent.click(save());
    await section(inside).findByRole('status');
    expect(update.mock.calls).toEqual([['c1', { target: 'assistant', access: 'read', password: 'new', expected }]]);
    expect(dots(inside)).toBeTruthy();
  });

  it('drops the saved password after switching off and on, whether or not the revoke was saved', async () => {
    const update = renderDialog(shared, vi.fn()
      .mockResolvedValueOnce({ ...shared, assistantPasswordSaved: false })
      .mockResolvedValueOnce({ ...shared, assistantPasswordSaved: false, mcpAccess: 'none', mcpLabel: '', mcpPasswordSaved: false })
      .mockResolvedValue({ ...shared, assistantPasswordSaved: false, mcpPasswordSaved: false }));
    toggle(inside);
    toggle(inside);
    expect(dots(inside)).toBeNull();
    expect(section(inside).getByText(/Saving removes the saved password/)).toBeTruthy();
    fireEvent.click(save());
    await section(inside).findByRole('status');
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'assistant', access: 'read', keepPassword: false, expected });
    expect(section(inside).getByRole('note').textContent).toContain('Saved without a password');
    toggle(external);
    fireEvent.click(save());
    await section(external).findByRole('status');
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'mcp', access: 'none' });
    toggle(external);
    expect(dots(external)).toBeNull();
    fireEvent.click(save());
    await waitFor(() => expect(update).toHaveBeenCalledTimes(3));
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'mcp', access: 'read', label: '', expected });
  });

  it('does not fall back to the saved password after a failed replacement', async () => {
    const update = renderDialog(shared, vi.fn().mockRejectedValueOnce(new Error('Keychain failed')).mockResolvedValue(shared));
    rename('New');
    fireEvent.input(passwordField(external), { target: { value: 'new' } });
    fireEvent.click(save());
    const alert = await section(external).findByRole('alert');
    expect(alert.textContent).toContain('To keep the saved password, reopen this dialog.');
    expect(dots(external)).toBeNull();
    expect(section(external).queryByText(savedHint)).toBeNull();
    expect(save().disabled).toBe(true);
    fireEvent.click(save());
    expect(update).toHaveBeenCalledTimes(1);
    toggle(external);
    toggle(external);
    fireEvent.click(save());
    await section(external).findByRole('status');
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'mcp', access: 'read', label: 'New', keepPassword: false, expected });
  });

  it('can retry keeping the password after the keychain could not be read', async () => {
    const update = renderDialog(shared, vi.fn().mockRejectedValueOnce(new Error('Could not read')).mockResolvedValue(shared));
    rename('New');
    fireEvent.click(save());
    expect((await section(external).findByRole('alert')).textContent).toBe('Could not read');
    expect(dots(external)).toBeTruthy();
    fireEvent.click(save());
    await section(external).findByRole('status');
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'mcp', access: 'read', label: 'New', keepPassword: true, expected });
  });

  it('copies just the client configuration, independent of the password and label inputs', async () => {
    const config = { mcpServers: { 'sqlstudio2-reports-0123456789ab': { command: '/bin/python', args: ['-I', '/app/mcp_server.py'],
      env: { ENDLESS_MCP_KEY: 'ab'.repeat(32), ENDLESS_DATA_DIR: '/data' } } } };
    const read = vi.spyOn(sqlApi, 'createMcpClientConfig').mockResolvedValue(config);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      renderDialog(shared);
      fireEvent.input(section(external).getByLabelText('Password (optional)'), { target: { value: 'private' } });
      fireEvent.click(screen.getByRole('button', { name: 'Copy client configuration' }));
      await screen.findByText('Copied');
      expect(read).toHaveBeenCalledWith('c1');
      expect(writeText).toHaveBeenCalledWith(JSON.stringify(config, null, 2));
    } finally { vi.unstubAllGlobals(); }
  });

  const copyButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Copy client configuration' });
  const emptyConfig = { mcpServers: {} };

  it('offers the client configuration only while the connection store has external access on, and says why not', async () => {
    // The store answers a save, and can also change without this dialog.
    let publish!: (connection: ConnectionProfile) => void;
    const Stateful = () => {
      const [connection, setConnection] = useState<ConnectionProfile>({ ...profile, assistantAccess: 'read' });
      publish = setConnection;
      const setMcpAccess = async (_: string, input: McpAccessInput) => {
        const updated: ConnectionProfile = input.access === 'read'
          ? { ...connection, mcpAccess: 'read', mcpLabel: 'Reports', mcpId: 'a'.repeat(16) }
          : { ...connection, mcpAccess: 'none', mcpLabel: '', mcpId: '' };
        setConnection(updated);
        return updated;
      };
      const value = { state: { ...initialConnectionsState, status: 'ready', connections: [connection] }, setMcpAccess } as unknown as ConnectionsContextValue;
      return <ConnectionsContext.Provider value={value}><McpAccessDialog connectionId="c1" onClose={vi.fn()} /></ConnectionsContext.Provider>;
    };
    vi.spyOn(sqlApi, 'createMcpClientConfig').mockResolvedValue(emptyConfig);
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    try {
      render(<Stateful />);
      const note = () => document.getElementById(copyButton().getAttribute('aria-describedby')!)!.textContent;
      const reason = 'To copy a configuration, turn on external access and save.';
      expect(copyButton().disabled).toBe(true);
      expect(note()).toContain('Each copy is separate and works only for this connection. Turning access off and saving ends all copies.');
      expect(note()).toContain(reason);
      toggle(external);
      expect(copyButton().disabled).toBe(true); // not saved yet
      const label = screen.getByLabelText('Client-visible label');
      expect(document.getElementById(label.getAttribute('aria-describedby')!)!.textContent).toContain('does not limit who has access');
      fireEvent.click(save());
      await section(external).findByText(/External access saved/);
      expect(copyButton().disabled).toBe(false);
      expect(note()).not.toContain(reason);
      fireEvent.click(copyButton());
      await screen.findByText('Copied');
      toggle(external);
      expect(copyButton().disabled).toBe(false); // still shared until saved
      fireEvent.click(save());
      await section(external).findByText('Sharing is off.');
      expect(copyButton().disabled).toBe(true);
      expect(note()).toContain(reason);
      expect(screen.queryByText('Copied')).toBeNull();
      act(() => publish({ ...profile, mcpAccess: 'read', mcpId: 'b'.repeat(16) }));
      expect(copyButton().disabled).toBe(false);
      expect(screen.queryByText('Copied')).toBeNull(); // that copy ended with the earlier grant
      act(() => publish(profile));
      expect(copyButton().disabled).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });

  it('creates one key for a double click and another for a later press', async () => {
    let finish!: (value: typeof emptyConfig) => void;
    const create = vi.spyOn(sqlApi, 'createMcpClientConfig')
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue(emptyConfig);
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    try {
      renderDialog(shared);
      fireEvent.click(copyButton(), { detail: 1 });
      fireEvent.click(copyButton(), { detail: 1 }); // the first is still pending
      expect(create).toHaveBeenCalledTimes(1);
      await act(async () => { finish(emptyConfig); });
      expect(screen.getByText('Copied')).toBeTruthy();
      fireEvent.click(copyButton(), { detail: 2 }); // the rest of a double click after a quick answer
      expect(create).toHaveBeenCalledTimes(1);
      await act(async () => { fireEvent.click(copyButton()); });
      expect(create).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it('leaves the clipboard alone when the dialog closes before the configuration arrives', async () => {
    let finish!: (value: typeof emptyConfig) => void;
    vi.spyOn(sqlApi, 'createMcpClientConfig').mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      renderDialog(shared);
      fireEvent.click(copyButton());
      cleanup();
      await act(async () => { finish(emptyConfig); });
      expect(writeText).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('shows why the backend refused a configuration and allows another try', async () => {
    const create = vi.spyOn(sqlApi, 'createMcpClientConfig').mockRejectedValue(new Error('External access is off.'));
    renderDialog(shared);
    fireEvent.click(copyButton());
    expect((await section(external).findByRole('alert')).textContent).toBe('External access is off.');
    expect(screen.queryByText('Copied')).toBeNull();
    await act(async () => { fireEvent.click(copyButton()); });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('requests the configuration of the given connection', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"mcpServers":{}}', { headers: { 'Content-Type': 'application/json' } }));
    await sqlApi.createMcpClientConfig('a b');
    expect(String(fetched.mock.calls[0][0])).toMatch(/\/api\/connections\/a%20b\/mcp\/client-config$/);
    expect(fetched.mock.calls[0][1]?.method).toBe('POST');
  });

  it('clears a failed password and can still revoke with only the access level', async () => {
    const update = renderDialog({ ...profile, mcpAccess: 'read', mcpLabel: 'Analytics', mcpId: 'a'.repeat(16) },
      vi.fn().mockRejectedValueOnce(new Error('No usable system keychain was found.')).mockResolvedValue(profile));
    expect(save().disabled).toBe(true);
    const password = screen.getByLabelText<HTMLInputElement>('Password (optional)');
    fireEvent.input(password, { target: { value: 'pw' } });
    fireEvent.click(save());
    expect((await screen.findByRole('alert')).textContent).toContain('No usable system keychain');
    expect(password.value).toBe('');
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'mcp', label: 'Analytics', access: 'read', password: 'pw', expected });
    toggle(external);
    fireEvent.click(save());
    await waitFor(() => expect(update).toHaveBeenLastCalledWith('c1', { target: 'mcp', access: 'none' }));
  });

  it('shows the endpoint and keeps sending the endpoint it opened with after a 409 and a refresh', async () => {
    const setMcpAccess = vi.fn().mockRejectedValue(new Error('The connection changed; reopen the dialog.'));
    const value = (connection: ConnectionProfile) => ({
      state: { ...initialConnectionsState, status: 'ready', connections: [connection] }, setMcpAccess }) as unknown as ConnectionsContextValue;
    const tree = (connection: ConnectionProfile) => <ConnectionsContext.Provider value={value(connection)}>
      <McpAccessDialog connectionId="c1" onClose={vi.fn()} /></ConnectionsContext.Provider>;
    const { rerender } = render(tree(profile));
    expect(screen.getByLabelText('Shared endpoint').textContent).toContain('db.internal:5432 as app (database main)');
    toggle(inside);
    fireEvent.click(save());
    expect((await screen.findByRole('alert')).textContent).toContain('reopen the dialog');
    rerender(tree({ ...profile, host: 'primary.internal' })); // the refresh after the 409 delivers the changed profile
    fireEvent.click(save());
    await waitFor(() => expect(setMcpAccess).toHaveBeenCalledTimes(2));
    expect(setMcpAccess).toHaveBeenLastCalledWith('c1', { target: 'assistant', access: 'read', expected });
    expect(screen.getByLabelText('Shared endpoint').textContent).toContain('db.internal:5432');
  });

  it('refreshes the connection after a failed grant so the badge matches the backend', async () => {
    const shared = { ...profile, mcpAccess: 'read' as const, mcpLabel: 'x', mcpId: 'a'.repeat(16) };
    vi.spyOn(sqlApi, 'setMcpAccess').mockRejectedValue(new Error('No usable system keychain'));
    vi.spyOn(sqlApi, 'listConnections').mockResolvedValue([profile]);
    const dispatch = vi.fn();
    await expect(setMcpAccessAction(shared.id, { target: 'assistant', access: 'read', expected }, dispatch)).rejects.toThrow('keychain');
    expect(dispatch).toHaveBeenCalledWith({ type: 'CONNECTION_UPDATED', connection: profile });
  });

  it('adds the sharing status to the accessible description of the tile', () => {
    const { rerender } = render(<ConnectionTile connection={profile} onOpen={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Open prod' }).getAttribute('aria-description')).toBeNull();
    rerender(<ConnectionTile connection={{ ...profile, mcpAccess: 'read' }} onOpen={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Open prod' }).getAttribute('aria-description')).toBe('Shared with external AI assistants (MCP)');
  });

  it('marks only shared connections with the AI badge', () => {
    const { rerender } = render(<ConnectionTile connection={profile} onOpen={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.queryByLabelText(/Shared with/)).toBeNull();
    rerender(<ConnectionTile connection={{ ...profile, mcpAccess: 'read' }} onOpen={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.getByLabelText('Shared with external AI assistants (MCP)').textContent).toBe('AI');
    rerender(<ConnectionTile connection={{ ...profile, assistantAccess: 'read', mcpAccess: 'read' }} onOpen={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.getByLabelText(/assistant in this app and external AI assistants/)).toBeTruthy();
  });
});

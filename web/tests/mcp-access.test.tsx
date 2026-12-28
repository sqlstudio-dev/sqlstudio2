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

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { setMcpAccess as setMcpAccessAction } from '../src/actions/connectionsActions';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sqlApi } from '../src/api/sqlApi';
import { McpAccessDialog } from '../src/components/connections/McpAccessDialog';
import { ConnectionTile } from '../src/components/connections/ConnectionTile';
import { ConnectionsContext, type ConnectionsContextValue } from '../src/context/ConnectionsContext';
import { initialConnectionsState } from '../src/reducers/connectionsReducer';
import type { ConnectionProfile } from '../src/models/sql';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const profile: ConnectionProfile = {
  id: 'c1', name: 'prod', type: 'postgresql', host: 'db.internal', port: 5432, username: 'app', database: 'main',
  default: false, lastConnected: null, options: {}, mcpAccess: 'none', mcpLabel: '', mcpId: '',
};

const expected = { host: 'db.internal', port: 5432, username: 'app', database: 'main', tls: null, parameters: {} };

function renderDialog(connection: ConnectionProfile, setMcpAccess = vi.fn()) {
  const value = { state: { ...initialConnectionsState, status: 'ready', connections: [connection] }, setMcpAccess } as unknown as ConnectionsContextValue;
  render(<ConnectionsContext.Provider value={value}><McpAccessDialog connectionId={connection.id} onClose={vi.fn()} /></ConnectionsContext.Provider>);
  return setMcpAccess;
}

const inside = 'Assistant in this app';
const external = 'External AI assistants (MCP)';
const section = (name: string) => within(screen.getByRole('form', { name }));
const toggle = (name: string) => fireEvent.click(screen.getByRole('switch', { name }));
const save = (name: string) => section(name).getByRole<HTMLButtonElement>('button', { name: 'Save' });

describe('AI agent access dialog', () => {
  it('lets the user revoke a legacy external grant without changing the app switch', async () => {
    const update = renderDialog({ ...profile, mcpAccess: 'write', mcpId: 'a'.repeat(16) }, vi.fn().mockResolvedValue(profile));
    expect(screen.getByRole('switch', { name: external, checked: true })).toBeTruthy();
    expect(save(external).disabled).toBe(true);
    toggle(external);
    fireEvent.click(save(external));
    expect((await screen.findByRole('status')).textContent).toBe('Sharing is off.');
    expect(update).toHaveBeenCalledWith('c1', { target: 'mcp', access: 'none' });
    expect(screen.getByRole('switch', { name: inside, checked: false })).toBeTruthy();
    expect(save(external).disabled).toBe(true);
  });

  it('keeps passwords and success messages separate and clears each submitted password', async () => {
    const update = renderDialog(profile, vi.fn().mockResolvedValue({ ...profile, mcpLabel: 'Reports' }));
    expect(screen.getByRole('dialog', { name: 'AI agent access' }).textContent).toContain('SQL Editor and Endless Console');
    for (const name of [inside, external]) {
      expect(save(name).disabled).toBe(true);
      toggle(name);
      expect(save(name).disabled).toBe(false);
    }
    const password = (name: string) => section(name).getByLabelText<HTMLInputElement>('Password (optional)');
    fireEvent.input(password(inside), { target: { value: 'inside-only' } });
    fireEvent.input(password(external), { target: { value: 'outside-only' } });
    fireEvent.change(screen.getByLabelText('Client-visible label'), { target: { value: 'Reports' } });
    fireEvent.click(save(inside));
    expect((await section(inside).findByRole('status')).textContent).toContain('Open the Agents panel');
    expect(update).toHaveBeenCalledWith('c1', { target: 'assistant', access: 'read', password: 'inside-only', expected });
    expect(password(inside).value).toBe('');
    expect(password(external).value).toBe('outside-only');
    fireEvent.click(save(external));
    expect((await section(external).findByRole('status')).textContent).toContain('Paste the client configuration');
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'mcp', access: 'read', password: 'outside-only', label: 'Reports', expected });
    expect(password(external).value).toBe('');
    expect(save(external).disabled).toBe(true);
    expect(screen.getAllByRole('status')).toHaveLength(2);
    expect(screen.queryByRole('note')).toBeNull();
    fireEvent.click(save(external));
    expect(update).toHaveBeenCalledTimes(2);
  });

  it.each(['postgresql', 'sqlite'])('warns only for passwordless server grants (%s)', async type => {
    renderDialog({ ...profile, type }, vi.fn().mockResolvedValue(profile));
    toggle(inside);
    fireEvent.click(save(inside));
    await screen.findByRole('status');
    expect(Boolean(screen.queryByText(/Saved without a password/))).toBe(type === 'postgresql');
  });

  it('copies just the client configuration, independent of the password and label inputs', async () => {
    const config = { mcpServers: { sqlstudio2: { command: '/bin/python', args: ['-I', '/app/mcp_server.py'],
      env: { ENDLESS_DATA_DIR: '/data' } } } };
    vi.spyOn(sqlApi, 'mcpClientConfig').mockResolvedValue(config);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      renderDialog(profile);
      toggle(external);
      fireEvent.input(section(external).getByLabelText('Password (optional)'), { target: { value: 'private' } });
      fireEvent.click(screen.getByRole('button', { name: 'Copy client configuration' }));
      await screen.findByText('Copied');
      expect(writeText).toHaveBeenCalledWith(JSON.stringify(config, null, 2));
    } finally { vi.unstubAllGlobals(); }
  });

  it('clears a failed password and can still revoke with only the access level', async () => {
    const update = renderDialog({ ...profile, mcpAccess: 'read', mcpLabel: 'Analytics', mcpId: 'a'.repeat(16) },
      vi.fn().mockRejectedValueOnce(new Error('No usable system keychain was found.')).mockResolvedValue(profile));
    expect(save(external).disabled).toBe(true);
    const password = screen.getByLabelText<HTMLInputElement>('Password (optional)');
    fireEvent.input(password, { target: { value: 'pw' } });
    fireEvent.click(save(external));
    expect((await screen.findByRole('alert')).textContent).toContain('No usable system keychain');
    expect(password.value).toBe('');
    expect(update).toHaveBeenLastCalledWith('c1', { target: 'mcp', label: 'Analytics', access: 'read', password: 'pw', expected });
    toggle(external);
    fireEvent.click(save(external));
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
    fireEvent.click(save(inside));
    expect((await screen.findByRole('alert')).textContent).toContain('reopen the dialog');
    rerender(tree({ ...profile, host: 'primary.internal' })); // the refresh after the 409 delivers the changed profile
    fireEvent.click(save(inside));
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

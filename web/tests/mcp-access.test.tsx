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

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { setMcpAccess as setMcpAccessAction } from '../src/actions/connectionsActions';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sqlApi } from '../src/api/sqlApi';
import { McpAccessDialog } from '../src/components/connections/McpAccessDialog';
import { ConnectionTile } from '../src/components/connections/ConnectionTile';
import { ConnectionsContext, type ConnectionsContextValue } from '../src/context/ConnectionsContext';
import { initialConnectionsState } from '../src/reducers/connectionsReducer';
import type { ConnectionProfile } from '../src/models/sql';

afterEach(cleanup);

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

describe('AI agent access dialog', () => {
  it('shows an existing write grant and lets the user revoke it', async () => {
    vi.spyOn(sqlApi, 'mcpClientConfig').mockResolvedValue({ mcpServers: {} });
    const setMcpAccess = renderDialog({ ...profile, mcpAccess: 'write', mcpId: 'a'.repeat(16) }, vi.fn().mockResolvedValue(profile));
    const write = screen.getByRole<HTMLInputElement>('radio', { name: 'Read and write (set outside this dialog)', checked: true });
    expect(write.disabled).toBe(true);
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'Off' }));
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect((await screen.findByRole('status')).textContent).toBe('Sharing is off.');
    expect(setMcpAccess).toHaveBeenCalledWith('c1', { access: 'none' });
    expect(save.disabled).toBe(true);
  });

  it('shares read-only with a trimmed label and the password, then clears the password field', async () => {
    const setMcpAccess = renderDialog(profile, vi.fn().mockResolvedValue({ ...profile, mcpAccess: 'read' }));
    expect(screen.queryByRole('button', { name: 'Copy client configuration' })).toBeNull();
    expect((screen.getByRole('radio', { name: /Read and write/ }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'Read only' }));
    fireEvent.change(screen.getByLabelText('Label shown to agents'), { target: { value: '  Analytics  ' } });
    const password = screen.getByLabelText('Password (optional)') as HTMLInputElement;
    expect(password.type).toBe('password');
    fireEvent.change(password, { target: { value: 'pw-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(setMcpAccess).toHaveBeenCalledWith('c1', { access: 'read', label: 'Analytics', password: 'pw-1', expected }));
    await waitFor(() => expect(password.value).toBe(''));
  });

  it('omits an empty password, revokes with only the access level and shows backend errors', async () => {
    vi.spyOn(sqlApi, 'mcpClientConfig').mockResolvedValue({ mcpServers: {} });
    const setMcpAccess = renderDialog({ ...profile, mcpAccess: 'read', mcpLabel: 'Analytics', mcpId: 'a'.repeat(16) },
      vi.fn().mockRejectedValueOnce(new Error('No usable system keychain was found.')).mockResolvedValue(profile));
    fireEvent.change(screen.getByLabelText('Label shown to agents'), { target: { value: ' Reports ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toContain('No usable system keychain');
    expect(setMcpAccess).toHaveBeenLastCalledWith('c1', { access: 'read', label: 'Reports', expected });
    fireEvent.click(screen.getByRole('radio', { name: 'Off' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(setMcpAccess).toHaveBeenLastCalledWith('c1', { access: 'none' }));
  });

  it('keeps Save disabled until the form differs from the saved state', async () => {
    const save = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    const setMcpAccess = renderDialog({ ...profile, mcpAccess: 'read', mcpLabel: 'Analytics', mcpId: 'a'.repeat(16) }, vi.fn().mockResolvedValue(profile));
    expect(save().disabled).toBe(true);
    const label = screen.getByLabelText('Label shown to agents');
    fireEvent.change(label, { target: { value: '  Analytics ' } }); // trimmed: still the saved label
    expect(save().disabled).toBe(true);
    fireEvent.change(label, { target: { value: 'Reports' } });
    expect(save().disabled).toBe(false);
    fireEvent.change(label, { target: { value: 'Analytics' } });
    expect(save().disabled).toBe(true);
    const password = screen.getByLabelText('Password (optional)') as HTMLInputElement;
    fireEvent.input(password, { target: { value: 'pw' } });
    expect(save().disabled).toBe(false);
    fireEvent.input(password, { target: { value: '' } });
    expect(save().disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'Off' }));
    expect(save().disabled).toBe(false);
    fireEvent.click(screen.getByRole('radio', { name: 'Read only' }));
    expect(save().disabled).toBe(true);
    expect(setMcpAccess).not.toHaveBeenCalled();
  });

  it('disables Save on open for an unshared connection and enables it once sharing is chosen', () => {
    renderDialog(profile);
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'Read only' }));
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('treats the saved state as the new baseline so a second click cannot send a request', async () => {
    const setMcpAccess = renderDialog(profile, vi.fn().mockResolvedValue({ ...profile, mcpAccess: 'read' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Read only' }));
    fireEvent.change(screen.getByLabelText('Password (optional)'), { target: { value: 'pw' } });
    fireEvent.input(screen.getByLabelText('Password (optional)'), { target: { value: 'pw' } });
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    fireEvent.click(save);
    await waitFor(() => expect(save.disabled).toBe(true));
    expect(screen.getByRole('status').textContent).toContain('Shared with AI agents');
    fireEvent.click(save);
    expect(setMcpAccess).toHaveBeenCalledTimes(1);
  });

  it('copies the client configuration when shared', async () => {
    const config = { mcpServers: { sqlstudio2: { command: '/py', args: ['/mcp_server.py'], env: { ENDLESS_CONNECTIONS_FILE: '/c.json' } } } };
    vi.spyOn(sqlApi, 'mcpClientConfig').mockResolvedValue(config);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderDialog({ ...profile, mcpAccess: 'read', mcpLabel: 'x', mcpId: 'a'.repeat(16) });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Copy client configuration' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Copy client configuration' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(JSON.stringify(config, null, 2)));
  });

  it('falls back to the copy command when the async clipboard API is missing and reports a failed copy', async () => {
    vi.spyOn(sqlApi, 'mcpClientConfig').mockResolvedValue({ mcpServers: {} });
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const exec = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true });
    renderDialog({ ...profile, mcpAccess: 'read', mcpLabel: 'x', mcpId: 'a'.repeat(16) });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Copy client configuration' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Copy client configuration' }));
    await waitFor(() => expect(exec).toHaveBeenCalledWith('copy'));
    expect((await screen.findByRole('status')).textContent).toContain('copied');
    exec.mockReturnValue(false);
    fireEvent.click(screen.getByRole('button', { name: 'Copy client configuration' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Clipboard access is unavailable');
  });

  it('copies synchronously from the configuration loaded when the dialog opened', async () => {
    const load = vi.spyOn(sqlApi, 'mcpClientConfig').mockResolvedValue({ mcpServers: {} });
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const exec = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true });
    renderDialog({ ...profile, mcpAccess: 'read', mcpLabel: 'x', mcpId: 'a'.repeat(16) });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Copy client configuration' }) as HTMLButtonElement).disabled).toBe(false));
    load.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Copy client configuration' }));
    expect(exec).toHaveBeenCalledWith('copy'); // no await between the click and the copy command
    expect(load).not.toHaveBeenCalled();
  });

  it('does not load the configuration for an unshared connection', () => {
    const load = vi.spyOn(sqlApi, 'mcpClientConfig').mockResolvedValue({ mcpServers: {} });
    load.mockClear();
    renderDialog(profile);
    expect(load).not.toHaveBeenCalled();
  });

  it('shows the endpoint and keeps sending the endpoint it opened with after a 409 and a refresh', async () => {
    const setMcpAccess = vi.fn().mockRejectedValue(new Error('The connection changed; reopen the dialog.'));
    const value = (connection: ConnectionProfile) => ({
      state: { ...initialConnectionsState, status: 'ready', connections: [connection] }, setMcpAccess }) as unknown as ConnectionsContextValue;
    const tree = (connection: ConnectionProfile) => <ConnectionsContext.Provider value={value(connection)}>
      <McpAccessDialog connectionId="c1" onClose={vi.fn()} /></ConnectionsContext.Provider>;
    const { rerender } = render(tree(profile));
    expect(screen.getByLabelText('Shared endpoint').textContent).toContain('db.internal:5432 as app (database main)');
    fireEvent.click(screen.getByRole('radio', { name: 'Read only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toContain('reopen the dialog');
    rerender(tree({ ...profile, host: 'primary.internal' })); // the refresh after the 409 delivers the changed profile
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(setMcpAccess).toHaveBeenCalledTimes(2));
    expect(setMcpAccess).toHaveBeenLastCalledWith('c1', { access: 'read', label: '', expected });
    expect(screen.getByLabelText('Shared endpoint').textContent).toContain('db.internal:5432');
  });

  it('refreshes the connection after a failed grant so the badge matches the backend', async () => {
    const shared = { ...profile, mcpAccess: 'read' as const, mcpLabel: 'x', mcpId: 'a'.repeat(16) };
    vi.spyOn(sqlApi, 'setMcpAccess').mockRejectedValue(new Error('No usable system keychain'));
    vi.spyOn(sqlApi, 'listConnections').mockResolvedValue([profile]);
    const dispatch = vi.fn();
    await expect(setMcpAccessAction(shared.id, { access: 'read', expected }, dispatch)).rejects.toThrow('keychain');
    expect(dispatch).toHaveBeenCalledWith({ type: 'CONNECTION_UPDATED', connection: profile });
  });

  it('adds the sharing status to the accessible description of the tile', () => {
    const { rerender } = render(<ConnectionTile connection={profile} onOpen={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Open prod' }).getAttribute('aria-description')).toBeNull();
    rerender(<ConnectionTile connection={{ ...profile, mcpAccess: 'read' }} onOpen={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Open prod' }).getAttribute('aria-description')).toBe('Shared with AI agents');
  });

  it('marks only shared connections with the MCP badge', () => {
    const { rerender } = render(<ConnectionTile connection={profile} onOpen={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.queryByLabelText('Shared with AI agents')).toBeNull();
    rerender(<ConnectionTile connection={{ ...profile, mcpAccess: 'read' }} onOpen={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.getByLabelText('Shared with AI agents').textContent).toBe('MCP');
  });
});

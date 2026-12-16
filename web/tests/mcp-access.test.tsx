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

function renderDialog(connection: ConnectionProfile, setMcpAccess = vi.fn()) {
  const value = { state: { ...initialConnectionsState, status: 'ready', connections: [connection] }, setMcpAccess } as unknown as ConnectionsContextValue;
  render(<ConnectionsContext.Provider value={value}><McpAccessDialog connectionId={connection.id} onClose={vi.fn()} /></ConnectionsContext.Provider>);
  return setMcpAccess;
}

describe('AI agent access dialog', () => {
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
    await waitFor(() => expect(setMcpAccess).toHaveBeenCalledWith('c1', { access: 'read', label: 'Analytics', password: 'pw-1' }));
    await waitFor(() => expect(password.value).toBe(''));
  });

  it('omits an empty password, revokes with only the access level and shows backend errors', async () => {
    const setMcpAccess = renderDialog({ ...profile, mcpAccess: 'read', mcpLabel: 'Analytics', mcpId: 'a'.repeat(16) },
      vi.fn().mockRejectedValueOnce(new Error('No usable system keychain was found.')).mockResolvedValue(profile));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toContain('No usable system keychain');
    expect(setMcpAccess).toHaveBeenLastCalledWith('c1', { access: 'read', label: 'Analytics' });
    fireEvent.click(screen.getByRole('radio', { name: 'Off' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(setMcpAccess).toHaveBeenLastCalledWith('c1', { access: 'none' }));
  });

  it('copies the client configuration when shared', async () => {
    const config = { mcpServers: { sqlstudio2: { command: '/py', args: ['/mcp_server.py'], env: { ENDLESS_CONNECTIONS_FILE: '/c.json' } } } };
    vi.spyOn(sqlApi, 'mcpClientConfig').mockResolvedValue(config);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderDialog({ ...profile, mcpAccess: 'read', mcpLabel: 'x', mcpId: 'a'.repeat(16) });
    fireEvent.click(screen.getByRole('button', { name: 'Copy client configuration' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(JSON.stringify(config, null, 2)));
  });

  it('marks only shared connections with the MCP badge', () => {
    const { rerender } = render(<ConnectionTile connection={profile} onOpen={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.queryByLabelText('Shared with AI agents')).toBeNull();
    rerender(<ConnectionTile connection={{ ...profile, mcpAccess: 'read' }} onOpen={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.getByLabelText('Shared with AI agents').textContent).toBe('MCP');
  });
});

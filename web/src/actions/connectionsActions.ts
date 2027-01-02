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

import { sqlApi } from '../api/sqlApi';
import type { ConnectionImportResult, ConnectionInput, ConnectionProfile, McpAccessInput } from '../models/sql';
import type { ConnectionsAction } from '../reducers/connectionsReducer';
import { record } from '../logging/diagnostics';

type Dispatch = (action: ConnectionsAction) => void;
const messageOf = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

export async function loadConnections(dispatch: Dispatch): Promise<void> {
  const started = performance.now();
  dispatch({ type: 'CONNECTIONS_LOAD_REQUEST' });
  try {
    const [connections, plugins] = await Promise.all([sqlApi.listConnections(), sqlApi.listPlugins()]);
    dispatch({ type: 'CONNECTIONS_LOAD_SUCCESS', connections, plugins });
    record('ApplicationReady', undefined, Math.round(performance.now() - started));
  } catch (error) {
    dispatch({ type: 'CONNECTIONS_LOAD_FAILURE', message: messageOf(error, 'Could not load connections.') });
  }
}

export async function addConnection(input: ConnectionInput, dispatch: Dispatch): Promise<ConnectionProfile> {
  const connection = await sqlApi.createConnection(input);
  dispatch({ type: 'CONNECTION_ADDED', connection });
  return connection;
}

export async function removeConnection(id: string, dispatch: Dispatch): Promise<void> {
  await sqlApi.deleteConnection(id);
  dispatch({ type: 'CONNECTION_REMOVED', id });
}

export async function updateConnection(id: string, input: ConnectionInput, dispatch: Dispatch): Promise<ConnectionProfile> {
  const connection = await sqlApi.updateConnection(id, input);
  dispatch({ type: 'CONNECTION_UPDATED', connection });
  return connection;
}

export async function importConnections(xml: string, dispatch: Dispatch): Promise<ConnectionImportResult> {
  const result = await sqlApi.importConnections(xml);
  dispatch({ type: 'CONNECTIONS_IMPORTED', connections: result.connections });
  return result;
}

/** Re-reads one connection after a failed mutation; if the refresh itself fails the original error still wins. */
async function refreshConnection(id: string, dispatch: Dispatch): Promise<void> {
  try {
    const connection = (await sqlApi.listConnections()).find((item) => item.id === id);
    dispatch(connection ? { type: 'CONNECTION_UPDATED', connection } : { type: 'CONNECTION_REMOVED', id });
  } catch { /* keep the current state */ }
}

/** Grants or revokes sharing with MCP clients; the password goes to the system keychain and is never returned. */
export async function setMcpAccess(id: string, input: McpAccessInput, dispatch: Dispatch): Promise<ConnectionProfile> {
  let connection: ConnectionProfile;
  try {
    connection = await sqlApi.setMcpAccess(id, input);
  } catch (error) {
    await refreshConnection(id, dispatch);  // a failed grant may have changed or cleared sharing: show the backend's state
    throw error;
  }
  dispatch({ type: 'CONNECTION_UPDATED', connection });
  return connection;
}

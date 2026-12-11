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

import type { ConnectionProfile, ConnectorPlugin } from '../models/sql';

/** Saved connection profiles and engine plugins, shared by every tool. Holds no session or editor state. */
export interface ConnectionsState {
  connections: ConnectionProfile[];
  plugins: ConnectorPlugin[];
  status: 'loading' | 'ready' | 'error';
  error: string | null;
}

export type ConnectionsAction =
  | { type: 'CONNECTIONS_LOAD_REQUEST' }
  | { type: 'CONNECTIONS_LOAD_SUCCESS'; connections: ConnectionProfile[]; plugins: ConnectorPlugin[] }
  | { type: 'CONNECTIONS_LOAD_FAILURE'; message: string }
  | { type: 'CONNECTION_ADDED'; connection: ConnectionProfile }
  | { type: 'CONNECTION_UPDATED'; connection: ConnectionProfile }
  | { type: 'CONNECTIONS_IMPORTED'; connections: ConnectionProfile[] }
  | { type: 'CONNECTION_REMOVED'; id: string }
  | { type: 'CONNECTION_USED'; id: string; at: number };

export const initialConnectionsState: ConnectionsState = { connections: [], plugins: [], status: 'loading', error: null };

export function connectionsReducer(state: ConnectionsState, action: ConnectionsAction): ConnectionsState {
  switch (action.type) {
    case 'CONNECTION_UPDATED':
      return { ...state, connections: state.connections.map((item) => item.id === action.connection.id ? action.connection : item) };
    case 'CONNECTIONS_LOAD_REQUEST': return { ...state, status: 'loading', error: null };
    case 'CONNECTIONS_LOAD_SUCCESS': return { connections: action.connections, plugins: action.plugins, status: 'ready', error: null };
    case 'CONNECTIONS_LOAD_FAILURE': return { ...state, status: 'error', error: action.message };
    case 'CONNECTION_ADDED': return { ...state, connections: [...state.connections, action.connection] };
    case 'CONNECTIONS_IMPORTED': return { ...state, connections: [...state.connections, ...action.connections] };
    case 'CONNECTION_REMOVED': return { ...state, connections: state.connections.filter((item) => item.id !== action.id) };
    case 'CONNECTION_USED':
      return { ...state, connections: state.connections.map((item) => item.id === action.id ? { ...item, lastConnected: action.at } : item) };
    default: return assertNever(action);
  }
}

function assertNever(action: never): never {
  throw new Error(`Unhandled action: ${JSON.stringify(action)}`);
}

/** The plugin that serves a profile, matching its type or one of the plugin's aliases. */
export function pluginFor(plugins: ConnectorPlugin[], connection: ConnectionProfile | null): ConnectorPlugin | undefined {
  return connection ? plugins.find((plugin) => plugin.id === connection.type || plugin.aliases.includes(connection.type)) : undefined;
}

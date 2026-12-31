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

import { createContext, useCallback, useEffect, useMemo, useReducer, useRef, type ReactNode } from 'react';
import * as actions from '../actions/connectionsActions';
import type { ConnectionImportResult, ConnectionInput, ConnectionProfile, McpAccessInput } from '../models/sql';
import { connectionsReducer, initialConnectionsState, type ConnectionsAction, type ConnectionsState } from '../reducers/connectionsReducer';

export interface ConnectionsContextValue {
  state: ConnectionsState;
  reload: () => void;
  add: (input: ConnectionInput) => Promise<ConnectionProfile>;
  update: (id: string, input: ConnectionInput) => Promise<ConnectionProfile>;
  remove: (id: string) => Promise<void>;
  importXml: (xml: string) => Promise<ConnectionImportResult>;
  setMcpAccess: (id: string, input: McpAccessInput) => Promise<ConnectionProfile>;
  /** Records that a session was opened, as the backend does on its side. */
  markUsed: (id: string) => void;
}
export const ConnectionsContext = createContext<ConnectionsContextValue | null>(null);

/** Saved profiles and engine plugins from /api/connections and /api/plugins, shared by every tool. */
export function ConnectionsProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(connectionsReducer, initialConnectionsState);
  const mounted = useRef(false);
  const loading = useRef(false);
  // Responses that arrive after unmounting are dropped.
  const safeDispatch = useCallback((action: ConnectionsAction) => { if (mounted.current) dispatch(action); }, []);

  const reload = useCallback(() => {
    // One load at a time, so an older response can never overwrite a newer one.
    if (loading.current) return;
    loading.current = true;
    void actions.loadConnections(safeDispatch).finally(() => { loading.current = false; });
  }, [safeDispatch]);

  useEffect(() => {
    mounted.current = true;
    reload();
    return () => { mounted.current = false; };
  }, [reload]);

  const add = useCallback((input: ConnectionInput) => actions.addConnection(input, safeDispatch), [safeDispatch]);
  const update = useCallback((id: string, input: ConnectionInput) => actions.updateConnection(id, input, safeDispatch), [safeDispatch]);
  const remove = useCallback((id: string) => actions.removeConnection(id, safeDispatch), [safeDispatch]);
  const importXml = useCallback((xml: string) => actions.importConnections(xml, safeDispatch), [safeDispatch]);
  const setMcpAccess = useCallback((id: string, input: McpAccessInput) => actions.setMcpAccess(id, input, safeDispatch), [safeDispatch]);
  const markUsed = useCallback((id: string) => safeDispatch({ type: 'CONNECTION_USED', id, at: Math.floor(Date.now() / 1000) }), [safeDispatch]);

  const value = useMemo<ConnectionsContextValue>(
    () => ({ state, reload, add, update, remove, importXml, setMcpAccess, markUsed }),
    [state, reload, add, update, remove, importXml, setMcpAccess, markUsed],
  );
  return <ConnectionsContext.Provider value={value}>{children}</ConnectionsContext.Provider>;
}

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

import type { ReactNode } from 'react';
import { RotateCw } from 'lucide-react';
import { connectionEndpoint } from '../../models/connectionFields';
import { useConnections } from '../../hooks/useConnections';
import { useSqlWorkspace } from '../../hooks/useWorkspaces';
import { pluginFor } from '../../reducers/connectionsReducer';

/** A tab's connection and session status, with Reconnect after a failure and the tool's own actions. */
export function WorkspaceToolbar({ children }: { children: ReactNode }) {
  const { state, retry, profileRemoved } = useSqlWorkspace();
  const { state: { plugins } } = useConnections();
  const connection = state.connection;
  const engine = pluginFor(plugins, connection)?.name ?? connection?.type ?? 'Database';
  const chip = state.sessionStatus === 'ready' ? 'CONNECTED' : state.sessionStatus === 'connecting' ? 'CONNECTING' : 'OFFLINE';
  return <header className="console-toolbar"><div className="toolbar-left">
    <span className={`connection-led ${state.sessionStatus}`} />
    <div className="connection-label"><strong>{connection?.name ?? 'SQL session'}</strong>
      <span>{connection ? `${connection.username ? connection.username + '@' : ''}${connectionEndpoint(connection)} · ${engine}` : 'Database session'}</span></div>
    <span className={`session-chip ${state.sessionStatus}`}>{chip}</span>
    {profileRemoved && <span className="session-chip error" title="The saved connection was removed. This session keeps working until the tab is closed.">PROFILE REMOVED</span>}
  </div><div className="toolbar-actions">
    {state.sessionStatus === 'error' && !profileRemoved && <button type="button" className="icon-button" aria-label="Reconnect" title="Reconnect" onClick={retry}><RotateCw size={15} /></button>}
    {children}
  </div></header>;
}

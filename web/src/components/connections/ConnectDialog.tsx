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

import { useRef, useState, type FormEvent } from 'react';
import { KeyRound } from 'lucide-react';
import type { ConnectionProfile } from '../../models/sql';
import { toolLabels, type WorkspaceTool } from '../../models/workspace';
import { databaseLabel, isFileEngine, usesToken } from '../../models/connectionFields';
import { Modal } from '../ui/Modal';
import { record } from '../../logging/diagnostics';

interface ConnectDialogProps {
  connection: ConnectionProfile;
  /** The tools the connection may open in. One: a plain Connect button. Several: one button per tool, the first by default. */
  destinations: readonly [WorkspaceTool, ...WorkspaceTool[]];
  onConnect: (password: string, destination: WorkspaceTool) => void;
  onClose: () => void;
}

export function ConnectDialog({ connection, destinations, onConnect, onClose }: ConnectDialogProps) {
  const [password, setPassword] = useState('');
  // The button that submitted the form; Enter submits with the first (default) one.
  const chosen = useRef<WorkspaceTool>(destinations[0]);
  const submit = (event: FormEvent) => { event.preventDefault(); onConnect(password, chosen.current); };
  const local = isFileEngine(connection.type);
  const hasSecret = !['sqlite', 'duckdb'].includes(connection.type);
  const single = destinations.length === 1;
  const cancel = () => { record('ConnectionCancelled'); onClose(); };
  return <Modal title={`Connect to ${connection.name}`} description={hasSecret ? "Credentials are used for this session only." : undefined} onClose={cancel}>
    <form className="dialog-form" onSubmit={submit}>
      <dl className="connect-summary">
        {connection.tls && <><dt>Security</dt><dd>Verified TLS required</dd></>}
        {!local && <><dt>{connection.type === 'snowflake' ? 'Account' : 'Server'}</dt><dd>{connection.host}:{connection.port}</dd></>}
        {!local && !usesToken(connection.type) && <><dt>User</dt><dd>{connection.username || '—'}</dd></>}
        <dt>{databaseLabel(connection.type)}</dt><dd>{connection.database || '—'}</dd>
      </dl>
      {hasSecret && <label>{usesToken(connection.type) ? 'Access token' : 'Password'}<input type="password" value={password} autoComplete="current-password" onChange={(event) => setPassword(event.target.value)} /></label>}
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={cancel}>Cancel</button>
        {destinations.map((destination, index) => <button key={destination} type="submit"
          className={index === 0 ? 'run-button' : 'secondary-button'} onClick={() => { chosen.current = destination; }}>
          {index === 0 && <KeyRound size={13} />} {single ? 'Connect' : `Open in ${toolLabels[destination]}`}
        </button>)}
      </div>
    </form>
  </Modal>;
}

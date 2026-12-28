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
import { useConnections } from '../../hooks/useConnections';
import { connectionEndpoint, isFileEngine } from '../../models/connectionFields';
import type { McpAccess } from '../../models/sql';
import { Modal } from '../ui/Modal';

interface McpAccessDialogProps { connectionId: string; onClose: () => void }

/** Shares one saved connection with the assistant. Only read access can be granted here. */
export function McpAccessDialog({ connectionId, onClose }: McpAccessDialogProps) {
  const { state, setMcpAccess } = useConnections();
  const connection = state.connections.find((item) => item.id === connectionId);
  const storedAccess = connection?.mcpAccess ?? 'none';
  const [access, setAccess] = useState<McpAccess>(storedAccess);
  // The password lives in the input only: it is read on submit and cleared, never kept in React state.
  const passwordInput = useRef<HTMLInputElement>(null);
  // Only whether the field is non-empty is tracked (for the dirty check), never its value.
  const [hasPassword, setHasPassword] = useState(false);
  const [saved, setSaved] = useState(storedAccess);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // The endpoint the user saw when the dialog opened: kept for the dialog's lifetime (not read from live state),
  // so a grant after the connection changed keeps failing with 409 until the dialog is reopened.
  const [expected] = useState(() => connection ? {
    host: connection.host, port: connection.port, username: connection.username, database: connection.database,
    tls: connection.tls ?? null, parameters: connection.parameters ?? {} } : null);
  if (!connection || !expected) return null;

  const changed = access !== saved || (access === 'read' && hasPassword);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || !changed) return;
    setSaving(true); setError(null); setMessage(null);
    const password = passwordInput.current?.value ?? '';
    try {
      await setMcpAccess(connection.id, access === 'read'
        ? { access, expected, ...(password ? { password } : {}) } : { access });
      setSaved(access);
      setMessage(access === 'read' ? 'Shared with the assistant.' : 'Sharing is off.');
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not change sharing.'); }
    finally { if (passwordInput.current) passwordInput.current.value = ''; setHasPassword(false); setSaving(false); }
  };
  return <Modal title="AI agent access" onClose={onClose}
    description="Let the assistant in this app’s SQL Editor and Endless Console tabs read this connection.">
    <form className="dialog-form" onSubmit={submit}>
      <p className="form-note" aria-label="Shared endpoint">
        {connection.name}: {connectionEndpoint({ type: connection.type, ...expected })}{expected.username ? ` as ${expected.username}` : ''}
        {isFileEngine(connection.type) || !expected.database ? '' : ` (database ${expected.database})`}
      </p>
      <p className="form-note">The assistant asks for permission before the first database read in each conversation.
        Schema details and query results are sent to the model provider.</p>
      <fieldset className="mcp-access-options">
        <legend>Access</legend>
        <label className="connection-tls-toggle"><input type="radio" name="mcp-access" checked={access === 'none'} onChange={() => { setAccess('none'); setHasPassword(false); }} />Off</label>
        <label className="connection-tls-toggle"><input type="radio" name="mcp-access" checked={access === 'read'} onChange={() => setAccess('read')} />Read only</label>
        <label className="connection-tls-toggle">
          <input type="radio" name="mcp-access" checked={access === 'write'} disabled />
          Read and write ({saved === 'write' ? 'set outside this dialog' : 'coming later'})
        </label>
      </fieldset>
      {access === 'read' && <>
        <label>Password (optional)
          <input ref={passwordInput} type="password" autoComplete="off" aria-describedby="mcp-password-note"
            onInput={(event) => setHasPassword(event.currentTarget.value !== '')} />
        </label>
        <p className="form-note" id="mcp-password-note">Stored in the system keychain for the assistant. Leave empty if the connection has no password.
          Every save creates a new grant, so enter the password again.</p>
      </>}
      {message && <p className="form-note" role="status">{message}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={onClose}>Close</button>
        <button type="submit" className="run-button" disabled={saving || !changed}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </form>
  </Modal>;
}

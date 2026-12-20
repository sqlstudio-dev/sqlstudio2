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

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { sqlApi } from '../../api/sqlApi';
import { useConnections } from '../../hooks/useConnections';
import { connectionEndpoint, isFileEngine } from '../../models/connectionFields';
import type { McpAccess } from '../../models/sql';
import { copyText } from '../../editor/clipboard';
import { Modal } from '../ui/Modal';

interface McpAccessDialogProps { connectionId: string; onClose: () => void }

/** Shares one saved connection with external AI agents. Only read access can be granted here. */
export function McpAccessDialog({ connectionId, onClose }: McpAccessDialogProps) {
  const { state, setMcpAccess } = useConnections();
  const connection = state.connections.find((item) => item.id === connectionId);
  const storedAccess = connection?.mcpAccess ?? 'none';
  const shared = storedAccess !== 'none';
  const [access, setAccess] = useState<McpAccess>(storedAccess);
  const [label, setLabel] = useState(connection?.mcpLabel ?? '');
  // The password lives in the input only: it is read on submit and cleared, never kept in React state.
  const passwordInput = useRef<HTMLInputElement>(null);
  // Only whether the field is non-empty is tracked (for the dirty check), never its value.
  const [hasPassword, setHasPassword] = useState(false);
  // What the backend holds as of the last successful save; Save stays disabled until the form differs from it.
  const [saved, setSaved] = useState<{ access: McpAccess; label: string }>(
    () => ({ access: storedAccess, label: connection?.mcpLabel ?? '' }));
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // The endpoint the user saw when the dialog opened: kept for the dialog's lifetime (not read from live state),
  // so a grant after the connection changed keeps failing with 409 until the dialog is reopened.
  const [expected] = useState(() => connection ? {
    host: connection.host, port: connection.port, username: connection.username, database: connection.database,
    tls: connection.tls ?? null, parameters: connection.parameters ?? {} } : null);
  // The client configuration holds no secrets; it is loaded ahead of the click so copying needs no await
  // (WebKit's copy command requires the user gesture to still be active).
  const [clientConfig, setClientConfig] = useState<string | null>(null);
  useEffect(() => {
    if (!shared) { setClientConfig(null); return; }
    let current = true;
    sqlApi.mcpClientConfig().then((config) => { if (current) setClientConfig(JSON.stringify(config, null, 2)); },
      (cause: unknown) => { if (current) setError(cause instanceof Error ? cause.message : 'Could not load the client configuration.'); });
    return () => { current = false; };
  }, [shared]);
  if (!connection || !expected) return null;

  const changed = access !== saved.access || (access === 'read' && (label.trim() !== saved.label || hasPassword));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || !changed) return;
    setSaving(true); setError(null); setMessage(null);
    const password = passwordInput.current?.value ?? '';
    try {
      await setMcpAccess(connection.id, access === 'read'
        ? { access, label: label.trim(), expected, ...(password ? { password } : {}) } : { access });
      setSaved({ access, label: access === 'read' ? label.trim() : saved.label });
      setMessage(access === 'read' ? 'Shared with AI agents.' : 'Sharing is off.');
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not change sharing.'); }
    finally { if (passwordInput.current) passwordInput.current.value = ''; setHasPassword(false); setSaving(false); }
  };
  const copyConfiguration = () => {
    if (clientConfig === null) return;
    setError(null); setMessage(null);
    void copyText(clientConfig).then((copied) => {
      if (copied) setMessage('Client configuration copied to the clipboard.');
      else setError('Clipboard access is unavailable.');
    });
  };

  return <Modal title="AI agent access (MCP)" onClose={onClose}
    description="Let external AI agents use this connection through the local MCP server. The connection name, host and port are never shown to agents.">
    <form className="dialog-form" onSubmit={submit}>
      <p className="form-note" aria-label="Shared endpoint">
        {connection.name}: {connectionEndpoint({ type: connection.type, ...expected })}{expected.username ? ` as ${expected.username}` : ''}
        {isFileEngine(connection.type) || !expected.database ? '' : ` (database ${expected.database})`}
      </p>
      <fieldset className="mcp-access-options">
        <legend>Access</legend>
        <label className="connection-tls-toggle"><input type="radio" name="mcp-access" checked={access === 'none'} onChange={() => { setAccess('none'); setHasPassword(false); }} />Off</label>
        <label className="connection-tls-toggle"><input type="radio" name="mcp-access" checked={access === 'read'} onChange={() => setAccess('read')} />Read only</label>
        <label className="connection-tls-toggle">
          <input type="radio" name="mcp-access" checked={access === 'write'} disabled />
          Read and write ({saved.access === 'write' ? 'set outside this dialog' : 'coming later'})
        </label>
      </fieldset>
      {access === 'read' && <>
        <label>Label shown to agents
          <input value={label} maxLength={120} placeholder={`${connection.type} connection`} onChange={(event) => setLabel(event.target.value)} />
        </label>
        <label>Password (optional)
          <input ref={passwordInput} type="password" autoComplete="off" aria-describedby="mcp-password-note"
            onInput={(event) => setHasPassword(event.currentTarget.value !== '')} />
        </label>
        <p className="form-note" id="mcp-password-note">Stored in the system keychain for agents. Leave empty if the connection has no password.
          Every save creates a new grant, so enter the password again.</p>
      </>}
      {shared && <section className="mcp-client-config" aria-label="Client configuration">
        <button type="button" className="secondary-button" disabled={clientConfig === null} onClick={copyConfiguration}>Copy client configuration</button>
        <p className="form-note">Paste it into the MCP servers section of Claude Desktop (claude_desktop_config.json) or Claude Code (.mcp.json, or add it with <code>claude mcp add-json</code>).</p>
      </section>}
      {message && <p className="form-note" role="status">{message}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={onClose}>Close</button>
        <button type="submit" className="run-button" disabled={saving || !changed}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </form>
  </Modal>;
}

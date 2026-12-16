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
import { sqlApi } from '../../api/sqlApi';
import { useConnections } from '../../hooks/useConnections';
import type { McpAccess } from '../../models/sql';
import { copyText } from '../../editor/clipboard';
import { Modal } from '../ui/Modal';

interface McpAccessDialogProps { connectionId: string; onClose: () => void }

/** Shares one saved connection with external AI agents (the stdio MCP server). Only read access exists so far. */
export function McpAccessDialog({ connectionId, onClose }: McpAccessDialogProps) {
  const { state, setMcpAccess } = useConnections();
  const connection = state.connections.find((item) => item.id === connectionId);
  const shared = (connection?.mcpAccess ?? 'none') !== 'none';
  const [access, setAccess] = useState<McpAccess>(connection?.mcpAccess === 'read' ? 'read' : 'none');
  const [label, setLabel] = useState(connection?.mcpLabel ?? '');
  // The password lives in the input only: it is read on submit and cleared, never kept in React state.
  const passwordInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  if (!connection) return null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true); setError(null); setMessage(null);
    const password = passwordInput.current?.value ?? '';
    try {
      const expected = { host: connection.host, port: connection.port, username: connection.username, database: connection.database,
        tls: connection.tls ?? null, parameters: connection.parameters ?? {} };
      await setMcpAccess(connection.id, access === 'read'
        ? { access, label: label.trim(), expected, ...(password ? { password } : {}) } : { access });
      setMessage(access === 'read' ? 'Shared with AI agents.' : 'Sharing is off.');
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not change sharing.'); }
    finally { if (passwordInput.current) passwordInput.current.value = ''; setSaving(false); }
  };
  const copyConfiguration = async () => {
    setError(null); setMessage(null);
    try {
      const text = JSON.stringify(await sqlApi.mcpClientConfig(), null, 2);
      if (await copyText(text)) setMessage('Client configuration copied to the clipboard.');
      else setError('Clipboard access is unavailable.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load the client configuration.');
    }
  };

  return <Modal title="AI agent access (MCP)" onClose={onClose}
    description="Let external AI agents use this connection through the local MCP server. The connection name, host and port are never shown to agents.">
    <form className="dialog-form" onSubmit={submit}>
      <fieldset className="mcp-access-options">
        <legend>Access</legend>
        <label className="connection-tls-toggle"><input type="radio" name="mcp-access" checked={access === 'none'} onChange={() => setAccess('none')} />Off</label>
        <label className="connection-tls-toggle"><input type="radio" name="mcp-access" checked={access === 'read'} onChange={() => setAccess('read')} />Read only</label>
        <label className="connection-tls-toggle"><input type="radio" name="mcp-access" disabled />Read and write (coming later)</label>
      </fieldset>
      {access === 'read' && <>
        <label>Label shown to agents
          <input value={label} maxLength={120} placeholder={`${connection.type} connection`} onChange={(event) => setLabel(event.target.value)} />
        </label>
        <label>Password (optional)
          <input ref={passwordInput} type="password" autoComplete="off" aria-describedby="mcp-password-note" />
        </label>
        <p className="form-note" id="mcp-password-note">Stored in the system keychain for agents. Leave empty if the connection has no password.
          Every save creates a new grant, so enter the password again.</p>
      </>}
      {shared && <section className="mcp-client-config" aria-label="Client configuration">
        <button type="button" className="secondary-button" onClick={() => void copyConfiguration()}>Copy client configuration</button>
        <p className="form-note">Paste it into the MCP servers section of Claude Desktop (claude_desktop_config.json) or Claude Code (.mcp.json, or add it with <code>claude mcp add-json</code>).</p>
      </section>}
      {message && <p className="form-note" role="status">{message}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={onClose}>Close</button>
        <button type="submit" className="run-button" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </form>
  </Modal>;
}

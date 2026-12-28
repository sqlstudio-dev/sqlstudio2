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

import { useId, useRef, useState, type FormEvent } from 'react';
import { sqlApi } from '../../api/sqlApi';
import { endpointText } from '../../assistant/databaseTools';
import { visibleText } from '../../assistant/visibleText';
import { copyText } from '../../editor/clipboard';
import { useConnections } from '../../hooks/useConnections';
import { isFileEngine } from '../../models/connectionFields';
import type { ConnectionProfile, McpAccessInput, McpExpectedEndpoint } from '../../models/sql';
import { Modal } from '../ui/Modal';

interface McpAccessDialogProps { connectionId: string; onClose: () => void }

export function McpAccessDialog({ connectionId, onClose }: McpAccessDialogProps) {
  const { state } = useConnections();
  const connection = state.connections.find(item => item.id === connectionId);
  // A refresh after a conflict must never silently change the target of an open dialog.
  const [opened] = useState(connection);
  const [saving, setSaving] = useState(false);
  if (!connection || !opened) return null;
  const { host, port, username, database, tls, parameters } = opened;
  const expected = { host, port, username, database, tls: tls ?? null, parameters: parameters ?? {} };
  const shared = { connection: opened, expected, saving, setSaving };
  return <Modal title="AI agent access" onClose={onClose} panelClassName="mcp-access"
    description="Grant read-only access separately. Schema details and query results go to the selected assistant.">
    <p className="form-note" aria-label="Shared endpoint">
      {visibleText(opened.name)} · {visibleText(endpointText(opened))}
      {isFileEngine(opened.type) || !database ? '' : ` (database ${visibleText(database)})`}
    </p>
    <AccessSection {...shared} target="assistant" />
    <AccessSection {...shared} target="mcp" />
    <div className="dialog-actions"><button type="button" className="secondary-button" onClick={onClose}>Close</button></div>
  </Modal>;
}

interface SectionProps {
  connection: ConnectionProfile;
  expected: McpExpectedEndpoint;
  target: McpAccessInput['target'];
  saving: boolean;
  setSaving: (saving: boolean) => void;
}

function AccessSection({ connection, expected, target, saving, setSaving }: SectionProps) {
  const { setMcpAccess } = useConnections();
  const external = target === 'mcp';
  const title = external ? 'External AI assistants (MCP)' : 'Assistant in this app';
  const heading = useId();
  const [saved, setSaved] = useState({
    enabled: ((external ? connection.mcpAccess : connection.assistantAccess) ?? 'none') !== 'none',
    label: external ? connection.mcpLabel ?? '' : '',
  });
  const [enabled, setEnabled] = useState(saved.enabled);
  const [label, setLabel] = useState(saved.label);
  // Passwords live only in their individual inputs and are cleared after every save attempt.
  const passwordInput = useRef<HTMLInputElement>(null);
  const [hasPassword, setHasPassword] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [warn, setWarn] = useState(false);
  const changed = enabled !== saved.enabled || (enabled && (hasPassword || label !== saved.label));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || !changed) return;
    setSaving(true);
    setError('');
    setMessage('');
    setWarn(false);
    const password = passwordInput.current?.value ?? '';
    try {
      const updated = await setMcpAccess(connection.id, enabled
        ? { target, access: 'read', expected, ...(external && { label }), ...(password && { password }) }
        : { target, access: 'none' });
      const storedLabel = external ? updated.mcpLabel ?? '' : '';
      setLabel(storedLabel);
      setSaved({ enabled, label: storedLabel });
      setWarn(enabled && !password && !isFileEngine(connection.type));
      setMessage(!enabled ? 'Sharing is off.' : external
        ? 'External access saved. Paste the client configuration into your MCP client and keep this app open.'
        : 'Assistant access saved. Open the Agents panel in SQL Editor or Endless Console.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not change sharing.');
    } finally {
      if (passwordInput.current) passwordInput.current.value = '';
      setHasPassword(false);
      setSaving(false);
    }
  };

  return <form className="dialog-form" aria-labelledby={heading} onSubmit={submit}>
    <fieldset className="mcp-access-options" disabled={saving}>
      <legend id={heading}>{title}</legend>
      <label className="connection-tls-toggle">
        <input type="checkbox" role="switch" aria-label={title} checked={enabled} onChange={event => {
          setEnabled(event.currentTarget.checked);
          setHasPassword(false);
          setError('');
        }} />Read only
      </label>
      <p className="form-note">{external
        ? 'The app asks before the first read in each MCP session. Clients can list shared labels and engine types immediately.'
        : 'In SQL Editor and Endless Console the assistant asks before the first database read in each conversation.'}</p>
      {enabled && <>
        {external && <label>Client-visible label
          <input value={label} maxLength={120} placeholder="Leave blank for a neutral label" onChange={event => setLabel(event.currentTarget.value)} />
        </label>}
        <label>Password (optional)
          <input ref={passwordInput} type="password" autoComplete="off" onInput={event => setHasPassword(event.currentTarget.value !== '')} />
        </label>
        <p className="form-note">Enter the password again on every save. Each grant uses a separate system keychain entry.</p>
      </>}
      <div className="dialog-actions">
        {external && <CopyConfiguration />}
        <button type="submit" className="run-button" disabled={!changed}>Save</button>
      </div>
    </fieldset>
    {message && !changed && <p className="form-note" role="status">{message}</p>}
    {warn && !changed && <p className="form-note warning-text" role="note">Saved without a password. Reads may fail if the server requires one.</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </form>;
}

function CopyConfiguration() {
  const [copied, setCopied] = useState<boolean | null>(null);
  const copy = async () => {
    try {
      const config = await sqlApi.mcpClientConfig();
      setCopied(await copyText(JSON.stringify(config, null, 2)));
    } catch { setCopied(false); }
  };
  return <>
    {copied === false && <span role="alert">Could not copy the configuration.</span>}
    {copied && <span role="status">Copied</span>}
    <button type="button" className="secondary-button" onClick={copy}>Copy client configuration</button>
  </>;
}

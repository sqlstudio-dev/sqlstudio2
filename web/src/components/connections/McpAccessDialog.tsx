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

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { CircleHelp } from 'lucide-react';
import { readOnlyUserEngine, readOnlyUserScript } from '../../assistant/readOnlyUser';
import { CodeBlock } from '../CodeBlock';
import { sqlApi } from '../../api/sqlApi';
import { endpointText } from '../../assistant/databaseTools';
import { visibleText } from '../../assistant/visibleText';
import { copyText } from '../../editor/clipboard';
import { useConnections } from '../../hooks/useConnections';
import { isFileEngine } from '../../models/connectionFields';
import type { ConnectionProfile, McpAccessInput, McpExpectedEndpoint } from '../../models/sql';
import { Modal } from '../ui/Modal';

const helpTitle = 'How to create a read-only user';

interface McpAccessDialogProps { connectionId: string; onClose: () => void }

export function McpAccessDialog({ connectionId, onClose }: McpAccessDialogProps) {
  const { state } = useConnections();
  const connection = state.connections.find(item => item.id === connectionId);
  // A refresh after a conflict must never silently change the target of an open dialog.
  const [opened] = useState(connection);
  if (!connection || !opened) return null;
  return <AccessForm opened={opened} onClose={onClose} />;
}

function AccessForm({ opened, onClose }: { opened: ConnectionProfile; onClose: () => void }) {
  const [saving, setSaving] = useState(false);
  const [script, setScript] = useState<string | null>(null);
  const engine = readOnlyUserEngine(opened.type);
  const showHelp = engine ? () => setScript(readOnlyUserScript(engine, opened.database)) : undefined;
  const closeButton = useRef<HTMLButtonElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const { host, port, username, database, tls, parameters } = opened;
  const expected = { host, port, username, database, tls: tls ?? null, parameters: parameters ?? {} };
  const assistant = useAccessSection(opened, expected, 'assistant');
  const external = useAccessSection(opened, expected, 'mcp');
  const changed = [assistant, external].filter(section => section.changed);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || !changed.length) return;
    const saveHadFocus = document.activeElement === saveButton.current;
    setSaving(true);
    try {
      // Finish revokes first, even if the dialog unmounts while a request is pending.
      for (const section of changed.sort((a, b) => Number(a.enabled) - Number(b.enabled))) {
        if (section.enabled && !saveButton.current) break;
        await section.save();
      }
    } finally {
      setSaving(false);
      if (saveHadFocus && (document.activeElement === document.body || document.activeElement === saveButton.current)) {
        closeButton.current?.focus();
      }
    }
  };

  return <>
    <Modal title="AI agent access" onClose={onClose} panelClassName="mcp-access"
      description="Grant read-only access separately. Schema details and query results go to the selected assistant.">
      <p className="form-note" aria-label="Shared endpoint">
        {visibleText(opened.name)} · {visibleText(endpointText(opened))}
        {isFileEngine(opened.type) || !database ? '' : ` (database ${visibleText(database)})`}
      </p>
      <form className="dialog-form" onSubmit={submit}>
        <AccessSection section={assistant} saving={saving} showHelp={showHelp} />
        <AccessSection section={external} saving={saving} showHelp={showHelp} />
        <div className="dialog-actions">
          <button ref={closeButton} type="button" className="secondary-button" onClick={onClose}>Close</button>
          <button ref={saveButton} type="submit" className="run-button" disabled={saving || !changed.length}>Save</button>
        </div>
      </form>
    </Modal>
    {script && <ReadOnlyUserHelp script={script} username={username} onClose={() => setScript(null)} />}
  </>;
}

function ReadOnlyUserHelp({ script, username, onClose }: { script: string; username: string; onClose: () => void }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  return <Modal title={helpTitle} onClose={onClose} panelClassName="mcp-user-help">
    <p>Run this script as a database administrator. The app never runs it.
      If <code>ai_reader</code> already exists, skip the first statement and keep its current password.</p>
    <CodeBlock text={script} label="Read-only user SQL" />
    <p>After running the script, enter <code>ai_reader</code> and its password in AI agent access.
      Your own work keeps using the connection’s user{username && <> (<bdi>{visibleText(username)}</bdi>)</>}.</p>
    <div className="dialog-actions">
      {copied === true && <span role="status">Copied</span>}
      {copied === false && <span role="alert">Could not copy the script.</span>}
      <button type="button" className="secondary-button" onClick={onClose}>Close</button>
      <button type="button" className="run-button" onClick={async () => setCopied(await copyText(script))}>Copy</button>
    </div>
  </Modal>;
}

function useAccessSection(connection: ConnectionProfile, expected: McpExpectedEndpoint, target: McpAccessInput['target']) {
  const { setMcpAccess } = useConnections();
  const external = target === 'mcp';
  const [saved, setSaved] = useState({
    enabled: ((external ? connection.mcpAccess : connection.assistantAccess) ?? 'none') !== 'none',
    label: external ? connection.mcpLabel ?? '' : '',
    username: (external ? connection.mcpUsername : connection.assistantUsername) ?? '',
    password: passwordSaved(connection, external),
  });
  const [enabled, setEnabled] = useState(saved.enabled);
  const [label, setLabel] = useState(saved.label);
  const [username, setUsername] = useState(saved.username);
  // Passwords live only in their individual inputs and are cleared after every save attempt.
  const passwordInput = useRef<HTMLInputElement>(null);
  const [hasPassword, setHasPassword] = useState(false);
  const [error, setError] = useState<{ message: string; passwordCleared: boolean } | null>(null);
  const [message, setMessage] = useState('');
  const [warn, setWarn] = useState(false);
  // Switching a saved section off and on again starts over without its password.
  const [restarted, setRestarted] = useState(false);
  const needsPassword = enabled && !!error?.passwordCleared && !hasPassword;
  const user = username.trim();
  const loginChanged = (user || connection.username) !== (saved.username || connection.username);
  const canKeepPassword = !restarted && !loginChanged;
  const dropsPassword = !canKeepPassword && saved.password;
  const changed = !needsPassword && (enabled !== saved.enabled ||
    (enabled && (hasPassword || dropsPassword || label !== saved.label || user !== saved.username)));
  const keepsPassword = saved.password && canKeepPassword && !hasPassword && !needsPassword;
  let passwordHint = 'Each grant uses a separate system keychain entry.';
  if (loginChanged && !hasPassword) {
    passwordHint = 'Enter the password for this database user. A saved password cannot be transferred.';
  } else if (keepsPassword) {
    passwordHint = 'A password is saved in the system keychain. Leave this empty to keep it.';
  } else if (dropsPassword && !hasPassword && !needsPassword) {
    passwordHint = 'Saving removes the saved password. Enter a password to use one.';
  }

  const save = async () => {
    const password = passwordInput.current?.value ?? '';
    setError(null);
    setMessage('');
    setWarn(false);
    try {
      const updated = await setMcpAccess(connection.id, enabled
        ? { target, access: 'read', expected, ...(external && { label }),
          ...((user || saved.username) && { username: user }),
          ...(password ? { password } : (saved.enabled || loginChanged) && { keepPassword: canKeepPassword }) }
        : { target, access: 'none' });
      const storedLabel = external ? updated.mcpLabel ?? '' : '';
      setLabel(storedLabel);
      const storedUser = (external ? updated.mcpUsername : updated.assistantUsername) ?? '';
      setUsername(storedUser);
      const storedPassword = passwordSaved(updated, external);
      setSaved({ enabled, label: storedLabel, username: storedUser, password: storedPassword });
      setRestarted(false);
      setWarn(enabled && !password && !storedPassword && !isFileEngine(connection.type));
      setMessage(!enabled ? 'Sharing is off.' : external
        ? 'External access saved. Paste the client configuration into your MCP client and keep this app open.'
        : 'Assistant access saved. Open the Agents panel in SQL Editor or Endless Console.');
    } catch (cause) {
      setError({
        message: cause instanceof Error ? cause.message : 'Could not change sharing.',
        passwordCleared: !!password,
      });
    } finally {
      if (passwordInput.current) passwordInput.current.value = '';
      setHasPassword(false);
    }
  };

  const toggle = (checked: boolean) => {
    setEnabled(checked);
    if (!checked && saved.enabled) setRestarted(true);
    setHasPassword(false);
    setError(null);
  };
  return {
    connectionId: connection.id,
    connectionUser: connection.username, username, setUsername,
    external, enabled, toggle, label, setLabel, passwordInput, setHasPassword, needsPassword, changed, save, message, warn, error,
    savedPassword: saved.password, keepsPassword, passwordHint,
  };
}

function passwordSaved(connection: ConnectionProfile, external: boolean): boolean {
  return (external ? connection.mcpPasswordSaved : connection.assistantPasswordSaved) ?? false;
}

function AccessSection({ section, saving, showHelp }: {
  section: ReturnType<typeof useAccessSection>; saving: boolean; showHelp?: () => void;
}) {
  const { external, enabled, toggle, label, setLabel, passwordInput, setHasPassword, changed, message, warn, error,
    keepsPassword, passwordHint } = section;
  const passwordNote = useId();
  const labelNote = useId();
  const userNote = useId();
  const title = external ? 'External AI assistants (MCP)' : 'Assistant in this app';
  return (
    <fieldset className="mcp-access-options" disabled={saving}>
      <legend>{title}</legend>
      <label className="connection-tls-toggle">
        <input type="checkbox" role="switch" aria-label={title} checked={enabled}
          onChange={event => toggle(event.currentTarget.checked)} />Read only
      </label>
      <p className="form-note">{external
        ? 'The app asks before the first read in each MCP session. Clients can see the label and engine type immediately.'
        : 'In SQL Editor and Endless Console the assistant asks before the first database read in each conversation.'}</p>
      {enabled && <>
        {external && <>
          <label>Client-visible label
            <input value={label} maxLength={120} placeholder="Leave blank for a neutral label" aria-describedby={labelNote}
              onChange={event => setLabel(event.currentTarget.value)} />
          </label>
          <p id={labelNote} className="form-note">Only the name clients see for this connection. It does not limit who has access.</p>
        </>}
        {showHelp && <>
          <div className="mcp-user-field">
            <label>Database user (optional)
              <input value={section.username} maxLength={128} autoComplete="off" aria-describedby={userNote}
                onChange={event => section.setUsername(event.currentTarget.value)} />
            </label>
            <button type="button" className="icon-button" title={helpTitle} aria-label={helpTitle}
              aria-haspopup="dialog" onClick={event => {
                event.currentTarget.focus();
                showHelp();
              }}><CircleHelp size={16} /></button>
          </div>
          <p id={userNote} className="form-note">Leave empty to use the connection’s user{
            section.connectionUser && <> (<bdi>{visibleText(section.connectionUser)}</bdi>)</>}.</p>
        </>}
        <div className="saved-password-field">
          <label>Password (optional)
            <input ref={passwordInput} type="password" autoComplete="off" aria-describedby={passwordNote}
              onInput={event => setHasPassword(event.currentTarget.value !== '')} />
          </label>
          {/* Not a placeholder attribute: screen readers would read the dots instead of the note. */}
          {keepsPassword && <span className="saved-password-dots" aria-hidden="true">••••••••</span>}
        </div>
        <p id={passwordNote} className="form-note">{passwordHint}</p>
      </>}
      {external && <CopyConfiguration connectionId={section.connectionId} />}
      {message && !changed && <p className="form-note" role="status">{message}</p>}
      {warn && !changed && <p className="form-note warning-text" role="note">Saved without a password. Reads may fail if the server requires one.</p>}
      {error && <p className="form-error" role="alert">
        {error.message}{section.needsPassword && ` Password cleared. Save skips this section until you re-enter the password or switch access off.${
          section.savedPassword ? ' To keep the saved password, reopen this dialog.' : ''} To save without a password, switch it off and back on.`}
      </p>}
    </fieldset>
  );
}

function CopyConfiguration({ connectionId }: { connectionId: string }) {
  const connection = useConnections().state.connections.find(item => item.id === connectionId);
  const available = (connection?.mcpAccess ?? 'none') !== 'none';
  const grant = connection?.mcpId;
  const note = useId();
  const copying = useRef(false);
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);
  const [result, setResult] = useState<{ grant?: string; error?: string } | null>(null);
  // "Copied" must not outlive the grant that the copy belongs to.
  const shown = available && result?.grant === grant ? result : null;

  const copy = async () => {
    if (copying.current) return;
    copying.current = true;
    setResult(null);
    try {
      const config = await sqlApi.createMcpClientConfig(connectionId);
      // The clipboard may already hold something newer, such as another connection's configuration.
      if (!open.current) return;
      const copied = await copyText(JSON.stringify(config, null, 2));
      setResult({ grant, ...(!copied && { error: 'Could not copy the configuration.' }) });
    } catch (cause) {
      setResult({ grant, error: cause instanceof Error ? cause.message : 'Could not copy the configuration.' });
    } finally { copying.current = false; }
  };
  return <>
    <p id={note} className="form-note">
      Each copy is separate and works only for this connection. Turning access off and saving ends all copies.
      {!available && ' To copy a configuration, turn on external access and save.'}
    </p>
    <div className="dialog-actions">
      {shown?.error && <span role="alert">{shown.error}</span>}
      {shown && !shown.error && <span role="status">Copied</span>}
      {/* Each copy is a new key, so the later clicks of a double click (detail 2 and up) must not create more. */}
      <button type="button" className="secondary-button" disabled={!available} aria-describedby={note}
        onClick={event => { if (event.detail < 2) void copy(); }}>Copy client configuration</button>
    </div>
  </>;
}

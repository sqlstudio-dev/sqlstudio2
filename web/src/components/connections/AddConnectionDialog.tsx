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

import { useState, type FormEvent } from 'react';
import type { ConnectionInput, ConnectionProfile, ConnectorPlugin } from '../../models/sql';
import { databaseLabel, databaseProblem, isFileEngine, usesToken } from '../../models/connectionFields';
import { sharingDescription } from './McpBadge';
import { Modal } from '../ui/Modal';

interface AddConnectionDialogProps { profile?: ConnectionProfile; plugins: ConnectorPlugin[]; onSubmit: (input: ConnectionInput) => Promise<unknown>; onClose: () => void }

export function AddConnectionDialog({ plugins, profile, onSubmit, onClose }: AddConnectionDialogProps) {
  const first = plugins.find((plugin) => plugin.available && plugin.id === 'mysql') ?? plugins.find((plugin) => plugin.available) ?? plugins[0];
  const [form, setForm] = useState<ConnectionInput>(profile ? {
    name: profile.name, type: profile.type, host: profile.host, port: profile.port, username: profile.username, database: profile.database,
    ...(profile.tls ? { tls: profile.tls } : {}),
    parameters: profile.parameters,
  } : { name: '', type: first?.id ?? '', host: '127.0.0.1', port: first?.defaultPort ?? 0, username: '', database: '' });
  const [portEdited, setPortEdited] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const selected = plugins.find((plugin) => plugin.id === form.type || plugin.aliases.includes(form.type));
  const local = isFileEngine(form.type);
  const tokenAuth = usesToken(form.type);
  const needsDatabase = local || ['h2', 'influxdb', 'oracle', 'databricks'].includes(form.type);
  const databaseError = databaseProblem(form.type, form.database);
  const redis = form.type === 'redis';
  const suggestedName = `${selected?.name ?? form.type} @ ${local ? form.database : form.host}`;
  const update = (patch: Partial<ConnectionInput>) => setForm((current) => ({ ...current, ...patch }));
  const setParameter = (key: string, value: string) => {
    setForm((current) => {
      const parameters = { ...current.parameters };
      if (value === '') delete parameters[key];
      else parameters[key] = value;
      return { ...current, parameters };
    });
  };
  const selectEngine = (type: string) => {
    const plugin = plugins.find((item) => item.id === type);
    const changingTransport = local !== isFileEngine(type);
    if (changingTransport) setPortEdited(false);
    update({ type, tls: undefined, parameters: undefined, ...(changingTransport ? { database: '' } : {}),
      ...((portEdited && !changingTransport) || !plugin ? {} : { port: plugin.defaultPort }) });
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true); setError(null);
    try { await onSubmit({ ...form, host: local ? 'localhost' : form.host, username: local || tokenAuth ? '' : form.username, name: form.name.trim() || suggestedName.slice(0, 120) }); onClose(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not save the connection.'); }
    finally { setSaving(false); }
  };

  return <Modal title={profile ? 'Edit connection' : 'Add connection'} description="Connection details are saved to connection.json. Passwords are requested when you connect." onClose={onClose}>
    <form className="dialog-form" onSubmit={submit} noValidate>
      {profile && sharingDescription(profile) && <p className="form-note warning-text" role="note">{sharingDescription(profile)}. Changing the host, port, user, database, TLS or advanced parameters revokes all AI access.</p>}
      <label>Database engine
        <select disabled={!!profile} value={selected?.id ?? form.type} onChange={(event) => selectEngine(event.target.value)} required>
          {plugins.length === 0 && <option value="">No connector plugins loaded</option>}
          {plugins.map((plugin) => <option key={plugin.id} value={plugin.id} disabled={!plugin.available}>{plugin.name}{plugin.available ? '' : ' (driver missing)'}</option>)}
        </select>
      </label>
      {selected && !selected.available && <p className="form-note warning-text">{selected.unavailableReason ?? `Install ${selected.driver} to enable ${selected.name}.`}</p>}
      <label>Name<input value={form.name} placeholder={selected ? suggestedName : 'Connection name'} maxLength={120} onChange={(event) => update({ name: event.target.value })} /></label>
      {!local && <div className="form-row">
        <label>{form.type === 'snowflake' ? 'Account identifier' : 'Host'}<input value={form.host} required maxLength={255} onChange={(event) => update({ host: event.target.value })} /></label>
        <label>Port<input type="number" min={1} max={65535} value={form.port || ''} required onChange={(event) => { setPortEdited(true); update({ port: Number(event.target.value) }); }} /></label>
      </div>}
      <div className="form-row">
        {!local && !tokenAuth && <label>{redis ? 'Username (ACL, optional)' : 'Username'}<input value={form.username} maxLength={128} autoComplete="off" onChange={(event) => update({ username: event.target.value })} /></label>}
        <label>{databaseLabel(form.type)}<input value={form.database} placeholder={local ? 'Path on the backend computer' : form.type === 'databricks' ? '/sql/1.0/warehouses/…' : form.type === 'questdb' ? 'qdb' : redis ? '0' : undefined}
          inputMode={redis ? 'numeric' : undefined} aria-invalid={databaseError ? true : undefined} aria-describedby={databaseError ? 'connection-database-error' : undefined}
          maxLength={4096} onChange={(event) => update({ database: event.target.value })} /></label>
      </div>
      {databaseError && <p className="form-note warning-text" id="connection-database-error">{databaseError}</p>}
      {redis && <p className="form-note">Standalone Redis server over TCP. Cluster and Sentinel discovery are not supported yet.</p>}
      {selected?.tlsMode === 'configurable' && <>
        <label className="connection-tls-toggle"><input type="checkbox" checked={!!form.tls}
          onChange={(event) => update({ tls: event.target.checked ? { caFile: '' } : null })} />
          Require secure connection (verify certificate and hostname)
        </label>
        {form.tls && <label>CA certificate file (optional)<input value={form.tls.caFile} maxLength={4096}
          placeholder="PEM file on the backend computer" onChange={(event) => update({ tls: { caFile: event.target.value } })} /></label>}
      </>}
      {selected?.tlsMode === 'always' && <p className="form-note">This connector uses HTTPS.</p>}
      {!!selected?.parameters?.length && <details className="connection-parameters" key={selected.id}>
        <summary>Advanced parameters</summary>
        <div className="form-row">
          {selected.parameters.map(({ key, label, minimum, maximum, choices }) => <label key={key}>{label}
            {choices.length > 0
              ? <select value={form.parameters?.[key] ?? ''} onChange={(event) => setParameter(key, event.target.value)}>
                  <option value="">Default</option>
                  {choices.map((choice) => <option key={choice}>{choice}</option>)}
                </select>
              : <input type={minimum === null ? 'text' : 'number'} min={minimum ?? undefined} max={maximum ?? undefined}
                  maxLength={256} placeholder={minimum === null ? 'Default' : `Default (${minimum}–${maximum})`}
                  value={form.parameters?.[key] ?? ''} onChange={(event) => setParameter(key, event.target.value)} />}
          </label>)}
        </div>
      </details>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
        <button type="submit" className="run-button" disabled={saving || !selected?.available || !!databaseError || (needsDatabase && !form.database.trim()) || (!local && (!form.host.trim() || !(form.port >= 1 && form.port <= 65535)))}>{saving ? 'Saving…' : 'Save connection'}</button>
      </div>
    </form>
  </Modal>;
}

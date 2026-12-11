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

import { useId, useState, type ReactElement } from 'react';
import { AlertTriangle, Check, HelpCircle, Loader2, PlugZap, Unplug, X } from 'lucide-react';
import { useSelector } from '@xstate/react';
import { useConnections } from '../../hooks/useConnections';
import type { Endpoint, EndpointRole, ProbeCheck } from '../../models/migration';
import type { ConnectionProfile } from '../../models/sql';
import { pluginFor } from '../../reducers/connectionsReducer';
import type { MigrationActor } from '../../migration/migrationMachine';
import { sameInstance, sameNamespace } from '../../migration/project';
import { ConnectDialog } from '../connections/ConnectDialog';

const CHECK_ICONS: Record<ProbeCheck['status'], ReactElement> = {
  granted: <Check size={13} aria-hidden="true" />, missing: <X size={13} aria-hidden="true" />, unknown: <HelpCircle size={13} aria-hidden="true" />,
};
const CHECK_LABELS: Record<ProbeCheck['status'], string> = { granted: 'Granted', missing: 'Missing', unknown: 'Could not be confirmed' };

/** Source or target selection: a saved connection, tested with the user's password, and what its server reported. */
export function ConnectionStep({ actor, role }: { actor: MigrationActor; role: EndpointRole }) {
  const { state: { connections, plugins, status } } = useConnections();
  const endpoint = useSelector(actor, (snapshot) => snapshot.context.document[role]);
  const other = useSelector(actor, (snapshot) => snapshot.context.document[role === 'source' ? 'target' : 'source']);
  const session = useSelector(actor, (snapshot) => snapshot.context.sessions[role]);
  const connecting = useSelector(actor, (snapshot) => snapshot.matches({ wizard: { [role]: 'connecting' } }));
  const error = useSelector(actor, (snapshot) => snapshot.context.connectError[role]);
  const usable = connections.filter((connection) => {
    const plugin = pluginFor(plugins, connection);
    return plugin?.migration && plugin.available;
  });
  const [chosen, setChosen] = useState<string>(endpoint?.connectionId ?? usable[0]?.id ?? '');
  const [prompt, setPrompt] = useState<ConnectionProfile | null>(null);
  const selectId = useId();
  const connection = connections.find((item) => item.id === chosen) ?? null;
  const live = Boolean(session && endpoint && session.connectionId === endpoint.connectionId);

  return <div className="migration-connection">
    <p className="migration-muted">{role === 'source'
      ? 'The wizard only reads from the source: catalog queries to discover objects and SELECT statements to copy rows.'
      : 'Testing the target only reads its catalog and privileges. Nothing is created until you approve the generated SQL.'}</p>
    <div className="migration-connect-row">
      <label htmlFor={selectId}>{role === 'source' ? 'Source connection' : 'Target connection'}</label>
      <select id={selectId} value={chosen} onChange={(event) => setChosen(event.target.value)} disabled={connecting || status === 'loading'}>
        {!usable.length && <option value="">No MySQL or SQL Server connection is saved</option>}
        {usable.map((item) => <option key={item.id} value={item.id}>{item.name} — {item.type} · {item.host}:{item.port}{item.database ? ` / ${item.database}` : ''}</option>)}
      </select>
      <button type="button" className="run-button" disabled={!connection || connecting} onClick={() => connection && setPrompt(connection)}>
        {connecting ? <Loader2 size={13} className="wizard-spin" /> : <PlugZap size={13} />} {connecting ? 'Testing…' : live && connection?.id === endpoint?.connectionId ? 'Test again' : 'Connect and test'}
      </button>
      {live && <button type="button" className="secondary-button" onClick={() => actor.send({ type: 'DISCONNECT', role })}><Unplug size={13} /> Disconnect</button>}
    </div>
    {!usable.length && status !== 'loading' && <p className="migration-notice">Add a MySQL, MariaDB or SQL Server connection in Connections first.</p>}
    {error && <p className="migration-notice error" role="alert">{error}</p>}
    {endpoint && endpoint.connectionId !== chosen && <p className="migration-notice">Testing another connection replaces {endpoint.connectionName}
      {role === 'source' ? ' and discards the schemas and objects read from it.' : ' and requires the schema lists to be fetched again.'}</p>}
    {endpoint && <EndpointSummary endpoint={endpoint} live={live} />}
    {role === 'target' && endpoint && other && sameInstance(other, endpoint) && <p className="migration-notice warning" role="note">
      <AlertTriangle size={13} aria-hidden="true" /> Source and target are the same server ({endpoint.probe?.identity.instance}).
      {sameNamespace(other, endpoint) ? ' Target schemas must get names different from the source schemas; the wizard refuses mappings that would write into a source schema.'
        : ' They are different databases on that server.'}</p>}
    {prompt && <ConnectDialog connection={prompt} destinations={['console']} onClose={() => setPrompt(null)}
      onConnect={(password) => { setPrompt(null); actor.send({ type: 'CONNECT', role, connection: prompt, password }); }} />}
  </div>;
}

function EndpointSummary({ endpoint, live }: { endpoint: Endpoint; live: boolean }) {
  const probe = endpoint.probe;
  if (!probe) return null;
  const facts: [string, string][] = [
    ['Server', `${probe.product} ${probe.version}${probe.edition ? ` (${probe.edition})` : ''}`],
    ['Instance', probe.identity.instance],
    ['Login', String(probe.identity.user ?? endpoint.username)],
    [probe.dialect === 'tsql' ? 'Database' : 'Default schema', String(probe.identity.database ?? '—')],
    ['Transactional DDL', probe.capabilities.transactionalDdl ? 'Yes' : 'No — each statement commits on its own'],
    ['Identifier names', `${probe.capabilities.caseInsensitiveNames ? 'Case-insensitive' : 'Case-sensitive'}, up to ${probe.capabilities.maxIdentifierLength} characters`],
    ['Query cancellation', probe.capabilities.queryCancellation ? 'Supported' : 'Not supported'],
    ...Object.entries(probe.settings).filter(([key]) => key !== 'version').map(([key, value]): [string, string] => [key, String(value ?? '—')]),
  ];
  return <section className="migration-endpoint" aria-label={`${endpoint.connectionName} server`}>
    <header>
      <h3>{endpoint.connectionName}</h3>
      <span className={`migration-session${live ? ' live' : ''}`}>{live ? 'Connected' : `Tested ${endpoint.testedAt ? new Date(endpoint.testedAt).toLocaleString() : ''} · reconnect to read metadata`}</span>
    </header>
    <dl className="migration-facts">{facts.map(([term, value]) => <div key={term}><dt>{term}</dt><dd>{value}</dd></div>)}</dl>
    <h4>Privileges</h4>
    <table className="migration-table">
      <thead><tr><th scope="col">Needed for</th><th scope="col">Status</th><th scope="col">Details</th></tr></thead>
      <tbody>{probe.checks.map((check) => <tr key={check.id} className={`check-${check.status}`}>
        <td>{check.label}{check.required ? '' : <span className="migration-muted"> (optional)</span>}</td>
        <td><span className={`migration-check check-${check.status}`}>{CHECK_ICONS[check.status]} {CHECK_LABELS[check.status]}</span></td>
        <td>{check.detail}</td>
      </tr>)}</tbody>
    </table>
    {[...probe.warnings, ...probe.notes].map((note) => <p key={note} className="migration-muted">{note}</p>)}
  </section>;
}

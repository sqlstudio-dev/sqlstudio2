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

import { useState } from 'react';
import { Play, RotateCcw, Square } from 'lucide-react';
import { useSelector } from '@xstate/react';
import type { TransferState, TransferTableState } from '../../models/migration';
import type { MigrationActor, MigrationSnapshot } from '../../migration/migrationMachine';
import { transferApprovalCurrent, transferTables } from '../../migration/project';
import { Modal } from '../ui/Modal';
import { WizardProgress } from '../wizard/Wizard';
import { EXECUTION_LABELS } from './CreateSchemasStep';

export const isTransferring = (snapshot: MigrationSnapshot) => snapshot.matches({ wizard: { 'bulk-transfer': 'watching' } });

const TABLE_LABELS: Record<TransferTableState['status'], string> = {
  pending: 'Waiting', running: 'Copying', succeeded: 'Copied', failed: 'Failed', skipped: 'Skipped', 'not-run': 'Not copied', interrupted: 'Interrupted',
};
const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** Rows per second and, when the totals are estimated, the time left; `null` while unknown. */
function pace(state: TransferState | null): { rate: number; remaining: number | null } | null {
  const seconds = (state?.progress && state.elapsedMs) ? state.elapsedMs / 1000 : state?.startedAt && !state.finishedAt
    ? (Date.now() - Date.parse(state.startedAt)) / 1000 : null;
  if (!state || !seconds || seconds < 1 || !state.rows) return null;
  const rate = state.rows / seconds;
  const total = state.estimatedRows;
  return { rate, remaining: total && total > state.rows ? (total - state.rows) / rate : null };
}

/** Step 14: start the approved copy, watch every table, cancel, resume after a stop, and see the verification. */
export function BulkTransferStep({ actor }: { actor: MigrationActor }) {
  const document = useSelector(actor, (snapshot) => snapshot.context.document);
  const transferring = useSelector(actor, isTransferring);
  const cancelling = useSelector(actor, (snapshot) => snapshot.matches({ wizard: { 'bulk-transfer': { watching: 'cancelling' } } }));
  const state = useSelector(actor, (snapshot) => snapshot.context.transferState);
  const error = useSelector(actor, (snapshot) => snapshot.context.transferError);
  const canStart = useSelector(actor, (snapshot) => snapshot.can({ type: 'START_TRANSFER' }));
  const canResume = useSelector(actor, (snapshot) => snapshot.can({ type: 'RESUME_TRANSFER' }));
  const [confirming, setConfirming] = useState(false);
  const reference = document.transfer;
  const speed = pace(state);
  const tables = transferTables(document);

  return <div className="migration-transfer">
    {!transferApprovalCurrent(document) && !transferring && <p className="migration-notice error" role="note">The copy is not approved for its current
      tables and options. Approve it in step 13.</p>}
    {!transferring && <div className="migration-job-actions">
      <button type="button" className={reference?.status ? 'secondary-button' : 'run-button'} disabled={!canStart} onClick={() => setConfirming(true)}>
        <Play size={13} /> {reference?.status ? 'Copy again from the start' : 'Start copying'}</button>
      {canResume && <button type="button" className="run-button" onClick={() => actor.send({ type: 'RESUME_TRANSFER' })}>
        <RotateCcw size={13} /> Resume after the committed batches</button>}
      <span className="migration-muted">Nothing is copied until you start it.</span>
    </div>}
    {transferring && <>
      <WizardProgress label={cancelling ? 'Cancelling: the batch being written is rolled back' : 'Copying rows'}
        completed={state?.rows ?? 0} total={state?.estimatedRows ?? null} detail={state?.progress?.current} />
      <p className="migration-muted" role="status">{(state?.rows ?? 0).toLocaleString()} rows · {megabytes(state?.bytes ?? 0)}
        {speed ? ` · ${Math.round(speed.rate).toLocaleString()} rows/s` : ''}{speed?.remaining != null ? ` · about ${Math.ceil(speed.remaining)} s left (estimate)` : ''}
        {!state?.estimatedRows ? ' · total unknown' : ''}</p>
      <div className="migration-job-actions">
        <button type="button" className="secondary-button" disabled={cancelling} onClick={() => actor.send({ type: 'CANCEL_TRANSFER' })}>
          <Square size={12} /> {cancelling ? 'Cancelling…' : 'Cancel'}</button>
        <span className="migration-muted">Committed batches stay; the copy can resume after them.</span>
      </div>
    </>}
    {error && !transferring && <p className="migration-notice error" role="alert">{error}</p>}
    {reference?.status && !transferring && <p className={`migration-notice${reference.status === 'completed' ? '' : reference.status === 'completed-with-warnings' ? ' warning' : ' error'}`} role="status">
      Last copy: {EXECUTION_LABELS[reference.status]}{state?.error ? ` — ${state.error}` : ''}.
      {reference.status === 'interrupted' ? ' The backend stopped while it copied: resuming first checks which batch reached the target.' : ''}</p>}
    {state?.consistency && <p className="migration-muted">Source read: {state.consistency.mode === 'none' ? 'without a snapshot' : state.consistency.mode},
      {' '}{state.consistency.scope === 'all tables' ? 'one for all tables' : 'one per table'}.</p>}

    {state && state.tables.length > 0 && <table className="migration-table">
      <thead><tr><th scope="col">Table</th><th scope="col">Status</th><th scope="col">Rows</th><th scope="col">Batches</th><th scope="col">Verification</th></tr></thead>
      <tbody>{state.tables.map((table) => <tr key={table.key}>
        <th scope="row">{table.label}</th>
        <td><span className={`execution-status status-${table.status === 'succeeded' ? 'succeeded' : table.status}`}>{TABLE_LABELS[table.status]}</span>
          {table.error ? <p className="migration-error-text">{table.error}</p> : null}
          {table.uncertain ? <p className="migration-warning-text">A batch of {table.uncertain} rows was being written; resuming checks whether it was committed.</p> : null}</td>
        <td>{table.rows.toLocaleString()}{table.estimatedRows ? <span className="migration-muted"> of ~{table.estimatedRows.toLocaleString()}</span> : null}
          {table.skipped ? <span className="migration-muted">, {table.skipped.toLocaleString()} skipped</span> : null}</td>
        <td>{table.batches}</td>
        <td>{table.checks.map((check) => <p key={check.check} className={check.status === 'failed' ? 'migration-error-text' : check.status === 'passed' ? '' : 'migration-muted'}>
          {check.check}: {check.status}{check.detail ? ` (${check.detail})` : ''}</p>)}</td>
      </tr>)}</tbody>
    </table>}
    {state && state.items.length > 0 && <section aria-labelledby="deferred-title">
      <h3 id="deferred-title">Deferred foreign keys and triggers</h3>
      <ul className="migration-prerequisites">{state.items.map((item) => <li key={item.id}>{item.label} ({item.phase}): <span
        className={`execution-status status-${item.status}`}>{item.status}</span>
        {item.results.find((result) => result.error)?.error && <span className="migration-error-text"> {item.results.find((result) => result.error)!.error}</span>}</li>)}</ul>
    </section>}
    {state?.log && state.log.length > 0 && <section className="migration-log" aria-label="Transfer log">
      <h3>Log</h3>
      <ol>{state.log.map((entry, index) => <li key={index} className={`log-${entry.level}`}>
        <time dateTime={entry.at}>{new Date(entry.at).toLocaleTimeString()}</time> <span>{entry.message}</span></li>)}</ol>
    </section>}

    {confirming && <Modal title={`Copy ${tables.length} table(s) into ${document.target?.connectionName}?`} onClose={() => setConfirming(false)}
      description="Both servers and every table are checked again before the first row is written.">
      <ul className="migration-prerequisites">
        {document.transferApproval?.truncate.length ? <li className="migration-error-text">{document.transferApproval.truncate.length} target table(s) are emptied first.</li> : null}
        <li>Each batch commits on its own; cancelling keeps what was committed.</li>
        {reference?.status ? <li>This starts a new copy. To continue a stopped copy instead, use Resume.</li> : null}
      </ul>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirming(false)}>Cancel</button>
        <button type="button" className="run-button" onClick={() => { setConfirming(false); actor.send({ type: 'START_TRANSFER' }); }}><Play size={13} /> Copy now</button>
      </div>
    </Modal>}
  </div>;
}

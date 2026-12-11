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
import { Copy, Download, Play, Square } from 'lucide-react';
import { useSelector } from '@xstate/react';
import type { ExecutionStatus } from '../../models/migration';
import type { MigrationActor, MigrationSnapshot } from '../../migration/migrationMachine';
import { approvalCurrent, executionFinished } from '../../migration/project';
import { Modal } from '../ui/Modal';
import { WizardProgress } from '../wizard/Wizard';
import { SqlScript } from './ConversionParts';

export const EXECUTION_LABELS: Record<ExecutionStatus, string> = {
  running: 'Running', cancelling: 'Cancelling', cancelled: 'Cancelled before anything was applied', 'partially-applied': 'Partially applied',
  'completed-with-warnings': 'Completed with warnings', completed: 'Completed', failed: 'Failed', interrupted: 'Interrupted',
};

export const isExecuting = (snapshot: MigrationSnapshot) => snapshot.matches({ wizard: { 'create-schemas': 'watching' } });

/** Saves the script through the browser's download as `<project>.sql`. */
function download(name: string, script: string) {
  const url = URL.createObjectURL(new Blob([script + '\n'], { type: 'application/sql' }));
  const link = window.document.createElement('a');
  link.href = url;
  link.download = `${name.replace(/[<>:"/\\|?*]/g, '_') || 'migration'}.sql`;
  link.click();
  URL.revokeObjectURL(url);
}

/** Step 11: export the script (SQL export mode), or run the approved plan on the target when the user starts it. */
export function CreateSchemasStep({ actor }: { actor: MigrationActor }) {
  const document = useSelector(actor, (snapshot) => snapshot.context.document);
  const executing = useSelector(actor, isExecuting);
  const cancelling = useSelector(actor, (snapshot) => snapshot.matches({ wizard: { 'create-schemas': { watching: 'cancelling' } } }));
  const state = useSelector(actor, (snapshot) => snapshot.context.executionState);
  const error = useSelector(actor, (snapshot) => snapshot.context.executionError);
  const canStart = useSelector(actor, (snapshot) => snapshot.can({ type: 'START_EXECUTION' }));
  const targetLive = useSelector(actor, (snapshot) => Boolean(snapshot.context.sessions.target
    && snapshot.context.sessions.target.connectionId === snapshot.context.document.target?.connectionId));
  const [confirming, setConfirming] = useState(false);
  const [copied, setCopied] = useState(false);
  const result = document.conversion?.result;
  if (!result) return <p className="migration-notice">Convert the objects first (step 08).</p>;

  if (document.mode === 'sql-export') {
    return <div className="migration-creation">
      <p className="migration-notice" role="note">This is the complete script for {document.target?.probe?.product}. The wizard never runs it; review it
        and run it with your own tools.{result.plan.complete ? '' : ' Objects that still have problems are not in it.'}</p>
      <div className="migration-job-actions">
        <button type="button" className="run-button" onClick={() => download(document.project.name, result.plan.script)}><Download size={13} /> Save .sql</button>
        <button type="button" className="secondary-button" onClick={() => void navigator.clipboard?.writeText(result.plan.script).then(() => setCopied(true))}>
          <Copy size={13} /> {copied ? 'Copied' : 'Copy'}</button>
      </div>
      <SqlScript documentId={`export-${result.plan.fingerprint}`} value={result.plan.script} label="Exported SQL" dialect={result.target.dialect} readOnly />
    </div>;
  }

  const approved = approvalCurrent(document);
  const finished = executionFinished(document);
  const total = state?.progress?.total ?? null;
  const reference = document.execution;
  return <div className="migration-creation">
    {!approved && !executing && <p className="migration-notice error" role="note">The plan is not approved for its current content and options. Approve it in step 10.</p>}
    {approved && !targetLive && !executing && <p className="migration-notice" role="note">Connect to the target (step 03) to run the plan.</p>}
    {!executing && <div className="migration-job-actions">
      <button type="button" className={finished ? 'secondary-button' : 'run-button'} disabled={!canStart} onClick={() => setConfirming(true)}>
        <Play size={13} /> {finished ? 'Run the plan again' : 'Start creating objects'}</button>
      <span className="migration-muted">Nothing runs until you start it.</span>
    </div>}
    {executing && <>
      <WizardProgress label={cancelling ? 'Cancelling: stopping after the running statement' : 'Creating objects on the target'}
        completed={state?.progress?.completed ?? 0} total={total} detail={state?.progress?.current} />
      <div className="migration-job-actions">
        <button type="button" className="secondary-button" disabled={cancelling} onClick={() => actor.send({ type: 'CANCEL_EXECUTION' })}>
          <Square size={12} /> {cancelling ? 'Cancelling…' : 'Cancel'}</button>
        <span className="migration-muted">Statements that complete stay applied; cancelling does not roll them back.</span>
      </div>
    </>}
    {error && !executing && <p className="migration-notice error" role="alert">{error}</p>}
    {reference?.status && <p className={`migration-notice${reference.status === 'completed' ? '' : reference.status === 'completed-with-warnings' ? ' warning' : ' error'}`} role="status">
      Last run: {EXECUTION_LABELS[reference.status]}{state?.error ? ` — ${state.error}` : ''}.
      {reference.status === 'interrupted' ? ' The backend stopped while it ran: the last statement may or may not have taken effect. Check the target before retrying.' : ''}
      {' '}See the results in the next step.</p>}
    {state?.log && state.log.length > 0 && <section className="migration-log" aria-label="Execution log">
      <h3>Log</h3>
      <ol>{state.log.map((entry, index) => <li key={index} className={`log-${entry.level}`}>
        <time dateTime={entry.at}>{new Date(entry.at).toLocaleTimeString()}</time> <span>{entry.message}</span></li>)}</ol>
    </section>}
    {confirming && <Modal title={`Run the plan on ${document.target?.connectionName}?`} onClose={() => setConfirming(false)}
      description={`${result.plan.phases.reduce((sum, phase) => sum + phase.items.reduce((count, item) => count + item.statements.length, 0), 0)} statement(s) will run on ${String(document.target?.probe?.identity.instance)}.`}>
      <ul className="migration-prerequisites">
        <li>The target is checked again first; the run stops if it changed since it was approved.</li>
        {document.approval?.drops.length ? <li className="migration-error-text">{document.approval.drops.length} existing object(s) are dropped first.</li> : null}
        <li>{document.target?.probe?.capabilities.transactionalDdl ? 'Each statement commits when it succeeds.' : 'DDL commits immediately and cannot be rolled back.'}</li>
      </ul>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirming(false)}>Cancel</button>
        <button type="button" className="run-button" onClick={() => { setConfirming(false); actor.send({ type: 'START_EXECUTION' }); }}><Play size={13} /> Run now</button>
      </div>
    </Modal>}
  </div>;
}

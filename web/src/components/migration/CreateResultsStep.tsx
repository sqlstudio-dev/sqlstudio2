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

import { Fragment, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, RotateCcw } from 'lucide-react';
import { useSelector } from '@xstate/react';
import type { ExecutionItem, ExecutionItemStatus } from '../../models/migration';
import type { MigrationActor } from '../../migration/migrationMachine';
import { approvalCurrent, preflightCurrent, retryItems } from '../../migration/project';
import { Modal } from '../ui/Modal';
import { WizardProgress } from '../wizard/Wizard';
import { EXECUTION_LABELS } from './CreateSchemasStep';

const ITEM_LABELS: Record<ExecutionItemStatus, string> = {
  pending: 'Pending', running: 'Running', succeeded: 'Created', failed: 'Failed', skipped: 'Skipped', deferred: 'Deferred', 'not-run': 'Not run',
  uncertain: 'Uncertain',
};
const PHASES: Record<string, string> = { drop: 'Drop', schemas: 'Schema', sequences: 'Sequence', tables: 'Table', 'foreign-keys': 'Foreign keys',
  views: 'View', routines: 'Routine', triggers: 'Triggers' };
const duration = (item: ExecutionItem) => item.results.reduce((sum, result) => sum + (result.durationMs ?? 0), 0);

/** Step 12: what each object's statements did, how long they took, verification, and a safe retry of what did not apply. */
export function CreateResultsStep({ actor }: { actor: MigrationActor }) {
  const document = useSelector(actor, (snapshot) => snapshot.context.document);
  const state = useSelector(actor, (snapshot) => snapshot.context.executionState);
  const loading = useSelector(actor, (snapshot) => snapshot.matches({ wizard: { 'create-results': 'loading' } }));
  const checking = useSelector(actor, (snapshot) => snapshot.matches({ wizard: { 'create-results': 'checking' } }));
  const error = useSelector(actor, (snapshot) => snapshot.context.executionError ?? snapshot.context.preflightError);
  const canCheck = useSelector(actor, (snapshot) => snapshot.can({ type: 'PREFLIGHT' }));
  const [expanded, setExpanded] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'problems'>('problems');
  const [retrying, setRetrying] = useState(false);
  const retry = useMemo(() => state ? retryItems(state.items) : [], [state]);
  const canRetry = useSelector(actor, (snapshot) => retry.length > 0 && snapshot.can({ type: 'RETRY_EXECUTION', only: retry }));
  if (loading || !state) return loading ? <WizardProgress label="Reading the execution journal" completed={0} total={null} /> : error
    ? <p className="migration-notice error" role="alert">{error}</p> : <p className="migration-muted">No execution yet.</p>;
  const shown = state.items.filter((item) => filter === 'all' || !['succeeded', 'deferred'].includes(item.status) || item.verification?.status === 'failed');
  const preflight = preflightCurrent(document) ? document.preflight!.result : null;

  return <div className="migration-results">
    <p className={`migration-notice${state.status === 'completed' ? '' : state.status === 'completed-with-warnings' ? ' warning' : ' error'}`} role="status">
      <strong>{EXECUTION_LABELS[state.status]}</strong>{state.error ? ` — ${state.error}` : ''}
      {state.startedAt && ` · started ${new Date(state.startedAt).toLocaleString()}`}{state.finishedAt && `, finished ${new Date(state.finishedAt).toLocaleString()}`}
    </p>
    <dl className="migration-facts">
      {Object.entries(state.counts).map(([status, count]) => <div key={status}><dt>{ITEM_LABELS[status as ExecutionItemStatus] ?? status}</dt><dd>{count}</dd></div>)}
      {state.verification && <div><dt>Verification</dt><dd>{state.verification.passed} passed, {state.verification.failed} failed,
        {' '}{state.verification.unavailable} not checkable</dd></div>}
    </dl>
    {state.counts.deferred ? <p className="migration-muted">Deferred foreign keys and triggers are created after the data transfer (step 14); the migration is not
      complete until then.</p> : null}
    {state.uncertain?.length ? <p className="migration-notice error" role="note">{state.uncertain.length} statement(s) were running when the backend stopped. Whether they took effect is
      unknown: check the target before retrying.</p> : null}

    {retry.length > 0 && <section className="migration-endpoint" aria-labelledby="retry-title">
      <header><h3 id="retry-title">Retry</h3></header>
      <p>{retry.length} object step(s) did not take effect. A retry checks the target again and runs only those, with the approved options
        {document.creation.existing === 'fail' ? '; objects a failed step left behind make it stop, so consider keeping existing objects' : ''}.</p>
      <div className="migration-job-actions">
        <button type="button" className="secondary-button" disabled={!canCheck || checking} onClick={() => actor.send({ type: 'PREFLIGHT' })}>
          {checking ? 'Checking…' : 'Check the target'}</button>
        <button type="button" className="run-button" disabled={!canRetry} onClick={() => setRetrying(true)}><RotateCcw size={13} /> Retry {retry.length}</button>
        {!approvalCurrent(document) && <span className="migration-error-text">The approval no longer matches the plan or the options.</span>}
        {preflight && <span className="migration-muted">Checked {new Date(preflight.checkedAt).toLocaleTimeString()}: {preflight.existing.length} planned object(s) exist.</span>}
      </div>
    </section>}
    {error && <p className="migration-notice error" role="alert">{error}</p>}

    <div className="migration-toolbar">
      <select aria-label="Show" value={filter} onChange={(event) => setFilter(event.target.value as 'all' | 'problems')}>
        <option value="problems">What needs attention</option><option value="all">Everything</option>
      </select>
    </div>
    <table className="migration-table conversion-objects">
      <thead><tr><th scope="col"><span className="sr-only">Statements</span></th><th scope="col">Step</th><th scope="col">Object</th><th scope="col">Result</th>
        <th scope="col">Time</th><th scope="col">Verification</th></tr></thead>
      <tbody>{shown.map((item) => {
        const open = expanded === item.id;
        return <Fragment key={item.id}>
          <tr className={`execution-${item.status}`}>
            <td><button type="button" className="icon-button" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} statements of ${item.label}`}
              onClick={() => setExpanded(open ? null : item.id)}>{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</button></td>
            <td>{PHASES[item.phase] ?? item.phase}{item.manual ? ' (manual SQL)' : ''}</td>
            <th scope="row">{item.label}</th>
            <td><span className={`execution-status status-${item.status}`}>{ITEM_LABELS[item.status]}</span>{item.reason ? <p className="migration-muted">{item.reason}</p> : null}</td>
            <td>{item.results.length ? `${duration(item)} ms` : '—'}</td>
            <td>{item.verification ? `${item.verification.status}${item.verification.detail ? `: ${item.verification.detail}` : ''}` : '—'}</td>
          </tr>
          {open && <tr className="conversion-details"><td colSpan={6}>
            {item.results.length ? <ol className="execution-statements">{item.results.map((result) => <li key={`${result.index}-${result.startedAt}`}>
              <span className={`execution-status status-${result.status}`}>{result.status}</span>{result.durationMs != null ? ` ${result.durationMs} ms` : ''}
              <pre>{result.sql}</pre>
              {result.error && <p className="migration-error-text">{result.error}</p>}
            </li>)}</ol> : <pre>{item.statements.join('\n\n') || 'No statements.'}</pre>}
          </td></tr>}
        </Fragment>;
      })}</tbody>
    </table>
    {!shown.length && <p className="migration-muted">Nothing needs attention.</p>}
    {retrying && <Modal title={`Retry ${retry.length} step(s)?`} onClose={() => setRetrying(false)}
      description="Only steps that failed, did not run, or may not have run are sent. The target is checked again before the first write.">
      <ul className="migration-drop-list">{state.items.filter((item) => retry.includes(item.id)).map((item) => <li key={item.id}>{PHASES[item.phase] ?? item.phase}: {item.label}</li>)}</ul>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setRetrying(false)}>Cancel</button>
        <button type="button" className="run-button" onClick={() => { setRetrying(false); actor.send({ type: 'RETRY_EXECUTION', only: retry }); }}>Retry now</button>
      </div>
    </Modal>}
  </div>;
}

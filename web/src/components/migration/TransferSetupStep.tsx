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
import { AlertTriangle, CheckCircle2, ShieldCheck, ShieldOff, XCircle } from 'lucide-react';
import { useSelector } from '@xstate/react';
import type { RowPolicy, TransferTablePlan } from '../../models/migration';
import type { MigrationActor } from '../../migration/migrationMachine';
import { transferAnalysisCurrent, transferApprovalCurrent, transferCandidates, transferProblems, truncateToConfirm } from '../../migration/project';
import { Modal } from '../ui/Modal';
import { WizardProgress } from '../wizard/Wizard';
import { targetLabel } from './TargetOptionsStep';

const POLICIES: { id: RowPolicy; label: string; description: string; keyed?: boolean }[] = [
  { id: 'fail', label: 'Only into empty tables', description: 'The copy stops before writing if a target table already has rows. The safe default.' },
  { id: 'append', label: 'Append', description: 'Rows are added to the rows already there. Duplicate keys fail.' },
  { id: 'skip', label: 'Skip existing keys', description: 'Rows whose key already exists on the target are left as they are.', keyed: true },
  { id: 'upsert', label: 'Insert or update', description: 'Rows whose key exists are overwritten with the source values.', keyed: true },
  { id: 'truncate', label: 'Empty and copy', description: 'Every target table is emptied first. Its rows are lost; a separate confirmation names each table.' },
];
const MB = 1024 * 1024;

/** Step 13: which tables to copy and how, an analysis of both servers, and the explicit approval. Nothing is written here. */
export function TransferSetupStep({ actor }: { actor: MigrationActor }) {
  const document = useSelector(actor, (snapshot) => snapshot.context.document);
  const analyzing = useSelector(actor, (snapshot) => snapshot.matches({ wizard: { 'transfer-setup': 'analyzing' } }));
  const error = useSelector(actor, (snapshot) => snapshot.context.analyzeError);
  const canAnalyze = useSelector(actor, (snapshot) => snapshot.can({ type: 'ANALYZE_TRANSFER' }));
  const [reviewed, setReviewed] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const options = document.transferOptions;
  const candidates = transferCandidates(document);
  const analysis = transferAnalysisCurrent(document) ? document.transferAnalysis : null;
  const byKey = new Map((analysis?.tables ?? []).map((table) => [table.key, table]));
  const problems = transferProblems(document);
  const approved = transferApprovalCurrent(document);
  const set = (patch: Partial<typeof options>) => { setReviewed(false); actor.send({ type: 'SET_TRANSFER_OPTIONS', patch }); };
  const truncate = truncateToConfirm(document);
  const approve = () => { if (truncate.length) setConfirming(true); else actor.send({ type: 'APPROVE_TRANSFER', truncate: [] }); };
  const consistency = document.source?.probe?.dialect === 'mysql'
    ? 'MySQL sources are read in a consistent read-only snapshot.'
    : 'SQL Server sources are read in a snapshot only when the database allows snapshot isolation; otherwise changes during the copy may be partly copied.';

  return <div className="migration-transfer">
    {document.mode === 'data-only' && <p className="migration-notice" role="note">Data only: rows go into tables that already exist on the target.
      The analysis checks that every column fits before anything is written.</p>}

    <section aria-labelledby="transfer-tables-title">
      <h3 id="transfer-tables-title">Tables</h3>
      <div className="migration-job-actions">
        <button type="button" className={analysis ? 'secondary-button' : 'run-button'} disabled={!canAnalyze || analyzing}
          onClick={() => actor.send({ type: 'ANALYZE_TRANSFER' })}>{analysis ? 'Analyze again' : 'Analyze the tables'}</button>
        {!canAnalyze && !analyzing && <span className="migration-muted">Connect to the source and the target (steps 02-03) to analyze.</span>}
        {analysis && <span className="migration-muted">Analyzed {new Date(analysis.analyzedAt).toLocaleString()}</span>}
      </div>
      {analyzing && <WizardProgress label="Reading both sides of every table" completed={0} total={null} />}
      {error && <p className="migration-notice error" role="alert">{error}</p>}
      <table className="migration-table">
        <thead><tr><th scope="col"><span className="sr-only">Copy</span></th><th scope="col">Source → target</th><th scope="col">Rows</th>
          <th scope="col">Key</th><th scope="col">Findings</th></tr></thead>
        <tbody>{candidates.map((table) => {
          const plan = byKey.get(table.key);
          const excluded = document.transferExcluded.includes(table.key);
          return <tr key={table.key} className={excluded ? 'blocked' : ''}>
            <td><input type="checkbox" aria-label={`Copy ${table.source.schema}.${table.source.name}`} checked={!excluded}
              onChange={(event) => actor.send({ type: 'SET_TRANSFER_EXCLUDED', keys: [table.key], excluded: !event.target.checked })} /></td>
            <th scope="row">{table.source.schema}.{table.source.name} <span className="migration-muted">→ {table.target.schema}.{table.target.name}</span></th>
            <td className="migration-muted">{table.estimatedRows != null ? `~${table.estimatedRows.toLocaleString()}` : '—'}
              {plan?.targetRows ? <><br />{plan.targetRows.toLocaleString()} on the target</> : null}</td>
            <td>{plan ? plan.keys.length ? plan.keys.join(', ') : <span className="migration-warning-text">none</span> : '—'}</td>
            <td><TableFindings plan={plan} /></td>
          </tr>;
        })}</tbody>
      </table>
      {!candidates.length && <p className="migration-muted">No table can be copied: create the target tables first (steps 10-12).</p>}
    </section>

    <fieldset className="migration-modes">
      <legend>Rows already in a target table</legend>
      {POLICIES.map((item) => <label key={item.id} className={`migration-mode${options.existingRows === item.id ? ' selected' : ''}${item.id === 'truncate' ? ' destructive' : ''}`}>
        <input type="radio" name="row-policy" checked={options.existingRows === item.id} onChange={() => set({ existingRows: item.id })} />
        <span><strong>{item.label}</strong><span>{item.description}{item.keyed ? ' Needs a stable key.' : ''}</span></span>
      </label>)}
    </fieldset>

    <fieldset className="migration-transfer-options">
      <legend>Copying</legend>
      <label>Rows per batch<input type="number" min={1} max={100000} value={options.batchRows}
        onChange={(event) => set({ batchRows: Math.min(100_000, Math.max(1, Number(event.target.value) || 1)) })} /></label>
      <label>MB per batch at most<input type="number" min={1} max={512} value={Math.round(options.batchBytes / MB)}
        onChange={(event) => set({ batchBytes: Math.min(512, Math.max(1, Number(event.target.value) || 1)) * MB })} /></label>
      <label>Tables in parallel<input type="number" min={1} max={8} value={options.concurrency}
        onChange={(event) => set({ concurrency: Math.min(8, Math.max(1, Number(event.target.value) || 1)) })} /></label>
      <label>When a table fails<select value={options.errors} onChange={(event) => set({ errors: event.target.value as 'stop' | 'continue' })}>
        <option value="stop">Stop the copy</option><option value="continue">Continue with the other tables</option></select></label>
      <label className="migration-inline"><input type="checkbox" checked={options.preserveIdentity} onChange={(event) => set({ preserveIdentity: event.target.checked })} />
        Keep identity / AUTO_INCREMENT values (foreign keys rely on them)</label>
      <label className="migration-inline"><input type="checkbox" checked={options.checksum} onChange={(event) => set({ checksum: event.target.checked })} />
        Compare checksums of every row afterwards (reads each target table again)</label>
      <p className="migration-muted">Each batch is one transaction: cancelling keeps the committed batches, and the copy can resume after them.
        {' '}{options.concurrency > 1 ? 'With several tables in parallel, each table is read in its own snapshot.' : consistency}
        {document.mode === 'schema-and-data' ? ' The foreign keys and triggers deferred in step 11 are created after the rows.' : ''}</p>
    </fieldset>

    <section className={`migration-approval${approved ? ' approved' : ''}`} aria-labelledby="transfer-approval-title">
      <h3 id="transfer-approval-title">{approved ? <><ShieldCheck size={15} aria-hidden="true" /> Approved</> : 'Approval'}</h3>
      {approved ? <>
        <p>Approved {new Date(document.transferApproval!.approvedAt).toLocaleString()} for these tables and options.
          {document.transferApproval!.truncate.length ? ` ${document.transferApproval!.truncate.length} table(s) are emptied first.` : ''} Any change voids it.</p>
        <button type="button" className="secondary-button" onClick={() => actor.send({ type: 'REVOKE_TRANSFER_APPROVAL' })}><ShieldOff size={13} /> Revoke</button>
      </> : <>
        {problems.map((problem) => <p key={problem} className="migration-error-text"><AlertTriangle size={12} aria-hidden="true" /> {problem}</p>)}
        <label className="migration-inline"><input type="checkbox" checked={reviewed} disabled={problems.length > 0} onChange={(event) => setReviewed(event.target.checked)} />
          I reviewed the tables and options, and want the rows copied into {document.target?.connectionName}.</label>
        <button type="button" className="run-button" disabled={!reviewed || problems.length > 0} onClick={approve}><CheckCircle2 size={13} /> Approve the copy</button>
      </>}
    </section>

    {confirming && <TruncateConfirmation target={targetLabel(document)} tables={(analysis?.tables ?? []).filter((table) => truncate.includes(table.key))}
      onCancel={() => setConfirming(false)} onConfirm={() => { setConfirming(false); actor.send({ type: 'APPROVE_TRANSFER', truncate }); }} />}
  </div>;
}

function TableFindings({ plan }: { plan: TransferTablePlan | undefined }) {
  if (!plan) return <span className="migration-muted">Not analyzed</span>;
  if (!plan.errors.length && !plan.warnings.length) return <span className="status-succeeded"><CheckCircle2 size={12} aria-hidden="true" /> {plan.columns.length} columns</span>;
  return <>
    {plan.errors.map((text) => <p key={text} className="migration-error-text"><XCircle size={12} aria-hidden="true" /> {text}</p>)}
    {plan.warnings.map((text) => <p key={text} className="migration-warning-text"><AlertTriangle size={12} aria-hidden="true" /> {text}</p>)}
  </>;
}

function TruncateConfirmation({ target, tables, onCancel, onConfirm }: {
  target: string; tables: TransferTablePlan[]; onCancel: () => void; onConfirm: () => void;
}) {
  const [typed, setTyped] = useState('');
  return <Modal title={`Empty ${tables.length} table(s) on ${target}?`} onClose={onCancel}
    description="Every row of these tables is deleted before the copy. The wizard cannot bring them back; take a backup first.">
    <ul className="migration-drop-list">{tables.map((table) => <li key={table.key}>{table.label} — {(table.targetRows ?? 0).toLocaleString()} rows</li>)}</ul>
    <label>Type <strong>{target}</strong> to confirm
      <input value={typed} onChange={(event) => setTyped(event.target.value)} aria-label={`Type ${target} to confirm`} autoComplete="off" /></label>
    <div className="dialog-actions">
      <button type="button" className="secondary-button" onClick={onCancel}>Cancel</button>
      <button type="button" className="run-button danger-button" disabled={typed !== target} onClick={onConfirm}>Approve emptying these tables</button>
    </div>
  </Modal>;
}

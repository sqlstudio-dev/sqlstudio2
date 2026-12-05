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
import { AlertTriangle, CheckCircle2, ShieldCheck, ShieldOff } from 'lucide-react';
import { useSelector } from '@xstate/react';
import type { ErrorPolicy, ExistingPolicy, MigrationProjectDocument, PreflightResult } from '../../models/migration';
import type { MigrationActor } from '../../migration/migrationMachine';
import { approvalCurrent, approvalProblems, dropsToConfirm, preflightCurrent } from '../../migration/project';
import { Modal } from '../ui/Modal';
import { WizardProgress } from '../wizard/Wizard';
import { SqlScript } from './ConversionParts';

const EXISTING: { id: ExistingPolicy; label: string; description: string }[] = [
  { id: 'fail', label: 'Stop if anything exists', description: 'Nothing is created when a planned object already exists on the target. The safe default.' },
  { id: 'skip', label: 'Keep existing objects', description: 'Existing objects are left as they are and skipped; their keys and triggers are not added.' },
  { id: 'drop', label: 'Drop and recreate', description: 'Existing objects are dropped first. Their data is lost and cannot be recovered by the wizard.' },
];
const ERRORS: { id: ErrorPolicy; label: string; description: string }[] = [
  { id: 'stop', label: 'Stop at the first error', description: 'Statements after a failure do not run.' },
  { id: 'continue', label: 'Continue with independent objects', description: 'Objects that depend on a failed one are skipped; the others are created.' },
];

/** The target's name as the user types it to confirm a destructive run: database on SQL Server, server otherwise. */
export const targetLabel = (document: MigrationProjectDocument) => {
  const identity = document.target?.probe?.identity;
  return String(identity?.database || identity?.instance || document.target?.connectionName || '');
};

/** Step 10: how objects are created, a check of the target, the complete plan, and the explicit approval. Nothing runs. */
export function TargetOptionsStep({ actor }: { actor: MigrationActor }) {
  const document = useSelector(actor, (snapshot) => snapshot.context.document);
  const checking = useSelector(actor, (snapshot) => snapshot.matches({ wizard: { 'target-options': 'checking' } }));
  const error = useSelector(actor, (snapshot) => snapshot.context.preflightError);
  const canCheck = useSelector(actor, (snapshot) => snapshot.can({ type: 'PREFLIGHT' }));
  const [reviewed, setReviewed] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [showSql, setShowSql] = useState(false);
  const result = document.conversion?.result;
  const options = document.creation;
  const exportOnly = document.mode === 'sql-export';
  const approved = approvalCurrent(document);
  const problems = approvalProblems(document);
  const preflight = preflightCurrent(document) ? document.preflight!.result : null;
  const drops = dropsToConfirm(document);
  const statements = result?.plan.phases.reduce((sum, phase) => sum + phase.items.reduce((count, item) => count + item.statements.length, 0), 0) ?? 0;
  const set = (patch: Partial<typeof options>) => { setReviewed(false); actor.send({ type: 'SET_CREATION_OPTIONS', patch }); };
  const approve = () => { if (drops.length) setConfirming(true); else actor.send({ type: 'APPROVE', drops: [] }); };

  if (!result) return <p className="migration-notice">Convert the objects first (step 08).</p>;
  return <div className="migration-creation">
    {exportOnly ? <p className="migration-notice" role="note">SQL script export: the next step writes the script for you to run yourself.
      The wizard never executes it, so no approval is needed.</p> : <>
      <fieldset className="migration-modes">
        <legend>When a planned object already exists on the target</legend>
        {EXISTING.map((item) => <label key={item.id} className={`migration-mode${options.existing === item.id ? ' selected' : ''}${item.id === 'drop' ? ' destructive' : ''}`}>
          <input type="radio" name="existing-policy" checked={options.existing === item.id} onChange={() => set({ existing: item.id })} />
          <span><strong>{item.label}</strong><span>{item.description}</span></span>
        </label>)}
      </fieldset>
      <fieldset className="migration-modes">
        <legend>When a statement fails</legend>
        {ERRORS.map((item) => <label key={item.id} className={`migration-mode${options.errors === item.id ? ' selected' : ''}`}>
          <input type="radio" name="error-policy" checked={options.errors === item.id} onChange={() => set({ errors: item.id })} />
          <span><strong>{item.label}</strong><span>{item.description}</span></span>
        </label>)}
      </fieldset>
      <label className="migration-inline"><input type="checkbox" checked={options.verify} onChange={(event) => set({ verify: event.target.checked })} />
        Verify every created object in the target&apos;s catalog afterwards</label>
      <p className="migration-muted">{document.target?.probe?.capabilities.transactionalDdl
        ? 'Each statement is committed when it succeeds; cancelling stops further statements but keeps what was applied.'
        : `${document.target?.probe?.product ?? 'The target'} commits every DDL statement immediately, so a partly applied run cannot be rolled back.`}
        {document.mode === 'schema-and-data' ? ' Foreign keys and triggers are created after the data transfer.' : ''}</p>
    </>}

    <section className="conversion-plan" aria-labelledby="creation-plan-title">
      <h3 id="creation-plan-title">The plan</h3>
      <p className="migration-muted">{statements} statement(s) on {document.target?.connectionName} ({document.target?.probe?.product} {document.target?.probe?.version}) ·
        fingerprint {result.plan.fingerprint.slice(0, 12)}</p>
      <ol className="conversion-phases">{result.plan.phases.map((phase) => <li key={phase.id}><strong>{phase.label}</strong>{' '}
        <span className="migration-muted">{phase.items.length} object(s)</span>
        {phase.items.some((item) => item.manual) && <span className="migration-badge">contains manual SQL</span>}</li>)}</ol>
      <button type="button" className="secondary-button" aria-expanded={showSql} onClick={() => setShowSql((value) => !value)}>{showSql ? 'Hide SQL' : 'Review SQL'}</button>
      {showSql && <SqlScript documentId={`approve-${result.plan.fingerprint}`} value={result.plan.script} label="Plan SQL" dialect={result.target.dialect} readOnly />}
    </section>

    {!exportOnly && <section className="migration-endpoint" aria-labelledby="preflight-title">
      <header>
        <h3 id="preflight-title">Target check</h3>
        <button type="button" className={preflight ? 'secondary-button' : 'run-button'} disabled={!canCheck || checking}
          onClick={() => actor.send({ type: 'PREFLIGHT' })}>{preflight ? 'Check again' : 'Check the target'}</button>
      </header>
      {!canCheck && !checking && <p className="migration-notice">Connect to the target (step 03) to check it.</p>}
      {checking && <WizardProgress label="Checking the target's identity, privileges and existing objects" completed={0} total={null} />}
      {error && <p className="migration-notice error" role="alert">{error}</p>}
      {preflight && <PreflightSummary result={preflight} labels={labelsOf(document)} policy={options.existing} />}
    </section>}

    {!exportOnly && <section className={`migration-approval${approved ? ' approved' : ''}`} aria-labelledby="approval-title">
      <h3 id="approval-title">{approved ? <><ShieldCheck size={15} aria-hidden="true" /> Approved</> : 'Approval'}</h3>
      {approved ? <>
        <p>Approved {new Date(document.approval!.approvedAt).toLocaleString()} for this plan and these options.
          {document.approval!.drops.length ? ` ${document.approval!.drops.length} existing object(s) will be dropped.` : ''} Any change voids it.</p>
        <button type="button" className="secondary-button" onClick={() => actor.send({ type: 'REVOKE_APPROVAL' })}><ShieldOff size={13} /> Revoke</button>
      </> : <>
        {problems.map((problem) => <p key={problem} className="migration-error-text"><AlertTriangle size={12} aria-hidden="true" /> {problem}</p>)}
        <label className="migration-inline"><input type="checkbox" checked={reviewed} onChange={(event) => setReviewed(event.target.checked)} disabled={problems.length > 0} />
          I reviewed the plan and its SQL, including manual SQL, and want it run on {document.target?.connectionName}.</label>
        <button type="button" className="run-button" disabled={!reviewed || problems.length > 0} onClick={approve}><CheckCircle2 size={13} /> Approve the plan</button>
      </>}
    </section>}

    {confirming && <DropConfirmation target={targetLabel(document)} objects={drops.map((key) => labelsOf(document).get(key) ?? key)}
      onCancel={() => setConfirming(false)} onConfirm={() => { setConfirming(false); actor.send({ type: 'APPROVE', drops }); }} />}
  </div>;
}

const labelsOf = (document: MigrationProjectDocument) =>
  new Map((document.conversion?.result.objects ?? []).map((item) => [item.key, `${item.targetSchema}.${item.targetName}`]));

function PreflightSummary({ result, labels, policy }: { result: PreflightResult; labels: Map<string, string>; policy: ExistingPolicy }) {
  return <>
    <dl className="migration-facts">
      <div><dt>Server</dt><dd>{String(result.identity.instance)}</dd></div>
      <div><dt>Database</dt><dd>{String(result.identity.database ?? '—')}</dd></div>
      <div><dt>Checked</dt><dd>{new Date(result.checkedAt).toLocaleString()}</dd></div>
    </dl>
    {result.problems.map((problem) => <p key={problem} className="migration-notice error" role="alert">{problem}</p>)}
    {!result.problems.length && <p className="migration-session live">Identity and required privileges confirmed.</p>}
    {result.existing.length > 0 ? <div className={`migration-notice ${policy === 'fail' ? 'error' : 'warning'}`} role="note">
      <p>{result.existing.length} planned object(s) already exist: {policy === 'fail' ? 'nothing can be created with the current option.'
        : policy === 'skip' ? 'they will be kept and skipped.' : 'they will be dropped after a separate confirmation.'}</p>
      <ul>{result.existing.slice(0, 20).map((key) => <li key={key}>{labels.get(key) ?? key}</li>)}</ul>
      {result.existing.length > 20 && <p>…and {result.existing.length - 20} more.</p>}
    </div> : <p className="migration-muted">None of the planned objects exists on the target.</p>}
    {result.unknown.length > 0 && <p className="migration-muted">{result.unknown.length} object(s) (triggers written by hand) cannot be checked in the catalog.</p>}
  </>;
}

/** The separate confirmation of a destructive run: it names the target and every object, and needs the target typed. */
function DropConfirmation({ target, objects, onCancel, onConfirm }: { target: string; objects: string[]; onCancel: () => void; onConfirm: () => void }) {
  const [typed, setTyped] = useState('');
  return <Modal title={`Drop ${objects.length} object(s) on ${target}?`} onClose={onCancel}
    description="These existing objects and all their data are dropped before anything is created. This cannot be undone by the wizard; take a backup first.">
    <ul className="migration-drop-list">{objects.map((name) => <li key={name}>{name}</li>)}</ul>
    <label>Type <strong>{target}</strong> to confirm
      <input value={typed} onChange={(event) => setTyped(event.target.value)} aria-label={`Type ${target} to confirm`} autoComplete="off" /></label>
    <div className="dialog-actions">
      <button type="button" className="secondary-button" onClick={onCancel}>Cancel</button>
      <button type="button" className="run-button danger-button" disabled={typed !== target} onClick={onConfirm}>Approve dropping these objects</button>
    </div>
  </Modal>;
}

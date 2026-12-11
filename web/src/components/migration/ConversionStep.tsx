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
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { useSelector } from '@xstate/react';
import type { ConversionStatus, ConvertedObject } from '../../models/migration';
import type { MigrationActor, MigrationSnapshot } from '../../migration/migrationMachine';
import { conversionCurrent } from '../../migration/project';
import { WizardProgress } from '../wizard/Wizard';
import { ColumnMappings, ConversionBadge, ConversionMessages, objectStatus, SqlScript } from './ConversionParts';

const ORDER: (ConversionStatus | 'excluded')[] = ['failed', 'unsupported', 'warning', 'manually-resolved', 'converted', 'excluded'];
const KIND_LABELS: Record<ConvertedObject['kind'], string> = { table: 'Table', view: 'View', routine: 'Routine', sequence: 'Sequence', trigger: 'Trigger' };

/** Whether the step is converting right now. */
export const isConverting = (snapshot: MigrationSnapshot) =>
  snapshot.matches({ wizard: { migration: 'converting' } }) || snapshot.matches({ wizard: { 'manual-editing': 'converting' } });

/** Step 08: what each object becomes on the target, what needs attention, and the ordered plan. Nothing runs. */
export function ConversionStep({ actor }: { actor: MigrationActor }) {
  const conversion = useSelector(actor, (snapshot) => snapshot.context.document.conversion);
  const current = useSelector(actor, (snapshot) => conversionCurrent(snapshot.context.document));
  const converting = useSelector(actor, isConverting);
  const error = useSelector(actor, (snapshot) => snapshot.context.convertError);
  const canConvert = useSelector(actor, (snapshot) => snapshot.can({ type: 'CONVERT' }));
  const [filter, setFilter] = useState<ConversionStatus | 'excluded' | 'all' | 'attention'>('attention');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [showScript, setShowScript] = useState(false);
  const result = conversion?.result;
  const objects = useMemo(() => [...result?.objects ?? []].sort((a, b) =>
    ORDER.indexOf(objectStatus(a)) - ORDER.indexOf(objectStatus(b)) || a.key.localeCompare(b.key)), [result]);
  const shown = objects.filter((item) => filter === 'all' ? true : filter === 'attention'
    ? ['failed', 'unsupported', 'warning'].includes(objectStatus(item)) : objectStatus(item) === filter);

  return <div className="migration-conversion">
    <div className="migration-job-actions">
      <button type="button" className={current ? 'secondary-button' : 'run-button'} disabled={!canConvert || converting} onClick={() => actor.send({ type: 'CONVERT' })}>
        <RefreshCw size={13} /> {current ? 'Convert again' : 'Convert'}</button>
      {result && <span className="migration-muted">Validated against {result.target.product} {result.target.version}
        {result.target.live ? ' (connected)' : ' (offline: connect the target to use its own collations and engines)'}
        {conversion && ` · ${new Date(conversion.convertedAt).toLocaleString()}`}</span>}
    </div>
    {converting && <WizardProgress label="Converting definitions and planning" completed={0} total={null} />}
    {error && !converting && <p className="migration-notice error" role="alert">{error}</p>}
    {result && !current && !converting && <p className="migration-notice warning" role="note">The selection or the edits changed since this conversion. Convert again.</p>}
    {result && <>
      <div className="conversion-summary" role="group" aria-label="Filter objects by status">
        <button type="button" className={`conversion-filter${filter === 'attention' ? ' active' : ''}`} aria-pressed={filter === 'attention'}
          onClick={() => setFilter('attention')}>Needs attention</button>
        <button type="button" className={`conversion-filter${filter === 'all' ? ' active' : ''}`} aria-pressed={filter === 'all'}
          onClick={() => setFilter('all')}>All {objects.length}</button>
        {ORDER.filter((status) => result.summary[status]).map((status) => <button key={status} type="button" aria-pressed={filter === status}
          className={`conversion-filter${filter === status ? ' active' : ''}`} onClick={() => setFilter(status)}>
          <ConversionBadge status={status} /> {result.summary[status]}</button>)}
      </div>
      {!result.plan.complete && <p className="migration-notice error" role="note">{result.plan.blocked.length} object(s) cannot be created as converted.
        Resolve them (edit, write manual SQL) or exclude them in Manual Editing.</p>}
      <table className="migration-table conversion-objects">
        <thead><tr><th scope="col"><span className="sr-only">Details</span></th><th scope="col">Object</th><th scope="col">Target</th>
          <th scope="col">Status</th><th scope="col">Findings</th></tr></thead>
        <tbody>{shown.map((item) => {
          const open = expanded === item.key;
          const errors = item.messages.filter((message) => message.severity === 'error').length;
          const warnings = item.messages.filter((message) => message.severity === 'warning').length;
          return <Fragment key={item.key}>
            <tr className={open ? 'selected' : ''}>
              <td><button type="button" className="icon-button" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} details of ${item.schema}.${item.name}`}
                onClick={() => setExpanded(open ? null : item.key)}>{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</button></td>
              <th scope="row"><span className="migration-muted">{KIND_LABELS[item.kind]}</span> {item.schema}.{item.name}</th>
              <td>{item.targetSchema}.{item.targetName}</td>
              <td><ConversionBadge status={objectStatus(item)} /></td>
              <td className="migration-muted">{errors ? `${errors} error(s) ` : ''}{warnings ? `${warnings} warning(s)` : ''}</td>
            </tr>
            {open && <tr className="conversion-details"><td colSpan={5}>
              <ConversionMessages messages={item.messages} />
              <ColumnMappings columns={item.columns} />
            </td></tr>}
          </Fragment>;
        })}</tbody>
      </table>
      {!shown.length && <p className="migration-muted">No object with this status.</p>}
      <section className="conversion-plan" aria-labelledby="conversion-plan-title">
        <h3 id="conversion-plan-title">Creation plan</h3>
        <p className="migration-muted">Base tables first; foreign keys are added after all tables{' '}
          (after the data in schema-and-data migrations), then views, routines and triggers. Order is deterministic · {result.plan.fingerprint.slice(0, 12)}</p>
        <ol className="conversion-phases">{result.plan.phases.map((phase) => <li key={phase.id}>
          <strong>{phase.label}</strong> <span className="migration-muted">{phase.items.length} object(s), {phase.items.reduce((sum, item) => sum + item.statements.length, 0)} statement(s)</span>
        </li>)}</ol>
        <button type="button" className="secondary-button" aria-expanded={showScript} onClick={() => setShowScript((value) => !value)}>
          {showScript ? 'Hide SQL' : 'Show SQL'}</button>
        {showScript && <SqlScript documentId={`plan-${result.plan.fingerprint}`} value={result.plan.script} label="Generated target SQL"
          dialect={result.target.dialect} readOnly />}
      </section>
    </>}
    {!result && !converting && !error && <p className="migration-muted">Convert to see what each object becomes on the target.</p>}
  </div>;
}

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

import { Play, RefreshCw, Square } from 'lucide-react';
import { useSelector } from '@xstate/react';
import type { IntrospectionSnapshot, JobLogEntry, SchemaListSnapshot } from '../../models/migration';
import type { JobStep, MigrationActor } from '../../migration/migrationMachine';
import { introspectionCurrent, schemaListCurrent } from '../../migration/project';
import { WizardProgress } from '../wizard/Wizard';

const TITLES: Record<JobStep, { run: string; progress: string }> = {
  'fetch-schemas': { run: 'Fetch schema lists', progress: 'Reading the schema lists' },
  'reverse-engineer': { run: 'Read selected schemas', progress: 'Reading object definitions' },
};

/**
 * Fetch Schemas List and Reverse Engineer Source: start, watch, cancel and retry a backend metadata job, with its log and
 * a summary of the result kept in the project.
 */
export function JobStepView({ actor, step, ready }: { actor: MigrationActor; step: JobStep; ready: boolean }) {
  const phase = useSelector(actor, (snapshot) => {
    const value = (snapshot.value as { wizard: Record<string, unknown> }).wizard[step];
    return typeof value === 'string' ? value : value && typeof value === 'object' && 'running' in value ? 'running' : 'idle';
  });
  const cancelling = useSelector(actor, (snapshot) => snapshot.matches({ wizard: { [step]: { running: 'cancelling' } } }));
  const job = useSelector(actor, (snapshot) => snapshot.context.job);
  const jobError = useSelector(actor, (snapshot) => snapshot.context.jobError);
  const canStart = useSelector(actor, (snapshot) => snapshot.can({ type: 'START_JOB' }));
  const document = useSelector(actor, (snapshot) => snapshot.context.document);
  const running = phase === 'running';
  const current = step === 'fetch-schemas' ? schemaListCurrent(document) : introspectionCurrent(document);
  const log: JobLogEntry[] = job?.log ?? [];
  const titles = TITLES[step];

  return <div className="migration-job">
    {!ready && !running && <p className="migration-notice" role="note">
      {step === 'fetch-schemas' ? 'Connect to the source and the target (steps 02 and 03) to read their schema lists.'
        : 'Connect to the source (step 02) to read the selected schemas.'}
      {current ? ' The result read earlier is shown below.' : ''}</p>}
    <div className="migration-job-actions">
      {running
        ? <button type="button" className="secondary-button" disabled={cancelling} onClick={() => actor.send({ type: 'CANCEL_JOB' })}>
          <Square size={12} /> {cancelling ? 'Cancelling…' : 'Cancel'}</button>
        : <button type="button" className={current ? 'secondary-button' : 'run-button'} disabled={!canStart}
          onClick={() => actor.send({ type: 'START_JOB' })}>
          {current || phase === 'failed' ? <RefreshCw size={13} /> : <Play size={13} />} {phase === 'failed' ? 'Retry' : current ? 'Read again' : titles.run}
        </button>}
    </div>
    {running && <WizardProgress label={cancelling ? 'Cancelling — waiting for the backend to stop' : titles.progress}
      completed={job?.progress.completed ?? 0} total={job?.progress.total ?? null} detail={job?.progress.current} />}
    {jobError && !running && <p className="migration-notice error" role="alert">{jobError}</p>}
    {job && job.status === 'cancelled' && !running && <p className="migration-notice" role="status">Cancelled. Nothing read by that run was kept.</p>}
    {step === 'fetch-schemas' && current && document.schemaList && <SchemaListSummary snapshot={document.schemaList} />}
    {step === 'reverse-engineer' && current && document.introspection && <IntrospectionSummary snapshot={document.introspection} />}
    {log.length > 0 && <section className="migration-log" aria-label="Job log">
      <h3>Log{job ? ` · ${job.status}${job.finishedAt ? ` · ${(job.elapsedMs / 1000).toFixed(1)} s` : ''}` : ''}</h3>
      <ol>{log.map((entry, index) => <li key={index} className={`log-${entry.level}`}>
        <time dateTime={entry.at}>{new Date(entry.at).toLocaleTimeString()}</time> <span>{entry.message}</span>
      </li>)}</ol>
    </section>}
  </div>;
}

function SchemaListSummary({ snapshot }: { snapshot: SchemaListSnapshot }) {
  const { source, target } = snapshot.result;
  const describe = (schemas: { system: boolean }[]) => `${schemas.length} schemas, ${schemas.filter((schema) => schema.system).length} owned by the server`;
  return <section className="migration-result" aria-label="Schema lists">
    <h3>Read {new Date(snapshot.fetchedAt).toLocaleString()}</h3>
    <dl className="migration-facts">
      <div><dt>Source</dt><dd>{describe(source.schemas)}{source.catalog ? ` in database ${source.catalog}` : ''}</dd></div>
      {target && <div><dt>Target</dt><dd>{describe(target.schemas)}{target.catalog ? ` in database ${target.catalog}` : ''}</dd></div>}
    </dl>
  </section>;
}

function IntrospectionSummary({ snapshot }: { snapshot: IntrospectionSnapshot }) {
  const { result } = snapshot;
  return <section className="migration-result" aria-label="Objects read">
    <h3>{result.product} {result.version} · read {new Date(snapshot.fetchedAt).toLocaleString()}</h3>
    <table className="migration-table">
      <thead><tr><th scope="col">Schema</th><th scope="col">Tables</th><th scope="col">Views</th><th scope="col">Routines</th><th scope="col">Sequences</th>
        <th scope="col">Failed</th><th scope="col">Warnings</th></tr></thead>
      <tbody>{result.schemas.map((schema) => {
        const objects = [...schema.tables, ...schema.views, ...schema.routines];
        return <tr key={schema.name}>
          <th scope="row">{schema.name}</th><td>{schema.tables.length}</td><td>{schema.views.length}</td><td>{schema.routines.length}</td>
          <td>{schema.sequences.length}</td>
          <td className={objects.some((item) => item.status === 'failed') ? 'migration-error-text' : ''}>{objects.filter((item) => item.status === 'failed').length}</td>
          <td>{objects.filter((item) => item.status === 'warning').length}</td>
        </tr>;
      })}</tbody>
    </table>
    {result.notes.map((note) => <p key={note} className="migration-muted">{note}</p>)}
  </section>;
}

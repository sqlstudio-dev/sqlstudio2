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

import { useMemo, useState, type KeyboardEvent } from 'react';
import { Ban, Code2, PencilRuler, RotateCcw, Undo2 } from 'lucide-react';
import { useSelector } from '@xstate/react';
import type { EndpointSpec } from '../../api/migrationsApi';
import type { ConversionStatus, ConvertedObject } from '../../models/migration';
import type { MigrationActor } from '../../migration/migrationMachine';
import { WizardProgress } from '../wizard/Wizard';
import { ColumnMappings, ConversionBadge, ConversionMessages, objectStatus, SqlScript } from './ConversionParts';
import { isConverting } from './ConversionStep';
import { MigrationTableEditor } from './MigrationTableEditor';

type Filter = 'attention' | 'all' | 'edited' | 'excluded';
type Tab = 'findings' | 'target' | 'source' | 'columns';
const ATTENTION: (ConversionStatus | 'excluded')[] = ['failed', 'unsupported', 'warning'];

const scriptOf = (statements: string[], dialect: string) => statements.join(dialect === 'tsql' ? '\nGO\n\n' : '\n\n');

/** Step 09: review every converted object; edit tables, write or replace SQL, exclude objects, and reset edits. */
export function ManualEditingStep({ actor }: { actor: MigrationActor }) {
  const document = useSelector(actor, (snapshot) => snapshot.context.document);
  const sessions = useSelector(actor, (snapshot) => snapshot.context.sessions);
  const converting = useSelector(actor, isConverting);
  const error = useSelector(actor, (snapshot) => snapshot.context.convertError);
  const result = document.conversion?.result;
  const [filter, setFilter] = useState<Filter>('attention');
  const [search, setSearch] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const objects = useMemo(() => result?.objects ?? [], [result]);
  const needle = search.trim().toLowerCase();
  const shown = objects.filter((item) => (!needle || `${item.schema}.${item.name}`.toLowerCase().includes(needle))
    && (filter === 'all' || (filter === 'attention' ? ATTENTION.includes(objectStatus(item)) : filter === 'edited' ? Boolean(document.overrides[item.key]) : item.excluded)));
  const selected = objects.find((item) => item.key === selectedKey) ?? shown[0] ?? null;
  if (!result) return <p className="migration-notice">Convert the objects first (step 08).</p>;
  const target = document.target?.probe;
  const targetSpec: EndpointSpec | null = target ? { engine: target.engine, product: target.product, versionNumbers: target.versionNumbers,
    sessionId: sessions.target && sessions.target.connectionId === document.target?.connectionId ? sessions.target.sessionId : null } : null;
  const onListKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = event.key === 'ArrowDown' ? shown[index + 1] : event.key === 'ArrowUp' ? shown[index - 1] : undefined;
    if (!next) return;
    event.preventDefault();
    setSelectedKey(next.key);
    window.document.getElementById(`edit-object-${next.key}`)?.focus();
  };

  return <div className="migration-editing">
    {converting && <WizardProgress label="Converting the edits" completed={0} total={null} />}
    {error && !converting && <p className="migration-notice error" role="alert">{error}</p>}
    <p className={`migration-notice${result.plan.complete ? '' : ' error'}`} role="status">{result.plan.complete
      ? 'Every included object can be created. Edits are kept when you convert again.'
      : `${result.plan.blocked.length} object(s) still block the plan: resolve or exclude them.`}</p>
    <div className="migration-editing-body">
      <div className="migration-editing-list">
        <div className="migration-toolbar">
          <input type="search" placeholder="Filter objects" aria-label="Filter objects" value={search} onChange={(event) => setSearch(event.target.value)} />
          <select aria-label="Show" value={filter} onChange={(event) => setFilter(event.target.value as Filter)}>
            <option value="attention">Needs attention</option><option value="all">All objects</option>
            <option value="edited">Edited</option><option value="excluded">Excluded</option>
          </select>
        </div>
        <ul aria-label="Converted objects">{shown.map((item, index) => <li key={item.key}>
          <button type="button" id={`edit-object-${item.key}`} className={`migration-edit-item${selected?.key === item.key ? ' active' : ''}`}
            aria-current={selected?.key === item.key || undefined} tabIndex={selected?.key === item.key ? 0 : -1}
            onClick={() => setSelectedKey(item.key)} onKeyDown={(event) => onListKey(event, index)}>
            <span>{item.schema}.{item.name}</span><ConversionBadge status={objectStatus(item)} />
          </button>
        </li>)}</ul>
        {!shown.length && <p className="migration-muted">Nothing to show with this filter.</p>}
      </div>
      {selected && targetSpec && <ObjectEditor key={selected.key} actor={actor} item={selected} dialect={result.target.dialect}
        sourceDialect={document.source?.probe?.dialect ?? result.target.dialect}
        targetName={document.target?.connectionName ?? ''} targetSpec={targetSpec} projectId={document.project.id} edited={Boolean(document.overrides[selected.key])}
        others={objects.filter((other) => other.kind === 'table' && other.key !== selected.key && !other.excluded && other.draft).map((other) => other.draft!)} />}
    </div>
  </div>;
}

function ObjectEditor({ actor, item, dialect, sourceDialect, targetName, targetSpec, projectId, edited, others }: {
  actor: MigrationActor; item: ConvertedObject; dialect: string; sourceDialect: string; targetName: string; targetSpec: EndpointSpec; projectId: string; edited: boolean;
  others: NonNullable<ConvertedObject['draft']>[];
}) {
  const [tab, setTab] = useState<Tab>(item.blocking ? 'findings' : 'target');
  const [manual, setManual] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const generated = scriptOf(item.targetSql, dialect);
  const tabs: [Tab, string][] = [['findings', 'Findings'], ['target', 'Target SQL'], ['source', 'Source SQL'], ...(item.columns.length ? [['columns', 'Columns'] as [Tab, string]] : [])];
  const send = actor.send;
  const startManual = () => setManual(generated || `-- Write the ${dialect === 'tsql' ? 'SQL Server' : 'MySQL'} definition of ${item.targetSchema}.${item.targetName}.\n`);
  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const index = tabs.findIndex(([id]) => id === tab);
    const next = event.key === 'ArrowRight' ? tabs[(index + 1) % tabs.length] : event.key === 'ArrowLeft' ? tabs[(index - 1 + tabs.length) % tabs.length] : undefined;
    if (!next) return;
    event.preventDefault();
    setTab(next[0]);
    window.document.getElementById(`object-tab-${next[0]}`)?.focus();
  };

  return <section className="migration-object-editor" aria-label={`${item.schema}.${item.name}`}>
    <header>
      <div>
        <h3>{item.schema}.{item.name} <span className="migration-muted">→ {item.targetSchema}.{item.targetName}</span></h3>
        <ConversionBadge status={objectStatus(item)} />
      </div>
      <div className="migration-job-actions">
        {item.kind === 'table' && item.draft && item.overridden !== 'sql' && !item.excluded &&
          <button type="button" className="secondary-button" onClick={() => setEditing(true)}><PencilRuler size={13} /> Edit table…</button>}
        {!item.excluded && manual === null && <button type="button" className="secondary-button" onClick={() => { setTab('target'); startManual(); }}>
          <Code2 size={13} /> {item.overridden === 'sql' ? 'Edit manual SQL' : 'Write manual SQL'}</button>}
        <button type="button" className="secondary-button" onClick={() => send({ type: 'SET_OVERRIDE', key: item.key, change: { excluded: !item.excluded } })}>
          {item.excluded ? <Undo2 size={13} /> : <Ban size={13} />} {item.excluded ? 'Include' : 'Exclude'}</button>
        {edited && <button type="button" className="secondary-button" onClick={() => { setManual(null); send({ type: 'RESET_OVERRIDE', key: item.key }); }}>
          <RotateCcw size={13} /> Reset to generated</button>}
      </div>
    </header>
    <div className="migration-tabs" role="tablist" aria-label="Object details">
      {tabs.map(([id, label]) => <button key={id} type="button" role="tab" id={`object-tab-${id}`} aria-selected={tab === id} tabIndex={tab === id ? 0 : -1}
        aria-controls={`object-panel-${id}`} className={tab === id ? 'active' : ''} onClick={() => setTab(id)} onKeyDown={onTabKey}>{label}</button>)}
    </div>
    <div role="tabpanel" id={`object-panel-${tab}`} aria-labelledby={`object-tab-${tab}`} className="migration-tab-panel">
      {tab === 'findings' && <ConversionMessages messages={item.messages} />}
      {tab === 'columns' && <ColumnMappings columns={item.columns} />}
      {tab === 'source' && (item.sourceSql
        ? <SqlScript documentId={`source-${item.key}`} value={item.sourceSql} label="Source SQL" dialect={sourceDialect} readOnly />
        : <p className="migration-muted">The source definition is not available.</p>)}
      {tab === 'target' && (manual !== null ? <>
        <p className="migration-notice warning" role="note">Manual SQL runs exactly as written on the target. Review it like any script; it replaces the
          generated SQL of this object{item.kind === 'table' ? ', including its keys, checks and triggers' : ''}.</p>
        <SqlScript documentId={`manual-${item.key}`} value={manual} label="Manual target SQL" dialect={dialect} readOnly={false} onChange={setManual} />
        <div className="migration-job-actions">
          <button type="button" className="run-button" disabled={!manual.trim()} onClick={() => {
            send({ type: 'SET_OVERRIDE', key: item.key, change: { sql: manual, draft: undefined } }); setManual(null);
          }}>Use this SQL</button>
          <button type="button" className="secondary-button" onClick={() => setManual(null)}>Cancel</button>
        </div>
      </> : generated
        ? <SqlScript documentId={`target-${item.key}-${generated.length}`} value={generated} label="Target SQL" dialect={dialect} readOnly />
        : <p className="migration-muted">{item.excluded ? 'Excluded objects are not created.' : 'No SQL until the problems in Findings are resolved.'}</p>)}
    </div>
    {editing && item.draft && <MigrationTableEditor projectId={projectId} targetName={targetName} target={targetSpec} draft={item.draft} others={others}
      onClose={() => setEditing(false)} onApply={(draft) => {
        setEditing(false);
        send({ type: 'SET_OVERRIDE', key: item.key, change: { draft, sql: undefined, basis: item.basis } });
      }} />}
  </section>;
}

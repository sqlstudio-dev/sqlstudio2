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

import { memo, useMemo, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, XCircle } from 'lucide-react';
import { useSelector } from '@xstate/react';
import type { IntrospectedSchema, IntrospectedTable, MigrationProjectDocument } from '../../models/migration';
import type { MigrationActor } from '../../migration/migrationMachine';
import { includedObjects, missingDependencies, sourceObjects, type ObjectKind, type SourceObject } from '../../migration/project';

const GROUPS: { kind: ObjectKind; label: string }[] = [
  { kind: 'table', label: 'Tables' }, { kind: 'view', label: 'Views' }, { kind: 'routine', label: 'Routines' },
];
type Filter = 'all' | 'problems' | 'excluded';

/** Tri-state checkbox: checked, unchecked, or mixed when only some of its objects are included. */
function GroupCheckbox({ label, included, total, onChange }: { label: string; included: number; total: number; onChange: (checked: boolean) => void }) {
  return <input type="checkbox" aria-label={label} checked={total > 0 && included === total} disabled={!total}
    aria-checked={included > 0 && included < total ? 'mixed' : included === total && total > 0}
    ref={(element) => { if (element) element.indeterminate = included > 0 && included < total; }}
    onChange={(event) => onChange(event.target.checked)} />;
}

/** Hierarchical object selection: schema → kind → object, with counts, filters, dependencies and problem indicators. */
export function SourceObjectsStep({ actor }: { actor: MigrationActor }) {
  const document = useSelector(actor, (snapshot) => snapshot.context.document);
  const [filter, setFilter] = useState('');
  const [show, setShow] = useState<Filter>('all');
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const excluded = useMemo(() => new Set(document.excludedObjects), [document.excludedObjects]);
  const missing = useMemo(() => missingDependencies(document), [document]);
  const includedCount = useMemo(() => includedObjects(document).length, [document]);
  const schemas = document.introspection?.result.schemas;
  if (!schemas) return <p className="migration-notice">Read the selected schemas first (step 06).</p>;
  const crossDialect = document.source?.probe && document.target?.probe && document.source.probe.dialect !== document.target.probe.dialect;
  const setExcluded = (items: SourceObject[], value: boolean) =>
    actor.send({ type: 'SET_OBJECTS_EXCLUDED', keys: items.filter((item) => !item.blocked).map((item) => item.key), excluded: value });
  const needle = filter.trim().toLowerCase();
  const matches = (item: SourceObject) => (!needle || item.name.toLowerCase().includes(needle))
    && (show === 'all' || (show === 'problems' ? item.status !== 'ok' || Boolean(item.blocked) : excluded.has(item.key) || Boolean(item.blocked)));
  const total = schemas.reduce((sum, schema) => sum + sourceObjects(schema).length, 0);

  return <div className="migration-objects">
    <div className="migration-toolbar">
      <input type="search" placeholder="Filter objects" aria-label="Filter objects" value={filter} onChange={(event) => setFilter(event.target.value)} />
      <label className="migration-inline">Show <select value={show} onChange={(event) => setShow(event.target.value as Filter)}>
        <option value="all">All objects</option><option value="problems">Objects with problems</option><option value="excluded">Excluded objects</option>
      </select></label>
      <span className="migration-muted" role="status">{includedCount} of {total} objects included</span>
    </div>
    {crossDialect && <p className="migration-notice warning" role="note"><AlertTriangle size={13} aria-hidden="true" /> {document.source!.probe!.product} and{' '}
      {document.target!.probe!.product} use different SQL dialects. Views, routines and triggers are not converted automatically; each one needs
      manual review before it can be created.</p>}
    {missing.length > 0 && <div className="migration-notice warning" role="note">
      <p><AlertTriangle size={13} aria-hidden="true" /> Included tables reference tables that are not included. Their foreign keys cannot be created unless the referenced tables exist on the target:</p>
      <ul>{missing.slice(0, 12).map((item) => <li key={`${item.table}-${item.references}`}>{item.table} → {item.references}</li>)}</ul>
      {missing.length > 12 && <p>…and {missing.length - 12} more.</p>}
    </div>}
    {schemas.map((schema) => <SchemaObjects key={schema.name} schema={schema} document={document} excluded={excluded} matches={matches}
      crossDialect={Boolean(crossDialect)} collapsed={collapsed.has(schema.name)}
      onToggle={() => setCollapsed((current) => { const next = new Set(current); if (next.has(schema.name)) next.delete(schema.name); else next.add(schema.name); return next; })}
      onExclude={setExcluded} />)}
  </div>;
}

interface SchemaObjectsProps {
  schema: IntrospectedSchema; document: MigrationProjectDocument; excluded: Set<string>; matches: (item: SourceObject) => boolean;
  crossDialect: boolean; collapsed: boolean; onToggle: () => void; onExclude: (items: SourceObject[], excluded: boolean) => void;
}

const SchemaObjects = memo(function SchemaObjects({ schema, excluded, matches, crossDialect, collapsed, onToggle, onExclude }: SchemaObjectsProps) {
  const objects = sourceObjects(schema);
  const selectable = objects.filter((item) => !item.blocked);
  const included = selectable.filter((item) => !excluded.has(item.key));
  const tables = new Map(schema.tables.map((table) => [table.name, table]));
  const headingId = `objects-${schema.name}`;
  return <section className="migration-object-schema" aria-labelledby={headingId}>
    <header>
      <button type="button" className="icon-button" aria-expanded={!collapsed} aria-controls={`${headingId}-body`} aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${schema.name}`}
        onClick={onToggle}>{collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}</button>
      <GroupCheckbox label={`Include every object of ${schema.name}`} included={included.length} total={selectable.length}
        onChange={(checked) => onExclude(selectable, !checked)} />
      <h3 id={headingId}>{schema.name}</h3>
      <span className="migration-muted">{included.length} of {objects.length} included{schema.sequences.length ? ` · ${schema.sequences.length} sequences` : ''}</span>
    </header>
    {!collapsed && <div id={`${headingId}-body`}>
      {GROUPS.map(({ kind, label }) => {
        const all = objects.filter((item) => item.kind === kind);
        if (!all.length) return null;
        const shown = all.filter(matches);
        const groupSelectable = all.filter((item) => !item.blocked);
        return <div key={kind} className="migration-object-group">
          <h4><GroupCheckbox label={`Include all ${label.toLowerCase()} of ${schema.name}`} total={groupSelectable.length}
            included={groupSelectable.filter((item) => !excluded.has(item.key)).length} onChange={(checked) => onExclude(groupSelectable, !checked)} />
            {label} <span className="migration-muted">({all.length})</span></h4>
          {shown.length > 0 && <table className="migration-table">
            <thead><tr><th scope="col"><span className="sr-only">Include</span></th><th scope="col">Name</th><th scope="col">Details</th><th scope="col">Notes</th></tr></thead>
            <tbody>{shown.map((item) => <ObjectRow key={item.key} item={item} table={kind === 'table' ? tables.get(item.name) : undefined}
              included={!item.blocked && !excluded.has(item.key)} crossDialect={crossDialect} onChange={(value) => onExclude([item], !value)} />)}</tbody>
          </table>}
        </div>;
      })}
    </div>}
  </section>;
});

function ObjectRow({ item, table, included, crossDialect, onChange }: {
  item: SourceObject; table?: IntrospectedTable; included: boolean; crossDialect: boolean; onChange: (included: boolean) => void;
}) {
  const definition = table?.definition;
  const notes = [...item.notes];
  if (crossDialect && item.kind !== 'table') notes.push('Needs manual conversion for the target dialect.');
  if (crossDialect && definition?.triggers.length) notes.push(`${definition.triggers.length} trigger(s) need manual conversion.`);
  const references = [...new Set(definition?.foreignKeys.map((key) => `${key.referencedSchema || item.schema}.${key.referencedTable}`) ?? [])];
  return <tr className={item.blocked ? 'blocked' : ''}>
    <td><input type="checkbox" aria-label={`Include ${item.schema}.${item.name}`} checked={included} disabled={Boolean(item.blocked)}
      onChange={(event) => onChange(event.target.checked)} /></td>
    <th scope="row">{item.name}</th>
    <td className="migration-muted">{definition ? <>
      {definition.columns.length} columns{definition.indexes.length ? ` · ${definition.indexes.length} indexes` : ''}
      {definition.foreignKeys.length ? ` · ${definition.foreignKeys.length} foreign keys` : ''}{table?.checks?.length ? ` · ${table.checks.length} checks` : ''}
      {table?.estimatedRows != null ? ` · ~${table.estimatedRows.toLocaleString()} rows (estimate)` : ''}
      {references.length > 0 && <><br />Depends on {references.join(', ')}</>}
    </> : null}</td>
    <td>
      {item.blocked && <p className="migration-error-text"><XCircle size={12} aria-hidden="true" /> Unsupported until resolved: {item.blocked}</p>}
      {notes.map((note) => <p key={note} className="migration-warning-text"><AlertTriangle size={12} aria-hidden="true" /> {note}</p>)}
    </td>
  </tr>;
}

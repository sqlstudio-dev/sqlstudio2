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

import { useCallback, useMemo, useState, type FormEvent } from 'react';
import { modelsApi } from '../../api/modelsApi';
import type { ModelDocument } from '../../models/modeling';
import type { ColumnDraft, DataTypeDescriptor, TableDesignerCapabilities, TableDraft } from '../../models/tableDesigner';
import { findTable, fold } from '../../modeling/diagram';
import { DEFAULT_LAYOUT, type LayoutDirection, type LayoutOptions } from '../../modeling/layout';
import {
  candidateKeys, defaultColumnName, describeRelationship, referencedDrafts, relationshipChild, relationshipProblems, uniqueName,
  type ColumnChoice, type RelationshipSpec,
} from '../../modeling/relationships';
import { formatType } from '../../tableDesigner/design';
import { usePlan, type Planner } from '../../tableDesigner/hooks';
import { Modal } from '../ui/Modal';

/** How the relationship editor opens: a new relationship between two tables, or an existing foreign key. */
export type RelationshipRequest =
  | { mode: 'create'; parentTableId: string; childTableId: string; oneToOne: boolean; identifying: boolean; useExisting: boolean;
    /** Rows a connection was dragged between, if any. */
    parentColumnId?: string | null; childColumnId?: string | null }
  | { mode: 'edit'; childTableId: string; keyId: string };

const modelKeyNames = (document: ModelDocument) => document.schemas.flatMap((schema) => schema.tables.flatMap((table) => table.definition.foreignKeys.map((key) => key.name)));

function columnsFor(document: ModelDocument, parentTableId: string, childTableId: string, keyColumnIds: readonly string[], useExisting: boolean,
  hint: { parentColumnId?: string | null; childColumnId?: string | null }): ColumnChoice[] {
  const parent = findTable(document, parentTableId)!.table.definition;
  const child = findTable(document, childTableId)!.table.definition;
  const used = new Set<string>();
  const names = child.columns.map((column) => column.name);
  return keyColumnIds.map((id) => {
    const column = parent.columns.find((item) => item.id === id)!;
    const name = defaultColumnName(parent.name, column.name);
    const hinted = hint.parentColumnId === id && hint.childColumnId && hint.childColumnId !== id ? hint.childColumnId : null;
    const match = hinted ?? (useExisting || parentTableId !== childTableId
      ? child.columns.find((item) => !used.has(item.id) && (fold(item.name) === fold(name) || (useExisting && fold(item.name) === fold(column.name) && parentTableId !== childTableId)))?.id
      : undefined);
    if (match && !used.has(match)) { used.add(match); return { kind: 'existing', columnId: match }; }
    const unique = uniqueName(name, names);
    names.push(unique);
    return { kind: 'new', name: unique };
  });
}

interface RelationshipDialogProps {
  document: ModelDocument;
  request: RelationshipRequest;
  capabilities: TableDesignerCapabilities;
  onApply: (spec: RelationshipSpec, ids: () => string) => boolean;
  onDelete?: () => void;
  onClose: () => void;
}

/**
 * Creates or edits a relationship: which parent key it references, the child column for each key column (an existing
 * one, or a new one created explicitly with the key column's type), its name and referential actions, and whether it is
 * identifying, 1:1 and optional. The target plugin checks the resulting child table, column compatibility included.
 */
export function RelationshipDialog({ document, request, capabilities, onApply, onDelete, onClose }: RelationshipDialogProps) {
  // Derived from the model once per change of it, so the checked draft keeps its identity between renders.
  const existing = useMemo(() => {
    if (request.mode !== 'edit') return null;
    const key = findTable(document, request.childTableId)?.table.definition.foreignKeys.find((item) => item.id === request.keyId);
    return key ? describeRelationship(document, request.childTableId, key) : null;
  }, [document, request]);
  const parentTableId = request.mode === 'create' ? request.parentTableId : existing?.parentTableId ?? '';
  const childTableId = request.childTableId;
  const parent = useMemo(() => findTable(document, parentTableId), [document, parentTableId]);
  const child = useMemo(() => findTable(document, childTableId), [document, childTableId]);
  const keys = useMemo(() => {
    const found = parent ? candidateKeys(parent.table.definition) : [];
    const current = existing?.pairs.map((pair) => pair.parentColumnId);
    if (current && current.every((id): id is string => Boolean(id)) && !found.some((key) => key.columnIds.join() === current.join())) {
      found.push({ id: 'current', label: 'Current columns', columnIds: current });
    }
    return found;
  }, [parent, existing]);
  const support = capabilities.foreignKeys ?? null;
  const fallbackAction = support?.defaultAction ?? '';
  // New ids come from a fixed pool, so the checked table and the applied one are the same.
  const [ids] = useState(() => Array.from({ length: 64 }, () => crypto.randomUUID()));

  const [form, setForm] = useState(() => {
    if (existing) {
      const key = keys.find((item) => item.columnIds.join() === existing.pairs.map((pair) => pair.parentColumnId).join()) ?? keys[0];
      return { keyId: key?.id ?? '', columns: existing.pairs.map((pair): ColumnChoice => ({ kind: 'existing', columnId: pair.childColumnId })),
        name: existing.name, onDelete: existing.key.onDelete, onUpdate: existing.key.onUpdate,
        identifying: existing.identifying, oneToOne: existing.oneToOne, optional: existing.optional };
    }
    const create = request.mode === 'create' ? request : null;
    const key = keys.find((item) => create?.parentColumnId && item.columnIds.includes(create.parentColumnId)) ?? keys[0];
    return {
      keyId: key?.id ?? '',
      columns: key && create ? columnsFor(document, parentTableId, childTableId, key.columnIds, create.useExisting, create) : [],
      name: uniqueName(`fk_${child?.table.definition.name ?? 'child'}_${parent?.table.definition.name ?? 'parent'}`.slice(0, 60), modelKeyNames(document)),
      onDelete: fallbackAction, onUpdate: fallbackAction,
      identifying: create?.identifying ?? false, oneToOne: create?.oneToOne ?? false, optional: false,
    };
  });
  const key = keys.find((item) => item.id === form.keyId);
  const spec: RelationshipSpec = useMemo(() => ({
    childTableId, parentTableId, keyColumnIds: key?.columnIds ?? [], columns: form.columns, name: form.name, onDelete: form.onDelete, onUpdate: form.onUpdate,
    identifying: form.identifying, oneToOne: form.oneToOne, optional: form.optional && !form.identifying, keyId: existing?.id ?? null,
    indexType: capabilities.indexes?.defaultType ?? '',
  }), [childTableId, parentTableId, key, form, existing, capabilities]);
  const generator = useCallback(() => { let next = 0; return () => ids[next++] ?? crypto.randomUUID(); }, [ids]);
  const draft = useMemo(() => relationshipChild(document, spec, generator()), [document, spec, generator]);
  const { plugin: engine, version } = document.model.engine;
  const planner = useCallback<Planner>((planned, original) => modelsApi.planTable(engine, version, planned, original, referencedDrafts(document, planned)), [engine, version, document]);
  const placeholder = useMemo<TableDraft>(() => child?.table.definition ?? { schema: '', name: '', comment: '', options: {}, columns: [], indexes: [], foreignKeys: [], triggers: [], partitioning: null }, [child]);
  const { plan, current } = usePlan(planner, typeof draft === 'string' ? placeholder : draft, typeof draft !== 'string');

  if (!parent || !child || (request.mode === 'edit' && !existing)) {
    return <Modal title="Relationship" description="A table of this relationship no longer exists." onClose={onClose}>
      <div className="dialog-actions"><button type="button" className="secondary-button" onClick={onClose}>Close</button></div>
    </Modal>;
  }

  const problems = relationshipProblems(document, spec);
  const keyIssuePaths = typeof draft === 'string' ? [] : [`foreignKeys.${draft.foreignKeys.find((item) => fold(item.name) === fold(form.name))?.id}`,
    ...draft.columns.filter((column) => !child.table.definition.columns.some((item) => item.id === column.id)).map((column) => `columns.${column.id}`)];
  const issues = plan.status === 'ready' && current ? plan.issues.filter((issue) => keyIssuePaths.some((path) => issue.path.startsWith(path))) : [];
  const ready = !problems.length && typeof draft !== 'string' && current && plan.status === 'ready' && !issues.length;
  const parentColumns = parent.table.definition.columns;
  const childColumns = child.table.definition.columns;
  const typeName = (column: ColumnDraft) => {
    const type = capabilities.dataTypes.find((item: DataTypeDescriptor) => item.id === column.typeId);
    return type ? formatType(type, column.params) : column.typeId ?? '';
  };
  const setColumn = (position: number, choice: ColumnChoice) => setForm((value) => ({ ...value, columns: value.columns.map((item, index) => index === position ? choice : item) }));
  const chooseKey = (keyId: string) => setForm((value) => {
    const chosen = keys.find((item) => item.id === keyId);
    return { ...value, keyId, columns: chosen ? columnsFor(document, parentTableId, childTableId, chosen.columnIds, true, {}) : [] };
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready && onApply(spec, generator())) onClose();
  };
  const parentName = parent.table.definition.name;
  const childName = child.table.definition.name;
  const cardinality = `Each ${childName} row references ${form.optional && !form.identifying ? 'at most one' : 'exactly one'} ${parentName} row; `
    + `a ${parentName} row has ${form.oneToOne ? 'at most one' : 'any number of'} ${childName} rows.`;

  return <Modal title={existing ? `Relationship ${existing.name}` : 'New relationship'} description={`${childName} (child) references ${parentName} (parent).`} onClose={onClose}>
    <form className="model-form relationship-form" onSubmit={submit}>
      <label>Name<input value={form.name} maxLength={128} onChange={(event) => setForm((value) => ({ ...value, name: event.target.value }))} /></label>
      <label>Referenced key of {parentName}
        <select value={form.keyId} onChange={(event) => chooseKey(event.target.value)} disabled={!keys.length}>
          {!keys.length && <option value="">No primary key or unique index</option>}
          {keys.map((item) => <option key={item.id} value={item.id}>{item.label} ({item.columnIds.map((id) => parentColumns.find((column) => column.id === id)?.name).join(', ')})</option>)}
        </select></label>
      {key && <table className="relationship-columns">
        <caption className="field-hint">Column pairs, in key order</caption>
        <thead><tr><th scope="col">{parentName}</th><th scope="col">{childName}</th></tr></thead>
        <tbody>{key.columnIds.map((id, position) => {
          const column = parentColumns.find((item) => item.id === id)!;
          const choice = form.columns[position];
          return <tr key={id}>
            <td>{column.name} <span className="field-hint">{typeName(column)}</span></td>
            <td>
              <select aria-label={`${childName} column for ${column.name}`} value={choice?.kind === 'existing' ? choice.columnId : ''}
                onChange={(event) => setColumn(position, event.target.value
                  ? { kind: 'existing', columnId: event.target.value }
                  : { kind: 'new', name: uniqueName(defaultColumnName(parentName, column.name), childColumns.map((item) => item.name)) })}>
                <option value="">Create a new column…</option>
                {childColumns.map((item) => <option key={item.id} value={item.id}>{item.name} ({typeName(item)})</option>)}
              </select>
              {choice?.kind === 'new' && <input aria-label={`New column for ${column.name}`} value={choice.name} maxLength={128}
                onChange={(event) => setColumn(position, { kind: 'new', name: event.target.value })} />}
              {choice?.kind === 'new' && <span className="field-hint">Creates {choice.name || 'a column'} {typeName(column)} in {childName}.</span>}
            </td>
          </tr>;
        })}</tbody>
      </table>}
      {support && <div className="model-inspector-grid">
        <label>On delete<select value={form.onDelete} onChange={(event) => setForm((value) => ({ ...value, onDelete: event.target.value }))}>
          {support.onDelete.map((action) => <option key={action} value={action}>{action}</option>)}</select></label>
        <label>On update<select value={form.onUpdate} onChange={(event) => setForm((value) => ({ ...value, onUpdate: event.target.value }))}>
          {support.onUpdate.map((action) => <option key={action} value={action}>{action}</option>)}</select></label>
      </div>}
      <fieldset className="relationship-flags"><legend>Kind</legend>
        <label className="designer-flag"><input type="checkbox" checked={form.identifying} onChange={(event) => setForm((value) => ({ ...value, identifying: event.target.checked }))} />
          Identifying (the columns join {childName}'s primary key)</label>
        <label className="designer-flag"><input type="checkbox" checked={form.oneToOne} onChange={(event) => setForm((value) => ({ ...value, oneToOne: event.target.checked }))} />
          One-to-one (the columns are unique in {childName})</label>
        <label className="designer-flag"><input type="checkbox" checked={form.optional && !form.identifying} disabled={form.identifying}
          onChange={(event) => setForm((value) => ({ ...value, optional: event.target.checked }))} /> Optional (the columns allow NULL)</label>
      </fieldset>
      <p className="field-hint">{cardinality}</p>
      {[...problems, ...(typeof draft === 'string' && !problems.includes(draft) ? [draft] : []), ...issues.map((issue) => issue.message)].map((message) =>
        <p key={message} className="field-error" role="alert">{message}</p>)}
      {plan.status === 'error' && <p className="field-error" role="alert">{plan.message}</p>}
      <div className="dialog-actions">
        {onDelete && <button type="button" className="secondary-button danger-text" onClick={onDelete}>Delete relationship</button>}
        <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
        <button type="submit" className="run-button" disabled={!ready}>{existing ? 'Apply' : 'Create'}</button>
      </div>
    </form>
  </Modal>;
}

/** The many-to-many wizard: names the junction table and the schema it goes in; both tables need primary keys. */
export function JunctionDialog({ document, leftTableId, rightTableId, onCreate, onClose }: {
  document: ModelDocument; leftTableId: string; rightTableId: string;
  onCreate: (schemaId: string, name: string) => string | null; onClose: () => void;
}) {
  const left = findTable(document, leftTableId);
  const right = findTable(document, rightTableId);
  const [schemaId, setSchemaId] = useState(left?.schema.id ?? document.schemas[0].id);
  const schema = document.schemas.find((item) => item.id === schemaId);
  const [name, setName] = useState(() => uniqueName(`${left?.table.definition.name ?? 'left'}_${right?.table.definition.name ?? 'right'}`, schema?.tables.map((table) => table.definition.name) ?? []));
  const [error, setError] = useState<string | null>(null);
  if (!left || !right) return null;
  const keyColumns = (definition: TableDraft) => definition.columns.filter((column) => column.primaryKey).map((column) => column.name);
  return <Modal title="New many-to-many relationship" onClose={onClose}
    description={`A junction table joins ${left.table.definition.name} and ${right.table.definition.name}: its primary key is both tables' keys, each an identifying relationship.`}>
    <form className="model-form" onSubmit={(event) => { event.preventDefault(); const failure = onCreate(schemaId, name); if (failure) setError(failure); else onClose(); }}>
      <label>Junction table<input value={name} maxLength={128} onChange={(event) => setName(event.target.value)} /></label>
      <label>Schema<select value={schemaId} onChange={(event) => setSchemaId(event.target.value)}>
        {document.schemas.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <ul className="field-hint">
        {[left, right].map((side) => <li key={side.table.id}>{side.table.definition.name}: {keyColumns(side.table.definition).join(', ') || 'no primary key'}</li>)}
      </ul>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
        <button type="submit" className="run-button" disabled={!name.trim()}>Create</button>
      </div>
    </form>
  </Modal>;
}

/** Auto Arrange: direction, spacing and scope; it runs once, as one undoable edit. */
export function ArrangeDialog({ selectionCount, onArrange, onClose }: {
  selectionCount: number; onArrange: (options: LayoutOptions, selectionOnly: boolean) => string | null; onClose: () => void;
}) {
  const [options, setOptions] = useState<LayoutOptions>(DEFAULT_LAYOUT);
  const [selectionOnly, setSelectionOnly] = useState(selectionCount > 1);
  const [error, setError] = useState<string | null>(null);
  const spacing = (value: string, fallback: number) => Math.min(400, Math.max(8, Number(value) || fallback));
  return <Modal title="Auto Arrange" description="Lays tables out along their relationships, parents before children. Locked tables stay where they are." onClose={onClose}>
    <form className="model-form" onSubmit={(event) => { event.preventDefault(); const failure = onArrange(options, selectionOnly); if (failure) setError(failure); else onClose(); }}>
      <label>Direction<select value={options.direction} onChange={(event) => setOptions((value) => ({ ...value, direction: event.target.value as LayoutDirection }))}>
        <option value="LR">Left to right</option><option value="TB">Top to bottom</option></select></label>
      <div className="model-inspector-grid">
        <label>Table spacing<input type="number" min={8} max={400} value={options.nodeSpacing}
          onChange={(event) => setOptions((value) => ({ ...value, nodeSpacing: spacing(event.target.value, DEFAULT_LAYOUT.nodeSpacing) }))} /></label>
        <label>Rank spacing<input type="number" min={8} max={400} value={options.rankSpacing}
          onChange={(event) => setOptions((value) => ({ ...value, rankSpacing: spacing(event.target.value, DEFAULT_LAYOUT.rankSpacing) }))} /></label>
      </div>
      <fieldset className="relationship-flags"><legend>Arrange</legend>
        <label className="designer-flag"><input type="radio" name="arrange-scope" checked={!selectionOnly} onChange={() => setSelectionOnly(false)} /> The whole diagram</label>
        <label className="designer-flag"><input type="radio" name="arrange-scope" checked={selectionOnly} disabled={selectionCount < 2} onChange={() => setSelectionOnly(true)} />
          The selected tables{selectionCount < 2 ? ' (select two or more)' : ` (${selectionCount})`}</label>
      </fieldset>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
        <button type="submit" className="run-button">Arrange</button>
      </div>
    </form>
  </Modal>;
}

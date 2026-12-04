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

import { useEffect, useState, useSyncExternalStore } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { useEditorSettings } from '../../editor/persistence';
import type {
  ColumnDraft, ForeignKeyDraft, IndexDraft, PartitioningDraft, TableDesignerCapabilities, TriggerDraft,
} from '../../models/tableDesigner';
import type { SchemaMetadataStore } from '../../schema/SchemaMetadataStore';
import { emptyIndex, issuesUnder, type TableDesign, type TableDesignAction } from '../../tableDesigner/design';
import { CodeEditor } from '../sql-editor/CodeEditor';
import { AttributeField, Field, FieldIssues } from './fields';

export interface SectionProps {
  design: TableDesign;
  capabilities: TableDesignerCapabilities;
  issues: Map<string, string[]>;
  readOnly: boolean;
  dispatch: (action: TableDesignAction) => void;
}

const columnName = (columns: readonly ColumnDraft[], id: string) => columns.find((column) => column.id === id)?.name || '(unnamed)';
const noCompletion = () => null;
const ignore = () => undefined;

/** A list grid with one empty last row: typing a name there creates the object, once (its id comes from that row). */
function NamedRows<T extends { id: string; name: string }>({ label, singular, items, selected, readOnly, issues, prefix, insertionId, columns, cells, onSelect, onCreate, onRename, onDelete }: {
  label: string; singular: string; items: readonly T[]; selected: string | null; readOnly: boolean; issues: Map<string, string[]>; prefix: string; insertionId: string;
  columns: readonly string[]; cells: (item: T) => React.ReactNode[]; onSelect: (id: string) => void;
  onCreate: (id: string, name: string) => void; onRename: (item: T, name: string) => void; onDelete: (item: T) => void;
}) {
  return <div className="column-grid-wrap">
    <table className="column-grid section-grid" aria-label={label}>
      <thead><tr><th scope="col">Name</th>{columns.map((heading) => <th key={heading} scope="col">{heading}</th>)}<th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
      <tbody>
        {items.map((item) => {
          const problems = issuesUnder(issues, `${prefix}.${item.id}`);
          return <tr key={item.id} className={`${item.id === selected ? 'selected' : ''}${problems.length ? ' has-issues' : ''}`} onClick={() => onSelect(item.id)}>
            <td><input type="text" aria-label={`Name of ${item.name || 'unnamed'}`} value={item.name} disabled={readOnly} spellCheck={false}
              aria-invalid={issues.has(`${prefix}.${item.id}.name`) || undefined} title={problems.join(' ') || undefined}
              onFocus={() => onSelect(item.id)} onChange={(event) => onRename(item, event.target.value)} /></td>
            {cells(item).map((cell, index) => <td key={index}>{cell}</td>)}
            <td className="row-actions"><button type="button" className="icon-button" tabIndex={-1} aria-label={`Delete ${item.name || 'unnamed'}`}
              disabled={readOnly} onClick={(event) => { event.stopPropagation(); onDelete(item); }}><Trash2 size={13} /></button></td>
          </tr>;
        })}
        <tr key={insertionId} className="insertion-row" aria-label={`New ${singular}`}>
          <td><input type="text" aria-label={`Name of new ${singular}`} placeholder="Add…" value="" disabled={readOnly}
            spellCheck={false} onChange={(event) => { if (event.target.value) onCreate(insertionId, event.target.value); }} /></td>
          {columns.map((heading) => <td key={heading} />)}<td />
        </tr>
      </tbody>
    </table>
  </div>;
}

// --- indexes ------------------------------------------------------------------------------------------------------

export function IndexesSection({ design, capabilities, issues, readOnly, dispatch }: SectionProps) {
  const support = capabilities.indexes!;
  const { draft } = design;
  const [selected, setSelected] = useState<string | null>(draft.indexes[0]?.id ?? null);
  const index = draft.indexes.find((item) => item.id === selected) ?? null;
  const change = (item: IndexDraft, patch: Partial<IndexDraft>) => dispatch({ type: 'INDEX_CHANGED', indexId: item.id, patch });
  const typeOf = (item: IndexDraft) => support.types.find((type) => type.id === item.typeId);
  return <div className="designer-section">
    <NamedRows label="Indexes" singular="index" items={draft.indexes} selected={selected} readOnly={readOnly} issues={issues} prefix="indexes" insertionId={design.indexInsertionId}
      columns={['Type', 'Unique', ...(support.uniqueConstraints ? ['Constraint'] : []), 'Columns']}
      cells={(item) => [
        <select aria-label={`Type of ${item.name}`} value={item.typeId} disabled={readOnly} onChange={(event) => change(item, { typeId: event.target.value })}>
          {support.types.map((type) => <option key={type.id} value={type.id}>{type.label}</option>)}</select>,
        <input type="checkbox" aria-label={`Unique ${item.name}`} checked={item.unique} disabled={readOnly || !typeOf(item)?.unique}
          onChange={(event) => change(item, { unique: event.target.checked, ...(event.target.checked ? {} : { constraint: false }) })} />,
        ...(support.uniqueConstraints ? [<input type="checkbox" aria-label={`${item.name} is a UNIQUE constraint`} checked={item.constraint}
          disabled={readOnly || !item.unique} title="A UNIQUE constraint, rather than a unique index."
          onChange={(event) => change(item, { constraint: event.target.checked })} />] : []),
        <span className="cell-summary">{item.columns.map((part) => `${columnName(draft.columns, part.columnId)}${part.length ? `(${part.length})` : ''}${part.descending ? ' DESC' : ''}`).join(', ') || '—'}</span>,
      ]}
      onSelect={setSelected}
      onCreate={(id, name) => { dispatch({ type: 'INDEX_INSERTED', index: emptyIndex(id, support.defaultType, { name }), nextInsertionId: crypto.randomUUID() }); setSelected(id); }}
      onRename={(item, name) => change(item, { name })}
      onDelete={(item) => { dispatch({ type: 'INDEX_REMOVED', indexId: item.id }); setSelected(null); }} />
    {index ? <IndexDetails index={index} design={design} capabilities={capabilities} issues={issues} readOnly={readOnly} change={(patch) => change(index, patch)} />
      : <p className="column-details-empty">Type a name in the last row to add an index, or select one to edit its columns.</p>}
  </div>;
}

function IndexDetails({ index, design, capabilities, issues, readOnly, change }: {
  index: IndexDraft; design: TableDesign; capabilities: TableDesignerCapabilities; issues: Map<string, string[]>; readOnly: boolean;
  change: (patch: Partial<IndexDraft>) => void;
}) {
  const support = capabilities.indexes!;
  const type = support.types.find((item) => item.id === index.typeId);
  const columns = design.draft.columns;
  const used = new Set(index.columns.map((part) => part.columnId));
  const parts = index.columns;
  const setParts = (next: IndexDraft['columns']) => change({ columns: next, included: index.included.filter((id) => !next.some((part) => part.columnId === id)) });
  const base = `indexes.${index.id}`;
  return <section className="column-details" aria-label={`Details of index ${index.name || 'unnamed'}`}>
    <fieldset className="column-details-body" disabled={readOnly}>
      <div className="designer-group" role="group" aria-label="Index columns">
        <table className="mini-grid"><thead><tr><th>Column</th>{type?.descending && <th>Order</th>}{type?.prefixLength && <th>Length</th>}<th /></tr></thead>
          <tbody>{parts.map((part, position) => <tr key={part.columnId}>
            <td>{columnName(columns, part.columnId)}</td>
            {type?.descending && <td><select aria-label={`Order of ${columnName(columns, part.columnId)}`} value={part.descending ? 'DESC' : 'ASC'}
              onChange={(event) => setParts(parts.map((item) => item === part ? { ...item, descending: event.target.value === 'DESC' } : item))}>
              <option>ASC</option><option>DESC</option></select></td>}
            {type?.prefixLength && <td><input type="text" inputMode="numeric" aria-label={`Prefix length of ${columnName(columns, part.columnId)}`}
              value={part.length ?? ''} onChange={(event) => setParts(parts.map((item) => item === part
                ? { ...item, length: /^\d+$/.test(event.target.value) ? Number(event.target.value) : null } : item))} /></td>}
            <td className="row-actions">
              <button type="button" className="icon-button" aria-label={`Move ${columnName(columns, part.columnId)} up`} disabled={position === 0}
                onClick={() => setParts(parts.map((item, at) => at === position - 1 ? part : at === position ? parts[position - 1] : item))}><ArrowUp size={13} /></button>
              <button type="button" className="icon-button" aria-label={`Move ${columnName(columns, part.columnId)} down`} disabled={position === parts.length - 1}
                onClick={() => setParts(parts.map((item, at) => at === position + 1 ? part : at === position ? parts[position + 1] : item))}><ArrowDown size={13} /></button>
              <button type="button" className="icon-button" aria-label={`Remove ${columnName(columns, part.columnId)} from the index`}
                onClick={() => setParts(parts.filter((item) => item !== part))}><Trash2 size={13} /></button>
            </td>
          </tr>)}</tbody></table>
        <label className="inline-add">Add column <select aria-label="Add column to the index" value="" onChange={(event) => {
          if (event.target.value) setParts([...parts, { columnId: event.target.value, descending: false, length: null }]);
        }}><option value="">Choose…</option>{columns.filter((column) => !used.has(column.id)).map((column) =>
          <option key={column.id} value={column.id}>{column.name || '(unnamed)'}</option>)}</select></label>
        <FieldIssues id={`${index.id}-columns-issues`} messages={issues.get(`${base}.columns`)} />
      </div>
      {type?.includedColumns && <div className="designer-group" role="group" aria-label="Included columns">
        <span className="designer-group-label">Included columns</span>
        {columns.filter((column) => !used.has(column.id)).map((column) => <label key={column.id} className="designer-flag"><input type="checkbox"
          checked={index.included.includes(column.id)} onChange={(event) => change({ included: event.target.checked
            ? [...index.included, column.id] : index.included.filter((id) => id !== column.id) })} /> {column.name || '(unnamed)'}</label>)}
        <FieldIssues id={`${index.id}-included-issues`} messages={issues.get(`${base}.included`)} />
      </div>}
      {type?.filter && <Field label="Filter (WHERE)" hint="Only rows matching this condition are indexed." messages={issues.get(`${base}.filter`)}>{(props) =>
        <input {...props} type="text" className="expression" spellCheck={false} value={index.filter} onChange={(event) => change({ filter: event.target.value })} />}</Field>}
      {support.comments && <Field label="Comment" messages={issues.get(`${base}.comment`)}>{(props) =>
        <input {...props} type="text" value={index.comment} onChange={(event) => change({ comment: event.target.value })} />}</Field>}
      {type?.description && <p className="field-hint">{type.description}</p>}
      {['type', 'unique', 'constraint'].flatMap((field) => issues.get(`${base}.${field}`) ?? []).map((message) => <p key={message} className="field-error">{message}</p>)}
    </fieldset>
  </section>;
}

// --- foreign keys -------------------------------------------------------------------------------------------------

/** Schemas, tables and columns for the reference pickers, read from the explorer's metadata cache (loaded on demand). */
function useReferenceLists(store: SchemaMetadataStore | null, schema: string, table: string) {
  // Subscribing re-renders this component whenever the cache changes; the lists below are cheap to derive.
  useSyncExternalStore(store?.subscribe ?? noSubscription, store?.getVersion ?? noVersion);
  useEffect(() => {
    if (!store) return;
    void store.ensure('schemas');
    if (schema) void store.ensure('tables', { schema });
    if (schema && table) void store.ensure('columns', { schema, table });
  }, [store, schema, table]);
  const items = <T,>(entry: { status: string; items?: T[] }) => ('items' in entry ? entry.items : undefined) ?? [];
  return {
    schemas: store ? items(store.get('schemas')).map((item) => item.name) : [],
    tables: store && schema ? items(store.get('tables', { schema })).map((item) => item.name) : [],
    columns: store && schema && table ? items(store.get('columns', { schema, table })) : [],
  };
}
const noSubscription = () => () => undefined;
const noVersion = () => 0;

/**
 * Where the foreign key pickers find schemas, tables and columns: the server's metadata when connected, or the tables of an
 * offline model.
 */
export type ReferenceSource =
  | { kind: 'metadata'; store: SchemaMetadataStore | null }
  | { kind: 'model'; schemas: { name: string; tables: { name: string; columns: { name: string; type: string }[] }[] }[] };

export function ForeignKeysSection({ design, capabilities, issues, readOnly, dispatch, references }: SectionProps & { references: ReferenceSource }) {
  const support = capabilities.foreignKeys!;
  const { draft } = design;
  const [selected, setSelected] = useState<string | null>(draft.foreignKeys[0]?.id ?? null);
  const [insertionId, setInsertionId] = useState(() => crypto.randomUUID());
  const key = draft.foreignKeys.find((item) => item.id === selected) ?? null;
  const change = (item: ForeignKeyDraft, patch: Partial<ForeignKeyDraft>) => dispatch({ type: 'FOREIGN_KEY_CHANGED', keyId: item.id, patch });
  return <div className="designer-section">
    <NamedRows label="Foreign keys" singular="foreign key" items={draft.foreignKeys} selected={selected} readOnly={readOnly} issues={issues} prefix="foreignKeys" insertionId={insertionId}
      columns={['Referenced table', 'On delete', 'On update']}
      cells={(item) => [<span className="cell-summary">{item.referencedTable ? `${item.referencedSchema || draft.schema}.${item.referencedTable}` : '—'}</span>,
        <span className="cell-summary">{item.onDelete || 'default'}</span>, <span className="cell-summary">{item.onUpdate || 'default'}</span>]}
      onSelect={setSelected}
      onCreate={(id, name) => {
        dispatch({ type: 'FOREIGN_KEY_ADDED', key: { id, name, referencedSchema: draft.schema, referencedTable: '', columns: [], onDelete: support.defaultAction, onUpdate: support.defaultAction } });
        setInsertionId(crypto.randomUUID());
        setSelected(id);
      }}
      onRename={(item, name) => change(item, { name })}
      onDelete={(item) => { dispatch({ type: 'FOREIGN_KEY_REMOVED', keyId: item.id }); setSelected(null); }} />
    {key ? <ForeignKeyDetails key={key.id} foreignKey={key} design={design} capabilities={capabilities} issues={issues} readOnly={readOnly}
      references={references} change={(patch) => change(key, patch)} />
      : <p className="column-details-empty">Type a name in the last row to add a foreign key, or select one to edit it.</p>}
  </div>;
}

function ForeignKeyDetails({ foreignKey, design, capabilities, issues, readOnly, references, change }: {
  foreignKey: ForeignKeyDraft; design: TableDesign; capabilities: TableDesignerCapabilities; issues: Map<string, string[]>; readOnly: boolean;
  references: ReferenceSource; change: (patch: Partial<ForeignKeyDraft>) => void;
}) {
  const support = capabilities.foreignKeys!;
  const { draft } = design;
  const schema = foreignKey.referencedSchema || draft.schema;
  const self = schema === draft.schema && foreignKey.referencedTable === draft.name;
  const live = useReferenceLists(references.kind === 'metadata' ? references.store : null, schema, self ? '' : foreignKey.referencedTable);
  const modelSchema = references.kind === 'model' ? references.schemas.find((item) => item.name === schema) : undefined;
  const lists = references.kind === 'metadata' ? live : {
    schemas: references.schemas.map((item) => item.name),
    tables: modelSchema?.tables.map((table) => table.name) ?? [],
    columns: modelSchema?.tables.find((table) => table.name === foreignKey.referencedTable)?.columns ?? [],
  };
  // The table being designed can reference itself, before it exists.
  const tables = [...new Set([...(draft.name ? [draft.name] : []), ...lists.tables])].filter((name) => schema === draft.schema || name !== draft.name);
  const referenced = self ? draft.columns.map((column) => ({ name: column.name, type: '' })) : lists.columns;
  const base = `foreignKeys.${foreignKey.id}`;
  const pairs = foreignKey.columns;
  const action = (value: string, label: string, choices: string[], onChange: (value: string) => void) =>
    <Field label={label} messages={issues.get(`${base}.${label === 'On delete' ? 'onDelete' : 'onUpdate'}`)}>{(props) =>
      <select {...props} value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">Server default</option>{choices.map((choice) => <option key={choice}>{choice}</option>)}</select>}</Field>;
  return <section className="column-details" aria-label={`Details of foreign key ${foreignKey.name || 'unnamed'}`}>
    <fieldset className="column-details-body foreign-key-fields" disabled={readOnly}>
      {support.crossSchema && <Field label="Referenced schema" messages={issues.get(`${base}.referencedSchema`)}>{(props) =>
        <select {...props} value={schema} onChange={(event) => change({ referencedSchema: event.target.value, referencedTable: '', columns: pairs.map((pair) => ({ ...pair, referencedColumn: '' })) })}>
          {[...new Set([draft.schema, ...lists.schemas])].map((name) => <option key={name}>{name}</option>)}</select>}</Field>}
      <Field label="Referenced table" messages={issues.get(`${base}.referencedTable`)}>{(props) =>
        <select {...props} value={foreignKey.referencedTable} onChange={(event) => change({ referencedTable: event.target.value, columns: pairs.map((pair) => ({ ...pair, referencedColumn: '' })) })}>
          <option value="">Choose a table</option>{tables.map((name) => <option key={name}>{name}</option>)}</select>}</Field>
      {action(foreignKey.onDelete, 'On delete', support.onDelete, (value) => change({ onDelete: value }))}
      {action(foreignKey.onUpdate, 'On update', support.onUpdate, (value) => change({ onUpdate: value }))}
      <div className="designer-group foreign-key-pairs" role="group" aria-label="Column pairs">
        <table className="mini-grid"><thead><tr><th>Column</th><th>Referenced column</th><th /></tr></thead>
          <tbody>{pairs.map((pair, position) => <tr key={position}>
            <td><select aria-label={`Local column ${position + 1}`} value={pair.columnId}
              onChange={(event) => change({ columns: pairs.map((item, at) => at === position ? { ...item, columnId: event.target.value } : item) })}>
              {draft.columns.map((column) => <option key={column.id} value={column.id}>{column.name || '(unnamed)'}</option>)}</select></td>
            <td><select aria-label={`Referenced column ${position + 1}`} value={pair.referencedColumn}
              onChange={(event) => change({ columns: pairs.map((item, at) => at === position ? { ...item, referencedColumn: event.target.value } : item) })}>
              <option value="">Choose…</option>{referenced.map((column) => <option key={column.name} value={column.name}>{column.name}{column.type ? ` · ${column.type}` : ''}</option>)}
              {pair.referencedColumn && !referenced.some((column) => column.name === pair.referencedColumn) && <option value={pair.referencedColumn}>{pair.referencedColumn}</option>}</select></td>
            <td className="row-actions"><button type="button" className="icon-button" aria-label={`Remove column pair ${position + 1}`}
              onClick={() => change({ columns: pairs.filter((_, at) => at !== position) })}><Trash2 size={13} /></button></td>
          </tr>)}</tbody></table>
        <button type="button" className="secondary-button" disabled={!draft.columns.length}
          onClick={() => change({ columns: [...pairs, { columnId: draft.columns[0].id, referencedColumn: '' }] })}><Plus size={12} /> Add column pair</button>
        <FieldIssues id={`${foreignKey.id}-columns-issues`} messages={issues.get(`${base}.columns`)} />
      </div>
    </fieldset>
  </section>;
}

// --- triggers -----------------------------------------------------------------------------------------------------

export function TriggersSection({ design, capabilities, issues, readOnly, dispatch, documentId, language }: SectionProps & { documentId: string; language: 'mysql' | 'mssql' }) {
  const support = capabilities.triggers!;
  const { draft } = design;
  const settings = useEditorSettings();
  const [selected, setSelected] = useState<string | null>(draft.triggers[0]?.id ?? null);
  const [insertionId, setInsertionId] = useState(() => crypto.randomUUID());
  const trigger = draft.triggers.find((item) => item.id === selected) ?? null;
  const change = (item: TriggerDraft, patch: Partial<TriggerDraft>) => dispatch({ type: 'TRIGGER_CHANGED', triggerId: item.id, patch });
  const editorId = (item: TriggerDraft) => `${documentId}:trigger:${item.id}`;
  const base = trigger ? `triggers.${trigger.id}` : '';
  return <div className="designer-section">
    <NamedRows label="Triggers" singular="trigger" items={draft.triggers} selected={selected} readOnly={readOnly} issues={issues} prefix="triggers" insertionId={insertionId}
      columns={['Timing', 'Events']}
      cells={(item) => [<span className="cell-summary">{item.timing}</span>, <span className="cell-summary">{item.events.join(', ')}</span>]}
      onSelect={setSelected}
      onCreate={(id, name) => {
        dispatch({ type: 'TRIGGER_ADDED', trigger: { id, name, timing: support.timings[0], events: [support.events[0]], body: support.bodyTemplate } });
        setInsertionId(crypto.randomUUID());
        setSelected(id);
      }}
      onRename={(item, name) => change(item, { name })}
      onDelete={(item) => { dispatch({ type: 'TRIGGER_REMOVED', triggerId: item.id }); setSelected(null); }} />
    {trigger ? <section className="column-details" aria-label={`Details of trigger ${trigger.name || 'unnamed'}`}>
      <fieldset className="column-details-body trigger-body" disabled={readOnly}>
        <Field label="Timing" messages={issues.get(`${base}.timing`)}>{(props) =>
          <select {...props} value={trigger.timing} onChange={(event) => change(trigger, { timing: event.target.value })}>
            {support.timings.map((timing) => <option key={timing}>{timing}</option>)}</select>}</Field>
        <div className="designer-group" role="group" aria-label="Events">
          <span className="designer-group-label">Events</span>
          {support.events.map((event) => <label key={event} className="designer-flag"><input type={support.multipleEvents ? 'checkbox' : 'radio'}
            name={`${trigger.id}-events`} checked={trigger.events.includes(event)} onChange={(change_) => change(trigger, { events: support.multipleEvents
              ? (change_.target.checked ? [...trigger.events, event] : trigger.events.filter((item) => item !== event)) : [event] })} /> {event}</label>)}
          <FieldIssues id={`${trigger.id}-events-issues`} messages={issues.get(`${base}.events`)} />
        </div>
        <div className="designer-group trigger-editor" role="group" aria-label="Trigger body">
          <span className="designer-group-label">Body {support.description && <small className="field-hint">{support.description}</small>}</span>
          {trigger.origin?.unparsed === true && <p className="designer-warning">This trigger's definition could not be split; its full text is shown.</p>}
          <div className="designer-preview-editor"><CodeEditor documentId={editorId(trigger)} documentIds={draft.triggers.map(editorId)} value={trigger.body}
            label={`Body of trigger ${trigger.name}`} settings={settings} readOnly={readOnly} completion={noCompletion} language={language}
            onChange={(body) => change(trigger, { body })} onRun={ignore} onFormat={ignore} onCursor={ignore} /></div>
          <FieldIssues id={`${trigger.id}-body-issues`} messages={issues.get(`${base}.body`)} />
        </div>
      </fieldset>
    </section> : <p className="column-details-empty">Type a name in the last row to add a trigger, or select one to view or edit it.</p>}
  </div>;
}

// --- partitioning -------------------------------------------------------------------------------------------------

export function PartitioningSection({ design, capabilities, issues, readOnly, dispatch }: SectionProps) {
  const support = capabilities.partitioning!;
  const { draft } = design;
  const partitioning = draft.partitioning;
  const locked = readOnly || (Boolean(design.original) && !support.alter);
  const strategy = support.strategies.find((item) => item.id === partitioning?.strategy) ?? null;
  const set = (next: PartitioningDraft | null) => dispatch({ type: 'PARTITIONING_SET', partitioning: next });
  const update = (patch: Partial<PartitioningDraft>) => partitioning && set({ ...partitioning, ...patch });
  const fresh = (id: string): PartitioningDraft => {
    const chosen = support.strategies.find((item) => item.id === id)!;
    return { strategy: id, expression: partitioning?.expression ?? '', columns: partitioning?.columns ?? [], count: chosen.definitions === 'count' ? 4 : null,
      partitions: chosen.definitions === 'count' ? [] : partitioning?.partitions ?? [],
      settings: Object.fromEntries(chosen.settings.filter((item) => item.defaultValue !== null).map((item) => [item.id, item.defaultValue!])) };
  };
  return <div className="designer-section">
    <section className="column-details" aria-label="Partitioning">
      {design.original && !support.alter && <p className="designer-warning">This server's designer partitions new tables only; the existing partitioning is shown read-only.</p>}
      <fieldset className="column-details-body" disabled={locked}>
        <label className="designer-flag"><input type="checkbox" checked={Boolean(partitioning)}
          onChange={(event) => set(event.target.checked ? fresh(support.strategies[0].id) : null)} /> Partition this table</label>
        {partitioning && <>
          <Field label="Method" hint={strategy?.description || undefined} messages={issues.get('partitioning.strategy')}>{(props) =>
            <select {...props} value={partitioning.strategy} onChange={(event) => set(fresh(event.target.value))}>
              {support.strategies.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select>}</Field>
          {strategy?.input === 'expression' && <Field label="Expression" messages={issues.get('partitioning.expression')}>{(props) =>
            <input {...props} type="text" className="expression" spellCheck={false} value={partitioning.expression} onChange={(event) => update({ expression: event.target.value })} />}</Field>}
          {strategy?.input === 'column' && <Field label="Column" messages={issues.get('partitioning.columns')}>{(props) =>
            <select {...props} value={partitioning.columns[0] ?? ''} onChange={(event) => update({ columns: event.target.value ? [event.target.value] : [] })}>
              <option value="">Choose a column</option>{draft.columns.map((column) => <option key={column.id} value={column.id}>{column.name || '(unnamed)'}</option>)}</select>}</Field>}
          {strategy?.input === 'columns' && <div className="designer-group" role="group" aria-label="Partitioning columns">
            <span className="designer-group-label">Columns</span>
            {draft.columns.map((column) => <label key={column.id} className="designer-flag"><input type="checkbox" checked={partitioning.columns.includes(column.id)}
              onChange={(event) => update({ columns: event.target.checked ? [...partitioning.columns, column.id] : partitioning.columns.filter((id) => id !== column.id) })} />
              {' '}{column.name || '(unnamed)'}</label>)}
            <FieldIssues id="partitioning-columns-issues" messages={issues.get('partitioning.columns')} />
          </div>}
          {strategy?.settings.map((setting) => <AttributeField key={setting.id} descriptor={setting} value={partitioning.settings[setting.id]} siblings={partitioning.settings}
            columns={draft.columns} messages={issues.get(`partitioning.settings.${setting.id}`)}
            onChange={(value) => { const { [setting.id]: _previous, ...rest } = partitioning.settings; update({ settings: value === null ? rest : { ...rest, [setting.id]: value } }); }} />)}
          {strategy?.definitions === 'count'
            ? <Field label="Partitions" messages={issues.get('partitioning.count')}>{(props) =>
              <input {...props} type="text" inputMode="numeric" value={partitioning.count ?? ''}
                onChange={(event) => update({ count: /^\d+$/.test(event.target.value) ? Number(event.target.value) : null })} />}</Field>
            : <div className="designer-group" role="group" aria-label={strategy?.definitions === 'boundaries' ? 'Boundary values' : 'Partitions'}>
              <table className="mini-grid"><thead><tr>{strategy?.definitions !== 'boundaries' && <th>Name</th>}
                <th>{strategy?.definitions === 'range' ? 'Values less than' : strategy?.definitions === 'list' ? 'Values in' : 'Boundary value'}</th><th /></tr></thead>
                <tbody>{partitioning.partitions.map((definition, position) => <tr key={definition.id}>
                  {strategy?.definitions !== 'boundaries' && <td><input type="text" aria-label={`Name of partition ${position + 1}`} value={definition.name}
                    aria-invalid={issues.has(`partitioning.partitions.${definition.id}.name`) || undefined}
                    onChange={(event) => update({ partitions: partitioning.partitions.map((item) => item === definition ? { ...item, name: event.target.value } : item) })} /></td>}
                  <td><input type="text" className="expression" aria-label={`Values of partition ${position + 1}`} placeholder={strategy?.valuesHint} value={definition.values}
                    aria-invalid={issues.has(`partitioning.partitions.${definition.id}.values`) || undefined}
                    title={issuesUnder(issues, `partitioning.partitions.${definition.id}`).join(' ') || undefined}
                    onChange={(event) => update({ partitions: partitioning.partitions.map((item) => item === definition ? { ...item, values: event.target.value } : item) })} /></td>
                  <td className="row-actions"><button type="button" className="icon-button" aria-label={`Remove partition ${position + 1}`}
                    onClick={() => update({ partitions: partitioning.partitions.filter((item) => item !== definition) })}><Trash2 size={13} /></button></td>
                </tr>)}</tbody></table>
              <button type="button" className="secondary-button" onClick={() => update({ partitions: [...partitioning.partitions,
                { id: crypto.randomUUID(), name: strategy?.definitions === 'boundaries' ? '' : `p${partitioning.partitions.length}`, values: '' }] })}>
                <Plus size={12} /> Add {strategy?.definitions === 'boundaries' ? 'boundary' : 'partition'}</button>
              <FieldIssues id="partitioning-partitions-issues" messages={issues.get('partitioning.partitions')} />
            </div>}
        </>}
        <FieldIssues id="partitioning-issues" messages={issues.get('partitioning')} />
      </fieldset>
    </section>
  </div>;
}

// --- options ------------------------------------------------------------------------------------------------------

export function OptionsSection({ design, capabilities, issues, readOnly, dispatch }: SectionProps) {
  const { draft } = design;
  return <div className="designer-section">
    <section className="column-details" aria-label="Table options">
      <fieldset className="column-details-body" disabled={readOnly}>
        {capabilities.tableOptions.map((option) => {
          const owner = option.requires ? capabilities.tableOptions.find((item) => item.id === option.requires) : undefined;
          const enabled = !option.requires || draft.options[option.requires] === true;
          return <AttributeField key={option.id} descriptor={option} value={draft.options[option.id]} siblings={draft.options} columns={draft.columns}
            disabled={!enabled && draft.options[option.id] === undefined} disabledReason={owner ? `Needs ${owner.label}.` : undefined}
            messages={issues.get(`options.${option.id}`)} onChange={(value) => dispatch({ type: 'OPTION_CHANGED', option: option.id, value })} />;
        })}
      </fieldset>
    </section>
  </div>;
}

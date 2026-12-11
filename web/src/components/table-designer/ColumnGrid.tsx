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

import { Fragment, useLayoutEffect, useRef, type FocusEvent, type KeyboardEvent } from 'react';
import { Trash2 } from 'lucide-react';
import type { AttributeDescriptor, ColumnDraft, TableDesignerCapabilities } from '../../models/tableDesigner';
import {
  canMoveColumn, columnPath, emptyColumn, emptyIndex, isUniqueColumn, proposedParams, type ColumnPatch, type TableDesign, type TableDesignAction,
} from '../../tableDesigner/design';
import { TypeCombobox, type TypeValue } from './TypeCombobox';

interface ColumnGridProps {
  design: TableDesign;
  capabilities: TableDesignerCapabilities;
  issues: Map<string, string[]>;
  selectedId: string;
  readOnly: boolean;
  onSelect: (columnId: string) => void;
  dispatch: (action: TableDesignAction) => void;
  onDelete: (columnId: string) => void;
  onTypeError: (columnId: string, message: string | null) => void;
}

type TextField = 'name' | 'default';
/** The value of a text cell when it got focus, so Escape can restore it; `inserted` when this edit created the column. */
interface EditStart { columnId: string; field: TextField; value: string; inserted: boolean }

const defaultText = (column: ColumnDraft) => column.computed ? column.computed.expression : column.default.kind === 'null' ? '' : column.default.value;

/**
 * The spreadsheet of columns. One empty insertion row always follows the columns: focusing it creates nothing; typing a
 * name or choosing a type turns it into a column (once — the draft ignores a second insert of the same id) and a new
 * insertion row appears. Tab moves between cells, Enter and the arrow keys move between rows in the same cell, Escape
 * restores the cell, Alt+Arrow keys move the column.
 */
export function ColumnGrid({ design, capabilities, issues, selectedId, readOnly, onSelect, dispatch, onDelete, onTypeError }: ColumnGridProps) {
  const table = useRef<HTMLTableElement>(null);
  const editStart = useRef<EditStart | null>(null);
  const pendingFocus = useRef<{ row: number; field: string } | null>(null);
  const columns = design.draft.columns;
  const flags = capabilities.columnAttributes.filter((attribute) => attribute.kind === 'flag' && attribute.short);
  const computed = capabilities.computed;
  const defaultType = capabilities.dataTypes.find((type) => type.id === capabilities.defaultType);

  useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = null;
    table.current?.querySelector<HTMLElement>(`[data-row="${target.row}"][data-field="${target.field}"]`)?.focus();
  });

  const cell = (row: number, field: string) => table.current?.querySelector<HTMLElement>(`[data-row="${row}"][data-field="${field}"]`);
  const insert = (patch: ColumnPatch) => {
    dispatch({ type: 'COLUMN_INSERTED', column: emptyColumn(design.insertionId, patch), nextInsertionId: crypto.randomUUID() });
    onSelect(design.insertionId);
  };
  const change = (columnId: string, patch: ColumnPatch) => dispatch({ type: 'COLUMN_CHANGED', columnId, patch });

  const setName = (column: ColumnDraft | null, name: string) => {
    if (column) { change(column.id, { name }); return; }
    if (!name) return;
    // A name typed first takes the plugin's default type.
    if (editStart.current?.columnId === design.insertionId) editStart.current.inserted = true;
    insert({ name, typeId: defaultType?.id ?? null, params: defaultType ? proposedParams(defaultType) : {} });
  };
  const setType = (column: ColumnDraft | null, value: TypeValue) => {
    if (column) change(column.id, { typeId: value.typeId, params: value.params });
    else if (value.typeId) insert({ typeId: value.typeId, params: value.params });
  };
  const setDefault = (column: ColumnDraft, text: string) => {
    if (column.computed) change(column.id, { computed: { ...column.computed, expression: text } });
    else if (!text) change(column.id, { default: { kind: 'none', value: '' } });
    else change(column.id, { default: { kind: column.default.kind === 'expression' ? 'expression' : 'literal', value: text } });
  };
  // UQ is a one-column unique index (or constraint, where the server has both), kept with the other indexes.
  const setUnique = (column: ColumnDraft, unique: boolean) => {
    const support = capabilities.indexes;
    if (!support) change(column.id, { unique });
    else if (!unique) dispatch({ type: 'COLUMN_UNIQUE_SET', columnId: column.id, unique: false });
    else dispatch({ type: 'COLUMN_UNIQUE_SET', columnId: column.id, unique: true, index: emptyIndex(crypto.randomUUID(), support.defaultType, {
      name: `${column.name || 'column'}_UNIQUE`, unique: true, constraint: support.uniqueConstraints,
      columns: [{ columnId: column.id, descending: false, length: null }] }) });
  };
  const resize = (key: string, width: number) => dispatch({ type: 'LAYOUT_CHANGED', patch: { columnWidths: { [key]: Math.max(60, Math.min(600, Math.round(width))) } } });
  const widths = design.layout.columnWidths;
  const setComputed = (column: ColumnDraft, on: boolean) => change(column.id, on
    ? { computed: { expression: '', persisted: false }, default: { kind: 'none', value: '' },
      ...(computed && !computed.typeRequired ? { typeId: null, params: {} } : {}) }
    : { computed: null });

  const onFocus = (event: FocusEvent<HTMLTableElement>) => {
    const target = event.target as HTMLElement;
    const row = Number(target.dataset.row);
    const field = target.dataset.field;
    if (Number.isNaN(row) || !field) return;
    const column = columns[row] ?? null;
    onSelect(column?.id ?? design.insertionId);
    if (field === 'name' || field === 'default') {
      editStart.current = { columnId: column?.id ?? design.insertionId, field, inserted: false,
        value: column ? (field === 'name' ? column.name : defaultText(column)) : '' };
    } else editStart.current = null;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTableElement>) => {
    const target = event.target as HTMLElement;
    const row = Number(target.dataset.row);
    const field = target.dataset.field;
    if (Number.isNaN(row) || !field || field === 'type') return;
    const column = columns[row];
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      if (!column || readOnly) return;
      const offset = event.key === 'ArrowUp' ? -1 : 1;
      if (!canMoveColumn(design, capabilities.columnReorder !== false, column.id, offset)) return;
      dispatch({ type: 'COLUMN_MOVED', columnId: column.id, offset });
      pendingFocus.current = { row: row + offset, field };
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown' || (event.key === 'Enter' && target instanceof HTMLInputElement && target.type === 'text')) {
      const next = cell(row + (event.key === 'ArrowUp' ? -1 : 1), field);
      if (next) { event.preventDefault(); next.focus(); }
      else if (event.key === 'Enter') event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && (field === 'name' || field === 'default')) {
      const start = editStart.current;
      if (!start || start.field !== field) return;
      event.preventDefault();
      if (start.inserted) {
        // The column exists only because of this edit: cancelling it removes it again.
        dispatch({ type: 'COLUMN_REMOVED', columnId: start.columnId });
        pendingFocus.current = { row: columns.length - 1, field };
      } else if (column && field === 'name') change(column.id, { name: start.value });
      else if (column) setDefault(column, start.value);
      editStart.current = { ...start, inserted: false };
    }
  };

  const applies = (attribute: AttributeDescriptor, column: ColumnDraft) =>
    capabilities.dataTypes.find((type) => type.id === column.typeId)?.supportedAttributes.includes(attribute.id) ?? false;

  const rows = [...columns.map((column) => ({ column, id: column.id })), { column: null, id: design.insertionId }];
  return <div className="column-grid-wrap">
    <table ref={table} className="column-grid" aria-label="Columns" onFocus={onFocus} onKeyDown={onKeyDown}>
      <colgroup>
        <col className="row-number" /><col style={{ width: widths.name ?? 180 }} /><col style={{ width: widths.type ?? 170 }} />
        {['pk', 'nn', 'uq', ...flags.map((flag) => flag.id), ...(computed ? ['computed'] : [])].map((key) => <col key={key} className="flag-col" />)}
        <col style={{ width: widths.default ?? 200 }} /><col className="actions-col" />
      </colgroup>
      <thead><tr>
        <th scope="col" className="row-number"><span className="sr-only">Position</span></th>
        <th scope="col">Column Name<ColumnResizer label="Column Name" width={widths.name ?? 180} onResize={(width) => resize('name', width)} /></th>
        <th scope="col">Datatype<ColumnResizer label="Datatype" width={widths.type ?? 170} onResize={(width) => resize('type', width)} /></th>
        <th scope="col" title="Primary key">PK</th>
        <th scope="col" title="Not null">NN</th>
        <th scope="col" title="Unique">UQ</th>
        {flags.map((flag) => <th scope="col" key={flag.id} title={flag.label + (flag.deprecated ? ' (deprecated)' : '')}>{flag.short}</th>)}
        {computed && <th scope="col" title={computed.label}>{computed.short}</th>}
        <th scope="col">Default/Expression<ColumnResizer label="Default/Expression" width={widths.default ?? 200} onResize={(width) => resize('default', width)} /></th>
        <th scope="col"><span className="sr-only">Actions</span></th>
      </tr></thead>
      <tbody>
        {rows.map(({ column, id }, index) => {
          const name = column ? column.name || `column ${index + 1}` : 'new column';
          const hasIssues = column ? [...issues.keys()].some((path) => path.startsWith(`columns.${column.id}.`)) : false;
          const invalid = (field: string) => column ? issues.has(columnPath(column.id, field)) : false;
          const typeInvalid = column ? [...issues.keys()].some((path) => path === columnPath(column.id, 'type') || path.startsWith(columnPath(column.id, 'params.'))) : false;
          const typeLocked = Boolean(column?.computed && computed && !computed.typeRequired);
          const disabled = readOnly || !column;
          const check = (field: string, label: string, checked: boolean, onChange: (value: boolean) => void, enabled = true, reason?: string) =>
            <td className="flag-cell" title={!column ? 'Name the column first.' : !enabled && reason ? reason : undefined}>
              <input type="checkbox" aria-label={`${label} for ${name}`} checked={checked} disabled={disabled || (!enabled && !checked)}
                aria-invalid={invalid(field) || undefined} data-row={index} data-field={field} onChange={(event) => onChange(event.target.checked)} />
            </td>;
          return <tr key={id} className={`${id === selectedId ? 'selected' : ''}${column ? '' : ' insertion-row'}${hasIssues ? ' has-issues' : ''}`}
            aria-label={column ? undefined : 'New column'} onClick={() => onSelect(id)}>
            <th scope="row" className="row-number">{column ? index + 1 : '*'}</th>
            <td><input type="text" aria-label={column ? `Name of ${name}` : 'Name of new column'} value={column?.name ?? ''}
              placeholder={column ? undefined : 'Add column'} disabled={readOnly} spellCheck={false} autoComplete="off"
              aria-invalid={invalid('name') || undefined} title={issues.get(column ? columnPath(column.id, 'name') : '')?.join(' ')}
              data-row={index} data-field="name" onChange={(event) => setName(column, event.target.value)} /></td>
            <td className="type-cell" title={typeLocked ? `A ${computed?.label.toLowerCase()} column takes its type from the expression.` : undefined}>
              <TypeCombobox label={column ? `Data type of ${name}` : 'Data type of new column'} types={capabilities.dataTypes}
                value={{ typeId: column?.typeId ?? null, params: column?.params ?? {} }} disabled={readOnly || typeLocked} invalid={typeInvalid}
                cell={{ row: index, field: 'type' }} onCommit={(value) => setType(column, value)}
                onTextError={(message) => onTypeError(id, message)} />
            </td>
            {check('primaryKey', 'Primary key', column?.primaryKey ?? false, (value) => column && change(column.id, { primaryKey: value }))}
            {check('notNull', 'Not null', column?.notNull ?? false, (value) => column && change(column.id, { notNull: value }),
              !column?.primaryKey, 'Primary key columns are always NOT NULL.')}
            {check('unique', 'Unique', column ? isUniqueColumn(design.draft, column) : false, (value) => column && setUnique(column, value))}
            {flags.map((flag) => <Fragment key={flag.id}>{check(`attributes.${flag.id}`, flag.label, column?.attributes[flag.id] === true,
              (value) => column && dispatch({ type: 'COLUMN_ATTRIBUTE_CHANGED', columnId: column.id, attribute: flag.id, value: value ? true : null }),
              column ? applies(flag, column) : false, column?.typeId ? `${flag.label} does not apply to this type.` : 'Choose a data type first.')}</Fragment>)}
            {computed && check('computed', computed.label, Boolean(column?.computed), (value) => column && setComputed(column, value))}
            <td><input type="text" aria-label={column ? `${column.computed ? `${computed?.label ?? 'Computed'} expression` : 'Default value'} of ${name}` : 'Default value of new column'}
              className={column?.computed || column?.default.kind === 'expression' ? 'expression' : undefined}
              value={column ? defaultText(column) : ''} placeholder={column?.default.kind === 'null' ? 'NULL' : column?.computed ? 'Expression' : undefined}
              disabled={disabled} spellCheck={false} autoComplete="off" data-row={index} data-field="default"
              aria-invalid={invalid(column?.computed ? 'computed' : 'default') || undefined}
              onChange={(event) => column && setDefault(column, event.target.value)} /></td>
            <td className="row-actions">{column && <button type="button" className="icon-button" tabIndex={-1} aria-label={`Delete ${name}`}
              title={`Delete ${name}`} disabled={readOnly} onClick={(event) => { event.stopPropagation(); onDelete(column.id); }}><Trash2 size={13} /></button>}</td>
          </tr>;
        })}
      </tbody>
    </table>
  </div>;
}

/** A column edge in a header: drag, or focus it and use the arrow keys, to change the column's width. */
export function ColumnResizer({ label, width, onResize }: { label: string; width: number; onResize: (width: number) => void }) {
  const start = useRef<{ x: number; width: number } | null>(null);
  return <span className="column-resizer" role="separator" aria-orientation="vertical" aria-label={`Resize ${label}`} tabIndex={0}
    aria-valuenow={width} aria-valuemin={60} aria-valuemax={600}
    onPointerDown={(event) => { event.preventDefault(); start.current = { x: event.clientX, width }; event.currentTarget.setPointerCapture(event.pointerId); }}
    onPointerMove={(event) => { if (start.current) onResize(start.current.width + event.clientX - start.current.x); }}
    onPointerUp={(event) => { start.current = null; event.currentTarget.releasePointerCapture(event.pointerId); }}
    onKeyDown={(event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      event.stopPropagation();
      onResize(width + (event.key === 'ArrowLeft' ? -10 : 10));
    }} />;
}

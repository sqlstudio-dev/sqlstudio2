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

import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import { shortcutTitle } from '../../host/shortcuts';
import type { ColumnDraft, DefaultKind, ParamValue, TableDesignerCapabilities, TypeParameterDescriptor } from '../../models/tableDesigner';
import { columnPath, type ColumnPatch, type TableDesignAction } from '../../tableDesigner/design';
import { AttributeField, Field } from './fields';
import { TypeCombobox } from './TypeCombobox';

interface ColumnDetailsProps {
  column: ColumnDraft | null;
  /** The UQ flag as the grid shows it, and how to change it (a one-column unique index). */
  unique: boolean;
  onUnique: (unique: boolean) => void;
  canMove: (offset: -1 | 1) => boolean;
  position: number;
  count: number;
  capabilities: TableDesignerCapabilities;
  issues: Map<string, string[]>;
  readOnly: boolean;
  dispatch: (action: TableDesignAction) => void;
  onDelete: (columnId: string) => void;
  onTypeError: (columnId: string, message: string | null) => void;
}

const DEFAULT_KINDS: { kind: DefaultKind; label: string }[] = [
  { kind: 'none', label: 'No default' }, { kind: 'null', label: 'NULL' }, { kind: 'literal', label: 'Value' }, { kind: 'expression', label: 'Expression' },
];

/** A parameter edited by its declared kind; text that is not a valid number is kept for the plugin to report. */
function ParameterField({ parameter, value, disabled, messages, onChange }: {
  parameter: TypeParameterDescriptor; value: ParamValue | undefined; disabled: boolean; messages?: string[];
  onChange: (value: ParamValue | null) => void;
}) {
  const range = parameter.min !== null && parameter.max !== null ? `${parameter.min}–${parameter.max}` : '';
  const hint = [range, parameter.choices.length && parameter.kind === 'integer' ? `or ${parameter.choices.join(' / ')}` : '',
    parameter.required ? 'required' : 'optional'].filter(Boolean).join(', ');
  return <Field label={parameter.label} hint={parameter.kind === 'enum-list' ? 'One value per line.' : hint} messages={messages}>{(props) => {
    if (parameter.kind === 'enum-list') {
      return <textarea {...props} rows={4} disabled={disabled} spellCheck={false} value={Array.isArray(value) ? value.join('\n') : ''}
        onChange={(event) => onChange(event.target.value === '' ? null : event.target.value.split('\n'))} />;
    }
    if (parameter.kind === 'choice') {
      return <select {...props} disabled={disabled} value={typeof value === 'string' ? value : ''}
        onChange={(event) => onChange(event.target.value || null)}>
        <option value="">Not set</option>
        {parameter.choices.map((choice) => <option key={choice} value={choice}>{choice}</option>)}
      </select>;
    }
    return <input {...props} type="text" disabled={disabled} spellCheck={false} inputMode={parameter.kind === 'integer' ? 'numeric' : undefined}
      value={value === undefined || Array.isArray(value) ? '' : String(value)}
      placeholder={parameter.defaultValue === null ? '' : String(parameter.defaultValue)}
      onChange={(event) => {
        const text = event.target.value.trim();
        if (text === '') onChange(null);
        else if (parameter.kind !== 'integer') onChange(event.target.value);
        else if (/^[+-]?\d+$/.test(text)) onChange(Number(text));
        else onChange(parameter.choices.find((choice) => choice === text.toUpperCase()) ?? text);
      }} />;
  }}</Field>;
}

/** The selected column in full: every field the grid shows, plus parameters, default kind, attributes and comment. */
export function ColumnDetails({ column, unique, onUnique, canMove, position, count, capabilities, issues, readOnly, dispatch, onDelete, onTypeError }: ColumnDetailsProps) {
  if (!column) {
    return <section className="column-details" aria-label="Column details">
      <p className="column-details-empty">Type a name or choose a data type in the last row to add a column.</p>
    </section>;
  }
  const change = (patch: ColumnPatch) => dispatch({ type: 'COLUMN_CHANGED', columnId: column.id, patch });
  const messages = (field: string) => issues.get(columnPath(column.id, field));
  const type = capabilities.dataTypes.find((item) => item.id === column.typeId);
  const computed = capabilities.computed;
  const typeLocked = Boolean(column.computed && computed && !computed.typeRequired);
  const attributes = capabilities.columnAttributes.filter((attribute) =>
    type?.supportedAttributes.includes(attribute.id) || column.attributes[attribute.id] !== undefined);
  const label = column.name || `column ${position + 1}`;
  const setParam = (id: string, value: ParamValue | null) => {
    const { [id]: _previous, ...rest } = column.params;
    change({ params: value === null ? rest : { ...rest, [id]: value } });
  };
  const unknownParams = Object.keys(column.params).filter((id) => !type?.parameters.some((parameter) => parameter.id === id));

  return <section className="column-details" aria-label={`Details of ${label}`}>
    <header className="column-details-header">
      <h3>{label}</h3>
      <div className="column-details-actions">
        <button type="button" className="icon-button" aria-label="Move column up" {...shortcutTitle('Move up ({Alt+↑})')} disabled={readOnly || position === 0 || !canMove(-1)}
          onClick={() => dispatch({ type: 'COLUMN_MOVED', columnId: column.id, offset: -1 })}><ArrowUp size={14} /></button>
        <button type="button" className="icon-button" aria-label="Move column down" {...shortcutTitle('Move down ({Alt+↓})')} disabled={readOnly || position >= count - 1 || !canMove(1)}
          onClick={() => dispatch({ type: 'COLUMN_MOVED', columnId: column.id, offset: 1 })}><ArrowDown size={14} /></button>
        <button type="button" className="icon-button" aria-label="Delete column" title="Delete column" disabled={readOnly}
          onClick={() => onDelete(column.id)}><Trash2 size={14} /></button>
      </div>
    </header>
    <fieldset className="column-details-body" disabled={readOnly}>
      <Field label="Name" messages={messages('name')}>{(props) =>
        <input {...props} type="text" spellCheck={false} value={column.name} onChange={(event) => change({ name: event.target.value })} />}</Field>
      <Field label="Data type" hint={typeLocked ? `Taken from the ${computed?.label.toLowerCase()} expression.` : type?.description || undefined}
        messages={messages('type')}>{(props) =>
        <TypeCombobox label="Data type" inputId={props.id} types={capabilities.dataTypes} value={{ typeId: column.typeId, params: column.params }}
          disabled={readOnly || typeLocked} invalid={Boolean(props['aria-invalid'])} describedBy={props['aria-describedby']}
          onCommit={(value) => change({ typeId: value.typeId, params: value.params })} onTextError={(message) => onTypeError(`${column.id}:details`, message)} />}</Field>
      {type && type.parameters.length > 0 && <div className="designer-group" role="group" aria-label={`${type.sqlName} parameters`}>
        {type.parameters.map((parameter) => <ParameterField key={parameter.id} parameter={parameter} value={column.params[parameter.id]} disabled={readOnly}
          messages={messages(`params.${parameter.id}`)} onChange={(value) => setParam(parameter.id, value)} />)}
      </div>}
      {unknownParams.map((id) => <p key={id} className="field-error">{messages(`params.${id}`)?.join(' ') ?? `${id} is not a parameter of this type.`}
        {' '}<button type="button" className="link-button" onClick={() => setParam(id, null)}>Remove</button></p>)}

      <div className="designer-group designer-flags" role="group" aria-label="Constraints">
        <label><input type="checkbox" checked={column.primaryKey} onChange={(event) => change({ primaryKey: event.target.checked })} /> Primary key</label>
        <label title={column.primaryKey ? 'Primary key columns are always NOT NULL.' : undefined}>
          <input type="checkbox" checked={column.notNull} disabled={column.primaryKey} aria-invalid={messages('notNull') ? true : undefined}
            onChange={(event) => change({ notNull: event.target.checked })} /> Not null</label>
        <label><input type="checkbox" checked={unique} aria-invalid={messages('unique') ? true : undefined}
          onChange={(event) => onUnique(event.target.checked)} /> Unique</label>
        {['primaryKey', 'notNull', 'unique'].flatMap((field) => messages(field) ?? []).map((message) => <span key={message} className="field-error">{message}</span>)}
      </div>

      {computed && <div className="designer-group" role="group" aria-label={computed.label}>
        <label className="designer-flag"><input type="checkbox" checked={Boolean(column.computed)}
          onChange={(event) => change(event.target.checked
            ? { computed: { expression: '', persisted: false }, default: { kind: 'none', value: '' }, ...(computed.typeRequired ? {} : { typeId: null, params: {} }) }
            : { computed: null })} /> {computed.label} column</label>
        {column.computed && <>
          <Field label="Expression" hint={computed.description} messages={messages('computed')}>{(props) =>
            <textarea {...props} rows={2} spellCheck={false} className="expression" value={column.computed?.expression ?? ''}
              onChange={(event) => change({ computed: { expression: event.target.value, persisted: column.computed?.persisted ?? false } })} />}</Field>
          <label className="designer-flag"><input type="checkbox" checked={column.computed.persisted}
            onChange={(event) => change({ computed: { expression: column.computed?.expression ?? '', persisted: event.target.checked } })} /> {computed.persistedLabel}</label>
        </>}
      </div>}

      {!column.computed && <div className="designer-group" role="group" aria-label="Default">
        <Field label="Default" messages={messages('default')}>{(props) =>
          <select {...props} value={column.default.kind} onChange={(event) => change({ default: { kind: event.target.value as DefaultKind, value: column.default.value } })}>
            {DEFAULT_KINDS.filter((item) => item.kind !== 'expression' || capabilities.expressionDefaults)
              .map((item) => <option key={item.kind} value={item.kind}>{item.label}</option>)}
          </select>}</Field>
        {(column.default.kind === 'literal' || column.default.kind === 'expression') &&
          <Field label={column.default.kind === 'literal' ? 'Default value' : 'Default expression'}
            hint={column.default.kind === 'literal' ? 'Written as a quoted value where the type needs it.' : 'SQL written as given, e.g. CURRENT_TIMESTAMP.'}>{(props) =>
            <input {...props} type="text" spellCheck={false} className={column.default.kind === 'expression' ? 'expression' : undefined}
              value={column.default.value} onChange={(event) => change({ default: { kind: column.default.kind, value: event.target.value } })} />}</Field>}
      </div>}

      {attributes.length > 0 && <div className="designer-group" role="group" aria-label="Attributes">
        {attributes.map((attribute) => {
          const required = attribute.requires ? column.attributes[attribute.requires] === true : true;
          const owner = capabilities.columnAttributes.find((item) => item.id === attribute.requires);
          return <AttributeField key={attribute.id} descriptor={attribute} value={column.attributes[attribute.id]}
            disabled={readOnly || (!required && column.attributes[attribute.id] === undefined)}
            disabledReason={owner ? `Needs ${owner.label}.` : undefined} messages={messages(`attributes.${attribute.id}`)}
            onChange={(value) => dispatch({ type: 'COLUMN_ATTRIBUTE_CHANGED', columnId: column.id, attribute: attribute.id, value })} />;
        })}
      </div>}

      {capabilities.columnComments && <Field label="Comment" messages={messages('comment')}>{(props) =>
        <textarea {...props} rows={2} maxLength={capabilities.maxColumnComment} value={column.comment}
          onChange={(event) => change({ comment: event.target.value })} />}</Field>}
    </fieldset>
  </section>;
}

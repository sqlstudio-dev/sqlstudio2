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


import { useId, type ReactNode } from 'react';
import type { AttributeDescriptor, AttributeValue } from '../../models/tableDesigner';
import { SearchSelect } from './SearchSelect';

/** Messages for one field, announced and linked to it with aria-describedby. */
export function FieldIssues({ id, messages }: { id: string; messages: readonly string[] | undefined }) {
  if (!messages?.length) return null;
  return <span id={id} className="field-error">{messages.join(' ')}</span>;
}

interface FieldProps {
  label: string;
  hint?: string;
  messages?: readonly string[];
  children: (props: { id: string; 'aria-invalid'?: boolean; 'aria-describedby'?: string }) => ReactNode;
}

/** A labelled control with its hint and field-level issues. */
export function Field({ label, hint, messages, children }: FieldProps) {
  const id = useId();
  const described = [hint ? `${id}-hint` : '', messages?.length ? `${id}-issues` : ''].filter(Boolean).join(' ');
  return <div className="designer-field">
    <label htmlFor={id}>{label}</label>
    {children({ id, 'aria-invalid': messages?.length ? true : undefined, 'aria-describedby': described || undefined })}
    {hint && <small id={`${id}-hint`} className="field-hint">{hint}</small>}
    <FieldIssues id={`${id}-issues`} messages={messages} />
  </div>;
}

/** Choices of a `choice` attribute, narrowed by the value of the field it is filtered by (collations of a character set). */
export function availableChoices(descriptor: AttributeDescriptor, siblings: Record<string, AttributeValue | undefined>): readonly string[] {
  const owner = descriptor.filterBy ? siblings[descriptor.filterBy] : undefined;
  return typeof owner === 'string' && owner && descriptor.choiceGroups?.[owner] ? descriptor.choiceGroups[owner] : descriptor.choices;
}

/** Lists longer than this get a searchable box instead of a plain select. */
const SEARCHABLE = 12;

/**
 * One plugin-declared attribute or table option, edited by its declared kind. Clearing a value (empty choice or text)
 * reports `null`, which removes it so the server default applies. `columns` lists the draft's columns for `column`
 * attributes; `siblings` are the other values of the same owner, for choices filtered by another field.
 */
export function AttributeField({ descriptor, value, disabled, disabledReason, messages, onChange, columns = [], siblings = {} }: {
  descriptor: AttributeDescriptor; value: AttributeValue | undefined; disabled?: boolean; disabledReason?: string;
  messages?: readonly string[]; onChange: (value: AttributeValue | null) => void;
  columns?: readonly { id: string; name: string }[]; siblings?: Record<string, AttributeValue | undefined>;
}) {
  const flagId = useId();
  const label = descriptor.label + (descriptor.deprecated ? ' (deprecated)' : '');
  const hint = [disabled && disabledReason, descriptor.description, descriptor.kind === 'text' && descriptor.pattern
    ? 'The server did not list the names; type one.' : ''].filter(Boolean).join(' ') || undefined;
  if (descriptor.kind === 'flag') {
    const id = flagId;
    return <div className="designer-field designer-flag">
      <label><input type="checkbox" checked={value === true} disabled={disabled} aria-describedby={hint ? `${id}-hint` : undefined}
        onChange={(event) => onChange(event.target.checked ? true : null)} /> {label}</label>
      {hint && <small id={`${id}-hint`} className="field-hint">{hint}</small>}
      <FieldIssues id={`${id}-issues`} messages={messages} />
    </div>;
  }
  const emptyLabel = descriptor.defaultValue === null ? 'Server default' : `Default (${String(descriptor.defaultValue)})`;
  return <Field label={label} hint={hint} messages={messages}>{(props) => {
    if (descriptor.kind === 'column') {
      return <select {...props} value={typeof value === 'string' ? value : ''} disabled={disabled}
        onChange={(event) => onChange(event.target.value || null)}>
        <option value="">Choose a column</option>
        {columns.map((column) => <option key={column.id} value={column.id}>{column.name || '(unnamed)'}</option>)}
      </select>;
    }
    if (descriptor.kind === 'choice') {
      const choices = availableChoices(descriptor, siblings);
      const current = typeof value === 'string' ? value : '';
      if (choices.length > SEARCHABLE) {
        return <SearchSelect id={props.id} label={label} value={current} options={choices} emptyLabel={emptyLabel} disabled={disabled}
          describedBy={props['aria-describedby']} invalid={props['aria-invalid']} onChange={(choice) => onChange(choice || null)} />;
      }
      return <select {...props} value={current} disabled={disabled} onChange={(event) => onChange(event.target.value === '' ? null : event.target.value)}>
        <option value="">{emptyLabel}</option>
        {/* A value no longer offered stays visible, so it is never dropped silently. */}
        {current && !choices.includes(current) && <option value={current}>{current}</option>}
        {choices.map((choice) => <option key={choice} value={choice}>{choice}</option>)}
      </select>;
    }
    if (descriptor.kind === 'integer') {
      return <input {...props} type="text" inputMode="numeric" disabled={disabled}
        value={value === undefined || typeof value === 'boolean' ? '' : String(value)}
        placeholder={descriptor.defaultValue === null ? '' : String(descriptor.defaultValue)}
        onChange={(event) => {
          const text = event.target.value.trim();
          // Anything that is not a whole number is kept as typed, for the plugin to report.
          onChange(text === '' ? null : /^[+-]?\d+$/.test(text) ? Number(text) : text);
        }} />;
    }
    return <input {...props} type="text" disabled={disabled} spellCheck={false} value={typeof value === 'string' ? value : ''}
      onChange={(event) => onChange(event.target.value === '' ? null : event.target.value)} />;
  }}</Field>;
}

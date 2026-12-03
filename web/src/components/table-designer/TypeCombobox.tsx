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

import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { DataTypeDescriptor, ParamValue } from '../../models/tableDesigner';
import { formatType, parseTypeText, proposedParams } from '../../tableDesigner/design';

export interface TypeValue { typeId: string | null; params: Record<string, ParamValue> }

interface TypeComboboxProps {
  label: string;
  /** Lets an outer <label> point at the box. */
  inputId?: string;
  types: readonly DataTypeDescriptor[];
  value: TypeValue;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  /** Data attributes that let the grid move focus between cells. */
  cell?: { row: number; field: string };
  onCommit: (value: TypeValue) => void;
  /** Text that cannot be read as a type stays in the box; the owner blocks Apply while any is pending. */
  onTextError: (message: string | null) => void;
}

const MAX_OPTIONS = 200;

/** What a value looks like in the box. */
export function typeText(types: readonly DataTypeDescriptor[], value: TypeValue): string {
  const type = types.find((item) => item.id === value.typeId);
  return type ? formatType(type, value.params) : '';
}

/**
 * Data type picker (WAI-ARIA combobox with a grouped listbox). Typing filters the plugin's types by name or alias;
 * arrows move, Enter chooses, Escape closes and then reverts. A type with parameters is written with its proposed values
 * and the first one selected, so typing replaces it: VARCHAR(45) → type 100 → VARCHAR(100). Text such as
 * `decimal(10,2)` is read when committed (Enter, Tab or leaving the box); values are never clamped.
 */
export function TypeCombobox({ label, inputId, types, value, disabled, invalid, describedBy, cell, onCommit, onTextError }: TypeComboboxProps) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const committed = typeText(types, value);
  const [editing, setEditing] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [selectRange, setSelectRange] = useState<[number, number] | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number; width: number } | null>(null);
  const text = editing ?? committed;

  const query = /^[^(]*/.exec(text)?.[0].trim().toUpperCase() ?? '';
  const options = useMemo(() => {
    const filtering = editing !== null && query !== '' && editing !== committed;
    const matching = filtering
      ? types.filter((type) => [type.sqlName, ...type.aliases].some((name) => name.toUpperCase().includes(query)))
      : types;
    // Names starting with the query first, then the rest, each in the plugin's order.
    const starts = (type: DataTypeDescriptor) => [type.sqlName, ...type.aliases].some((name) => name.toUpperCase().startsWith(query));
    return (filtering ? [...matching.filter(starts), ...matching.filter((type) => !starts(type))] : matching).slice(0, MAX_OPTIONS);
  }, [types, query, editing, committed]);
  const groups = useMemo(() => {
    const byCategory = new Map<string, DataTypeDescriptor[]>();
    for (const type of options) byCategory.set(type.category, [...(byCategory.get(type.category) ?? []), type]);
    return [...byCategory.entries()];
  }, [options]);
  // Keyboard order follows the grouped display.
  const ordered = useMemo(() => groups.flatMap(([, items]) => items), [groups]);
  const activeIndex = Math.min(active, ordered.length - 1);

  useLayoutEffect(() => {
    if (selectRange && input.current) { input.current.setSelectionRange(...selectRange); setSelectRange(null); }
  }, [selectRange]);

  const report = (message: string | null) => { setError(message); onTextError(message); };
  const show = () => {
    const box = input.current?.getBoundingClientRect();
    if (box) setPosition({ left: box.left, top: box.bottom + 2, width: Math.max(box.width, 220) });
    setOpen(true);
  };

  const choose = (type: DataTypeDescriptor) => {
    const params = proposedParams(type);
    const formatted = formatType(type, params);
    onCommit({ typeId: type.id, params });
    report(null);
    setOpen(false);
    // Keep editing so the proposed parameter can be overwritten right away.
    setEditing(formatted);
    const start = formatted.indexOf('(');
    if (start >= 0) {
      const end = formatted.indexOf(',', start) >= 0 ? formatted.indexOf(',', start) : formatted.lastIndexOf(')');
      setSelectRange([start + 1, end]);
    }
  };

  /** Reads typed text into a type; true when there was nothing to read or it was read. */
  const commitText = (): boolean => {
    if (editing === null || editing === committed) { report(null); return true; }
    if (!editing.trim()) {
      if (value.typeId !== null) onCommit({ typeId: null, params: {} });
      report(null);
      return true;
    }
    const parsed = parseTypeText(editing, types);
    if ('error' in parsed) { report(parsed.error); return false; }
    onCommit(parsed);
    report(null);
    setEditing(null);
    return true;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) { show(); return; }
      setActive((index) => (Math.min(index, ordered.length - 1) + (event.key === 'ArrowDown' ? 1 : -1) + ordered.length) % ordered.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      // Typed parameters are read as written; the list only chooses a bare type name.
      if (open && ordered[activeIndex] && !text.includes('(')) choose(ordered[activeIndex]);
      else { setOpen(false); if (commitText()) setEditing(null); }
    } else if (event.key === 'Escape') {
      if (open) { event.preventDefault(); event.stopPropagation(); setOpen(false); }
      else if (editing !== null) { event.preventDefault(); event.stopPropagation(); setEditing(null); report(null); }
    } else if (event.key === 'Tab') {
      setOpen(false);
      commitText();
    }
  };

  const optionId = (type: DataTypeDescriptor) => `${id}-option-${type.id}`;
  return <div className="type-combobox">
    <input ref={input} id={inputId} type="text" role="combobox" aria-label={label} aria-expanded={open} aria-controls={`${id}-listbox`}
      aria-autocomplete="list" aria-activedescendant={open && ordered[activeIndex] ? optionId(ordered[activeIndex]) : undefined}
      aria-invalid={Boolean(error) || invalid || undefined} aria-describedby={[describedBy, error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined}
      value={text} disabled={disabled} spellCheck={false} autoComplete="off"
      data-row={cell?.row} data-field={cell?.field}
      onChange={(event) => { setEditing(event.target.value); setActive(0); if (!open) show(); }}
      onKeyDown={onKeyDown}
      onBlur={() => { setOpen(false); if (commitText()) setEditing(null); }} />
    {error && <span id={`${id}-error`} className="field-error" role="alert">{error}</span>}
    {open && position && <ul id={`${id}-listbox`} role="listbox" aria-label={`${label} types`} className="type-listbox"
      style={{ left: position.left, top: position.top, minWidth: position.width }}
      // Keep focus in the box while the mouse picks an option.
      onMouseDown={(event) => event.preventDefault()}>
      {!ordered.length && <li className="type-listbox-empty" role="presentation">No matching types</li>}
      {groups.map(([category, items]) => <li key={category} role="presentation">
        <div className="type-listbox-heading" id={`${id}-group-${category}`} aria-hidden="true">{category}</div>
        <ul role="group" aria-labelledby={`${id}-group-${category}`}>
          {items.map((type) => {
            const index = ordered.indexOf(type);
            return <li key={type.id} id={optionId(type)} role="option" aria-selected={index === activeIndex}
              className={index === activeIndex ? 'active' : undefined} title={type.description || undefined}
              onMouseEnter={() => setActive(index)} onClick={() => choose(type)}>
              <span>{type.sqlName}</span>
              {type.aliases.length > 0 && <small>{type.aliases.join(', ')}</small>}
              {type.deprecated && <small className="deprecated">deprecated</small>}
            </li>;
          })}
        </ul>
      </li>)}
    </ul>}
  </div>;
}

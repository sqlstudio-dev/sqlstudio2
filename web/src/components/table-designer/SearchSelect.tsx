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


import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';

interface SearchSelectProps {
  id?: string;
  label: string;
  value: string;
  options: readonly string[];
  /** Text of the empty choice (server default); omitted when a value is required. */
  emptyLabel?: string;
  disabled?: boolean;
  describedBy?: string;
  invalid?: boolean;
  onChange: (value: string) => void;
}

const LIMIT = 200;

/**
 * A searchable single choice (WAI-ARIA combobox) for long lists such as collations: typing filters, arrows move, Enter
 * chooses, Escape restores. Only listed values can be chosen; what was typed is never taken as a value.
 */
export function SearchSelect({ id, label, value, options, emptyLabel, disabled, describedBy, invalid, onChange }: SearchSelectProps) {
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const open = query !== null;
  const matches = useMemo(() => {
    const text = (query ?? '').trim().toLowerCase();
    const found = text ? options.filter((option) => option.toLowerCase().includes(text)) : options;
    return [...(emptyLabel !== undefined && !text ? [''] : []), ...found].slice(0, LIMIT);
  }, [options, query, emptyLabel]);
  const activeIndex = Math.min(active, matches.length - 1);
  const choose = (choice: string) => { onChange(choice); setQuery(null); };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) { setQuery(''); setActive(0); return; }
      setActive((index) => (Math.min(index, matches.length - 1) + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % Math.max(1, matches.length));
    } else if (event.key === 'Enter' && open) {
      event.preventDefault();
      if (matches[activeIndex] !== undefined) choose(matches[activeIndex]);
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      setQuery(null);
    }
  };
  const optionId = (index: number) => `${listId}-${index}`;
  return <div className="search-select">
    <input ref={input} id={id} type="text" role="combobox" aria-label={label} aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
      aria-activedescendant={open && matches.length ? optionId(activeIndex) : undefined} aria-describedby={describedBy} aria-invalid={invalid || undefined}
      disabled={disabled} spellCheck={false} autoComplete="off" placeholder={!value ? emptyLabel : undefined}
      value={query ?? value} onChange={(event) => { setQuery(event.target.value); setActive(0); }}
      onFocus={(event) => event.currentTarget.select()} onKeyDown={onKeyDown} onBlur={() => setQuery(null)} />
    {open && <ul id={listId} role="listbox" aria-label={`${label} choices`} className="type-listbox search-select-list" onMouseDown={(event) => event.preventDefault()}>
      {!matches.length && <li className="type-listbox-empty" role="presentation">No matches</li>}
      {matches.map((choice, index) => <li key={choice || '(default)'} id={optionId(index)} role="option" aria-selected={index === activeIndex}
        className={index === activeIndex ? 'active' : undefined} onMouseEnter={() => setActive(index)} onClick={() => choose(choice)}>
        <span>{choice || emptyLabel}</span>
      </li>)}
    </ul>}
  </div>;
}

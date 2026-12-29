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

import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import { useSqlHistory } from '../../hooks/useSqlHistory';
import { SqlSyntax } from './SqlSyntax';

export interface SqlPromptHandle { focus: () => void; replace: (from: number, to: number, text: string) => void }
interface SqlPromptProps { ref?: Ref<SqlPromptHandle>; value: string; history: string[]; disabled: boolean; onChange: (value: string) => void }

export function SqlPrompt({ value, history, disabled, onChange, ref }: SqlPromptProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const highlightRef = useRef<HTMLPreElement>(null);
  const { edit, navigate } = useSqlHistory(history, value, onChange);
  const syncScroll = () => {
    if (highlightRef.current && textareaRef.current) {
      highlightRef.current.scrollTop = textareaRef.current.scrollTop;
      highlightRef.current.scrollLeft = textareaRef.current.scrollLeft;
    }
  };
  // Assigning a controlled textarea's value bypasses native undo. Record external replacements only,
  // leaving ordinary typing to the browser until its undo returns to a replacement boundary.
  const replacements = useRef<{ before: string; after: string }[]>([]);
  const cursor = useRef(0);
  useEffect(() => { replacements.current = []; cursor.current = 0; }, [history.length]);
  useImperativeHandle(ref, () => ({
    focus: () => textareaRef.current?.focus(),
    replace(from, to, text) {
      const after = value.slice(0, from) + text + value.slice(to);
      if (after === value) return;
      const past = replacements.current.slice(0, cursor.current);
      if (past.at(-1)?.after !== value) past.length = 0;
      replacements.current = [...past, { before: value, after }].slice(-50);
      cursor.current = replacements.current.length;
      edit(after);
    },
  }), [edit, value]);
  useEffect(() => {
    const textarea = textareaRef.current;
    if (textarea) { textarea.style.height = 'auto'; textarea.style.height = `${Math.max(42, Math.min(textarea.scrollHeight, 220))}px`; }
    syncScroll();
  }, [value]);
  return <div className={`prompt-editor ${disabled ? 'prompt-disabled' : ''}`}>
    <span className="sql-prompt-label">sql<span>&gt;</span></span>
    <div className="sql-editor-surface">
    <pre ref={highlightRef} className="sql-editor-highlight" aria-hidden="true"><SqlSyntax sql={value} />{'\n'}</pre>
    <textarea ref={textareaRef} aria-label="SQL command" autoCapitalize="off" autoComplete="off" autoCorrect="off"
      wrap="off" onScroll={syncScroll} aria-description="Up on the first line recalls older SQL. Down on the last line recalls newer SQL and restores your draft. Ctrl or Command plus Enter executes."
      disabled={disabled} placeholder={disabled ? 'Waiting for query to finish…' : 'Enter a SQL statement'} rows={1}
      spellCheck={false} value={value} onChange={(event) => edit(event.target.value)}
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.nativeEvent.isComposing) {
          const key = event.key.toLowerCase();
          const redo = key === 'y' || (key === 'z' && event.shiftKey);
          const change = replacements.current[cursor.current - (redo ? 0 : 1)];
          if ((key === 'z' || redo) && change && value === (redo ? change.before : change.after)) {
            event.preventDefault();
            cursor.current += redo ? 1 : -1;
            edit(redo ? change.after : change.before);
            return;
          }
        }
        navigate(event);
        if (event.key === 'Tab') {
          event.preventDefault(); const target = event.currentTarget; const start = target.selectionStart;
          const next = `${value.slice(0, start)}  ${value.slice(target.selectionEnd)}`;
          edit(next); requestAnimationFrame(() => target.setSelectionRange(start + 2, start + 2));
        }
      }} />
    </div>
  </div>;
}

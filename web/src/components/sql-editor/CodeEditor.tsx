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

import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, type Ref } from 'react';
import type { CompletionSource } from '@codemirror/autocomplete';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { EditorSettings } from '../../editor/persistence';
import { createCompartments, editorExtensions, loadMinimap, minimapReady, settingsEffects } from '../../editor/sqlEditorExtensions';
import { isMacFormatKey } from '../../host/shortcuts';
import type { RunScope } from '../../sql/statements';

export interface CodeEditorHandle {
  focus: () => void;
  /** Replaces the selection (or inserts at the caret) as one undoable change, then focuses the editor. */
  insert: (text: string) => void;
  /** Replaces the selection, or the whole text when nothing is selected; undoable. */
  replace: (text: string, whole: boolean) => void;
  text: () => string;
  selection: () => { from: number; to: number };
  /** Replaces `from`–`to` of `documentId` as one undoable change, when that document is the one shown; else false. */
  applyChange: (documentId: string, from: number, to: number, text: string) => boolean;
  hasFocus: () => boolean;
}

interface CodeEditorProps {
  ref?: Ref<CodeEditorHandle>;
  /** Each document keeps its own editor state (text, selection, undo history) while the editor shows another. */
  documentId: string;
  /** Documents that still exist; states of the others are released. */
  documentIds: readonly string[];
  value: string;
  label: string;
  settings: EditorSettings;
  readOnly: boolean;
  completion: CompletionSource;
  onChange: (value: string) => void;
  onRun: (scope: RunScope) => void;
  /** Only for editors that can format; without it the shortcut's character is typed on macOS. */
  onFormat?: () => void;
  onCursor: (position: { line: number; column: number; from: number; to: number }) => void;
  /** Fixed for the editor's life: highlighting and keywords of the connection's dialect. */
  language?: 'mysql' | 'mssql';
}

/** CodeMirror 6 SQL editor (see doc/sql_editor_task/implementation-plan.md for why not Monaco). */
export function CodeEditor({ ref, documentId, documentIds, value, label, settings, readOnly, completion, onChange, onRun, onFormat, onCursor,
  language = 'mysql' }: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const states = useRef(new Map<string, EditorState>());
  const shownDocument = useRef(documentId);
  const compartments = useRef(createCompartments());
  // Extensions are built once per state; they reach the latest props through this ref, updated after each render.
  const latest = useRef({ onChange, onRun, onFormat, onCursor, completion, settings, readOnly, label, language });
  useLayoutEffect(() => { latest.current = { onChange, onRun, onFormat, onCursor, completion, settings, readOnly, label, language }; });
  const initialValue = useRef(value);

  const createState = useCallback((doc: string) => EditorState.create({ doc, extensions: editorExtensions({
    label: latest.current.label, language: latest.current.language, compartments: compartments.current, settings: latest.current.settings, readOnly: latest.current.readOnly,
    completion: (context) => latest.current.completion(context),
    keys: [
      { key: 'Mod-Enter', preventDefault: true, run: () => { latest.current.onRun('current'); return true; } },
      { key: 'Shift-Mod-Enter', preventDefault: true, run: () => { latest.current.onRun('all'); return true; } },
      { key: 'Shift-Alt-f', preventDefault: true, run: () => { latest.current.onFormat?.(); return true; } },
      // Option+letter types a character on macOS (Ï here), so CodeMirror does not match the binding above there.
      { any: ({ state }, event) => {
        if (!latest.current.onFormat || state.readOnly || !isMacFormatKey(event)) return false;
        if (!event.repeat) latest.current.onFormat();
        return true;
      } },
    ],
    onUpdate: EditorView.updateListener.of((update) => {
      if (update.docChanged) latest.current.onChange(update.state.doc.toString());
      if (update.docChanged || update.selectionSet) {
        const head = update.state.selection.main.head;
        const line = update.state.doc.lineAt(head);
        const { from, to } = update.state.selection.main;
        latest.current.onCursor({ line: line.number, column: head - line.from + 1, from, to });
      }
    }),
  }) }), []);

  useEffect(() => {
    const editor = new EditorView({ state: createState(initialValue.current), parent: host.current! });
    view.current = editor;
    latest.current.onCursor({ line: 1, column: 1, from: 0, to: 0 });
    const cached = states.current;
    return () => { editor.destroy(); view.current = null; cached.clear(); };
  }, [createState]);

  // Switching documents swaps editor states, keeping each document's undo history.
  useEffect(() => {
    const editor = view.current;
    if (!editor || shownDocument.current === documentId) return;
    states.current.set(shownDocument.current, editor.state);
    shownDocument.current = documentId;
    const next = states.current.get(documentId) ?? createState(value);
    states.current.delete(documentId);
    editor.setState(next);
    editor.dispatch({ effects: settingsEffects(compartments.current, latest.current.settings, latest.current.readOnly) });
  }, [documentId, value, createState]);

  useEffect(() => {
    const open = new Set(documentIds);
    for (const id of [...states.current.keys()]) if (!open.has(id)) states.current.delete(id);
  }, [documentIds]);

  // Text changed outside the editor (an explorer action, a restored document): bring the editor in line.
  useEffect(() => {
    const editor = view.current;
    if (!editor || editor.state.doc.toString() === value) return;
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } });
  }, [value]);

  useEffect(() => {
    view.current?.dispatch({ effects: settingsEffects(compartments.current, settings, readOnly) });
    if (!settings.minimap || minimapReady()) return;
    let active = true;
    loadMinimap().then(
      () => { if (active) view.current?.dispatch({ effects: settingsEffects(compartments.current, latest.current.settings, latest.current.readOnly) }); },
      () => { /* Without its chunk the editor simply has no minimap. */ },
    );
    return () => { active = false; };
  }, [settings, readOnly]);

  useImperativeHandle(ref, () => ({
    focus: () => view.current?.focus(),
    insert: (text) => {
      const editor = view.current;
      if (!editor) return;
      editor.dispatch(editor.state.replaceSelection(text), { scrollIntoView: true, userEvent: 'input.paste' });
      editor.focus();
    },
    replace: (text, whole) => {
      const editor = view.current;
      if (!editor) return;
      const { from, to } = editor.state.selection.main;
      const range = whole || from === to ? { from: 0, to: editor.state.doc.length } : { from, to };
      editor.dispatch({ changes: { ...range, insert: text }, userEvent: 'input.format' });
    },
    text: () => view.current?.state.doc.toString() ?? '',
    selection: () => {
      const main = view.current?.state.selection.main;
      return main ? { from: main.from, to: main.to } : { from: 0, to: 0 };
    },
    hasFocus: () => view.current?.hasFocus ?? false,
    applyChange: (id, from, to, text) => {
      const editor = view.current;
      if (!editor || shownDocument.current !== id || to > editor.state.doc.length) return false;
      editor.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from, head: from + text.length },
        scrollIntoView: true, userEvent: 'input.assistant' });
      return true;
    },
  }), []);

  return <div ref={host} className="code-editor" data-testid="sql-code-editor" />;
}

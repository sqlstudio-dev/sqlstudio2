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
import { isolateHistory } from '@codemirror/commands';
import type { EditorChangeOptions } from '../../workspaces/SqlWorkspaceSession';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { EditorSettings } from '../../editor/persistence';
import { createCompartments, editorExtensions, loadMinimap, minimapReady, settingsEffects } from '../../editor/sqlEditorExtensions';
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
  applyChange: (documentId: string, from: number, to: number, text: string, options?: EditorChangeOptions) => boolean;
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
  onFormat: () => void;
  onCursor: (position: { line: number; column: number; from: number; to: number }) => void;
  /** Fixed for the editor's life: highlighting and keywords of the connection's dialect. */
  language?: 'mysql' | 'mssql';
  /** The document's text before each edit made while no editor showed it, oldest first; asked once when it is shown. */
  takeMissedEdits?: (documentId: string) => readonly string[];
}

/** `state` with its text replaced by `text` as one undo step. Only the part that differs changes, so the caret stays. */
function withText(state: EditorState, text: string): EditorState {
  const before = state.doc.toString();
  const after = state.toText(text).toString();
  if (before === after) return state;
  const shorter = Math.min(before.length, after.length);
  let from = 0;
  while (from < shorter && before[from] === after[from]) from += 1;
  let tail = 0;
  while (tail < shorter - from && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  return state.update({ changes: { from, to: before.length - tail, insert: state.toText(after.slice(from, after.length - tail)) },
    annotations: isolateHistory.of('full') }).state;
}

/** `state` brought to `value` through the texts before the edits it missed: Undo then goes back one edit at a time. */
const caughtUp = (state: EditorState, missed: readonly string[], value: string) => [...missed, value].reduce(withText, state);

function cursorOf(state: EditorState) {
  const { head, from, to } = state.selection.main;
  const line = state.doc.lineAt(head);
  return { line: line.number, column: head - line.from + 1, from, to };
}

/** CodeMirror 6 SQL editor (see doc/sql_editor_task/implementation-plan.md for why not Monaco). */
export function CodeEditor({ ref, documentId, documentIds, value, label, settings, readOnly, completion, onChange, onRun, onFormat, onCursor,
  language = 'mysql', takeMissedEdits }: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const states = useRef(new Map<string, EditorState>());
  const shownDocument = useRef(documentId);
  const compartments = useRef(createCompartments());
  // Extensions are built once per state; they reach the latest props through this ref, updated after each render.
  const latest = useRef({ onChange, onRun, onFormat, onCursor, completion, settings, readOnly, label, language, takeMissedEdits });
  useLayoutEffect(() => { latest.current = { onChange, onRun, onFormat, onCursor, completion, settings, readOnly, label, language, takeMissedEdits }; });
  const initialValue = useRef(value);
  // Kept, because Strict Mode creates the view twice and the missed edits are handed out once.
  const initialState = useRef<EditorState | null>(null);

  const createState = useCallback((doc: string) => EditorState.create({ doc, extensions: editorExtensions({
    label: latest.current.label, language: latest.current.language, compartments: compartments.current, settings: latest.current.settings, readOnly: latest.current.readOnly,
    completion: (context) => latest.current.completion(context),
    keys: [
      { key: 'Mod-Enter', preventDefault: true, run: () => { latest.current.onRun('current'); return true; } },
      { key: 'Shift-Mod-Enter', preventDefault: true, run: () => { latest.current.onRun('all'); return true; } },
      { key: 'Shift-Alt-f', preventDefault: true, run: () => { latest.current.onFormat(); return true; } },
    ],
    onUpdate: EditorView.updateListener.of((update) => {
      if (update.docChanged) latest.current.onChange(update.state.doc.toString());
      if (update.docChanged || update.selectionSet) latest.current.onCursor(cursorOf(update.state));
    }),
  }) }), []);

  useEffect(() => {
    if (!initialState.current) {
      const missed = latest.current.takeMissedEdits?.(shownDocument.current) ?? [];
      initialState.current = caughtUp(createState(missed[0] ?? initialValue.current), missed, initialValue.current);
    }
    const editor = new EditorView({ state: initialState.current, parent: host.current! });
    view.current = editor;
    latest.current.onCursor({ line: 1, column: 1, from: 0, to: 0 });
    const cached = states.current;
    return () => { editor.destroy(); view.current = null; cached.clear(); };
  }, [createState]);

  // Switching documents swaps editor states, keeping each document's undo history. The text always ends up as `value`: a
  // kept state may be older than an edit made while another document was shown, even when both texts are now the same.
  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    const missed = latest.current.takeMissedEdits?.(documentId) ?? [];
    let next = editor.state;
    if (shownDocument.current !== documentId) {
      states.current.set(shownDocument.current, editor.state);
      shownDocument.current = documentId;
      next = states.current.get(documentId) ?? createState(missed[0] ?? value);
      states.current.delete(documentId);
    }
    if (missed.length) next = caughtUp(next, missed, value);
    if (next !== editor.state) {
      editor.setState(next);
      editor.dispatch({ effects: settingsEffects(compartments.current, latest.current.settings, latest.current.readOnly) });
      if (missed.length) latest.current.onCursor(cursorOf(next));
    }
    // Text changed outside the editor (an explorer action, a restored document): bring the editor in line.
    if (editor.state.doc.toString() !== value) {
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value }, annotations: isolateHistory.of('full') });
    }
  }, [documentId, value, createState]);

  useEffect(() => {
    const open = new Set(documentIds);
    for (const id of [...states.current.keys()]) if (!open.has(id)) states.current.delete(id);
  }, [documentIds]);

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
    applyChange: (id, from, to, text, { focus, selectFrom = from } = {}) => {
      const editor = view.current;
      if (!editor || shownDocument.current !== id || to > editor.state.doc.length) return false;
      const insert = editor.state.toText(text);
      editor.dispatch({ changes: { from, to, insert }, selection: { anchor: selectFrom, head: from + insert.length },
        annotations: isolateHistory.of('full'), scrollIntoView: true, userEvent: 'input.assistant' });
      if (focus) editor.focus();
      return true;
    },
  }), []);

  return <div ref={host} className="code-editor" data-testid="sql-code-editor" />;
}

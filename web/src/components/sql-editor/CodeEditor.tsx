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
import { historyField, isolateHistory } from '@codemirror/commands';
import type { EditorChangeOptions, EditorMemory, TextAndSelection, TextRange } from '../../workspaces/SqlWorkspaceSession';
import { EditorSelection, EditorState, type TransactionSpec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { keptRange } from '../../editor/keptRange';
import type { EditorSettings } from '../../editor/persistence';
import { createCompartments, editorExtensions, loadMinimap, minimapReady, settingsEffects } from '../../editor/sqlEditorExtensions';
import { isMacFormatKey } from '../../host/shortcuts';
import type { RunScope } from '../../sql/statements';

export interface CodeEditorHandle {
  focus: () => void;
  /** Replaces the selection (or inserts at the caret) as one undoable change, then focuses the editor. */
  insert: (text: string) => void;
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
  /** Told with the document the editor holds, which can still be the previous one while another is about to be shown. */
  onChange: (value: string, documentId: string) => void;
  onRun: (scope: RunScope) => void;
  /** Only for editors that can format; without it the shortcut's character is typed on macOS. */
  onFormat?: () => void;
  onCursor: (position: { line: number; column: number; from: number; to: number }, documentId: string) => void;
  /** Fixed for the editor's life: highlighting and keywords of the connection's dialect. */
  language?: 'mysql' | 'mssql';
  /** Where documents are kept while this editor is not there to show them; without it their history ends with the editor. */
  memory?: { take: (documentId: string) => EditorMemory; keep: (documentId: string, state: unknown) => void };
}

/** Replaces the text of `state` by `text` as one undo step; null when it is the same. Only the part that differs changes, so the caret stays. */
function textChange(state: EditorState, text: string): TransactionSpec | null {
  const before = state.doc.toString();
  const after = state.toText(text).toString();
  if (before === after) return null;
  const shorter = Math.min(before.length, after.length);
  let from = 0;
  while (from < shorter && before[from] === after[from]) from += 1;
  let tail = 0;
  while (tail < shorter - from && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  return { changes: { from, to: before.length - tail, insert: state.toText(after.slice(from, after.length - tail)) }, annotations: isolateHistory.of('full') };
}
/** `state` with this text and selection. Both change in one step, so Undo of a later one comes back to exactly this selection. */
function withText(state: EditorState, { text, selection }: Partial<TextAndSelection> & { text: string }): EditorState {
  const change = textChange(state, text);
  const next = change ? state.update(change).state : state;
  const { from, to } = next.selection.main;
  if (!selection || (selection.from === from && selection.to === to)) return next;
  const end = next.doc.length;
  return state.update({ ...change, selection: { anchor: Math.min(selection.from, end), head: Math.min(selection.to, end) } }).state;
}

/** The selection after `from`–`to` became `length` characters, for a user who is not taken there: `kept`, and further ranges beside the change. */
function keptSelection({ selection: { main, ranges } }: EditorState, from: number, to: number, length: number, kept: TextRange): EditorSelection {
  const directed = (range: TextRange, backwards: boolean) => backwards ? EditorSelection.range(range.to, range.from) : EditorSelection.range(range.from, range.to);
  const moved = directed(kept, main.anchor > main.head);
  const others = ranges.flatMap(range => {
    const place = range === main ? null : keptRange(range, from, to, length);
    return place ? [directed(place, range.anchor > range.head)] : [];
  });
  const all = EditorSelection.create([moved, ...others]);
  // Run sends the main range, so it never joins another one.
  return all.main.eq(moved) ? all : EditorSelection.create([moved]);
}

function cursorOf(state: EditorState) {
  const { head, from, to } = state.selection.main;
  const line = state.doc.lineAt(head);
  return { line: line.number, column: head - line.from + 1, from, to };
}

/** CodeMirror 6 SQL editor (see doc/sql_editor_task/implementation-plan.md for why not Monaco). */
export function CodeEditor({ ref, documentId, documentIds, value, label, settings, readOnly, completion, onChange, onRun, onFormat, onCursor,
  language = 'mysql', memory }: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const states = useRef(new Map<string, EditorState>());
  const shownDocument = useRef(documentId);
  const compartments = useRef(createCompartments());
  // Extensions are built once per state; they reach the latest props through this ref, updated after each render.
  const latest = useRef({ value, onChange, onRun, onFormat, onCursor, completion, settings, readOnly, label, language, memory });
  useLayoutEffect(() => { latest.current = { value, onChange, onRun, onFormat, onCursor, completion, settings, readOnly, label, language, memory }; });

  const extensions = useCallback(() => editorExtensions({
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
      if (update.docChanged) latest.current.onChange(update.state.doc.toString(), shownDocument.current);
      if (update.docChanged || update.selectionSet) latest.current.onCursor(cursorOf(update.state), shownDocument.current);
    }),
  }), []);

  /**
   * The state to show a document in: `kept` by this editor, else as an earlier editor left it, else a new one. It then has
   * the text `value` and the selection the workspace knows, which are what the assistant is shown.
   */
  const restored = useCallback(({ saved, missed, selection }: Partial<EditorMemory>, value: string, kept?: EditorState): EditorState => {
    const state = kept ?? (saved ? EditorState.fromJSON(saved, { extensions: extensions() }, { history: historyField })
      : EditorState.create({ doc: missed?.[0]?.text ?? value, extensions: extensions() }));
    // Through what was there before each edit it missed: Undo then goes back one edit at a time.
    return [...missed ?? [], { text: value, selection }].reduce(withText, state);
  }, [extensions]);

  // Layout effects, so that no event can reach the editor between showing a document and its text being there.
  useLayoutEffect(() => {
    const editor = new EditorView({ state: restored(latest.current.memory?.take(shownDocument.current) ?? {}, latest.current.value), parent: host.current! });
    view.current = editor;
    latest.current.onCursor(cursorOf(editor.state), shownDocument.current);
    const cached = states.current;
    return () => {
      cached.set(shownDocument.current, editor.state);
      for (const [id, state] of cached) latest.current.memory?.keep(id, state.toJSON({ history: historyField }));
      cached.clear();
      editor.destroy();
      view.current = null;
    };
  }, [restored]);

  // Switching documents swaps editor states, keeping each document's undo history. The text always ends up as `value`: a
  // kept state may be older than an edit made while another document was shown, even when both texts are now the same.
  useLayoutEffect(() => {
    const editor = view.current;
    if (!editor) return;
    const memory: Partial<EditorMemory> = latest.current.memory?.take(documentId) ?? {};
    if (shownDocument.current !== documentId || memory.missed?.length) {
      states.current.set(shownDocument.current, editor.state);
      shownDocument.current = documentId;
      editor.setState(restored(memory, value, states.current.get(documentId)));
      states.current.delete(documentId);
      editor.dispatch({ effects: settingsEffects(compartments.current, latest.current.settings, latest.current.readOnly) });
      latest.current.onCursor(cursorOf(editor.state), documentId);
      return;
    }
    // Text changed outside the editor (an explorer action, a restored document): bring the editor in line.
    const change = textChange(editor.state, value);
    if (change) editor.dispatch(change);
  }, [documentId, value, restored]);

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
    text: () => view.current?.state.doc.toString() ?? '',
    selection: () => {
      const main = view.current?.state.selection.main;
      return main ? { from: main.from, to: main.to } : { from: 0, to: 0 };
    },
    hasFocus: () => view.current?.hasFocus ?? false,
    applyChange: (id, from, to, text, { focus, selectFrom = from, selection, keepSelection } = {}) => {
      const editor = view.current;
      if (!editor || shownDocument.current !== id || to > editor.state.doc.length) return false;
      const insert = editor.state.toText(text);
      editor.dispatch({ changes: { from, to, insert },
        selection: keepSelection ? keptSelection(editor.state, from, to, insert.length, keepSelection)
          : selection ? { anchor: selection.from, head: selection.to } : { anchor: selectFrom, head: from + insert.length },
        annotations: isolateHistory.of('full'), scrollIntoView: !keepSelection, userEvent: 'input.replace' });
      if (focus) editor.focus();
      return true;
    },
  }), []);

  return <div ref={host} className="code-editor" data-testid="sql-code-editor" />;
}

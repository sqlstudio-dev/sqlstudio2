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

import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { AArrowDown, AArrowUp, AlignLeft, FastForward, Map as MapIcon, Pilcrow, Play, Square, WrapText } from 'lucide-react';
import { FONT_SIZES, updateEditorSettings, useEditorSettings } from '../../editor/persistence';
import { focusIsFree } from '../../editor/focus';
import { formattedRange, withoutLayout } from '../../editor/formattedRange';
import { formatSql, schemaCompletionSource } from '../../editor/sqlEditorExtensions';
import { shortcutTitle } from '../../host/shortcuts';
import { useConnections } from '../../hooks/useConnections';
import { useSqlWorkspace } from '../../hooks/useWorkspaces';
import { pluginFor } from '../../reducers/connectionsReducer';
import { activeQueryDocument, isBusy, type QueryDocument } from '../../reducers/sqlWorkspaceReducer';
import { dialectFor } from '../../sql/dialects';
import type { SqlExecution } from '../../models/sql';
import type { RunScope } from '../../sql/statements';
import { SqlExecutionResult } from '../results/SqlExecutionResult';
import { ResultTableSkeleton } from '../results/ResultTableSkeleton';
import { ShortcutText } from '../ui/ShortcutText';
import { WorkspaceToolbar } from '../workspace/WorkspaceToolbar';
import { CodeEditor, type CodeEditorHandle } from './CodeEditor';
import { EditorSplit } from './EditorSplit';

/** Results with fewer rows are shown whole; more rows are taller than the smallest grid console.css allows. */
const MIN_ROWS_TO_FIT = 6;

/** Whether the execution has one grid, long enough to scroll inside the results part instead of with it. */
function hasOneLongGrid(execution: SqlExecution | undefined): boolean {
  const result = execution?.result;
  const results = result?.type === 'batch' ? result.results : result ? [result] : execution?.partialResults ?? [];
  const grids = results.filter((item) => item.type === 'resultset');
  return grids.length === 1 && grids[0].rows.length >= MIN_ROWS_TO_FIT;
}

/**
 * The query documents of a SQL Editor tab: a CodeMirror editor, Run (selection or current statement), Run All,
 * Cancel and Format, and the document's latest result. Runs use the tab's own session and the shared result components.
 * While a table design is shown it stays mounted (hidden) on the first query document, so every document keeps its undo
 * history; with no query document open it renders nothing.
 */
export function SqlEditor({ editorRef }: { editorRef: RefObject<CodeEditorHandle | null> }) {
  const document = activeQueryDocument(useSqlWorkspace().state);
  return document ? <QueryEditor editorRef={editorRef} document={document} /> : null;
}

function QueryEditor({ editorRef, document }: { editorRef: RefObject<CodeEditorHandle | null>; document: QueryDocument }) {
  const workspace = useSqlWorkspace();
  const { state, metadata } = workspace;
  const settings = useEditorSettings();
  const { state: { plugins } } = useConnections();
  const canCancel = pluginFor(plugins, state.connection)?.capabilities?.queryCancellation ?? false;
  const [notice, setNotice] = useState<{ documentId: string; text: string } | null>(null);
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const latest = document.executions.at(-1);
  const pending = latest?.status === 'pending';
  const busy = isBusy(state);
  const ready = state.sessionStatus === 'ready';
  const canRun = ready && !busy && Boolean(document.sql.trim());
  const documentIds = useMemo(() => state.documents.filter((item) => item.kind === 'query').map((item) => item.id), [state.documents]);

  // Completion reads the default schema when it runs, not when the editor was created.
  const defaultSchema = useRef(state.defaultSchema);
  useEffect(() => { defaultSchema.current = state.defaultSchema; }, [state.defaultSchema]);
  const dialect = dialectFor(pluginFor(plugins, state.connection));
  const completion = useMemo(() => schemaCompletionSource(() => metadata, () => defaultSchema.current, dialect.forEditor), [metadata, dialect]);

  const { takeEditorMemory, keepEditorState } = workspace;
  const memory = useMemo(() => ({ take: takeEditorMemory, keep: keepEditorState }), [takeEditorMemory, keepEditorState]);
  // Accepted agent proposals reach the document through the editor, so they join its undo history.
  const { attachEditor } = workspace;
  useEffect(() => attachEditor((id, from, to, text, options) => editorRef.current?.applyChange(id, from, to, text, options) ?? false), [attachEditor, editorRef]);

  // Focus the editor when its session becomes ready, not merely because this tab was shown, nor when the user has moved on.
  // SQL the assistant has put there gets the keyboard from the user only, also when it is in the toolbar.
  const main = useRef<HTMLElement>(null);
  const { showsUnaskedSql } = workspace;
  const seenStatus = useRef(state.sessionStatus);
  useEffect(() => {
    const changed = seenStatus.current !== state.sessionStatus;
    seenStatus.current = state.sessionStatus;
    if (changed && ready && !showsUnaskedSql() && focusIsFree(main.current)) editorRef.current?.focus();
  }, [state.sessionStatus, ready, editorRef, showsUnaskedSql]);

  const say = (text: string) => setNotice({ documentId: document.id, text });
  const run = (scope: RunScope) => {
    const editor = editorRef.current;
    if (!editor || !ready || busy) return;
    const target = dialect.runTarget(editor.text(), editor.selection(), scope);
    if (target === null) { say('There is no statement to run.'); return; }
    if ('error' in target) { say(target.error); return; }
    setNotice(null);
    void workspace.run({ documentId: document.id, statements: target.statements, sql: target.sql });
  };
  /** What Run would send for `range`, whatever its layout. */
  const runs = (sql: string, range: { from: number; to: number }) => {
    const target = dialect.runTarget(sql, range, 'current');
    return target && 'sql' in target ? withoutLayout(target.sql) : null;
  };
  /**
   * Formats the selection, or everything. By the time it is done another query may be shown, or this one edited: the result
   * is for what it started from only. What is selected then, or the statement at the caret, stays the same SQL.
   */
  const format = async () => {
    const selection = editorRef.current?.selection();
    if (!selection) return;
    const { id, sql, editRevision } = document;
    const selected = sql.slice(selection.from, selection.to);
    // The spaces at the ends of a selection stay: they keep it apart from the SQL around it.
    const [from, to] = selected ? [selection.to - selected.trimStart().length, selection.from + selected.trimEnd().length] : [0, sql.length];
    if (from >= to) return;
    const text = sql.slice(from, to);
    const result = await formatSql(text);
    if (workspace.revisionOf(id) !== editRevision) return;
    if ('error' in result) { say(result.error); return; }
    const now = workspace.selectionOf(id);
    const kept = formattedRange(now, from, text, result.text);
    if (!kept || runs(sql, now) !== runs(sql.slice(0, from) + result.text + sql.slice(to), kept)) {
      say('Not formatted, because Run would then send other SQL than now. Select a single statement to format it.');
      return;
    }
    setNotice(null);
    workspace.replaceText(id, from, to, result.text, { selection: kept });
  };

  const status = pending ? 'Executing statement' : ready ? 'Ready' : state.sessionStatus === 'connecting' ? 'Opening database session' : 'Connection unavailable';
  const toggle = (label: string, pressed: boolean, onClick: () => void, icon: ReactNode) =>
    <button type="button" className={`icon-button${pressed ? ' pressed' : ''}`} aria-label={label} title={label} aria-pressed={pressed} onClick={onClick}>{icon}</button>;

  return <main ref={main} className="console-main sql-editor">
    <WorkspaceToolbar>
      <div className="editor-view-options" role="group" aria-label="Editor view options">
        {toggle('Word wrap', settings.wordWrap, () => updateEditorSettings({ wordWrap: !settings.wordWrap }), <WrapText size={15} />)}
        {toggle('Minimap', settings.minimap, () => updateEditorSettings({ minimap: !settings.minimap }), <MapIcon size={15} />)}
        {toggle('Show whitespace', settings.showWhitespace, () => updateEditorSettings({ showWhitespace: !settings.showWhitespace }), <Pilcrow size={15} />)}
        <button type="button" className="icon-button" aria-label="Smaller font" title={`Smaller font (${settings.fontSize}px)`}
          disabled={settings.fontSize <= FONT_SIZES.min} onClick={() => updateEditorSettings({ fontSize: settings.fontSize - 1 })}><AArrowDown size={15} /></button>
        <button type="button" className="icon-button" aria-label="Larger font" title={`Larger font (${settings.fontSize}px)`}
          disabled={settings.fontSize >= FONT_SIZES.max} onClick={() => updateEditorSettings({ fontSize: settings.fontSize + 1 })}><AArrowUp size={15} /></button>
      </div>
      <button type="button" className="icon-button" aria-label="Format SQL" {...shortcutTitle('Format SQL ({Shift+Alt+F})')} onClick={() => void format()}><AlignLeft size={15} /></button>
      {pending && <button type="button" className="secondary-button" disabled={!canCancel}
        title={canCancel ? 'Cancel the running statement' : 'This engine does not support cancelling a running statement.'}
        onClick={() => void workspace.cancel()}><Square size={12} fill="currentColor" /> Cancel</button>}
      <button type="button" className="secondary-button" disabled={!canRun} onClick={() => run('all')} {...shortcutTitle('Run all statements ({Ctrl+Shift+Enter})')}>
        <FastForward size={13} /> Run All</button>
      <button type="button" className="run-button" disabled={!canRun} onClick={() => run('current')} {...shortcutTitle('Run the selection or the statement at the cursor ({Ctrl+Enter})')}>
        <Play size={13} fill="currentColor" /> Run <kbd><ShortcutText keys="Ctrl+Enter" other="Ctrl ↵" /></kbd></button>
    </WorkspaceToolbar>
    <EditorSplit busy={pending || state.sessionStatus === 'connecting'}
      editor={<CodeEditor ref={editorRef} documentId={document.id} documentIds={documentIds} value={document.sql} label={`SQL editor, ${document.title}`}
        settings={settings} readOnly={false} completion={completion} language={dialect.language} memory={memory}
        onChange={workspace.setSql} onRun={run} onFormat={() => void format()}
        onCursor={(position, id) => { setCursor(position); workspace.setSelection(id, position); }} />}
      results={<div className={`notebook-content${hasOneLongGrid(latest) ? ' fit-grid' : ''}`}>
        {notice?.documentId === document.id && <div className="connection-error" role="alert">{notice.text}</div>}
        {state.sessionStatus === 'error' && <div className="connection-error" role="alert">{state.sessionError}</div>}
        {state.sessionStatus === 'connecting' && <div className="session-loading" aria-busy="true"><ResultTableSkeleton label="Opening database session" /></div>}
        {ready && !latest && <p className="sql-editor-empty">Run a query to see its results here.</p>}
        {latest && <SqlExecutionResult key={latest.id} execution={latest} />}
      </div>} />
    <footer className="console-statusbar"><span><i /> {status}</span>
      <span>Ln {cursor.line}, Col {cursor.column}{state.defaultSchema ? ` · ${state.defaultSchema}` : ''} · {latest?.finishedAt ? `Last run ${new Date(latest.finishedAt).toLocaleTimeString()}` : 'Not run yet'}</span></footer>
  </main>;
}

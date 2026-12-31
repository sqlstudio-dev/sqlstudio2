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

import { useCallback, useEffect, useRef } from 'react';
import { ArrowDownToLine, Eraser, Play } from 'lucide-react';
import { focusIsFree } from '../../editor/focus';
import { shortcutTitle } from '../../host/shortcuts';
import { useSqlWorkspace } from '../../hooks/useWorkspaces';
import { activeQueryDocument } from '../../reducers/sqlWorkspaceReducer';
import { useSqlKeyboardShortcuts } from '../../hooks/useSqlKeyboardShortcuts';
import { SqlExecutionHistory } from './SqlExecutionHistory';
import { SqlPrompt, type SqlPromptHandle } from './SqlPrompt';
import { ResultTableSkeleton } from '../results/ResultTableSkeleton';
import { ShortcutText } from '../ui/ShortcutText';
import { WorkspaceToolbar } from '../workspace/WorkspaceToolbar';

/** Endless Console: a notebook of statements and results on the workspace's own session. */
export function SqlConsole() {
  const { state, execute, setSql, clearExecutions, attachEditor, stepPromptEdit, showsUnaskedSql } = useSqlWorkspace();
  // The console has a single query document: its prompt and history.
  const { sql: currentSql, executions } = activeQueryDocument(state) ?? { sql: '', executions: [] };
  const promptRef = useRef<SqlPromptHandle>(null);
  useEffect(() => attachEditor((id, _from, _to, text, { focus }) => {
    if (id !== state.activeDocumentId || !promptRef.current) return false;
    promptRef.current.replace(text);
    if (focus) promptRef.current.focus();
    return true;
  }), [attachEditor, state.activeDocumentId]);
  const activeCellRef = useRef<HTMLDivElement>(null);
  const runRef = useRef<HTMLButtonElement>(null);
  const pending = executions.some((execution) => execution.status === 'pending');
  const canExecute = Boolean(currentSql.trim() && state.session && !pending);
  const runQuery = useCallback(() => { if (canExecute) void execute(); }, [canExecute, execute]);
  // Only the prompt and the Run button run SQL from the keyboard, no other control of the console.
  useSqlKeyboardShortcuts(activeCellRef, runQuery);
  useSqlKeyboardShortcuts(runRef, runQuery);
  useEffect(() => { activeCellRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }); }, [executions]);
  // Focus the prompt when the session becomes ready or a run finishes here, not merely because this tab was shown:
  // that would pull keyboard focus out of the tab strip. A user who has moved on to another control keeps it, and SQL the
  // assistant has put there gets it from the user only, also when it is on the Run button.
  const seen = useRef({ status: state.sessionStatus, executions: executions });
  useEffect(() => {
    const changed = seen.current.status !== state.sessionStatus || seen.current.executions !== executions;
    seen.current = { status: state.sessionStatus, executions: executions };
    if (changed && state.sessionStatus === 'ready' && !showsUnaskedSql() && focusIsFree(activeCellRef.current, runRef.current)) promptRef.current?.focus();
  }, [executions, state.sessionStatus, showsUnaskedSql]);

  return <main className="console-main sql-console">
    <WorkspaceToolbar>
      <button type="button" className="icon-button" aria-label="Clear console" title="Clear history (keeps database session)" disabled={pending} onClick={() => clearExecutions()}><Eraser size={15} /></button>
      <button ref={runRef} type="button" className="run-button" disabled={!canExecute} onClick={runQuery} {...shortcutTitle('Run SQL ({Ctrl+Enter})')}><Play size={13} fill="currentColor" /> Run <kbd><ShortcutText keys="Ctrl+Enter" other="Ctrl ↵" /></kbd></button>
    </WorkspaceToolbar>
    <div className="console-scroll">{state.sessionStatus === 'error' && <div className="connection-error" role="alert">{state.sessionError}</div>}
      <div className="notebook-content">
        {state.sessionStatus === 'connecting' && <div className="session-loading" aria-busy="true"><ResultTableSkeleton label="Opening database session" /></div>}
        {executions.length === 0 && state.sessionStatus === 'ready' && <div className="notebook-welcome"><span className="welcome-index">01</span>
          <div><strong>SQL notebook</strong><span>Session ready. Write a query below to begin.</span></div></div>}
        <SqlExecutionHistory executions={executions} />
        <div className="active-cell" ref={activeCellRef}><SqlPrompt ref={promptRef} value={currentSql} disabled={false}
          history={executions.map((execution) => execution.sql)} onChange={(sql) => setSql(sql)} stepEdit={stepPromptEdit} />
          {!currentSql && !pending && <div className="prompt-hint"><ArrowDownToLine size={12} /> <ShortcutText keys="Ctrl+Enter" other="Ctrl/Cmd + Enter" /> to execute · ↑ / ↓ command history · One statement per run</div>}
        </div>
      </div>
    </div>
    <footer className="console-statusbar"><span><i /> {pending ? 'Executing statement' : state.sessionStatus === 'ready' ? 'Ready' : state.sessionStatus === 'connecting' ? 'Opening database session' : 'Connection unavailable'}</span>
      <span>{executions.length} {executions.length === 1 ? 'execution' : 'executions'}</span></footer>
  </main>;
}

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

import { lazy, Suspense, useEffect, useId, useReducer, useRef, useState, type KeyboardEvent } from 'react';
import { Database, FileCode2, Plus, Table2, X } from 'lucide-react';
import { AdministrationIcon } from './AdministrationIcon';
import { useConnections } from '../../hooks/useConnections';
import { useSqlWorkspace } from '../../hooks/useWorkspaces';
import { pluginFor } from '../../reducers/connectionsReducer';
import { activeDocument, activeQueryDocument, hasUnsavedWork, type SqlDocument } from '../../reducers/sqlWorkspaceReducer';
import { sqlApi } from '../../api/sqlApi';
import { sqlEditorHasKeyboard } from '../../editor/focus';
import { dialectFor } from '../../sql/dialects';
import { SchemaExplorer, type ExplorerActions, type RevealRequest } from '../schema/SchemaExplorer';
import { Modal } from '../ui/Modal';
import { SqlEditor } from './SqlEditor';
import type { CodeEditorHandle } from './CodeEditor';
import { AdministrationContent, useAdministrationCatalog } from './Administration';
import { monitorHistory } from './monitorHistory';
import { WorkspaceToolbar } from '../workspace/WorkspaceToolbar';

// The designer is loaded the first time a table design is shown.
const TableDesigner = lazy(() => import('../table-designer/TableDesigner').then((module) => ({ default: module.TableDesigner })));

type NavigatorTab = 'schemas' | 'administration';
interface EditorLayout {
  navigator: NavigatorTab;
  width: number;
  administration: string | null;
  view: 'query' | 'administration';
}
type LayoutAction =
  | { type: 'navigate'; tab: NavigatorTab }
  | { type: 'resize'; width: number }
  | { type: 'open-administration'; page: string }
  | { type: 'show-query' }
  | { type: 'close-administration' };

function layoutReducer(state: EditorLayout, action: LayoutAction): EditorLayout {
  switch (action.type) {
    case 'navigate': return { ...state, navigator: action.tab };
    case 'resize': return { ...state, width: Math.max(180, Math.min(480, action.width)) };
    case 'open-administration': return { ...state, administration: action.page, view: 'administration' };
    case 'show-query': return { ...state, view: 'query' };
    case 'close-administration': return { ...state, administration: null, view: 'query' };
  }
}

/** Keyboard navigation is local to each tab list, never the outer workspace tabs. */
function moveTab(event: KeyboardEvent<HTMLDivElement>) {
  const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const index = tabs.findIndex((tab) => tab === event.target);
  if (index < 0) return;
  let next: number;
  if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
  else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = tabs.length - 1;
  else return;
  event.preventDefault();
  event.stopPropagation();
  tabs[next].focus();
  tabs[next].click();
}

/** Navigator belongs only to the SQL Editor. SQL/results and sessions remain owned by the workspace. */
export function SqlEditorWorkspace() {
  const workspace = useSqlWorkspace();
  const { state, metadata } = workspace;
  const { state: { plugins } } = useConnections();
  const plugin = pluginFor(plugins, state.connection);
  const schemaBrowser = plugin?.schemaBrowser === true;
  const [exportSource, setExportSource] = useState<{ schema: string; table: string }>();
  const dialect = dialectFor(plugin);
  const [reveal, setReveal] = useState<RevealRequest | null>(null);
  const active = activeDocument(state);
  const editorRef = useRef<CodeEditorHandle>(null);
  const [closing, setClosing] = useState<SqlDocument | null>(null);
  const [layout, dispatch] = useReducer(layoutReducer, { navigator: 'schemas', width: 260, administration: null, view: 'query' });
  const containerRef = useRef<HTMLDivElement>(null);
  const queryTabRef = useRef<HTMLButtonElement>(null);
  const showQuery = () => { if (layout.view !== 'query') dispatch({ type: 'show-query' }); };
  // The editor and its Run button stay for the next query when the shown one closes, and so would the keyboard, also when the
  // confirmation hands it back. SQL the assistant has put there gets it from the user only. An effect runs after that handover.
  const { showsUnaskedSql } = workspace;
  const shownDocument = useRef(active.id);
  useEffect(() => {
    const before = shownDocument.current;
    shownDocument.current = active.id;
    const closed = !state.documents.some((document) => document.id === before);
    if (closed && showsUnaskedSql() && sqlEditorHasKeyboard()) queryTabRef.current?.focus();
  }, [active.id, state.documents, showsUnaskedSql]);
  const designerActions = (sessionId: string): Partial<ExplorerActions> => ({
    designTable: (schema) => { workspace.openTableDesign(schema); showQuery(); },
    alterTable: async (schema, table) => {
      try {
        const response = await sqlApi.tableDefinition(sessionId, schema, table);
        if (response.type === 'error') return response.error.message;
        workspace.openTableDesign(schema, response.definition);
        showQuery();
        return null;
      } catch (error) { return error instanceof Error ? error.message : 'The table could not be read.'; }
    },
    tableDdl: async (schema, table) => {
      try {
        const response = await sqlApi.tableDdl(sessionId, schema, table);
        return response.type === 'error' ? { error: response.error.message } : { script: response.script };
      } catch (error) { return { error: error instanceof Error ? error.message : 'The DDL could not be read.' }; }
    },
    renameTable: async (schema, table, newName) => {
      try {
        const response = await sqlApi.renameTable(sessionId, schema, table, newName);
        return response.type === 'error' ? { error: response.error.message }
          : { script: response.script ?? response.statements.join('\n\n'), issues: response.issues.map((issue) => issue.message),
            warnings: (response.warnings ?? []).map((warning) => warning.message) };
      } catch (error) { return { error: error instanceof Error ? error.message : 'The rename could not be planned.' }; }
    },
  });
  const explorerActions: ExplorerActions = {
    exportTable: plugin?.exportPage ? (schema, table) => {
      setExportSource({ schema, table });
      dispatch({ type: 'navigate', tab: 'administration' });
      dispatch({ type: 'open-administration', page: plugin.exportPage! });
    } : undefined,
    // A new document each time, so explorer actions never overwrite SQL the user wrote.
    openQuery: (sql, run) => {
      const documentId = workspace.openDocument(sql);
      showQuery();
      if (!run) return Promise.resolve();
      const script = dialect.script(sql);
      if ('error' in script || !script.statements.length) return Promise.resolve();
      return workspace.run({ documentId, statements: script.statements, sql }).then(() => undefined);
    },
    // Only plugins that declare a table designer get it; others keep the CREATE TABLE template and SHOW CREATE.
    ...(plugin?.tableDesigner && state.session ? designerActions(state.session.sessionId) : {}),
    insert: (text) => {
      showQuery();
      // The active document's editor inserts at its caret, which it keeps while focus is in the explorer.
      const query = activeQueryDocument(state);
      if (!query) return;
      if (query.id !== state.activeDocumentId) workspace.activateDocument(query.id);
      if (editorRef.current) editorRef.current.insert(text);
      else workspace.setSql(`${query.sql}${query.sql && !/\s$/.test(query.sql) ? ' ' : ''}${text}`, query.id);
    },
  };
  const requestClose = (document: SqlDocument) => {
    if (document.executions.some((execution) => execution.status === 'pending')) return;
    if (hasUnsavedWork(document)) setClosing(document);
    else workspace.closeDocument(document.id);
  };
  const id = useId();
  const connection = state.connection;
  const sessionId = state.session?.sessionId;
  const catalog = useAdministrationCatalog(layout.navigator === 'administration' || layout.administration ? sessionId : undefined);
  // Older backends can still advertise the retired service-control page.
  const pages = catalog.data?.filter(page => page.id !== 'startup-shutdown') ?? [];
  const selectedPage = pages.find(page => page.id === layout.administration);
  const viewingAdministration = layout.view === 'administration' && !!selectedPage;
  const documentsHidden = viewingAdministration && !!sessionId;
  const { setDocumentsHidden } = workspace;
  useEffect(() => {
    setDocumentsHidden(documentsHidden);
    return () => setDocumentsHidden(false);
  }, [documentsHidden, setDocumentsHidden]);

  return <div className="sql-editor-workspace" ref={containerRef}>
    <aside className="editor-navigator" style={{ width: layout.width }} aria-label="SQL Editor navigator">
      <header className="navigator-heading"><strong>Navigator</strong><span>{connection?.name}</span></header>
      <section className={`navigator-content${schemaBrowser && metadata ? ' navigator-fill' : ''}`} role="tabpanel" id={`${id}-schemas-panel`} aria-labelledby={`${id}-schemas-tab`} hidden={layout.navigator !== 'schemas'}>
        <h2><Database size={14} /> Schemas</h2>
        {schemaBrowser && metadata
          ? <SchemaExplorer workspace={workspace} store={metadata} actions={explorerActions} dialect={dialect} reveal={reveal} />
          : <>
            {connection?.database && <div className="configured-schema"><Database size={14} /><span>{connection.database}</span><small>configured</small></div>}
            <div className="navigator-empty">
              <strong>Schema browser unavailable</strong>
              <p>Browsing schemas and database objects is not available for this connection yet. You can run SQL in the editor.</p>
            </div>
          </>}
      </section>
      <section className="navigator-content" role="tabpanel" id={`${id}-administration-panel`} aria-labelledby={`${id}-administration-tab`} hidden={layout.navigator !== 'administration'}>
        {!sessionId ? <p>Connect to a server to view administration.</p>
          : catalog.error ? <div role="alert">{catalog.error} <button onClick={catalog.refresh}>Retry</button></div>
          : !catalog.data ? <p role="status">Loading administration…</p>
          : !pages.length ? <p>This connector has no administration pages.</p> : null}
        {[...new Set(pages.map(page => page.group))].map(group => <section className="administration-group" key={group}>
          <h2>{group}</h2>
          {pages.filter(page => page.group === group).map(page => <button type="button" key={page.id} disabled={page.kind === 'planned'}
            className={viewingAdministration && selectedPage?.id === page.id ? 'selected' : ''}
            aria-current={viewingAdministration && selectedPage?.id === page.id ? 'page' : undefined}
            onClick={() => { setExportSource(undefined); dispatch({ type: 'open-administration', page: page.id }); }}>
            <AdministrationIcon page={page.id} /><span>{page.label}</span>{page.kind === 'planned' && <small>Planned</small>}
          </button>)}
        </section>)}
      </section>
      <div className="navigator-tabs" role="tablist" aria-label="Navigator views" onKeyDown={moveTab}>
        {(['schemas', 'administration'] as const).map((tab) => <button type="button" role="tab" key={tab}
          id={`${id}-${tab}-tab`} aria-controls={`${id}-${tab}-panel`} aria-selected={layout.navigator === tab}
          tabIndex={layout.navigator === tab ? 0 : -1} onClick={() => dispatch({ type: 'navigate', tab })}>
          {tab === 'schemas' ? 'Schemas' : 'Administration'}
        </button>)}
      </div>
      <section className="navigator-information" aria-label="Connection information">
        <h2>Information</h2>
        <strong>{connection?.name}</strong>
        <span>{connection?.host}:{connection?.port}</span>
        <span>{state.sessionStatus === 'ready' ? 'Session connected' : state.sessionStatus === 'connecting' ? 'Connecting…' : 'No connection established'}</span>
      </section>
    </aside>
    <div className="navigator-resizer" role="separator" aria-label="Navigator width" aria-orientation="vertical"
      aria-valuemin={180} aria-valuemax={480} aria-valuenow={layout.width} tabIndex={0}
      onPointerDown={(event) => { if (event.button === 0) { event.preventDefault(); event.currentTarget.focus(); event.currentTarget.setPointerCapture(event.pointerId); } }}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const bounds = containerRef.current?.getBoundingClientRect();
        if (bounds) dispatch({ type: 'resize', width: event.clientX - bounds.left });
      }}
      onPointerUp={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
      onKeyDown={(event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        dispatch({ type: 'resize', width: event.key === 'Home' ? 180 : event.key === 'End' ? 480 : layout.width + (event.key === 'ArrowLeft' ? -10 : 10) });
      }} />
    <div className="editor-work-area">
      <div className="editor-document-bar">
      <div className="editor-document-tabs" role="tablist" aria-label="SQL Editor documents" onKeyDown={moveTab}>
        {state.documents.map((document) => {
          const selected = !viewingAdministration && document.id === state.activeDocumentId;
          const running = document.executions.some((execution) => execution.status === 'pending');
          return <div className="administration-document-tab" key={document.id}>
            <button ref={document.id === state.activeDocumentId ? queryTabRef : undefined} type="button" role="tab" id={`${id}-query-tab-${document.id}`}
              aria-controls={`${id}-query-panel`} aria-selected={selected} tabIndex={selected || (layout.view !== 'query' && document.id === state.activeDocumentId) ? 0 : -1}
              onClick={() => { workspace.activateDocument(document.id); dispatch({ type: 'show-query' }); }}>
              {document.kind === 'table' ? <Table2 size={14} /> : <FileCode2 size={14} />} {document.title}{running ? ' (running)' : ''}
              {document.kind === 'table' && hasUnsavedWork(document) && <span className="unsaved-marker" aria-label="unsaved changes" title="Unsaved changes">•</span>}
            </button>
            <button type="button" className="editor-tab-close" aria-label={`Close ${document.title}`} tabIndex={-1} disabled={running}
              title={running ? 'A query is running in this document.' : `Close ${document.title}`} onClick={() => requestClose(document)}><X size={12} /></button>
          </div>;
        })}
        {selectedPage && <div className="administration-document-tab">
          <button type="button" role="tab" id={`${id}-admin-document-tab`} aria-controls={`${id}-admin-document-panel`}
            aria-selected={layout.view === 'administration'} tabIndex={layout.view === 'administration' ? 0 : -1}
            onClick={() => { if (layout.administration) dispatch({ type: 'open-administration', page: layout.administration }); }}>
            <AdministrationIcon page={selectedPage.id} /> Administration — {selectedPage.label}
          </button>
          <button type="button" className="editor-tab-close" aria-label="Close administration view"
            onClick={() => { dispatch({ type: 'close-administration' }); queryTabRef.current?.focus(); }}><X size={12} /></button>
        </div>}
      </div>
      <button type="button" className="icon-button" aria-label="New query" title="New query" onClick={() => { workspace.openDocument(); showQuery(); }}><Plus size={14} /></button>
      </div>
      {!documentsHidden
        ? <div className="editor-document-panel" role="tabpanel" id={`${id}-query-panel`} aria-labelledby={`${id}-query-tab-${state.activeDocumentId}`}>
          {/* The query editor stays mounted behind a design so every query document keeps its undo history. */}
          <div className="editor-document-view" hidden={active.kind !== 'query'}><SqlEditor editorRef={editorRef} /></div>
          {active.kind === 'table' && <Suspense fallback={<p className="sql-editor-empty" role="status">Loading the table designer…</p>}>
            <TableDesigner key={active.id} document={active}
              onApplied={(schema, table) => setReveal((previous) => ({ schema, table, token: (previous?.token ?? 0) + 1 }))} />
          </Suspense>}
        </div>
        : <div className="editor-document-panel" role="tabpanel" id={`${id}-admin-document-panel`} aria-labelledby={`${id}-admin-document-tab`}>
          <WorkspaceToolbar>{null}</WorkspaceToolbar>
          <main className="administration-page">
            <span className="administration-eyebrow">Administration / {connection?.name}</span>
            <AdministrationContent key={JSON.stringify([sessionId, selectedPage.id, exportSource])} session={sessionId} page={selectedPage} name={connection?.name} source={exportSource}
              history={state.session ? monitorHistory(state.session) : undefined} />
          </main>
        </div>}
    </div>
    {closing && <Modal title={`Close ${closing.title}?`} onClose={() => setClosing(null)}
      description={closing.kind === 'table'
        ? 'This table design has changes that were not applied. Closing it discards them; nothing is changed on the server.'
        : 'This query document has SQL text. Closing it discards the text and its results; the database session stays open.'}>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setClosing(null)}>Keep editing</button>
        <button type="button" className="run-button" onClick={() => { const document = closing; setClosing(null); workspace.closeDocument(document.id); }}>Discard and close</button>
      </div>
    </Modal>}
  </div>;
}

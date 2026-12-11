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

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from 'react';
import { ChevronDown, ChevronRight, CircleAlert, LoaderCircle, RotateCw, Search } from 'lucide-react';
import { copyText } from '../../editor/clipboard';
import { loadExpandedNodes, saveExpandedNodes, useEditorSettings } from '../../editor/persistence';
import type { SqlWorkspace } from '../../context/WorkspacesContext';
import type { ColumnItem } from '../../models/metadata';
import { isBusy } from '../../reducers/sqlWorkspaceReducer';
import type { SchemaMetadataStore } from '../../schema/SchemaMetadataStore';
import {
  buildRows, childSource, DROP_LABELS, dropScope, dropTargetFor, menuFor, pathKey, type SchemaAction, type SchemaNode, type SchemaRow,
} from '../../schema/schemaTree';
import { mysqlDialect, type SqlDialect } from '../../sql/dialects';
import { plainQualifiedName, type DropTarget } from '../../sql/identifiers';
import { ContextMenu } from '../ui/ContextMenu';
import { Modal } from '../ui/Modal';
import { SchemaIcon } from './SchemaIcon';

export interface ExplorerActions {
  exportTable?: (schema: string, table: string) => void;
  /**
   * Opens a new query document with `sql` (keeping existing documents); runs it through the normal pipeline when `run`.
   * Settles when the run has finished, so callers can refresh what it changed.
   */
  openQuery: (sql: string, run: boolean) => Promise<void>;
  /** Inserts at the caret of the active query document. */
  insert: (text: string) => void;
  /** Opens the Create Table designer for a schema; absent when the connection's plugin has none (a template opens instead). */
  designTable?: (schema: string) => void;
  /** Opens an existing table in the designer; resolves with an error message, or null. Absent without a plugin designer. */
  alterTable?: (schema: string, table: string) => Promise<string | null>;
  /** The plugin's CREATE statements for an existing table. */
  tableDdl?: (schema: string, table: string) => Promise<{ script: string } | { error: string }>;
  /** The plugin's statements renaming a table (nothing runs). */
  renameTable?: (schema: string, table: string, newName: string) => Promise<{ script: string; issues: string[]; warnings: string[] } | { error: string }>;
}

/** Asks the explorer to show a table, e.g. one the designer just created: its schema and Tables folder open, the row selected. */
export interface RevealRequest { schema: string; table: string; token: number }

/** Tables with more estimated rows than this ask before Select All Rows. */
const LARGE_TABLE_ROWS = 10_000;
/** Matches `.schema-row` height in console.css; rows are fixed height so the window can be computed. */
const ROW_HEIGHT = 22;
/** Longer trees render only the rows in view plus OVERSCAN on each side. */
const VIRTUALIZE_FROM = 200;
const OVERSCAN = 30;
/** Used until the tree is measured, and where layout is unavailable. */
const FALLBACK_VIEWPORT = 600;
const KIND_LABELS: Record<SchemaNode['type'], string> = {
  schema: 'schema', collection: 'folder', table: 'table', view: 'view', procedure: 'stored procedure', function: 'function',
  tableCollection: 'folder', column: 'column', index: 'index', foreignKey: 'foreign key', trigger: 'trigger', status: '',
};

/**
 * The SCHEMAS tree of a SQL Editor tab, for its own session: schemas → Tables, Views, Stored Procedures, Functions →
 * objects → Columns, Indexes, Foreign Keys, Triggers. Levels load when expanded and stay cached until refreshed.
 */
export function SchemaExplorer({ workspace, store, actions, dialect = mysqlDialect, reveal = null }: {
  workspace: SqlWorkspace; store: SchemaMetadataStore; actions: ExplorerActions; dialect?: SqlDialect; reveal?: RevealRequest | null;
}) {
  const { state } = workspace;
  const connectionId = state.connection?.id ?? '';
  const settings = useEditorSettings();
  const version = useSyncExternalStore(store.subscribe, store.getVersion);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(loadExpandedNodes(connectionId)));
  const [filter, setFilter] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ row: SchemaRow; x: number; y: number } | null>(null);
  const [details, setDetails] = useState<{ table: string; column: ColumnItem } | null>(null);
  const [confirmAll, setConfirmAll] = useState<Extract<SchemaNode, { type: 'table' | 'view' }> | null>(null);
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [dropping, setDropping] = useState<{ target: DropTarget; name: string } | null>(null);
  const [renaming, setRenaming] = useState<{ schema: string; table: string } | null>(null);
  // A reveal request opens its schema and Tables folder and selects the table once its row exists.
  const [revealed, setRevealed] = useState<number | null>(null);
  const [revealKey, setRevealKey] = useState<string | null>(null);
  if (reveal && reveal.token !== revealed) {
    setRevealed(reveal.token);
    const open = [pathKey('s', reveal.schema), pathKey('s', reveal.schema, 'c', 'tables')];
    setExpanded((current) => open.every((key) => current.has(key)) ? current : new Set([...current, ...open]));
    const key = pathKey('s', reveal.schema, 'c', 'tables', 'o', reveal.table);
    setSelectedKey(key);
    setRevealKey(key);
  }
  const items = useRef(new Map<string, HTMLLIElement>());
  const treeRef = useRef<HTMLUListElement>(null);
  const pendingFocus = useRef<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(FALLBACK_VIEWPORT);
  const busy = isBusy(state);
  const ready = state.sessionStatus === 'ready' && store.sessionId !== null;
  const definition = dialect.definition;

  const rows = useMemo(
    () => buildRows({ get: (kind, owner) => store.get(kind, owner), expanded, filter, defaultSchema: state.defaultSchema }),
    // `version` changes whenever the store does, so the rows follow every load.
    [store, version, expanded, filter, state.defaultSchema],
  );

  // Load the schema list and every expanded level that is not loaded yet; nothing else is ever fetched by browsing.
  useEffect(() => {
    if (!ready) return;
    void store.ensure('schemas');
    for (const row of rows) {
      const source = row.expanded ? childSource(row.node) : null;
      if (source && store.get(source.kind, source.owner).status === 'idle') void store.ensure(source.kind, source.owner);
    }
  }, [ready, rows, store]);

  useEffect(() => { if (connectionId) saveExpandedNodes(connectionId, expanded); }, [connectionId, expanded]);

  let message: string | null = null;
  if (state.sessionStatus === 'connecting') message = 'Connecting…';
  else if (state.sessionStatus === 'error' || !ready) message = 'Not connected. Reconnect to browse schemas.';
  const showTree = message === null;

  useLayoutEffect(() => {
    const tree = treeRef.current;
    if (!showTree || !tree) return;
    const measure = () => setViewport(tree.clientHeight || FALLBACK_VIEWPORT);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(tree);
    return () => observer.disconnect();
  }, [showTree]);

  // The rendered window. Collapsing can leave the stored offset past the end until the browser reports the clamped scroll.
  const virtual = rows.length > VIRTUALIZE_FROM;
  const top = Math.min(scrollTop, Math.max(0, rows.length * ROW_HEIGHT - viewport));
  const start = virtual ? Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN) : 0;
  const end = virtual ? Math.min(rows.length, Math.ceil((top + viewport) / ROW_HEIGHT) + OVERSCAN) : rows.length;
  const rendered = rows.slice(start, end);

  // One row is tabbable; when it is scrolled out of the window, the first rendered row takes its place.
  const preferred = rows.find((row) => row.key === focusedKey)?.key ?? rows.find((row) => row.key === selectedKey)?.key;
  const tabStop = rendered.some((row) => row.key === preferred) ? preferred : rendered[0]?.key;

  /** Focuses a row, scrolling it into the rendered window first when it is not rendered. */
  const focus = (key: string | null | undefined) => {
    if (!key) return;
    setFocusedKey(key);
    const element = items.current.get(key);
    if (element) { element.focus(); return; }
    const index = rows.findIndex((row) => row.key === key);
    if (index < 0) return;
    const offset = Math.max(0, index * ROW_HEIGHT - viewport / 2);
    pendingFocus.current = key;
    setScrollTop(offset);
    if (treeRef.current) treeRef.current.scrollTop = offset;
  };
  useLayoutEffect(() => {
    if (!revealKey) return;
    const element = items.current.get(revealKey);
    if (element) { element.scrollIntoView?.({ block: 'nearest' }); setRevealKey(null); return; }
    const index = rows.findIndex((row) => row.key === revealKey);
    if (index >= 0 && (index < start || index >= end)) {
      const offset = Math.max(0, index * ROW_HEIGHT - viewport / 2);
      setScrollTop(offset);
      if (treeRef.current) treeRef.current.scrollTop = offset;
    }
  }, [revealKey, rows, start, end, viewport]);
  useLayoutEffect(() => {
    const key = pendingFocus.current;
    const element = key ? items.current.get(key) : undefined;
    if (element) { pendingFocus.current = null; element.focus(); }
  });

  const setOpen = (row: SchemaRow, open: boolean) => {
    if (!row.expandable || row.expanded === open) return;
    setExpanded((current) => {
      const next = new Set(current);
      if (open) next.add(row.key); else next.delete(row.key);
      return next;
    });
    // A collapsed level stops loading, so its answer cannot land later.
    const source = childSource(row.node);
    if (!open && source) store.cancel(source.kind, source.owner);
  };

  const announce = (kind: 'info' | 'error', text: string) => setNotice({ kind, text });
  const copy = async (text: string, what: string) => {
    if (await copyText(text)) announce('info', `Copied ${what}.`);
    else announce('error', 'Copying to the clipboard is not available here.');
  };

  const activate = (row: SchemaRow) => {
    const { node } = row;
    if (node.type === 'status') {
      if (node.status === 'error') store.retry(node.kind, node.owner);
      else if (node.status === 'more') store.loadMore(node.kind, node.owner);
      return;
    }
    if (node.type === 'table' || node.type === 'view') {
      if (busy) announce('error', 'A query is running in this tab. Try again when it finishes.');
      else void actions.openQuery(dialect.selectRows(node.schema, node.name, settings.previewLimit), true);
    } else if (node.type === 'procedure' || node.type === 'function') {
      if (busy) announce('error', 'A query is running in this tab. Try again when it finishes.');
      else if (definition(node.type, node.schema, node.name)) void actions.openQuery(definition(node.type, node.schema, node.name)!, true);
    } else if (row.expandable) setOpen(row, !row.expanded);
  };

  const perform = async (row: SchemaRow, action: SchemaAction) => {
    const { node } = row;
    if (node.type === 'status') return;
    const name = 'name' in node ? node.name : node.type === 'schema' || node.type === 'collection' ? node.schema
      : node.type === 'tableCollection' ? node.table : node.item.name;
    switch (action) {
      case 'set-default': {
        const error = await workspace.useSchema(node.schema);
        announce(error ? 'error' : 'info', error ?? `${node.schema} is now the default schema.`);
        break;
      }
      case 'refresh':
        if (node.type === 'schema') store.invalidate({ schema: node.schema });
        else if (node.type === 'collection') store.invalidate({ schema: node.schema, kind: node.collection });
        else if (node.type === 'table' || node.type === 'view') store.invalidate({ schema: node.schema, table: node.name });
        else if (node.type === 'tableCollection') store.invalidate({ schema: node.schema, table: node.table });
        announce('info', `Refreshing ${row.label}.`);
        break;
      case 'copy-name': await copy(name, 'the name'); break;
      case 'copy-qualified': {
        const qualified = node.type === 'schema' ? dialect.quote(node.schema)
          : node.type === 'column' ? `${dialect.qualified(node.schema, node.table)}.${dialect.quote(node.item.name)}`
          : node.type === 'index' || node.type === 'foreignKey' || node.type === 'trigger' ? dialect.qualified(node.schema, node.item.name)
          : dialect.qualified(node.schema, name);
        await copy(qualified, 'the qualified name');
        break;
      }
      case 'create-table': case 'create-view': case 'create-procedure': case 'create-function':
        if (!('schema' in node)) break;
        if (action === 'create-table' && actions.designTable) actions.designTable(node.schema);
        else void actions.openQuery(dialect.createTemplate(action.slice('create-'.length) as 'table' | 'view' | 'procedure' | 'function', node.schema), false);
        break;
      case 'table-export':
        if (node.type === 'table') actions.exportTable?.(node.schema, node.name);
        break;
      case 'select-rows':
        if (node.type === 'table' || node.type === 'view') void actions.openQuery(dialect.selectRows(node.schema, node.name, settings.previewLimit), true);
        break;
      case 'select-all':
        if (node.type === 'view' || (node.type === 'table' && (node.item.estimatedRows ?? Infinity) > LARGE_TABLE_ROWS)) setConfirmAll(node);
        else if (node.type === 'table') void actions.openQuery(dialect.selectRows(node.schema, node.name, null), true);
        break;
      case 'show-ddl':
        if ((node.type === 'table' || node.type === 'view') && definition(node.type, node.schema, node.name)) {
          void actions.openQuery(definition(node.type, node.schema, node.name)!, true);
        }
        break;
      case 'copy-select':
        if (node.type === 'table' || node.type === 'view') await copy(dialect.selectRows(node.schema, node.name, settings.previewLimit), 'the SELECT statement');
        break;
      case 'insert-name': actions.insert(dialect.forEditor(name)); break;
      case 'column-details': if (node.type === 'column') setDetails({ table: plainQualifiedName(node.schema, node.table), column: node.item }); break;
      case 'show-definition':
        if ((node.type === 'procedure' || node.type === 'function') && definition(node.type, node.schema, node.name)) {
          void actions.openQuery(definition(node.type, node.schema, node.name)!, true);
        } else if (node.type === 'trigger' && definition('trigger', node.schema, node.item.name)) {
          void actions.openQuery(definition('trigger', node.schema, node.item.name)!, true);
        }
        break;
      case 'insert-template':
        if (node.type === 'procedure' || node.type === 'function') actions.insert(dialect.routineTemplate(node.type, node.schema, node.name));
        break;
      case 'alter-table':
        if (node.type !== 'table') break;
        if (actions.alterTable) {
          const error = await actions.alterTable(node.schema, node.name);
          if (error) announce('error', error);
        } else void actions.openQuery(dialect.alterTable(node.schema, node.name), false);
        break;
      case 'show-create': case 'copy-ddl': {
        if (node.type !== 'table' || !actions.tableDdl) break;
        const result = await actions.tableDdl(node.schema, node.name);
        if ('error' in result) announce('error', result.error);
        else if (action === 'copy-ddl') await copy(result.script, 'the DDL');
        else void actions.openQuery(result.script, false);
        break;
      }
      case 'rename-table': if (node.type === 'table') setRenaming({ schema: node.schema, table: node.name }); break;
      case 'alter-column':
        if (node.type === 'column') void actions.openQuery(dialect.alterColumn(node.schema, node.table, node.item), false);
        break;
      case 'drop': {
        const target = dropTargetFor(node);
        if (target) setDropping({ target, name: row.label });
        break;
      }
      case 'edit-data': break;
    }
  };

  /** Runs a confirmed DROP in its own query document, then reloads the levels it made stale. */
  const drop = async (target: DropTarget) => {
    setDropping(null);
    if (busy) { announce('error', 'A query is running in this tab. Try again when it finishes.'); return; }
    await actions.openQuery(dialect.drop(target), true);
    store.invalidate(dropScope(target));
  };

  const openMenu = (row: SchemaRow, element: HTMLElement, point?: { x: number; y: number }) => {
    if (row.node.type === 'status') return;
    setSelectedKey(row.key);
    const box = element.getBoundingClientRect();
    setMenu({ row, x: point?.x ?? box.left + 24, y: point?.y ?? box.bottom });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>, row: SchemaRow) => {
    const index = rows.findIndex((item) => item.key === row.key);
    let handled = true;
    switch (event.key) {
      case 'ArrowDown': focus(rows[index + 1]?.key); break;
      case 'ArrowUp': focus(rows[index - 1]?.key); break;
      case 'Home': focus(rows[0]?.key); break;
      case 'End': focus(rows.at(-1)?.key); break;
      case 'ArrowRight':
        if (row.expandable && !row.expanded) setOpen(row, true);
        else if (row.expanded) focus(rows[index + 1]?.key);
        break;
      case 'ArrowLeft':
        if (row.expanded) setOpen(row, false); else focus(row.parentKey);
        break;
      case 'Enter': setSelectedKey(row.key); activate(row); break;
      case ' ': setSelectedKey(row.key); break;
      case 'ContextMenu': openMenu(row, event.currentTarget); break;
      case 'F10': if (event.shiftKey) openMenu(row, event.currentTarget); else handled = false; break;
      default: handled = false;
    }
    if (handled) event.preventDefault();
  };

  const onClick = (event: MouseEvent<HTMLLIElement>, row: SchemaRow) => {
    setFocusedKey(row.key);
    if (row.node.type === 'status') { activate(row); return; }
    setSelectedKey(row.key);
    if ((event.target as HTMLElement).closest('.schema-chevron')) setOpen(row, !row.expanded);
  };

  return <div className="schema-explorer">
    <div className="schema-toolbar">
      <label className="schema-filter"><Search size={13} aria-hidden="true" />
        <input type="search" value={filter} placeholder="Filter schemas and objects" aria-label="Filter schemas and objects"
          onChange={(event) => setFilter(event.target.value)} /></label>
      <button type="button" className="icon-button" aria-label="Refresh schemas" title="Refresh all schemas" disabled={!ready}
        onClick={() => { store.invalidate(); announce('info', 'Refreshing schemas.'); }}><RotateCw size={14} /></button>
    </div>
    {notice && <div className={`schema-notice ${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</div>}
    {message
      ? <p className="schema-message" role="status">{message}</p>
      : <ul ref={treeRef} className="schema-tree" role="tree" aria-label="Schemas"
        aria-busy={rows.some((row) => row.node.type === 'status' && row.node.status === 'loading')}
        style={virtual ? { paddingTop: start * ROW_HEIGHT, paddingBottom: (rows.length - end) * ROW_HEIGHT + 8 } : undefined}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}>
        {rendered.map((row) => {
          const status = row.node.type === 'status' ? row.node : null;
          const label = status
            ? status.status === 'error' ? `${status.message}. Press Enter to retry.` : status.status === 'more' ? 'Load more' : status.message
            : `${row.label}${row.detail ? `, ${row.detail}` : ''}, ${KIND_LABELS[row.node.type]}`;
          return <li key={row.key} role="treeitem" aria-level={row.level} aria-setsize={row.siblings} aria-posinset={row.position}
            aria-expanded={row.expandable ? row.expanded : undefined} aria-selected={status ? undefined : row.key === selectedKey}
            aria-label={label} tabIndex={row.key === tabStop ? 0 : -1} aria-haspopup={status ? undefined : 'menu'}
            className={`schema-row${row.key === selectedKey ? ' selected' : ''}${status ? ` status ${status.status}` : ''}`}
            style={{ paddingLeft: 6 + (row.level - 1) * 14 }}
            ref={(element) => { if (element) items.current.set(row.key, element); else items.current.delete(row.key); }}
            onFocus={(event) => { if (event.target === event.currentTarget) setFocusedKey(row.key); }}
            onKeyDown={(event) => onKeyDown(event, row)} onClick={(event) => onClick(event, row)}
            onDoubleClick={() => { if (!status) activate(row); }}
            onContextMenu={(event) => { event.preventDefault(); setFocusedKey(row.key); openMenu(row, event.currentTarget, { x: event.clientX, y: event.clientY }); }}>
            <span className="schema-chevron" aria-hidden="true">{row.expandable ? (row.expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />) : null}</span>
            {status
              ? <span className="schema-status-icon" aria-hidden="true">{status.status === 'loading' || status.status === 'loadingMore'
                ? <LoaderCircle size={13} className="spin" /> : status.status === 'error' ? <CircleAlert size={13} /> : null}</span>
              : <SchemaIcon kind={row.icon} />}
            <span className="schema-label">{row.label}</span>
            {row.detail && <small className={row.detail === 'default' ? 'schema-default' : undefined}>{row.detail}</small>}
            {status?.status === 'error' && <span className="schema-retry">Retry</span>}
          </li>;
        })}
      </ul>}
    {menu && <ContextMenu label={`${menu.row.label} actions`}
      items={menuFor(menu.row.node, { previewLimit: settings.previewLimit, busy, dialect, designer: Boolean(actions.alterTable), tableExport: Boolean(actions.exportTable),
        isDefaultSchema: menu.row.node.type === 'schema' && menu.row.node.schema === state.defaultSchema })
        .map((entry) => ({ id: entry.action, label: entry.label, disabled: entry.disabled, separatorBefore: entry.separatorBefore }))}
      x={menu.x} y={menu.y}
      onChoose={(action) => { const { row } = menu; setMenu(null); focus(row.key); void perform(row, action); }}
      onClose={() => { const key = menu.row.key; setMenu(null); focus(key); }} />}
    {details && <Modal title={`Column ${details.column.name}`} description={details.table} onClose={() => setDetails(null)}>
      <dl className="administration-details column-details">
        <dt>Type</dt><dd>{details.column.type}</dd>
        <dt>Nullable</dt><dd>{details.column.nullable === 'YES' ? 'Yes' : 'No'}</dd>
        <dt>Key</dt><dd>{({ PRI: 'Primary key', UNI: 'Unique', MUL: 'Indexed' } as Record<string, string>)[details.column.columnKey] ?? 'None'}</dd>
        <dt>Default</dt><dd>{details.column.defaultValue ?? 'NULL'}</dd>
        <dt>Extra</dt><dd>{details.column.extra || '—'}</dd>
        <dt>Comment</dt><dd>{details.column.comment || '—'}</dd>
      </dl>
      <div className="dialog-actions"><button type="button" className="secondary-button" onClick={() => setDetails(null)}>Close</button></div>
    </Modal>}
    {renaming && actions.renameTable && <RenameDialog key={`${renaming.schema}.${renaming.table}`} table={renaming.table} busy={busy}
      plan={(newName) => actions.renameTable!(renaming.schema, renaming.table, newName)} onCancel={() => setRenaming(null)}
      onRename={async (script) => {
        const { schema } = renaming;
        setRenaming(null);
        await actions.openQuery(script, true);
        store.invalidate({ schema, kind: 'tables' });
      }} />}
    {dropping && <DropDialog key={JSON.stringify(dropping.target)} target={dropping.target} name={dropping.name} busy={busy} statement={dialect.drop(dropping.target)}
      onCancel={() => setDropping(null)}
      onReview={() => { const { target } = dropping; setDropping(null); void actions.openQuery(dialect.drop(target), false); }}
      onDrop={() => void drop(dropping.target)} />}
    {confirmAll && <Modal title={`Select all rows of ${confirmAll.name}?`} onClose={() => setConfirmAll(null)}
      description={confirmAll.type === 'table' && confirmAll.item.estimatedRows != null
        ? `${confirmAll.name} has about ${confirmAll.item.estimatedRows.toLocaleString()} rows. The server reads all of them; the result shows the total and the first rows up to the result limit.`
        : `${confirmAll.name} may return many rows. The server reads all of them; the result shows the total and the first rows up to the result limit.`}>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirmAll(null)}>Cancel</button>
        <button type="button" className="run-button" onClick={() => { const node = confirmAll; setConfirmAll(null); void actions.openQuery(dialect.selectRows(node.schema, node.name, null), true); }}>Select all rows</button>
      </div>
    </Modal>}
  </div>;
}

/**
 * Confirms a Drop. It shows the exact statement, which can also be opened unrun for review; a schema must be confirmed by
 * typing its name, because dropping it removes every object in it.
 */
function DropDialog({ target, name, busy, statement, onCancel, onReview, onDrop }: {
  target: DropTarget; name: string; busy: boolean; statement: string; onCancel: () => void; onReview: () => void; onDrop: () => void;
}) {
  const [typed, setTyped] = useState('');
  const kind = DROP_LABELS[target.kind].toLowerCase();
  const needsName = target.kind === 'schema';
  const confirmed = !needsName || typed === target.schema;
  return <Modal title={`Drop ${kind} ${name}?`} onClose={onCancel}
    description={needsName ? 'This removes the schema and every object in it. It cannot be undone.' : 'This cannot be undone.'}>
    <pre className="drop-statement" aria-label="Statement to run">{statement}</pre>
    {needsName && <label className="drop-confirm">Type <strong>{target.schema}</strong> to confirm
      <input value={typed} onChange={(event) => setTyped(event.target.value)} autoComplete="off" spellCheck={false} /></label>}
    <div className="dialog-actions">
      <button type="button" className="secondary-button" onClick={onCancel}>Cancel</button>
      <button type="button" className="secondary-button" onClick={onReview}>Open in Editor</button>
      <button type="button" className="run-button danger-button" disabled={!confirmed || busy}
        title={busy ? 'A query is running in this tab.' : undefined} onClick={onDrop}>Drop {kind}</button>
    </div>
  </Modal>;
}

/** Rename Table: the new name, then the plugin's statements and their consequence, before anything runs. */
function RenameDialog({ table, busy, plan, onCancel, onRename }: {
  table: string; busy: boolean; onCancel: () => void; onRename: (script: string) => Promise<void>;
  plan: (newName: string) => Promise<{ script: string; issues: string[]; warnings: string[] } | { error: string }>;
}) {
  const [name, setName] = useState(table);
  const [reviewed, setReviewed] = useState<{ name: string; script: string; warnings: string[] } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const review = async () => {
    setProblem(null);
    const result = await plan(name);
    if ('error' in result) setProblem(result.error);
    else if (result.issues.length) setProblem(result.issues.join(' '));
    else setReviewed({ name, script: result.script, warnings: result.warnings });
  };
  const current = reviewed?.name === name ? reviewed : null;
  return <Modal title={`Rename table ${table}`} onClose={onCancel}>
    <label className="drop-confirm">New name
      <input value={name} autoComplete="off" spellCheck={false} onChange={(event) => setName(event.target.value)} /></label>
    {problem && <p className="field-error" role="alert">{problem}</p>}
    {current && <>
      <pre className="drop-statement" aria-label="Statements to run">{current.script}</pre>
      {current.warnings.map((warning) => <p key={warning} className="designer-warning">{warning}</p>)}
    </>}
    <div className="dialog-actions">
      <button type="button" className="secondary-button" onClick={onCancel}>Cancel</button>
      {current
        ? <button type="button" className="run-button" disabled={busy} onClick={() => void onRename(current.script)}>Rename</button>
        : <button type="button" className="run-button" disabled={!name.trim() || name === table} onClick={() => void review()}>Review</button>}
    </div>
  </Modal>;
}

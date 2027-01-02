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

import { useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { ChevronDown, ChevronRight, Database, FileCode2, Infinity as InfinityIcon, KeyRound, RotateCw, Settings2 } from 'lucide-react';
import { useConnections } from '../../hooks/useConnections';
import { useWorkspaceActions } from '../../hooks/useWorkspaces';
import type { ConnectionProfile } from '../../models/sql';
import { toolLabels, toolsFor, type WorkspaceTool } from '../../models/workspace';
import { pluginFor } from '../../reducers/connectionsReducer';
import { LoadingProgress } from '../ui/LoadingProgress';
import { connectionEndpoint } from '../../models/connectionFields';
import { ConnectDialog } from './ConnectDialog';
import { record } from '../../logging/diagnostics';
import { groupByEngine } from './groupByEngine';
import { McpBadge, isShared } from './McpBadge';
import { McpAccessDialog } from './McpAccessDialog';
import { TreeActionsMenu } from './TreeActionsMenu';

type TreeKey = `group:${string}` | `connection:${string}`;
type TreeRow =
  | { key: TreeKey; kind: 'group'; groupKey: string; label: string; count: number; expanded: boolean }
  | { key: TreeKey; kind: 'connection'; groupKey: string; connection: ConnectionProfile };

const icons: Record<WorkspaceTool, typeof InfinityIcon> = { console: InfinityIcon, 'sql-editor': FileCode2, keyspace: KeyRound };

/**
 * Saved connections by engine, as a keyboard-navigable tree (WAI-ARIA tree pattern). Selecting a connection enables
 * New Endless Console and New SQL Editor, in the toolbar below the tree and in the item's context menu (Shift+F10,
 * the Menu key or a right click). Both open through the shared password dialog. The tree shows saved profiles only:
 * the backend has no metadata API for databases or schemas, and nothing connects just to draw the tree.
 */
export function ConnectionsSidebar({ id, hidden }: { id: string; hidden: boolean }) {
  const { state, reload } = useConnections();
  const workspaces = useWorkspaceActions();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [focusedKey, setFocusedKey] = useState<TreeKey | null>(null);
  const [menu, setMenu] = useState<{ connection: ConnectionProfile; x: number; y: number } | null>(null);
  const [sharing, setSharing] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<{ connection: ConnectionProfile; tool: WorkspaceTool } | null>(null);
  const items = useRef(new Map<TreeKey, HTMLLIElement>());

  const groups = useMemo(() => groupByEngine(state.connections, state.plugins), [state.connections, state.plugins]);
  const rows = useMemo<TreeRow[]>(() => groups.flatMap((group) => {
    const expanded = !collapsed.has(group.key);
    const header: TreeRow = { key: `group:${group.key}`, kind: 'group', groupKey: group.key, label: group.label, count: group.connections.length, expanded };
    return expanded
      ? [header, ...group.connections.map((connection): TreeRow => ({ key: `connection:${connection.id}`, kind: 'connection', groupKey: group.key, connection }))]
      : [header];
  }), [groups, collapsed]);
  // A deleted profile can no longer be selected.
  const selected = state.connections.find((connection) => connection.id === selectedId) ?? null;
  // One item is in the tab order: the focused one if still shown, else the selection, else the first row.
  const tabStop = rows.find((row) => row.key === focusedKey)?.key
    ?? rows.find((row) => row.kind === 'connection' && row.connection.id === selected?.id)?.key ?? rows[0]?.key;

  const focus = (key: TreeKey | undefined) => {
    if (!key) return;
    setFocusedKey(key);
    items.current.get(key)?.focus();
  };
  const toggle = (groupKey: string, expand?: boolean) => setCollapsed((current) => {
    const next = new Set(current);
    if (expand ?? next.has(groupKey)) next.delete(groupKey); else next.add(groupKey);
    return next;
  });
  const select = (connection: ConnectionProfile) => setSelectedId(connection.id);
  const openMenu = (connection: ConnectionProfile, element: HTMLElement, point?: { x: number; y: number }) => {
    select(connection);
    const box = element.getBoundingClientRect();
    setMenu({ connection, x: point?.x ?? box.left + 24, y: point?.y ?? box.bottom });
  };
  const startOpen = (connection: ConnectionProfile, tool: WorkspaceTool) => {
    // The password dialog returns focus to whatever had it; make that the tree item, not a menu that is going away.
    if (menu) items.current.get(`connection:${connection.id}`)?.focus();
    setMenu(null);
    record('ConnectionDialogOpened');
    setConnecting({ connection, tool });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>, row: TreeRow) => {
    if (event.target !== event.currentTarget) return;
    const index = rows.findIndex((item) => item.key === row.key);
    const parent = `group:${row.groupKey}` as const;
    let handled = true;
    switch (event.key) {
      case 'ArrowDown': focus(rows[index + 1]?.key); break;
      case 'ArrowUp': focus(rows[index - 1]?.key); break;
      case 'Home': focus(rows[0]?.key); break;
      case 'End': focus(rows.at(-1)?.key); break;
      case 'ArrowRight':
        if (row.kind === 'group' && !row.expanded) toggle(row.groupKey, true);
        else if (row.kind === 'group') focus(rows[index + 1]?.key);
        break;
      case 'ArrowLeft':
        if (row.kind === 'group' && row.expanded) toggle(row.groupKey, false);
        else if (row.kind === 'connection') focus(parent);
        break;
      case 'Enter': case ' ':
        if (row.kind === 'group') toggle(row.groupKey); else select(row.connection);
        break;
      case 'ContextMenu':
        if (row.kind === 'connection') openMenu(row.connection, event.currentTarget); else handled = false;
        break;
      case 'F10':
        if (event.shiftKey && row.kind === 'connection') openMenu(row.connection, event.currentTarget); else handled = false;
        break;
      default: handled = false;
    }
    if (handled) event.preventDefault();
  };

  const onClick = (event: MouseEvent<HTMLLIElement>, row: TreeRow) => {
    event.stopPropagation();
    setFocusedKey(row.key);
    if (row.kind === 'group') toggle(row.groupKey); else select(row.connection);
  };

  return <aside id={id} className="connections-sidebar" aria-label="Connections sidebar" hidden={hidden}>
    <header className="sidebar-header">
      <h2>Connections</h2>
      <button type="button" className="icon-button" aria-label="Manage connections" title="Manage connections" onClick={workspaces.showManagement}><Settings2 size={15} /></button>
    </header>
    <div className="sidebar-body" aria-busy={state.status === 'loading'}>
      {state.status === 'loading' && <LoadingProgress label="Loading saved connections" />}
      {/* A polite status: the management page raises the alert for the same failure. */}
      {state.status === 'error' && <div className="sidebar-message" role="status">{state.error}
        <button type="button" className="secondary-button" aria-label="Retry loading connections" onClick={reload}><RotateCw size={13} /> Retry</button></div>}
      {state.status === 'ready' && groups.length === 0 && <div className="sidebar-message"><span>No saved connections.</span>
        <button type="button" className="secondary-button" onClick={workspaces.showManagement}>Manage connections</button></div>}
      {groups.length > 0 && <ul className="connection-tree" role="tree" aria-label="Saved connections">
        {groups.map((group) => {
          const groupKey: TreeKey = `group:${group.key}`;
          const expanded = !collapsed.has(group.key);
          const groupRow = rows.find((row) => row.key === groupKey)!;
          return <li key={group.key} role="treeitem" aria-level={1} aria-expanded={expanded} aria-label={`${group.label}, ${group.connections.length}`}
            tabIndex={tabStop === groupKey ? 0 : -1} ref={(element) => { if (element) items.current.set(groupKey, element); else items.current.delete(groupKey); }}
            onKeyDown={(event) => onKeyDown(event, groupRow)} onClick={(event) => onClick(event, groupRow)} onFocus={(event) => { if (event.target === event.currentTarget) setFocusedKey(groupKey); }}>
            <div className="tree-row tree-group">{expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
              <span>{group.label}</span><small>{group.connections.length}</small></div>
            {expanded && <ul role="group">
              {group.connections.map((connection) => {
                const key: TreeKey = `connection:${connection.id}`;
                const row = rows.find((item) => item.key === key)!;
                const isSelected = connection.id === selected?.id;
                return <li key={connection.id} role="treeitem" aria-level={2} aria-selected={isSelected} aria-label={connection.name}
                  aria-description={isShared(connection) ? `${connectionEndpoint(connection)}, shared with AI agents` : connectionEndpoint(connection)} aria-haspopup="menu" tabIndex={tabStop === key ? 0 : -1}
                  ref={(element) => { if (element) items.current.set(key, element); else items.current.delete(key); }}
                  onKeyDown={(event) => onKeyDown(event, row)} onClick={(event) => onClick(event, row)}
                  onFocus={(event) => { if (event.target === event.currentTarget) setFocusedKey(key); }}
                  onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); setFocusedKey(key); openMenu(connection, event.currentTarget, { x: event.clientX, y: event.clientY }); }}>
                  <div className={`tree-row tree-connection${isSelected ? ' selected' : ''}`}><Database size={13} aria-hidden="true" />
                    <span>{connection.name}</span>{isShared(connection) && <McpBadge />}<small>{connectionEndpoint(connection)}</small></div>
                </li>;
              })}
            </ul>}
          </li>;
        })}
      </ul>}
    </div>
    <div className="sidebar-actions" role="toolbar" aria-label="Selected connection actions">
      {toolsFor(selected ? pluginFor(state.plugins, selected) : undefined).map((tool) => {
        const Icon = icons[tool];
        return <button key={tool} type="button" className="secondary-button" disabled={!selected}
          aria-label={selected ? `New ${toolLabels[tool]} for ${selected.name}` : `New ${toolLabels[tool]}`}
          title={selected ? undefined : 'Select a connection first'} onClick={() => selected && startOpen(selected, tool)}>
          <Icon size={13} aria-hidden="true" /> New {toolLabels[tool]}
        </button>;
      })}
    </div>
    {menu && <TreeActionsMenu connection={menu.connection} tools={toolsFor(pluginFor(state.plugins, menu.connection))} x={menu.x} y={menu.y} onChoose={(tool) => startOpen(menu.connection, tool)}
      onShare={() => { const { id } = menu.connection; items.current.get(`connection:${id}`)?.focus(); setMenu(null); setSharing(id); }}
      onClose={() => { const key: TreeKey = `connection:${menu.connection.id}`; setMenu(null); items.current.get(key)?.focus(); }} />}
    {sharing && <McpAccessDialog connectionId={sharing} onClose={() => setSharing(null)} />}
    {connecting && <ConnectDialog connection={connecting.connection} destinations={[connecting.tool]} onClose={() => setConnecting(null)}
      onConnect={(password, tool) => { const { connection } = connecting; setConnecting(null); workspaces.open(tool, connection, password); }} />}
  </aside>;
}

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

import { useMemo, useRef, useState, type ChangeEvent, type MouseEvent } from 'react';
import { FileUp, Plus, RotateCw } from 'lucide-react';
import { useConnections } from '../../hooks/useConnections';
import { useWorkspaceActions, useWorkspaceTabs } from '../../hooks/useWorkspaces';
import type { ConnectionProfile } from '../../models/sql';
import { toolsFor, type WorkspaceTool } from '../../models/workspace';
import { pluginFor } from '../../reducers/connectionsReducer';
import { Modal } from '../ui/Modal';
import { groupByEngine } from './groupByEngine';
import { AddConnectionDialog } from './AddConnectionDialog';
import { ConnectDialog } from './ConnectDialog';
import { ConnectionTile } from './ConnectionTile';
import { McpAccessDialog } from './McpAccessDialog';
import { dropRepeatClicks, type ClickPoint } from './repeatClicks';
import { TreeActionsMenu } from './TreeActionsMenu';
import { LoadingProgress } from '../ui/LoadingProgress';

/** The welcome and management page: lists, adds, imports and removes saved profiles, and opens them in a tool. */
export function ConnectionsHome() {
  const { state, reload, add, update, remove: removeProfile, importXml } = useConnections();
  const { tabs } = useWorkspaceTabs();
  const workspaces = useWorkspaceActions();
  const [removing, setRemoving] = useState<{ connection: ConnectionProfile; openTabs: number } | null>(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<ConnectionProfile | null>(null);
  const [sharing, setSharing] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<{ connection: ConnectionProfile; tool: WorkspaceTool } | null>(null);
  const [menu, setMenu] = useState<{ connection: ConnectionProfile; anchor: HTMLButtonElement; clickedAt?: ClickPoint } | null>(null);
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const groups = useMemo(() => groupByEngine(state.connections, state.plugins), [state.connections, state.plugins]);
  const closeMenu = () => { menu?.anchor.focus(); setMenu(null); };
  const openMenu = (connection: ConnectionProfile, event: MouseEvent<HTMLButtonElement>) => setMenu({
    connection, anchor: event.currentTarget,
    // Keyboard activation reports no click count.
    clickedAt: event.detail > 0 ? { x: event.clientX, y: event.clientY } : undefined,
  });
  const startOpen = (connection: ConnectionProfile, tool: WorkspaceTool, trigger: HTMLButtonElement) => {
    // The password dialog returns focus to whatever had it; make that the tile, not a menu that is going away.
    trigger.focus();
    setMenu(null);
    setConnecting({ connection, tool });
  };
  const openDefaultTool = (connection: ConnectionProfile, event: MouseEvent<HTMLButtonElement>) => {
    const tools = toolsFor(pluginFor(state.plugins, connection));
    dropRepeatClicks({ x: event.clientX, y: event.clientY });
    startOpen(connection, tools.includes('sql-editor') ? 'sql-editor' : tools[0], event.currentTarget);
  };
  const menuBounds = menu?.anchor.getBoundingClientRect();

  const onImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const result = await importXml(await file.text());
      setNotice({ kind: 'info', text: `Imported ${result.imported} connection${result.imported === 1 ? '' : 's'} from ${file.name}` + (result.duplicates ? `, ${result.duplicates} already present` : '') + (result.skipped ? `, ${result.skipped} unsupported` : '') + '.' });
    } catch (error) { setNotice({ kind: 'error', text: error instanceof Error ? error.message : 'Import failed.' }); }
  };
  const remove = async (connection: ConnectionProfile) => {
    try {
      await removeProfile(connection.id);
      workspaces.profileRemoved(connection.id);
      setNotice({ kind: 'info', text: `Removed ${connection.name}.` });
    }
    catch (error) { setNotice({ kind: 'error', text: error instanceof Error ? error.message : 'Could not remove the connection.' }); }
  };
  // Open work is never discarded silently: a profile in use asks first, and its tabs stay open afterwards.
  const requestRemove = (connection: ConnectionProfile) => {
    const openTabs = tabs.filter((tab) => tab.connectionId === connection.id).length;
    if (openTabs) setRemoving({ connection, openTabs });
    else void remove(connection);
  };

  return <main className="connections-home">
    <header className="connections-header">
      <div><h1>Connections</h1><p>{state.connections.length} saved · {state.plugins.filter((plugin) => plugin.available).length} engine plugins ready</p></div>
      <div className="toolbar-actions">
        <input ref={fileInput} type="file" accept=".xml,text/xml,application/xml" hidden aria-label="Connections XML file" onChange={onImportFile} />
        <button type="button" className="secondary-button" onClick={() => fileInput.current?.click()} title="Import SqlStudio / Workbench connections.xml"><FileUp size={14} /> Import XML</button>
        <button type="button" className="run-button" onClick={() => setAdding(true)} disabled={state.status !== 'ready'}><Plus size={14} /> Add connection</button>
      </div>
    </header>
    {notice && <div className={`home-notice ${notice.kind}`} role="status">{notice.text}</div>}
    <div className="connections-scroll" aria-busy={state.status === 'loading'}>
      {state.status === 'loading' && <div className="connections-loading">
        <LoadingProgress label="Loading connections" />
        {groups.length === 0 && <div className="tile-grid" aria-hidden="true">
          {[0, 1, 2].map((tile) => <div className="connection-tile-skeleton" key={tile}>
            <div className="skeleton" /><div className="skeleton" /><div className="skeleton" />
          </div>)}
        </div>}
      </div>}
      {state.status === 'error' && <div className="connection-error" role="alert">{state.error}
        <button type="button" className="secondary-button" onClick={reload}><RotateCw size={13} /> Retry</button></div>}
      {state.status === 'ready' && groups.length === 0 && <div className="home-empty">
        <strong>No connections yet</strong><span>Add a MySQL, PostgreSQL, or QuestDB connection, or import a SqlStudio connections.xml file.</span></div>}
      {groups.map((group) => <section key={group.key} className="engine-group" aria-label={`${group.label} connections`}>
        <h2>{group.label}<small>{group.connections.length}</small>{group.plugin && !group.plugin.available && <em className="warning-text">driver not installed</em>}</h2>
        <div className="tile-grid">
          {group.connections.map((connection) => <ConnectionTile key={connection.id} connection={connection} plugin={group.plugin}
            menuOpen={menu?.connection.id === connection.id}
            onOpen={(event) => openMenu(connection, event)} onDoubleClick={(event) => openDefaultTool(connection, event)} onRemove={() => requestRemove(connection)} />)}
        </div>
      </section>)}
    </div>
    {adding && <AddConnectionDialog plugins={state.plugins} onSubmit={add} onClose={() => setAdding(false)} />}
    {editing && <AddConnectionDialog plugins={state.plugins} profile={editing}
      onSubmit={(input) => update(editing.id, input)} onClose={() => setEditing(null)} />}
    {menu && menuBounds && <TreeActionsMenu connection={menu.connection} tools={toolsFor(pluginFor(state.plugins, menu.connection))} x={menuBounds.left + 16} y={menuBounds.top + 52} clickedAt={menu.clickedAt}
      onEdit={() => { setEditing(menu.connection); closeMenu(); }}
      onShare={() => { setSharing(menu.connection.id); closeMenu(); }}
      onClose={closeMenu} onChoose={(tool) => startOpen(menu.connection, tool, menu.anchor)} />}
    {sharing && <McpAccessDialog connectionId={sharing} onClose={() => setSharing(null)} />}
    {connecting && <ConnectDialog connection={connecting.connection} destinations={[connecting.tool]}
      onClose={() => setConnecting(null)}
      onConnect={(password, tool: WorkspaceTool) => { const profile = connecting.connection; setConnecting(null); workspaces.open(tool, profile, password); }} />}
    {removing && <Modal title={`Remove ${removing.connection.name}?`} onClose={() => setRemoving(null)}
      description={`${removing.openTabs} open ${removing.openTabs === 1 ? 'tab uses' : 'tabs use'} this connection. They stay open with their sessions and SQL until you close them, but cannot reconnect once the saved connection is removed.`}>
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setRemoving(null)}>Cancel</button>
        <button type="button" className="run-button" onClick={() => { const target = removing.connection; setRemoving(null); void remove(target); }}>Remove connection</button>
      </div>
    </Modal>}
  </main>;
}

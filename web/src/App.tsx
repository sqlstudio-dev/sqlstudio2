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

import { useMemo } from 'react';
import { Braces, Infinity as InfinityIcon, LayoutGrid } from 'lucide-react';
import { ConnectionsHome } from './components/connections/ConnectionsHome';
import { WorkspaceTabs, MANAGEMENT_TAB, panelElementId, tabElementId } from './components/workspace/WorkspaceTabs';
import { WorkspaceView } from './components/workspace/WorkspaceView';
import { useWorkspaceActions, useWorkspaceTabs } from './hooks/useWorkspaces';
import { tabLabels } from './models/workspace';

export default function App() {
  const { tabs, activeId } = useWorkspaceTabs();
  const workspaces = useWorkspaceActions();
  const active = tabs.find((tab) => tab.id === activeId) ?? null;
  const session = active ? workspaces.session(active.id) : undefined;
  const label = useMemo(() => active ? tabLabels(tabs).get(active.id) : undefined, [tabs, active]);

  return <div className="app-shell">
    <aside className="activity-rail" aria-label="Workspace">
      <div className="app-brand" role="img" aria-label="Endless Editor" title="Endless Editor"><InfinityIcon size={24} strokeWidth={2.25} aria-hidden="true" /></div>
      <div className="rail-divider" />
      <button type="button" className={`rail-action${active ? '' : ' active'}`} aria-label="Connections" title="Connections"
        aria-pressed={!active} onClick={workspaces.showManagement}><LayoutGrid size={19} aria-hidden="true" /></button>
      <div className="rail-spacer" /><div className="user-mark" aria-hidden="true">EC</div>
    </aside>
    <section className="workspace-shell">
      <header className="window-bar">
        <div className="breadcrumbs"><span>WORKSPACE</span><b>/</b>{active
          ? <><button type="button" className="breadcrumb-link" onClick={workspaces.showManagement}>Connections</button><b>/</b><strong>{label}</strong></>
          : <strong>Connections</strong>}</div>
        <div className="window-meta"><Braces size={14} /><span>SQL</span><i />{active ? `${active.connection.host}:${active.connection.port}` : 'Local development'}</div>
      </header>
      <WorkspaceTabs />
      {active && session
        ? <WorkspaceView key={active.id} tab={active} session={session} labelledBy={tabElementId(active.id)} />
        : <div className="workspace-panel" role="tabpanel" id={panelElementId(MANAGEMENT_TAB)} aria-labelledby={tabElementId(MANAGEMENT_TAB)}><ConnectionsHome /></div>}
    </section>
  </div>;
}

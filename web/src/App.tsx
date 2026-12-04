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

import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Bot, Braces, Infinity as InfinityIcon, LayoutGrid } from 'lucide-react';
import { AgentAvailability } from './components/AgentAvailability';
import type { SharedSql } from './assistant/contract';
import { ConnectionsHome } from './components/connections/ConnectionsHome';
import { ModelingIcon } from './components/modeling/ModelingIcon';
import { WorkspaceTabs, MANAGEMENT_TAB, panelElementId, tabElementId } from './components/workspace/WorkspaceTabs';
import { WorkspaceView } from './components/workspace/WorkspaceView';
import { useWorkspaceActions, useWorkspaceTabs } from './hooks/useWorkspaces';
import { tabLabels } from './models/workspace';
import { useModeling } from './modeling/ModelingContext';

/** The two independent workspaces of the activity rail. Each keeps its tabs and state while the other is shown. */
type Area = 'connections' | 'modeling';
// The Modeling screens load the first time Modeling is shown.
const ModelingWorkspace = lazy(() => import('./components/modeling/ModelingWorkspace').then((module) => ({ default: module.ModelingWorkspace })));
const AREA_KEY = 'endless.workspace.area';
const storedArea = (): Area => { try { return localStorage.getItem(AREA_KEY) === 'modeling' ? 'modeling' : 'connections'; } catch { return 'connections'; } };

export default function App() {
  const { tabs, activeId } = useWorkspaceTabs();
  const workspaces = useWorkspaceActions();
  const active = tabs.find((tab) => tab.id === activeId) ?? null;
  const session = active ? workspaces.session(active.id) : undefined;
  const label = useMemo(() => active ? tabLabels(tabs).get(active.id) : undefined, [tabs, active]);
  const [area, setArea] = useState<Area>(storedArea);
  const [agentStatus, setAgentStatus] = useState<{ selection: SharedSql | null } | null>(null);
  useEffect(() => { try { localStorage.setItem(AREA_KEY, area); } catch { /* the area is only a convenience */ } }, [area]);
  const modeling = useModeling();
  const model = modeling.state.tabs.find((tab) => tab.key === modeling.state.activeKey);
  const showConnections = () => { if (area === 'connections') workspaces.showManagement(); else setArea('connections'); };

  return <div className="app-shell">
    <aside className="activity-rail" aria-label="Workspace">
      <div className="app-brand" role="img" aria-label="Endless Editor" title="Endless Editor"><InfinityIcon size={24} strokeWidth={2.25} aria-hidden="true" /></div>
      <div className="rail-divider" />
      <button type="button" className={`rail-action${area === 'connections' && !active ? ' active' : ''}`} aria-label="Connections" title="Connections"
        aria-pressed={area === 'connections' && !active} onClick={showConnections}><LayoutGrid size={19} aria-hidden="true" /></button>
      <button type="button" className={`rail-action${area === 'modeling' ? ' active' : ''}`} aria-label="Database Modeling" title="Database Modeling"
        aria-pressed={area === 'modeling'} onClick={() => setArea('modeling')}><ModelingIcon /></button>
      <button type="button" className="rail-action" aria-label="Local agents" title="Local agents" aria-haspopup="dialog"
        onClick={() => setAgentStatus({ selection: area === 'connections' && active ? session?.sharedSql(active.id) ?? null : null })}><Bot size={19} /></button>
      <div className="rail-spacer" /><div className="user-mark" aria-hidden="true">EC</div>
    </aside>
    {agentStatus && <AgentAvailability selection={agentStatus.selection} onClose={() => setAgentStatus(null)} />}
    {area === 'modeling' ? <section className="workspace-shell">
      <header className="window-bar">
        <div className="breadcrumbs"><span>WORKSPACE</span><b>/</b>{model
          ? <><button type="button" className="breadcrumb-link" onClick={() => modeling.actions.activate(null)}>Modeling</button><b>/</b><strong>{model.document.model.name}</strong></>
          : <strong>Modeling</strong>}</div>
        <div className="window-meta"><ModelingIcon size={14} /><span>MODEL</span><i />{model ? model.path : 'Offline'}</div>
      </header>
      <Suspense fallback={<p className="connections-loading" role="status">Loading Modeling…</p>}><ModelingWorkspace /></Suspense>
    </section> : <section className="workspace-shell">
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
    </section>}
  </div>;
}

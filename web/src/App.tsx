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
import { AgentsPanel, type CurrentTarget } from './components/agents/AgentsPanel';
import { modelTarget } from './assistant/modelTarget';
import type { AgentTarget } from './assistant/targets';
import { consoleTarget, sqlEditorTarget } from './assistant/workspaceTargets';
import { ConnectionsHome } from './components/connections/ConnectionsHome';
import { ModelingIcon } from './components/modeling/ModelingIcon';
import { WorkspaceTabs, MANAGEMENT_TAB, panelElementId, tabElementId } from './components/workspace/WorkspaceTabs';
import { WorkspaceView } from './components/workspace/WorkspaceView';
import { useConnections } from './hooks/useConnections';
import { useWorkspaceActions, useWorkspaceTabs } from './hooks/useWorkspaces';
import { tabLabels } from './models/workspace';
import { useModeling } from './modeling/ModelingContext';
import { pluginFor } from './reducers/connectionsReducer';
import { activeQueryDocument } from './reducers/sqlWorkspaceReducer';
import { dialectFor } from './sql/dialects';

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
  // The Agents panel mounts on first use and then stays mounted while hidden, so its conversations keep running.
  const [agents, setAgents] = useState<'never' | 'shown' | 'hidden'>('never');
  const { state: { plugins } } = useConnections();
  useEffect(() => { try { localStorage.setItem(AREA_KEY, area); } catch { /* the area is only a convenience */ } }, [area]);
  const modeling = useModeling();
  const model = modeling.state.tabs.find((tab) => tab.key === modeling.state.activeKey);
  // What a newly opened agent works on: the shown query document, console or model. Open agents keep their own target.
  const modelKey = area === 'modeling' ? model?.key ?? null : null;
  const modelName = area === 'modeling' ? model?.document.model.name ?? null : null;
  const current = useMemo<CurrentTarget>(() => {
    const workspace = area === 'connections' && active && session ? { active, session } : null;
    const facts = workspace && { workspace: workspace.active.id, engine: workspace.active.connection.type, label: label ?? workspace.active.connection.name,
      dialect: dialectFor(pluginFor(plugins, workspace.active.connection)) };
    const queryDocument = () => workspace && workspace.active.tool === 'sql-editor' ? activeQueryDocument(workspace.session.getState()) : null;
    return {
      describe: () => modelKey ? modelName : !facts ? null : workspace!.active.tool === 'console' ? facts.label
        : queryDocument() ? `${queryDocument()!.title} · ${facts.label}` : null,
      resolve: (): AgentTarget | null => {
        if (modelKey) return modelTarget(modeling.actions, modelKey);
        if (!workspace || !facts) return null;
        if (workspace.active.tool === 'console') return consoleTarget(workspace.session, facts);
        const document = queryDocument();
        return document ? sqlEditorTarget(workspace.session, document.id, facts) : null;
      },
      subscribe: workspace ? workspace.session.subscribe : () => () => undefined,
    };
  }, [area, active, session, label, plugins, modelKey, modelName, modeling.actions]);
  const showConnections = () => { if (area === 'connections') workspaces.showManagement(); else setArea('connections'); };

  return <div className="app-shell">
    <aside className="activity-rail" aria-label="Workspace">
      <div className="app-brand" role="img" aria-label="Endless Editor" title="Endless Editor"><InfinityIcon size={24} strokeWidth={2.25} aria-hidden="true" /></div>
      <div className="rail-divider" />
      <button type="button" className={`rail-action${area === 'connections' && !active ? ' active' : ''}`} aria-label="Connections" title="Connections"
        aria-pressed={area === 'connections' && !active} onClick={showConnections}><LayoutGrid size={19} aria-hidden="true" /></button>
      <button type="button" className={`rail-action${area === 'modeling' ? ' active' : ''}`} aria-label="Database Modeling" title="Database Modeling"
        aria-pressed={area === 'modeling'} onClick={() => setArea('modeling')}><ModelingIcon /></button>
      <button type="button" className={`rail-action${agents === 'shown' ? ' active' : ''}`} aria-label="Agents" title="Agents"
        aria-pressed={agents === 'shown'} aria-controls="agents-panel" onClick={() => setAgents(agents === 'shown' ? 'hidden' : 'shown')}><Bot size={19} /></button>
      <div className="rail-spacer" /><div className="user-mark" aria-hidden="true">EC</div>
    </aside>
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
    {agents !== 'never' && <AgentsPanel open={agents === 'shown'} current={current} onHide={() => setAgents('hidden')} />}
  </div>;
}

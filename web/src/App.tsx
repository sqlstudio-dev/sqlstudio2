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
import { ArrowRightLeft, Bot, Braces, Infinity as InfinityIcon, LayoutGrid } from 'lucide-react';
import { AgentsPanel, type CurrentTarget } from './components/agents/AgentsPanel';
import { modelTarget } from './assistant/modelTarget';
import type { AgentTarget } from './assistant/targets';
import { consoleTarget, sqlEditorTarget } from './assistant/workspaceTargets';
import { ConnectionsHome } from './components/connections/ConnectionsHome';
import { MenuBar, type Commands, type Menu } from './components/MenuBar';
import { DiagnosticsDialog } from './components/settings/DiagnosticsDialog';
import { hasDiagnostics } from './logging/desktop';
import { SettingsDialog } from './components/settings/SettingsDialog';
import { SplashScreen, useStarting } from './components/ui/SplashScreen';
import { ModelingIcon } from './components/modeling/ModelingIcon';
import { WorkspaceTabs, MANAGEMENT_TAB, panelElementId, tabElementId } from './components/workspace/WorkspaceTabs';
import { WorkspaceView } from './components/workspace/WorkspaceView';
import { updateEditorSettings, useEditorSettings, type ThemePreference } from './editor/persistence';
import { connectionEndpoint } from './models/connectionFields';
import { useConnections } from './hooks/useConnections';
import { useWorkspaceActions, useWorkspaceTabs } from './hooks/useWorkspaces';
import { tabLabels } from './models/workspace';
import { useModeling } from './modeling/ModelingContext';
import { isModelDirty } from './modeling/modelingReducer';
import { pluginFor } from './reducers/connectionsReducer';
import { activeQueryDocument } from './reducers/sqlWorkspaceReducer';
import { dialectFor } from './sql/dialects';

/** The independent workspaces of the activity rail. Each keeps its tabs and state while another is shown. */
type Area = 'connections' | 'modeling' | 'migration';
// The Modeling screens load the first time Modeling is shown.
const ModelingWorkspace = lazy(() => import('./components/modeling/ModelingWorkspace').then((module) => ({ default: module.ModelingWorkspace })));
// The Migration screens load the first time Migration is shown.
const MigrationWorkspace = lazy(() => import('./components/migration/MigrationWorkspace').then((module) => ({ default: module.MigrationWorkspace })));
const AREA_KEY = 'endless.workspace.area';
/** The application menus; App supplies each command's state. The SQL editor and model views keep their own key bindings. */
const MENUS: readonly Menu[] = [
  { label: 'File', items: [{ label: 'New Query', command: 'new-query' }, 'separator', { label: 'Save Model', command: 'save-model', shortcut: 'Ctrl+S' }] },
  { label: 'Edit', items: [{ label: 'Settings…', command: 'settings', shortcut: 'Ctrl+,' }] },
  { label: 'View', items: [
    { label: 'Connections', command: 'show-connections' }, { label: 'Database Modeling', command: 'show-modeling' },
    { label: 'Database Migration', command: 'show-migration' },
    { label: 'Agents', command: 'toggle-agents', check: true }, 'separator',
    { label: 'Diagnostics…', command: 'diagnostics' }, 'separator',
    { label: 'Word Wrap', command: 'word-wrap', check: true }, { label: 'Minimap', command: 'minimap', check: true },
    { label: 'Show Whitespace', command: 'show-whitespace', check: true }, 'separator',
    { label: 'Dark Theme', command: 'theme-dark', check: true }, { label: 'Light Theme', command: 'theme-light', check: true },
    { label: 'System Theme', command: 'theme-system', check: true },
  ] },
];
const storedArea = (): Area => {
  try { const area = localStorage.getItem(AREA_KEY); return area === 'modeling' || area === 'migration' ? area : 'connections'; } catch { return 'connections'; }
};

export default function App() {
  const { tabs, activeId } = useWorkspaceTabs();
  const workspaces = useWorkspaceActions();
  const active = tabs.find((tab) => tab.id === activeId) ?? null;
  const session = active ? workspaces.session(active.id) : undefined;
  const label = useMemo(() => active ? tabLabels(tabs).get(active.id) : undefined, [tabs, active]);
  const [area, setArea] = useState<Area>(storedArea);
  // The Agents panel mounts on first use and then stays mounted while hidden, so its conversations keep running.
  const [agents, setAgents] = useState<'never' | 'shown' | 'hidden'>('never');
  const { state: { plugins, status: loadStatus } } = useConnections();
  // Until the backend answered with the plugins and connections, and for at least the splash's minimum time, the app is
  // blurred and inert under the splash.
  const starting = useStarting(loadStatus === 'loading');
  useEffect(() => { try { localStorage.setItem(AREA_KEY, area); } catch { /* the area is only a convenience */ } }, [area]);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const editorSettings = useEditorSettings();
  // Ctrl/Cmd+, opens Settings from anywhere, as in other desktop editors.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === ',') { event.preventDefault(); setSettingsOpen(true); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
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
      key: () => modelKey ? `model:${modelKey}` : !workspace ? null : workspace.active.tool === 'console' ? `console:${workspace.active.id}`
        : queryDocument() ? `sql:${workspace.active.id}:${queryDocument()!.id}` : null,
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
  const commands = useMemo<Commands>(() => {
    const queryWorkspace = area === 'connections' && active?.tool === 'sql-editor' ? session : undefined;
    const openModel = area === 'modeling' ? model : undefined;
    const toggle = (key: 'wordWrap' | 'minimap' | 'showWhitespace') =>
      ({ enabled: true, checked: editorSettings[key], run: () => updateEditorSettings({ [key]: !editorSettings[key] }) });
    const theme = (preference: ThemePreference) =>
      ({ enabled: true, checked: editorSettings.theme === preference, run: () => updateEditorSettings({ theme: preference }) });
    return {
      'new-query': { enabled: Boolean(queryWorkspace), run: () => { queryWorkspace?.openDocument(); } },
      'save-model': { enabled: Boolean(openModel && isModelDirty(openModel)), run: () => {
        if (openModel) void modeling.actions.save(openModel.key).then(error => setNotice(error));
      } },
      diagnostics: { enabled: hasDiagnostics(), run: () => setDiagnosticsOpen(true) },
      settings: { enabled: true, run: () => setSettingsOpen(true) },
      'show-connections': { enabled: true, run: () => { setArea('connections'); workspaces.showManagement(); } },
      'show-modeling': { enabled: true, run: () => setArea('modeling') },
      'show-migration': { enabled: true, run: () => setArea('migration') },
      'toggle-agents': { enabled: true, checked: agents === 'shown', run: () => setAgents(agents === 'shown' ? 'hidden' : 'shown') },
      'word-wrap': toggle('wordWrap'), minimap: toggle('minimap'), 'show-whitespace': toggle('showWhitespace'),
      'theme-dark': theme('dark'), 'theme-light': theme('light'), 'theme-system': theme('system'),
    };
  }, [area, active, session, model, modeling.actions, workspaces, agents, editorSettings]);
  const showConnections = () => { if (area === 'connections') workspaces.showManagement(); else setArea('connections'); };

  return <>
  <div className={`app-frame${starting ? ' app-starting' : ''}`} inert={starting} aria-busy={starting}>
    <MenuBar menus={MENUS} commands={commands} />
    {notice && <div className="app-notice" role="alert"><span>{notice}</span>
      <button type="button" className="secondary-button" onClick={() => setNotice(null)}>Dismiss</button></div>}
    {diagnosticsOpen && <DiagnosticsDialog onClose={() => setDiagnosticsOpen(false)} />}
    {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}
    <div className="app-shell">
    <aside className="activity-rail" aria-label="Workspace">
      <div className="app-brand" role="img" aria-label="Endless Editor" title="Endless Editor"><InfinityIcon size={24} strokeWidth={2.25} aria-hidden="true" /></div>
      <div className="rail-divider" />
      <button type="button" className={`rail-action${area === 'connections' && !active ? ' active' : ''}`} aria-label="Connections" title="Connections"
        aria-pressed={area === 'connections' && !active} onClick={showConnections}><LayoutGrid size={19} aria-hidden="true" /></button>
      <button type="button" className={`rail-action${area === 'modeling' ? ' active' : ''}`} aria-label="Database Modeling" title="Database Modeling"
        aria-pressed={area === 'modeling'} onClick={() => setArea('modeling')}><ModelingIcon /></button>
      <button type="button" className={`rail-action${area === 'migration' ? ' active' : ''}`} aria-label="Database Migration" title="Database Migration"
        aria-pressed={area === 'migration'} onClick={() => setArea('migration')}><ArrowRightLeft size={19} aria-hidden="true" /></button>
      <button type="button" className={`rail-action${agents === 'shown' ? ' active' : ''}`} aria-label="Agents" title="Agents"
        aria-pressed={agents === 'shown'} aria-controls="agents-panel" onClick={() => setAgents(agents === 'shown' ? 'hidden' : 'shown')}><Bot size={19} /></button>
      <div className="rail-spacer" /><div className="user-mark" aria-hidden="true">EC</div>
    </aside>
    {area === 'migration' ? <section className="workspace-shell">
      <header className="window-bar">
        <div className="breadcrumbs"><span>WORKSPACE</span><b>/</b><strong>Migration</strong></div>
        <div className="window-meta"><ArrowRightLeft size={14} /><span>MIGRATION</span><i />MySQL · SQL Server</div>
      </header>
      <Suspense fallback={<p className="connections-loading" role="status">Loading Migration…</p>}><MigrationWorkspace /></Suspense>
    </section> : area === 'modeling' ? <section className="workspace-shell">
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
        <div className="window-meta"><Braces size={14} /><span>SQL</span><i />{active ? connectionEndpoint(active.connection) : 'Local development'}</div>
      </header>
      <WorkspaceTabs />
      {active && session
        ? <WorkspaceView key={active.id} tab={active} session={session} labelledBy={tabElementId(active.id)} />
        : <div className="workspace-panel" role="tabpanel" id={panelElementId(MANAGEMENT_TAB)} aria-labelledby={tabElementId(MANAGEMENT_TAB)}><ConnectionsHome /></div>}
    </section>}
    {agents !== 'never' && <AgentsPanel open={agents === 'shown'} current={current} onHide={() => setAgents('hidden')} />}
    </div>
  </div>
  <SplashScreen loading={starting} status="Connecting to the backend and loading connections…" />
  </>;
}

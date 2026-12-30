import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';
import {
  AGENT_PROVIDERS, chooseTab, closeTab, isWorking, mostUrgent, openTabs, reopenTab, useAgentPrefs,
  type AgentActivity, type AgentPrefs, type AgentProvider, type AgentStatus, type ModelList,
} from '../../assistant/agentTabs';
import type { AgentWorkspace } from '../../assistant/agentWorkspaces';
import { assistantClient } from '../../assistant/client';
import { providerLabels, type ProviderInfo } from '../../assistant/contract';
import { visibleText } from '../../assistant/visibleText';
import { useMenuDismiss } from '../../hooks/useMenuDismiss';
import { accounts, names } from './providers';
import { WorkspaceConversation } from './WorkspaceConversation';

const statusLabels: Record<AgentStatus, string> = {
  permission: 'Allow database access?', reading: 'Reading database',
  idle: 'Ready', starting: 'Starting', running: 'Working', review: 'Proposal to review', stopped: 'Stopped', failed: 'Needs attention',
};
/** What a conversation in another workspace is doing, for its row; one that is not listed here gets no row. */
const elsewhereLabels: Partial<Record<AgentStatus, string>> = {
  permission: 'Waiting for your permission', review: 'Proposal to review', failed: 'Needs attention', reading: 'Working', running: 'Working', starting: 'Working',
};
/** The provider's state in a word or two, for the tab header; the setup block explains it. */
const stateLabels: Partial<Record<ProviderInfo['state'], string>> = {
  ready: 'Ready', signed_out: 'Sign-in needed', unsupported_account: 'Sign-in needed', login_failed: 'Sign-in needed',
  claude_signed_out: 'Sign-in needed', missing_runtime: 'Not installed', claude_missing: 'Not installed', incompatible_runtime: 'Update needed', claude_incompatible: 'Update needed',
  quota_reached: 'Limit reached',
};
const WIDTH_KEY = 'endless.agents.width';
const MIN_WIDTH = 320;
const MAX_WIDTH = 900;
const clampWidth = (width: number) => Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(width)));
const storedWidth = () => { try { return clampWidth(Number(localStorage.getItem(WIDTH_KEY)) || 440); } catch { return 440; } };

/** What one provider's conversations do, by workspace key; an idle one, or a workspace without one, has no entry. */
type Activities = Readonly<Record<string, AgentActivity>>;
const hasActiveTurn = (activities: Activities) => Object.values(activities).some(activity => activity.active);

/**
 * The Agents panel beside the editor or model canvas, laid out like mStitch's Assistant: one tab per provider, and in it
 * one conversation per open workspace. The panel shows the conversations of the workspace shown beside it (`shown`, null
 * for none). The others stay mounted, also behind another provider tab and while the panel is hidden, so they keep running.
 */
export function AgentsPanel({ open, workspaces, shown, onHide }: {
  open: boolean; workspaces: readonly AgentWorkspace[]; shown: string | null; onHide: () => void;
}) {
  const [width, setWidth] = useState(storedWidth);
  useEffect(() => { try { localStorage.setItem(WIDTH_KEY, String(width)); } catch { /* the width is only a convenience */ } }, [width]);
  const providers = useProviders(open);
  const [activities, setActivities] = useState<Record<AgentProvider, Activities>>({ codex: {}, claude: {} });
  /** The same, for events that arrive before the panel has rendered it. */
  const reported = useRef(activities);
  const report = useCallback((id: AgentProvider, workspace: string, { status, active }: AgentActivity) => {
    const previous = reported.current;
    const { [workspace]: before, ...others } = previous[id];
    if ((before?.status ?? 'idle') === status && (before?.active ?? false) === active) return;
    reported.current = { ...previous, [id]: status === 'idle' && !active ? others : { ...others, [workspace]: { status, active } } };
    setActivities(reported.current);
  }, []);
  const [prefs, updatePrefs] = useAgentPrefs(useCallback((id: AgentProvider) => hasActiveTurn(reported.current[id]), []));
  const tabs = openTabs(prefs);
  const current = prefs.active && tabs.includes(prefs.active) ? prefs.active : tabs[0];
  const panelId = useId();
  const models = useModels(providers.list);

  return <aside id="agents-panel" className="agents-panel" aria-label="Agents" hidden={!open} style={{ width }}>
    <PanelResizer width={width} onChange={setWidth} />
    <div className="agents-body">
      <ProviderTabs open={open} shown={tabs} current={current} activities={activities} panelId={panelId} onHide={onHide}
        onChoose={id => updatePrefs(p => chooseTab(p, id))} onClose={id => updatePrefs(p => closeTab(p, id))} onReopen={id => updatePrefs(p => reopenTab(p, id))} />
      {providers.desktop === false ? <div className="agents-empty" data-agent-state="no-host">
        <p className="agent-strong">Local agents require the desktop app.</p>
        <p>They run Codex and Claude Code on your computer, which the browser version cannot start. Everything else in the editor works here as usual.</p>
      </div> : AGENT_PROVIDERS.filter(id => tabs.includes(id)).map(id => <ProviderPanel key={id} provider={id} open={open} hidden={id !== current} panelId={panelId}
        info={providers.list.find(item => item.id === id) ?? null} providers={providers} workspaces={workspaces} shown={shown} activities={activities[id]}
        prefs={prefs} updatePrefs={updatePrefs} models={models.lists[id]} loadModels={models.load} onActivity={report} />)}
    </div>
  </aside>;
}

interface PanelProps {
  provider: AgentProvider; open: boolean; hidden: boolean; panelId: string; info: ProviderInfo | null; providers: Providers;
  workspaces: readonly AgentWorkspace[]; shown: string | null; activities: Activities;
  prefs: AgentPrefs; updatePrefs: (change: (prefs: AgentPrefs) => AgentPrefs) => void;
  models: ModelList | undefined; loadModels: (id: AgentProvider) => void;
  onActivity: (id: AgentProvider, workspace: string, activity: AgentActivity) => void;
}

/** One provider's tab: header, setup while it is not ready, its busy conversations elsewhere, and the shown workspace's. */
function ProviderPanel({ provider, open, hidden, panelId, info, providers, workspaces, shown, activities, prefs, updatePrefs, models, loadModels, onActivity }: PanelProps) {
  const ready = info?.state === 'ready';
  const status = (shown !== null && activities[shown]?.status) || 'idle';
  return <div id={`${panelId}-${provider}-panel`} role="tabpanel" aria-labelledby={`${panelId}-${provider}`} className="agent-tab-panel" hidden={hidden}
    tabIndex={-1} data-agent-provider={provider}>
    <header className="agent-header">
      <span className="agent-name">{names[provider]}</span>
      <span className="agent-state" data-status={ready ? status : 'failed'} data-agent-status>
        {!info ? 'Checking…' : !ready ? stateLabels[info.state] ?? 'Unavailable' : statusLabels[status]}</span>
    </header>
    {!ready && <ProviderSetup provider={provider} info={info} providers={providers} />}
    <OtherConversations workspaces={workspaces.filter(workspace => workspace.key !== shown)} activities={activities} />
    {workspaces.map(workspace => <WorkspaceConversation key={workspace.key} provider={provider} workspace={workspace}
      active={open && !hidden && workspace.key === shown} turnActive={activities[workspace.key]?.active ?? false} ready={ready}
      prefs={prefs} updatePrefs={updatePrefs} models={models} loadModels={loadModels} onActivity={onActivity} />)}
    {!workspaces.some(workspace => workspace.key === shown) && <div className="agent-transcript agent-intro">
      <p>{`Open a query, a console or a model to work on it with ${names[provider]}.`}</p>
    </div>}
  </div>;
}

/** This provider's conversations in other workspaces that run or wait for the user; a row shows its workspace. */
function OtherConversations({ workspaces, activities }: { workspaces: readonly AgentWorkspace[]; activities: Activities }) {
  const rows = workspaces.flatMap(workspace => {
    const status = activities[workspace.key]?.status;
    const label = status && elsewhereLabels[status];
    return label ? [{ workspace, status, label }] : [];
  });
  if (!rows.length) return null;
  return <nav className="agent-others" aria-label="Other conversations">
    <h3>Other conversations</h3>
    <ul>{rows.map(({ workspace, status, label }) => <li key={workspace.key}>
      <button type="button" data-accent={workspace.accent ?? undefined} title={`Show ${visibleText(workspace.label)}`} onClick={event => {
        // The row goes away with the switch; keep keyboard focus in the panel.
        event.currentTarget.closest<HTMLElement>('[role="tabpanel"]')?.focus({ preventScroll: true });
        workspace.activate();
      }}>
        <span className="agent-other-name">{visibleText(workspace.label)}</span>
        <span className="agent-state" data-status={status}>{label}</span>
      </button>
    </li>)}</ul>
  </nav>;
}

interface TabProps {
  /** The panel is on screen. */
  open: boolean;
  shown: readonly AgentProvider[]; current: AgentProvider; activities: Record<AgentProvider, Activities>; panelId: string;
  onChoose: (id: AgentProvider) => void; onClose: (id: AgentProvider) => void; onReopen: (id: AgentProvider) => void; onHide: () => void;
}

/**
 * One tab per provider, like the editor tabs of VS Code: click or arrow keys switch, × or a middle click or Delete closes
 * (not the last one, nor one with a turn that has not ended), + reopens a closed one. A dot sums up the tab's conversations:
 * it shows the most urgent status.
 */
function ProviderTabs({ open, shown, current, activities, panelId, onChoose, onClose, onReopen, onHide }: TabProps) {
  const [menu, setMenu] = useState(false);
  const closed = AGENT_PROVIDERS.filter(id => !shown.includes(id));
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // Another window can reopen the last closed tab, which takes the + and its menu away.
  const usable = open && closed.length > 0;
  if (menu && !usable) setMenu(false);
  useMenuDismiss(menu && usable, trigger, list, () => setMenu(false));
  const strip = useRef<HTMLDivElement>(null);
  const closable = shown.length > 1;
  const canClose = (id: AgentProvider) => closable && !hasActiveTurn(activities[id]);
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = ({ ArrowLeft: -1, ArrowRight: 1, Home: -index, End: shown.length - 1 - index } as Record<string, number>)[event.key];
    if (step !== undefined) {
      event.preventDefault();
      const next = shown[(index + step + shown.length) % shown.length];
      strip.current?.querySelector<HTMLButtonElement>(`[data-agent-tab="${next}"]`)?.focus();
      onChoose(next);
    } else if (event.key === 'Delete' && canClose(shown[index])) {
      event.preventDefault();
      onClose(shown[index]);
    }
  };
  return <div ref={strip} className="agent-strip">
    <div role="tablist" aria-label="Agent provider" className="agent-tabs">
      {shown.map((id, index) => {
        const selected = id === current;
        const status = mostUrgent(Object.values(activities[id]).map(activity => activity.status));
        return <div key={id} className={`agent-tab${selected ? ' active' : ''}`}
          onAuxClick={event => { if (event.button === 1 && canClose(id)) { event.preventDefault(); onClose(id); } }}>
          <button type="button" role="tab" id={`${panelId}-${id}`} aria-selected={selected} aria-controls={`${panelId}-${id}-panel`}
            tabIndex={selected ? 0 : -1} data-agent-tab={id} title={`${names[id]} — ${statusLabels[status]}`}
            onClick={() => onChoose(id)} onKeyDown={event => move(event, index)}>
            <span className="agent-tab-label">{names[id]}</span>
            {status !== 'idle' && <span className="agent-dot" data-status={status} data-busy={isWorking(status) || undefined} aria-hidden="true" />}
            <span className="sr-only">{statusLabels[status]}</span>
          </button>
          {closable && <button type="button" className="agent-tab-close" tabIndex={-1} aria-label={`Close the ${names[id]} tab`} aria-disabled={!canClose(id)}
            title={canClose(id) ? `Close the ${names[id]} tab and end its conversations (reopen it with +)` : `Stop ${names[id]} in every conversation, or let it finish, before closing its tab.`}
            onClick={() => { if (canClose(id)) onClose(id); }}><X size={13} /></button>}
        </div>;
      })}
    </div>
    {closed.length > 0 && <div className="agent-open-menu">
      <button ref={trigger} type="button" className="icon-button" aria-label="Open an agent tab" title="Open an agent tab" aria-haspopup="menu" aria-expanded={menu}
        onClick={() => setMenu(value => !value)}>+</button>
      {menu && <div ref={list} role="menu" aria-label="Closed agent tabs" className="menu-list">
        {closed.map(id => <button key={id} type="button" role="menuitem" className="menu-item"
          onClick={() => { setMenu(false); onReopen(id); }}>
          <span className="menu-label">{names[id]}</span></button>)}
      </div>}
    </div>}
    <button type="button" className="icon-button agent-hide" aria-label="Hide Agents panel" title="Hide (conversations keep running)" onClick={onHide}><X size={15} /></button>
  </div>;
}

/** Each provider's models for the picker, asked once when it is ready ("Retry" in the picker asks again). */
function useModels(list: ProviderInfo[]) {
  const [lists, setLists] = useState<Partial<Record<AgentProvider, ModelList>>>({});
  const load = useCallback(async (id: AgentProvider) => {
    setLists(previous => ({ ...previous, [id]: 'loading' }));
    try {
      const models = await assistantClient.models(id);
      setLists(previous => ({ ...previous, [id]: models.length ? models : 'failed' }));
    } catch {
      setLists(previous => ({ ...previous, [id]: 'failed' }));
    }
  }, []);
  const readyIds = list.filter(item => item.state === 'ready').map(item => item.id).join(',');
  useEffect(() => {
    for (const id of AGENT_PROVIDERS) if (readyIds.split(',').includes(id) && lists[id] === undefined) void load(id);
  }, [readyIds, lists, load]);
  return { lists, load };
}

interface Providers {
  list: ProviderInfo[]; desktop: boolean | null; login: AgentProvider | null; signIn: (id: AgentProvider) => void; recheck: () => void; error: string;
}
const signedOut: ReadonlySet<ProviderInfo['state']> = new Set(['signed_out', 'unsupported_account', 'claude_signed_out']);

/** Provider availability, checked when the panel opens and while a sign-in is pending. */
function useProviders(open: boolean): Providers {
  const [status, setStatus] = useState<{ list: ProviderInfo[]; desktop: boolean | null }>({ list: [], desktop: null });
  const [refresh, setRefresh] = useState(0);
  const [login, setLogin] = useState<AgentProvider | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const next = await assistantClient.availability();
        if (!active) return;
        setStatus({ list: next.providers, desktop: next.message === null });
        const state = next.providers.find(p => p.id === login)?.state;
        if (state && signedOut.has(state)) timer = setTimeout(() => void check(), 2000);
        else setLogin(null);
      } catch {
        if (active) { setStatus({ list: [], desktop: true }); setError('Could not reach the local assistant helper. Check the desktop Python runtime.'); setLogin(null); }
      }
    };
    void check();
    return () => { active = false; clearTimeout(timer); };
  }, [open, refresh, login]);
  const signIn = (id: AgentProvider) => {
    setError('');
    assistantClient.request('signIn', { provider: id }).then(() => setLogin(id),
      () => setError(`Could not open the ${accounts[id]} sign-in page. Try signing in again.`));
  };
  return { ...status, login, signIn, recheck: () => { setError(''); setRefresh(n => n + 1); }, error };
}

/** Why a provider is not ready, and what the user can do: sign in, install or update, and check again. */
function ProviderSetup({ provider, info, providers }: { provider: AgentProvider; info: ProviderInfo | null; providers: Providers }) {
  const state = info?.state;
  const canSignIn = !!state && (signedOut.has(state) || (provider === 'codex' && state === 'login_failed'));
  const pending = providers.login === provider;
  return <section className="agents-setup" aria-label={`${names[provider]} setup`} data-agent-setup>
    <p>{providers.error || (state ? providerLabels[state] : 'Checking local agents…')}</p>
    <div className="agent-openers">
      {canSignIn && <button type="button" className="run-button" onClick={() => providers.signIn(provider)}>
        {pending ? `Reopen ${accounts[provider]} sign-in` : `Sign in with ${accounts[provider]}`}</button>}
      {(state || providers.error) && <button type="button" className="secondary-button" onClick={providers.recheck}>Check again</button>}
    </div>
    {canSignIn && <p className="agent-note">Uses your own {accounts[provider]} account and subscription; no API key is needed.</p>}
    {pending && <p role="status" className="agent-note">Complete sign-in in your browser.</p>}
  </section>;
}

/** The panel's left edge: drag it, or focus it and use the arrow keys. */
function PanelResizer({ width, onChange }: { width: number; onChange: (width: number) => void }) {
  const start = useRef<{ x: number; width: number } | null>(null);
  return <div className="navigator-resizer" role="separator" aria-orientation="vertical" aria-label="Agents panel width" tabIndex={0}
    aria-valuenow={width} aria-valuemin={MIN_WIDTH} aria-valuemax={MAX_WIDTH}
    onPointerDown={event => { event.preventDefault(); start.current = { x: event.clientX, width }; event.currentTarget.setPointerCapture(event.pointerId); }}
    onPointerMove={event => { if (start.current) onChange(clampWidth(start.current.width - (event.clientX - start.current.x))); }}
    onPointerUp={event => { start.current = null; event.currentTarget.releasePointerCapture(event.pointerId); }}
    onKeyDown={event => {
      const step = event.shiftKey ? 80 : 20;
      if (event.key === 'ArrowLeft') onChange(clampWidth(width + step));
      else if (event.key === 'ArrowRight') onChange(clampWidth(width - step));
      else return;
      event.preventDefault();
    }} />;
}

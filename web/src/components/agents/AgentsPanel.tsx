import { lazy, Suspense, useCallback, useEffect, useReducer, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';
import { agentTabsReducer, initialAgentTabs, MAX_AGENT_TABS, type AgentProvider, type AgentStatus, type AgentTab } from '../../assistant/agentTabs';
import { assistantClient } from '../../assistant/client';
import { providerLabels, type ProviderInfo } from '../../assistant/contract';
import type { AgentTarget } from '../../assistant/targets';
import { CodexTab } from './CodexTab';

const ClaudeTerminalTab = lazy(() => import('../ClaudeTerminalTab'));
const names: Record<AgentProvider, string> = { codex: 'Codex', claude: 'Claude Code' };
const statusLabels: Record<AgentStatus, string> = {
  idle: 'Ready', starting: 'Starting', running: 'Working', review: 'Proposal to review', stopped: 'Stopped', failed: 'Needs attention', closed: 'Document closed',
};
const WIDTH_KEY = 'endless.agents.width';
const MIN_WIDTH = 320;
const MAX_WIDTH = 900;
const clampWidth = (width: number) => Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(width)));
const storedWidth = () => { try { return clampWidth(Number(localStorage.getItem(WIDTH_KEY)) || 440); } catch { return 440; } };

/** The document an agent would work on if opened now: the shown query, console or model. */
export interface CurrentTarget {
  /** A short name of the shown target, or null when there is none; must be stable between changes. */
  describe(): string | null;
  /** Binds a new target to the shown document. */
  resolve(): AgentTarget | null;
  subscribe(listener: () => void): () => void;
}

/**
 * The Agents panel beside the editor or model canvas. Each tab is one provider conversation bound to the document it
 * was opened on; every tab stays mounted while another is shown, and while the panel is hidden, so conversations and
 * terminals keep running. Switching documents or workspaces never rebinds an open tab.
 */
export function AgentsPanel({ open, current, onHide }: { open: boolean; current: CurrentTarget; onHide: () => void }) {
  const [state, dispatch] = useReducer(agentTabsReducer, initialAgentTabs);
  const [width, setWidth] = useState(storedWidth);
  useEffect(() => { try { localStorage.setItem(WIDTH_KEY, String(width)); } catch { /* the width is only a convenience */ } }, [width]);
  const providers = useProviders(open);
  const shown = useSyncExternalStore(current.subscribe, current.describe);

  const openTab = (provider: AgentProvider) => {
    const target = current.resolve();
    if (target) dispatch({ type: 'TAB_OPENED', tab: { id: crypto.randomUUID(), provider, target } });
  };
  // One stable status callback per tab, so a tab's status effect runs only when its status changes.
  const handlers = useRef(new Map<string, (status: AgentStatus) => void>());
  const statusOf = useCallback((id: string) => {
    let handler = handlers.current.get(id);
    if (!handler) handlers.current.set(id, handler = status => dispatch({ type: 'STATUS_CHANGED', id, status }));
    return handler;
  }, []);
  const ready = (provider: AgentProvider) => providers.list.find(item => item.id === provider)?.state === 'ready';
  const full = state.tabs.length >= MAX_AGENT_TABS;

  return <aside id="agents-panel" className="agents-panel" aria-label="Agents" hidden={!open} style={{ width }}>
    <PanelResizer width={width} onChange={setWidth} />
    <div className="agents-body">
      <header className="agents-header">
        <h2>Agents</h2>
        <button type="button" className="icon-button" aria-label="Hide Agents panel" title="Hide (conversations keep running)" onClick={onHide}><X size={15} /></button>
      </header>
      <ProviderSetup providers={providers} />
      <section className="agents-open" aria-label="Open an agent">
        <p>{shown ? <>Open an agent on <strong>{shown}</strong></> : 'Open a query, a console or a model to work on it with an agent.'}</p>
        <div className="agent-actions">
          {(['codex', 'claude'] as const).map(provider => <button key={provider} type="button" className="secondary-button"
            disabled={!shown || !ready(provider) || full} onClick={() => openTab(provider)}
            title={full ? `Close a tab first; at most ${MAX_AGENT_TABS} agents can be open.` : !ready(provider) ? `${names[provider]} is not ready.` : undefined}>
            Open {names[provider]}</button>)}
        </div>
      </section>
      {state.tabs.length > 0 && <AgentTabStrip tabs={state.tabs} activeId={state.activeId}
        onActivate={id => dispatch({ type: 'TAB_ACTIVATED', id })} onClose={id => { handlers.current.delete(id); dispatch({ type: 'TAB_CLOSED', id }); }} />}
      {state.tabs.map(tab => <div key={tab.id} id={`agent-panel-${tab.id}`} role="tabpanel" aria-labelledby={`agent-tab-${tab.id}`}
        className="agent-tab-panel" hidden={tab.id !== state.activeId}>
        <p className="agent-target"><strong>{tab.target.title}</strong> · {tab.target.shares}</p>
        {tab.target.sample && <SampleToggle target={tab.target} />}
        {tab.provider === 'codex' ? <CodexTab target={tab.target} onStatus={statusOf(tab.id)} />
          : <Suspense fallback={<p role="status">Opening terminal…</p>}><ClaudeTerminalTab target={tab.target} onStatus={statusOf(tab.id)} /></Suspense>}
      </div>)}
    </div>
  </aside>;
}

const tabLabel = (tab: AgentTab) => `${names[tab.provider]} · ${tab.target.title}`;

function AgentTabStrip({ tabs, activeId, onActivate, onClose }: { tabs: AgentTab[]; activeId: string | null; onActivate: (id: string) => void; onClose: (id: string) => void }) {
  const strip = useRef<HTMLDivElement>(null);
  const move = (event: KeyboardEvent, index: number) => {
    const next = event.key === 'ArrowRight' ? index + 1 : event.key === 'ArrowLeft' ? index - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    const tab = tabs[(next + tabs.length) % tabs.length];
    onActivate(tab.id);
    strip.current?.querySelector<HTMLElement>(`#agent-tab-${CSS.escape(tab.id)}`)?.focus();
  };
  return <div ref={strip} role="tablist" aria-label="Agent conversations" className="agent-tabs">
    {tabs.map((tab, index) => <div key={tab.id} className={`agent-tab${tab.id === activeId ? ' active' : ''}`}>
      <button type="button" role="tab" id={`agent-tab-${tab.id}`} aria-selected={tab.id === activeId} aria-controls={`agent-panel-${tab.id}`}
        tabIndex={tab.id === activeId ? 0 : -1} onClick={() => onActivate(tab.id)} onKeyDown={event => move(event, index)}>
        <span>{tabLabel(tab)}</span><small data-status={tab.status}>{statusLabels[tab.status]}</small>
      </button>
      <button type="button" className="icon-button" aria-label={`Close ${tabLabel(tab)}`} title="Close and end this agent" onClick={() => onClose(tab.id)}><X size={13} /></button>
    </div>)}
  </div>;
}

function SampleToggle({ target }: { target: AgentTarget }) {
  const [sample, setSample] = useState(() => target.sample?.get() ?? false);
  return <label className="agent-sample"><input type="checkbox" checked={sample}
    onChange={event => { target.sample?.set(event.target.checked); setSample(event.target.checked); }} />
    Also share up to 5 rows of the last result</label>;
}

interface Providers { list: ProviderInfo[]; message: string | null; login: boolean; signIn: () => void; recheck: () => void; error: string }

/** Provider availability, checked when the panel opens and while a ChatGPT sign-in is pending. */
function useProviders(open: boolean): Providers {
  const [status, setStatus] = useState<{ list: ProviderInfo[]; message: string | null }>({ list: [], message: null });
  const [refresh, setRefresh] = useState(0);
  const [login, setLogin] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const next = await assistantClient.availability();
        if (!active) return;
        setStatus({ list: next.providers, message: next.message });
        const state = next.providers.find(p => p.id === 'codex')?.state;
        if (login && (state === 'signed_out' || state === 'unsupported_account')) timer = setTimeout(() => void check(), 2000);
        else setLogin(false);
      } catch {
        if (active) { setStatus({ list: [], message: 'Could not reach the local assistant helper. Check the desktop Python runtime.' }); setLogin(false); }
      }
    };
    void check();
    return () => { active = false; clearTimeout(timer); };
  }, [open, refresh, login]);
  const signIn = () => {
    setError('');
    assistantClient.request('signIn', { provider: 'codex' }).then(() => setLogin(true),
      () => setError('Could not open the ChatGPT sign-in page. Try signing in again.'));
  };
  return { ...status, login, signIn, recheck: () => setRefresh(n => n + 1), error };
}

function ProviderSetup({ providers }: { providers: Providers }) {
  const codex = providers.list.find(item => item.id === 'codex')?.state;
  const visible = providers.list.filter(item => item.id !== 'fixture');
  return <section className="agents-setup" aria-label="Agent setup">
    {visible.length ? <dl className="model-inspector-facts">{visible.map(provider =>
      <div key={provider.id}><dt>{names[provider.id as AgentProvider]}</dt><dd>{providerLabels[provider.state]}</dd></div>)}</dl>
      : <p role="status">{providers.message ?? 'Checking local agents…'}</p>}
    <div className="agent-actions">
      {(codex === 'signed_out' || codex === 'unsupported_account' || codex === 'login_failed') && <button type="button" className="secondary-button"
        onClick={providers.signIn}>{providers.login ? 'Reopen ChatGPT sign-in' : 'Sign in with ChatGPT'}</button>}
      {visible.some(item => item.state !== 'ready') && <button type="button" className="secondary-button" onClick={providers.recheck}>Check again</button>}
    </div>
    {providers.login && <p role="status">Complete sign-in in your browser.</p>}
    {providers.error && <p role="alert">{providers.error}</p>}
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

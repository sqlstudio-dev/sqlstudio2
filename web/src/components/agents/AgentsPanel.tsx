import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';
import {
  AGENT_PROVIDERS, chooseModel, chooseTab, closeTab, effectiveChoice, openTabs, reopenTab, useAgentPrefs,
  type AgentPrefs, type AgentProvider, type AgentStatus, type ModelList,
} from '../../assistant/agentTabs';
import { assistantClient } from '../../assistant/client';
import { providerLabels, type ProviderInfo } from '../../assistant/contract';
import type { AgentTarget } from '../../assistant/targets';
import type { TargetKind } from '../../assistant/tools';
import { ChatConversation } from './ChatConversation';
import { Composer } from './Composer';
import { MESSAGE_CHARS, type SharedComposer } from './composerShared';

const names: Record<AgentProvider, string> = { codex: 'Codex', claude: 'Claude Code' };
const accounts: Record<AgentProvider, string> = { codex: 'ChatGPT', claude: 'Claude' };
const statusLabels: Record<AgentStatus, string> = {
  permission: 'Allow database access?', reading: 'Reading database',
  idle: 'Ready', starting: 'Starting', running: 'Working', review: 'Proposal to review', stopped: 'Stopped', failed: 'Needs attention', closed: 'Document closed',
};
/** The provider's state in a word or two, for the tab header; the setup block explains it. */
const stateLabels: Partial<Record<ProviderInfo['state'], string>> = {
  ready: 'Ready', signed_out: 'Sign-in needed', unsupported_account: 'Sign-in needed', login_failed: 'Sign-in needed',
  claude_signed_out: 'Sign-in needed', missing_runtime: 'Not installed', claude_missing: 'Not installed', incompatible_runtime: 'Update needed', claude_incompatible: 'Update needed',
  quota_reached: 'Limit reached',
};
const busyStatuses: ReadonlySet<AgentStatus> = new Set(['starting', 'running']);
const WIDTH_KEY = 'endless.agents.width';
const MIN_WIDTH = 320;
const MAX_WIDTH = 900;
const clampWidth = (width: number) => Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(width)));
const storedWidth = () => { try { return clampWidth(Number(localStorage.getItem(WIDTH_KEY)) || 440); } catch { return 440; } };

/** The document an agent would work on if a conversation started now: the shown query, console or model. */
export interface CurrentTarget {
  /** A short name of the shown target, or null when there is none; must be stable between changes. */
  describe(): string | null;
  /** Identifies the shown target (`kind:…`), or null; a conversation about another key is about another document. */
  key(): string | null;
  /** Binds a new target to the shown document. */
  resolve(): AgentTarget | null;
  subscribe(listener: () => void): () => void;
}

const kindOf = (key: string | null): TargetKind | null => {
  const kind = key?.split(':')[0];
  return kind === 'sql' || kind === 'console' || kind === 'model' ? kind : null;
};

/**
 * The Agents panel beside the editor or model canvas, laid out like mStitch's Assistant: one tab per provider, each with
 * its own conversation bound to the document it started on. Both tabs stay mounted while the other is shown, and while
 * the panel is hidden, so their conversations keep running.
 */
export function AgentsPanel({ open, current, onHide }: { open: boolean; current: CurrentTarget; onHide: () => void }) {
  const [width, setWidth] = useState(storedWidth);
  useEffect(() => { try { localStorage.setItem(WIDTH_KEY, String(width)); } catch { /* the width is only a convenience */ } }, [width]);
  const providers = useProviders(open);
  const [prefs, updatePrefs] = useAgentPrefs();
  const shown = openTabs(prefs);
  const active = prefs.active && shown.includes(prefs.active) ? prefs.active : shown[0];
  const panelId = useId();
  const [statuses, setStatuses] = useState<Record<AgentProvider, AgentStatus>>({ codex: 'idle', claude: 'idle' });
  const statusOf = useCallback((id: AgentProvider, status: AgentStatus) => setStatuses(previous => previous[id] === status ? previous : { ...previous, [id]: status }), []);
  const ready = (id: AgentProvider) => providers.list.find(item => item.id === id)?.state === 'ready';
  const models = useModels(providers.list);

  return <aside id="agents-panel" className="agents-panel" aria-label="Agents" hidden={!open} style={{ width }}>
    <PanelResizer width={width} onChange={setWidth} />
    <div className="agents-body">
      <ProviderTabs shown={shown} current={active} statuses={statuses} panelId={panelId} onHide={onHide}
        onChoose={id => updatePrefs(p => chooseTab(p, id))} onClose={id => updatePrefs(p => closeTab(p, id))} onReopen={id => updatePrefs(p => reopenTab(p, id))} />
      {providers.desktop === false ? <div className="agents-empty" data-agent-state="no-host">
        <p className="agent-strong">Local agents require the desktop app.</p>
        <p>They run Codex and Claude Code on your computer, which the browser version cannot start. Everything else in the editor works here as usual.</p>
      </div> : AGENT_PROVIDERS.filter(id => shown.includes(id)).map(id => <ProviderPanel key={id} provider={id} hidden={id !== active} panelId={panelId}
        info={providers.list.find(item => item.id === id) ?? null} providers={providers} ready={ready(id)} current={current} prefs={prefs}
        updatePrefs={updatePrefs} models={models.lists[id]} loadModels={() => models.load(id)} onStatus={statusOf} />)}
    </div>
  </aside>;
}

interface Conversation { id: string; target: AgentTarget; key: string | null; first?: string }

interface PanelProps {
  provider: AgentProvider; hidden: boolean; panelId: string; info: ProviderInfo | null; providers: Providers; ready: boolean;
  current: CurrentTarget; prefs: AgentPrefs; updatePrefs: (change: (prefs: AgentPrefs) => AgentPrefs) => void;
  models: ModelList | undefined; loadModels: () => void; onStatus: (id: AgentProvider, status: AgentStatus) => void;
}

/** One provider's tab: header, setup while it is not ready, the conversation and the composer. */
function ProviderPanel({ provider, hidden, panelId, info, providers, ready, current, prefs, updatePrefs, models, loadModels, onStatus }: PanelProps) {
  const name = names[provider];
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [text, setText] = useState('');
  const [status, setStatus] = useState<AgentStatus>('idle');
  const [problem, setProblem] = useState('');
  const inputId = useId();
  const shownKey = useSyncExternalStore(current.subscribe, current.key);
  const shownTitle = useSyncExternalStore(current.subscribe, current.describe);
  const report = useCallback((next: AgentStatus) => setStatus(next), []);
  const shownStatus: AgentStatus = conversation ? status : 'idle';
  useEffect(() => { onStatus(provider, shownStatus); }, [onStatus, provider, shownStatus]);

  const choice = effectiveChoice(models, prefs.choices[provider]);
  // Reply SQL goes to the query its SQL Editor shows, whichever that is; the console takes only its own.
  const replySql = conversation?.target.replySql;
  const replyActive = !!conversation && (replySql?.kind === 'append-query'
    ? !!shownKey?.startsWith(`sql:${conversation.target.binding.target.workspace}:`) : shownKey === conversation.key);
  const elsewhere = !!conversation && status !== 'closed' && shownKey !== null && shownKey !== conversation.key;
  const begin = (first?: string) => {
    const target = current.resolve();
    if (!target) { setProblem('Open a query, a console or a model first.'); return false; }
    setProblem('');
    setStatus('starting');
    setConversation({ id: crypto.randomUUID(), target, key: current.key(), first });
    return true;
  };
  const newConversation = () => { setConversation(null); setProblem(''); };
  const busy = busyStatuses.has(shownStatus);

  const notes = <>
    {elsewhere && conversation && <div className="agent-elsewhere" role="note">
      This conversation is about “{conversation.target.title}”. Switch back to it, or start a new conversation about “{shownTitle}”.
      {conversation.target.goTo && <button type="button" className="secondary-button" onClick={conversation.target.goTo.activate}>
        Go to {conversation.target.goTo.title}
      </button>}
    </div>}
    {problem && <div className="agent-problem" role="alert">{problem}</div>}
  </>;
  const shared: SharedComposer = {
    text, setText, notes,
    props: {
      inputId, maxLength: MESSAGE_CHARS * 2, providerName: name, kind: kindOf(conversation?.key ?? shownKey), ready,
      models, model: choice.model, effort: choice.effort,
      onChooseModel: (model, effort) => updatePrefs(p => chooseModel(p, provider, { model, ...(effort && { effort }) })),
      onChooseEffort: effort => updatePrefs(p => chooseModel(p, provider, { ...p.choices[provider], ...(choice.model && { model: choice.model.id }), effort })),
      onRetryModels: loadModels,
      autoApprove: prefs.autoApprove, onAutoApprove: on => updatePrefs(p => ({ ...p, autoApprove: on })),
      onNewConversation: conversation && !busy ? newConversation : null,
      onSnippet: snippet => setText(previous => previous.trim() ? `${previous.trimEnd()} ${snippet}` : snippet),
    },
  };

  const header = <header className="agent-header">
    <div className="agent-heading">
      <span className="agent-name">{name}</span>
      <span className="agent-state" data-status={ready ? shownStatus : 'failed'} data-agent-status>
        {!info ? 'Checking…' : !ready ? stateLabels[info.state] ?? 'Unavailable' : statusLabels[shownStatus]}</span>
      <button type="button" className="secondary-button agent-new" disabled={!conversation || busy} onClick={newConversation}>New conversation</button>
    </div>
    {conversation && <p className="agent-target" title={conversation.target.shares}><strong>{conversation.target.title}</strong> · {conversation.target.shares}</p>}
    {conversation?.target.sample && <SampleToggle target={conversation.target} />}
  </header>;

  return <div id={`${panelId}-${provider}-panel`} role="tabpanel" aria-labelledby={`${panelId}-${provider}`} className="agent-tab-panel" hidden={hidden}
    data-agent-provider={provider}>
    {header}
    {!ready && <ProviderSetup provider={provider} info={info} providers={providers} />}
    {conversation
      ? <ChatConversation key={conversation.id} provider={provider} target={conversation.target} first={conversation.first} choice={choice.send}
        autoApprove={prefs.autoApprove} elsewhere={elsewhere} replyActive={replyActive} composer={shared} onStatus={report} />
      : <EmptyConversation provider={provider} title={shownTitle} ready={ready} shared={shared} onStart={begin} />}
  </div>;
}

/** A tab without a conversation: what the agent does with the shown document, and a composer that starts one. */
function EmptyConversation({ provider, title, ready, shared, onStart }: {
  provider: AgentProvider; title: string | null; ready: boolean; shared: SharedComposer; onStart: (first?: string) => boolean;
}) {
  const { text, setText } = shared;
  const tooLong = [...text].length > MESSAGE_CHARS;
  const canSend = ready && !!title && !tooLong && !!text.trim();
  const submit = () => {
    if (canSend && onStart(text.trim())) setText('');
  };
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); }
  };
  return <>
    <div className="agent-transcript agent-intro">
      <p>{title ? <>Ask about <strong>{title}</strong>, for example: “Explain this query”, “Add an index for the slow join”, “Add a table for invoices”.</>
        : `Open a query, a console or a model to work on it with ${names[provider]}.`}</p>
      <p>Your messages, and the details {names[provider]} reads from the document to answer, are sent to {names[provider]} with your own {accounts[provider]} account.
        {' '}{shared.props.kind !== 'model' && 'Database reads need your permission, even with Auto on. '}Auto applies document proposals without asking.</p>
    </div>
    {shared.notes}
    <Composer {...shared.props} text={text} onText={setText} onKeyDown={keys} onSubmit={submit} onStop={() => undefined}
      running={false} stopping={false} canSend={canSend} tooLong={tooLong} status="" />
  </>;
}

interface TabProps {
  shown: readonly AgentProvider[]; current: AgentProvider; statuses: Record<AgentProvider, AgentStatus>; panelId: string;
  onChoose: (id: AgentProvider) => void; onClose: (id: AgentProvider) => void; onReopen: (id: AgentProvider) => void; onHide: () => void;
}

/**
 * One tab per provider, like the editor tabs of VS Code: click or arrow keys switch, × or a middle click or Delete closes
 * (not the last one, nor one that is working), + reopens a closed one. A dot shows a tab that is working or has a
 * proposal to review.
 */
function ProviderTabs({ shown, current, statuses, panelId, onChoose, onClose, onReopen, onHide }: TabProps) {
  const [menu, setMenu] = useState(false);
  const closed = AGENT_PROVIDERS.filter(id => !shown.includes(id));
  const strip = useRef<HTMLDivElement>(null);
  const closable = shown.length > 1;
  const canClose = (id: AgentProvider) => closable && !busyStatuses.has(statuses[id]);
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
        const status = statuses[id];
        return <div key={id} className={`agent-tab${selected ? ' active' : ''}`}
          onAuxClick={event => { if (event.button === 1 && canClose(id)) { event.preventDefault(); onClose(id); } }}>
          <button type="button" role="tab" id={`${panelId}-${id}`} aria-selected={selected} aria-controls={`${panelId}-${id}-panel`}
            tabIndex={selected ? 0 : -1} data-agent-tab={id} title={`${names[id]} — ${statusLabels[status]}`}
            onClick={() => onChoose(id)} onKeyDown={event => move(event, index)}>
            <span className="agent-tab-label">{names[id]}</span>
            {status !== 'idle' && <span className="agent-dot" data-status={status} data-busy={busyStatuses.has(status) || undefined} aria-hidden="true" />}
            <span className="sr-only">{statusLabels[status]}</span>
          </button>
          {closable && <button type="button" className="agent-tab-close" tabIndex={-1} aria-label={`Close the ${names[id]} tab`} aria-disabled={!canClose(id)}
            title={canClose(id) ? `Close the ${names[id]} tab and end its conversation (reopen it with +)` : `Wait for ${names[id]} to finish, or stop it, before closing its tab.`}
            onClick={() => { if (canClose(id)) onClose(id); }}><X size={13} /></button>}
        </div>;
      })}
    </div>
    {closed.length > 0 && <div className="agent-open-menu" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMenu(false); }}>
      <button type="button" className="icon-button" aria-label="Open an agent tab" title="Open an agent tab" aria-haspopup="menu" aria-expanded={menu}
        onClick={() => setMenu(value => !value)}
        onKeyDown={event => { if (event.key === 'Escape' && menu) { event.preventDefault(); event.stopPropagation(); setMenu(false); } }}>+</button>
      {menu && <div role="menu" aria-label="Closed agent tabs" className="menu-list">
        {closed.map(id => <button key={id} type="button" role="menuitem" className="menu-item"
          onClick={() => { setMenu(false); onReopen(id); }}
          onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setMenu(false); } }}>
          <span className="menu-label">{names[id]}</span></button>)}
      </div>}
    </div>}
    <button type="button" className="icon-button agent-hide" aria-label="Hide Agents panel" title="Hide (conversations keep running)" onClick={onHide}><X size={15} /></button>
  </div>;
}

function SampleToggle({ target }: { target: AgentTarget }) {
  const [sample, setSample] = useState(() => target.sample?.get() ?? false);
  return <label className="agent-sample"><input type="checkbox" checked={sample}
    onChange={event => { target.sample?.set(event.target.checked); setSample(event.target.checked); }} />
    Also share up to 5 rows of the last result</label>;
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

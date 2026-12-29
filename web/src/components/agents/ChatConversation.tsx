import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { RotateCw } from 'lucide-react';
import type { AgentActivity, AgentProvider, AgentStatus } from '../../assistant/agentTabs';
import type { AgentWorkspace } from '../../assistant/agentWorkspaces';
import { assistantClient, type BoundSession } from '../../assistant/client';
import { providerLabels, type ModelChoice } from '../../assistant/contract';
import { appendReply, type ReplyTail } from '../../assistant/reply';
import type { AgentTarget } from '../../assistant/targets';
import { isDatabaseTool, proposalSql, type ProposalChange, type ProposalTool } from '../../assistant/tools';
import { useAgentTarget } from '../../assistant/useAgentTarget';
import { useDatabaseTools, type DatabaseRecord } from '../../assistant/useDatabaseTools';
import { visibleText } from '../../assistant/visibleText';
import { CodeBlock } from '../CodeBlock';
import { ProposalReview } from '../ProposalReview';
import { AgentReply, Statement } from './AgentReply';
import { Composer, type ComposerProps } from './Composer';
import { MESSAGE_CHARS, type SharedComposer } from './composerShared';
import { names } from './providers';

/** What went wrong, in the user's terms; the helper reports only these codes, never provider output. */
const messagesFor = (name: string): Record<string, string> => ({
  ...providerLabels,
  provider_exited: `${name} stopped. Send again to start a new conversation.`,
  claude_exited: `${name} stopped. Send again to start a new conversation.`,
  provider_failed: `${name} could not complete this request. Check the connection and send again.`,
  provider_timeout: `${name} timed out. Check the connection and send again.`,
  session_limit: 'Too many agent conversations are open. End one with “New conversation” in its workspace, or close its workspace tab, then send again.',
  bad_model: `${name} does not offer that model to your account. Choose another one.`,
  quota_reached: 'Subscription limit reached. Retry after your limit resets.',
  signed_out: `${name} refused the request for this account. Sign in again, then send again.`,
  unsafe_configuration: `${name} offered tools the editor does not allow, so the conversation was stopped.`,
  claude_signed_out: 'Claude Code is not signed in. Sign in with your Claude account and send again.',
  claude_billing: 'Claude could not use your subscription. Check your plan with Claude.',
  claude_overloaded: 'Claude is overloaded. Try again in a moment.',
  claude_max_turns: 'The answer took too many steps and was stopped.',
});

/** The database and row limit a database call ran with, as part of its one-line description. */
const scope = (read: Pick<DatabaseRecord, 'database' | 'maxRows'>) =>
  `${read.database ? ` · ${visibleText(read.database)}` : ''}${read.maxRows === null ? '' : ` · max_rows ${read.maxRows}`}`;

/** Anything but idle is an active turn: the user can stop it, and until it ends the conversation stays. */
type Phase = 'idle' | 'starting' | 'running' | 'stopping';
/** A message and the query it is about: the one shown when it was sent (SQL Editor only). */
export interface Message { text: string; query: string | null }
/** One exchange as shown: what the user asked, the agent's streamed reply, and how the turn ended. */
interface Turn {
  id: number; prompt: string;
  /** The query the turn is about: the one shown when it was sent (SQL Editor only). */
  query: string | null;
  answer: ReplyTail; status: 'running' | 'completed' | 'cancelled' | 'failed'; error?: string;
  reads: DatabaseRecord[];
  expired: { id: string; change: ProposalChange }[];
}
/** The transcript keeps the latest turns and the end of a long reply. */
const MAX_TURNS = 50;

interface Props {
  provider: AgentProvider;
  workspace: AgentWorkspace;
  target: AgentTarget;
  /** The message that started the conversation, sent once when it opens. */
  first: Message;
  choice: ModelChoice;
  autoApprove: boolean;
  /** On screen now. A hidden conversation keeps running, but announces nothing and offers no inserts. */
  active: boolean;
  composer: SharedComposer;
  onActivity: (activity: AgentActivity) => void;
}

/**
 * One agent conversation bound to its workspace: the transcript, then the composer, as in mStitch's Assistant. Its session
 * (a Codex app-server thread, or one Claude Code process in its stream-json mode) lives as long as the conversation, so
 * later turns keep the provider-side history. Each message is sent with the composer's model and effort, and in an SQL
 * Editor it pins the query shown then: the turn reads and edits only that one.
 */
export function ChatConversation({ provider, workspace, target, first, choice, autoApprove, active, composer, onActivity }: Props) {
  const name = names[provider];
  const messages = messagesFor(name);
  const explain = (error: unknown) => messages[error instanceof Error ? error.message : ''] ?? `Could not reach ${name}. Check the desktop runtime and send again.`;
  const session = useRef<BoundSession | null>(null);
  const mounted = useRef(false);
  const sentFirst = useRef(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [phase, setPhase] = useState<Phase>('starting');
  const recordExpiry = useCallback((id: string, change: ProposalChange) => {
    setTurns(previous => {
      const last = previous.at(-1);
      return last ? [...previous.slice(0, -1), { ...last, expired: [...last.expired, { id, change }] }] : previous;
    });
  }, []);
  const { view, error, activity, handle, decide, resend, withdraw, finish, dismiss } = useAgentTarget(target, active, recordExpiry);
  /** The query of the running turn. */
  const pinned = useRef<string | null>(null);
  /** Counts messages and stops, so that an answer to a message the user has stopped is recognised. */
  const attempt = useRef(0);
  const record = useCallback((read: DatabaseRecord) => {
    setTurns(previous => {
      const last = previous.at(-1);
      return last ? [...previous.slice(0, -1), { ...last, reads: [...last.reads.filter(item => item.call !== read.call), read] }] : previous;
    });
  }, []);
  const { view: database, start: startRead, cancel: cancelRead } = useDatabaseTools(target, record);
  const list = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const position = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      void session.current?.close().catch(() => undefined);
      session.current = null;
    };
  }, []);
  // A hidden transcript has no height and may lose its position: go back to it when shown, unless the end is followed.
  useLayoutEffect(() => {
    if (active && list.current && !follow.current) list.current.scrollTop = position.current;
  }, [active]);
  // Follow the reply as it streams, unless the user scrolled up to read.
  useLayoutEffect(() => {
    if (active && list.current && follow.current) list.current.scrollTop = list.current.scrollHeight;
  }, [active, turns, view, activity, database]);

  const { replySql } = target;
  const destination = useSyncExternalStore(target.binding.subscribe, () => replySql?.kind === 'append-query' ? replySql.destination() : null);
  const insertDisabled = !active || (replySql?.kind === 'append-query' && destination === null);
  const insert = replySql && { action: replySql, destination, disabled: insertDisabled };
  const last = turns.at(-1);
  const status: AgentStatus = database ? database.decide ? 'permission' : 'reading'
    : view?.state === 'ready' || view?.state === 'checking' || view?.state === 'unsent' ? 'review'
    : phase === 'starting' ? 'starting' : phase !== 'idle' ? 'running' : last?.status === 'failed' ? 'failed' : last?.status === 'cancelled' ? 'stopped' : 'idle';
  const turnActive = phase !== 'idle';
  useEffect(() => { onActivity({ status, active: turnActive }); }, [onActivity, status, turnActive]);
  useEffect(() => () => onActivity({ status: 'idle', active: false }), [onActivity]);

  // Auto: a proposal ready for review applies at once, as if Apply were pressed; each is tried once.
  const autoApplied = useRef(new Set<string>());
  useEffect(() => {
    if (autoApprove && view?.state === 'ready' && !autoApplied.current.has(view.id)) {
      autoApplied.current.add(view.id);
      void decide(view.id, 'auto');
    }
  }, [autoApprove, view, decide]);

  /** Every way a turn ends comes through here, so nothing of it is left open. */
  const endTurn = (status: Turn['status'], error?: string) => {
    finish();
    setTurns(previous => previous.length ? [...previous.slice(0, -1), { ...previous.at(-1)!, status, ...(error && { error }) }] : previous);
    setPhase('idle');
  };
  const fail = (e: unknown) => {
    void session.current?.close().catch(() => undefined);
    session.current = null;
    endTurn('failed', explain(e));
  };
  const cancelTurn = async (current: BoundSession) => {
    try {
      for (const e of await current.cancel()) await handle(current, e, new AbortController().signal, pinned.current);
      if (mounted.current) endTurn('cancelled');
    } catch (e) { if (mounted.current) fail(e); }
  };
  const send = async ({ text, query }: Message) => {
    const own = ++attempt.current;
    pinned.current = query;
    setPhase('starting'); dismiss();
    follow.current = true;
    setTurns(previous => [...previous, { id: (previous.at(-1)?.id ?? 0) + 1, prompt: text, query, answer: { text: '' }, reads: [], expired: [], status: 'running' as const }].slice(-MAX_TURNS));
    let current = session.current;
    try {
      current ??= await assistantClient.open(provider, target.binding, choice);
      // Stopped while it opened: nobody waits for this session.
      if (!mounted.current || attempt.current !== own) { await current.close(); return; }
      session.current = current;
      await current.start(text, choice);
      if (!mounted.current) return;
      if (attempt.current === own) setPhase('running');
      else await cancelTurn(current);
    } catch (e) {
      // A message stopped while its session opened has already ended.
      if (mounted.current && (attempt.current === own || (current && session.current === current))) fail(e);
    }
  };
  /** Pins the query shown now, before the session opens or starts: its revision is the pinned query's. */
  const sendNow = (text: string) => {
    const query = target.pin?.() ?? null;
    if (target.pin && query === null) return false;
    void send({ text, query });
    return true;
  };
  // The first message is sent once, when the conversation opens.
  const sendFirst = useEffectEvent(() => { if (!sentFirst.current) { sentFirst.current = true; void send(first); } });
  useEffect(() => { sendFirst(); }, []);

  useEffect(() => {
    const current = session.current;
    if (phase !== 'running' || !current) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const events = await current.poll();
        for (const e of events) {
          if (controller.signal.aborted) return;
          if (e.type === 'tool.request' && isDatabaseTool(e.tool)) {
            startRead(current, e, controller.signal, fail);
            continue;
          }
          if (e.type === 'tool.expired') cancelRead(e.call);
          if (e.type === 'turn.completed' || e.type === 'session.closed') cancelRead();
          if (e.type === 'text.delta') setTurns(previous => previous.length ? [...previous.slice(0, -1),
            { ...previous.at(-1)!, answer: appendReply(previous.at(-1)!.answer, e.text) }] : previous);
          await handle(current, e, controller.signal, pinned.current);
          if (e.type === 'turn.completed') {
            endTurn(e.reason ? 'failed' : e.status === 'cancelled' ? 'cancelled' : e.status, e.reason && messagesFor(name)[e.reason]);
            return;
          }
        }
        if (!controller.signal.aborted) timer = setTimeout(() => void poll(), events.length ? 0 : 100);
      } catch (e) { if (!controller.signal.aborted) fail(e); }
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [phase, handle, name, startRead, cancelRead]);
  const stop = () => {
    if (phase === 'idle' || phase === 'stopping') return;
    attempt.current += 1;
    cancelRead();
    withdraw();
    const current = session.current;
    // Still opening: nothing was sent. A start on its way is cancelled as soon as it has a turn to cancel.
    if (!current) { endTurn('cancelled'); return; }
    setPhase('stopping');
    if (phase === 'running') void cancelTurn(current);
  };

  const { text, setText } = composer;
  const tooLong = [...text].length > MESSAGE_CHARS;
  const { ready, blocked } = composer.props;
  const canStart = ready && !turnActive && !blocked;
  const canSend = canStart && !!text.trim() && !tooLong;
  const submit = () => {
    if (canSend && sendNow(text.trim())) setText('');
  };
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); }
    else if (event.key === 'Escape' && turnActive) { event.preventDefault(); stop(); }
  };
  const props: ComposerProps = {
    ...composer.props, text, onText: setText, onKeyDown: keys, onSubmit: submit, onStop: stop, running: turnActive,
    stopping: phase === 'stopping', canSend, tooLong,
    status: phase === 'starting' ? `Starting ${name}…` : phase === 'stopping' ? 'Stopping…' : turnActive ? 'Answering… (Esc stops)' : '',
  };

  /** What a proposal card is about: the connection, and for an edit the query it changes. */
  const sourceOf = (tool: ProposalTool | null, query: string | null | undefined) =>
    tool === 'propose_sql_edit' && query ? `${workspace.name} · ${query}` : workspace.name;
  const viewTool = view && (view.state !== 'ready' ? view.tool : view.review.kind === 'sql-edit' ? 'propose_sql_edit' : null);

  return <>
    <div ref={list} className="agent-transcript" aria-live={active ? 'polite' : 'off'} aria-busy={turnActive} aria-label={`${name} conversation about ${workspace.label}`}
      onScroll={event => {
        if (!active) return;
        const element = event.currentTarget;
        position.current = element.scrollTop;
        follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
      }}>
      {turns.map((turn, index) => <div key={turn.id} className="agent-turn" data-turn={turn.status}>
        <p className="agent-user">{turn.prompt}</p>
        {turn.query !== null && <p className="agent-about"><span className="sr-only">About </span>{visibleText(turn.query)}</p>}
        {turn.reads.map(read => <div key={read.call} className="agent-database">
          {read.tool === 'run_query' && insert && read.statement.trim()
            ? <Statement sql={read.statement} {...insert} />
            : <CodeBlock text={read.statement} />}
          <p className={read.failed ? 'agent-error' : 'agent-note'}>{read.tool}{scope(read)} · {visibleText(read.outcome)}</p>
        </div>)}
        {turn.answer.text && <div className="agent-answer" aria-label={index === turns.length - 1 ? `${name} reply` : undefined}>
          <AgentReply {...turn.answer} streaming={turn.status === 'running'} action={replySql} destination={destination} disabled={insertDisabled} />
          {turn.status === 'running' && <span aria-hidden="true" className="agent-caret">▍</span>}</div>}
        {turn.expired.map(({ id, change }) => {
          const sql = proposalSql(change);
          const usable = sql?.trim() ? sql : null;
          return <section key={id} className="agent-proposal" aria-label="Expired proposal">
            <h3>Expired proposal</h3>
            <p className="agent-source">{visibleText(sourceOf(change.tool, turn.query))}</p>
            <p>{visibleText(change.summary)}</p>
            <p>The assistant stopped waiting for your answer.{usable && insert && ' You can still use the SQL below.'}</p>
            {usable && insert && <Statement sql={usable} proposedEdit={change.tool === 'propose_sql_edit'} {...insert} />}
          </section>;
        })}
        {turn.status === 'running' && !turn.answer.text && !activity && !database && <p className="agent-note" role="status">Thinking…</p>}
        {turn.status === 'cancelled' && <p className="agent-note">Stopped.</p>}
        {turn.status === 'failed' && <p className="agent-error" role="alert">{turn.error ?? 'The answer failed.'}</p>}
        {turn === last && turn.status !== 'running' && canStart &&
          <button type="button" className="icon-button" aria-label="Send again" title="Send again"
            onClick={() => sendNow(turn.prompt)}><RotateCw size={15} aria-hidden="true" /></button>}
      </div>)}
      {activity && <p role="status" className="agent-activity">… {activity}</p>}
      {database && <section key={database.call} className="agent-proposal" aria-label="Database access">
        <h3>{database.tool} · {database.name}</h3>
        <p className="agent-note">{visibleText(database.endpoint)}</p>
        <p className="agent-note">{database.database
          ? <>Unqualified names resolve in <strong>{visibleText(database.database)}</strong>.</>
          : 'No default database is selected.'}{database.maxRows !== null && ` max_rows: ${database.maxRows}.`}</p>
        {database.tool === 'run_query' && insert && database.statement.trim()
          ? <Statement sql={database.statement} {...insert} />
          : <CodeBlock text={database.statement} />}
        {database.decide ? <>
          <p>Allow read-only queries and schema reads on this connection for this conversation? Results are sent to the model provider ({provider === 'codex' ? 'OpenAI' : 'Anthropic'}).</p>
          <div className="agent-actions">
            <button type="button" className="secondary-button" onClick={() => database.decide?.(false)}>Don't allow</button>
            <button type="button" className="run-button" onClick={() => database.decide?.(true)}>Allow</button>
          </div>
        </> : <p role="status">Reading database…</p>}
      </section>}
      {view && <ProposalReview key={view.id} view={view} source={sourceOf(viewTool, view.query)} insert={insert} onDecide={decision => void decide(view.id, decision)} onResend={resend} onDismiss={dismiss} />}
      {error && <p role="alert" className="agent-error">{error}</p>}
    </div>
    <Composer {...props} />
  </>;
}

import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { RotateCw } from 'lucide-react';
import type { AgentActivity, AgentProvider, AgentStatus } from '../../assistant/agentTabs';
import type { AgentWorkspace } from '../../assistant/agentWorkspaces';
import { assistantClient } from '../../assistant/client';
import { providerLabels, type ModelChoice } from '../../assistant/contract';
import { appendReply, type ReplyTail } from '../../assistant/reply';
import type { AgentTarget } from '../../assistant/targets';
import { TurnOwner, type Phase, type TurnEnd } from '../../assistant/turnOwner';
import { isDatabaseTool, proposalSql, type ProposalChange, type ProposalTool } from '../../assistant/tools';
import { useAgentTarget } from '../../assistant/useAgentTarget';
import { useDatabaseTools, type DatabaseRecord } from '../../assistant/useDatabaseTools';
import { visibleText } from '../../assistant/visibleText';
import { actionOutside, sqlEditorHasKeyboard } from '../../editor/focus';
import { isCompositionKey } from '../../hooks/composition';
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
  /** Every way a turn ends comes through here, so nothing of it is left open. */
  const endTurn = (end: TurnEnd) => {
    finish();
    setTurns(previous => previous.length ? [...previous.slice(0, -1),
      { ...previous.at(-1)!, status: end.status, ...(end.status === 'failed' && { error: explain(end.error) }) }] : previous);
  };
  const ended = useRef(endTurn);
  useLayoutEffect(() => { ended.current = endTurn; });
  const [owner] = useState(() => new TurnOwner(setPhase, end => ended.current(end)));
  useEffect(() => owner.attach(), [owner]);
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

  /** Aborted once the user has moved on since sending the running turn's message, or that turn has ended. */
  const movedOn = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const conversation = list.current?.closest('[data-agent-workspace]');
    if (!turnActive || !conversation) return undefined;
    const watch = actionOutside(conversation);
    movedOn.current = watch;
    return () => watch.abort();
  }, [turnActive, last?.id]);
  const waits = useCallback(() => movedOn.current?.signal.aborted === false && !sqlEditorHasKeyboard(), []);

  // Auto: a proposal ready for review applies at once, unless that would change what the user's next Run is about; each is tried once.
  const autoApplied = useRef(new Set<string>());
  useEffect(() => {
    if (autoApprove && view?.state === 'ready' && !autoApplied.current.has(view.id)) {
      autoApplied.current.add(view.id);
      void decide(view.id, 'auto', waits);
    }
  }, [autoApprove, view, decide, waits]);

  const send = ({ text, query }: Message) => {
    pinned.current = query;
    dismiss();
    follow.current = true;
    setTurns(previous => [...previous, { id: (previous.at(-1)?.id ?? 0) + 1, prompt: text, query, answer: { text: '' }, reads: [], expired: [], status: 'running' as const }].slice(-MAX_TURNS));
    void owner.run(wanted => assistantClient.open(provider, target.binding, choice, wanted), session => session.start(text, choice));
  };
  /** Pins the query shown now, before the session opens or starts: its revision is the pinned query's. */
  const sendNow = (text: string) => {
    if (owner.busy) return false;
    const query = target.pin?.() ?? null;
    if (target.pin && query === null) return false;
    send({ text, query });
    return true;
  };
  // The first message is sent once, when the conversation opens.
  const sendFirst = useEffectEvent(() => { if (!sentFirst.current) { sentFirst.current = true; send(first); } });
  useEffect(() => { sendFirst(); }, []);

  useEffect(() => {
    const turn = owner.running();
    if (phase !== 'running' || !turn) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const events = await turn.session.poll();
        for (const e of events) {
          if (controller.signal.aborted) return;
          if (e.type === 'tool.request' && isDatabaseTool(e.tool)) {
            startRead(turn.session, e, controller.signal, turn.fail);
            continue;
          }
          if (e.type === 'tool.expired') cancelRead(e.call);
          if (e.type === 'turn.completed' || e.type === 'session.closed') cancelRead();
          if (e.type === 'text.delta') setTurns(previous => previous.length ? [...previous.slice(0, -1),
            { ...previous.at(-1)!, answer: appendReply(previous.at(-1)!.answer, e.text) }] : previous);
          await handle(turn.session, e, controller.signal, pinned.current);
          if (e.type === 'turn.completed') {
            turn.end(e.status === 'failed' ? { status: e.status, error: new Error(e.reason) } : { status: e.status });
            return;
          }
        }
        if (!controller.signal.aborted) timer = setTimeout(() => void poll(), events.length ? 0 : 100);
      } catch (e) { if (!controller.signal.aborted) turn.fail(e); }
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [phase, last?.id, owner, handle, startRead, cancelRead]);
  const stop = () => {
    if (!owner.stop()) return;
    cancelRead();
    withdraw();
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
    if (isCompositionKey(event.nativeEvent)) return;
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit(); }
    // Holding the Escape that ended a composition does not go on to stop the answer.
    else if (event.key === 'Escape' && !event.repeat && turnActive) { event.preventDefault(); stop(); }
  };
  /** Writing the next message is moving on: it would be about the query shown now. */
  const writing = <T,>(write: (value: T) => void) => (value: T) => { movedOn.current?.abort(); write(value); };
  const props: ComposerProps = {
    ...composer.props, text, onText: writing(setText), onSnippet: writing(composer.props.onSnippet), onKeyDown: keys, onSubmit: submit, onStop: stop, running: turnActive,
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

import { Fragment, memo, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { chooseModel, effectiveChoice, type AgentActivity, type AgentPrefs, type AgentProvider, type ModelList } from '../../assistant/agentTabs';
import type { AgentWorkspace } from '../../assistant/agentWorkspaces';
import type { AgentTarget } from '../../assistant/targets';
import type { Phase } from '../../assistant/turnOwner';
import { visibleText } from '../../assistant/visibleText';
import { AnswerWatch } from '../../editor/focus';
import { isCompositionKey } from '../../hooks/composition';
import { engineLogo } from '../connections/Watermark';
import { ChatConversation, type ChatHandle, type Message } from './ChatConversation';
import { Composer } from './Composer';
import { MESSAGE_CHARS } from './composerShared';
import { accounts, names } from './providers';

interface Props {
  provider: AgentProvider;
  workspace: AgentWorkspace;
  /** On screen now: the panel is open and shows this provider and this workspace. */
  active: boolean;
  ready: boolean;
  prefs: AgentPrefs;
  updatePrefs: (change: (prefs: AgentPrefs) => AgentPrefs) => void;
  models: ModelList | undefined;
  loadModels: (provider: AgentProvider) => void;
  onActivity: (provider: AgentProvider, workspace: string, activity: AgentActivity) => void;
}

/**
 * One provider's conversation and unsent message about one workspace. It stays mounted while its workspace is open, so
 * both survive showing another one; closing the workspace unmounts it, which ends the session. Memoized: a streamed event
 * or a status of one conversation does not render the others.
 */
export const WorkspaceConversation = memo(function WorkspaceConversation({ provider, workspace, active, ready, prefs, updatePrefs,
  models, loadModels, onActivity }: Props) {
  const [conversation, setConversation] = useState<{ id: string; target: AgentTarget; first: Message } | null>(null);
  /** The draft belongs to the provider and the workspace, so it survives a new conversation. */
  const [text, setText] = useState('');
  /** Of the conversation's turn; idle without one. */
  const [phase, setPhase] = useState<Phase>('idle');
  const chat = useRef<ChatHandle>(null);
  const root = useRef<HTMLDivElement>(null);
  // Here and not in the conversation, which a first message has yet to mount.
  const [watch] = useState(() => new AnswerWatch());
  useEffect(() => () => watch.stop(), [watch]);
  const startWatch = () => { if (root.current) watch.start(root.current); };
  const inputId = useId();
  const subject = useSyncExternalStore(workspace.subscribe, workspace.subject);
  const { key } = workspace;
  const report = useCallback((next: AgentActivity) => onActivity(provider, key, next), [onActivity, provider, key]);
  if (!conversation && !active) return null;

  const choice = effectiveChoice(models, prefs.choices[provider]);
  const begin = (text: string) => {
    const target = workspace.resolve();
    if (!target) return false;
    // Pinned here, as the message is sent: another query may be shown by the time the conversation mounts.
    const query = target.pin?.() ?? null;
    if (target.pin && query === null) return false;
    startWatch();
    setPhase('starting');
    setConversation({ id: crypto.randomUUID(), target, first: { text, query } });
    return true;
  };
  const blocked = subject === null ? 'Show a query in this SQL Editor to send a message.' : '';
  const running = phase !== 'idle';
  // The user stops a turn first. The conversation that owns it sets the phase back and ends the watch, so it stays until then.
  const newConversation = conversation && !running ? () => { if (chat.current?.leave() ?? true) setConversation(null); } : null;
  const tooLong = [...text].length > MESSAGE_CHARS;
  const canSend = ready && !blocked && !running && !tooLong && !!text.trim();
  const submit = () => {
    if (canSend && (conversation ? chat.current?.send(text.trim()) : begin(text.trim()))) setText('');
  };
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isCompositionKey(event.nativeEvent)) return;
    // A held Enter does not send: it may have been pressed for something else, such as a quick request.
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); if (!event.repeat) submit(); }
    // Holding the Escape that ended a composition does not go on to stop the answer.
    else if (event.key === 'Escape' && !event.repeat && running) { event.preventDefault(); chat.current?.stop(); }
  };
  /** Writing the next message is moving on: it would be about the query shown now. */
  const write = (change: (previous: string) => string) => { watch.stop(); setText(change); };

  return <div ref={root} className="agent-conversation" hidden={!active} data-agent-workspace={key}>
    <ConnectionBar workspace={workspace} turnActive={running} onNewConversation={newConversation} />
    {conversation
      ? <Fragment key={conversation.id}>
        <p className="agent-target" title={conversation.target.shares}>{conversation.target.shares}</p>
        {conversation.target.sample && <SampleToggle sample={conversation.target.sample} />}
        <ChatConversation ref={chat} provider={provider} workspace={workspace} target={conversation.target} first={conversation.first}
          phase={phase} onPhase={setPhase} watch={watch} onAccepted={startWatch} choice={choice.send} autoApprove={prefs.autoApprove}
          active={active} sendable={ready && !blocked} onActivity={report} />
      </Fragment>
      : <Introduction provider={provider} subject={subject} model={workspace.kind === 'model'} />}
    {/* The same box before and after the first message, so that the user can type on: a new one would have no focus, caret or input method. */}
    <Composer inputId={inputId} active={active} maxLength={MESSAGE_CHARS * 2} providerName={names[provider]} about={visibleText(workspace.name)}
      kind={workspace.kind} ready={ready} blocked={blocked} text={text} onText={next => write(() => next)}
      onSnippet={snippet => write(previous => previous.trim() ? `${previous.trimEnd()} ${snippet}` : snippet)}
      onKeyDown={keys} onSubmit={submit} onStop={() => chat.current?.stop()} running={running} stopping={phase === 'stopping'} canSend={canSend} tooLong={tooLong}
      status={phase === 'starting' ? `Starting ${names[provider]}…` : phase === 'stopping' ? 'Stopping…' : running ? 'Answering… (Esc stops)' : ''}
      models={models} model={choice.model} effort={choice.effort}
      onChooseModel={(model, effort) => updatePrefs(p => chooseModel(p, provider, { model, ...(effort && { effort }) }))}
      onChooseEffort={effort => updatePrefs(p => chooseModel(p, provider, { ...p.choices[provider], ...(choice.model && { model: choice.model.id }), effort }))}
      onRetryModels={() => loadModels(provider)}
      autoApprove={prefs.autoApprove} onAutoApprove={on => updatePrefs(p => ({ ...p, autoApprove: on }))}
      onNewConversation={newConversation} />
  </div>;
});

/** Which connection or model this conversation is about: always on top, also before the first message. */
function ConnectionBar({ workspace, turnActive, onNewConversation }: { workspace: AgentWorkspace; turnActive: boolean; onNewConversation: (() => void) | null }) {
  const database = useSyncExternalStore(workspace.subscribe, workspace.database);
  const details = visibleText(database ? `${workspace.engine} · ${database}` : workspace.engine);
  const name = visibleText(workspace.name);
  return <div role="group" aria-label={workspace.kind === 'model' ? 'Model' : 'Connection'} className="agent-connection" data-accent={workspace.accent ?? undefined}>
    <img src={engineLogo(workspace.logo)} alt="" aria-hidden="true" draggable={false} />
    <div className="agent-connection-text">
      <strong title={name}>{name}</strong>
      <span title={details}>{details}</span>
    </div>
    <button type="button" className="secondary-button agent-new" disabled={!onNewConversation}
      title={turnActive ? 'Stop the answer, or let it finish, before starting a new conversation.' : undefined} onClick={() => onNewConversation?.()}>New conversation</button>
  </div>;
}

/** A workspace without a conversation: what the agent does with it. */
function Introduction({ provider, subject, model }: { provider: AgentProvider; subject: string | null; model: boolean }) {
  return <div className="agent-transcript agent-intro">
    {subject !== null && <p>Ask about <strong>{visibleText(subject)}</strong>, for example: {model
      ? '“Add a table for invoices”, “Check this model”.' : '“Explain this query”, “Add an index for the slow join”.'}</p>}
    <p>Your messages, and the details {names[provider]} reads from the document to answer, are sent to {names[provider]} with your own {accounts[provider]} account.
      {' '}{!model && 'Database reads need your permission, even with Auto on. '}Auto applies document proposals without asking.</p>
  </div>;
}

function SampleToggle({ sample }: { sample: NonNullable<AgentTarget['sample']> }) {
  const [shared, setShared] = useState(sample.get);
  return <label className="agent-sample"><input type="checkbox" checked={shared}
    onChange={event => { sample.set(event.target.checked); setShared(event.target.checked); }} />
    Also share up to 5 rows of the last result</label>;
}

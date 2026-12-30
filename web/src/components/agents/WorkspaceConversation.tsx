import { Fragment, memo, useCallback, useId, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { chooseModel, effectiveChoice, type AgentActivity, type AgentPrefs, type AgentProvider, type ModelList } from '../../assistant/agentTabs';
import type { AgentWorkspace } from '../../assistant/agentWorkspaces';
import type { AgentTarget } from '../../assistant/targets';
import { visibleText } from '../../assistant/visibleText';
import { isCompositionKey } from '../../hooks/composition';
import { engineLogo } from '../connections/Watermark';
import { ChatConversation, type Message } from './ChatConversation';
import { Composer } from './Composer';
import { MESSAGE_CHARS, type SharedComposer } from './composerShared';
import { accounts, names } from './providers';

interface Props {
  provider: AgentProvider;
  workspace: AgentWorkspace;
  /** On screen now: the panel is open and shows this provider and this workspace. */
  active: boolean;
  /** Its conversation has a turn that has not ended: the user must stop it before starting a new one. */
  turnActive: boolean;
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
export const WorkspaceConversation = memo(function WorkspaceConversation({ provider, workspace, active, turnActive, ready, prefs, updatePrefs,
  models, loadModels, onActivity }: Props) {
  const [conversation, setConversation] = useState<{ id: string; target: AgentTarget; first: Message } | null>(null);
  const [text, setText] = useState('');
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
    setConversation({ id: crypto.randomUUID(), target, first: { text, query } });
    return true;
  };
  const newConversation = conversation && !turnActive ? () => setConversation(null) : null;
  const shared: SharedComposer = {
    text, setText,
    props: {
      inputId, active, maxLength: MESSAGE_CHARS * 2, providerName: names[provider], about: visibleText(workspace.name), kind: workspace.kind, ready,
      blocked: subject === null ? 'Show a query in this SQL Editor to send a message.' : '',
      models, model: choice.model, effort: choice.effort,
      onChooseModel: (model, effort) => updatePrefs(p => chooseModel(p, provider, { model, ...(effort && { effort }) })),
      onChooseEffort: effort => updatePrefs(p => chooseModel(p, provider, { ...p.choices[provider], ...(choice.model && { model: choice.model.id }), effort })),
      onRetryModels: () => loadModels(provider),
      autoApprove: prefs.autoApprove, onAutoApprove: on => updatePrefs(p => ({ ...p, autoApprove: on })),
      onNewConversation: newConversation,
      onSnippet: snippet => setText(previous => previous.trim() ? `${previous.trimEnd()} ${snippet}` : snippet),
    },
  };

  return <div className="agent-conversation" hidden={!active} data-agent-workspace={key}>
    <ConnectionBar workspace={workspace} turnActive={turnActive} onNewConversation={newConversation} />
    {conversation
      ? <Fragment key={conversation.id}>
        <p className="agent-target" title={conversation.target.shares}>{conversation.target.shares}</p>
        {conversation.target.sample && <SampleToggle sample={conversation.target.sample} />}
        <ChatConversation provider={provider} workspace={workspace} target={conversation.target} first={conversation.first}
          choice={choice.send} autoApprove={prefs.autoApprove} active={active} composer={shared} onActivity={report} />
      </Fragment>
      : <EmptyConversation provider={provider} subject={subject} shared={shared} onStart={begin} />}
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

/** A workspace without a conversation: what the agent does with it, and a composer that starts one. */
function EmptyConversation({ provider, subject, shared, onStart }: {
  provider: AgentProvider; subject: string | null; shared: SharedComposer; onStart: (first: string) => boolean;
}) {
  const { text, setText, props } = shared;
  const tooLong = [...text].length > MESSAGE_CHARS;
  const canSend = props.ready && !props.blocked && !tooLong && !!text.trim();
  const submit = () => {
    if (canSend && onStart(text.trim())) setText('');
  };
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !isCompositionKey(event.nativeEvent)) { event.preventDefault(); submit(); }
  };
  return <>
    <div className="agent-transcript agent-intro">
      {subject !== null && <p>Ask about <strong>{visibleText(subject)}</strong>, for example: {props.kind === 'model'
        ? '“Add a table for invoices”, “Check this model”.' : '“Explain this query”, “Add an index for the slow join”.'}</p>}
      <p>Your messages, and the details {names[provider]} reads from the document to answer, are sent to {names[provider]} with your own {accounts[provider]} account.
        {' '}{props.kind !== 'model' && 'Database reads need your permission, even with Auto on. '}Auto applies document proposals without asking.</p>
    </div>
    <Composer {...props} text={text} onText={setText} onKeyDown={keys} onSubmit={submit} onStop={() => undefined}
      running={false} stopping={false} canSend={canSend} tooLong={tooLong} status="" />
  </>;
}

function SampleToggle({ sample }: { sample: NonNullable<AgentTarget['sample']> }) {
  const [shared, setShared] = useState(sample.get);
  return <label className="agent-sample"><input type="checkbox" checked={shared}
    onChange={event => { sample.set(event.target.checked); setShared(event.target.checked); }} />
    Also share up to 5 rows of the last result</label>;
}

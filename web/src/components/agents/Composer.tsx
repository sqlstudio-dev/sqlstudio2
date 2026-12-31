import { useId, useRef, useState, type KeyboardEvent, type ReactNode, type SubmitEvent } from 'react';
import { ArrowUp, Check, ChevronDown, Plus, Zap } from 'lucide-react';
import type { ModelList } from '../../assistant/agentTabs';
import type { ModelInfo } from '../../assistant/contract';
import type { TargetKind } from '../../assistant/tools';
import { useMenuDismiss } from '../../hooks/useMenuDismiss';

const EFFORT_NAMES: Record<string, string> = { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };
export const effortName = (effort: string) => EFFORT_NAMES[effort] ?? effort[0].toUpperCase() + effort.slice(1);

/** Quick requests of the + menu, for the kind of document the conversation is about. */
const SNIPPETS: Record<TargetKind, readonly (readonly [string, string])[]> = {
  sql: [['Explain this query', 'Explain what this query does.'], ['Find problems', 'Check this query for mistakes and slow parts.'],
    ['Format the query', 'Format this query.']],
  console: [['Explain the last result', 'Explain the last result.'], ['Suggest the next query', 'Suggest the next query to run.']],
  model: [['Check the model', 'Check this model for problems.'], ['Add a table', 'Add a table, with an id primary key, for '],
    ['Add a foreign key', 'Add a foreign key that links ']],
};

const AUTO_WAITS = 'An SQL edit waits for Apply if Run could then switch to another statement or reach beyond your selection.';

/** A button with a menu that opens above it (the composer sits at the bottom of the panel). Escape, a choice or leaving the menu closes it. */
function MenuButton({ label, title, button, children, active, disabled = false, onOpen }: {
  label: string; title: string; button: ReactNode; active: boolean; disabled?: boolean; onOpen?: () => void; children: (close: (focus?: HTMLElement | null) => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const usable = active && !disabled;
  if (open && !usable) setOpen(false);
  useMenuDismiss(open && usable, trigger, menu, () => setOpen(false));
  const close = (focus: HTMLElement | null = trigger.current) => { setOpen(false); focus?.focus(); };
  return <div className="composer-menu">
    <button ref={trigger} type="button" className="composer-chip" aria-label={label} title={title} aria-haspopup="menu" aria-expanded={open}
      aria-controls={open ? menuId : undefined} disabled={disabled} onClick={() => { if (!open) onOpen?.(); setOpen(!open); }}>{button}</button>
    {open && <div ref={menu} id={menuId} role="menu" aria-label={label} className="composer-popup">{children(close)}</div>}
  </div>;
}

export interface ComposerProps {
  inputId: string;
  /** On screen now; a menu does not stay open in a hidden message box. */
  active: boolean;
  text: string;
  onText: (text: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onSubmit: () => void;
  onStop: () => void;
  ready: boolean;
  running: boolean;
  stopping: boolean;
  canSend: boolean;
  maxLength: number;
  status: string;
  tooLong: boolean;
  providerName: string;
  /** The connection or model messages are about, named in the placeholder. */
  about: string;
  /** Why no message can be sent now, or an empty string. */
  blocked: string;
  /** The document kind the + menu's quick requests are for. */
  kind: TargetKind;
  models: ModelList | undefined;
  model: ModelInfo | undefined;
  effort: string | undefined;
  onChooseModel: (model: string, effort: string | undefined) => void;
  onChooseEffort: (effort: string) => void;
  onRetryModels: () => void;
  autoApprove: boolean;
  onAutoApprove: (on: boolean) => void;
  onNewConversation: (() => void) | null;
  onSnippet: (text: string) => void;
}

/**
 * The message box of a provider tab, laid out like the agent chat of VS Code: the text on top, and below it + (quick
 * requests and a new conversation), the model and reasoning effort of this provider, Auto, and Send or Stop.
 */
export function Composer(p: ComposerProps) {
  const modelLabel = p.models === 'loading' ? 'Loading models…' : p.model ? p.model.name : 'Default model';
  const efforts = p.model?.efforts ?? [];
  const box = useRef<HTMLTextAreaElement>(null);
  /**
   * The Send button was pressed; Enter in the box does not come here. The user types on in the box, unless the keyboard is
   * in another control, such as the SQL editor: WebKit leaves it there at a click.
   */
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    p.onSubmit();
    const form = event.currentTarget;
    const focused = document.activeElement;
    if (!focused || focused.contains(form) || form.contains(focused)) box.current?.focus();
  };
  return <form className="agent-composer" data-agent-composer onSubmit={submit}>
    <label htmlFor={p.inputId} className="sr-only">{`Message ${p.providerName}`}</label>
    <textarea ref={box} id={p.inputId} rows={3} value={p.text} disabled={!p.ready} maxLength={p.maxLength}
      placeholder={p.ready ? `Ask about ${p.about}… (Enter sends, Shift+Enter new line)` : `${p.providerName} is not ready`}
      onChange={event => p.onText(event.target.value)} onKeyDown={p.onKeyDown} />
    {(p.status || p.tooLong || p.blocked) && <div className="composer-status" role="status">
      {p.tooLong ? <span className="agent-error">The message is too long.</span> : p.status || p.blocked}</div>}
    <div className="composer-bar">
      <MenuButton label="Add" active={p.active} title="Add a request, or start a new conversation" button={<Plus size={15} aria-hidden="true" />}>
        {close => <>
          {SNIPPETS[p.kind].map(([label, snippet]) => <button key={label} type="button" role="menuitem" className="composer-item"
            disabled={!p.ready} onClick={() => { p.onSnippet(snippet); close(box.current); }}>{label}</button>)}
          <div role="separator" className="menu-separator" />
          <button type="button" role="menuitem" className="composer-item" aria-disabled={!p.onNewConversation}
            title={p.running ? 'Stop the answer, or let it finish, before starting a new conversation.' : undefined}
            onClick={() => { if (p.onNewConversation) { p.onNewConversation(); close(); } }}>New conversation</button>
        </>}
      </MenuButton>
      <MenuButton label="Model and reasoning effort" title={p.model?.description ?? `The model ${p.providerName} answers with`} active={p.active} disabled={!p.ready}
        // Opening the picker asks the provider for its models whenever there is no list yet (or the last try failed).
        onOpen={() => { if (!Array.isArray(p.models) && p.models !== 'loading') p.onRetryModels(); }}
        button={<>
          <span className="composer-model" data-agent-model>{modelLabel}</span>
          {p.effort && <span className="composer-effort" data-agent-effort>{effortName(p.effort)}</span>}
          <ChevronDown size={12} aria-hidden="true" />
        </>}>
        {close => <>
          <div className="composer-heading">Model</div>
          {Array.isArray(p.models)
            ? p.models.map(model => <button key={model.id} type="button" role="menuitemradio" aria-checked={model.id === p.model?.id} className="composer-item"
              onClick={() => { p.onChooseModel(model.id, p.effort && model.efforts?.includes(p.effort) ? p.effort : undefined); close(); }}>
              <span className="composer-check">{model.id === p.model?.id && <Check size={13} aria-hidden="true" />}</span>
              <span className="composer-option"><span>{model.name}</span>{model.description && <small>{model.description}</small>}</span>
            </button>)
            : p.models === 'loading' || p.models === undefined
              ? <div className="composer-heading" role="status">{`Loading ${p.providerName} models…`}</div>
              : <div className="composer-failed">{`${p.providerName} did not list its models; it uses its default.`}
                <button type="button" role="menuitem" className="secondary-button" onClick={p.onRetryModels}>Retry</button></div>}
          {efforts.length > 0 && <>
            <div role="separator" className="menu-separator" />
            <div className="composer-heading">Reasoning effort</div>
            {efforts.map(effort => <button key={effort} type="button" role="menuitemradio" aria-checked={effort === p.effort} className="composer-item"
              onClick={() => { p.onChooseEffort(effort); close(); }}>
              <span className="composer-check">{effort === p.effort && <Check size={13} aria-hidden="true" />}</span>
              <span className="composer-option">{effortName(effort)}</span>
            </button>)}
          </>}
        </>}
      </MenuButton>
      <span className="composer-spacer" />
      <button type="button" className={`composer-chip${p.autoApprove ? ' on' : ''}`} aria-pressed={p.autoApprove}
        title={`${p.autoApprove ? 'Auto: proposed changes apply at once, one undo step each. Click to ask before each change.'
          : 'Ask before each change. Click to apply proposed changes at once (Undo still restores them).'} ${AUTO_WAITS}`}
        onClick={() => p.onAutoApprove(!p.autoApprove)}><Zap size={14} aria-hidden="true" />Auto</button>
      {p.running
        ? <button type="button" className="composer-send" aria-label="Stop" title="Stop (Esc)" disabled={p.stopping} onClick={p.onStop}>
          <span aria-hidden="true" className="composer-stop" /></button>
        : <button type="submit" className="composer-send" aria-label="Send" title="Send (Enter)" disabled={!p.canSend}><ArrowUp size={15} aria-hidden="true" /></button>}
    </div>
  </form>;
}

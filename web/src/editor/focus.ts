/**
 * Whether the keyboard may be moved without the user asking: it is nowhere, or still in one of the `own` elements.
 * Taken from any other control, such as the Agents composer, the keys meant for it would go to SQL and could run it.
 */
export function focusIsFree(...own: (Element | null | undefined)[]): boolean {
  const focused = document.activeElement;
  return !focused || focused === document.body || own.some(element => element?.contains(focused));
}

/** Whether the next Ctrl+Enter, or Enter on Run, would go to an SQL Editor. */
export const sqlEditorHasKeyboard = (): boolean => !!document.activeElement?.closest('.sql-editor');

/** An open dialog hides what is behind it, and gives the keyboard back to where it was when it closes. */
const dialogOpen = (): boolean => !!document.querySelector('[aria-modal="true"], dialog[open]');

/** Aborts at the user's next action, unless it is one of their `own`. Abort it to stop watching; nothing listens after that. */
function nextAction(types: readonly string[], own: (event: Event) => boolean): AbortController {
  const acted = new AbortController();
  for (const type of types) {
    document.addEventListener(type, event => { if (!own(event)) acted.abort(); }, { capture: true, passive: true, signal: acted.signal });
  }
  return acted;
}
const ACTIONS = ['focusin', 'pointerdown', 'keydown', 'click', 'input'];

/**
 * For a change the user asks for that can take a while: call it at the press. While it is not aborted the user has done
 * nothing else, so the keyboard may be taken to the change. Abort it once the change is made or given up. Focus alone does
 * not tell: WebKit leaves it where it is when a button is clicked. Assistive technology can activate a control with only a
 * click; the click of the press itself has passed the document by the time this is called.
 */
export const untouchedSince = (): AbortController => nextAction(ACTIONS, () => false);

const MODIFIERS: ReadonlySet<string> = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock', 'Fn']);
/** A key pressed while no control of `conversation` has the keyboard that still belongs to using it. */
function usesConversation(event: KeyboardEvent, conversation: Element): boolean {
  if (MODIFIERS.has(event.key) || event.key === 'Tab') return true;
  // The Enter that sent the message, or pressed a button that is gone now, is still held.
  if (event.key === 'Enter') return event.repeat;
  return event.key.toLowerCase() === 'c' && (event.ctrlKey || event.metaKey) && !event.altKey
    && conversation.contains(document.getSelection()?.anchorNode ?? null);
}

/**
 * Whether an event is a use of `conversation`. A press on text in it gives the keyboard to a panel around it, and a button
 * that goes away gives it to the page; neither is a move elsewhere. A menu that a button in it controls belongs to it
 * wherever it is rendered, but choosing one of its items does something outside.
 */
function withinConversation(event: Event, conversation: Element): boolean {
  const { type, target } = event;
  if (!(target instanceof Node)) return false;
  if (conversation.contains(target)) return true;
  if (target.contains(conversation)) return type === 'focusin' || (event instanceof KeyboardEvent && type === 'keydown' && usesConversation(event, conversation));
  const inOwnMenu = [...conversation.querySelectorAll('[aria-controls]')].some(control =>
    document.getElementById(control.getAttribute('aria-controls')!)?.contains(target));
  const activates = type === 'click' || (event instanceof KeyboardEvent && (event.key === 'Enter' || event.key === ' '));
  return inOwnMenu && !(activates && target instanceof Element && target.closest('[role="menuitem"]:not([aria-disabled="true"])'));
}

/** Tells whether the user has only waited for an answer, or used its conversation, since they sent the message. */
export class AnswerWatch {
  private moved: AbortController | null = null;
  /** Call it as the message is accepted: what the user does from then on counts, also before anything has rendered. */
  start(conversation: Element) {
    this.stop();
    if (!dialogOpen()) this.moved = nextAction([...ACTIONS, 'wheel'], event => withinConversation(event, conversation));
  }
  /** The answer has ended, or the user has moved on in a way no event tells. */
  stop() { this.moved?.abort(); }
  get waiting(): boolean { return this.moved?.signal.aborted === false && !dialogOpen(); }
}

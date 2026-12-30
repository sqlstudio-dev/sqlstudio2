/**
 * Whether the keyboard may be moved without the user asking: focus is nowhere, or still in one of the `own` elements.
 * Taken from any other control, such as the Agents composer, the keys meant for it would go to SQL and could run it.
 */
export function focusIsFree(...own: (Element | null | undefined)[]): boolean {
  const focused = document.activeElement;
  return !focused || focused === document.body || own.some(element => element?.contains(focused));
}

/** Whether the next Ctrl+Enter, or Enter on Run, would go to an SQL Editor. */
export const sqlEditorHasKeyboard = (): boolean => !!document.activeElement?.closest('.sql-editor');

/** Aborts at the user's next action, unless it is one of their `own`. Abort it to stop watching; nothing listens after that. */
function nextAction(own: (event: Event) => boolean = () => false): AbortController {
  const acted = new AbortController();
  for (const type of ['focusin', 'pointerdown', 'keydown', 'click', 'input']) {
    document.addEventListener(type, event => { if (!own(event)) acted.abort(); }, { capture: true, signal: acted.signal });
  }
  return acted;
}

/**
 * Aborts once the user does anything outside `element`. A press on text in it gives the keyboard to a panel around it, and a
 * button that goes away gives it to the page: that, and keys pressed there, which reach no control, are not outside.
 */
export const actionOutside = (element: Element): AbortController => nextAction(({ type, target }) => target instanceof Node
  && (element.contains(target) || ((type === 'focusin' || type === 'keydown') && target.contains(element))));

/**
 * For a change the user asks for that can take a while: call it at the press, and the returned function once when the change
 * is made. True when the user has done nothing else in between, so the keyboard may be taken to the change. Focus alone does
 * not tell: WebKit leaves it where it is when a button is clicked. Assistive technology can activate a control with only a
 * click; the click of the press itself has passed the document by the time this is called.
 */
export function untouchedSince(): () => boolean {
  const moved = nextAction();
  return () => {
    const untouched = !moved.signal.aborted;
    moved.abort();
    return untouched;
  };
}

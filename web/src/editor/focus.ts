/**
 * Whether the keyboard may be moved without the user asking: focus is nowhere, or still in one of the `own` elements.
 * Taken from any other control, such as the Agents composer, the keys meant for it would go to SQL and could run it.
 */
export function focusIsFree(...own: (Element | null | undefined)[]): boolean {
  const focused = document.activeElement;
  return !focused || focused === document.body || own.some(element => element?.contains(focused));
}

/**
 * For a change the user asks for that can take a while: call it at the press, and the returned function once when the change
 * is made. True when the user has done nothing else in between, so the keyboard may be taken to the change. Focus alone does
 * not tell: WebKit leaves it where it is when a button is clicked. Assistive technology can activate a control with only a
 * click; the click of the press itself has passed the document by the time this is called.
 */
export function untouchedSince(): () => boolean {
  const moved = new AbortController();
  for (const type of ['focusin', 'pointerdown', 'keydown', 'click', 'input']) {
    document.addEventListener(type, () => moved.abort(), { capture: true, signal: moved.signal });
  }
  return () => {
    const untouched = !moved.signal.aborted;
    moved.abort();
    return untouched;
  };
}

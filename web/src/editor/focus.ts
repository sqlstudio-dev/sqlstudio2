/**
 * Whether the keyboard may be moved without the user asking: focus is nowhere, or still in one of the `own` elements.
 * Taken from any other control, such as the Agents composer, the keys meant for it would go to SQL and could run it.
 */
export function focusIsFree(...own: (Element | null | undefined)[]): boolean {
  const focused = document.activeElement;
  return !focused || focused === document.body || own.some(element => element?.contains(focused));
}

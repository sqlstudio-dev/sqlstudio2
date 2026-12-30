import { useEffect, useEffectEvent, type RefObject } from 'react';

/**
 * Closes an open menu on Escape, on a press outside, and when the keyboard moves elsewhere; the arrow keys enter and walk
 * its items. It listens on the window, before anything else on the page, because WebKit does not focus a button that is
 * clicked: neither the trigger nor the menu can count on key or blur events of its own.
 *
 * `open` must be false while the menu is not on screen, or it would take an Escape meant for something else.
 */
export function useMenuDismiss(open: boolean, trigger: RefObject<HTMLElement | null>, menu: RefObject<HTMLElement | null>, onClose: () => void) {
  const isOwn = (node: Node) => !!trigger.current?.contains(node) || !!menu.current?.contains(node);
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.isComposing) return;
    const focused = document.activeElement;
    if (event.key === 'Escape') {
      // Only the menu closes: a running answer, a dialog or the editor does not see this key.
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose();
      if (!focused?.matches('[data-agent-composer] textarea')) trigger.current?.focus({ preventScroll: true });
      return;
    }
    if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    // After a click in WebKit the focus is on the body or on a panel around the trigger. In a text field the arrows stay its own.
    if (focused && !isOwn(focused) && !focused.contains(trigger.current)) return;
    const items = [...menu.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"]):not(:disabled)') ?? []];
    const at = items.indexOf(focused as HTMLElement);
    event.preventDefault();
    event.stopImmediatePropagation();
    items.at(event.key === 'ArrowDown' ? (at + 1) % items.length : at < 0 ? -1 : at - 1)?.focus();
  });
  // A click counts too: assistive technology can click without a press. The event itself goes on to its target.
  const onOutside = useEffectEvent((event: Event) => {
    if (!(event.target instanceof Node) || isOwn(event.target)) return;
    // A press on a menu's scroll bar or heading gives the focus to the panel around it; the menu stays open.
    if (event.type === 'focusin' && event.target.contains(trigger.current)) return;
    onClose();
  });
  useEffect(() => {
    if (!open) return undefined;
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    window.addEventListener('keydown', event => onKey(event), options);
    for (const type of ['pointerdown', 'click', 'focusin']) window.addEventListener(type, event => onOutside(event), options);
    return () => listeners.abort();
  }, [open]);
}

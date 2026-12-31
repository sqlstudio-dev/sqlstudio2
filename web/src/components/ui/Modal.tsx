/*
 * Copyright (c) 2026 dev4fun. All rights reserved.
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License, version 2.0,
 * as published by the Free Software Foundation.
 *
 * This program is designed to work with certain software (including
 * but not limited to OpenSSL) that is licensed under separate terms, as
 * designated in a particular file or component or in included license
 * documentation.  The authors of MySQL hereby grant you an additional
 * permission to link the program and your derivative works with the
 * separately licensed software that they have either included with
 * the program or referenced in the documentation.
 * This program is distributed in the hope that it will be useful,  but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
 * the GNU General Public License, version 2.0, for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, write to the Free Software Foundation, Inc.,
 * 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA
 */

import { useEffect, useId, useRef, type MouseEvent, type ReactNode } from 'react';
import { X } from 'lucide-react';

interface ModalProps { title: string; description?: string; onClose: () => void; children: ReactNode; footer?: ReactNode; panelClassName?: string }

const panels = new Map<HTMLDivElement, () => void>();

// Equal z-index backdrops stack in DOM order, even when mounted out of order.
function closeTopModal(event: KeyboardEvent) {
  if (event.key !== 'Escape') return;
  let top: HTMLDivElement | undefined;
  for (const panel of panels.keys()) {
    if (!panel.isConnected) continue;
    if (!top || top.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING) top = panel;
  }
  if (top) panels.get(top)?.();
}

export function Modal({ title, description, onClose, children, footer, panelClassName = '' }: ModalProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Runs once per mount so parent re-renders do not move focus or re-register handlers.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const panel = panelRef.current!;
    panels.set(panel, () => closeRef.current());
    if (panels.size === 1) document.addEventListener('keydown', closeTopModal);
    const focusable = panel.querySelector<HTMLElement>('input, select, textarea, button:not([data-modal-close])');
    focusable?.focus();
    return () => {
      panels.delete(panel);
      if (!panels.size) document.removeEventListener('keydown', closeTopModal);
      previous?.focus?.();
    };
  }, []);
  // The rest of a double or triple click that opened the dialog must not dismiss or submit it.
  const pressed = useRef(false);
  const dropRepeatClick = (event: MouseEvent) => {
    if (event.detail < 2) pressed.current = true;
    else if (!pressed.current) { event.preventDefault(); event.stopPropagation(); }
  };
  return <div className="modal-backdrop" onMouseDownCapture={dropRepeatClick} onClickCapture={dropRepeatClick} onMouseDown={(event) => {
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    onClose();
  }}>
    <div ref={panelRef} className={`modal-panel ${panelClassName}`} role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <header className="modal-header">
        <div><h2 id={titleId}>{title}</h2>{description && <p>{description}</p>}</div>
        <button type="button" className="icon-button" data-modal-close aria-label="Close dialog" onClick={onClose}><X size={15} /></button>
      </header>
      <div className="modal-body">{children}</div>
      {footer && <footer className="modal-footer">{footer}</footer>}
    </div>
  </div>;
}

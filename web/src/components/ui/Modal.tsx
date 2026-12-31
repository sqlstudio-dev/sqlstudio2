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

const panels: HTMLDivElement[] = [];

export function Modal({ title, description, onClose, children, footer, panelClassName = '' }: ModalProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Runs once per mount so parent re-renders do not move focus or re-register handlers.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const panel = panelRef.current!;
    const underlying = panels.at(-1);
    if (underlying) underlying.inert = true;
    panels.push(panel);
    const focusable = panel.querySelector<HTMLElement>('input, select, textarea, button:not([data-modal-close])');
    focusable?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && panels.at(-1) === panel) closeRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      const wasTop = panels.at(-1) === panel;
      panels.splice(panels.indexOf(panel), 1);
      if (wasTop) {
        const next = panels.at(-1);
        if (next) next.inert = false;
        previous?.focus?.();
      }
    };
  }, []);
  // The rest of a double or triple click that opened the dialog must not dismiss or submit it.
  const pressed = useRef(false);
  const dropRepeatClick = (event: MouseEvent) => {
    if (event.detail < 2) pressed.current = true;
    else if (!pressed.current) { event.preventDefault(); event.stopPropagation(); }
  };
  return <div className="modal-backdrop" onMouseDownCapture={dropRepeatClick} onClickCapture={dropRepeatClick} onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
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

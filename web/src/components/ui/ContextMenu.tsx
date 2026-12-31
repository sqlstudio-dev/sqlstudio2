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

import { Fragment, useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';

export interface ContextMenuItem<T extends string> { id: T; label: string; icon?: ReactNode; disabled?: string; separatorBefore?: boolean }

interface ContextMenuProps<T extends string> {
  label: string;
  items: ContextMenuItem<T>[];
  x: number; y: number;
  onChoose: (id: T) => void;
  /** Escape, Tab, a click outside or a resize; the caller returns focus to the trigger. `press` is the click outside. */
  onClose: (press?: PointerEvent) => void;
}

/**
 * A context menu (WAI-ARIA menu pattern): opens with focus on the first usable item; arrow keys, Home and End move,
 * Enter or Space chooses. Disabled items stay visible and say why in their title and description.
 */
export function ContextMenu<T extends string>({ label, items, x, y, onChoose, onClose }: ContextMenuProps<T>) {
  const menuRef = useRef<HTMLUListElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; }, [onClose]);

  // Keep the whole menu on screen.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const bounds = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - bounds.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - bounds.height - 8))}px`;
  }, [x, y]);

  useEffect(() => {
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus();
    const onPointer = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) closeRef.current(event); };
    const close = () => closeRef.current();
    document.addEventListener('pointerdown', onPointer);
    window.addEventListener('resize', close);
    return () => { document.removeEventListener('pointerdown', onPointer); window.removeEventListener('resize', close); };
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const entries = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const index = entries.indexOf(document.activeElement as HTMLElement);
    const move = (to: number) => { event.preventDefault(); entries[(to + entries.length) % entries.length]?.focus(); };
    if (event.key === 'ArrowDown') move(index + 1);
    else if (event.key === 'ArrowUp') move(index - 1);
    else if (event.key === 'Home') move(0);
    else if (event.key === 'End') move(entries.length - 1);
    else if (event.key === 'Escape' || event.key === 'Tab') { event.preventDefault(); onClose(); }
  };

  const choose = (item: ContextMenuItem<T>) => { if (!item.disabled) onChoose(item.id); };
  return <ul ref={menuRef} className="tree-menu" role="menu" aria-label={label} style={{ left: x, top: y }} onKeyDown={onKeyDown}>
    {items.map((item) => <Fragment key={item.id}>
      {item.separatorBefore && <li role="separator" className="tree-menu-separator" />}
      <li role="menuitem" tabIndex={-1} className={item.icon ? 'with-icon' : undefined} aria-disabled={item.disabled ? true : undefined} title={item.disabled}
        aria-description={item.disabled} onClick={() => choose(item)}
        onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(item); } }}>
        {item.icon ? <>{item.icon}<span>{item.label}</span></> : item.label}
      </li>
    </Fragment>)}
  </ul>;
}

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

import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type MouseEvent } from 'react';
import type { ConnectionProfile } from '../../models/sql';
import { toolLabels, type WorkspaceTool } from '../../models/workspace';

interface TreeActionsMenuProps {
  connection: ConnectionProfile;
  /** The tools this connection's engine opens in (see toolsFor). */
  tools: readonly WorkspaceTool[];
  x: number; y: number;
  /** The element that opened the menu, if it also takes a double click. A click on it does not close the menu. */
  trigger?: HTMLElement;
  /** The second click of a double click on the trigger, when it lands on the menu that the first one opened. */
  onDoubleClick?: () => void;
  onChoose: (tool: WorkspaceTool) => void;
  onEdit?: () => void;
  onShare?: () => void;
  /** Escape, Tab or a click outside; the caller returns focus to the trigger. */
  onClose: () => void;
}

/** A connection's actions (WAI-ARIA menu pattern): arrow keys, Home and End move, Enter or Space chooses. */
export function TreeActionsMenu({ connection, tools, x, y, trigger, onDoubleClick, onChoose, onEdit, onShare, onClose }: TreeActionsMenuProps) {
  const menuRef = useRef<HTMLUListElement>(null);
  const closeRef = useRef(onClose);
  const triggerRef = useRef(trigger);
  useEffect(() => { closeRef.current = onClose; triggerRef.current = trigger; }, [onClose, trigger]);
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const bounds = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - bounds.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - bounds.height - 8))}px`;
  }, [x, y]);

  useEffect(() => {
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !triggerRef.current?.contains(target)) closeRef.current();
    };
    document.addEventListener('pointerdown', onPointer);
    const close = () => closeRef.current();
    window.addEventListener('resize', close);
    return () => { document.removeEventListener('pointerdown', onPointer); window.removeEventListener('resize', close); };
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const index = items.indexOf(document.activeElement as HTMLElement);
    const move = (to: number) => { event.preventDefault(); items[(to + items.length) % items.length]?.focus(); };
    if (event.key === 'ArrowDown') move(index + 1);
    else if (event.key === 'ArrowUp') move(index - 1);
    else if (event.key === 'Home') move(0);
    else if (event.key === 'End') move(items.length - 1);
    else if (event.key === 'Escape' || event.key === 'Tab') { event.preventDefault(); onClose(); }
  };

  const onClickCapture = (event: MouseEvent<HTMLUListElement>) => {
    // A finger aims at the item it sees, so a tap always chooses.
    const touch = 'pointerType' in event.nativeEvent && event.nativeEvent.pointerType === 'touch';
    if (!onDoubleClick || event.detail < 2 || touch) return;
    event.stopPropagation();
    onDoubleClick();
  };

  return <ul ref={menuRef} className="tree-menu" role="menu" aria-label={`Open ${connection.name}`} style={{ left: x, top: y }} onKeyDown={onKeyDown} onClickCapture={onClickCapture}>
    {tools.map((tool) => <li key={tool} role="menuitem" tabIndex={-1}
      onClick={() => onChoose(tool)}
      onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onChoose(tool); } }}>
      Open in {toolLabels[tool]}
    </li>)}
    {onEdit && <li role="menuitem" tabIndex={-1} onClick={onEdit} onKeyDown={(event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onEdit(); }
    }}>Edit connection</li>}
    {onShare && <li role="menuitem" tabIndex={-1} onClick={onShare} onKeyDown={(event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onShare(); }
    }}>AI agent access (MCP)…</li>}
  </ul>;
}

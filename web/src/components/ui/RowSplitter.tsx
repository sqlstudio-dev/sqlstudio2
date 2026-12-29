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

import { useEffect, useRef, useState } from 'react';
import { GripHorizontal } from 'lucide-react';

/** The height of the part above the splitter as laid out now, and the range it may take. */
export interface SplitBounds { value: number; min: number; max: number }

interface RowSplitterProps {
  label: string;
  /** The last measured bounds, for assistive technology. */
  bounds: SplitBounds;
  /** Reads the bounds from the layout; gestures start from what is on screen, not from a stored size. */
  measure: () => SplitBounds;
  /** The height while dragging; null when the drag ends or is cancelled. */
  onDrag: (height: number | null) => void;
  /** A height the user settled on. */
  onCommit: (height: number) => void;
  onReset: () => void;
}

/** Movement, in pixels, below which a press is still a click. */
const DRAG_THRESHOLD = 3;

const clamp = (value: number, { min, max }: SplitBounds) => Math.max(min, Math.min(max, Math.round(value)));

/**
 * A horizontal border between two stacked parts: drag it (Escape cancels), use the arrow keys, Home and End, or
 * double-click it for the default. It takes its own strip of the layout, so its hit area never covers either part.
 */
export function RowSplitter({ label, bounds, measure, onDrag, onCommit, onReset }: RowSplitterProps) {
  const drag = useRef<{ pointerId: number; y: number; from: SplitBounds; height: number; moved: boolean } | null>(null);
  const element = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  const finish = (commit: boolean) => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    setDragging(false);
    if (element.current?.hasPointerCapture?.(current.pointerId)) element.current.releasePointerCapture(current.pointerId);
    // A click keeps the stored size, which may be larger than a small window can show.
    if (commit && current.height !== current.from.value) onCommit(current.height);
    onDrag(null);
  };
  const cancel = useRef(() => finish(false));
  useEffect(() => { cancel.current = () => finish(false); });

  // The drag leaves focus where it was, so Escape is caught before the focused editor sees it.
  useEffect(() => {
    if (!dragging) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancel.current();
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.documentElement.classList.add('resizing-rows');
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.documentElement.classList.remove('resizing-rows');
    };
  }, [dragging]);

  return <div ref={element} className={`row-splitter${dragging ? ' dragging' : ''}`} role="separator" aria-orientation="horizontal"
    aria-label={label} aria-valuemin={bounds.min} aria-valuemax={bounds.max} aria-valuenow={bounds.value} tabIndex={0}
    onMouseDown={(event) => event.preventDefault()}
    onPointerDown={(event) => {
      // Ctrl+click opens the context menu on macOS, which may swallow the release.
      if (event.button !== 0 || event.ctrlKey || drag.current) return;
      const from = measure();
      drag.current = { pointerId: event.pointerId, y: event.clientY, from, height: from.value, moved: false };
      event.currentTarget.setPointerCapture?.(event.pointerId);
      setDragging(true);
    }}
    onPointerMove={(event) => {
      const current = drag.current;
      if (current?.pointerId !== event.pointerId) return;
      // The release was lost: do not follow a pointer with no button held.
      if (!(event.buttons & 1)) { finish(false); return; }
      if (!current.moved && Math.abs(event.clientY - current.y) < DRAG_THRESHOLD) return;
      current.moved = true;
      const height = clamp(current.from.value + event.clientY - current.y, current.from);
      if (height === current.height) return;
      current.height = height;
      onDrag(height);
    }}
    onPointerUp={(event) => { if (drag.current?.pointerId === event.pointerId) finish(true); }}
    onPointerCancel={() => finish(false)}
    onLostPointerCapture={() => finish(false)}
    onDoubleClick={onReset}
    onKeyDown={(event) => {
      const now = measure();
      const step = event.shiftKey ? 80 : 20;
      let next: number;
      if (event.key === 'ArrowUp') next = now.value - step;
      else if (event.key === 'ArrowDown') next = now.value + step;
      else if (event.key === 'Home') next = now.min;
      else if (event.key === 'End') next = now.max;
      else return;
      event.preventDefault();
      next = clamp(next, now);
      if (next !== now.value) onCommit(next);
    }}>
    <span className="row-splitter-grip" aria-hidden="true"><GripHorizontal size={12} /></span>
  </div>;
}

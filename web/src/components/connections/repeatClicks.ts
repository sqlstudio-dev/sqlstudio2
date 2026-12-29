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

export interface ClickPoint { x: number; y: number }

/** How long a further click at the same point still belongs to a double or triple click (the usual system default). */
export const repeatClickMs = 500;
const slopPx = 4;

const isNear = (event: MouseEvent, point: ClickPoint) => Math.hypot(event.clientX - point.x, event.clientY - point.y) <= slopPx;

/**
 * Lets a repeated click pass through an element that has just appeared under the pointer, so it reaches what was
 * clicked first. Ends when the pointer moves away or the time is over. Returns the cleanup.
 */
export function passRepeatClicksThrough(element: HTMLElement, point: ClickPoint): () => void {
  element.style.pointerEvents = 'none';
  const stop = () => {
    clearTimeout(timer);
    window.removeEventListener('pointermove', onMove);
    element.style.pointerEvents = '';
  };
  const onMove = (event: PointerEvent) => { if (!isNear(event, point)) stop(); };
  const timer = setTimeout(stop, repeatClickMs);
  window.addEventListener('pointermove', onMove);
  return stop;
}

/**
 * Drops the rest of a triple click, which would otherwise dismiss or submit the dialog that a double click opened.
 * Clicks elsewhere and keyboard activation (detail 0) are not affected.
 */
export function dropRepeatClicks(point: ClickPoint): void {
  const stop = () => {
    clearTimeout(timer);
    window.removeEventListener('mousedown', onMouse, true);
    window.removeEventListener('click', onMouse, true);
  };
  const onMouse = (event: MouseEvent) => {
    if (event.detail === 0) return;
    if (!isNear(event, point)) { stop(); return; }
    event.preventDefault();
    event.stopPropagation();
    clearTimeout(timer);
    timer = setTimeout(stop, repeatClickMs);
  };
  let timer = setTimeout(stop, repeatClickMs);
  window.addEventListener('mousedown', onMouse, true);
  window.addEventListener('click', onMouse, true);
}

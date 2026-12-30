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

import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorSplit } from '../src/components/sql-editor/EditorSplit';
import { reloadEditorSettings } from '../src/editor/persistence';

const KEY = 'endless.editor.queryHeight';
const DEFAULT = 200;
/** Height shared by the two parts; jsdom has no layout, so the flex rules of console.css are imitated here. */
let room = 600;
let resized: () => void = () => undefined;

const paneHeight = () => {
  const basis = parseFloat(document.querySelector<HTMLElement>('.sql-editor-pane')!.style.flexBasis) || DEFAULT;
  return Math.max(120, Math.min(basis, room - 120));
};
const splitter = () => screen.getByRole('separator', { name: 'Query and results height' });
const now = () => Number(splitter().getAttribute('aria-valuenow'));
// jsdom has no PointerEvent, so the fields the splitter reads are set on the plain event.
const pointer = (type: 'pointerDown' | 'pointerMove' | 'pointerUp' | 'pointerCancel' | 'lostPointerCapture', clientY: number,
  { button = 0, buttons = type === 'pointerDown' || type === 'pointerMove' ? 1 : 0, ctrlKey = false } = {}) => {
  const event = createEvent[type](splitter());
  Object.defineProperties(event, { clientY: { value: clientY }, pointerId: { value: 1 }, button: { value: button }, buttons: { value: buttons }, ctrlKey: { value: ctrlKey } });
  fireEvent(splitter(), event);
};
const drag = (from: number, to: number) => { pointer('pointerDown', from); pointer('pointerMove', to); pointer('pointerUp', to); };
const mount = () => render(<EditorSplit editor={<textarea aria-label="Query" />} results={<p>rows</p>} busy={false} />);
const resizeWindow = (height: number) => act(() => { room = height; resized(); });

beforeEach(() => {
  room = 600;
  localStorage.clear();
  reloadEditorSettings();
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('sql-editor-pane') ? paneHeight() : this.classList.contains('sql-editor-results') ? room - paneHeight() : 0;
  });
  vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { resized = callback; } observe() { /* noop */ } disconnect() { /* noop */ } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Border between the query and its results', () => {
  it('is a labelled, focusable separator that reports the laid-out height and range', () => {
    mount();
    expect(splitter().getAttribute('aria-orientation')).toBe('horizontal');
    expect(splitter().tabIndex).toBe(0);
    expect([now(), splitter().getAttribute('aria-valuemin'), splitter().getAttribute('aria-valuemax')]).toEqual([DEFAULT, '120', '480']);
  });

  it('follows a drag, keeps both minimums and stores the size when the drag ends', () => {
    mount();
    pointer('pointerDown', 300);
    pointer('pointerMove', 350);
    expect(now()).toBe(250);
    expect(localStorage.getItem(KEY)).toBeNull();
    pointer('pointerMove', 900);
    expect(now()).toBe(480);
    pointer('pointerMove', 0);
    expect(now()).toBe(120);
    pointer('pointerMove', 340);
    pointer('pointerUp', 340);
    expect(localStorage.getItem(KEY)).toBe('240');
    pointer('pointerMove', 500);
    expect(now()).toBe(240);
  });

  it('ignores other mouse buttons, and a click without movement stores nothing', () => {
    mount();
    pointer('pointerDown', 300, { button: 2, buttons: 2 });
    pointer('pointerMove', 400);
    expect(now()).toBe(DEFAULT);
    drag(300, 300);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('returns to the earlier size on Escape, which the focused editor does not see', () => {
    mount();
    drag(300, 360);
    const seen = vi.fn();
    const query = screen.getByRole('textbox', { name: 'Query' });
    query.addEventListener('keydown', seen);
    query.focus();
    pointer('pointerDown', 300);
    pointer('pointerMove', 400);
    expect(now()).toBe(360);
    expect(document.documentElement.classList.contains('resizing-rows')).toBe(true);
    fireEvent.keyDown(query, { key: 'Escape' });
    expect(now()).toBe(260);
    expect(seen).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(query);
    pointer('pointerMove', 420);
    pointer('pointerUp', 420);
    expect(now()).toBe(260);
    expect(localStorage.getItem(KEY)).toBe('260');
    expect(document.documentElement.classList.contains('resizing-rows')).toBe(false);
    fireEvent.keyDown(query, { key: 'Escape' });
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('returns to the earlier size when the system cancels the pointer', () => {
    mount();
    pointer('pointerDown', 300);
    pointer('pointerMove', 400);
    pointer('pointerCancel', 400);
    expect(now()).toBe(DEFAULT);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('returns to the earlier size when the capture or the release is lost', () => {
    mount();
    pointer('pointerDown', 300);
    pointer('pointerMove', 400);
    pointer('lostPointerCapture', 400);
    expect(now()).toBe(DEFAULT);
    pointer('pointerDown', 300);
    pointer('pointerMove', 400);
    pointer('pointerMove', 420, { buttons: 0 });
    expect(now()).toBe(DEFAULT);
    pointer('pointerMove', 440);
    expect(now()).toBe(DEFAULT);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('does not start a drag on Ctrl+click, the context menu gesture of macOS', () => {
    mount();
    pointer('pointerDown', 300, { ctrlKey: true });
    pointer('pointerMove', 400);
    expect(now()).toBe(DEFAULT);
    expect(document.documentElement.classList.contains('resizing-rows')).toBe(false);
  });

  it('captures the pointer, so the drag continues over the other parts', () => {
    mount();
    const capture = vi.fn();
    splitter().setPointerCapture = capture;
    pointer('pointerDown', 300);
    expect(capture).toHaveBeenCalledWith(1);
  });

  it('cleans up when it is removed during a drag', () => {
    const { unmount } = mount();
    pointer('pointerDown', 300);
    pointer('pointerMove', 400);
    unmount();
    expect(document.documentElement.classList.contains('resizing-rows')).toBe(false);
    const seen = vi.fn();
    document.body.addEventListener('keydown', seen, { once: true });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('moves with the arrow keys, in larger steps with Shift, and to its ends', () => {
    mount();
    const press = (key: string, shiftKey = false) => { fireEvent.keyDown(splitter(), { key, shiftKey }); return now(); };
    expect(press('ArrowDown')).toBe(220);
    expect(press('ArrowDown', true)).toBe(300);
    expect(press('ArrowUp')).toBe(280);
    expect(press('ArrowUp', true)).toBe(200);
    expect(press('End')).toBe(480);
    expect(press('ArrowDown')).toBe(480);
    expect(press('Home')).toBe(120);
    expect(press('ArrowUp')).toBe(120);
    expect(localStorage.getItem(KEY)).toBe('120');
  });

  it('restores the default size on double-click', () => {
    mount();
    drag(300, 400);
    expect(now()).toBe(300);
    fireEvent.doubleClick(splitter());
    expect(now()).toBe(DEFAULT);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('shows less in a small window without losing the chosen size', () => {
    mount();
    drag(300, 500);
    expect(now()).toBe(400);
    resizeWindow(400);
    expect([now(), splitter().getAttribute('aria-valuemax')]).toEqual([280, '280']);
    fireEvent.keyDown(splitter(), { key: 'ArrowDown' });
    drag(300, 300);
    drag(300, 298);
    expect(localStorage.getItem(KEY)).toBe('400');
    resizeWindow(600);
    expect(now()).toBe(400);
  });

  it('is remembered after a restart and ignores a damaged value', () => {
    mount();
    drag(300, 350);
    cleanup();
    reloadEditorSettings();
    mount();
    expect(now()).toBe(250);
    cleanup();
    localStorage.setItem(KEY, '"tall"');
    reloadEditorSettings();
    mount();
    expect(now()).toBe(DEFAULT);
  });
});

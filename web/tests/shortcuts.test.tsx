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

import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { shortcutTitle, shownShortcut, spokenShortcut } from '../src/host/shortcuts';
import { describeShortcutsOn, openEditor, USER_AGENTS } from './support/shortcutsOn';

// CodeMirror reads the platform once, when it loads: this file is macOS throughout.
vi.hoisted(() => {
  Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
  Object.defineProperty(navigator, 'vendor', { value: 'Apple Computer, Inc.', configurable: true });
});

describe('shortcut text', () => {
  it.each([
    ['Ctrl+Enter', '⌘↵', 'Command+Enter'],
    ['Ctrl+Shift+Enter', '⇧⌘↵', 'Shift+Command+Enter'],
    ['Ctrl+S', '⌘S', 'Command+S'],
    ['Ctrl+Shift+Z', '⇧⌘Z', 'Shift+Command+Z'],
    ['Ctrl+,', '⌘,', 'Command+Comma'],
    ['Shift+Alt+F', '⌥⇧F', 'Option+Shift+F'],
    ['Alt+↑', '⌥↑', 'Option+Up Arrow'],
    ['Ctrl+wheel', '⌘ wheel', 'Command+wheel'],
  ])('writes %s as %s on macOS, announces it as %s, and leaves it unchanged elsewhere', (shortcut, shown, spoken) => {
    expect([shownShortcut(shortcut, true), spokenShortcut(shortcut, true)]).toEqual([shown, spoken]);
    expect([shownShortcut(shortcut, false), spokenShortcut(shortcut, false)]).toEqual([shortcut, shortcut]);
  });

  it('describes a tooltip in words only where it shows symbols', () => {
    expect(shortcutTitle('{Ctrl+wheel} zooms, {Shift+wheel} pans', true))
      .toEqual({ title: '⌘ wheel zooms, ⇧ wheel pans', 'aria-description': 'Command+wheel zooms, Shift+wheel pans' });
    expect(shortcutTitle('Undo ({Ctrl+Z})', false)).toEqual({ title: 'Undo (Ctrl+Z)' });
  });

  it.each([['macOS', true], ['Windows', false]] as const)('recognizes %s', async (platform, mac) => {
    vi.resetModules();
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(USER_AGENTS[platform]);
    expect((await import('../src/host/shortcuts')).isMacOS).toBe(mac);
    vi.restoreAllMocks();
  });
});

describeShortcutsOn('macOS');

const FORMAT = { key: 'Ï', code: 'KeyF', keyCode: 70, shiftKey: true, altKey: true };

describe('Option+Shift+F on macOS, where the key types a character', () => {
  /** An editor of its own; `press` tells whether the character is left to be typed. */
  async function mountEditor(props: { readOnly?: boolean; onFormat?: () => void }) {
    vi.resetModules();
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(USER_AGENTS.macOS);
    const { CodeEditor } = await import('../src/components/sql-editor/CodeEditor');
    const { getEditorSettings } = await import('../src/editor/persistence');
    render(<CodeEditor documentId="d" documentIds={['d']} value="select 1" label="SQL" settings={getEditorSettings()} readOnly={props.readOnly ?? false}
      completion={() => null} onChange={() => undefined} onRun={() => undefined} onFormat={props.onFormat} onCursor={() => undefined} />);
    const content = document.querySelector<HTMLElement>('.cm-content')!;
    return { content, press: (init: object = {}) => fireEvent.keyDown(content, { ...FORMAT, ...init }) };
  }

  it('formats the SQL Editor', async () => {
    const view = await openEditor('macOS', 'select 1 from orders');
    expect(fireEvent.keyDown(view.contentDOM, FORMAT)).toBe(false);
    await waitFor(() => expect(view.state.doc.toString()).toMatch(/\n/), { timeout: 5000 });
  });

  it('formats once while the keys are held, and types nothing', async () => {
    const onFormat = vi.fn();
    const { press } = await mountEditor({ onFormat });
    expect([press(), press({ repeat: true }), press({ repeat: true })]).toEqual([false, false, false]);
    expect(onFormat).toHaveBeenCalledTimes(1);
  });

  // The key codes and positions WKWebView reports for these layouts.
  it('follows the keyboard layout', async () => {
    const onFormat = vi.fn();
    const { press } = await mountEditor({ onFormat });
    expect(press({ key: 'Û', code: 'KeyF', keyCode: 85 })).toBe(true); // Dvorak: U is where F is on a US keyboard
    expect(onFormat).not.toHaveBeenCalled();
    expect(press({ code: 'KeyY', keyCode: 70 })).toBe(false); // Dvorak: F
    expect(onFormat).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Command', { metaKey: true }], ['Control', { ctrlKey: true }], ['no Shift', { shiftKey: false }], ['no Option', { altKey: false }],
  ])('leaves the key alone with %s', async (_, modifiers) => {
    const onFormat = vi.fn();
    const { press } = await mountEditor({ onFormat });
    press(modifiers);
    expect(onFormat).not.toHaveBeenCalled();
  });

  it('leaves the key to an input method that is composing', async () => {
    const onFormat = vi.fn();
    const { content, press } = await mountEditor({ onFormat });
    fireEvent.compositionStart(content);
    expect(press({ isComposing: true })).toBe(true);
    expect(onFormat).not.toHaveBeenCalled();
  });

  it('types the character where nothing can be formatted', async () => {
    const onFormat = vi.fn();
    expect((await mountEditor({ readOnly: true, onFormat })).press()).toBe(true);
    expect(onFormat).not.toHaveBeenCalled();
    cleanup();
    expect((await mountEditor({})).press()).toBe(true);
  });
});

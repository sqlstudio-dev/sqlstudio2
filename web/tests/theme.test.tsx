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

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { AppProviders } from '../src/AppProviders';
import { sqlApi } from '../src/api/sqlApi';
import { SettingsDialog } from '../src/components/settings/SettingsDialog';
import { getEditorSettings, reloadEditorSettings, updateEditorSettings } from '../src/editor/persistence';
import { startThemeSync } from '../src/settings/theme';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: {
  listPlugins: vi.fn(), listConnections: vi.fn(), createConnection: vi.fn(), deleteConnection: vi.fn(), importConnections: vi.fn(),
  createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn(),
} }));

/** A stand-in for the operating system's light/dark setting, which tests can change. */
function systemScheme(light: boolean) {
  const listeners = new Set<() => void>();
  const query = { get matches() { return light; }, addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener) };
  vi.stubGlobal('matchMedia', vi.fn(() => query));
  return (next: boolean) => { light = next; listeners.forEach((listener) => listener()); };
}

type Bridge = { postMessage: ReturnType<typeof vi.fn> };
const host = window as unknown as { chrome?: { webview?: Bridge } };
const shown = () => ({ theme: document.documentElement.dataset.theme, scheme: document.documentElement.style.colorScheme });

let stop: (() => void) | undefined;
beforeEach(() => { localStorage.clear(); reloadEditorSettings(); });
afterEach(() => {
  stop?.(); stop = undefined; cleanup(); localStorage.clear(); reloadEditorSettings(); vi.unstubAllGlobals(); delete host.chrome;
  delete document.documentElement.dataset.theme; document.documentElement.style.colorScheme = '';
});

describe('colour theme', () => {
  it('starts dark, and keeps a saved choice but not an unknown one', () => {
    expect(getEditorSettings().theme).toBe('dark');
    updateEditorSettings({ theme: 'light' });
    reloadEditorSettings();
    expect(getEditorSettings().theme).toBe('light');
    localStorage.setItem('endless.editor.settings', JSON.stringify({ theme: 'sepia', fontSize: 15 }));
    reloadEditorSettings();
    expect(getEditorSettings()).toMatchObject({ theme: 'dark', fontSize: 15 });
  });

  it('shows the saved theme from the start, follows changes and the system, and tells the native host', () => {
    host.chrome = { webview: { postMessage: vi.fn() } };
    const setSystem = systemScheme(true);
    updateEditorSettings({ theme: 'light' });
    stop = startThemeSync();
    expect(shown()).toEqual({ theme: 'light', scheme: 'light' });
    expect(host.chrome.webview!.postMessage).toHaveBeenLastCalledWith('endless.host:theme-light');
    updateEditorSettings({ theme: 'dark' });
    expect(shown()).toEqual({ theme: 'dark', scheme: 'dark' });
    expect(host.chrome.webview!.postMessage).toHaveBeenLastCalledWith('endless.host:theme-dark');
    updateEditorSettings({ theme: 'system' });
    expect(shown().theme).toBe('light');
    setSystem(false);
    expect(shown().theme).toBe('dark');
    updateEditorSettings({ fontSize: 18 });  // unrelated changes do not notify again
    expect(host.chrome.webview!.postMessage).toHaveBeenCalledTimes(4);
    stop();
    stop = undefined;
    setSystem(true);
    expect(shown().theme).toBe('dark');
  });

  it('is chosen in Settings under Appearance', () => {
    stop = startThemeSync();
    render(<SettingsDialog onClose={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Appearance' }));
    const choice = screen.getByLabelText('Color theme');
    expect((choice as HTMLSelectElement).value).toBe('dark');
    fireEvent.change(choice, { target: { value: 'light' } });
    expect(shown().theme).toBe('dark');  // a draft until applied
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(getEditorSettings().theme).toBe('light');
    expect(shown().theme).toBe('light');
  });

  it('is switched from the View menu, which marks the current choice', async () => {
    vi.mocked(sqlApi.listPlugins).mockResolvedValue([]);
    vi.mocked(sqlApi.listConnections).mockResolvedValue([]);
    stop = startThemeSync();
    render(<AppProviders><App /></AppProviders>);
    await act(async () => undefined);
    const view = () => { fireEvent.click(screen.getByRole('menuitem', { name: 'View' })); return screen.getByRole('menu', { name: 'View' }); };
    view();
    expect(screen.getByRole('menuitemcheckbox', { name: 'Dark Theme' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Light Theme' }));
    expect(getEditorSettings().theme).toBe('light');
    expect(shown().theme).toBe('light');
    view();
    expect(screen.getByRole('menuitemcheckbox', { name: 'Light Theme' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('menuitemcheckbox', { name: 'Dark Theme' }).getAttribute('aria-checked')).toBe('false');
  });
});

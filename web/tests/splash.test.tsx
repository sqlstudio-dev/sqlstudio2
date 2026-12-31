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

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { AppProviders } from '../src/AppProviders';
import { sqlApi } from '../src/api/sqlApi';
import { SPLASH_MINIMUM_MS } from '../src/components/ui/SplashScreen';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: {
  listPlugins: vi.fn(), listConnections: vi.fn(), createConnection: vi.fn(), deleteConnection: vi.fn(), importConnections: vi.fn(),
  createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn(),
} }));

type Bridge = { postMessage: ReturnType<typeof vi.fn> };
const host = window as unknown as { chrome?: { webview?: Bridge }; webkit?: { messageHandlers?: { endlessHost?: Bridge } } };

afterEach(() => { cleanup(); vi.clearAllMocks(); delete host.chrome; delete host.webkit; vi.useRealTimers(); vi.restoreAllMocks(); });

/** Plugins and connections that arrive when `release` is called, as a slow backend start-up would deliver them. */
function slowBackend() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  vi.mocked(sqlApi.listPlugins).mockImplementation(async () => { await ready; return []; });
  vi.mocked(sqlApi.listConnections).mockImplementation(async () => { await ready; return []; });
  return () => act(async () => { release(); await ready; });
}

describe('start-up splash', () => {
  it('keeps Settings opened with the keyboard inert until startup finishes', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(SPLASH_MINIMUM_MS + 1);
    const release = slowBackend();
    render(<AppProviders><App /></AppProviders>);
    fireEvent.keyDown(window, { key: ',', ctrlKey: true });
    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    expect(dialog.closest('[inert]')).toBeTruthy();
    await release();
    expect(dialog.isConnected).toBe(true);
    expect(dialog.closest('[inert]')).toBeNull();
  });

  it('blurs the inert app under the splash until the connections are loaded and the minimum time has passed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const release = slowBackend();
    const { container } = render(<AppProviders><App /></AppProviders>);
    const frame = container.querySelector('.app-frame')!;
    expect(frame.classList.contains('app-starting')).toBe(true);
    expect(frame.hasAttribute('inert')).toBe(true);
    expect(frame.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('status', { name: /Connecting to the backend/ })).toBeTruthy();
    expect(screen.getByAltText('MySQL Studio').getAttribute('srcset')).toContain('splash@2x.png 2x');
    await release();
    expect(frame.classList.contains('app-starting')).toBe(true);  // loaded quickly: the splash still shows its minimum time
    act(() => { vi.advanceTimersByTime(SPLASH_MINIMUM_MS); });
    expect(frame.classList.contains('app-starting')).toBe(false);
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(screen.getByRole('status', { name: 'Loaded' })).toBeTruthy();  // fading out
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.queryByAltText('MySQL Studio')).toBeNull();
  });

  it('leaves as soon as everything is loaded once the minimum time has passed', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(SPLASH_MINIMUM_MS + 1);
    const release = slowBackend();
    const { container } = render(<AppProviders><App /></AppProviders>);
    expect(container.querySelector('.app-frame')!.classList.contains('app-starting')).toBe(true);
    await release();
    expect(container.querySelector('.app-frame')!.classList.contains('app-starting')).toBe(false);
  });

  it('also leaves when the backend cannot be reached, so its error is visible', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(SPLASH_MINIMUM_MS + 1);
    vi.mocked(sqlApi.listPlugins).mockRejectedValue(new Error('Failed to fetch'));
    vi.mocked(sqlApi.listConnections).mockRejectedValue(new Error('Failed to fetch'));
    const { container } = render(<AppProviders><App /></AppProviders>);
    await waitFor(() => expect(container.querySelector('.app-frame')!.classList.contains('app-starting')).toBe(false));
  });

  it('tells the native host its splash is painted, on each platform bridge', async () => {
    host.chrome = { webview: { postMessage: vi.fn() } };
    slowBackend();
    render(<AppProviders><App /></AppProviders>);
    await waitFor(() => expect(host.chrome!.webview!.postMessage).toHaveBeenCalledWith('endless.host:splash-shown'));
    cleanup();
    delete host.chrome;
    host.webkit = { messageHandlers: { endlessHost: { postMessage: vi.fn() } } };
    render(<AppProviders><App /></AppProviders>);
    await waitFor(() => expect(host.webkit!.messageHandlers!.endlessHost!.postMessage).toHaveBeenCalledWith('splash-shown'));
  });

  it('sends nothing in a browser', async () => {
    slowBackend();
    expect(() => render(<AppProviders><App /></AppProviders>)).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
});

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

import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '../src/api/apiRuntime';
import { McpConsent } from '../src/components/connections/McpConsent';

vi.mock('../src/api/apiRuntime', () => ({ apiRuntime: { credential: 'desktop' }, apiFetch: vi.fn() }));

afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks(); });

const query = { id: 'random-1', client: 'Untrusted\u202eclient', name: 'Prod', type: 'postgresql',
  host: 'db.internal', port: 5432, username: 'reader', database: 'main', tool: 'run_query',
  input: { sql: 'SELECT 1 /* \u200b */', max_rows: 5 } };

function mount() {
  // Emulate the native top-layer dialog methods on jsdom versions without them.
  HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
  HTMLDialogElement.prototype.close ??= function () { this.open = false; };
  const polls: { signal: AbortSignal; reply: (value: unknown) => void; path: string }[] = [];
  const decisions: unknown[] = [];
  vi.mocked(apiFetch).mockImplementation((path, options) => {
    if (options?.method === 'POST') {
      decisions.push(JSON.parse(String(options.body)));
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return new Promise(resolve => polls.push({ path, signal: options!.signal!, reply: data => resolve(Response.json(data)) }));
  });
  const view = render(<StrictMode><McpConsent /></StrictMode>);
  return { polls, decisions, ...view };
}

describe('external consent', () => {
  it('keeps one active poll, ignores stale replies, shows hidden characters and withdraws a cancelled request', async () => {
    const { polls, decisions, unmount } = mount();
    expect(polls).toHaveLength(2);
    expect(polls[0].signal.aborted).toBe(true);
    await act(async () => polls[0].reply(query));
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => polls[1].reply(query));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Untrusted⟦U+202E⟧client');
    expect(dialog.textContent).toContain('db.internal:5432 as reader');
    expect(screen.getByLabelText('SQL').textContent).toBe('SELECT 1 /* ⟦U+200B⟧ */');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: "Don't allow" }));
    expect(polls[2].path).toContain('current=random-1');
    await act(async () => polls[2].reply(null));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(decisions).toEqual([]);
    unmount();
    expect(polls.every(p => p.signal.aborted)).toBe(true);
  });

  it('warns about clipped SQL and schema requests using the original line and character counts', async () => {
    Object.defineProperty(HTMLPreElement.prototype, 'scrollHeight', { configurable: true, get: () => 500 });
    try {
      const { polls } = mount();
      const sql = "SELECT '\u200b'\nFROM items";
      await act(async () => polls[1].reply({ ...query, input: { sql, max_rows: null } }));
      expect(screen.getByText(`2 lines, ${sql.length} characters. Scroll to see all of it.`)).toBeTruthy();
      const input = { schema: 'sales', table: 'orders' };
      await act(async () => polls[2].reply({ ...query, id: 'random-2', tool: 'inspect_schema', input }));
      expect(screen.getByText(`4 lines, ${JSON.stringify(input, null, 2).length} characters. Scroll to see all of it.`)).toBeTruthy();
    } finally {
      Reflect.deleteProperty(HTMLPreElement.prototype, 'scrollHeight');
    }
  });

  it.each([true, false])('answers only the currently displayed schema request (allow=%s)', async allow => {
    vi.useFakeTimers();
    const { polls, decisions } = mount();
    await act(async () => polls[1].reply({ ...query, tool: 'inspect_schema', input: { schema: 'sales', table: 'orders' } }));
    expect(JSON.parse(screen.getByLabelText('Schema request').textContent!)).toEqual({ schema: 'sales', table: 'orders' });
    if (allow) act(() => { vi.advanceTimersByTime(700); });
    fireEvent.click(screen.getByRole('button', { name: allow ? 'Allow' : "Don't allow" }));
    expect(decisions).toEqual([{ id: query.id, allow }]);
    await act(async () => polls[2].reply({ ...query, id: 'new' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: "Don't allow" }));
  });

  it('ignores a second Allow click for the first 700 ms of each new prompt', async () => {
    vi.useFakeTimers();
    const { polls, decisions } = mount();
    const clickAllow = () => fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
    await act(async () => polls[1].reply(query));
    act(() => { vi.advanceTimersByTime(700); });
    clickAllow();
    await act(async () => polls[2].reply({ ...query, id: 'next' }));
    clickAllow();
    act(() => { vi.advanceTimersByTime(699); });
    clickAllow();
    expect(decisions).toEqual([{ id: query.id, allow: true }]);
    act(() => { vi.advanceTimersByTime(1); });
    clickAllow();
    expect(decisions).toEqual([{ id: query.id, allow: true }, { id: 'next', allow: true }]);
  });

  it('accepts Escape immediately', async () => {
    const { polls, decisions } = mount();
    await act(async () => polls[1].reply(query));
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(decisions).toEqual([{ id: query.id, allow: false }]);
  });
});

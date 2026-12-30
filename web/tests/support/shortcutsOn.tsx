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

import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelDocument } from '../../src/models/modeling';

// Shared by every load of the app, which each platform loads anew.
const sqlApi = {
  listPlugins: vi.fn(), listConnections: vi.fn(), createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn(),
  administrationCatalog: vi.fn(), administrationPage: vi.fn(),
};
const modelsApi = { home: vi.fn(), open: vi.fn(), save: vi.fn(), writeRecovery: vi.fn(), discardRecovery: vi.fn(), designerCapabilities: vi.fn() };

export const USER_AGENTS = {
  macOS: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
  Windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
};

const model: ModelDocument = {
  format: 'endless.sqlmodel', version: 1,
  model: { id: 'm1', name: 'Shop', description: '', author: '', engine: { plugin: 'mysql', version: 'mysql-8.4' }, defaultSchema: 'shop', settings: {},
    createdAt: '2026-12-01T10:00:00+00:00', modifiedAt: '2026-12-01T10:00:00+00:00', revision: 0 },
  schemas: [{ id: 's1', name: 'shop', tables: [] }],
  diagrams: [{ id: 'd1', name: 'Main diagram', placements: [], viewport: { x: 0, y: 0, zoom: 1 } }],
};
const summary = { path: '/models/Shop.sqlmodel', name: 'Shop', engine: 'mysql', engineVersion: 'mysql-8.4', schemaCount: 1, tableCount: 0, diagramCount: 1 };

/** Loads and mounts the app as the given platform's browser would: the platform is decided once, when the modules load. */
export async function mountOn(platform: keyof typeof USER_AGENTS) {
  vi.resetModules();
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(USER_AGENTS[platform]);
  vi.doMock('../../src/api/sqlApi', () => ({ sqlApi }));
  vi.doMock('../../src/api/modelsApi', () => ({ modelsApi }));
  const { default: App } = await import('../../src/App');
  const { AppProviders } = await import('../../src/AppProviders');
  sqlApi.listPlugins.mockResolvedValue([{ id: 'mysql', name: 'MySQL', defaultPort: 3306, watermark: 'mysql', driver: 'PyMySQL', aliases: [], available: true, unavailableReason: null }]);
  sqlApi.listConnections.mockResolvedValue([{ id: 'c1', name: 'test', type: 'mysql', host: 'localhost', port: 3306, username: 'root', database: 'shop', default: true, lastConnected: null, options: {} }]);
  sqlApi.createSession.mockResolvedValue({ sessionId: 's1', connectionId: 'c1', name: 'test', database: 'shop', host: 'localhost', port: 3306, username: 'root', type: 'mysql' });
  sqlApi.closeSession.mockResolvedValue(undefined);
  sqlApi.administrationCatalog.mockResolvedValue([]);
  modelsApi.home.mockResolvedValue({ directory: '/models', engines: [], recents: [{ ...summary, modifiedAt: '2026-12-01T10:00:00+00:00' }] });
  modelsApi.open.mockResolvedValue({ path: summary.path, document: model, recovery: null, summary });
  modelsApi.designerCapabilities.mockResolvedValue({ type: 'error', error: { reason: 'unsupported', message: 'Not needed here.' } });
  render(<AppProviders><App /></AppProviders>);
  await screen.findByRole('button', { name: 'Open test' });
}
export async function openTool(tool: 'Endless Console' | 'SQL Editor') {
  fireEvent.click(screen.getByRole('button', { name: 'Open test' }));
  fireEvent.click(screen.getByRole('menuitem', { name: `Open in ${tool}` }));
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await screen.findByText('CONNECTED');
}
const texts = (element: HTMLElement) => ({ title: element.title, description: element.getAttribute('aria-description') });

const EXPECTED = {
  macOS: { kbd: '⌘↵', run: 'Run Command+Enter', hint: '⌘↵ to execute', executes: 'Command+Enter executes.', runs: /^Command\+Enter runs/,
    save: '⌘S', saveName: /^Save Model ?Command\+S$/, settings: '⌘,',
    runAll: { title: 'Run all statements (⇧⌘↵)', description: 'Run all statements (Shift+Command+Enter)' },
    redo: { title: 'Redo (⇧⌘Z)', description: 'Redo (Shift+Command+Z)' } },
  Windows: { kbd: 'Ctrl ↵', run: 'Run Ctrl ↵', hint: 'Ctrl/Cmd + Enter to execute', executes: 'Ctrl or Command plus Enter executes.', runs: /^Ctrl or Command plus Enter runs/,
    save: 'Ctrl+S', saveName: /^Save Model ?Ctrl\+S$/, settings: 'Ctrl+,',
    runAll: { title: 'Run all statements (Ctrl+Shift+Enter)', description: null },
    redo: { title: 'Redo (Ctrl+Shift+Z)', description: null } },
};

/** The SQL Editor's CodeMirror view, with this text. */
export async function openEditor(platform: keyof typeof USER_AGENTS, text: string): Promise<EditorView> {
  await mountOn(platform);
  await openTool('SQL Editor');
  await waitFor(() => expect(document.querySelector('.cm-editor')).toBeTruthy());
  const view = EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!;
  act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }));
  return view;
}

/**
 * The shortcuts one platform shows. CodeMirror reads the platform once, when it loads, so each platform has a test file of its
 * own, which sets the platform before anything is imported.
 */
export function describeShortcutsOn(platform: keyof typeof USER_AGENTS) {
  const expected = EXPECTED[platform];
  beforeEach(() => { localStorage.clear(); Element.prototype.scrollIntoView = vi.fn(); });
  // Unmounting closes sessions on a timer; let that finish before the mocks go.
  afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); vi.restoreAllMocks(); });

  describe(`shortcuts shown on ${platform}`, () => {
    it('in the SQL Editor', async () => {
      await mountOn(platform);
      await openTool('SQL Editor');
      const button = await screen.findByRole('button', { name: expected.run });
      expect(button.querySelector('kbd')!.textContent).toBe(expected.kbd);
      expect(texts(screen.getByRole('button', { name: /Run All/ }))).toEqual(expected.runAll);
      await waitFor(() => expect(document.querySelector('.cm-content')?.getAttribute('aria-description')).toMatch(expected.runs));
    });

    it('in the console', async () => {
      await mountOn(platform);
      await openTool('Endless Console');
      expect(screen.getByRole('button', { name: expected.run }).querySelector('kbd')!.textContent).toBe(expected.kbd);
      expect(document.querySelector('.prompt-hint')!.textContent).toContain(expected.hint);
      expect(screen.getByRole('textbox', { name: 'SQL command' }).getAttribute('aria-description')).toContain(expected.executes);
    });

    it('in the File and Edit menus', async () => {
      await mountOn(platform);
      fireEvent.click(screen.getByRole('menuitem', { name: 'File' }));
      expect(screen.getByRole('menuitem', { name: expected.saveName }).querySelector('kbd')!.textContent).toBe(expected.save);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
      expect(screen.getByRole('menuitem', { name: /Settings/ }).querySelector('kbd')!.textContent).toBe(expected.settings);
    });

    it('in the modeling toolbar', async () => {
      await mountOn(platform);
      fireEvent.click(screen.getByRole('button', { name: 'Database Modeling' }));
      fireEvent.click(within(await screen.findByRole('article', { name: 'Shop' })).getByTitle('Open Shop'));
      expect(texts(await screen.findByRole('button', { name: 'Redo' }))).toEqual(expected.redo);
    });

    it('with the same modifier as CodeMirror uses', async () => {
      const view = await openEditor(platform, 'select 1');
      const press = (init: object) => fireEvent.keyDown(view.contentDOM, { key: 'a', code: 'KeyA', keyCode: 65, ...init });
      const [own, other] = platform === 'macOS' ? [{ metaKey: true }, { ctrlKey: true }] : [{ ctrlKey: true }, { metaKey: true }];
      press(other);
      expect(view.state.selection.main.empty).toBe(true);
      press(own);
      expect(view.state.selection.main).toMatchObject({ from: 0, to: 8 });
    });
  });
}

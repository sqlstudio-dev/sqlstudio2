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
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { AppProviders } from '../src/AppProviders';
import { modelsApi } from '../src/api/modelsApi';
import { sqlApi } from '../src/api/sqlApi';
import type { ModelDocument, ModelingHomeData, OpenedModel } from '../src/models/modeling';
import { addDiagram, removeDiagram, removeSchema, renameDiagram, renameSchema } from '../src/modeling/modelCommands';
import { initialModelingState, isModelDirty, modelingReducer } from '../src/modeling/modelingReducer';
import { ModelRecovery } from '../src/modeling/modelRecovery';
import { rememberViewport, withViewports } from '../src/modeling/viewports';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: {
  listPlugins: vi.fn(), listConnections: vi.fn(), createConnection: vi.fn(), deleteConnection: vi.fn(), importConnections: vi.fn(),
  createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn(),
} }));
vi.mock('../src/api/modelsApi', () => ({ modelsApi: {
  home: vi.fn(), files: vi.fn(), create: vi.fn(), open: vi.fn(), read: vi.fn(), save: vi.fn(), saveAs: vi.fn(), rename: vi.fn(), duplicate: vi.fn(),
  importDocument: vi.fn(), remove: vi.fn(), forget: vi.fn(), reveal: vi.fn(), writeRecovery: vi.fn(), discardRecovery: vi.fn(),
  designerCapabilities: vi.fn(), planTable: vi.fn(),
} }));

const PATH = 'C:\\Models\\Shop.sqlmodel';
const documentFor = (name = 'Shop', revision = 0): ModelDocument => ({
  format: 'endless.sqlmodel', version: 1,
  model: { id: 'm1', name, description: '', author: '', engine: { plugin: 'mysql', version: 'mysql-8.4' }, defaultSchema: 'shop', settings: {},
    createdAt: '2026-12-01T10:00:00+00:00', modifiedAt: '2026-12-01T10:00:00+00:00', revision },
  schemas: [{ id: 's1', name: 'shop', tables: [{ id: 't1', definition: { schema: 'shop', name: 'orders', comment: '', options: {}, columns: [], indexes: [],
    foreignKeys: [], triggers: [], partitioning: null } }] }],
  diagrams: [{ id: 'd1', name: 'Main diagram', placements: [], viewport: { x: 0, y: 0, zoom: 1 } }],
});
const opened = (document = documentFor(), recovery: OpenedModel['recovery'] = null): OpenedModel => ({
  path: PATH, document, recovery, summary: { path: PATH, name: document.model.name, engine: 'mysql', engineVersion: 'mysql-8.4', schemaCount: 1, tableCount: 1, diagramCount: 1 },
});
const HOME: ModelingHomeData = {
  directory: 'C:\\Models',
  engines: [{ id: 'mysql', name: 'MySQL', versions: [{ id: 'mysql-8.4', label: 'MySQL 8.4 LTS' }] },
    { id: 'sqlserver', name: 'SQL Server', versions: [{ id: '2022', label: 'SQL Server 2022 (16.x)' }] }],
  recents: [{ path: PATH, name: 'Shop', engine: 'mysql', engineVersion: 'mysql-8.4', schemaCount: 1, tableCount: 1, diagramCount: 1, modifiedAt: '2026-12-01T10:00:00+00:00' },
    { path: 'C:\\Models\\Gone.sqlmodel', name: 'Gone', error: { reason: 'missing', message: 'C:\\Models\\Gone.sqlmodel does not exist.' } }],
};

const mount = () => render(<StrictMode><AppProviders><App /></AppProviders></StrictMode>);
const showModeling = () => fireEvent.click(screen.getByRole('button', { name: 'Database Modeling' }));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.mocked(sqlApi.listPlugins).mockResolvedValue([]);
  vi.mocked(sqlApi.listConnections).mockResolvedValue([]);
  vi.mocked(modelsApi.home).mockResolvedValue(HOME);
  vi.mocked(modelsApi.create).mockImplementation(async (request) => opened(documentFor(request.name)));
  vi.mocked(modelsApi.open).mockResolvedValue(opened());
  vi.mocked(modelsApi.save).mockImplementation(async (path, document) => ({ path, document: { ...document, model: { ...document.model, revision: document.model.revision + 1 } } }));
  vi.mocked(modelsApi.forget).mockResolvedValue({ status: 'removed' });
  vi.mocked(modelsApi.remove).mockResolvedValue({ status: 'deleted' });
  vi.mocked(modelsApi.writeRecovery).mockResolvedValue({ status: 'saved' });
  vi.mocked(modelsApi.discardRecovery).mockResolvedValue({ status: 'discarded' });
  vi.mocked(modelsApi.designerCapabilities).mockResolvedValue({ type: 'error', error: { reason: 'unsupported', message: 'Not needed here.' } });
});
afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

describe('Modeling state', () => {
  it('keeps edits made during save, with undo and redo relative to the revision actually written', () => {
    let state = modelingReducer(initialModelingState, { type: 'MODEL_OPENED', key: 'a', opened: opened() });
    const submitted = documentFor('First edit');
    state = modelingReducer(state, { type: 'MODEL_EDITED', key: 'a', document: submitted });
    state = modelingReducer(state, { type: 'MODEL_EDITED', key: 'a', document: documentFor('Second edit') });
    const saved = documentFor('First edit', 1);
    state = modelingReducer(state, { type: 'MODEL_SAVED', key: 'a', path: PATH, document: saved, submitted });
    expect(state.tabs[0].document.model).toMatchObject({ name: 'Second edit', revision: 1 });
    expect(isModelDirty(state.tabs[0])).toBe(true);
    state = modelingReducer(state, { type: 'MODEL_UNDONE', key: 'a' });
    expect(isModelDirty(state.tabs[0])).toBe(false);
    state = modelingReducer(state, { type: 'MODEL_REDONE', key: 'a' });
    expect(state.tabs[0].document.model.name).toBe('Second edit');
  });

  it('keeps separate diagram cameras in a portable snapshot', () => {
    const original = documentFor();
    const result = addDiagram(original, 'd2', 'Detail');
    if ('error' in result) throw new Error(result.error);
    rememberViewport('m1', 'd1', { x: 10, y: 80, zoom: 2 });
    rememberViewport('m1', 'd2', { x: -40, y: 0, zoom: 0.5 });
    expect(withViewports(result.document).diagrams.map(d => d.viewport)).toEqual([{ x: 10, y: 80, zoom: 2 }, { x: -40, y: 0, zoom: 0.5 }]);
    expect(original.diagrams[0].viewport.zoom).toBe(1);
  });

  it('discards an in-flight recovery write after undo returns the model to its saved state', async () => {
    const saved = modelingReducer(initialModelingState, { type: 'MODEL_OPENED', key: 'a', opened: opened() }).tabs[0];
    let complete!: (response: { status: string }) => void;
    vi.mocked(modelsApi.writeRecovery).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const recovery = new ModelRecovery(0, message => { throw new Error(message); });
    recovery.observe([{ ...saved, document: documentFor('Unsaved') }]);
    await waitFor(() => expect(modelsApi.writeRecovery).toHaveBeenCalledTimes(1));
    recovery.observe([saved]);
    expect(modelsApi.discardRecovery).not.toHaveBeenCalled();
    complete({ status: 'saved' });
    await waitFor(() => expect(modelsApi.discardRecovery).toHaveBeenCalledWith('m1'));
    recovery.stop();
  });

  it('suppresses an obsolete autosave queued while an explicit save was in flight', async () => {
    const saved = modelingReducer(initialModelingState, { type: 'MODEL_OPENED', key: 'a', opened: opened() }).tabs[0];
    const tab = { ...saved, document: documentFor('Changed') };
    const recovery = new ModelRecovery(0, message => { throw new Error(message); });
    let finish!: () => void;
    const operation = recovery.save(tab, () => new Promise<void>(resolve => { finish = resolve; }));
    recovery.observe([tab]);
    await new Promise(resolve => setTimeout(resolve, 5));
    finish();
    await operation;
    await Promise.resolve();
    expect(modelsApi.writeRecovery).not.toHaveBeenCalled();
    recovery.stop();
  });
  it('opens a file once, tracks unsaved changes and recovery, and picks a neighbour when a tab closes', () => {
    let state = modelingReducer(initialModelingState, { type: 'MODEL_OPENED', key: 'a', opened: opened() });
    state = modelingReducer(state, { type: 'MODEL_OPENED', key: 'b', opened: { ...opened(), path: PATH.toUpperCase() } });
    expect(state.tabs.map((tab) => tab.key)).toEqual(['a']);
    state = modelingReducer(state, { type: 'MODEL_OPENED', key: 'c', opened: { ...opened(documentFor('Other')), path: 'C:\\Models\\Other.sqlmodel', recovery: { document: documentFor('Recovered'), savedAt: 'x' } } });
    state = modelingReducer(state, { type: 'MODEL_EDITED', key: 'a', document: documentFor('Renamed') });
    expect(isModelDirty(state.tabs[0])).toBe(true);
    state = modelingReducer(state, { type: 'MODEL_SAVED', key: 'a', path: PATH, submitted: state.tabs[0].document, document: documentFor('Renamed', 1) });
    expect(isModelDirty(state.tabs[0])).toBe(false);
    state = modelingReducer(state, { type: 'RECOVERY_RESOLVED', key: 'c', restore: true });
    expect([state.tabs[1].document.model.name, isModelDirty(state.tabs[1]), state.tabs[1].recovery]).toEqual(['Recovered', true, null]);
    state = modelingReducer(state, { type: 'MODEL_CLOSED', key: 'c' });
    expect(state.activeKey).toBe('a');
    expect(modelingReducer(state, { type: 'MODEL_CLOSED', key: 'a' }).activeKey).toBeNull();
  });

  it('edits objects by id and refuses edits that would lose or duplicate something', () => {
    const document = documentFor();
    const renamed = renameSchema(document, 's1', 'store');
    expect('document' in renamed && [renamed.document.model.defaultSchema, renamed.document.schemas[0].tables[0].definition.schema, renamed.document.schemas[0].tables[0].id])
      .toEqual(['store', 'store', 't1']);
    expect(removeSchema(document, 's1')).toEqual({ error: 'The default schema cannot be removed.' });
    const added = addDiagram(document, 'd2');
    expect('document' in added && added.document.diagrams.map((diagram) => diagram.name)).toEqual(['Main diagram', 'Diagram']);
    expect('document' in added && renameDiagram(added.document, 'd2', 'main DIAGRAM')).toEqual({ error: 'Another diagram is named main DIAGRAM.' });
    expect(removeDiagram(document, 'd1')).toEqual({ error: 'A model keeps at least one diagram.' });
  });
});

describe('Modeling workspace', () => {
  it('opens without a connection, creates a model, saves it with Ctrl+S and keeps it while Connections is shown', async () => {
    mount();
    showModeling();
    expect(await screen.findByRole('heading', { name: 'Models' })).toBeTruthy();
    expect(sqlApi.createSession).not.toHaveBeenCalled();
    const recents = screen.getByRole('region', { name: 'Recent models' });
    expect((await within(recents).findByRole('article', { name: 'Shop' })).textContent).toContain('mysql · mysql-8.4');
    expect(within(recents).getByRole('article', { name: 'Gone' }).textContent).toContain('does not exist');

    fireEvent.click(screen.getByRole('button', { name: /New Model/ }));
    const dialog = screen.getByRole('dialog', { name: 'New Model' });
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Billing' } });
    fireEvent.change(within(dialog).getByLabelText('Target engine'), { target: { value: 'sqlserver' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create model' }));
    await waitFor(() => expect(modelsApi.create).toHaveBeenCalledWith({ name: 'Billing', description: '', author: '', engine: 'sqlserver', engineVersion: '2022',
      defaultSchema: 'Billing', directory: 'C:\\Models' }));
    const tab = await screen.findByRole('tab', { name: /Billing/ });
    expect(tab.getAttribute('aria-selected')).toBe('true');

    fireEvent.click(await screen.findByRole('button', { name: 'Overview' }));
    fireEvent.change(screen.getByLabelText('Author'), { target: { value: 'Ann' } });
    expect(screen.getByRole('tab', { name: /Billing/ }).textContent).toContain('•');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(modelsApi.save).toHaveBeenCalledWith(PATH, expect.objectContaining({ model: expect.objectContaining({ author: 'Ann' }) }), 0));
    await waitFor(() => expect(screen.getByRole('tab', { name: /Billing/ }).textContent).not.toContain('•'));

    fireEvent.click(screen.getByRole('button', { name: 'Connections' }));
    expect(screen.queryByRole('tab', { name: /Billing/ })).toBeNull();
    showModeling();
    expect(screen.getByRole('tab', { name: /Billing/ }).getAttribute('aria-selected')).toBe('true');
    expect(JSON.parse(localStorage.getItem('endless.modeling.workspace')!)).toEqual({ version: 1, open: [PATH], active: PATH });
  });

  it('asks to save, discard or cancel when closing unsaved changes', async () => {
    mount();
    showModeling();
    fireEvent.click(within(await screen.findByRole('article', { name: 'Shop' })).getAllByRole('button')[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Overview' }));
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close Shop' }));
    const dialog = screen.getByRole('dialog', { name: 'Save changes to Shop?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('tab', { name: /Shop/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close Shop' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Discard' }));
    expect(screen.queryByRole('tab', { name: /Shop/ })).toBeNull();
    expect(modelsApi.save).not.toHaveBeenCalled();
    await waitFor(() => expect(modelsApi.discardRecovery).toHaveBeenCalledWith('m1'));
  });

  it('removes a card from the recents without deleting its file, and deletes only after confirmation', async () => {
    mount();
    showModeling();
    fireEvent.click(await screen.findByRole('button', { name: 'More actions for Shop' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from Recents' }));
    await waitFor(() => expect(modelsApi.forget).toHaveBeenCalledWith(PATH));
    expect(modelsApi.remove).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'More actions for Shop' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete File…' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete Shop?' });
    expect(modelsApi.remove).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete file' }));
    await waitFor(() => expect(modelsApi.remove).toHaveBeenCalledWith(PATH));
    fireEvent.click(await screen.findByRole('button', { name: 'More actions for Gone' }));
    expect(screen.getByRole('menuitem', { name: 'Open' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('reopens the models that were open, never running anything, and offers recovered changes', async () => {
    localStorage.setItem('endless.workspace.area', 'modeling');
    localStorage.setItem('endless.modeling.workspace', JSON.stringify({ version: 1, open: [PATH], active: PATH }));
    vi.mocked(modelsApi.open).mockResolvedValue(opened(documentFor(), { document: documentFor('Recovered'), savedAt: '2026-12-02T10:00:00+00:00' }));
    mount();
    expect(await screen.findByRole('tab', { name: /Shop/ })).toBeTruthy();
    expect(modelsApi.open).toHaveBeenCalledTimes(1);
    expect(sqlApi.execute).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Restore' }));
    expect(screen.getByRole('tab', { name: /Recovered/ }).textContent).toContain('•');
  });
});

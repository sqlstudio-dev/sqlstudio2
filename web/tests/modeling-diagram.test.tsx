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
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { AppProviders } from '../src/AppProviders';
import { modelsApi } from '../src/api/modelsApi';
import { sqlApi } from '../src/api/sqlApi';
import { diagramNodes } from '../src/components/modeling/DiagramCanvas';
import type { ModelDocument, OpenedModel } from '../src/models/modeling';
import type { SqlSession } from '../src/models/sql';
import type { DataTypeDescriptor, TableDesignerCapabilities, TableDraft } from '../src/models/tableDesigner';
import { addTable, deleteTable, movePlacements, placeTable, tablePlacements, updatePlacement, updateTable } from '../src/modeling/diagram';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: {
  listPlugins: vi.fn(), listConnections: vi.fn(), createConnection: vi.fn(), deleteConnection: vi.fn(), importConnections: vi.fn(),
  createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn(), tableDefinition: vi.fn(),
} }));
vi.mock('../src/api/modelsApi', () => ({ modelsApi: {
  home: vi.fn(), files: vi.fn(), create: vi.fn(), open: vi.fn(), read: vi.fn(), save: vi.fn(), saveAs: vi.fn(), rename: vi.fn(), duplicate: vi.fn(),
  importDocument: vi.fn(), remove: vi.fn(), forget: vi.fn(), reveal: vi.fn(), writeRecovery: vi.fn(), discardRecovery: vi.fn(),
  designerCapabilities: vi.fn(), planTable: vi.fn(), engineer: vi.fn(),
} }));

const PATH = 'C:\\Models\\Shop.sqlmodel';
const table = (name: string, columns: TableDraft['columns'] = []): TableDraft => ({
  schema: 'shop', name, comment: '', options: {}, columns, indexes: [], foreignKeys: [], triggers: [], partitioning: null,
});
const column = (id: string, name: string, patch: Partial<TableDraft['columns'][number]> = {}): TableDraft['columns'][number] => ({
  id, name, typeId: 'int', params: {}, primaryKey: false, notNull: false, unique: false, default: { kind: 'none', value: '' }, comment: '',
  attributes: {}, computed: null, ...patch,
});
const model = (): ModelDocument => ({
  format: 'endless.sqlmodel', version: 1,
  model: { id: 'm1', name: 'Shop', description: '', author: '', engine: { plugin: 'mysql', version: 'mysql-8.4' }, defaultSchema: 'shop', settings: {},
    createdAt: '2026-12-01T10:00:00+00:00', modifiedAt: '2026-12-01T10:00:00+00:00', revision: 0 },
  schemas: [{ id: 's1', name: 'shop', tables: [
    { id: 't1', definition: table('orders', [column('c1', 'id', { primaryKey: true, notNull: true }), column('c2', 'code', { typeId: 'varchar', params: { length: 20 } })]) },
    { id: 't2', definition: table('customers', [column('c3', 'id', { primaryKey: true })]) }] }],
  diagrams: [
    { id: 'd1', name: 'Main diagram', viewport: { x: 0, y: 0, zoom: 1 },
      placements: [{ id: 'p1', kind: 'table', objectId: 't1', x: 40, y: 60, width: null, color: null, collapsed: false, locked: false }] },
    { id: 'd2', name: 'Sales', viewport: { x: 0, y: 0, zoom: 1 },
      placements: [{ id: 'p2', kind: 'table', objectId: 't1', x: 0, y: 0, width: null, color: null, collapsed: false, locked: true }] }],
});
const TYPES: DataTypeDescriptor[] = [
  { id: 'int', sqlName: 'INT', category: 'Integer', parameters: [], supportedAttributes: [], aliases: [], deprecated: false, description: '' },
  { id: 'varchar', sqlName: 'VARCHAR', category: 'String', parameters: [{ id: 'length', label: 'Length', kind: 'integer', required: true, min: 0, max: 65535,
    defaultValue: 45, choices: [], maxItems: null, maxLength: null }], supportedAttributes: [], aliases: [], deprecated: false, description: '' },
];
const CAPABILITIES: TableDesignerCapabilities = {
  dialect: 'MySQL', serverVersion: 'MySQL 8.4', dataTypes: TYPES, defaultType: 'int', columnAttributes: [], tableOptions: [], computed: null,
  expressionDefaults: true, columnComments: true, tableComments: true, maxIdentifierLength: 64, maxColumnComment: 1024, maxTableComment: 2048, maxColumns: 4096,
  caseInsensitiveNames: true, warnings: ['Offline model: engines, character sets and collations are typed.'], sections: ['columns'],
};
const opened = (document = model()): OpenedModel => ({ path: PATH, document, recovery: null, summary: { path: PATH, name: document.model.name } });
/** A table card on the canvas (the navigator lists the same names). */
const onCanvas = (name: string) => within(document.querySelector<HTMLElement>('.react-flow')!).findByText(name);

const mount = () => render(<StrictMode><AppProviders><App /></AppProviders></StrictMode>);
const openModel = async () => {
  localStorage.setItem('endless.workspace.area', 'modeling');
  localStorage.setItem('endless.modeling.workspace', JSON.stringify({ version: 1, open: [PATH], active: PATH }));
  mount();
  await screen.findByRole('group', { name: 'Diagram tools' });
};
/** The model as the app holds it now: saved through the mocked API. */
const savedModel = async () => {
  fireEvent.keyDown(window, { key: 's', ctrlKey: true });
  await waitFor(() => expect(modelsApi.save).toHaveBeenCalled());
  return vi.mocked(modelsApi.save).mock.calls.at(-1)![1];
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.mocked(sqlApi.listPlugins).mockResolvedValue([]);
  vi.mocked(sqlApi.listConnections).mockResolvedValue([]);
  vi.mocked(modelsApi.home).mockResolvedValue({ directory: 'C:\\Models', recents: [], engines: [{ id: 'mysql', name: 'MySQL', versions: [{ id: 'mysql-8.4', label: 'MySQL 8.4 LTS' }] }] });
  vi.mocked(modelsApi.open).mockImplementation(async () => opened());
  vi.mocked(modelsApi.save).mockImplementation(async (path, document) => ({ path, document }));
  vi.mocked(modelsApi.writeRecovery).mockResolvedValue({ status: 'saved' });
  vi.mocked(modelsApi.discardRecovery).mockResolvedValue({ status: 'discarded' });
  vi.mocked(modelsApi.designerCapabilities).mockResolvedValue({ type: 'capabilities', capabilities: CAPABILITIES });
  vi.mocked(modelsApi.planTable).mockImplementation(async (_engine, _version, draft) => ({ type: 'plan', statements: [`CREATE TABLE \`${draft.name}\` (...);`],
    script: `CREATE TABLE \`${draft.name}\` (...);`, warnings: [],
    issues: draft.columns.filter((item) => !item.name).map((item) => ({ path: `columns.${item.id}.name`, message: 'Enter a column name.' })) }));
});
afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

describe('Model engineering', () => {
  const session: SqlSession = {
    sessionId: 'reverse-session', connectionId: 'source', name: 'Source DB', host: 'localhost', port: 3306,
    username: 'reader', type: 'mysql', database: 'shop',
  };
  const openReverse = async () => {
    vi.mocked(sqlApi.listPlugins).mockResolvedValue([{ id: 'mysql', name: 'MySQL', defaultPort: 3306, watermark: 'mysql',
      driver: 'PyMySQL', aliases: [], available: true, unavailableReason: null, schemaBrowser: true, tableDesigner: true }]);
    vi.mocked(sqlApi.listConnections).mockResolvedValue([{ id: 'source', name: session.name, host: session.host, port: session.port,
      username: session.username, type: session.type, database: 'shop', default: true, lastConnected: null, options: {} }]);
    vi.mocked(sqlApi.closeSession).mockResolvedValue(undefined);
    localStorage.setItem('endless.workspace.area', 'modeling');
    mount();
    const reverse = await screen.findByRole('button', { name: 'Reverse Engineer' });
    await waitFor(() => expect(reverse).toHaveProperty('disabled', false));
    fireEvent.click(reverse);
    const dialog = within(screen.getByRole('dialog', { name: 'Reverse Engineer' }));
    await dialog.findByRole('option', { name: 'Source DB (localhost:3306)' });
    fireEvent.change(dialog.getByLabelText('Source connection'), { target: { value: 'source' } });
    fireEvent.change(dialog.getByLabelText('Password'), { target: { value: 'dummy-password' } });
    fireEvent.change(dialog.getByLabelText('Model name'), { target: { value: 'From catalog' } });
    fireEvent.change(dialog.getByLabelText('Target version'), { target: { value: 'mysql-8.4' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Connect and list schemas' }));
    return dialog;
  };

  it('previews selected table definitions, reports missing targets, and saves only after confirmation', async () => {
    vi.mocked(sqlApi.createSession).mockResolvedValue(session);
    vi.mocked(sqlApi.metadata)
      .mockResolvedValueOnce({ type: 'metadata', items: [{ name: 'shop' }], hasMore: true })
      .mockResolvedValueOnce({ type: 'metadata', items: [{ name: 'other' }], hasMore: false })
      .mockResolvedValueOnce({ type: 'metadata', items: [{ name: 'orders' }, { name: 'customers' }], hasMore: false });
    const definition = { ...table('orders', [column('c1', 'id', { primaryKey: true })]),
      foreignKeys: [{ id: 'fk', name: 'fk_customers', referencedSchema: 'shop', referencedTable: 'customers',
        columns: [{ columnId: 'c1', referencedColumn: 'id' }], onDelete: '', onUpdate: '' }] };
    vi.mocked(sqlApi.tableDefinition).mockResolvedValue({ type: 'definition', definition });
    vi.mocked(modelsApi.importDocument).mockImplementation(async (document) => opened(document as ModelDocument));
    const dialog = await openReverse();
    await dialog.findByRole('checkbox', { name: 'other' });
    expect(sqlApi.metadata).toHaveBeenNthCalledWith(2, session.sessionId, expect.objectContaining({ kind: 'schemas', offset: 1 }), expect.any(AbortSignal));
    fireEvent.click(dialog.getByRole('button', { name: 'List tables' }));
    fireEvent.click(await dialog.findByRole('checkbox', { name: 'shop.customers' }));
    fireEvent.click(dialog.getByRole('button', { name: 'Preview import' }));
    await dialog.findByText(/customers, which is outside the import/);
    expect(sqlApi.closeSession).toHaveBeenCalledWith(session.sessionId);
    expect(modelsApi.importDocument).not.toHaveBeenCalled();
    expect(sqlApi.execute).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'Create model' }));
    await screen.findByRole('group', { name: 'Diagram tools' });
    const saved = vi.mocked(modelsApi.importDocument).mock.calls[0][0] as ModelDocument;
    expect(saved.model.name).toBe('From catalog');
    expect(saved.schemas[0].tables.map((item) => item.definition)).toEqual([definition]);
    expect(tablePlacements(saved.diagrams[0]).map((item) => item.objectId)).toEqual([saved.schemas[0].tables[0].id]);
    expect(JSON.stringify(saved)).not.toContain('dummy-password');
  });

  it('closes a source session that arrives after the wizard is cancelled', async () => {
    let connected = (_session: SqlSession) => undefined;
    vi.mocked(sqlApi.createSession).mockImplementation(() => new Promise((resolve) => {
      connected = (value) => { resolve(value); return undefined; };
    }));
    const dialog = await openReverse();
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await act(async () => connected(session));
    expect(sqlApi.closeSession).toHaveBeenCalledWith(session.sessionId);
    expect(sqlApi.metadata).not.toHaveBeenCalled();
    expect(modelsApi.importDocument).not.toHaveBeenCalled();
  });

  it('navigates from a validation issue to its table and shows generated SQL without executing it', async () => {
    vi.mocked(modelsApi.engineer).mockResolvedValue({ tableCount: 2, warnings: [], script: '',
      issues: [{ severity: 'error', objectId: 't1', objectName: 'shop.orders', path: 'columns.c1', message: 'Invalid key.' }] });
    await openModel();
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Go to shop.orders' }));
    expect(screen.queryByRole('dialog', { name: 'Validate Model' })).toBeNull();
    expect(await screen.findByRole('button', { name: 'Apply' })).toBeTruthy();
    vi.mocked(modelsApi.engineer).mockResolvedValue({ tableCount: 2, issues: [], warnings: [], script: 'CREATE TABLE orders (id INT);' });
    fireEvent.click(screen.getByRole('button', { name: 'Forward Engineer' }));
    expect(await screen.findByRole('textbox', { name: 'Generated model SQL' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download SQL' })).toBeTruthy();
    expect(sqlApi.execute).not.toHaveBeenCalled();
  });
});

describe('Diagram model', () => {
  it('keeps one definition per table, placed on any number of diagrams', () => {
    let document = model();
    const renamed = updateTable(document, 't1', { ...document.schemas[0].tables[0].definition, name: 'purchases' });
    expect('document' in renamed && renamed.document.diagrams.map((diagram) => tablePlacements(diagram)[0].objectId)).toEqual(['t1', 't1']);
    expect(updateTable(document, 't1', table('CUSTOMERS'))).toEqual({ error: 'shop already has a table named CUSTOMERS.' });
    const added = addTable(document, 's1', 't3', table('items'), { diagramId: 'd1', placementId: 'p3', x: 10.4, y: 20.6 });
    if (!('document' in added)) throw new Error(added.error);
    document = added.document;
    expect(tablePlacements(document.diagrams[0]).map((placement) => [placement.objectId, placement.x, placement.y])).toEqual([['t1', 40, 60], ['t3', 10, 21]]);
    expect(placeTable(document, 'd1', 'px', 't1', 0, 0)).toEqual({ error: 'The table is already on this diagram.' });
    const moved = movePlacements(document, 'd2', [{ id: 'p2', x: 500, y: 500 }]);
    expect('document' in moved && tablePlacements(moved.document.diagrams[1])[0].x).toBe(0);
    const unlocked = updatePlacement(document, 'd2', 'p2', { locked: false });
    expect('document' in unlocked && tablePlacements(unlocked.document.diagrams[1])[0].locked).toBe(false);
    const deleted = deleteTable(document, 't1');
    expect('document' in deleted && deleted.document.diagrams.map((diagram) => tablePlacements(diagram).map((placement) => placement.objectId))).toEqual([['t3'], []]);
  });

  it('derives canvas nodes from placements and table definitions', () => {
    const [node] = diagramNodes(model(), model().diagrams[0], TYPES);
    expect(node).toMatchObject({ id: 'p1', position: { x: 40, y: 60 }, draggable: true, data: { tableId: 't1', name: 'orders', schema: 'shop' } });
    expect(node.data.rows.map((row) => [row.name, row.type, row.primaryKey])).toEqual([['id', 'INT', true], ['code', 'VARCHAR(20)', false]]);
    expect(diagramNodes(model(), model().diagrams[1], TYPES)[0].draggable).toBe(false);
  });
});

describe('Model diagram workspace', () => {
  it('shows placed tables, and adds a table at the clicked position only when the offline designer applies', async () => {
    await openModel();
    expect(await onCanvas('orders')).toBeTruthy();
    const navigator = screen.getByRole('complementary', { name: 'Model navigator' });
    expect(within(navigator).getByRole('button', { name: 'orders, on this diagram' })).toBeTruthy();
    expect(within(navigator).getByRole('button', { name: 'customers, not on this diagram' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Add Table' }));
    fireEvent.click(document.querySelector('.react-flow__pane')!, { clientX: 300, clientY: 200 });
    const designer = await screen.findByRole('region', { name: 'New table' });
    expect(await within(designer).findByText(/Offline model/)).toBeTruthy();
    expect(modelsApi.designerCapabilities).toHaveBeenCalledWith('mysql', 'mysql-8.4');
    // Cancelling leaves nothing behind.
    fireEvent.click(within(designer).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('region', { name: 'New table' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Add Table' }));
    fireEvent.click(document.querySelector('.react-flow__pane')!, { clientX: 300, clientY: 200 });
    const again = await screen.findByRole('region', { name: 'New table' });
    fireEvent.change(within(again).getByRole('textbox', { name: 'Table name' }), { target: { value: 'items' } });
    const name = within(again).getByRole('textbox', { name: 'Name of new column' });
    act(() => name.focus());
    fireEvent.change(name, { target: { value: 'id' } });
    await within(again).findByText('Ready to apply to the model', {}, { timeout: 2000 });
    fireEvent.click(within(again).getByRole('button', { name: /Apply/ }));
    expect(screen.queryByRole('region', { name: 'New table' })).toBeNull();
    expect(await onCanvas('items')).toBeTruthy();
    const saved = await savedModel();
    const items = saved.schemas[0].tables.find((item) => item.definition.name === 'items')!;
    expect(items.definition.columns.map((item) => item.name)).toEqual(['id']);
    expect(tablePlacements(saved.diagrams[0]).map((placement) => placement.objectId)).toEqual(['t1', items.id]);
    expect(modelsApi.planTable).toHaveBeenCalledWith('mysql', 'mysql-8.4', expect.objectContaining({ name: 'items' }), null, []);
    expect(sqlApi.execute).not.toHaveBeenCalled();
  });

  it('edits a table offline, keeping its id, and refuses a name another table has', async () => {
    await openModel();
    fireEvent.click(within(await screen.findByRole('complementary', { name: 'Model navigator' })).getByRole('button', { name: 'Edit orders' }));
    const designer = await screen.findByRole('region', { name: 'Edit orders' });
    const tableName = await within(designer).findByRole('textbox', { name: 'Table name' });
    fireEvent.change(tableName, { target: { value: 'customers' } });
    expect(await within(designer).findByText('shop already has a table named customers.')).toBeTruthy();
    expect(within(designer).getByRole('button', { name: /Apply/ })).toHaveProperty('disabled', true);
    fireEvent.change(tableName, { target: { value: 'purchases' } });
    await within(designer).findByText('Ready to apply to the model', {}, { timeout: 2000 });
    fireEvent.click(within(designer).getByRole('button', { name: /Apply/ }));
    expect(await onCanvas('purchases')).toBeTruthy();
    const saved = await savedModel();
    expect(saved.schemas[0].tables.map((item) => [item.id, item.definition.name])).toEqual([['t1', 'purchases'], ['t2', 'customers']]);
  });

  it('places tables from the navigator, styles placements in the inspector, and deletes a table everywhere', async () => {
    await openModel();
    const navigator = await screen.findByRole('complementary', { name: 'Model navigator' });
    fireEvent.click(within(navigator).getByRole('button', { name: 'Place customers on the diagram' }));
    expect(await onCanvas('customers')).toBeTruthy();
    const inspector = screen.getByRole('complementary', { name: 'Inspector' });
    await waitFor(() => expect(within(inspector).getByText('customers')).toBeTruthy());
    fireEvent.click(within(inspector).getByRole('radio', { name: 'Colour #2f9e8f' }));
    fireEvent.click(within(inspector).getByRole('checkbox', { name: 'Locked position' }));
    let saved = await savedModel();
    expect(tablePlacements(saved.diagrams[0]).find((placement) => placement.objectId === 't2')).toMatchObject({ color: '#2f9e8f', locked: true });

    fireEvent.click(within(navigator).getByRole('button', { name: 'Locate orders' }));
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Inspector' })).getByRole('button', { name: /Delete table/ }));
    const dialog = screen.getByRole('dialog', { name: 'Delete table orders?' });
    expect(dialog.textContent).toContain('removed from 2 diagrams');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete table' }));
    vi.mocked(modelsApi.save).mockClear();
    saved = await savedModel();
    expect(saved.schemas[0].tables.map((item) => item.id)).toEqual(['t2']);
    expect(saved.diagrams.map((diagram) => tablePlacements(diagram).map((placement) => placement.objectId))).toEqual([['t2'], []]);
  });

  it('switches diagrams with independent placements and keeps the overview of model properties', async () => {
    await openModel();
    const navigator = await screen.findByRole('complementary', { name: 'Model navigator' });
    fireEvent.click(within(navigator).getByRole('button', { name: 'Sales' }));
    expect(within(navigator).getByRole('button', { name: 'Sales' }).getAttribute('aria-current')).toBe('true');
    expect(localStorage.getItem('endless.modeling.diagram:m1')).toBe('d2');
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    expect(screen.getByLabelText('Description')).toBeTruthy();
    fireEvent.keyDown(window, { key: 't' });
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    expect(screen.getByRole('button', { name: 'Add Table' }).getAttribute('aria-pressed')).toBe('true');
  });
});

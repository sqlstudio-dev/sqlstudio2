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
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { AppProviders } from '../src/AppProviders';
import { sqlApi } from '../src/api/sqlApi';
import { reloadEditorSettings } from '../src/editor/persistence';
import type { MetadataRequestBody, MetadataResponse } from '../src/models/metadata';
import type { ConnectionProfile, ConnectorPlugin, SqlExecutionResponse, SqlSession } from '../src/models/sql';
import type {
  AttributeDescriptor, DataTypeDescriptor, DesignIssue, TableDesignerCapabilities, TableDraft, TypeParameterDescriptor,
} from '../src/models/tableDesigner';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: {
  listPlugins: vi.fn(), listConnections: vi.fn(), createConnection: vi.fn(), deleteConnection: vi.fn(), importConnections: vi.fn(),
  createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn(),
  designerCapabilities: vi.fn(), planTable: vi.fn(),
} }));

const capabilities = { timeSeries: true, supportedLiveModes: [], serverSideAggregation: false, timeBucketing: false, incrementalQueries: false,
  latestValueQueries: false, queryCancellation: false } as const;
const plugin = (id: string, name: string, extra: Partial<ConnectorPlugin>): ConnectorPlugin => ({
  id, name, defaultPort: 1, watermark: 'database', driver: 'x', aliases: [], available: true, unavailableReason: null, capabilities,
  schemaBrowser: true, tableDesigner: true, ...extra,
});
const PLUGINS = [
  plugin('mysql', 'MySQL', { sqlDialect: 'mysql' }),
  plugin('sqlserver', 'SQL Server', { sqlDialect: 'tsql' }),
  // A third-party plugin: its own types reach the shared designer with no change to it.
  plugin('acme', 'AcmeDB', { sqlDialect: null }),
  plugin('plain', 'PlainDB', { tableDesigner: false, sqlDialect: 'mysql' }),
];
const profile = (id: string, type: string): ConnectionProfile => ({
  id, name: id, type, host: 'localhost', port: 3306, username: 'root', database: 'app', default: false, lastConnected: null, options: {},
});
const PROFILES = [profile('mysql-db', 'mysql'), profile('mssql-db', 'sqlserver'), profile('acme-db', 'acme'), profile('plain-db', 'plain')];

const parameter = (id: string, patch: Partial<TypeParameterDescriptor> = {}): TypeParameterDescriptor => ({
  id, label: id[0].toUpperCase() + id.slice(1), kind: 'integer', required: false, min: 0, max: 65535, defaultValue: null, choices: [],
  maxItems: null, maxLength: null, ...patch,
});
const type = (id: string, sqlName: string, category: string, patch: Partial<DataTypeDescriptor> = {}): DataTypeDescriptor => ({
  id, sqlName, category, parameters: [], supportedAttributes: [], aliases: [], deprecated: false, description: '', ...patch,
});
const flag = (id: string, label: string, short: string | null): AttributeDescriptor => ({
  id, label, kind: 'flag', short, description: '', defaultValue: null, choices: [], min: null, max: null, pattern: null, requires: null, deprecated: false,
});
const caps = (dialect: string, patch: Partial<TableDesignerCapabilities>): TableDesignerCapabilities => ({
  dialect, serverVersion: '1.0', dataTypes: [], defaultType: 'int', columnAttributes: [], tableOptions: [], computed: null,
  expressionDefaults: true, columnComments: true, tableComments: true, maxIdentifierLength: 64, maxColumnComment: 1024, maxTableComment: 2048,
  maxColumns: 1024, caseInsensitiveNames: true, warnings: [], ...patch,
});
const CAPABILITIES: Record<string, TableDesignerCapabilities> = {
  mysql: caps('MySQL', {
    serverVersion: '8.0.36',
    dataTypes: [
      type('int', 'INT', 'Integer', { aliases: ['INTEGER'], supportedAttributes: ['unsigned', 'autoIncrement'] }),
      type('bigint', 'BIGINT', 'Integer', { supportedAttributes: ['unsigned', 'autoIncrement'] }),
      type('varchar', 'VARCHAR', 'String', { parameters: [parameter('length', { required: true, defaultValue: 45 })] }),
      type('nvarchar', 'NVARCHAR', 'String', { parameters: [parameter('length', { required: true, defaultValue: 45 })] }),
      type('enum', 'ENUM', 'String', { parameters: [parameter('values', { kind: 'enum-list', required: true })] }),
    ],
    columnAttributes: [flag('unsigned', 'Unsigned', 'UN'), flag('autoIncrement', 'Auto increment', 'AI')],
    tableOptions: [{ ...flag('engine', 'Engine', null), kind: 'choice', choices: ['InnoDB', 'MyISAM'] }],
    computed: { label: 'Generated', short: 'G', persistedLabel: 'Stored', typeRequired: true, description: '' },
  }),
  sqlserver: caps('SQL Server', {
    dataTypes: [type('int', 'INT', 'Integer', { supportedAttributes: ['identity', 'identitySeed'] }), type('nvarchar', 'NVARCHAR', 'String')],
    columnAttributes: [flag('identity', 'Identity', 'ID'), { ...flag('identitySeed', 'Identity seed', null), kind: 'integer', requires: 'identity' }],
    computed: { label: 'Computed', short: 'C', persistedLabel: 'Persisted', typeRequired: false, description: '' },
  }),
  acme: caps('AcmeDB', { defaultType: 'geohash', dataTypes: [type('geohash', 'GEOHASH', 'Spatial', { parameters: [parameter('precision', { defaultValue: 9 })] })] }),
};

/** The fake plugin's validation: every column needs a name; statements list the columns in order. */
function plan(draft: TableDraft): { issues: DesignIssue[]; statements: string[] } {
  const issues: DesignIssue[] = draft.columns.filter((column) => !column.name).map((column) => ({ path: `columns.${column.id}.name`, message: 'Enter a column name.' }));
  if (!draft.columns.length) issues.push({ path: 'columns', message: 'Add at least one column.' });
  return { issues, statements: issues.length ? [] : [`CREATE TABLE \`${draft.schema}\`.\`${draft.name}\` (${draft.columns.map((column) => column.name).join(', ')});`] };
}

let tables: { name: string; engine: string; estimatedRows: number; comment: string }[] = [];
const sessions = new Map<string, string>();
const plannedDrafts = () => vi.mocked(sqlApi.planTable).mock.calls.map(([, draft]) => draft);
const lastDraft = () => plannedDrafts().at(-1)!;
const executed = () => vi.mocked(sqlApi.execute).mock.calls.map(([, sql]) => sql);

const mount = () => render(<StrictMode><AppProviders><App /></AppProviders></StrictMode>);
const openEditor = async (name: string) => {
  fireEvent.click(await screen.findByRole('button', { name: `Open ${name}` }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Open in SQL Editor' }));
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await screen.findByText('CONNECTED');
};
const openDesigner = async (name = 'mysql-db') => {
  mount();
  await openEditor(name);
  fireEvent.keyDown(await screen.findByRole('treeitem', { name: 'app, default, schema' }), { key: 'ArrowRight' });
  fireEvent.contextMenu(await screen.findByRole('treeitem', { name: 'Tables, folder' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Create Table…' }));
};
const grid = () => screen.getByRole('table', { name: 'Columns' });
const bodyRows = () => within(grid()).getAllByRole('row').slice(1);
const nameOf = (label: string) => screen.getByRole('textbox', { name: `Name of ${label}` });
const waitForPlan = (check: (draft: TableDraft) => void) => waitFor(() => check(lastDraft()));
const ready = () => screen.findByText('Ready to apply', {}, { timeout: 2000 });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  reloadEditorSettings();
  tables = [];
  sessions.clear();
  vi.mocked(sqlApi.listPlugins).mockResolvedValue(PLUGINS);
  vi.mocked(sqlApi.listConnections).mockResolvedValue(PROFILES);
  let count = 0;
  vi.mocked(sqlApi.createSession).mockImplementation(async (connectionId): Promise<SqlSession> => {
    const sessionId = `s${++count}`;
    sessions.set(sessionId, PROFILES.find((item) => item.id === connectionId)!.type);
    return { sessionId, connectionId, name: connectionId, database: 'app', host: 'localhost', port: 3306, username: 'root', type: 'mysql' };
  });
  vi.mocked(sqlApi.closeSession).mockResolvedValue(undefined);
  vi.mocked(sqlApi.metadata).mockImplementation(async (_session, body: MetadataRequestBody) => ({
    type: 'metadata', items: (body.kind === 'schemas' ? [{ name: 'app' }] : body.kind === 'tables' ? tables : []) as never, hasMore: false,
  }) as MetadataResponse);
  vi.mocked(sqlApi.designerCapabilities).mockImplementation(async (sessionId) => ({ type: 'capabilities', capabilities: CAPABILITIES[sessions.get(sessionId)!] }));
  vi.mocked(sqlApi.planTable).mockImplementation(async (_session, draft) => ({ type: 'plan', ...plan(draft) }));
  vi.mocked(sqlApi.execute).mockImplementation(async (_session, sql): Promise<SqlExecutionResponse> => {
    const created = /^CREATE TABLE `app`\.`([^`]+)`/.exec(sql);
    if (created) tables = [...tables, { name: created[1], engine: 'InnoDB', estimatedRows: 0, comment: '' }];
    return { type: 'command', affectedRows: 0, executionTimeMs: 1, warningCount: 0 };
  });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

describe('Table designer', () => {
  it('opens from the Tables folder as a new document bound to its connection and schema', async () => {
    await openDesigner();
    expect(await screen.findByRole('tab', { name: /new_table — Table/ })).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'Schema' })).toHaveProperty('value', 'app');
    expect(screen.getByText(/On mysql-db · MySQL 8.0.36/)).toBeTruthy();
    expect(bodyRows()).toHaveLength(1);
    expect(bodyRows()[0].getAttribute('aria-label')).toBe('New column');
    // The grid shows the plugin's flags and generated-column support; table options come from the plugin too.
    const headings = within(grid()).getAllByRole('columnheader').map((cell) => cell.textContent);
    expect(headings).toEqual(expect.arrayContaining(['PK', 'NN', 'UQ', 'UN', 'AI', 'G', 'Default/Expression']));
    // Table options have their own section.
    fireEvent.click(screen.getByRole('tab', { name: 'Options' }));
    expect(screen.getByRole('combobox', { name: 'Engine' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Columns' }));
    expect(sqlApi.designerCapabilities).toHaveBeenCalledTimes(1);
  });

  it('adds a column from the insertion row exactly once and keeps one empty row', async () => {
    await openDesigner();
    const input = await screen.findByRole('textbox', { name: 'Name of new column' });
    act(() => input.focus());
    act(() => input.blur());
    expect(bodyRows()).toHaveLength(1);

    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'i' } });
    fireEvent.change(input, { target: { value: 'id' } });
    // The same input keeps editing the new column, which took the plugin's default type.
    expect(nameOf('id')).toBe(input);
    expect(bodyRows()).toHaveLength(2);
    expect(screen.getByRole('combobox', { name: 'Data type of id' })).toHaveProperty('value', 'INT');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(document.activeElement).toBe(nameOf('new column'));
    fireEvent.blur(input);
    expect(bodyRows()).toHaveLength(2);

    // Escape cancels the edit that created a column.
    const next = nameOf('new column');
    act(() => next.focus());
    fireEvent.change(next, { target: { value: 'x' } });
    expect(bodyRows()).toHaveLength(3);
    fireEvent.keyDown(next, { key: 'Escape' });
    expect(bodyRows()).toHaveLength(2);
    await waitForPlan((draft) => expect(draft.columns.map((column) => column.name)).toEqual(['id']));
  });

  it('picks a type from the grouped list, edits its parameter inline and reports text it cannot read', async () => {
    await openDesigner();
    const box = await screen.findByRole('combobox', { name: 'Data type of new column' });
    act(() => box.focus());
    fireEvent.change(box, { target: { value: 'varch' } });
    const listbox = screen.getByRole('listbox');
    expect(within(listbox).getAllByRole('option').map((option) => option.textContent)).toEqual(['VARCHAR', 'NVARCHAR']);
    expect(within(listbox).getByRole('group', { name: 'String' })).toBeTruthy();
    fireEvent.keyDown(box, { key: 'Enter' });
    // Choosing a type first adds a nameless column, which must be named before Apply.
    expect(bodyRows()).toHaveLength(2);
    expect(box).toHaveProperty('value', 'VARCHAR(45)');
    expect([(box as HTMLInputElement).selectionStart, (box as HTMLInputElement).selectionEnd]).toEqual([8, 10]);
    fireEvent.change(box, { target: { value: 'VARCHAR(100)' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitForPlan((draft) => expect(draft.columns[0]).toMatchObject({ typeId: 'varchar', params: { length: 100 }, name: '' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Name of column 1' }).getAttribute('aria-invalid')).toBe('true'));
    expect(screen.getByRole('button', { name: /Apply/ })).toHaveProperty('disabled', true);

    fireEvent.change(box, { target: { value: 'VARCHAR(abc)' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(screen.getByRole('alert').textContent).toBe('Length must be a whole number.');
    expect(screen.getByText('A data type could not be read.')).toBeTruthy();
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(box).toHaveProperty('value', 'VARCHAR(100)');
  });

  it('keeps the grid and the details in step, confirms deleting a key column and reorders columns', async () => {
    await openDesigner();
    const input = await screen.findByRole('textbox', { name: 'Name of new column' });
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'a' } });
    const second = nameOf('new column');
    act(() => second.focus());
    fireEvent.change(second, { target: { value: 'b' } });

    fireEvent.click(bodyRows()[0]);
    const details = screen.getByRole('region', { name: 'Details of a' });
    fireEvent.click(within(details).getByRole('checkbox', { name: 'Primary key' }));
    expect(screen.getByRole('checkbox', { name: 'Primary key for a' })).toHaveProperty('checked', true);
    expect(screen.getByRole('checkbox', { name: 'Not null for a' })).toHaveProperty('checked', true);
    fireEvent.change(within(details).getByRole('textbox', { name: 'Comment' }), { target: { value: 'the key' } });
    await waitForPlan((draft) => expect(draft.columns[0]).toMatchObject({ primaryKey: true, notNull: true, comment: 'the key' }));

    fireEvent.keyDown(nameOf('a'), { key: 'ArrowDown', altKey: true });
    await waitForPlan((draft) => expect(draft.columns.map((column) => column.name)).toEqual(['b', 'a']));
    expect(document.activeElement).toBe(nameOf('a'));

    fireEvent.click(screen.getByRole('button', { name: 'Delete a' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete this column?' });
    expect(dialog.textContent).toContain('it is part of the primary key');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete column' }));
    await waitForPlan((draft) => expect(draft.columns.map((column) => column.name)).toEqual(['b']));
    fireEvent.click(screen.getByRole('button', { name: 'Delete b' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(bodyRows()).toHaveLength(1);
  });

  it('previews the plugin SQL, confirms the exact statements and target, creates the table and reveals it', async () => {
    await openDesigner();
    fireEvent.change(await screen.findByRole('textbox', { name: 'Table name' }), { target: { value: 'customers' } });
    const input = nameOf('new column');
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'id' } });
    await ready();
    expect(screen.getByRole('tab', { name: /customers — Table/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Preview SQL/ }));
    const preview = screen.getByRole('region', { name: 'Generated SQL' });
    const view = EditorView.findFromDOM(preview.querySelector<HTMLElement>('.cm-editor')!)!;
    expect(view.state.doc.toString()).toBe('CREATE TABLE `app`.`customers` (id);');
    expect(view.state.readOnly).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /Apply/ }));
    const dialog = screen.getByRole('dialog', { name: 'Create table customers?' });
    expect(dialog.textContent).toContain('Runs on mysql-db (localhost:3306) in schema app, MySQL 8.0.36.');
    expect(EditorView.findFromDOM(dialog.querySelector<HTMLElement>('.cm-editor')!)!.state.doc.toString()).toBe('CREATE TABLE `app`.`customers` (id);');
    expect(sqlApi.execute).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create table' }));

    expect(await screen.findByText('Table customers was created in app.')).toBeTruthy();
    expect(executed()).toEqual(['CREATE TABLE `app`.`customers` (id);']);
    expect(screen.queryByRole('button', { name: /Apply/ })).toBeNull();
    expect(screen.getByText('Created. Open it with Alter Table… to change it.')).toBeTruthy();
    // The explorer reloads the schema's tables and selects the new one.
    const row = await screen.findByRole('treeitem', { name: 'customers, table' });
    expect(row.getAttribute('aria-selected')).toBe('true');
  });

  it('keeps the draft and shows the server error when creating fails, and asks before closing unapplied changes', async () => {
    vi.mocked(sqlApi.execute).mockResolvedValue({ type: 'error', error: { message: "Table 'customers' already exists", code: 1050, executionTimeMs: 1 } });
    await openDesigner();
    fireEvent.change(await screen.findByRole('textbox', { name: 'Table name' }), { target: { value: 'customers' } });
    const input = nameOf('new column');
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'id' } });
    await ready();
    fireEvent.click(screen.getByRole('button', { name: /Apply/ }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Create table' }));
    expect(await screen.findByText("Table 'customers' already exists")).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: /Apply/ })).toHaveProperty('disabled', false));
    expect(nameOf('id')).toHaveProperty('value', 'id');

    fireEvent.click(screen.getByRole('button', { name: 'Close customers — Table' }));
    const dialog = screen.getByRole('dialog', { name: 'Close customers — Table?' });
    expect(dialog.textContent).toContain('has changes that were not applied');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }));

    fireEvent.click(screen.getByRole('button', { name: /Revert/ }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Revert the design?' })).getByRole('button', { name: 'Revert' }));
    expect(bodyRows()).toHaveLength(1);
    expect(screen.getByRole('textbox', { name: 'Table name' })).toHaveProperty('value', 'new_table');
  });

  it('shows each connection its own plugin catalog, in simultaneous tabs', async () => {
    await openDesigner('mssql-db');
    const headings = within(await screen.findByRole('table', { name: 'Columns' })).getAllByRole('columnheader').map((cell) => cell.textContent);
    expect(headings).toEqual(expect.arrayContaining(['ID', 'C']));
    expect(headings).not.toContain('AI');
    expect(headings).not.toContain('UN');

    fireEvent.click(screen.getByRole('tab', { name: 'Connections' }));
    await openEditor('acme-db');
    fireEvent.keyDown(await screen.findByRole('treeitem', { name: 'app, default, schema' }), { key: 'ArrowRight' });
    fireEvent.contextMenu(await screen.findByRole('treeitem', { name: 'Tables, folder' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create Table…' }));
    const box = await screen.findByRole('combobox', { name: 'Data type of new column' });
    act(() => box.focus());
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(within(screen.getByRole('listbox')).getAllByRole('option').map((option) => option.textContent)).toEqual(['GEOHASH']);
    const input = nameOf('new column');
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'spot' } });
    expect(screen.getByRole('combobox', { name: 'Data type of spot' })).toHaveProperty('value', 'GEOHASH(9)');
    expect(new Set(vi.mocked(sqlApi.designerCapabilities).mock.calls.map(([sessionId]) => sessionId)).size).toBe(2);
  });

  it('falls back to a CREATE TABLE template without a plugin designer, and explains capability failures', async () => {
    mount();
    await openEditor('plain-db');
    fireEvent.keyDown(await screen.findByRole('treeitem', { name: 'app, default, schema' }), { key: 'ArrowRight' });
    fireEvent.contextMenu(await screen.findByRole('treeitem', { name: 'Tables, folder' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create Table…' }));
    expect(await screen.findByRole('tab', { name: /Query 2/ })).toBeTruthy();
    expect(screen.queryByRole('table', { name: 'Columns' })).toBeNull();
    cleanup();

    vi.mocked(sqlApi.designerCapabilities).mockResolvedValueOnce({ type: 'error', error: { reason: 'busy', message: 'The session is busy.' } });
    await openDesigner();
    expect((await screen.findByRole('alert')).textContent).toContain('The session is busy.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('table', { name: 'Columns' })).toBeTruthy();
    expect(vi.mocked(sqlApi.designerCapabilities).mock.calls.at(-1)?.[1]).toBe(true);
  });
});

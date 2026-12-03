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
import type { AttributeDescriptor, DataTypeDescriptor, TableDesignerCapabilities, TableDraft, TypeParameterDescriptor } from '../src/models/tableDesigner';
import { alterTableDesign, tableDesignReducer } from '../src/tableDesigner/design';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: {
  listPlugins: vi.fn(), listConnections: vi.fn(), createConnection: vi.fn(), deleteConnection: vi.fn(), importConnections: vi.fn(),
  createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn(),
  designerCapabilities: vi.fn(), planTable: vi.fn(), tableDefinition: vi.fn(), tableDdl: vi.fn(), renameTable: vi.fn(),
} }));

const liveCapabilities = { timeSeries: true, supportedLiveModes: ['polling' as const], serverSideAggregation: true, timeBucketing: true,
  incrementalQueries: true, latestValueQueries: false, queryCancellation: true };
const plugin = (id: string, name: string, extra: Partial<ConnectorPlugin>): ConnectorPlugin => ({
  id, name, defaultPort: 1, watermark: 'database', driver: 'x', aliases: [], available: true, unavailableReason: null, capabilities: liveCapabilities,
  schemaBrowser: true, tableDesigner: true, ...extra,
});
const PLUGINS = [plugin('mysql', 'MySQL', { sqlDialect: 'mysql' }), plugin('sqlserver', 'SQL Server', { sqlDialect: 'tsql' }), plugin('acme', 'AcmeDB', { sqlDialect: null })];
const profile = (id: string, type: string): ConnectionProfile => ({
  id, name: id, type, host: 'localhost', port: 3306, username: 'root', database: 'app', default: false, lastConnected: null, options: {},
});
const PROFILES = [profile('mysql-db', 'mysql'), profile('mssql-db', 'sqlserver'), profile('acme-db', 'acme')];

const parameter = (id: string, patch: Partial<TypeParameterDescriptor> = {}): TypeParameterDescriptor => ({
  id, label: id, kind: 'integer', required: false, min: 0, max: 65535, defaultValue: null, choices: [], maxItems: null, maxLength: null, ...patch,
});
const type = (id: string, sqlName: string, category: string, patch: Partial<DataTypeDescriptor> = {}): DataTypeDescriptor => ({
  id, sqlName, category, parameters: [], supportedAttributes: [], aliases: [], deprecated: false, description: '', ...patch,
});
const option = (id: string, label: string, patch: Partial<AttributeDescriptor> = {}): AttributeDescriptor => ({
  id, label, kind: 'choice', short: null, description: '', defaultValue: null, choices: [], min: null, max: null, pattern: null, requires: null, deprecated: false, ...patch,
});
const base = (dialect: string, patch: Partial<TableDesignerCapabilities>): TableDesignerCapabilities => ({
  dialect, serverVersion: '8.0.36', dataTypes: [type('int', 'INT', 'Integer'), type('varchar', 'VARCHAR', 'String', { parameters: [parameter('length', { defaultValue: 45 })] })],
  defaultType: 'int', columnAttributes: [], tableOptions: [], computed: null, expressionDefaults: true, columnComments: true, tableComments: true,
  maxIdentifierLength: 64, maxColumnComment: 1024, maxTableComment: 2048, maxColumns: 1024, caseInsensitiveNames: true, warnings: [], alter: true, columnReorder: true, ...patch,
});
const CAPABILITIES: Record<string, TableDesignerCapabilities> = {
  mysql: base('MySQL', {
    sections: ['columns', 'indexes', 'foreignKeys', 'triggers', 'partitioning', 'options'],
    tableOptions: [option('engine', 'Engine', { choices: ['InnoDB', 'MyISAM'] }), option('charset', 'Character set', { choices: ['latin1', 'utf8mb4'] }),
      option('collation', 'Collation', { choices: ['latin1_swedish_ci', 'utf8mb4_bin', 'utf8mb4_general_ci'], filterBy: 'charset',
        choiceGroups: { latin1: ['latin1_swedish_ci'], utf8mb4: ['utf8mb4_bin', 'utf8mb4_general_ci'] } })],
    indexes: { types: [{ id: 'INDEX', label: 'Index', unique: true, descending: true, prefixLength: true, includedColumns: false, filter: false, description: '' }],
      defaultType: 'INDEX', comments: true, uniqueConstraints: false, maxColumns: 16 },
    foreignKeys: { onDelete: ['RESTRICT', 'CASCADE'], onUpdate: ['RESTRICT', 'CASCADE'], defaultAction: '', crossSchema: true },
    triggers: { timings: ['BEFORE', 'AFTER'], events: ['INSERT', 'UPDATE', 'DELETE'], multipleEvents: false, bodyTemplate: 'BEGIN\nEND', description: '' },
    partitioning: { strategies: [{ id: 'KEY', label: 'KEY', input: 'columns', definitions: 'count', description: '', settings: [], valuesHint: '' }], alter: true, maxPartitions: 8192 },
  }),
  sqlserver: base('SQL Server', { sections: ['columns', 'indexes', 'options'], tableOptions: [option('dataCompression', 'Data compression', { choices: ['NONE', 'PAGE'] })],
    indexes: { types: [{ id: 'NONCLUSTERED', label: 'Nonclustered', unique: true, descending: true, prefixLength: false, includedColumns: true, filter: true, description: '' }],
      defaultType: 'NONCLUSTERED', comments: false, uniqueConstraints: true, maxColumns: 32 }, columnReorder: false }),
  acme: base('AcmeDB', { sections: ['columns'] }),
};

const PEOPLE: TableDraft = {
  schema: 'app', name: 'people', comment: '', options: { engine: 'InnoDB' }, origin: {},
  columns: [
    { id: 'col-1', name: 'id', typeId: 'int', params: {}, primaryKey: true, notNull: true, unique: false, default: { kind: 'none', value: '' }, comment: '', attributes: {}, computed: null },
    { id: 'col-2', name: 'email', typeId: 'varchar', params: { length: 50 }, primaryKey: false, notNull: false, unique: false, default: { kind: 'none', value: '' }, comment: '', attributes: {}, computed: null },
  ],
  indexes: [], foreignKeys: [], triggers: [], partitioning: null,
};
let definition: TableDraft = PEOPLE;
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
const expandTables = async () => {
  fireEvent.keyDown(await screen.findByRole('treeitem', { name: 'app, default, schema' }), { key: 'ArrowRight' });
  fireEvent.keyDown(await screen.findByRole('treeitem', { name: 'Tables, folder' }), { key: 'ArrowRight' });
};
const tableMenu = async (action: string, table = 'people') => {
  fireEvent.contextMenu(await screen.findByRole('treeitem', { name: `${table}, table` }));
  fireEvent.click(screen.getByRole('menuitem', { name: action }));
};
const editorIn = (element: HTMLElement) => EditorView.findFromDOM(element.querySelector<HTMLElement>('.cm-editor')!)!;
const section = (name: string) => fireEvent.click(screen.getByRole('tab', { name: new RegExp(`^${name}`) }));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  reloadEditorSettings();
  sessions.clear();
  definition = PEOPLE;
  vi.mocked(sqlApi.listPlugins).mockResolvedValue(PLUGINS);
  vi.mocked(sqlApi.listConnections).mockResolvedValue(PROFILES);
  let count = 0;
  vi.mocked(sqlApi.createSession).mockImplementation(async (connectionId): Promise<SqlSession> => {
    const sessionId = `s${++count}`;
    sessions.set(sessionId, PROFILES.find((item) => item.id === connectionId)!.type);
    return { sessionId, connectionId, name: connectionId, database: 'app', host: 'localhost', port: 3306, username: 'root', type: 'mysql' };
  });
  vi.mocked(sqlApi.closeSession).mockResolvedValue(undefined);
  vi.mocked(sqlApi.cancel).mockResolvedValue({ cancelled: true });
  vi.mocked(sqlApi.metadata).mockImplementation(async (_session, body: MetadataRequestBody) => ({
    type: 'metadata', hasMore: false, items: (body.kind === 'schemas' ? [{ name: 'app' }]
      : body.kind === 'tables' ? [{ name: 'people', engine: 'InnoDB', estimatedRows: 1, comment: '' }, { name: 'parents', engine: 'InnoDB', estimatedRows: 1, comment: '' }]
        : body.kind === 'columns' && body.table === 'parents' ? [{ name: 'id', type: 'int', nullable: 'NO', columnKey: 'PRI', defaultValue: null, extra: '', comment: '' }]
          : []) as never,
  }) as MetadataResponse);
  vi.mocked(sqlApi.designerCapabilities).mockImplementation(async (sessionId) => ({ type: 'capabilities', capabilities: CAPABILITIES[sessions.get(sessionId)!] }));
  vi.mocked(sqlApi.tableDefinition).mockImplementation(async () => ({ type: 'definition', definition }));
  vi.mocked(sqlApi.tableDdl).mockResolvedValue({ type: 'ddl', script: 'CREATE TABLE `people` (\n  `id` int\n);' });
  vi.mocked(sqlApi.renameTable).mockImplementation(async (_s, _schema, table, newName) => ({
    type: 'plan', issues: [], statements: [`RENAME TABLE \`app\`.\`${table}\` TO \`app\`.\`${newName}\`;`],
    script: `RENAME TABLE \`app\`.\`${table}\` TO \`app\`.\`${newName}\`;`, warnings: [{ severity: 'caution', message: 'Code that uses people must change.' }] }));
  // The fake plugin: an ALTER when the draft differs from the original, with a data-loss warning for dropped columns.
  vi.mocked(sqlApi.planTable).mockImplementation(async (_session, draft, _signal, original) => {
    if (!original) return { type: 'plan', issues: [], statements: [`CREATE TABLE \`${draft.name}\` (...);`], script: `CREATE TABLE \`${draft.name}\` (...);`, warnings: [] };
    if (JSON.stringify(draft) === JSON.stringify(original)) return { type: 'plan', issues: [], statements: [], script: '', warnings: [] };
    const dropped = original.columns.filter((column) => !draft.columns.some((item) => item.id === column.id));
    const statements = ['ALTER TABLE `app`.`people`\n  DROP COLUMN `email`;', 'ALTER TABLE `app`.`people` COMMENT=\'x\';'].slice(0, dropped.length ? 2 : 1);
    return { type: 'plan', issues: [], statements, script: statements.join('\n\n'),
      warnings: dropped.map((column) => ({ severity: 'danger' as const, message: `Dropping column ${column.name} deletes its data.` })) };
  });
  vi.mocked(sqlApi.execute).mockResolvedValue({ type: 'command', affectedRows: 0, executionTimeMs: 1, warningCount: 0 } satisfies SqlExecutionResponse);
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
});
afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

describe('Altering tables', () => {
  it('opens a table with its definition, reviews the consequences and the SQL, then takes the server definition as the new baseline', async () => {
    mount();
    await openEditor('mysql-db');
    await expandTables();
    await tableMenu('Alter Table…');
    expect(await screen.findByRole('tab', { name: /people — Alter Table/ })).toBeTruthy();
    expect(await screen.findByText('No changes', {}, { timeout: 2000 })).toBeTruthy();
    expect(vi.mocked(sqlApi.tableDefinition).mock.calls[0].slice(1)).toEqual(['app', 'people']);

    fireEvent.click(screen.getByRole('button', { name: 'Delete email' }));
    expect(await screen.findByText(/Ready to apply 2 statements/, {}, { timeout: 2000 })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /people — Alter Table/ }).textContent).toContain('•');
    fireEvent.click(screen.getByRole('button', { name: /Apply/ }));
    const dialog = screen.getByRole('dialog', { name: 'Apply changes to people?' });
    expect(within(dialog).getByRole('list', { name: 'Consequences' }).textContent).toContain('Dropping column email deletes its data.');
    const apply = within(dialog).getByRole('button', { name: 'Apply changes' });
    expect(apply).toHaveProperty('disabled', true);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /I understand that data will be lost/ }));
    expect(apply).toHaveProperty('disabled', false);
    definition = { ...PEOPLE, columns: [PEOPLE.columns[0]] };
    fireEvent.click(apply);
    expect(await screen.findByText('Table people was altered.')).toBeTruthy();
    expect(executed()).toEqual(['ALTER TABLE `app`.`people`\n  DROP COLUMN `email`;', 'ALTER TABLE `app`.`people` COMMENT=\'x\';']);
    expect(vi.mocked(sqlApi.tableDefinition)).toHaveBeenCalledTimes(2);
    expect(await screen.findByText('No changes', {}, { timeout: 2000 })).toBeTruthy();
  });

  it('runs edited SQL exactly as written, split by the dialect', async () => {
    mount();
    await openEditor('mysql-db');
    await expandTables();
    await tableMenu('Alter Table…');
    fireEvent.change(await screen.findByRole('textbox', { name: 'Name of email' }), { target: { value: 'mail' } });
    await screen.findByText(/Ready to apply 1 statement/, {}, { timeout: 2000 });
    fireEvent.click(screen.getByRole('button', { name: /Apply/ }));
    const dialog = screen.getByRole('dialog');
    const view = editorIn(dialog);
    act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'ALTER TABLE a RENAME COLUMN b TO c; SELECT 1;' } }));
    expect(within(dialog).getByText('You edited the SQL: it runs exactly as written, not as the design describes.')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply changes' }));
    await waitFor(() => expect(executed()).toEqual(['ALTER TABLE a RENAME COLUMN b TO c', 'SELECT 1']));
    expect(await screen.findByText(/Your edited SQL ran/)).toBeTruthy();
  });

  it('edits indexes, foreign keys, triggers, partitioning and options in their own sections', async () => {
    mount();
    await openEditor('mysql-db');
    await expandTables();
    fireEvent.contextMenu(await screen.findByRole('treeitem', { name: 'Tables, folder' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create Table…' }));
    const name = await screen.findByRole('textbox', { name: 'Name of new column' });
    act(() => name.focus());
    fireEvent.change(name, { target: { value: 'parent_id' } });
    // UQ in the grid is a one-column unique index.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Unique for parent_id' }));
    await waitFor(() => expect(lastDraft().indexes).toMatchObject([{ name: 'parent_id_UNIQUE', unique: true, columns: [{ columnId: lastDraft().columns[0].id }] }]));

    section('Indexes');
    fireEvent.change(screen.getByRole('textbox', { name: 'Name of new index' }), { target: { value: 'ix_parent' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Add column to the index' }), { target: { value: lastDraft().columns[0].id } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Order of parent_id' }), { target: { value: 'DESC' } });
    await waitFor(() => expect(lastDraft().indexes[1]).toMatchObject({ name: 'ix_parent', columns: [{ descending: true }] }));

    section('Foreign Keys');
    fireEvent.change(screen.getByRole('textbox', { name: 'Name of new foreign key' }), { target: { value: 'fk_parent' } });
    const table = screen.getByRole('combobox', { name: 'Referenced table' });
    await waitFor(() => expect(within(table).getAllByRole('option').map((item) => item.textContent)).toContain('parents'));
    fireEvent.change(table, { target: { value: 'parents' } });
    fireEvent.click(screen.getByRole('button', { name: /Add column pair/ }));
    const referenced = screen.getByRole('combobox', { name: 'Referenced column 1' });
    await waitFor(() => expect(within(referenced).getByRole('option', { name: 'id · int' })).toBeTruthy());
    fireEvent.change(referenced, { target: { value: 'id' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'On delete' }), { target: { value: 'CASCADE' } });
    await waitFor(() => expect(lastDraft().foreignKeys[0]).toMatchObject({ name: 'fk_parent', referencedTable: 'parents', onDelete: 'CASCADE',
      columns: [{ referencedColumn: 'id' }] }));

    section('Triggers');
    fireEvent.change(screen.getByRole('textbox', { name: 'Name of new trigger' }), { target: { value: 'trg' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Timing' }), { target: { value: 'AFTER' } });
    fireEvent.click(screen.getByRole('radio', { name: 'DELETE' }));
    await waitFor(() => expect(lastDraft().triggers[0]).toMatchObject({ name: 'trg', timing: 'AFTER', events: ['DELETE'], body: 'BEGIN\nEND' }));
    expect(editorIn(screen.getByRole('group', { name: 'Trigger body' })).state.doc.toString()).toBe('BEGIN\nEND');

    section('Partitioning');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Partition this table' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Partitioning columns' })).getByRole('checkbox', { name: /parent_id/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Partitions' }), { target: { value: '8' } });
    await waitFor(() => expect(lastDraft().partitioning).toMatchObject({ strategy: 'KEY', count: 8, columns: [lastDraft().columns[0].id] }));

    section('Options');
    fireEvent.change(screen.getByRole('combobox', { name: 'Character set' }), { target: { value: 'latin1' } });
    // Collations follow the chosen character set.
    expect(within(screen.getByRole('combobox', { name: 'Collation' })).getAllByRole('option').map((item) => item.textContent)).toEqual(['Server default', 'latin1_swedish_ci']);
    await waitFor(() => expect(lastDraft().options).toEqual({ charset: 'latin1' }));
  });

  it('offers only the sections the plugin declares, and SQL Server keeps existing columns in place', async () => {
    mount();
    await openEditor('acme-db');
    await expandTables();
    fireEvent.contextMenu(await screen.findByRole('treeitem', { name: 'Tables, folder' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create Table…' }));
    const tabs = await screen.findByRole('tablist', { name: 'Table designer sections' });
    expect(within(tabs).getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Columns']);
    cleanup();

    mount();
    await openEditor('mssql-db');
    await expandTables();
    await tableMenu('Alter Table…');
    const sections = await screen.findByRole('tablist', { name: 'Table designer sections' });
    expect(within(sections).getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Columns', 'Indexes', 'Options']);
    fireEvent.click(screen.getAllByRole('row')[1]);
    expect(screen.getByRole('button', { name: 'Move column down' })).toHaveProperty('disabled', true);
  });

  it('shows and copies the plugin DDL, and renames a table after showing the statement', async () => {
    mount();
    await openEditor('mysql-db');
    await expandTables();
    await tableMenu('Show Create Statement');
    await waitFor(() => expect(editorIn(screen.getByTestId('sql-code-editor')).state.doc.toString()).toBe('CREATE TABLE `people` (\n  `id` int\n);'));
    expect(sqlApi.execute).not.toHaveBeenCalled();
    await tableMenu('Copy DDL');
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('CREATE TABLE `people` (\n  `id` int\n);'));

    await tableMenu('Rename Table…');
    const dialog = screen.getByRole('dialog', { name: 'Rename table people' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'New name' }), { target: { value: 'persons' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review' }));
    expect((await within(dialog).findByLabelText('Statements to run')).textContent).toBe('RENAME TABLE `app`.`people` TO `app`.`persons`;');
    expect(within(dialog).getByText('Code that uses people must change.')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rename' }));
    await waitFor(() => expect(executed()).toEqual(['RENAME TABLE `app`.`people` TO `app`.`persons`']));
  });

  it('restores an unfinished design after a restart, runs nothing, and warns when the table changed meanwhile', async () => {
    const design = tableDesignReducer(alterTableDesign({ connectionId: 'mysql-db', connectionName: 'mysql-db', schema: 'app' }, PEOPLE, 'n1', 'i1'),
      { type: 'TABLE_CHANGED', patch: { comment: 'mine' } });
    localStorage.setItem('endless.editor.documents:mysql-db', JSON.stringify({ version: 2, documents: [
      { kind: 'query', title: 'Query 1', sql: 'SELECT 1' }, { kind: 'table', title: 'people — Alter Table', design }] }));
    definition = { ...PEOPLE, comment: 'theirs' };
    mount();
    await openEditor('mysql-db');
    fireEvent.click(await screen.findByRole('tab', { name: /people — Alter Table/ }));
    expect((await screen.findByRole('alert', {}, { timeout: 2000 })).textContent).toContain('The table changed on the server since this design was saved.');
    expect(within(screen.getByRole('region', { name: 'Table' })).getByRole('textbox', { name: 'Comment' })).toHaveProperty('value', 'mine');
    expect(screen.getByRole('button', { name: /Apply/ })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('button', { name: 'Keep my changes' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Apply/ })).toHaveProperty('disabled', false), { timeout: 2000 });
    expect(vi.mocked(sqlApi.planTable).mock.calls.at(-1)![3]).toMatchObject({ comment: 'theirs' });
    expect(sqlApi.execute).not.toHaveBeenCalled();
  });
});

describe('SQL Server scripts', () => {
  it('runs GO batches in order, repeats counted batches, and cancels the rest', async () => {
    mount();
    await openEditor('mssql-db');
    const view = editorIn(screen.getByTestId('sql-code-editor'));
    act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'SELECT 1\nGO 2\nCREATE PROCEDURE p AS BEGIN SELECT 1; END\ngo\nSELECT 2' } }));
    fireEvent.click(screen.getByRole('button', { name: /Run All/ }));
    await waitFor(() => expect(executed()).toEqual(['SELECT 1', 'SELECT 1', 'CREATE PROCEDURE p AS BEGIN SELECT 1; END', 'SELECT 2']));

    vi.mocked(sqlApi.execute).mockClear();
    let finish!: (response: SqlExecutionResponse) => void;
    vi.mocked(sqlApi.execute).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: /Run All/ }));
    const cancel = await screen.findByRole('button', { name: /Cancel/ });
    expect(cancel).toHaveProperty('disabled', false);
    fireEvent.click(cancel);
    await waitFor(() => expect(sqlApi.cancel).toHaveBeenCalledWith('s1'));
    await act(async () => finish({ type: 'error', error: { message: 'Query was cancelled.', code: 3621, executionTimeMs: 1 } }));
    expect(await screen.findByText(/Query was cancelled/)).toBeTruthy();
    expect(executed()).toEqual(['SELECT 1']);
  });
});

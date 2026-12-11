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
import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { AppProviders } from '../src/AppProviders';
import { sqlApi } from '../src/api/sqlApi';
import { reloadEditorSettings } from '../src/editor/persistence';
import { referencedTables, schemaCompletionSource } from '../src/editor/sqlEditorExtensions';
import type { MetadataRequestBody, MetadataResponse } from '../src/models/metadata';
import type { ConnectionProfile, ConnectorPlugin, SqlExecutionResponse, SqlSession } from '../src/models/sql';
import { SchemaMetadataStore } from '../src/schema/SchemaMetadataStore';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: {
  listPlugins: vi.fn(), listConnections: vi.fn(), createConnection: vi.fn(), deleteConnection: vi.fn(), importConnections: vi.fn(),
  createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn(),
} }));

const mysql: ConnectorPlugin = {
  id: 'mysql', name: 'MySQL', defaultPort: 3306, watermark: 'mysql', driver: 'PyMySQL', aliases: ['mariadb'], available: true, unavailableReason: null,
  schemaBrowser: true,
  capabilities: { timeSeries: true, supportedLiveModes: ['polling'], serverSideAggregation: true, timeBucketing: true, incrementalQueries: true, latestValueQueries: false, queryCancellation: true },
};
const profile: ConnectionProfile = { id: 'c1', name: 'test', type: 'mysql', host: 'localhost', port: 3306, username: 'root', database: 'sakila', default: true, lastConnected: null, options: {} };

/** A small catalog served by the mocked metadata endpoint, as INFORMATION_SCHEMA would describe it. */
const catalog: Record<string, unknown[]> = {
  'schemas::': [{ name: 'sakila' }, { name: 'sys' }],
  'tables:sys:': [{ name: 'sys_config', engine: 'InnoDB', estimatedRows: 6, comment: '' }],
  'views:sys:': [{ name: 'host_summary', comment: '' }],
  'procedures:sys:': [{ name: 'ps_setup_enable', comment: '' }],
  'functions:sys:': [{ name: 'format_bytes', returns: 'text', comment: '' }],
  'columns:sys:sys_config': [
    { name: 'variable', type: 'varchar(128)', nullable: 'NO', columnKey: 'PRI', defaultValue: null, extra: '', comment: '' },
    { name: 'value', type: 'varchar(128)', nullable: 'YES', columnKey: '', defaultValue: null, extra: '', comment: '' },
  ],
  'indexes:sys:sys_config': [{ name: 'PRIMARY', indexType: 'BTREE', unique: true, primary: true, columns: ['variable'] }],
  'foreignKeys:sys:sys_config': [],
  'triggers:sys:sys_config': [{ name: 'sys_config_insert_set_user', timing: 'BEFORE', event: 'INSERT' }],
};
const catalogKey = (body: MetadataRequestBody) => `${body.kind}:${body.schema ?? ''}:${body.table ?? ''}`;
const metadataCalls = () => vi.mocked(sqlApi.metadata).mock.calls.map(([session, body]) => `${session} ${catalogKey(body)}`);
const executed = () => vi.mocked(sqlApi.execute).mock.calls.map(([session, sql]) => `${session} ${sql}`);
const rows = (value: string): SqlExecutionResponse => ({ type: 'resultset', columns: [{ name: 'value' }], rows: [[value]], returnedRows: 1, truncated: false, warningCount: 0, executionTimeMs: 1 });

const mount = () => render(<StrictMode><AppProviders><App /></AppProviders></StrictMode>);
const openEditor = async (password = 'pw') => {
  fireEvent.click(await screen.findByRole('button', { name: 'Open test' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Open in SQL Editor' }));
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await screen.findByText('CONNECTED');
};
const item = (name: string) => screen.findByRole('treeitem', { name });
const expand = async (name: string) => {
  const row = await item(name);
  fireEvent.keyDown(row, { key: 'ArrowRight' });
  return row;
};
const editorView = () => EditorView.findFromDOM(screen.getByTestId('sql-code-editor').querySelector<HTMLElement>('.cm-editor')!)!;
const editorText = () => editorView().state.doc.toString();
const typeInEditor = (sql: string, selection?: { anchor: number; head: number }) => act(() => {
  const view = editorView();
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: sql }, selection: selection ?? { anchor: sql.length } });
});
const documentTab = (name: RegExp) => within(screen.getByRole('tablist', { name: 'SQL Editor documents' })).getByRole('tab', { name });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  reloadEditorSettings();
  vi.mocked(sqlApi.listPlugins).mockResolvedValue([mysql]);
  vi.mocked(sqlApi.listConnections).mockResolvedValue([profile]);
  let sessions = 0;
  vi.mocked(sqlApi.createSession).mockImplementation(async (connectionId): Promise<SqlSession> => ({
    sessionId: `s${++sessions}`, connectionId, name: 'test', database: 'sakila', host: 'localhost', port: 3306, username: 'root', type: 'mysql',
  }));
  vi.mocked(sqlApi.closeSession).mockResolvedValue(undefined);
  vi.mocked(sqlApi.cancel).mockResolvedValue({ cancelled: true });
  vi.mocked(sqlApi.execute).mockImplementation(async (_session, sql) => rows(`ran ${sql}`));
  vi.mocked(sqlApi.metadata).mockImplementation(async (_session, body) => ({ type: 'metadata', items: (catalog[catalogKey(body)] ?? []) as never, hasMore: false }) as MetadataResponse);
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
});
afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

describe('Schema explorer', () => {
  it('lists schemas, then loads each level only when it is expanded', async () => {
    mount();
    await openEditor();
    expect(await item('sakila, default, schema')).toBeTruthy();
    expect(metadataCalls()).toEqual(['s1 schemas::']);

    await expand('sys, schema');
    for (const name of ['Tables, folder', 'Views, folder', 'Stored Procedures, folder', 'Functions, folder']) expect(await item(name)).toBeTruthy();
    expect(metadataCalls()).toEqual(['s1 schemas::']);

    const tables = within(screen.getByRole('tree', { name: 'Schemas' })).getAllByRole('treeitem', { name: 'Tables, folder' })[0];
    fireEvent.keyDown(tables, { key: 'ArrowRight' });
    await expand('sys_config, table');
    for (const name of ['Columns, folder', 'Indexes, folder', 'Foreign Keys, folder', 'Triggers, folder']) await expand(name);
    expect(await item('variable, varchar(128), column')).toBeTruthy();
    expect(await item('PRIMARY, variable, index')).toBeTruthy();
    expect(await item('No foreign keys')).toBeTruthy();
    expect(await item('sys_config_insert_set_user, BEFORE INSERT, trigger')).toBeTruthy();
    expect(screen.getByRole('treeitem', { name: 'variable, varchar(128), column' }).querySelector('img')?.getAttribute('data-icon')).toBe('primary-key-column');
    expect(metadataCalls()).toEqual(['s1 schemas::', 's1 tables:sys:', 's1 columns:sys:sys_config', 's1 indexes:sys:sys_config', 's1 foreignKeys:sys:sys_config', 's1 triggers:sys:sys_config']);
    expect(sqlApi.execute).not.toHaveBeenCalled();
  });

  it('opens a table preview in a new document and runs it through the normal pipeline', async () => {
    mount();
    await openEditor();
    await typeInEditor('SELECT kept');
    await expand('sys, schema');
    await expand('Tables, folder');
    fireEvent.doubleClick(await item('sys_config, table'));
    await screen.findByText('ran SELECT * FROM `sys`.`sys_config` LIMIT 1000');
    expect(executed()).toEqual(['s1 SELECT * FROM `sys`.`sys_config` LIMIT 1000']);
    expect(documentTab(/Query 2/).getAttribute('aria-selected')).toBe('true');
    expect(editorText()).toBe('SELECT * FROM `sys`.`sys_config` LIMIT 1000;');
    fireEvent.click(documentTab(/Query 1/));
    expect(editorText()).toBe('SELECT kept');
  });

  it('runs context menu actions: Show DDL, Show Definition, Set as Default Schema, copy and insert', async () => {
    mount();
    await openEditor();
    await expand('sys, schema');
    await expand('Tables, folder');
    const table = await item('sys_config, table');
    fireEvent.contextMenu(table);
    fireEvent.click(within(screen.getByRole('menu', { name: 'sys_config actions' })).getByRole('menuitem', { name: 'Show DDL' }));
    await waitFor(() => expect(executed()).toEqual(['s1 SHOW CREATE TABLE `sys`.`sys_config`']));
    expect(document.activeElement).toBe(await item('sys_config, table'));

    fireEvent.contextMenu(await item('sys_config, table'));
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'View/Edit Data' }).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Copy Qualified Name' }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('`sys`.`sys_config`'));
    expect(await screen.findByText('Copied the qualified name.')).toBeTruthy();

    await expand('Stored Procedures, folder');
    fireEvent.doubleClick(await item('ps_setup_enable, stored procedure'));
    await waitFor(() => expect(executed()).toContain('s1 SHOW CREATE PROCEDURE `sys`.`ps_setup_enable`'));

    fireEvent.click(screen.getByRole('button', { name: 'New query' }));
    expect(editorText()).toBe('');
    await expand('sys_config, table');
    await expand('Columns, folder');
    fireEvent.contextMenu(await item('value, varchar(128), column'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Insert Column Name into Editor' }));
    expect(editorText()).toBe('value');

    fireEvent.contextMenu(await item('sys, schema'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Set as Default Schema' }));
    expect(await item('sys, default, schema')).toBeTruthy();
    expect(executed()).toContain('s1 USE `sys`;');
    expect(await item('sakila, schema')).toBeTruthy();
  });

  it('shows failures with retry, refreshes, filters, and drops a collapsed level\'s late answer', async () => {
    let denied = true;
    let finishFunctions!: () => void;
    vi.mocked(sqlApi.metadata).mockImplementation(async (_session, body) => {
      if (body.kind === 'procedures' && denied) return { type: 'error', error: { reason: 'unauthorized', message: 'SELECT command denied' } };
      if (body.kind === 'functions') await new Promise<void>((resolve) => { finishFunctions = resolve; });
      return { type: 'metadata', items: (catalog[catalogKey(body)] ?? []) as never, hasMore: false } as MetadataResponse;
    });
    mount();
    await openEditor();
    await expand('sys, schema');
    await expand('Stored Procedures, folder');
    const error = await item('SELECT command denied. Press Enter to retry.');
    denied = false;
    fireEvent.keyDown(error, { key: 'Enter' });
    expect(await item('ps_setup_enable, stored procedure')).toBeTruthy();

    const functions = await expand('Functions, folder');
    expect(await item('Loading…')).toBeTruthy();
    fireEvent.keyDown(functions, { key: 'ArrowLeft' });
    await act(async () => { finishFunctions(); await Promise.resolve(); });
    expect(screen.queryByRole('treeitem', { name: 'format_bytes, text, function' })).toBeNull();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter schemas and objects' }), { target: { value: 'setup' } });
    expect(screen.queryByRole('treeitem', { name: 'sakila, default, schema' })).toBeNull();
    expect(screen.getByRole('treeitem', { name: 'ps_setup_enable, stored procedure' })).toBeTruthy();

    const before = vi.mocked(sqlApi.metadata).mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh schemas' }));
    await waitFor(() => expect(metadataCalls().slice(before)).toContain('s1 schemas::'));
  });

  it('opens Alter templates unrun and drops objects only after confirmation, then reloads them', async () => {
    mount();
    await openEditor();
    await expand('sys, schema');
    await expand('Tables, folder');
    fireEvent.contextMenu(await item('sys_config, table'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Alter Table…' }));
    expect(editorText()).toBe('ALTER TABLE `sys`.`sys_config`\n  ADD COLUMN `new_column` VARCHAR(255) NULL;');

    fireEvent.contextMenu(await item('sys_config, table'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Drop Table…' }));
    const dialog = screen.getByRole('dialog', { name: 'Drop table sys_config?' });
    expect(within(dialog).getByLabelText('Statement to run').textContent).toBe('DROP TABLE `sys`.`sys_config`;');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sqlApi.execute).not.toHaveBeenCalled();

    const before = metadataCalls().length;
    fireEvent.contextMenu(await item('sys_config, table'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Drop Table…' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Drop table' }));
    await waitFor(() => expect(executed()).toEqual(['s1 DROP TABLE `sys`.`sys_config`']));
    await waitFor(() => expect(metadataCalls().slice(before)).toContain('s1 tables:sys:'));

    // A schema is dropped only after its name is typed; the statement can also be opened unrun.
    fireEvent.contextMenu(await item('sys, schema'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Drop Schema…' }));
    const schemaDialog = screen.getByRole('dialog', { name: 'Drop schema sys?' });
    const dropButton = within(schemaDialog).getByRole<HTMLButtonElement>('button', { name: 'Drop schema' });
    expect(dropButton.disabled).toBe(true);
    fireEvent.change(within(schemaDialog).getByRole('textbox'), { target: { value: 'sys' } });
    expect(dropButton.disabled).toBe(false);
    fireEvent.click(within(schemaDialog).getByRole('button', { name: 'Open in Editor' }));
    expect(editorText()).toBe('DROP SCHEMA `sys`;');
    expect(executed()).toHaveLength(1);
  });

  it('Select All Rows reports how many rows exist beyond the result limit', async () => {
    vi.mocked(sqlApi.execute).mockResolvedValue({
      type: 'resultset', columns: [{ name: 'value' }], rows: [['a'], ['b']], returnedRows: 2, truncated: true, totalRows: 52341, warningCount: 0, executionTimeMs: 1,
    });
    mount();
    await openEditor();
    await expand('sys, schema');
    await expand('Tables, folder');
    fireEvent.contextMenu(await item('sys_config, table'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Select All Rows' }));
    await waitFor(() => expect(executed()).toEqual(['s1 SELECT * FROM `sys`.`sys_config`']));
    await waitFor(() => expect(document.body.textContent).toContain(`${(52341).toLocaleString()} rows returned · showing the first 2`));
  });

  it('renders only the visible part of a long tree and keeps keyboard navigation across all of it', async () => {
    const many = Array.from({ length: 1000 }, (_, index) => ({ name: `t${String(index).padStart(4, '0')}`, engine: 'InnoDB', estimatedRows: 0, comment: '' }));
    vi.mocked(sqlApi.metadata).mockImplementation(async (_session, body) => ({
      type: 'metadata', items: (body.kind === 'tables' && body.schema === 'sys' ? many : catalog[catalogKey(body)] ?? []) as never, hasMore: false,
    }) as MetadataResponse);
    mount();
    await openEditor();
    await expand('sys, schema');
    const tables = await expand('Tables, folder');
    expect((await item('t0000, table')).getAttribute('aria-setsize')).toBe('1000');
    const tree = screen.getByRole('tree', { name: 'Schemas' });
    expect(within(tree).getAllByRole('treeitem').length).toBeLessThan(100);
    expect(screen.queryByRole('treeitem', { name: 't0999, table' })).toBeNull();

    fireEvent.keyDown(tables, { key: 'End' });
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Functions, folder'));
    expect(screen.getByRole('treeitem', { name: 't0999, table' }).getAttribute('aria-posinset')).toBe('1000');
    expect(screen.queryByRole('treeitem', { name: 't0000, table' })).toBeNull();
    expect(within(tree).getAllByRole('treeitem').filter((row) => row.tabIndex === 0)).toHaveLength(1);

    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('sakila, default, schema'));
  });

  it('keeps each SQL Editor tab on its own session and metadata', async () => {
    mount();
    await openEditor();
    await item('sys, schema');
    fireEvent.click(screen.getByRole('tab', { name: 'Connections' }));
    await openEditor();
    await item('sys, schema');
    expect(metadataCalls()).toEqual(['s1 schemas::', 's2 schemas::']);
    await expand('sys, schema');
    await expand('Tables, folder');
    expect(metadataCalls().at(-1)).toBe('s2 tables:sys:');
  });
});

describe('SQL editor', () => {
  it('runs the selection, the current statement, or everything, and cancels', async () => {
    mount();
    await openEditor();
    const sql = 'SELECT 1;\nSELECT 2;\nSELECT 3;';
    const second = sql.indexOf('SELECT 2');
    await typeInEditor(sql, { anchor: second, head: second + 'SELECT 2'.length });
    fireEvent.keyDown(editorView().contentDOM, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(executed()).toEqual(['s1 SELECT 2']));

    await typeInEditor(sql, { anchor: 3, head: 3 });
    fireEvent.click(screen.getByRole('button', { name: /^Run Ctrl/ }));
    await waitFor(() => expect(executed().at(-1)).toBe('s1 SELECT 1'));

    let release!: () => void;
    vi.mocked(sqlApi.execute).mockImplementation(async (_session, statement) => {
      if (statement === 'SELECT 2') await new Promise<void>((resolve) => { release = resolve; });
      return rows(`ran ${statement}`);
    });
    vi.mocked(sqlApi.execute).mockClear();
    fireEvent.keyDown(editorView().contentDOM, { key: 'Enter', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(executed()).toEqual(['s1 SELECT 1', 's1 SELECT 2']));
    fireEvent.click(screen.getByRole('button', { name: /Cancel/ }));
    expect(sqlApi.cancel).toHaveBeenCalledWith('s1');
    await act(async () => release());
    expect(await screen.findByText('Cancelled before statement 3 of 3.')).toBeTruthy();
    expect(executed()).toEqual(['s1 SELECT 1', 's1 SELECT 2']);
    expect(screen.getByText('ran SELECT 1')).toBeTruthy();
  });

  it('refuses a routine split by ";" and runs DELIMITER scripts statement by statement', async () => {
    mount();
    await openEditor();
    await typeInEditor('CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND;', { anchor: 5, head: 5 });
    fireEvent.keyDown(editorView().contentDOM, { key: 'Enter', ctrlKey: true });
    expect((await screen.findByRole('alert')).textContent).toContain('DELIMITER $$');
    expect(sqlApi.execute).not.toHaveBeenCalled();

    await typeInEditor('DELIMITER $$\nCREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND$$\nDELIMITER ;\nCALL p();');
    fireEvent.click(screen.getByRole('button', { name: /Run All/ }));
    await waitFor(() => expect(executed()).toEqual(['s1 CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND', 's1 CALL p()']));
  });

  it('stores view preferences and restores a connection\'s documents', async () => {
    const view = mount();
    await openEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Word wrap' }));
    expect(screen.getByRole('button', { name: 'Word wrap' }).getAttribute('aria-pressed')).toBe('true');
    expect(editorView().contentDOM.classList.contains('cm-lineWrapping')).toBe(true);
    expect(JSON.parse(localStorage.getItem('endless.editor.settings')!)).toMatchObject({ wordWrap: true, minimap: false });
    expect(document.querySelector('.cm-minimap-gutter')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Minimap' }));
    // The minimap's code loads on first use, then the open editor shows it.
    await waitFor(() => expect(document.querySelector('.cm-minimap-gutter')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Minimap' }));
    expect(document.querySelector('.cm-minimap-gutter')).toBeNull();
    await typeInEditor('SELECT saved');
    view.unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(JSON.parse(localStorage.getItem('endless.editor.documents:c1')!)).toEqual({ version: 2, documents: [{ kind: 'query', title: 'Query 1', sql: 'SELECT saved' }] });

    reloadEditorSettings();
    mount();
    await openEditor();
    expect(editorText()).toBe('SELECT saved');
    expect(screen.getByRole('button', { name: 'Word wrap' }).getAttribute('aria-pressed')).toBe('true');
  });
});

describe('Schema completion', () => {
  const complete = async (doc: string, store: SchemaMetadataStore, defaultSchema: string | null) => {
    const state = EditorState.create({ doc });
    const source = schemaCompletionSource(() => store, () => defaultSchema);
    return await source(new CompletionContext(state, doc.length, true)) as CompletionResult | null;
  };

  it('offers schema objects after "schema.", columns after "table." and of referenced tables, from the cache', async () => {
    const store = new SchemaMetadataStore();
    store.setSession('s9');
    const labels = (result: CompletionResult | null) => result?.options.map((option) => option.label) ?? [];
    expect(labels(await complete('SELECT * FROM sys.', store, 'sakila'))).toEqual(['sys_config', 'host_summary', 'format_bytes']);
    expect(labels(await complete('SELECT sys_config.', store, 'sys'))).toEqual(['variable', 'value']);
    const plain = await complete('SELECT va FROM sys.sys_config', store, null);
    expect(plain).not.toBeNull();
    const calls = vi.mocked(sqlApi.metadata).mock.calls.length;
    await complete('SELECT * FROM sys.', store, 'sakila');
    expect(vi.mocked(sqlApi.metadata).mock.calls.length).toBe(calls);
    expect(vi.mocked(sqlApi.metadata).mock.calls.every(([session]) => session === 's9')).toBe(true);
    store.dispose();
  });

  it('quotes names that need it and finds referenced tables', async () => {
    vi.mocked(sqlApi.metadata).mockImplementation(async (_session, body) => ({ type: 'metadata', hasMore: false,
      items: (body.kind === 'schemas' ? [{ name: 'app' }] : body.kind === 'tables' ? [{ name: 'order items' }] : []) as never }) as MetadataResponse);
    const store = new SchemaMetadataStore();
    store.setSession('s9');
    const result = await complete('SELECT * FROM app.', store, null);
    expect(result?.options[0]).toMatchObject({ label: 'order items', apply: '`order items`' });
    expect(referencedTables('SELECT * FROM `my db`.`t``1` JOIN other o', 'app')).toEqual([{ schema: 'my db', table: 't`1' }, { schema: 'app', table: 'other' }]);
    store.dispose();
  });
});

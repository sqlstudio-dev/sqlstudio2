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

import { act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { iconFor, schemaIcons, unknownIcon } from '../src/components/schema/SchemaIcon';
import { ApiError } from '../src/api/apiError';
import { dialectFor } from '../src/sql/dialects';
import { sqlApi } from '../src/api/sqlApi';
import type { MetadataKind, MetadataOwner, MetadataResponse } from '../src/models/metadata';
import { SchemaMetadataStore, type MetadataEntry } from '../src/schema/SchemaMetadataStore';
import { buildRows, dropScope, dropTargetFor, menuFor, pathKey, type SchemaNode } from '../src/schema/schemaTree';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: { metadata: vi.fn() } }));

const ready = (items: { name: string }[], hasMore = false): MetadataEntry => ({ status: 'ready', items: items as never, hasMore, loadingMore: false });
const fakeGet = (entries: Record<string, MetadataEntry>) =>
  <K extends MetadataKind>(kind: K, owner: MetadataOwner = {}) => (entries[`${kind}:${owner.schema ?? ''}:${owner.table ?? ''}`] ?? { status: 'idle' }) as MetadataEntry<K>;

describe('Schema tree rows', () => {
  it('previews Oracle objects with quoted names and an Oracle row limit', () => {
    const dialect = dialectFor({ id: 'oracle', name: 'Oracle', defaultPort: 1521, watermark: 'oracle', driver: 'oracledb',
      aliases: [], available: true, unavailableReason: null, sqlDialect: 'oracle' });
    expect(dialect.selectRows('Studio', 'Sales"Data', 10)).toBe('SELECT * FROM "Studio"."Sales""Data" FETCH FIRST 10 ROWS ONLY;');
    expect(dialect.selectRows('Studio', 'Orders', null)).toBe('SELECT * FROM "Studio"."Orders";');
    const actions = menuFor({ type: 'table', schema: 'Studio', name: 'Orders', item: { name: 'Orders' } },
      { dialect, busy: false, previewLimit: 10 }).map(entry => entry.action);
    expect(actions).toContain('select-rows');
    expect(actions).not.toContain('alter-table');
  });

  const entries = {
    'schemas::': ready([{ name: 'sakila' }, { name: 'sys' }]),
    'tables:sakila:': ready([{ name: 'actor' }, { name: 'film' }], true),
    'views:sakila:': ready([]),
    'procedures:sakila:': { status: 'error', items: [], reason: 'unauthorized', message: 'Access denied' } as MetadataEntry,
    'columns:sakila:film': ready([{ name: 'film_id', type: 'int', columnKey: 'PRI' }, { name: 'title', type: 'varchar(128)', columnKey: '' }] as never),
  };
  const sakila = pathKey('s', 'sakila');
  const tables = pathKey('s', 'sakila', 'c', 'tables');
  const film = pathKey('s', 'sakila', 'c', 'tables', 'o', 'film');
  const filmColumns = pathKey('s', 'sakila', 'c', 'tables', 'o', 'film', 't', 'columns');
  const expanded = new Set([sakila, tables, film, filmColumns, pathKey('s', 'sakila', 'c', 'views'), pathKey('s', 'sakila', 'c', 'procedures'), pathKey('s', 'sakila', 'c', 'functions')]);

  it('maps metadata to the Workbench-like hierarchy with levels, positions and status rows', () => {
    const rows = buildRows({ get: fakeGet(entries), expanded, filter: '', defaultSchema: 'sakila' });
    const outline = rows.map((row) => `${'  '.repeat(row.level - 1)}${row.label}${row.detail ? ` [${row.detail}]` : ''}`);
    expect(outline).toEqual([
      'sakila [default]', '  Tables', '    actor', '    film', '      Columns', '        film_id [int]', '        title [varchar(128)]',
      '      Indexes', '      Foreign Keys', '      Triggers', '    Load more…', '  Views', '    No views', '  Stored Procedures', '    Access denied',
      '  Functions', '    Loading…', 'sys',
    ]);
    const filmRow = rows.find((row) => row.key === film)!;
    expect(filmRow).toMatchObject({ level: 3, position: 2, siblings: 3, expandable: true, expanded: true, icon: 'table', parentKey: tables });
    expect(rows.find((row) => row.label === 'film_id')!.icon).toBe('primary-key-column');
    expect(rows.find((row) => row.label === 'Access denied')!.node).toMatchObject({ type: 'status', status: 'error', reason: 'unauthorized', kind: 'procedures' });
  });

  it('filters by schema and loaded object names', () => {
    const labels = (filter: string) => buildRows({ get: fakeGet(entries), expanded, filter, defaultSchema: null }).map((row) => row.label);
    expect(labels('SYS')).toEqual(['sys']);
    const byObject = labels('fil');
    expect(byObject).toContain('film');
    expect(byObject).not.toContain('actor');
    expect(byObject).not.toContain('sys');
    expect(labels('sakila')).toContain('actor');
    expect(labels('zzz')).toEqual(['No matches']);
  });

  it('drops what a node stands for and reloads only the levels that listed it', () => {
    const index = { type: 'index', schema: 's', table: 't', item: { name: 'PRIMARY', indexType: 'BTREE', unique: true, primary: true, columns: ['id'] } } as const;
    expect(dropTargetFor(index)).toEqual({ kind: 'index', schema: 's', table: 't', name: 'PRIMARY', primary: true });
    expect(dropTargetFor({ type: 'collection', schema: 's', collection: 'tables' })).toBeNull();
    expect(dropScope({ kind: 'table', schema: 's', name: 't' })).toEqual({ schema: 's', kind: 'tables' });
    expect(dropScope({ kind: 'column', schema: 's', table: 't', name: 'c' })).toEqual({ schema: 's', table: 't' });
    expect(dropScope({ kind: 'schema', schema: 's' })).toEqual({});
  });

  it('keys are unambiguous for any names', () => {
    expect(pathKey('s', 'a/b')).not.toBe(pathKey('s', 'a', 'b'));
  });

  it('scopes context menus by node type and explains disabled entries', () => {
    const options = { previewLimit: 250, isDefaultSchema: false, busy: false };
    const actions = (node: SchemaNode, extra = {}) => menuFor(node, { ...options, ...extra }).map((entry) => entry.action);
    expect(actions({ type: 'schema', schema: 's' })).toEqual(['set-default', 'refresh', 'copy-name', 'copy-qualified', 'create-table', 'create-view', 'create-procedure', 'create-function', 'drop']);
    expect(menuFor({ type: 'schema', schema: 's' }, { ...options, isDefaultSchema: true })[0].disabled).toBe('Already the default schema.');
    const table = { type: 'table', schema: 's', name: 't', item: { name: 't' } } as const;
    expect(menuFor(table, options)[0].label).toBe('Select Rows (LIMIT 250)');
    expect(menuFor(table, options).find((entry) => entry.action === 'edit-data')!.disabled).toBeTruthy();
    expect(menuFor(table, { ...options, busy: true }).find((entry) => entry.action === 'show-ddl')!.disabled).toBe('A query is running in this tab.');
    expect(actions({ type: 'column', schema: 's', table: 't', item: { name: 'c' } as never })).toEqual(['copy-name', 'copy-qualified', 'insert-name', 'column-details', 'alter-column', 'drop']);
    expect(actions({ type: 'column', schema: 's', table: 'v', item: { name: 'c' } as never, inView: true })).toEqual(['copy-name', 'copy-qualified', 'insert-name', 'column-details']);
    expect(actions(table)).toContain('alter-table');
    expect(actions({ type: 'view', schema: 's', name: 'v', item: { name: 'v' } })).not.toContain('alter-table');
    expect(menuFor(table, { ...options, busy: true }).find((entry) => entry.action === 'drop')).toMatchObject({ label: 'Drop Table…', disabled: 'A query is running in this tab.' });
    expect(actions({ type: 'procedure', schema: 's', name: 'p', item: { name: 'p' } })).toContain('insert-template');
    expect(actions({ type: 'collection', schema: 's', collection: 'views' })).toEqual(['refresh', 'create-view']);
  });
});

describe('Schema icons', () => {
  it('maps every node kind to an icon and falls back for unknown kinds', () => {
    for (const kind of ['schema', 'collection', 'table', 'view', 'procedure', 'function', 'column', 'primary-key-column', 'index', 'primary-key', 'foreign-key', 'trigger']) {
      expect(iconFor(kind)).toBe(schemaIcons[kind as keyof typeof schemaIcons]);
      expect(iconFor(kind)).not.toBe(unknownIcon);
    }
    expect(new Set(Object.values(schemaIcons)).size).toBeGreaterThanOrEqual(10);
    expect(iconFor('sequence')).toBe(unknownIcon);
  });
});

describe('Schema metadata store', () => {
  let store: SchemaMetadataStore;
  const answer = (items: { name: string }[], hasMore = false): MetadataResponse => ({ type: 'metadata', items: items as never, hasMore });
  beforeEach(() => { vi.mocked(sqlApi.metadata).mockReset(); store = new SchemaMetadataStore(); store.setSession('s1'); });
  afterEach(() => store.dispose());

  it('loads a level once, caches it, and pages with Load more', async () => {
    vi.mocked(sqlApi.metadata).mockResolvedValueOnce(answer([{ name: 'a' }], true)).mockResolvedValueOnce(answer([{ name: 'b' }]));
    expect(await store.ensure('tables', { schema: 's' })).toEqual([{ name: 'a' }]);
    await store.ensure('tables', { schema: 's' });
    expect(sqlApi.metadata).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sqlApi.metadata).mock.calls[0].slice(0, 2)).toEqual(['s1', { kind: 'tables', schema: 's', offset: 0, limit: 500 }]);
    await act(async () => { store.loadMore('tables', { schema: 's' }); await Promise.resolve(); });
    expect(vi.mocked(sqlApi.metadata).mock.calls[1][1]).toMatchObject({ offset: 1 });
    expect(store.get('tables', { schema: 's' })).toMatchObject({ status: 'ready', items: [{ name: 'a' }, { name: 'b' }], hasMore: false });
  });

  it('keeps failures until retried, so completion never hammers the server', async () => {
    vi.mocked(sqlApi.metadata).mockResolvedValueOnce({ type: 'error', error: { reason: 'unauthorized', message: 'Access denied' } });
    await store.ensure('schemas');
    await store.ensure('schemas');
    expect(sqlApi.metadata).toHaveBeenCalledTimes(1);
    expect(store.get('schemas')).toMatchObject({ status: 'error', reason: 'unauthorized' });
    vi.mocked(sqlApi.metadata).mockResolvedValueOnce(answer([{ name: 'ok' }]));
    store.retry('schemas');
    expect(await store.ensure('schemas')).toEqual([{ name: 'ok' }]);
  });

  it('reports a vanished session as disconnected', async () => {
    vi.mocked(sqlApi.metadata).mockRejectedValueOnce(new ApiError('SQL session not found.', 404));
    await store.ensure('schemas');
    expect(store.get('schemas')).toMatchObject({ status: 'error', reason: 'disconnected' });
  });

  it('drops answers after a collapse, a reconnect, an invalidation or disposal', async () => {
    const pending: ((value: MetadataResponse) => void)[] = [];
    vi.mocked(sqlApi.metadata).mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
    void store.ensure('columns', { schema: 's', table: 't' });
    store.cancel('columns', { schema: 's', table: 't' });
    expect(store.get('columns', { schema: 's', table: 't' }).status).toBe('idle');
    expect(vi.mocked(sqlApi.metadata).mock.calls[0][2]?.aborted).toBe(true);
    pending[0](answer([{ name: 'late' }]));
    await Promise.resolve();
    expect(store.get('columns', { schema: 's', table: 't' }).status).toBe('idle');

    void store.ensure('schemas');
    store.setSession('s2');
    pending[1](answer([{ name: 'old session' }]));
    await Promise.resolve();
    expect(store.get('schemas').status).toBe('idle');

    void store.ensure('tables', { schema: 'x' });
    store.invalidate({ schema: 'x' });
    pending[2](answer([{ name: 'stale' }]));
    await Promise.resolve();
    expect(store.get('tables', { schema: 'x' }).status).toBe('idle');

    void store.ensure('views', { schema: 'y' });
    store.dispose();
    pending[3](answer([{ name: 'gone' }]));
    await Promise.resolve();
    expect(store.get('views', { schema: 'y' }).status).toBe('idle');
  });

  it('invalidates the right levels', async () => {
    vi.mocked(sqlApi.metadata).mockImplementation(async (_session, body) => answer([{ name: `${body.kind}:${body.schema ?? ''}:${body.table ?? ''}` }]));
    const load = async () => Promise.all([store.ensure('schemas'), store.ensure('tables', { schema: 'a' }), store.ensure('views', { schema: 'a' }),
      store.ensure('columns', { schema: 'a', table: 't' }), store.ensure('tables', { schema: 'b' })]);
    const loaded = () => [store.get('schemas'), store.get('tables', { schema: 'a' }), store.get('views', { schema: 'a' }),
      store.get('columns', { schema: 'a', table: 't' }), store.get('tables', { schema: 'b' })].map((entry) => entry.status === 'ready');
    await load();
    store.invalidate({ schema: 'a', table: 't' });
    expect(loaded()).toEqual([true, true, true, false, true]);
    await load();
    store.invalidate({ schema: 'a', kind: 'tables' });
    expect(loaded()).toEqual([true, false, true, false, true]);
    await load();
    store.invalidate({ schema: 'a' });
    expect(loaded()).toEqual([true, false, false, false, true]);
    await load();
    store.invalidate();
    expect(loaded()).toEqual([false, false, false, false, false]);
  });

  it('reports disconnected without a session and never calls the server', async () => {
    const offline = new SchemaMetadataStore();
    expect(await offline.ensure('schemas')).toEqual([]);
    expect(offline.get('schemas')).toMatchObject({ status: 'error', reason: 'disconnected' });
    expect(sqlApi.metadata).not.toHaveBeenCalled();
  });
});

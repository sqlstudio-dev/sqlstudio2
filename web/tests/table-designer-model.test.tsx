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


import { describe, expect, it } from 'vitest';
import type { DataTypeDescriptor, TypeParameterDescriptor } from '../src/models/tableDesigner';
import { hasUnsavedWork, initialSqlWorkspaceState, sqlWorkspaceReducer, tableDesignDocument } from '../src/reducers/sqlWorkspaceReducer';
import { menuFor } from '../src/schema/schemaTree';
import { tsqlDialect } from '../src/sql/dialects';
import { loadDocuments, saveDocuments } from '../src/editor/persistence';
import {
  alterTableDesign, canMoveColumn, columnDependents, designTitle, emptyColumn, emptyIndex, formatType, isDirty, isUniqueColumn, newTableDesign,
  normalizeDraft, parseTypeText, tableDesignReducer, type TableDesign,
} from '../src/tableDesigner/design';

const parameter = (id: string, patch: Partial<TypeParameterDescriptor> = {}): TypeParameterDescriptor => ({
  id, label: id[0].toUpperCase() + id.slice(1), kind: 'integer', required: false, min: 0, max: 65535, defaultValue: null, choices: [],
  maxItems: null, maxLength: null, ...patch,
});
const type = (id: string, sqlName: string, parameters: TypeParameterDescriptor[] = [], aliases: string[] = []): DataTypeDescriptor =>
  ({ id, sqlName, category: 'Test', parameters, supportedAttributes: [], aliases, deprecated: false, description: '' });
const TYPES = [
  type('int', 'INT', [], ['INTEGER']),
  type('varchar', 'VARCHAR', [parameter('length', { required: true, defaultValue: 45 })]),
  type('nvarchar', 'NVARCHAR', [parameter('length', { defaultValue: 50, choices: ['MAX'] })]),
  type('decimal', 'DECIMAL', [parameter('precision', { defaultValue: 10 }), parameter('scale', { defaultValue: 0 })]),
  type('enum', 'ENUM', [parameter('values', { kind: 'enum-list', required: true })]),
  type('double', 'DOUBLE', [], ['DOUBLE PRECISION']),
  type('alias:dbo.Phone', 'dbo.Phone'),
];

const design = (): TableDesign => newTableDesign({ connectionId: 'c1', connectionName: 'test', schema: 'app' }, 'row-1');
const insert = (state: TableDesign, name: string, next: string) =>
  tableDesignReducer(state, { type: 'COLUMN_INSERTED', column: emptyColumn(state.insertionId, { name, typeId: 'int' }), nextInsertionId: next });

describe('Table design reducer', () => {
  it('turns the insertion row into a column once, whatever repeats the same edit', () => {
    const first = insert(design(), 'id', 'row-2');
    expect(first.draft.columns.map((column) => column.id)).toEqual(['row-1']);
    expect(first.insertionId).toBe('row-2');
    // A blur after Enter (or any replay) carries the old insertion id and is ignored.
    const replay = tableDesignReducer(first, { type: 'COLUMN_INSERTED', column: emptyColumn('row-1', { name: 'id' }), nextInsertionId: 'row-3' });
    expect(replay).toBe(first);
  });

  it('keeps primary keys NOT NULL, moves, removes, changes options and resets', () => {
    let state = insert(insert(design(), 'a', 'row-2'), 'b', 'row-3');
    state = tableDesignReducer(state, { type: 'COLUMN_CHANGED', columnId: 'row-2', patch: { primaryKey: true } });
    expect(state.draft.columns[1]).toMatchObject({ primaryKey: true, notNull: true });
    state = tableDesignReducer(state, { type: 'COLUMN_MOVED', columnId: 'row-2', offset: -1 });
    expect(state.draft.columns.map((column) => column.name)).toEqual(['b', 'a']);
    expect(tableDesignReducer(state, { type: 'COLUMN_MOVED', columnId: 'row-2', offset: -1 })).toBe(state);
    state = tableDesignReducer(state, { type: 'OPTION_CHANGED', option: 'engine', value: 'InnoDB' });
    state = tableDesignReducer(state, { type: 'COLUMN_ATTRIBUTE_CHANGED', columnId: 'row-1', attribute: 'unsigned', value: true });
    expect(state.draft.options).toEqual({ engine: 'InnoDB' });
    expect(state.draft.columns[1].attributes).toEqual({ unsigned: true });
    state = tableDesignReducer(state, { type: 'OPTION_CHANGED', option: 'engine', value: null });
    expect(state.draft.options).toEqual({});
    expect(isDirty(state)).toBe(true);
    state = tableDesignReducer(state, { type: 'DESIGN_RESET' });
    expect(state.draft.columns).toEqual([]);
    expect(isDirty(state)).toBe(false);
  });

  it('stops editing once the table is created', () => {
    const created = tableDesignReducer(insert(design(), 'id', 'row-2'), { type: 'DESIGN_CREATED' });
    expect(created.created).toBe(true);
    expect(isDirty(created)).toBe(false);
    expect(tableDesignReducer(created, { type: 'TABLE_CHANGED', patch: { name: 'other' } })).toBe(created);
  });

  it('finds what a deleted column would break', () => {
    let state = insert(insert(design(), 'price', 'row-2'), 'total', 'row-3');
    state = tableDesignReducer(state, { type: 'COLUMN_CHANGED', columnId: 'row-1', patch: { primaryKey: true } });
    state = tableDesignReducer(state, { type: 'COLUMN_CHANGED', columnId: 'row-2', patch: { computed: { expression: '`price` * 2', persisted: false } } });
    expect(columnDependents(state.draft, 'row-1')).toEqual(['it is part of the primary key', 'the expression of total uses it']);
    expect(columnDependents(state.draft, 'row-2')).toEqual([]);
  });
});

describe('Type text', () => {
  it('formats types with their parameters', () => {
    expect(formatType(TYPES[1], { length: 45 })).toBe('VARCHAR(45)');
    expect(formatType(TYPES[3], { precision: 10, scale: 2 })).toBe('DECIMAL(10,2)');
    expect(formatType(TYPES[4], { values: ['a', "it's"] })).toBe("ENUM('a','it''s')");
    expect(formatType(TYPES[0], {})).toBe('INT');
  });

  it('reads typed types using only the descriptors and never clamps values', () => {
    expect(parseTypeText('varchar(100)', TYPES)).toEqual({ typeId: 'varchar', params: { length: 100 } });
    expect(parseTypeText('VARCHAR(99999)', TYPES)).toEqual({ typeId: 'varchar', params: { length: 99999 } });
    expect(parseTypeText('varchar', TYPES)).toEqual({ typeId: 'varchar', params: { length: 45 } });
    expect(parseTypeText(' decimal( 10 , 2 ) ', TYPES)).toEqual({ typeId: 'decimal', params: { precision: 10, scale: 2 } });
    expect(parseTypeText('nvarchar(max)', TYPES)).toEqual({ typeId: 'nvarchar', params: { length: 'MAX' } });
    expect(parseTypeText("enum('a,b', 'it''s')", TYPES)).toEqual({ typeId: 'enum', params: { values: ['a,b', "it's"] } });
    expect(parseTypeText('integer', TYPES)).toEqual({ typeId: 'int', params: {} });
    expect(parseTypeText('double precision', TYPES)).toEqual({ typeId: 'double', params: {} });
    expect(parseTypeText('dbo.phone', TYPES)).toEqual({ typeId: 'alias:dbo.Phone', params: {} });
    expect(parseTypeText('varchar(abc)', TYPES)).toEqual({ error: 'Length must be a whole number.' });
    expect(parseTypeText('decimal(1,2,3)', TYPES)).toEqual({ error: 'DECIMAL takes at most 2 parameters.' });
    expect(parseTypeText('int(11)', TYPES)).toEqual({ error: 'INT takes no parameters.' });
    expect(parseTypeText('geohash', TYPES)).toEqual({ error: 'geohash is not a data type of this server.' });
    expect(parseTypeText("enum(a)", TYPES)).toMatchObject({ error: expect.stringContaining('single quotes') });
  });
});

describe('Designs in a workspace', () => {
  it('keeps the document title in step with the table name and reports unsaved work', () => {
    let state = sqlWorkspaceReducer(initialSqlWorkspaceState('editor'), { type: 'DOCUMENT_OPENED', document: tableDesignDocument('d1', design()) });
    expect(state.documents[1]).toMatchObject({ kind: 'table', title: 'new_table — Table' });
    expect(hasUnsavedWork(state.documents[1])).toBe(false);
    state = sqlWorkspaceReducer(state, { type: 'TABLE_DESIGN_CHANGED', documentId: 'd1', action: { type: 'TABLE_CHANGED', patch: { name: 'customers' } } });
    expect(state.documents[1]).toMatchObject({ title: 'customers — Table' });
    expect(hasUnsavedWork(state.documents[1])).toBe(true);
    // Query text actions do not touch designs.
    expect(sqlWorkspaceReducer(state, { type: 'SQL_INPUT_CHANGED', documentId: 'd1', sql: 'x' })).toBe(state);
  });
});

describe('T-SQL explorer dialect', () => {
  it('writes SQL Server statements and hides actions it cannot express', () => {
    expect(tsqlDialect.selectRows('dbo', 'my]table', 100)).toBe('SELECT TOP (100) * FROM [dbo].[my]]table];');
    expect(tsqlDialect.selectRows('dbo', 't', null)).toBe('SELECT * FROM [dbo].[t];');
    expect(tsqlDialect.definition('view', 'dbo', "it's")).toBe("EXEC sp_helptext N'[dbo].[it''s]';");
    expect(tsqlDialect.definition('table', 'dbo', 't')).toBeNull();
    expect(tsqlDialect.drop({ kind: 'index', schema: 'dbo', table: 't', name: 'ix' })).toBe('DROP INDEX [ix] ON [dbo].[t];');
    expect(tsqlDialect.drop({ kind: 'index', schema: 'dbo', table: 't', name: 'PK_t', primary: true })).toBe('ALTER TABLE [dbo].[t] DROP CONSTRAINT [PK_t];');
    expect(tsqlDialect.forEditor('order')).toBe('[order]');
    expect(tsqlDialect.forEditor('customers')).toBe('customers');
    const options = { previewLimit: 10, isDefaultSchema: false, busy: false, dialect: tsqlDialect };
    expect(menuFor({ type: 'schema', schema: 'dbo' }, options).map((entry) => entry.action)).not.toContain('set-default');
    const table = { type: 'table', schema: 'dbo', name: 't', item: { name: 't' } } as const;
    expect(menuFor(table, options).map((entry) => entry.action)).not.toContain('show-ddl');
    expect(menuFor({ type: 'view', schema: 'dbo', name: 'v', item: { name: 'v' } }, options).map((entry) => entry.action)).toContain('show-ddl');
  });
});

describe('Table design sections and persistence', () => {
  const definition = () => normalizeDraft({ schema: 'app', name: 'people', columns: [
    emptyColumn('col-1', { name: 'id', typeId: 'int', primaryKey: true, notNull: true }), emptyColumn('col-2', { name: 'email', typeId: 'varchar', params: { length: 50 } }),
    emptyColumn('col-3', { name: 'created', typeId: 'datetime' })],
  indexes: [{ id: 'idx-1', name: 'by_email', typeId: 'INDEX', columns: [{ columnId: 'col-2', descending: false, length: null }, { columnId: 'col-3', descending: true, length: null }],
    unique: false, constraint: false, included: ['col-3'], filter: '', comment: '' }],
  foreignKeys: [{ id: 'fk-1', name: 'fk', referencedSchema: 'app', referencedTable: 'x', columns: [{ columnId: 'col-2', referencedColumn: 'mail' }], onDelete: '', onUpdate: '' }],
  partitioning: { strategy: 'KEY', expression: '', columns: ['col-2'], count: 4, partitions: [], settings: {} } });
  const target = { connectionId: 'c1', connectionName: 'test', schema: 'app' };

  it('removing a column removes every reference to it', () => {
    const design = alterTableDesign(target, definition(), 'new-col', 'new-idx');
    const next = tableDesignReducer(design, { type: 'COLUMN_REMOVED', columnId: 'col-2' });
    expect(next.draft.indexes[0].columns.map((part) => part.columnId)).toEqual(['col-3']);
    expect(next.draft.foreignKeys[0].columns).toEqual([]);
    expect(next.draft.partitioning?.columns).toEqual([]);
    expect(columnDependents(design.draft, 'col-2')).toEqual(['index by_email uses it', 'foreign key fk uses it', 'the table is partitioned by it']);
    // An index left without key columns goes too.
    expect(tableDesignReducer(next, { type: 'COLUMN_REMOVED', columnId: 'col-3' }).draft.indexes).toEqual([]);
  });

  it('UQ is a one-column unique index, and the index insertion row adds once', () => {
    let design = newTableDesign(target, 'c', 'i');
    design = tableDesignReducer(design, { type: 'COLUMN_INSERTED', column: emptyColumn('c', { name: 'code', typeId: 'int' }), nextInsertionId: 'c2' });
    const index = emptyIndex('u1', 'INDEX', { name: 'code_UNIQUE', unique: true, columns: [{ columnId: 'c', descending: false, length: null }] });
    design = tableDesignReducer(design, { type: 'COLUMN_UNIQUE_SET', columnId: 'c', unique: true, index });
    expect(isUniqueColumn(design.draft, design.draft.columns[0])).toBe(true);
    expect(tableDesignReducer(design, { type: 'COLUMN_UNIQUE_SET', columnId: 'c', unique: true, index: { ...index, id: 'u2' } })).toBe(design);
    expect(tableDesignReducer(design, { type: 'COLUMN_UNIQUE_SET', columnId: 'c', unique: false }).draft.indexes).toEqual([]);
    const inserted = tableDesignReducer(design, { type: 'INDEX_INSERTED', index: emptyIndex('i', 'INDEX', { name: 'ix' }), nextInsertionId: 'i2' });
    expect(inserted.draft.indexes.map((item) => item.name)).toEqual(['code_UNIQUE', 'ix']);
    expect(tableDesignReducer(inserted, { type: 'INDEX_INSERTED', index: emptyIndex('i', 'INDEX', { name: 'ix' }), nextInsertionId: 'i3' })).toBe(inserted);
  });

  it('alter designs compare with the original, and only new columns move where the server cannot reorder', () => {
    let design = alterTableDesign(target, definition(), 'new-col', 'new-idx');
    expect(designTitle(design)).toBe('people — Alter Table');
    expect(isDirty(design)).toBe(false);
    expect(canMoveColumn(design, false, 'col-2', 1)).toBe(false);
    design = tableDesignReducer(design, { type: 'COLUMN_INSERTED', column: emptyColumn('new-col', { name: 'a', typeId: 'int' }), nextInsertionId: 'n2' });
    design = tableDesignReducer(design, { type: 'COLUMN_INSERTED', column: emptyColumn('n2', { name: 'b', typeId: 'int' }), nextInsertionId: 'n3' });
    expect(canMoveColumn(design, false, 'n2', -1)).toBe(true);
    expect(canMoveColumn(design, false, 'new-col', -1)).toBe(false);
    expect(canMoveColumn(design, true, 'col-2', 1)).toBe(true);
    const fresh = { ...definition(), comment: 'changed elsewhere' };
    const rebased = tableDesignReducer(design, { type: 'DEFINITION_REBASED', definition: fresh });
    expect([rebased.original?.comment, rebased.draft.columns.length]).toEqual(['changed elsewhere', 5]);
    const loaded = tableDesignReducer(design, { type: 'DEFINITION_LOADED', definition: fresh });
    expect([loaded.draft.columns.length, isDirty(loaded)]).toEqual([3, false]);
  });

  it('saves unfinished designs with query text, without anything secret, and restores both', () => {
    const design = tableDesignReducer(alterTableDesign(target, definition(), 'n', 'i'), { type: 'SECTION_SELECTED', section: 'indexes' });
    saveDocuments('c1', [{ kind: 'query', title: 'Query 1', sql: 'SELECT 1' }, { kind: 'table', title: 'people — Alter Table', design }]);
    const stored = localStorage.getItem('endless.editor.documents:c1')!;
    expect(stored).not.toMatch(/password/i);
    const restored = loadDocuments('c1');
    expect(restored.map((document) => document.kind)).toEqual(['query', 'table']);
    expect(restored[1].kind === 'table' && restored[1].design.section).toBe('indexes');
    // Version 1 (query text only) still loads.
    localStorage.setItem('endless.editor.documents:c2', JSON.stringify({ version: 1, documents: [{ title: 'Query 1', sql: 'SELECT 2' }] }));
    expect(loadDocuments('c2')).toEqual([{ kind: 'query', title: 'Query 1', sql: 'SELECT 2' }]);
    localStorage.setItem('endless.editor.documents:c3', JSON.stringify({ version: 2, documents: [{ kind: 'table', title: 'x', design: { draft: 1 } }] }));
    expect(loadDocuments('c3')).toEqual([]);
  });
});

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
import { diagramEdges } from '../src/components/modeling/DiagramCanvas';
import type { ModelDocument, OpenedModel } from '../src/models/modeling';
import type { ColumnDraft, DataTypeDescriptor, TableDesignerCapabilities, TableDraft } from '../src/models/tableDesigner';
import { addLayer, addNote, layerContents, layerPlacements, notePlacements, resizeAnnotation, stackLayer, updateAnnotation } from '../src/modeling/annotations';
import { copySelection, pasteClipboard } from '../src/modeling/clipboard';
import { deleteTable, findTable, tablePlacements, updateTable } from '../src/modeling/diagram';
import { arrangeDiagram, layeredLayout } from '../src/modeling/layout';
import { renameSchema, type CommandResult } from '../src/modeling/modelCommands';
import { HISTORY_LIMIT, isModelDirty, modelingReducer, type ModelingState } from '../src/modeling/modelingReducer';
import {
  applyRelationship, candidateKeys, createJunction, deleteRelationship, diagramRoutes, modelRelationships, relationshipProblems, setRoute, type RelationshipSpec,
} from '../src/modeling/relationships';
import { bendInsertIndex, orthogonalRoute, type Point } from '../src/modeling/routing';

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
const table = (name: string, columns: ColumnDraft[] = [], patch: Partial<TableDraft> = {}): TableDraft => ({
  schema: 'shop', name, comment: '', options: {}, columns, indexes: [], foreignKeys: [], triggers: [], partitioning: null, ...patch,
});
const column = (id: string, name: string, patch: Partial<ColumnDraft> = {}): ColumnDraft => ({
  id, name, typeId: 'int', params: {}, primaryKey: false, notNull: false, unique: false, default: { kind: 'none', value: '' }, comment: '',
  attributes: {}, computed: null, ...patch,
});
const placement = (id: string, objectId: string, x: number, y: number, patch: Record<string, unknown> = {}) =>
  ({ id, kind: 'table', objectId, x, y, width: null, color: null, collapsed: false, locked: false, ...patch });
/** customers(id PK unsigned auto-increment) and orders(id PK, code); both placed on the main diagram. */
const model = (): ModelDocument => ({
  format: 'endless.sqlmodel', version: 1,
  model: { id: 'm1', name: 'Shop', description: '', author: '', engine: { plugin: 'mysql', version: 'mysql-8.4' }, defaultSchema: 'shop', settings: {},
    createdAt: '2026-12-01T10:00:00+00:00', modifiedAt: '2026-12-01T10:00:00+00:00', revision: 0 },
  schemas: [{ id: 's1', name: 'shop', tables: [
    { id: 't1', definition: table('orders', [column('o1', 'id', { primaryKey: true, notNull: true }), column('o2', 'code', { typeId: 'varchar', params: { length: 20 } })]) },
    { id: 't2', definition: table('customers', [column('c1', 'id', { primaryKey: true, notNull: true, attributes: { unsigned: true, autoIncrement: true } })]) }] }],
  diagrams: [{ id: 'd1', name: 'Main diagram', viewport: { x: 0, y: 0, zoom: 1 },
    placements: [placement('p1', 't1', 40, 60), placement('p2', 't2', 400, 60)] }],
});
const ok = (result: CommandResult): ModelDocument => { if ('error' in result) throw new Error(result.error); return result.document; };
const counter = (prefix = 'n') => { let next = 0; return () => `${prefix}${++next}`; };
const spec = (patch: Partial<RelationshipSpec> = {}): RelationshipSpec => ({
  childTableId: 't1', parentTableId: 't2', keyColumnIds: ['c1'], columns: [{ kind: 'new', name: 'customer_id' }], name: 'fk_orders_customers',
  onDelete: 'RESTRICT', onUpdate: 'RESTRICT', identifying: false, oneToOne: false, optional: false, keyId: null, indexType: 'BTREE', ...patch,
});
const orders = (document: ModelDocument) => findTable(document, 't1')!.table.definition;

describe('Relationships', () => {
  it('keeps the ordered pairs of a composite key together on a single edge after a column rename', () => {
    let document = model();
    const parent = findTable(document, 't2')!.table.definition;
    document = ok(updateTable(document, 't2', { ...parent, columns: [...parent.columns,
      column('tenant', 'tenant_id', { primaryKey: true, notNull: true })] }));
    document = ok(applyRelationship(document, spec({ keyColumnIds: ['c1', 'tenant'],
      columns: [{ kind: 'new', name: 'customer_id' }, { kind: 'new', name: 'customer_tenant' }] }), counter()));
    const before = modelRelationships(document)[0];
    const updated = findTable(document, 't2')!.table.definition;
    document = ok(updateTable(document, 't2', { ...updated, columns: updated.columns.map(field =>
      field.id === 'tenant' ? { ...field, name: 'tenant_number' } : field) }));
    const edges = diagramEdges(document, document.diagrams[0], []);
    expect(edges).toHaveLength(1);
    expect(edges[0].data?.relationship.pairs).toEqual(before.pairs);
    expect(before.pairs.map(pair => pair.parentColumnId)).toEqual(['c1', 'tenant']);
    expect(edges[0].data?.relationship.key.columns.map(pair => pair.referencedColumn)).toEqual(['id', 'tenant_number']);
  });
  it('are derived from the child foreign key, with cardinality from its keys, uniqueness and nullability', () => {
    const document = ok(applyRelationship(model(), spec(), counter()));
    const [relationship] = modelRelationships(document);
    expect(relationship).toMatchObject({ name: 'fk_orders_customers', childTableId: 't1', parentTableId: 't2', identifying: false, oneToOne: false, optional: false });
    expect(relationship.pairs).toEqual([{ childColumnId: 'n1', parentColumnId: 'c1' }]);
    // The new column copies the key column's type and sign, but not its generator.
    expect(orders(document).columns.at(-1)).toMatchObject({ id: 'n1', name: 'customer_id', typeId: 'int', notNull: true, primaryKey: false, attributes: { unsigned: true } });
    expect(orders(document).foreignKeys).toEqual([{ id: 'n2', name: 'fk_orders_customers', referencedSchema: 'shop', referencedTable: 'customers',
      columns: [{ columnId: 'n1', referencedColumn: 'id' }], onDelete: 'RESTRICT', onUpdate: 'RESTRICT' }]);
    // The parent is untouched: the relationship has one definition.
    expect(findTable(document, 't2')!.table.definition).toEqual(findTable(model(), 't2')!.table.definition);
  });

  it('adds what identifying and one-to-one need, and takes it away again when edited back', () => {
    const created = ok(applyRelationship(model(), spec({ identifying: true, oneToOne: true }), counter()));
    expect(orders(created).columns.find((item) => item.name === 'customer_id')).toMatchObject({ primaryKey: true, notNull: true });
    // The child's key is now (id, customer_id), so one-to-one adds a unique index on customer_id.
    expect(modelRelationships(created)[0]).toMatchObject({ identifying: true, oneToOne: true });
    const unique = ok(applyRelationship(model(), spec({ oneToOne: true }), counter()));
    expect(orders(unique).indexes).toEqual([expect.objectContaining({ unique: true, typeId: 'BTREE', columns: [{ columnId: 'n1', descending: false, length: null }] })]);
    expect(modelRelationships(unique)[0]).toMatchObject({ oneToOne: true });

    const keyId = orders(unique).foreignKeys[0].id;
    const edited = ok(applyRelationship(unique, spec({ keyId, columns: [{ kind: 'existing', columnId: 'n1' }], oneToOne: false, optional: true, onDelete: 'CASCADE' })));
    expect(orders(edited).indexes).toEqual([]);
    expect(orders(edited).foreignKeys).toHaveLength(1);
    expect(modelRelationships(edited)[0]).toMatchObject({ oneToOne: false, optional: true, key: { onDelete: 'CASCADE' } });
    const plain = ok(applyRelationship(created, spec({ keyId: orders(created).foreignKeys[0].id, columns: [{ kind: 'existing', columnId: 'n1' }], identifying: false })));
    expect(orders(plain).columns.find((item) => item.id === 'n1')?.primaryKey).toBe(false);
    expect(orders(plain).columns.find((item) => item.id === 'o1')?.primaryKey).toBe(true);
  });

  it('reports what prevents a relationship before the plugin checks it', () => {
    const document = model();
    expect(relationshipProblems(document, spec({ columns: [{ kind: 'new', name: 'code' }] }))).toEqual(['orders already has a column named code.']);
    expect(relationshipProblems(document, spec({ identifying: true, optional: true }))[0]).toMatch(/cannot be optional/);
    expect(relationshipProblems(document, spec({ name: ' ' }))).toEqual(['Enter a relationship name.']);
    const keyless = ok(updateTable(document, 't2', table('customers', [column('c1', 'id')])));
    expect(candidateKeys(findTable(keyless, 't2')!.table.definition)).toEqual([]);
    expect(relationshipProblems(keyless, spec({ keyColumnIds: [], columns: [] }))[0]).toBe('customers has no primary key or unique index to reference.');
    expect(applyRelationship(document, spec({ columns: [] }))).toEqual({ error: 'Choose a child column for every key column.' });
  });

  it('follow renamed tables, columns and schemas, and go when their parent is deleted', () => {
    let document = ok(applyRelationship(model(), spec(), counter()));
    document = ok(setRoute(document, 'd1', 'n2', [{ x: 300, y: 100 }]));
    const customers = findTable(document, 't2')!.table.definition;
    document = ok(updateTable(document, 't2', { ...customers, name: 'clients', columns: [{ ...customers.columns[0], name: 'client_id' }] }));
    expect(orders(document).foreignKeys[0]).toMatchObject({ referencedTable: 'clients', columns: [{ columnId: 'n1', referencedColumn: 'client_id' }] });
    expect(modelRelationships(document)).toHaveLength(1);
    document = ok(renameSchema(document, 's1', 'sales'));
    expect(orders(document).foreignKeys[0].referencedSchema).toBe('sales');
    expect(modelRelationships(document)).toHaveLength(1);

    const deleted = ok(deleteTable(document, 't2'));
    expect(orders(deleted).foreignKeys).toEqual([]);
    expect(orders(deleted).columns.map((item) => item.name)).toContain('customer_id');
    expect(diagramRoutes(deleted.diagrams[0]).size).toBe(0);
    const unlinked = ok(deleteRelationship(document, 't1', 'n2'));
    expect(modelRelationships(unlinked)).toEqual([]);
    expect(diagramRoutes(unlinked.diagrams[0]).size).toBe(0);
  });

  it('resolve many-to-many with a junction table, created and placed as one edit', () => {
    const document = ok(createJunction(model(), { schemaId: 's1', name: 'order_customers', leftTableId: 't1', rightTableId: 't2', onDelete: 'CASCADE', onUpdate: 'CASCADE',
      placement: { diagramId: 'd1', x: 200, y: 300 } }, counter()));
    const junction = document.schemas[0].tables.at(-1)!.definition;
    expect(junction.columns.map((item) => [item.name, item.primaryKey, item.notNull])).toEqual([['orders_id', true, true], ['customers_id', true, true]]);
    expect(junction.foreignKeys.map((key) => [key.name, key.referencedTable])).toEqual([['fk_order_customers_orders', 'orders'], ['fk_order_customers_customers', 'customers']]);
    const relationships = modelRelationships(document);
    expect(relationships.map((item) => [item.parentTableId, item.identifying, item.oneToOne])).toEqual([['t1', true, false], ['t2', true, false]]);
    expect(tablePlacements(document.diagrams[0]).at(-1)).toMatchObject({ x: 200, y: 300 });
    const keyless = ok(updateTable(model(), 't2', table('customers', [column('c1', 'id')])));
    expect(createJunction(keyless, { schemaId: 's1', name: 'x', leftTableId: 't1', rightTableId: 't2', onDelete: '', onUpdate: '' }))
      .toEqual({ error: 'customers has no primary key; a many-to-many relationship needs one on both tables.' });
  });

  it('become edges between placed tables, attached to the key rows, with lanes for parallel keys', () => {
    let document = ok(applyRelationship(model(), spec(), counter()));
    document = ok(applyRelationship(document, spec({ name: 'fk_orders_billing', columns: [{ kind: 'new', name: 'billing_id' }] }), counter()));
    const edges = diagramEdges(document, document.diagrams[0], ['p1']);
    expect(edges.map((edge) => [edge.source, edge.target, edge.sourceHandle, edge.data?.lane, edge.data?.highlighted])).toEqual([
      ['p2', 'p1', 'c1:r', 0, true], ['p2', 'p1', 'c1:r', 1, true]]);
    expect(edges[0].targetHandle).toBe('n1:l');
    const collapsed = { ...document, diagrams: [{ ...document.diagrams[0], placements: [placement('p1', 't1', 0, 0, { collapsed: true }), placement('p2', 't2', 400, 0)] }] };
    expect(diagramEdges(collapsed, collapsed.diagrams[0], [])[0].targetHandle).toBe('table:l');
    expect(diagramEdges(document, { ...document.diagrams[0], placements: [placement('p1', 't1', 0, 0)] }, [])).toEqual([]);
  });
});

describe('Undo history', () => {
  const state = (): ModelingState => modelingReducer({ tabs: [], activeKey: null },
    { type: 'MODEL_OPENED', key: 'k', opened: { path: PATH, document: model(), recovery: null, summary: { path: PATH, name: 'Shop' } } as OpenedModel });
  const renamed = (name: string): ModelDocument => ({ ...model(), model: { ...model().model, name } });

  it('makes each edit a step, joins edits of one group, and clears redo on a new edit', () => {
    let current = state();
    current = modelingReducer(current, { type: 'MODEL_EDITED', key: 'k', document: renamed('S'), group: 'info:name' });
    current = modelingReducer(current, { type: 'MODEL_EDITED', key: 'k', document: renamed('Sh'), group: 'info:name' });
    current = modelingReducer(current, { type: 'MODEL_EDITED', key: 'k', document: renamed('Shops') });
    expect(current.tabs[0].past).toHaveLength(2);
    current = modelingReducer(current, { type: 'MODEL_UNDONE', key: 'k' });
    expect(current.tabs[0].document.model.name).toBe('Sh');
    current = modelingReducer(current, { type: 'MODEL_UNDONE', key: 'k' });
    expect(current.tabs[0].document.model.name).toBe('Shop');
    expect(isModelDirty(current.tabs[0])).toBe(false);
    expect(modelingReducer(current, { type: 'MODEL_UNDONE', key: 'k' })).toBe(current);
    current = modelingReducer(current, { type: 'MODEL_REDONE', key: 'k' });
    expect(current.tabs[0].document.model.name).toBe('Sh');
    expect(isModelDirty(current.tabs[0])).toBe(true);
    current = modelingReducer(current, { type: 'MODEL_EDITED', key: 'k', document: renamed('Store') });
    expect(current.tabs[0].future).toEqual([]);
  });

  it('keeps a bounded number of steps', () => {
    let current = state();
    for (let index = 0; index < HISTORY_LIMIT + 20; index += 1) current = modelingReducer(current, { type: 'MODEL_EDITED', key: 'k', document: renamed(`n${index}`) });
    expect(current.tabs[0].past).toHaveLength(HISTORY_LIMIT);
  });
});

describe('Auto Arrange', () => {
  const nodes = ['a', 'b', 'c', 'd'].map((id) => ({ id, width: 100, height: 50 }));

  it('places parents before children, both ways, and is deterministic', () => {
    const edges = [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'a', to: 'c' }];
    const across = layeredLayout(nodes, edges, { direction: 'LR', nodeSpacing: 20, rankSpacing: 60 });
    expect([across.get('a')!.x, across.get('b')!.x, across.get('c')!.x]).toEqual([0, 160, 320]);
    expect(across.get('d')!.y).toBeGreaterThan(across.get('a')!.y);
    const down = layeredLayout(nodes, edges, { direction: 'TB', nodeSpacing: 20, rankSpacing: 60 });
    expect([down.get('a')!.y, down.get('b')!.y, down.get('c')!.y]).toEqual([0, 110, 220]);
    expect(layeredLayout(nodes, edges, { direction: 'TB', nodeSpacing: 20, rankSpacing: 60 })).toEqual(down);
  });

  it('copes with cycles and self-references', () => {
    const result = layeredLayout(nodes.slice(0, 3), [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'c', to: 'a' }, { from: 'a', to: 'a' }],
      { direction: 'LR', nodeSpacing: 20, rankSpacing: 60 });
    expect(new Set([...result.values()].map((point) => point.x)).size).toBe(3);
  });

  it('arranges unlocked tables as one edit where they were, and refits layers around them', () => {
    let document = ok(applyRelationship(model(), spec(), counter()));
    document = { ...document, diagrams: [{ ...document.diagrams[0], placements: [placement('p1', 't1', 500, 500), placement('p2', 't2', 600, 520)] }] };
    document = ok(addLayer(document, 'd1', 'L', { x: 450, y: 450, width: 400, height: 200 }));
    const sizes = new Map([['p1', { width: 200, height: 80 }], ['p2', { width: 200, height: 80 }]]);
    const arranged = ok(arrangeDiagram(document, 'd1', sizes, { direction: 'LR', nodeSpacing: 40, rankSpacing: 100 }, null));
    const [child, parent] = tablePlacements(arranged.diagrams[0]);
    expect(parent.x).toBeLessThan(child.x);
    expect(Math.min(parent.x, child.x)).toBe(500);
    const [layer] = layerPlacements(arranged.diagrams[0]);
    expect(layer.x).toBeLessThanOrEqual(parent.x);
    expect(layer.x + layer.width).toBeGreaterThanOrEqual(child.x + 200);
    const locked = { ...document, diagrams: [{ ...document.diagrams[0], placements: [placement('p1', 't1', 500, 500, { locked: true }), placement('p2', 't2', 600, 520)] }] };
    expect(arrangeDiagram(locked, 'd1', sizes, { direction: 'LR', nodeSpacing: 40, rankSpacing: 100 }, null)).toEqual({ error: expect.stringMatching(/at least two unlocked/) });
  });
});

describe('Routing', () => {
  it('draws a loop for a collapsed self-reference and separates parallel edges on the same row', () => {
    const start = { x: 100, y: 30, side: 'right' } as const;
    const end = { x: 400, y: 30, side: 'left' } as const;
    const loop = orthogonalRoute(start, start, []);
    expect(new Set(loop.map(point => point.x)).size).toBeGreaterThan(2);
    expect(new Set(loop.map(point => point.y)).size).toBeGreaterThan(1);
    expect(loop.at(-1)).toEqual(loop[0]);
    const second = orthogonalRoute(start, end, [], 36, 1);
    expect(second).not.toEqual(orthogonalRoute(start, end, [], 26));
    expect(second.some(point => point.y !== start.y)).toBe(true);
  });
  const orthogonal = (points: Point[]) => points.slice(1).every((point, index) => point.x === points[index].x || point.y === points[index].y);

  it('routes orthogonally between facing sides, behind, on the same side and through bends', () => {
    const forward = orthogonalRoute({ x: 0, y: 0, side: 'right' }, { x: 200, y: 100, side: 'left' }, []);
    expect(forward).toEqual([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 200, y: 100 }]);
    for (const route of [
      orthogonalRoute({ x: 300, y: 0, side: 'right' }, { x: 0, y: 10, side: 'left' }, []),
      orthogonalRoute({ x: 100, y: 20, side: 'right' }, { x: 100, y: 80, side: 'right' }, []),
      orthogonalRoute({ x: 100, y: 20, side: 'right' }, { x: 100, y: 20, side: 'right' }, []),
      orthogonalRoute({ x: 0, y: 0, side: 'right' }, { x: 400, y: 300, side: 'left' }, [{ x: 150, y: 200 }, { x: 300, y: 50 }]),
    ]) expect(orthogonal(route)).toBe(true);
    const bent = orthogonalRoute({ x: 0, y: 0, side: 'right' }, { x: 400, y: 300, side: 'left' }, [{ x: 150, y: 200 }]);
    expect(bent).toContainEqual({ x: 150, y: 200 });
    expect(bendInsertIndex({ x: 0, y: 0 }, { x: 400, y: 0 }, [{ x: 200, y: 100 }], { x: 300, y: 50 })).toBe(1);
  });
});

describe('Copy and paste', () => {
  it('pastes copies with new ids that keep their relationships among themselves', () => {
    const document = ok(applyRelationship(model(), spec(), counter()));
    const copied = copySelection(document, 'd1', ['p1', 'p2'])!;
    const result = pasteClipboard(document, 'd1', copied, 32, counter('copy'));
    const pasted = ok(result);
    const names = pasted.schemas[0].tables.map((item) => item.definition.name);
    expect(names).toEqual(['orders', 'customers', 'orders_2', 'customers_2']);
    const copy = pasted.schemas[0].tables[2].definition;
    expect(copy.foreignKeys[0]).toMatchObject({ referencedTable: 'customers_2', name: 'fk_orders_customers_2' });
    const ids = (definition: TableDraft) => [...definition.columns.map((item) => item.id), ...definition.foreignKeys.map((key) => key.id)];
    expect(ids(copy).some((id) => ids(orders(document)).includes(id))).toBe(false);
    expect(copy.foreignKeys[0].columns[0].columnId).toBe(copy.columns.find((item) => item.name === 'customer_id')!.id);
    expect(tablePlacements(pasted.diagrams[0]).slice(2).map((item) => [item.x, item.y])).toEqual([[72, 92], [432, 92]]);
    expect(result.placementIds).toHaveLength(2);
    expect(modelRelationships(pasted)).toHaveLength(2);
    const other = { ...model(), model: { ...model().model, engine: { plugin: 'sqlserver', version: '2022' } } };
    expect(pasteClipboard(other, 'd1', copied, 32)).toEqual({ error: 'Tables can only be pasted into a model for the same database engine.' });
  });
});

describe('Notes and layers', () => {
  it('edit, resize, stack and contain without touching tables', () => {
    let document = ok(addNote(model(), 'd1', 'n', 100, 100, 'Remember'));
    document = ok(addLayer(document, 'd1', 'A', { x: 0, y: 0, width: 800, height: 400 }));
    document = ok(addLayer(document, 'd1', 'B', { x: 20, y: 20, width: 200, height: 150 }));
    document = ok(updateAnnotation(document, 'd1', 'n', { text: 'Changed', fontSize: 16 }));
    expect(notePlacements(document.diagrams[0])[0]).toMatchObject({ text: 'Changed', fontSize: 16 });
    document = ok(resizeAnnotation(document, 'd1', 'n', { x: 90, y: 90, width: 10, height: 10 }));
    expect(notePlacements(document.diagrams[0])[0]).toMatchObject({ x: 90, width: 120, height: 60 });
    document = ok(stackLayer(document, 'd1', 'B', 'back'));
    expect(layerPlacements(document.diagrams[0]).map((layer) => layer.id)).toEqual(['B', 'A']);
    expect(tablePlacements(document.diagrams[0]).map((item) => item.id)).toEqual(['p1', 'p2']);
    const locked = ok(updateAnnotation(document, 'd1', 'A', { locked: true }));
    expect(resizeAnnotation(locked, 'd1', 'A', { x: 0, y: 0, width: 900, height: 900 })).toEqual({ error: 'Unlock it to resize it.' });
    const boxes = new Map([
      ['p1', { kind: 'table', x: 40, y: 60, width: 200, height: 80 }], ['p2', { kind: 'table', x: 900, y: 60, width: 200, height: 80 }],
      ['B', { kind: 'layer', x: 20, y: 20, width: 200, height: 150 }]]);
    expect(layerContents({ id: 'A', x: 0, y: 0, width: 800, height: 400 }, boxes)).toEqual(['p1', 'B']);
    expect(modelRelationships(document)).toEqual([]);
  });
});

// The workspace, end to end against mocked services.
const TYPES: DataTypeDescriptor[] = [
  { id: 'int', sqlName: 'INT', category: 'Integer', parameters: [], supportedAttributes: [], aliases: [], deprecated: false, description: '' },
  { id: 'varchar', sqlName: 'VARCHAR', category: 'String', parameters: [{ id: 'length', label: 'Length', kind: 'integer', required: true, min: 0, max: 65535,
    defaultValue: 45, choices: [], maxItems: null, maxLength: null }], supportedAttributes: [], aliases: [], deprecated: false, description: '' },
];
const CAPABILITIES: TableDesignerCapabilities = {
  dialect: 'MySQL', serverVersion: 'MySQL 8.4', dataTypes: TYPES, defaultType: 'int', columnAttributes: [], tableOptions: [], computed: null,
  expressionDefaults: true, columnComments: true, tableComments: true, maxIdentifierLength: 64, maxColumnComment: 1024, maxTableComment: 2048, maxColumns: 4096,
  caseInsensitiveNames: true, warnings: ['Offline model.'], sections: ['columns', 'foreignKeys'],
  foreignKeys: { onDelete: ['RESTRICT', 'CASCADE', 'SET NULL'], onUpdate: ['RESTRICT', 'CASCADE'], defaultAction: 'RESTRICT', crossSchema: true },
  indexes: { types: [], defaultType: 'BTREE', comments: true, uniqueConstraints: false, maxColumns: 16 },
};
const canvas = () => within(document.querySelector<HTMLElement>('.react-flow')!);
const openModel = async () => {
  localStorage.setItem('endless.workspace.area', 'modeling');
  localStorage.setItem('endless.modeling.workspace', JSON.stringify({ version: 1, open: [PATH], active: PATH }));
  render(<StrictMode><AppProviders><App /></AppProviders></StrictMode>);
  await screen.findByRole('group', { name: 'Diagram tools' });
  await canvas().findByText('customers');
};
const savedModel = async () => {
  vi.mocked(modelsApi.save).mockClear();
  fireEvent.keyDown(window, { key: 's', ctrlKey: true });
  await waitFor(() => expect(modelsApi.save).toHaveBeenCalled());
  return vi.mocked(modelsApi.save).mock.calls.at(-1)![1];
};
const inspector = () => screen.getByRole('complementary', { name: 'Inspector' });
const select = (name: string) => fireEvent.click(within(screen.getByRole('complementary', { name: 'Model navigator' })).getByRole('button', { name: `Locate ${name}` }));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.mocked(sqlApi.listPlugins).mockResolvedValue([]);
  vi.mocked(sqlApi.listConnections).mockResolvedValue([]);
  vi.mocked(modelsApi.home).mockResolvedValue({ directory: 'C:\\Models', recents: [], engines: [{ id: 'mysql', name: 'MySQL', versions: [{ id: 'mysql-8.4', label: 'MySQL 8.4 LTS' }] }] });
  vi.mocked(modelsApi.open).mockImplementation(async () => ({ path: PATH, document: model(), recovery: null, summary: { path: PATH, name: 'Shop' } }) as OpenedModel);
  vi.mocked(modelsApi.save).mockImplementation(async (path, document) => ({ path, document }));
  vi.mocked(modelsApi.writeRecovery).mockResolvedValue({ status: 'saved' });
  vi.mocked(modelsApi.discardRecovery).mockResolvedValue({ status: 'discarded' });
  vi.mocked(modelsApi.designerCapabilities).mockResolvedValue({ type: 'capabilities', capabilities: CAPABILITIES });
  vi.mocked(modelsApi.planTable).mockResolvedValue({ type: 'plan', statements: [], script: '', warnings: [], issues: [] });
});
afterEach(async () => { cleanup(); await new Promise((resolve) => setTimeout(resolve, 0)); });

describe('Modeling workspace editing', () => {
  it('undoes and redoes edits, joining keystrokes in one field into one step', async () => {
    await openModel();
    select('orders');
    const x = within(inspector()).getByRole('spinbutton', { name: 'X' });
    fireEvent.change(x, { target: { value: '4' } });
    fireEvent.change(x, { target: { value: '45' } });
    fireEvent.change(x, { target: { value: '450' } });
    fireEvent.click(within(inspector()).getByRole('checkbox', { name: 'Collapsed' }));
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(within(inspector()).getByRole('checkbox', { name: 'Collapsed' })).toHaveProperty('checked', false);
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    expect(within(inspector()).getByRole('spinbutton', { name: 'X' })).toHaveProperty('value', '40');
    expect(screen.getByText('Saved')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveProperty('disabled', true);
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true });
    expect(within(inspector()).getByRole('spinbutton', { name: 'X' })).toHaveProperty('value', '450');
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true });
    expect(within(inspector()).getByRole('checkbox', { name: 'Collapsed' })).toHaveProperty('checked', true);
    expect(screen.getByRole('button', { name: 'Redo' })).toHaveProperty('disabled', true);
  });

  it('creates a relationship by clicking the parent, then the child, offering the missing column explicitly', async () => {
    await openModel();
    fireEvent.click(screen.getByRole('button', { name: 'Add Relationship' }));
    expect(screen.getByText(/Click the parent table/)).toBeTruthy();
    fireEvent.click(await canvas().findByText('customers'));
    expect(screen.getByText(/Click the child table/)).toBeTruthy();
    fireEvent.click(canvas().getByText('orders'));
    const dialog = await screen.findByRole('dialog', { name: 'New relationship' });
    expect(within(dialog).getByRole('textbox', { name: 'Name' })).toHaveProperty('value', 'fk_orders_customers');
    expect(within(dialog).getByRole('textbox', { name: 'New column for id' })).toHaveProperty('value', 'customers_id');
    expect(within(dialog).getByText('Creates customers_id INT in orders.')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /One-to-one/ }));
    const create = within(dialog).getByRole('button', { name: 'Create' });
    await waitFor(() => expect(create).toHaveProperty('disabled', false));
    // The plugin checks the child table with the referenced model table.
    expect(vi.mocked(modelsApi.planTable).mock.calls.at(-1)![4]).toEqual([expect.objectContaining({ name: 'customers' })]);
    fireEvent.click(create);
    expect(screen.queryByRole('dialog', { name: 'New relationship' })).toBeNull();
    const saved = await savedModel();
    const definition = saved.schemas[0].tables[0].definition;
    expect(definition.foreignKeys).toEqual([expect.objectContaining({ name: 'fk_orders_customers', referencedTable: 'customers', onDelete: 'RESTRICT' })]);
    expect(definition.indexes).toEqual([expect.objectContaining({ unique: true, typeId: 'BTREE' })]);
    select('orders');
    fireEvent.click(within(inspector()).getByRole('button', { name: /fk_orders_customers/ }));
    expect(await screen.findByRole('dialog', { name: 'Relationship fk_orders_customers' })).toBeTruthy();
  });

  it('adds notes, edits their text, and pastes copies of tables', async () => {
    await openModel();
    fireEvent.click(screen.getByRole('button', { name: 'Add Note' }));
    fireEvent.click(document.querySelector('.react-flow__pane')!, { clientX: 200, clientY: 200 });
    fireEvent.change(within(inspector()).getByRole('textbox', { name: 'Text' }), { target: { value: 'Orders ship daily' } });
    expect(await canvas().findByText('Orders ship daily')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    expect(canvas().queryByText('Orders ship daily')).toBeNull();
    expect(canvas().getByText('Double-click to write')).toBeTruthy();

    select('orders');
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'v', ctrlKey: true });
    expect(await canvas().findByText('orders_2')).toBeTruthy();
    const saved = await savedModel();
    expect(saved.schemas[0].tables.map((item) => item.definition.name)).toEqual(['orders', 'customers', 'orders_2']);
    expect(notePlacements(saved.diagrams[0])).toHaveLength(1);
  });
});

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

import type { ModelDiagram, ModelDocument } from '../models/modeling';
import type { ColumnDraft, ForeignKeyDraft, IndexDraft, TableDraft } from '../models/tableDesigner';
import { emptyColumn, emptyIndex } from '../tableDesigner/design';
import { addTable, findTable, fold, pruneRoutes, referencesTable, updateTable, withDiagram } from './diagram';
import type { CommandResult } from './modelCommands';

/**
 * A relationship between two model tables. It is derived, never stored: the foreign key in the child table is its only
 * definition, and its cardinality follows from the child's keys, unique indexes and nullability.
 */
export interface Relationship {
  /** The foreign key's id. */
  id: string;
  name: string;
  childTableId: string;
  parentTableId: string;
  key: ForeignKeyDraft;
  /** Child and parent column ids, in key order; a parent column that no longer exists is null. */
  pairs: { childColumnId: string; parentColumnId: string | null }[];
  /** Every foreign key column is part of the child's primary key: the child cannot exist without its parent. */
  identifying: boolean;
  /** The foreign key columns are unique in the child (its primary key or a unique index): at most one child per parent. */
  oneToOne: boolean;
  /** A foreign key column allows NULL: a child may have no parent. */
  optional: boolean;
}

export type RelationshipKind = '1:1' | '1:N' | 'N:M';

const sameSet = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((id) => right.includes(id));
export function primaryKeyColumns(table: TableDraft): string[] {
  const columns = table.columns.filter((column) => column.primaryKey).map((column) => column.id);
  const order = table.origin?.primaryKeyOrder;
  if (!Array.isArray(order)) return columns;
  const ids = order.filter((id): id is string => typeof id === 'string');
  return ids.length === order.length && new Set(ids).size === ids.length && sameSet(ids, columns) ? ids : columns;
}
const uniqueIndexes = (table: TableDraft) => table.indexes.filter((index) => index.unique && !index.filter.trim());

/** Whether `columnIds` are unique in the table: exactly its primary key or the columns of a unique, unfiltered index. */
export function isUniqueKey(table: TableDraft, columnIds: readonly string[]): boolean {
  if (!columnIds.length) return false;
  const primary = primaryKeyColumns(table);
  return (primary.length > 0 && sameSet(primary, columnIds)) || uniqueIndexes(table).some((index) => sameSet(index.columns.map((item) => item.columnId), columnIds))
    || (columnIds.length === 1 && table.columns.some((column) => column.id === columnIds[0] && column.unique));
}

/** The keys a foreign key can reference in a table: its primary key, then its unique indexes. */
export function candidateKeys(table: TableDraft): { id: string; label: string; columnIds: string[] }[] {
  const keys: { id: string; label: string; columnIds: string[] }[] = [];
  const primary = primaryKeyColumns(table);
  if (primary.length) keys.push({ id: 'primary', label: 'Primary key', columnIds: primary });
  for (const index of uniqueIndexes(table)) keys.push({ id: index.id, label: `Unique ${index.name || 'index'}`, columnIds: index.columns.map((item) => item.columnId) });
  return keys;
}

/** The model table a foreign key of a table in `schemaName` references, or null when it names no model table. */
export function referencedTable(document: ModelDocument, key: ForeignKeyDraft, schemaName: string) {
  for (const schema of document.schemas) {
    for (const table of schema.tables) if (referencesTable(key, schemaName, schema.name, table.definition.name)) return { schema, table };
  }
  return null;
}

export function describeRelationship(document: ModelDocument, childTableId: string, key: ForeignKeyDraft): Relationship | null {
  const child = findTable(document, childTableId);
  const parent = child && referencedTable(document, key, child.schema.name);
  if (!child || !parent) return null;
  const columns = new Map(child.table.definition.columns.map((column) => [column.id, column]));
  const parentColumns = new Map(parent.table.definition.columns.map((column) => [fold(column.name), column.id]));
  const keyColumns = key.columns.map((pair) => pair.columnId);
  const used = keyColumns.map((id) => columns.get(id)).filter((column): column is ColumnDraft => Boolean(column));
  return {
    id: key.id, name: key.name, childTableId, parentTableId: parent.table.id, key,
    pairs: key.columns.map((pair) => ({ childColumnId: pair.columnId, parentColumnId: parentColumns.get(fold(pair.referencedColumn)) ?? null })),
    identifying: used.length > 0 && used.every((column) => column.primaryKey),
    oneToOne: isUniqueKey(child.table.definition, keyColumns),
    optional: used.some((column) => !column.notNull && !column.primaryKey),
  };
}

/** Every relationship between tables of the model; foreign keys to tables outside it are not relationships here. */
export function modelRelationships(document: ModelDocument): Relationship[] {
  return document.schemas.flatMap((schema) => schema.tables.flatMap((table) => table.definition.foreignKeys
    .flatMap((key) => { const relationship = describeRelationship(document, table.id, key); return relationship ? [relationship] : []; })));
}

/** The model tables a draft's foreign keys reference, for offline compatibility checks by the target plugin. */
export function referencedDrafts(document: ModelDocument, draft: TableDraft): TableDraft[] {
  const found = new Map<string, TableDraft>();
  for (const key of draft.foreignKeys) {
    const parent = referencedTable(document, key, draft.schema);
    if (parent) found.set(parent.table.id, parent.table.definition);
  }
  return [...found.values()];
}

/** For each key column of the parent, the child column that holds it: an existing one, or a new one created with its type. */
export type ColumnChoice = { kind: 'existing'; columnId: string } | { kind: 'new'; name: string };

export interface RelationshipSpec {
  childTableId: string;
  parentTableId: string;
  /** The referenced parent columns, in key order. */
  keyColumnIds: string[];
  columns: ColumnChoice[];
  name: string;
  onDelete: string;
  onUpdate: string;
  identifying: boolean;
  oneToOne: boolean;
  optional: boolean;
  /** The foreign key being edited; null creates one. */
  keyId: string | null;
  /** The plugin's default index type, for the unique index a 1:1 relationship adds. */
  indexType: string;
}

/** Attributes that make no sense on a copied key column: values come from the parent, not a generator. */
const GENERATED_ATTRIBUTES = new Set(['autoIncrement', 'identity', 'identitySeed', 'identityIncrement']);

/** A child column holding a parent key column: the same type, parameters and type-relevant attributes (sign …). */
export function keyColumnCopy(id: string, name: string, parent: ColumnDraft, patch: Partial<ColumnDraft> = {}): ColumnDraft {
  const attributes = Object.fromEntries(Object.entries(parent.attributes).filter(([attribute]) => !GENERATED_ATTRIBUTES.has(attribute)));
  return emptyColumn(id, { name, typeId: parent.typeId, params: { ...parent.params }, attributes, ...patch });
}

/** The name a new child column gets by default: `<parent table>_<column>`, unless the column already says so. */
export function defaultColumnName(parentTable: string, column: string): string {
  return fold(column).startsWith(fold(parentTable)) ? column : `${parentTable}_${column}`;
}

/** A name not yet used (case-insensitively) among `taken`, adding `_2`, `_3` … when needed. */
export function uniqueName(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map(fold));
  let candidate = name;
  for (let number = 2; used.has(fold(candidate)); number += 1) candidate = `${name}_${number}`;
  return candidate;
}

/** Problems with a relationship before the plugin validates the resulting table, or an empty list. */
export function relationshipProblems(document: ModelDocument, spec: RelationshipSpec): string[] {
  const child = findTable(document, spec.childTableId);
  const parent = findTable(document, spec.parentTableId);
  if (!child || !parent) return ['A table of the relationship no longer exists.'];
  const problems: string[] = [];
  if (!spec.keyColumnIds.length) problems.push(`${parent.table.definition.name} has no primary key or unique index to reference.`);
  if (spec.columns.length !== spec.keyColumnIds.length) problems.push('Choose a child column for every key column.');
  if (!spec.name.trim()) problems.push('Enter a relationship name.');
  const otherKeys = child.table.definition.foreignKeys.filter((key) => key.id !== spec.keyId);
  if (spec.name.trim() && otherKeys.some((key) => fold(key.name) === fold(spec.name))) problems.push(`${child.table.definition.name} already has a foreign key named ${spec.name.trim()}.`);
  const existing = spec.columns.flatMap((choice) => choice.kind === 'existing' ? [choice.columnId] : []);
  if (new Set(existing).size !== existing.length) problems.push('A child column is used for two key columns.');
  const newNames = spec.columns.flatMap((choice) => choice.kind === 'new' ? [choice.name.trim()] : []);
  if (newNames.some((name) => !name)) problems.push('Enter a name for every new column.');
  const taken = new Set(child.table.definition.columns.map((column) => fold(column.name)));
  for (const name of newNames.filter(Boolean)) {
    if (taken.has(fold(name))) problems.push(`${child.table.definition.name} already has a column named ${name}.`);
    taken.add(fold(name));
  }
  if (spec.identifying && spec.optional) problems.push('An identifying relationship cannot be optional: its columns are part of the primary key.');
  return problems;
}

/**
 * The child table with the relationship applied: missing columns created as copies of the key columns, the foreign key
 * added or replaced, the columns joined to the primary key when identifying, a unique index added for 1:1, and NOT NULL
 * set unless optional. Turning an existing relationship non-identifying or 1:N undoes what those choices added.
 */
export function relationshipChild(document: ModelDocument, spec: RelationshipSpec, newId: () => string): TableDraft | string {
  const problems = relationshipProblems(document, spec);
  if (problems.length) return problems[0];
  const child = findTable(document, spec.childTableId)!;
  const parent = findTable(document, spec.parentTableId)!;
  const draft = child.table.definition;
  const parentColumns = new Map(parent.table.definition.columns.map((column) => [column.id, column]));
  const previous = spec.keyId ? draft.foreignKeys.find((key) => key.id === spec.keyId) : undefined;
  if (spec.keyId && !previous) return 'The relationship no longer exists.';
  const before = previous ? describeRelationship(document, spec.childTableId, previous) : null;

  const added: ColumnDraft[] = [];
  const columnIds = spec.columns.map((choice, position) => {
    if (choice.kind === 'existing') return choice.columnId;
    const column = keyColumnCopy(newId(), choice.name.trim(), parentColumns.get(spec.keyColumnIds[position])!);
    added.push(column);
    return column.id;
  });
  const keyColumns = new Set(columnIds);
  const columns = [...draft.columns, ...added].map((column) => {
    if (!keyColumns.has(column.id)) {
      // A column the edited relationship no longer uses leaves the primary key it was added to.
      return before?.identifying && !spec.identifying && before.pairs.some((pair) => pair.childColumnId === column.id) ? { ...column, primaryKey: false } : column;
    }
    const primaryKey = spec.identifying || (column.primaryKey && !before?.identifying);
    return { ...column, primaryKey, notNull: primaryKey || !spec.optional };
  });

  const key: ForeignKeyDraft = {
    ...previous, id: previous?.id ?? newId(), name: spec.name.trim(),
    referencedSchema: parent.schema.name, referencedTable: parent.table.definition.name,
    columns: columnIds.map((columnId, position) => ({ columnId, referencedColumn: parentColumns.get(spec.keyColumnIds[position])?.name ?? '' })),
    onDelete: spec.onDelete, onUpdate: spec.onUpdate,
  };
  const foreignKeys = previous ? draft.foreignKeys.map((item) => item.id === previous.id ? key : item) : [...draft.foreignKeys, key];

  let indexes: IndexDraft[] = draft.indexes;
  const withColumns = { ...draft, columns };
  if (spec.oneToOne && !isUniqueKey(withColumns, columnIds)) {
    const name = uniqueName(`uq_${draft.name}_${spec.name.trim()}`.slice(0, 60), draft.indexes.map((index) => index.name));
    indexes = [...indexes, emptyIndex(newId(), spec.indexType, { name, unique: true, columns: columnIds.map((columnId) => ({ columnId, descending: false, length: null })) })];
  } else if (!spec.oneToOne && before?.oneToOne) {
    indexes = indexes.filter((index) => !(index.unique && sameSet(index.columns.map((item) => item.columnId), columnIds)));
  }
  return { ...draft, columns, indexes, foreignKeys };
}

/** Creates or edits a relationship: one edit of the child table. */
export function applyRelationship(document: ModelDocument, spec: RelationshipSpec, newId: () => string = () => crypto.randomUUID()): CommandResult {
  const child = relationshipChild(document, spec, newId);
  return typeof child === 'string' ? { error: child } : updateTable(document, spec.childTableId, child);
}

/** Deletes a relationship's foreign key; its columns stay in the child table. */
export function deleteRelationship(document: ModelDocument, childTableId: string, keyId: string): CommandResult {
  const child = findTable(document, childTableId);
  if (!child?.table.definition.foreignKeys.some((key) => key.id === keyId)) return { error: 'The relationship no longer exists.' };
  const definition = { ...child.table.definition, foreignKeys: child.table.definition.foreignKeys.filter((key) => key.id !== keyId) };
  const result = updateTable(document, childTableId, definition);
  return 'error' in result ? result : { document: pruneRoutes(result.document) };
}

export interface JunctionSpec {
  schemaId: string;
  name: string;
  leftTableId: string;
  rightTableId: string;
  onDelete: string;
  onUpdate: string;
  /** Where to place the new table on a diagram, if anywhere. */
  placement?: { diagramId: string; x: number; y: number };
}

/**
 * Resolves a many-to-many relationship: a junction table whose primary key is both tables' primary keys, each half an
 * identifying foreign key to its table. Created, and optionally placed, as one edit.
 */
export function createJunction(document: ModelDocument, spec: JunctionSpec, newId: () => string = () => crypto.randomUUID()): CommandResult {
  const left = findTable(document, spec.leftTableId);
  const right = findTable(document, spec.rightTableId);
  const schema = document.schemas.find((item) => item.id === spec.schemaId);
  if (!left || !right || !schema) return { error: 'A table of the relationship no longer exists.' };
  const name = spec.name.trim();
  const columns: ColumnDraft[] = [];
  const foreignKeys: ForeignKeyDraft[] = [];
  for (const side of [left, right]) {
    const definition = side.table.definition;
    const key = definition.columns.filter((column) => column.primaryKey);
    if (!key.length) return { error: `${definition.name} has no primary key; a many-to-many relationship needs one on both tables.` };
    const pairs = key.map((column) => {
      const copy = keyColumnCopy(newId(), uniqueName(defaultColumnName(definition.name, column.name), columns.map((item) => item.name)), column,
        { primaryKey: true, notNull: true });
      columns.push(copy);
      return { columnId: copy.id, referencedColumn: column.name };
    });
    foreignKeys.push({ id: newId(), name: uniqueName(`fk_${name}_${definition.name}`.slice(0, 60), foreignKeys.map((item) => item.name)),
      referencedSchema: side.schema.name, referencedTable: definition.name, columns: pairs, onDelete: spec.onDelete, onUpdate: spec.onUpdate });
  }
  const draft: TableDraft = { schema: schema.name, name, comment: '', options: {}, columns, indexes: [], foreignKeys, triggers: [], partitioning: null };
  return addTable(document, spec.schemaId, newId(), draft, spec.placement ? { ...spec.placement, placementId: newId() } : undefined);
}

/** A manual route of a relationship on one diagram: the bends its path goes through. Diagrams without one route automatically. */
export interface RoutePlacement { id: string; kind: 'route'; objectId: string; points: { x: number; y: number }[] }

const isPoint = (value: unknown): value is { x: number; y: number } =>
  typeof value === 'object' && value !== null && Number.isFinite((value as { x?: unknown }).x) && Number.isFinite((value as { y?: unknown }).y);

/** Manual routes of a diagram by foreign key id. */
export function diagramRoutes(diagram: ModelDiagram): Map<string, RoutePlacement> {
  const routes = new Map<string, RoutePlacement>();
  for (const item of diagram.placements) {
    if (item.kind !== 'route' || typeof item.id !== 'string' || typeof item.objectId !== 'string' || !Array.isArray(item.points)) continue;
    routes.set(item.objectId, { id: item.id, kind: 'route', objectId: item.objectId, points: item.points.filter(isPoint).map(({ x, y }) => ({ x, y })) });
  }
  return routes;
}

/** Sets the bends of a relationship on a diagram; no bends returns it to automatic routing. */
export function setRoute(document: ModelDocument, diagramId: string, keyId: string, points: { x: number; y: number }[]): CommandResult {
  return withDiagram(document, diagramId, (diagram) => {
    const rest = diagram.placements.filter((item) => !(item.kind === 'route' && item.objectId === keyId));
    if (!points.length) return { ...diagram, placements: rest };
    const existing = diagramRoutes(diagram).get(keyId);
    const route: RoutePlacement = { id: existing?.id ?? crypto.randomUUID(), kind: 'route', objectId: keyId, points: points.map(({ x, y }) => ({ x: Math.round(x), y: Math.round(y) })) };
    return { ...diagram, placements: [...rest, { ...route }] };
  });
}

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


import type { ModelDiagram, ModelDocument, ModelSchema, ModelTable } from '../models/modeling';
import type { ForeignKeyDraft, TableDraft } from '../models/tableDesigner';
import type { CommandResult } from './modelCommands';

/**
 * Where a model table appears on one diagram. It references the table by id; the table's definition lives once in the
 * model, so several diagrams can show the same table and renaming it changes every placement.
 */
export interface TablePlacement {
  id: string; kind: 'table'; objectId: string;
  x: number; y: number;
  /** Manual width in pixels; null sizes the card to its content. */
  width: number | null;
  /** Header colour; null uses the theme's default. */
  color: string | null;
  collapsed: boolean;
  locked: boolean;
}

export const PLACEMENT_COLORS = ['#3b82c4', '#2f9e8f', '#7a5cc2', '#c0663a', '#b8913a', '#c14f6d', '#5f8f3c', '#6b7280'];

type StoredPlacement = Record<string, unknown> & Pick<TablePlacement, 'id' | 'kind' | 'objectId' | 'x' | 'y'>;
const isPlacement = (value: Record<string, unknown>): value is StoredPlacement =>
  value.kind === 'table' && typeof value.id === 'string' && typeof value.objectId === 'string' && typeof value.x === 'number' && typeof value.y === 'number';

/** The table placements of a diagram; entries of other kinds (later milestones) are left untouched. */
export const tablePlacements = (diagram: ModelDiagram): TablePlacement[] =>
  diagram.placements.filter(isPlacement).map((item) => ({ id: item.id, kind: 'table', objectId: item.objectId, x: item.x, y: item.y,
    width: typeof item.width === 'number' ? item.width : null, color: typeof item.color === 'string' ? item.color : null,
    collapsed: item.collapsed === true, locked: item.locked === true }));

type LocatedTable = { schema: ModelSchema; table: ModelTable };
interface TableIndex { byId: Map<string, LocatedTable>; bySchema: Map<string, Map<string, LocatedTable>> }
const indexes = new WeakMap<ModelSchema[], TableIndex>();

/** Placements and foreign keys share these lookups while the immutable schema definitions are unchanged. */
export function tableIndex(document: ModelDocument): TableIndex {
  const cached = indexes.get(document.schemas);
  if (cached) return cached;
  const index: TableIndex = { byId: new Map(), bySchema: new Map() };
  for (const schema of document.schemas) {
    const schemaKey = fold(schema.name);
    const names = index.bySchema.get(schemaKey) ?? new Map<string, LocatedTable>();
    index.bySchema.set(schemaKey, names);
    for (const table of schema.tables) {
      const entry = { schema, table };
      index.byId.set(table.id, entry);
      const name = fold(table.definition.name);
      if (!names.has(name)) names.set(name, entry);
    }
  }
  indexes.set(document.schemas, index);
  return index;
}

export function findTable(document: ModelDocument, tableId: string) {
  return tableIndex(document).byId.get(tableId) ?? null;
}

export function withDiagram(document: ModelDocument, diagramId: string, change: (diagram: ModelDiagram) => ModelDiagram | string): CommandResult {
  const diagram = document.diagrams.find((item) => item.id === diagramId);
  if (!diagram) return { error: 'The diagram no longer exists.' };
  const next = change(diagram);
  if (typeof next === 'string') return { error: next };
  return { document: { ...document, diagrams: document.diagrams.map((item) => item.id === diagramId ? next : item) } };
}

export const fold = (name: string) => name.trim().toLowerCase();

/** Whether a foreign key of a table in `schemaName` points at the table `schema`.`name` (an empty schema means its own). */
export const referencesTable = (key: ForeignKeyDraft, schemaName: string, schema: string, name: string) =>
  fold(key.referencedSchema || schemaName) === fold(schema) && fold(key.referencedTable) === fold(name);

/** Applies `change` to every foreign key of the model. */
function mapForeignKeys(document: ModelDocument, change: (key: ForeignKeyDraft, schemaName: string) => ForeignKeyDraft | null): ModelDocument {
  let changed = false;
  const schemas = document.schemas.map((schema) => {
    const tables = schema.tables.map((table) => {
      const keys = table.definition.foreignKeys.flatMap((key) => { const next = change(key, schema.name); return next ? [next] : []; });
      if (keys.length === table.definition.foreignKeys.length && keys.every((key, index) => key === table.definition.foreignKeys[index])) return table;
      changed = true;
      return { ...table, definition: { ...table.definition, foreignKeys: keys } };
    });
    return tables.every((table, index) => table === schema.tables[index]) ? schema : { ...schema, tables };
  });
  return changed ? pruneRoutes({ ...document, schemas }) : document;
}

/**
 * Keeps foreign keys pointing at a table after it was renamed, moved to another schema name, or its columns were renamed:
 * the key names the table and columns, so each relationship keeps one definition, in the child table.
 */
export function followRename(document: ModelDocument, before: { schema: string; name: string; columns: { id: string; name: string }[] },
  after: { schema: string; name: string; columns: { id: string; name: string }[] }): ModelDocument {
  const columnNames = new Map<string, string>();
  const renamedColumns = new Map(after.columns.map((column) => [column.id, column.name]));
  for (const column of before.columns) {
    const name = renamedColumns.get(column.id);
    if (name !== undefined && name !== column.name) columnNames.set(fold(column.name), name);
  }
  if (before.schema === after.schema && before.name === after.name && !columnNames.size) return document;
  return mapForeignKeys(document, (key, schemaName) => !referencesTable(key, schemaName, before.schema, before.name) ? key : {
    ...key,
    referencedSchema: key.referencedSchema || fold(schemaName) !== fold(after.schema) ? after.schema : key.referencedSchema,
    referencedTable: after.name,
    columns: key.columns.map((pair) => ({ ...pair, referencedColumn: columnNames.get(fold(pair.referencedColumn)) ?? pair.referencedColumn })),
  });
}

/** Routing placements whose foreign key no longer exists are dropped, so diagrams keep no stale paths. */
export function pruneRoutes(document: ModelDocument): ModelDocument {
  const keys = new Set(document.schemas.flatMap((schema) => schema.tables.flatMap((table) => table.definition.foreignKeys.map((key) => key.id))));
  let changed = false;
  const diagrams = document.diagrams.map((diagram) => {
    const placements = diagram.placements.filter((item) => item.kind !== 'route' || keys.has(String(item.objectId)));
    if (placements.length === diagram.placements.length) return diagram;
    changed = true;
    return { ...diagram, placements };
  });
  return changed ? { ...document, diagrams } : document;
}

/** Why a table name cannot be used in a schema of the model (empty or taken), or null. */
export function tableNameProblem(document: ModelDocument, schemaId: string, name: string, tableId: string | null): string | null {
  const schema = document.schemas.find((item) => item.id === schemaId);
  if (!schema) return 'The schema no longer exists.';
  if (!name.trim()) return 'Enter a table name.';
  if (schema.tables.some((table) => table.id !== tableId && fold(table.definition.name) === fold(name))) return `${schema.name} already has a table named ${name.trim()}.`;
  return null;
}

/** Adds a table to a schema and, optionally, places it on a diagram — one edit. */
export function addTable(document: ModelDocument, schemaId: string, tableId: string, definition: TableDraft,
  placement?: { diagramId: string; placementId: string; x: number; y: number }): CommandResult {
  const problem = tableNameProblem(document, schemaId, definition.name, null);
  if (problem) return { error: problem };
  const schema = document.schemas.find((item) => item.id === schemaId)!;
  let next: ModelDocument = { ...document, schemas: document.schemas.map((item) => item.id === schemaId
    ? { ...item, tables: [...item.tables, { id: tableId, definition: { ...definition, schema: schema.name } }] } : item) };
  if (placement) {
    const placed = placeTable(next, placement.diagramId, placement.placementId, tableId, placement.x, placement.y);
    if ('error' in placed) return placed;
    next = placed.document;
  }
  return { document: next };
}

/** Replaces a table's definition; its id, and so every placement, stays. */
export function updateTable(document: ModelDocument, tableId: string, definition: TableDraft): CommandResult {
  const found = findTable(document, tableId);
  if (!found) return { error: 'The table no longer exists.' };
  const problem = tableNameProblem(document, found.schema.id, definition.name, tableId);
  if (problem) return { error: problem };
  const updated = { ...document, schemas: document.schemas.map((schema) => schema.id !== found.schema.id ? schema
    : { ...schema, tables: schema.tables.map((table) => table.id === tableId ? { ...table, definition: { ...definition, schema: schema.name } } : table) }) };
  const before = found.table.definition;
  return { document: pruneRoutes(followRename(updated, { schema: found.schema.name, name: before.name, columns: before.columns },
    { schema: found.schema.name, name: definition.name, columns: definition.columns })) };
}

/** How many diagrams show a table; deleting it removes those placements too. */
export const tablePlacementCount = (document: ModelDocument, tableId: string) =>
  document.diagrams.filter((diagram) => tablePlacements(diagram).some((placement) => placement.objectId === tableId)).length;

/** Foreign keys of other tables that reference a table; deleting the table deletes them (their columns stay). */
export function referencingKeys(document: ModelDocument, tableId: string): { tableId: string; key: ForeignKeyDraft }[] {
  const found = findTable(document, tableId);
  if (!found) return [];
  return document.schemas.flatMap((schema) => schema.tables.filter((table) => table.id !== tableId).flatMap((table) =>
    table.definition.foreignKeys.filter((key) => referencesTable(key, schema.name, found.schema.name, found.table.definition.name))
      .map((key) => ({ tableId: table.id, key }))));
}

/** Deletes a table from the model, removes it from every diagram, and deletes the foreign keys that referenced it. */
export function deleteTable(document: ModelDocument, tableId: string): CommandResult {
  const found = findTable(document, tableId);
  if (!found) return { error: 'The table no longer exists.' };
  const { name } = found.table.definition;
  const withoutReferences = mapForeignKeys(document, (key, schemaName) => referencesTable(key, schemaName, found.schema.name, name) ? null : key);
  return { document: pruneRoutes({
    ...withoutReferences,
    schemas: withoutReferences.schemas.map((schema) => ({ ...schema, tables: schema.tables.filter((table) => table.id !== tableId) })),
    diagrams: withoutReferences.diagrams.map((diagram) => ({ ...diagram, placements: diagram.placements.filter((item) => !(isPlacement(item) && item.objectId === tableId)) })),
  }) };
}

export function placeTable(document: ModelDocument, diagramId: string, placementId: string, tableId: string, x: number, y: number): CommandResult {
  if (!findTable(document, tableId)) return { error: 'The table no longer exists.' };
  return withDiagram(document, diagramId, (diagram) => tablePlacements(diagram).some((placement) => placement.objectId === tableId)
    ? 'The table is already on this diagram.'
    : { ...diagram, placements: [...diagram.placements, { id: placementId, kind: 'table', objectId: tableId, x: Math.round(x), y: Math.round(y),
      width: null, color: null, collapsed: false, locked: false } satisfies TablePlacement] });
}

/** Moves placements of any kind — tables, notes, layers (one edit per drag); locked placements keep their position. */
export function movePlacements(document: ModelDocument, diagramId: string, moves: { id: string; x: number; y: number }[]): CommandResult {
  const target = new Map(moves.map((move) => [move.id, move]));
  return withDiagram(document, diagramId, (diagram) => ({ ...diagram, placements: diagram.placements.map((item) => {
    const move = typeof item.id === 'string' && typeof item.x === 'number' && item.locked !== true ? target.get(item.id) : undefined;
    return move ? { ...item, x: Math.round(move.x), y: Math.round(move.y) } : item;
  }) }));
}

export function updatePlacement(document: ModelDocument, diagramId: string, placementId: string,
  patch: Partial<Pick<TablePlacement, 'x' | 'y' | 'width' | 'color' | 'collapsed' | 'locked'>>): CommandResult {
  if (!document.diagrams.find((item) => item.id === diagramId)?.placements.some((item) => item.id === placementId)) return { error: 'The object is no longer on the diagram.' };
  return withDiagram(document, diagramId, (diagram) => ({ ...diagram, placements: diagram.placements.map((item) =>
    item.id === placementId ? { ...item, ...patch } : item) }));
}

/** Takes tables off a diagram; the tables stay in the model. */
export function removePlacements(document: ModelDocument, diagramId: string, placementIds: string[]): CommandResult {
  const ids = new Set(placementIds);
  return withDiagram(document, diagramId, (diagram) => ({ ...diagram, placements: diagram.placements.filter((item) => !ids.has(String(item.id))) }));
}

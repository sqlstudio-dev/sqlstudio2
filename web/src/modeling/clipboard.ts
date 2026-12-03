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

import type { ModelDocument } from '../models/modeling';
import type { TableDraft } from '../models/tableDesigner';
import { findTable, fold, referencesTable, tablePlacements, withDiagram } from './diagram';
import type { CommandResult } from './modelCommands';
import { primaryKeyColumns, uniqueName } from './relationships';

/** Copied diagram objects: table definitions with their placements, and notes and layers. Plain data, never live references. */
export interface ModelClipboard {
  /** The target engine copied from; tables paste only into models of the same engine. */
  engine: string;
  tables: { schema: string; definition: TableDraft; placement: Record<string, unknown> }[];
  annotations: Record<string, unknown>[];
}

let clipboard: ModelClipboard | null = null;
/** The application's model clipboard, shared by open models; nothing goes to the system clipboard. */
export const modelClipboard = {
  read: () => clipboard,
  write: (value: ModelClipboard | null) => { clipboard = value; },
};

/** The selected tables, notes and layers of a diagram, copied; relationships come along inside the tables. */
export function copySelection(document: ModelDocument, diagramId: string, selected: readonly string[]): ModelClipboard | null {
  const diagram = document.diagrams.find((item) => item.id === diagramId);
  if (!diagram) return null;
  const chosen = new Set(selected);
  const tables = tablePlacements(diagram).filter((placement) => chosen.has(placement.id)).flatMap((placement) => {
    const found = findTable(document, placement.objectId);
    return found ? [{ schema: found.schema.name, definition: structuredClone(found.table.definition), placement: { ...placement } }] : [];
  });
  const annotations = diagram.placements.filter((item) => (item.kind === 'note' || item.kind === 'layer') && chosen.has(String(item.id))).map((item) => structuredClone(item));
  return tables.length || annotations.length ? { engine: document.model.engine.plugin, tables, annotations } : null;
}

/**
 * Pastes copied objects into a diagram, offset by `offset`, as one edit. Every pasted object gets new ids — tables,
 * columns, indexes, keys, triggers, placements — so nothing aliases the originals. Table names that are taken get a
 * suffix; foreign keys between pasted tables point at the copies, other keys keep their targets. Constraint names are
 * made unique in the model because engines scope them to the schema.
 */
export function pasteClipboard(document: ModelDocument, diagramId: string, copied: ModelClipboard, offset: number,
  newId: () => string = () => crypto.randomUUID()): CommandResult & { placementIds?: string[] } {
  if (copied.tables.length && copied.engine !== document.model.engine.plugin) return { error: 'Tables can only be pasted into a model for the same database engine.' };
  if (!document.diagrams.some((item) => item.id === diagramId)) return { error: 'The diagram no longer exists.' };
  const defaultSchema = document.schemas.find((schema) => schema.name === document.model.defaultSchema) ?? document.schemas[0];
  const schemaFor = (name: string) => document.schemas.find((schema) => fold(schema.name) === fold(name)) ?? defaultSchema;

  const tableNames = new Map(document.schemas.map((schema) => [schema.id, schema.tables.map((table) => table.definition.name)]));
  const constraintNames = document.schemas.flatMap((schema) => schema.tables.flatMap((table) => [
    ...table.definition.foreignKeys.map((key) => key.name), ...table.definition.indexes.filter((index) => index.constraint).map((index) => index.name)]));
  // Copied table (by its original schema and name) → its new schema and name.
  const renamed = new Map<string, { schema: string; name: string }>();
  const plans = copied.tables.map((item) => {
    const schema = schemaFor(item.schema);
    const name = uniqueName(item.definition.name, tableNames.get(schema.id)!);
    tableNames.get(schema.id)!.push(name);
    renamed.set(`${fold(item.schema)}\u0000${fold(item.definition.name)}`, { schema: schema.name, name });
    return { item, schema, name };
  });

  let schemas = document.schemas;
  const placements: Record<string, unknown>[] = [];
  for (const { item, schema, name } of plans) {
    const columnIds = new Map(item.definition.columns.map((column) => [column.id, newId()]));
    const column = (id: string) => columnIds.get(id) ?? id;
    const unique = (value: string) => { const next = uniqueName(value, constraintNames); constraintNames.push(next); return next; };
    const source = item.definition;
    const keyOrder = primaryKeyColumns(source);
    const definition: TableDraft = {
      ...source, schema: schema.name, name,
      columns: source.columns.map(({ origin: _origin, ...rest }) => ({ ...rest, id: column(rest.id) })),
      indexes: source.indexes.map(({ origin: _origin, ...index }) => ({ ...index, id: newId(), name: index.constraint ? unique(index.name) : index.name,
        columns: index.columns.map((part) => ({ ...part, columnId: column(part.columnId) })), included: index.included.map(column) })),
      foreignKeys: source.foreignKeys.map(({ origin: _origin, ...key }) => {
        const target = [...renamed].find(([original]) => {
          const [schemaName, tableName] = original.split('\u0000');
          return referencesTable(key, item.schema, schemaName, tableName);
        })?.[1];
        return { ...key, id: newId(), name: unique(key.name), columns: key.columns.map((pair) => ({ ...pair, columnId: column(pair.columnId) })),
          ...(target ? { referencedSchema: target.schema, referencedTable: target.name } : {}) };
      }),
      triggers: source.triggers.map(({ origin: _origin, ...trigger }) => ({ ...trigger, id: newId() })),
      partitioning: source.partitioning && { ...source.partitioning, columns: source.partitioning.columns.map(column),
        partitions: source.partitioning.partitions.map((partition) => ({ ...partition, id: newId() })) },
    };
    if (keyOrder.length > 1) definition.origin = { primaryKeyOrder: keyOrder.map(column) };
    else delete definition.origin;
    const tableId = newId();
    schemas = schemas.map((current) => current.id === schema.id ? { ...current, tables: [...current.tables, { id: tableId, definition }] } : current);
    placements.push({ ...item.placement, id: newId(), objectId: tableId, x: Number(item.placement.x) + offset, y: Number(item.placement.y) + offset });
  }
  for (const annotation of copied.annotations) placements.push({ ...annotation, id: newId(), x: Number(annotation.x) + offset, y: Number(annotation.y) + offset });

  // Appended: pasted layers go to the top of the layer stack (layers always draw below tables and notes).
  const result = withDiagram({ ...document, schemas }, diagramId, (diagram) => ({ ...diagram, placements: [...diagram.placements, ...placements] }));
  return 'error' in result ? result : { ...result, placementIds: placements.map((item) => String(item.id)) };
}

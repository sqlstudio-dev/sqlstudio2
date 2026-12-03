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
import type { TableDraft } from '../models/tableDesigner';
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

export function findTable(document: ModelDocument, tableId: string) {
  for (const schema of document.schemas) {
    const table = schema.tables.find((item) => item.id === tableId);
    if (table) return { schema, table };
  }
  return null;
}

function withDiagram(document: ModelDocument, diagramId: string, change: (diagram: ModelDiagram) => ModelDiagram | string): CommandResult {
  const diagram = document.diagrams.find((item) => item.id === diagramId);
  if (!diagram) return { error: 'The diagram no longer exists.' };
  const next = change(diagram);
  if (typeof next === 'string') return { error: next };
  return { document: { ...document, diagrams: document.diagrams.map((item) => item.id === diagramId ? next : item) } };
}

const fold = (name: string) => name.trim().toLowerCase();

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
  return { document: { ...document, schemas: document.schemas.map((schema) => schema.id !== found.schema.id ? schema
    : { ...schema, tables: schema.tables.map((table) => table.id === tableId ? { ...table, definition: { ...definition, schema: schema.name } } : table) }) } };
}

/** How many diagrams show a table; deleting it removes those placements too. */
export const tablePlacementCount = (document: ModelDocument, tableId: string) =>
  document.diagrams.filter((diagram) => tablePlacements(diagram).some((placement) => placement.objectId === tableId)).length;

/** Deletes a table from the model and removes it from every diagram. */
export function deleteTable(document: ModelDocument, tableId: string): CommandResult {
  if (!findTable(document, tableId)) return { error: 'The table no longer exists.' };
  return { document: {
    ...document,
    schemas: document.schemas.map((schema) => ({ ...schema, tables: schema.tables.filter((table) => table.id !== tableId) })),
    diagrams: document.diagrams.map((diagram) => ({ ...diagram, placements: diagram.placements.filter((item) => !(isPlacement(item) && item.objectId === tableId)) })),
  } };
}

export function placeTable(document: ModelDocument, diagramId: string, placementId: string, tableId: string, x: number, y: number): CommandResult {
  if (!findTable(document, tableId)) return { error: 'The table no longer exists.' };
  return withDiagram(document, diagramId, (diagram) => tablePlacements(diagram).some((placement) => placement.objectId === tableId)
    ? 'The table is already on this diagram.'
    : { ...diagram, placements: [...diagram.placements, { id: placementId, kind: 'table', objectId: tableId, x: Math.round(x), y: Math.round(y),
      width: null, color: null, collapsed: false, locked: false } satisfies TablePlacement] });
}

/** Moves placements (one edit per drag); locked placements keep their position. */
export function movePlacements(document: ModelDocument, diagramId: string, moves: { id: string; x: number; y: number }[]): CommandResult {
  const target = new Map(moves.map((move) => [move.id, move]));
  return withDiagram(document, diagramId, (diagram) => ({ ...diagram, placements: diagram.placements.map((item) => {
    const move = isPlacement(item) && item.locked !== true ? target.get(item.id) : undefined;
    return move ? { ...item, x: Math.round(move.x), y: Math.round(move.y) } : item;
  }) }));
}

export function updatePlacement(document: ModelDocument, diagramId: string, placementId: string,
  patch: Partial<Pick<TablePlacement, 'x' | 'y' | 'width' | 'color' | 'collapsed' | 'locked'>>): CommandResult {
  return withDiagram(document, diagramId, (diagram) => ({ ...diagram, placements: diagram.placements.map((item) =>
    item.id === placementId ? { ...item, ...patch } : item) }));
}

/** Takes tables off a diagram; the tables stay in the model. */
export function removePlacements(document: ModelDocument, diagramId: string, placementIds: string[]): CommandResult {
  const ids = new Set(placementIds);
  return withDiagram(document, diagramId, (diagram) => ({ ...diagram, placements: diagram.placements.filter((item) => !ids.has(String(item.id))) }));
}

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


import type { ModelDocument, ModelInfo } from '../models/modeling';

/**
 * Edits of a model document as pure functions: each returns a new document, or a reason it cannot apply. Objects are
 * addressed by stable id, never by name, so renaming never breaks what refers to an object.
 */
export type CommandResult = { document: ModelDocument } | { error: string };

const fold = (name: string) => name.trim().toLowerCase();

export function updateInfo(document: ModelDocument, patch: Partial<Pick<ModelInfo, 'name' | 'description' | 'author'>>): CommandResult {
  if (patch.name !== undefined && !patch.name.trim()) return { error: 'Enter a model name.' };
  return { document: { ...document, model: { ...document.model, ...patch } } };
}

export function addDiagram(document: ModelDocument, id: string, name?: string): CommandResult {
  const taken = new Set(document.diagrams.map((diagram) => fold(diagram.name)));
  let candidate = name?.trim() || 'Diagram';
  for (let number = 2; taken.has(fold(candidate)); number += 1) candidate = `${name?.trim() || 'Diagram'} ${number}`;
  return { document: { ...document, diagrams: [...document.diagrams, { id, name: candidate, placements: [], viewport: { x: 0, y: 0, zoom: 1 } }] } };
}

export function renameDiagram(document: ModelDocument, id: string, name: string): CommandResult {
  if (!name.trim()) return { error: 'Enter a diagram name.' };
  if (document.diagrams.some((diagram) => diagram.id !== id && fold(diagram.name) === fold(name))) return { error: `Another diagram is named ${name.trim()}.` };
  return { document: { ...document, diagrams: document.diagrams.map((diagram) => diagram.id === id ? { ...diagram, name: name.trim() } : diagram) } };
}

/** Removes a diagram's placements only; the model objects it showed stay in the model. A model keeps at least one diagram. */
export function removeDiagram(document: ModelDocument, id: string): CommandResult {
  if (document.diagrams.length <= 1) return { error: 'A model keeps at least one diagram.' };
  return { document: { ...document, diagrams: document.diagrams.filter((diagram) => diagram.id !== id) } };
}

export function addSchema(document: ModelDocument, id: string, name: string): CommandResult {
  if (!name.trim()) return { error: 'Enter a schema name.' };
  if (document.schemas.some((schema) => fold(schema.name) === fold(name))) return { error: `The model already has a schema named ${name.trim()}.` };
  return { document: { ...document, schemas: [...document.schemas, { id, name: name.trim(), tables: [] }] } };
}

/** Renames a schema; its tables keep their ids, and the model's default schema follows the rename. */
export function renameSchema(document: ModelDocument, id: string, name: string): CommandResult {
  if (!name.trim()) return { error: 'Enter a schema name.' };
  const schema = document.schemas.find((item) => item.id === id);
  if (!schema) return { error: 'The schema no longer exists.' };
  if (document.schemas.some((item) => item.id !== id && fold(item.name) === fold(name))) return { error: `The model already has a schema named ${name.trim()}.` };
  const renamed = name.trim();
  // Foreign keys that name the schema explicitly follow it.
  const followed = document.schemas.map((item) => ({ ...item, tables: item.tables.map((table) => table.definition.foreignKeys.some((key) => key.referencedSchema === schema.name)
    ? { ...table, definition: { ...table.definition, foreignKeys: table.definition.foreignKeys.map((key) => key.referencedSchema === schema.name ? { ...key, referencedSchema: renamed } : key) } }
    : table) }));
  return { document: {
    ...document,
    model: document.model.defaultSchema === schema.name ? { ...document.model, defaultSchema: renamed } : document.model,
    schemas: followed.map((item) => item.id === id
      ? { ...item, name: renamed, tables: item.tables.map((table) => ({ ...table, definition: { ...table.definition, schema: renamed } })) } : item),
  } };
}

/** Removes an empty schema that is not the default; a schema with tables must be emptied first, so nothing goes unnoticed. */
export function removeSchema(document: ModelDocument, id: string): CommandResult {
  const schema = document.schemas.find((item) => item.id === id);
  if (!schema) return { error: 'The schema no longer exists.' };
  if (schema.name === document.model.defaultSchema) return { error: 'The default schema cannot be removed.' };
  if (schema.tables.length) return { error: `${schema.name} still has ${schema.tables.length} table${schema.tables.length === 1 ? '' : 's'}.` };
  return { document: { ...document, schemas: document.schemas.filter((item) => item.id !== id) } };
}

export function setDefaultSchema(document: ModelDocument, id: string): CommandResult {
  const schema = document.schemas.find((item) => item.id === id);
  return schema ? { document: { ...document, model: { ...document.model, defaultSchema: schema.name } } } : { error: 'The schema no longer exists.' };
}

export const modelCounts = (document: ModelDocument) => ({
  schemas: document.schemas.length, tables: document.schemas.reduce((total, schema) => total + schema.tables.length, 0), diagrams: document.diagrams.length,
});

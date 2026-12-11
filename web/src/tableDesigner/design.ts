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

import type {
  AttributeValue, ColumnDraft, DataTypeDescriptor, DesignerSection, DesignIssue, ForeignKeyDraft, IndexDraft, ParamValue, PartitioningDraft,
  TableDraft, TriggerDraft,
} from '../models/tableDesigner';

/** Where a design works; fixed when the design opens, whatever the user does elsewhere. */
export interface DesignTarget { connectionId: string; connectionName: string; schema: string }

/** Layout the user chose, kept with the design (and restored with it). */
export interface DesignLayout { columnWidths: Record<string, number>; detailsHeight: number | null }

/**
 * A table design: the structured draft and the definition it started from. `original` is the table as read from the
 * server when altering it, and null for a new table; `initial` is the baseline for dirty state and Reset. The insertion
 * ids are what the grids' empty last rows give the next column or index. `created` is set once a new table exists.
 */
export interface TableDesign {
  target: DesignTarget;
  original: TableDraft | null;
  draft: TableDraft;
  initial: TableDraft;
  insertionId: string;
  indexInsertionId: string;
  created: boolean;
  section: DesignerSection;
  layout: DesignLayout;
  /** Restored after a restart: an altered table's definition is compared with the server before applying. */
  restored: boolean;
}

export type ColumnPatch = Partial<Omit<ColumnDraft, 'id'>>;

export type TableDesignAction =
  | { type: 'TABLE_CHANGED'; patch: Partial<Pick<TableDraft, 'name' | 'comment'>> }
  /** `null` removes the option, so the server default applies. */
  | { type: 'OPTION_CHANGED'; option: string; value: AttributeValue | null }
  /**
   * The insertion row became a column. Ignored unless `column.id` is the current insertion id, so a blur and an Enter
   * for the same edit can never add two columns.
   */
  | { type: 'COLUMN_INSERTED'; column: ColumnDraft; nextInsertionId: string }
  | { type: 'COLUMN_CHANGED'; columnId: string; patch: ColumnPatch }
  /** `null` removes the attribute. */
  | { type: 'COLUMN_ATTRIBUTE_CHANGED'; columnId: string; attribute: string; value: AttributeValue | null }
  /** Removes the column and every reference to it: index parts, foreign key pairs, partitioning and option columns. */
  | { type: 'COLUMN_REMOVED'; columnId: string }
  | { type: 'COLUMN_MOVED'; columnId: string; offset: -1 | 1 }
  /** The UQ flag: adds `index` (a one-column unique index) or removes the column's one-column unique indexes. */
  | { type: 'COLUMN_UNIQUE_SET'; columnId: string; unique: false } | { type: 'COLUMN_UNIQUE_SET'; columnId: string; unique: true; index: IndexDraft }
  /** Like COLUMN_INSERTED, for the index grid's insertion row. */
  | { type: 'INDEX_INSERTED'; index: IndexDraft; nextInsertionId: string }
  | { type: 'INDEX_CHANGED'; indexId: string; patch: Partial<Omit<IndexDraft, 'id'>> }
  | { type: 'INDEX_REMOVED'; indexId: string }
  | { type: 'FOREIGN_KEY_ADDED'; key: ForeignKeyDraft }
  | { type: 'FOREIGN_KEY_CHANGED'; keyId: string; patch: Partial<Omit<ForeignKeyDraft, 'id'>> }
  | { type: 'FOREIGN_KEY_REMOVED'; keyId: string }
  | { type: 'TRIGGER_ADDED'; trigger: TriggerDraft }
  | { type: 'TRIGGER_CHANGED'; triggerId: string; patch: Partial<Omit<TriggerDraft, 'id'>> }
  | { type: 'TRIGGER_REMOVED'; triggerId: string }
  | { type: 'PARTITIONING_SET'; partitioning: PartitioningDraft | null }
  | { type: 'SECTION_SELECTED'; section: DesignerSection }
  | { type: 'LAYOUT_CHANGED'; patch: Partial<DesignLayout> }
  | { type: 'DESIGN_RESET' }
  /** A new table now exists: the draft becomes the baseline and the design stops accepting edits. */
  | { type: 'DESIGN_CREATED' }
  /** The table as the server now has it becomes original, baseline and draft (after applying, or Reload). */
  | { type: 'DEFINITION_LOADED'; definition: TableDraft }
  /** Keep the edits but compare them with the server's current definition from now on. */
  | { type: 'DEFINITION_REBASED'; definition: TableDraft }
  | { type: 'RESTORE_CHECKED' };

export const emptyColumn = (id: string, patch: ColumnPatch = {}): ColumnDraft => ({
  id, name: '', typeId: null, params: {}, primaryKey: false, notNull: false, unique: false, default: { kind: 'none', value: '' },
  comment: '', attributes: {}, computed: null, ...patch,
});

export const emptyIndex = (id: string, typeId: string, patch: Partial<Omit<IndexDraft, 'id'>> = {}): IndexDraft => ({
  id, name: '', typeId, columns: [], unique: false, constraint: false, included: [], filter: '', comment: '', ...patch,
});

/** A draft with every section present: older backends and older saved designs omit some. */
export function normalizeDraft(draft: Partial<TableDraft> & Pick<TableDraft, 'schema' | 'name'>): TableDraft {
  return {
    schema: draft.schema, name: draft.name, comment: draft.comment ?? '', options: draft.options ?? {},
    columns: (draft.columns ?? []).map((column) => ({ ...emptyColumn(column.id), ...column })),
    indexes: (draft.indexes ?? []).map((index) => ({ ...emptyIndex(index.id, index.typeId), ...index })),
    foreignKeys: draft.foreignKeys ?? [], triggers: draft.triggers ?? [], partitioning: draft.partitioning ?? null,
    ...(draft.origin ? { origin: draft.origin } : {}),
  };
}

const emptyLayout = (): DesignLayout => ({ columnWidths: {}, detailsHeight: null });

export function newTableDesign(target: DesignTarget, insertionId: string, indexInsertionId = `${insertionId}:index`): TableDesign {
  const draft = normalizeDraft({ schema: target.schema, name: 'new_table' });
  return { target, original: null, draft, initial: draft, insertionId, indexInsertionId, created: false, section: 'columns',
    layout: emptyLayout(), restored: false };
}

/** A design for an existing table, from its definition as the plugin read it. */
export function alterTableDesign(target: DesignTarget, definition: TableDraft, insertionId: string, indexInsertionId = `${insertionId}:index`): TableDesign {
  const original = normalizeDraft(definition);
  return { target, original, draft: original, initial: original, insertionId, indexInsertionId, created: false, section: 'columns',
    layout: emptyLayout(), restored: false };
}

export const designTitle = (design: TableDesign) => `${design.draft.name.trim() || 'new_table'} — ${design.original ? 'Alter Table' : 'Table'}`;

/** Draft and baseline differ. Drafts are small plain data, so a structural comparison is cheap and exact. */
export const isDirty = (design: TableDesign) => !design.created && JSON.stringify(design.draft) !== JSON.stringify(design.initial);

function updateItem<T extends { id: string }>(items: T[], id: string, update: (item: T) => T): T[] {
  let changed = false;
  const next = items.map((item) => {
    if (item.id !== id) return item;
    const updated = update(item);
    changed = changed || updated !== item;
    return updated;
  });
  return changed ? next : items;
}

/** A primary key column is always NOT NULL, as every supported engine treats it. */
function normalized(column: ColumnDraft): ColumnDraft {
  return column.primaryKey && !column.notNull ? { ...column, notNull: true } : column;
}

function withDraft(design: TableDesign, draft: TableDraft): TableDesign {
  return draft === design.draft ? design : { ...design, draft };
}

const isUniqueOn = (index: IndexDraft, columnId: string) => index.unique && index.columns.length === 1 && index.columns[0].columnId === columnId;
/** Whether the UQ flag of a column is on: a one-column unique index (or constraint) on it, or a legacy unique column. */
export const isUniqueColumn = (draft: TableDraft, column: ColumnDraft) => column.unique || draft.indexes.some((index) => isUniqueOn(index, column.id));

function withoutColumn(draft: TableDraft, columnId: string): TableDraft {
  const indexes = draft.indexes
    .map((index) => ({ ...index, columns: index.columns.filter((part) => part.columnId !== columnId), included: index.included.filter((id) => id !== columnId) }))
    .filter((index) => index.columns.length);
  const foreignKeys = draft.foreignKeys.map((key) => ({ ...key, columns: key.columns.filter((pair) => pair.columnId !== columnId) }));
  const partitioning = draft.partitioning && { ...draft.partitioning, columns: draft.partitioning.columns.filter((id) => id !== columnId) };
  const options = Object.fromEntries(Object.entries(draft.options).filter(([, value]) => value !== columnId));
  return { ...draft, columns: draft.columns.filter((column) => column.id !== columnId), indexes, foreignKeys, partitioning, options };
}

const EDITS_AFTER_CREATION = new Set<TableDesignAction['type']>(['SECTION_SELECTED', 'LAYOUT_CHANGED', 'DESIGN_CREATED', 'DEFINITION_LOADED', 'RESTORE_CHECKED']);

export function tableDesignReducer(design: TableDesign, action: TableDesignAction): TableDesign {
  if (design.created && !EDITS_AFTER_CREATION.has(action.type)) return design;
  const draft = design.draft;
  switch (action.type) {
    case 'TABLE_CHANGED':
      return withDraft(design, { ...draft, ...action.patch });
    case 'OPTION_CHANGED': {
      const { [action.option]: _previous, ...rest } = draft.options;
      return withDraft(design, { ...draft, options: action.value === null ? rest : { ...rest, [action.option]: action.value } });
    }
    case 'COLUMN_INSERTED':
      if (action.column.id !== design.insertionId || draft.columns.some((column) => column.id === action.column.id)) return design;
      return { ...design, insertionId: action.nextInsertionId, draft: { ...draft, columns: [...draft.columns, normalized(action.column)] } };
    case 'COLUMN_CHANGED':
      return withDraft(design, { ...draft, columns: updateItem(draft.columns, action.columnId, (column) => normalized({ ...column, ...action.patch })) });
    case 'COLUMN_ATTRIBUTE_CHANGED':
      return withDraft(design, { ...draft, columns: updateItem(draft.columns, action.columnId, (column) => {
        const { [action.attribute]: _previous, ...rest } = column.attributes;
        return { ...column, attributes: action.value === null ? rest : { ...rest, [action.attribute]: action.value } };
      }) });
    case 'COLUMN_REMOVED':
      return draft.columns.some((column) => column.id === action.columnId) ? withDraft(design, withoutColumn(draft, action.columnId)) : design;
    case 'COLUMN_MOVED': {
      const columns = [...draft.columns];
      const index = columns.findIndex((column) => column.id === action.columnId);
      const target = index + action.offset;
      if (index < 0 || target < 0 || target >= columns.length) return design;
      [columns[index], columns[target]] = [columns[target], columns[index]];
      return withDraft(design, { ...draft, columns });
    }
    case 'COLUMN_UNIQUE_SET': {
      const columns = updateItem(draft.columns, action.columnId, (column) => column.unique ? { ...column, unique: false } : column);
      const indexes = action.unique
        ? draft.indexes.some((index) => isUniqueOn(index, action.columnId)) ? draft.indexes : [...draft.indexes, action.index]
        : draft.indexes.filter((index) => !isUniqueOn(index, action.columnId));
      return columns === draft.columns && indexes === draft.indexes ? design : withDraft(design, { ...draft, columns, indexes });
    }
    case 'INDEX_INSERTED':
      if (action.index.id !== design.indexInsertionId || draft.indexes.some((index) => index.id === action.index.id)) return design;
      return { ...design, indexInsertionId: action.nextInsertionId, draft: { ...draft, indexes: [...draft.indexes, action.index] } };
    case 'INDEX_CHANGED':
      return withDraft(design, { ...draft, indexes: updateItem(draft.indexes, action.indexId, (index) => ({ ...index, ...action.patch })) });
    case 'INDEX_REMOVED':
      return withDraft(design, { ...draft, indexes: draft.indexes.filter((index) => index.id !== action.indexId) });
    case 'FOREIGN_KEY_ADDED':
      return draft.foreignKeys.some((key) => key.id === action.key.id) ? design : withDraft(design, { ...draft, foreignKeys: [...draft.foreignKeys, action.key] });
    case 'FOREIGN_KEY_CHANGED':
      return withDraft(design, { ...draft, foreignKeys: updateItem(draft.foreignKeys, action.keyId, (key) => ({ ...key, ...action.patch })) });
    case 'FOREIGN_KEY_REMOVED':
      return withDraft(design, { ...draft, foreignKeys: draft.foreignKeys.filter((key) => key.id !== action.keyId) });
    case 'TRIGGER_ADDED':
      return draft.triggers.some((trigger) => trigger.id === action.trigger.id) ? design : withDraft(design, { ...draft, triggers: [...draft.triggers, action.trigger] });
    case 'TRIGGER_CHANGED':
      return withDraft(design, { ...draft, triggers: updateItem(draft.triggers, action.triggerId, (trigger) => ({ ...trigger, ...action.patch })) });
    case 'TRIGGER_REMOVED':
      return withDraft(design, { ...draft, triggers: draft.triggers.filter((trigger) => trigger.id !== action.triggerId) });
    case 'PARTITIONING_SET':
      return withDraft(design, { ...draft, partitioning: action.partitioning });
    case 'SECTION_SELECTED':
      return design.section === action.section ? design : { ...design, section: action.section };
    case 'LAYOUT_CHANGED':
      return { ...design, layout: { ...design.layout, ...action.patch, columnWidths: { ...design.layout.columnWidths, ...action.patch.columnWidths } } };
    case 'DESIGN_RESET':
      return withDraft(design, design.initial);
    case 'DESIGN_CREATED':
      return design.created ? design : { ...design, initial: draft, created: true };
    case 'DEFINITION_LOADED': {
      const definition = normalizeDraft(action.definition);
      return { ...design, original: definition, initial: definition, draft: definition, created: false, restored: false };
    }
    case 'DEFINITION_REBASED': {
      const definition = normalizeDraft(action.definition);
      return { ...design, original: definition, initial: definition, restored: false };
    }
    case 'RESTORE_CHECKED':
      return design.restored ? { ...design, restored: false } : design;
    default: return assertNever(action);
  }
}

function assertNever(action: never): never {
  throw new Error(`Unhandled table design action: ${JSON.stringify(action)}`);
}

// --- issues -------------------------------------------------------------------------------------------------------

/** Issue messages by path, for field-level display. */
export function issuesByPath(issues: readonly DesignIssue[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const issue of issues) map.set(issue.path, [...(map.get(issue.path) ?? []), issue.message]);
  return map;
}

export const columnPath = (columnId: string, field: string) => `columns.${columnId}.${field}`;

/** Every issue under a path prefix (`columns.<id>.`, `indexes.<id>.` …). */
export const issuesUnder = (issues: ReadonlyMap<string, string[]>, prefix: string) =>
  [...issues.entries()].filter(([path]) => path === prefix || path.startsWith(`${prefix}.`)).flatMap(([, messages]) => messages);

/** Why deleting a column needs confirmation: keys, indexes, foreign keys and computed columns that use it. */
export function columnDependents(draft: TableDraft, columnId: string): string[] {
  const column = draft.columns.find((item) => item.id === columnId);
  if (!column || !column.name.trim()) return [];
  const reasons: string[] = [];
  if (column.primaryKey) reasons.push('it is part of the primary key');
  if (column.unique) reasons.push('it has a unique constraint');
  for (const index of draft.indexes) {
    if (index.columns.some((part) => part.columnId === columnId) || index.included.includes(columnId)) reasons.push(`index ${index.name || '(unnamed)'} uses it`);
  }
  for (const key of draft.foreignKeys) if (key.columns.some((pair) => pair.columnId === columnId)) reasons.push(`foreign key ${key.name || '(unnamed)'} uses it`);
  if (draft.partitioning?.columns.includes(columnId)) reasons.push('the table is partitioned by it');
  const name = column.name.trim().toLowerCase();
  const word = new RegExp(`(^|[^\\p{L}\\p{N}_$])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}_$])`, 'u');
  for (const other of draft.columns) {
    if (other.id !== columnId && other.computed && word.test(other.computed.expression.toLowerCase())) {
      reasons.push(`the expression of ${other.name || 'another column'} uses it`);
    }
  }
  return reasons;
}

// --- type text --------------------------------------------------------------------------------------------------

const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** `VARCHAR(45)`, `DECIMAL(10,2)`, `ENUM('a','b')`: a type and its parameters as the grid shows them. */
export function formatType(type: DataTypeDescriptor, params: Record<string, ParamValue>): string {
  const values: string[] = [];
  for (const parameter of type.parameters) {
    const value = params[parameter.id];
    if (value === undefined || value === '' || (Array.isArray(value) && !value.length)) break;
    if (Array.isArray(value)) values.push(value.map(quoted).join(','));
    else values.push(parameter.kind === 'string' ? quoted(String(value)) : String(value));
  }
  return type.sqlName + (values.length ? `(${values.join(',')})` : '');
}

/** The parameter values a type proposes when chosen, so they are visible (and editable) rather than applied silently. */
export function proposedParams(type: DataTypeDescriptor): Record<string, ParamValue> {
  const params: Record<string, ParamValue> = {};
  for (const parameter of type.parameters) {
    if (parameter.defaultValue === null) break;
    params[parameter.id] = parameter.defaultValue;
  }
  return params;
}

/** Splits `a, 'b,c', 'it''s'` at top-level commas. Returns null for an unterminated quote. */
function splitArguments(text: string): string[] | null {
  const parts: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      current += char;
      if (char === quote) {
        if (text[index + 1] === quote) { current += char; index += 1; } else quote = null;
      }
    } else if (char === "'" || char === '"') { quote = char; current += char; }
    else if (char === ',') { parts.push(current.trim()); current = ''; }
    else current += char;
  }
  if (quote) return null;
  parts.push(current.trim());
  return parts;
}

function unquote(text: string): string | null {
  const match = /^(['"])([\s\S]*)\1$/.exec(text);
  return match ? match[2].replaceAll(match[1] + match[1], match[1]) : null;
}

export function findType(types: readonly DataTypeDescriptor[], name: string): DataTypeDescriptor | undefined {
  const wanted = name.trim().replace(/\s+/g, ' ').toUpperCase();
  return types.find((type) => type.sqlName.toUpperCase() === wanted)
    ?? types.find((type) => type.aliases.some((alias) => alias.toUpperCase() === wanted));
}

export type ParsedType = { typeId: string; params: Record<string, ParamValue> } | { error: string };

/**
 * Reads what was typed in a data type cell, using only the plugin's descriptors: `varchar(100)`, `decimal(10, 2)`,
 * `enum('a','b')`, `nvarchar(max)`. Values are kept exactly as typed: ranges are checked by the plugin, never clamped here.
 * A bare type name takes the type's proposed parameters.
 */
export function parseTypeText(text: string, types: readonly DataTypeDescriptor[]): ParsedType {
  const match = /^\s*([^()]+?)\s*(?:\(([\s\S]*)\))?\s*$/.exec(text);
  if (!match) return { error: 'Enter a data type, such as one from the list.' };
  const type = findType(types, match[1]);
  if (!type) return { error: `${match[1].trim()} is not a data type of this server.` };
  if (match[2] === undefined) return { typeId: type.id, params: proposedParams(type) };
  if (!type.parameters.length) return { error: `${type.sqlName} takes no parameters.` };
  const args = splitArguments(match[2]);
  if (args === null) return { error: 'A quoted value is not closed.' };
  const params: Record<string, ParamValue> = {};
  const list = type.parameters.find((parameter) => parameter.kind === 'enum-list');
  if (list) {
    const values = args.filter((arg, index) => arg !== '' || index < args.length - 1).map(unquote);
    if (values.some((value) => value === null)) return { error: 'Write each value in single quotes, e.g. \'active\',\'inactive\'.' };
    params[list.id] = values as string[];
    return { typeId: type.id, params };
  }
  if (args.length === 1 && args[0] === '') return { typeId: type.id, params };
  if (args.length > type.parameters.length) {
    return { error: `${type.sqlName} takes at most ${type.parameters.length} parameter${type.parameters.length === 1 ? '' : 's'}.` };
  }
  for (const [index, arg] of args.entries()) {
    const parameter = type.parameters[index];
    if (parameter.kind === 'integer') {
      if (/^[+-]?\d+$/.test(arg)) params[parameter.id] = Number(arg);
      else if (parameter.choices.includes(arg.toUpperCase())) params[parameter.id] = arg.toUpperCase();
      else return { error: `${parameter.label} must be a whole number${parameter.choices.length ? ` or ${parameter.choices.join(' / ')}` : ''}.` };
    } else if (parameter.kind === 'choice') {
      const choice = parameter.choices.find((item) => item.toUpperCase() === arg.toUpperCase());
      if (!choice) return { error: `${parameter.label} must be one of ${parameter.choices.join(', ')}.` };
      params[parameter.id] = choice;
    } else {
      const value = unquote(arg);
      if (value === null) return { error: `Write the ${parameter.label.toLowerCase()} in single quotes.` };
      params[parameter.id] = value;
    }
  }
  return { typeId: type.id, params };
}

/**
 * Whether a column may move by `offset`. Where the server cannot reorder existing columns (SQL Server), only columns
 * added in this design move, and only among themselves.
 */
export function canMoveColumn(design: TableDesign, columnReorder: boolean, columnId: string, offset: -1 | 1): boolean {
  const columns = design.draft.columns;
  const index = columns.findIndex((column) => column.id === columnId);
  const neighbour = columns[index + offset];
  if (index < 0 || !neighbour) return false;
  if (columnReorder || !design.original) return true;
  const existing = new Set(design.original.columns.map((column) => column.id));
  return !existing.has(columnId) && !existing.has(neighbour.id);
}

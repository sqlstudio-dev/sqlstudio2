import type { ModelDocument } from '../models/modeling';
import type { ColumnDraft, TableDraft } from '../models/tableDesigner';
import type { ColumnSpec, ModelOperation } from '../assistant/tools';
import { columnDependents, emptyColumn, normalizeDraft } from '../tableDesigner/design';
import { addTable, findTable, fold, movePlacements, placeTable, referencesTable, tablePlacements, updateTable } from './diagram';
import type { CommandResult } from './modelCommands';
import { applyRelationship, isUniqueKey, referencedTable } from './relationships';

/** What the target plugin uses when a proposal leaves a foreign key action or index type unspecified. */
export interface ProposalDefaults { action: string; indexType: string }

/** One affected object of a proposal, for review before it is applied. */
export interface ModelChangeItem {
  change: 'added' | 'changed' | 'removed' | 'placed' | 'moved';
  object: 'table' | 'column' | 'foreign key' | 'index' | 'placement';
  /** The table (or table and column) it concerns, as `schema.table` or `schema.table.column`. */
  name: string;
  detail: string;
}

export type ProposalResult = { document: ModelDocument } | { error: string };

/**
 * Applies a compound model proposal to `document` with the existing model commands, all or nothing. Steps may refer to
 * tables and columns created by earlier steps through their `ref`. The result is one document: the caller commits it
 * as a single undoable edit, or discards it.
 */
export function applyModelOperations(document: ModelDocument, operations: readonly ModelOperation[], defaults: ProposalDefaults,
  newId: () => string = () => crypto.randomUUID()): ProposalResult {
  const tableRefs = new Map<string, string>();
  const columnRefs = new Map<string, { tableId: string; columnId: string }>();
  let current = document;

  const tableId = (key: string): string | null => tableRefs.get(key) ?? (findTable(current, key) ? key : null);
  const table = (key: string) => {
    const id = tableId(key);
    const found = id ? findTable(current, id) : null;
    if (!found) throw new StepError(`no table with id or ref "${key}"`);
    return found;
  };
  const columnId = (definition: TableDraft, ownerId: string, key: string): string => {
    const ref = columnRefs.get(key);
    if (ref) {
      if (ref.tableId !== ownerId) throw new StepError(`column ref "${key}" belongs to another table`);
      return ref.columnId;
    }
    if (definition.columns.some(column => column.id === key)) return key;
    throw new StepError(`${definition.name} has no column with id or ref "${key}"`);
  };
  const claim = (ref: string | undefined, register: () => void) => {
    if (ref === undefined) return;
    if (tableRefs.has(ref) || columnRefs.has(ref)) throw new StepError(`ref "${ref}" is used twice`);
    register();
  };
  const column = (spec: ColumnSpec, ownerId: string, taken: readonly ColumnDraft[]): ColumnDraft => {
    if (taken.some(item => fold(item.name) === fold(spec.name))) throw new StepError(`a column named ${spec.name.trim()} already exists`);
    const id = newId();
    claim(spec.ref, () => columnRefs.set(spec.ref!, { tableId: ownerId, columnId: id }));
    return emptyColumn(id, {
      name: spec.name.trim(), typeId: spec.typeId, params: { ...spec.params }, primaryKey: spec.primaryKey ?? false,
      notNull: spec.notNull ?? spec.primaryKey ?? false, comment: spec.comment ?? '', default: spec.defaultValue ?? { kind: 'none', value: '' },
    });
  };
  const commit = (result: CommandResult) => {
    if ('error' in result) throw new StepError(result.error);
    current = result.document;
  };

  for (const [index, operation] of operations.entries()) {
    try {
      switch (operation.op) {
        case 'add_table': {
          const schema = current.schemas.find(item => item.id === operation.schemaId);
          if (!schema) throw new StepError(`no schema with id "${operation.schemaId}"`);
          const id = newId();
          claim(operation.ref, () => tableRefs.set(operation.ref, id));
          const columns: ColumnDraft[] = [];
          for (const spec of operation.columns) columns.push(column(spec, id, columns));
          const draft = normalizeDraft({ schema: schema.name, name: operation.name.trim(), comment: operation.comment ?? '', columns });
          const placement = operation.placement && { ...operation.placement, placementId: newId() };
          commit(addTable(current, schema.id, id, draft, placement));
          break;
        }
        case 'add_column': {
          const found = table(operation.table);
          const definition = found.table.definition;
          commit(updateTable(current, found.table.id, { ...definition, columns: [...definition.columns, column(operation.column, found.table.id, definition.columns)] }));
          break;
        }
        case 'update_column': {
          const found = table(operation.table);
          const definition = found.table.definition;
          const id = columnId(definition, found.table.id, operation.column);
          const { name, typeId, params, primaryKey, notNull, comment, defaultValue } = operation;
          if (name !== undefined && definition.columns.some(item => item.id !== id && fold(item.name) === fold(name))) {
            throw new StepError(`a column named ${name.trim()} already exists`);
          }
          const columns = definition.columns.map(item => item.id !== id ? item : {
            ...item, ...(name !== undefined && { name: name.trim() }), ...(typeId !== undefined && { typeId }), ...(params !== undefined && { params: { ...params } }),
            ...(primaryKey !== undefined && { primaryKey }), ...(notNull !== undefined && { notNull }), ...(comment !== undefined && { comment }),
            ...(defaultValue !== undefined && { default: defaultValue }),
          });
          commit(updateTable(current, found.table.id, { ...definition, columns }));
          break;
        }
        case 'remove_column': {
          const found = table(operation.table);
          const definition = found.table.definition;
          const id = columnId(definition, found.table.id, operation.column);
          const target = definition.columns.find(item => item.id === id)!;
          const reasons = columnDependents(definition, id);
          const referencing = current.schemas.flatMap(schema => schema.tables.flatMap(other => other.definition.foreignKeys
            .filter(key => referencesTable(key, schema.name, found.schema.name, definition.name)
              && key.columns.some(pair => fold(pair.referencedColumn) === fold(target.name)))
            .map(key => `foreign key ${key.name} of ${other.definition.name} references it`)));
          if (reasons.length || referencing.length) throw new StepError(`${target.name} cannot be removed: ${[...reasons, ...referencing].join('; ')}`);
          commit(updateTable(current, found.table.id, { ...definition, columns: definition.columns.filter(item => item.id !== id) }));
          break;
        }
        case 'rename_table': {
          const found = table(operation.table);
          commit(updateTable(current, found.table.id, { ...found.table.definition, name: operation.name.trim() }));
          break;
        }
        case 'add_foreign_key': {
          const child = table(operation.child);
          const parent = table(operation.parent);
          const columns = operation.columns.map(pair => columnId(child.table.definition, child.table.id, pair.child));
          const keyColumnIds = operation.columns.map(pair => columnId(parent.table.definition, parent.table.id, pair.parent));
          if (!isUniqueKey(parent.table.definition, keyColumnIds)) {
            throw new StepError(`the referenced columns of ${parent.table.definition.name} must be its primary key or a unique index`);
          }
          const childColumns = child.table.definition.columns.filter(item => columns.includes(item.id));
          // Keep the child's keys and nullability as they are: the relationship follows from them, not the other way round.
          commit(applyRelationship(current, {
            childTableId: child.table.id, parentTableId: parent.table.id, keyColumnIds,
            columns: columns.map(id => ({ kind: 'existing', columnId: id })), name: operation.name.trim(),
            onDelete: operation.onDelete ?? defaults.action, onUpdate: operation.onUpdate ?? defaults.action,
            identifying: childColumns.every(item => item.primaryKey), oneToOne: isUniqueKey(child.table.definition, columns),
            optional: childColumns.some(item => !item.notNull), keyId: null, indexType: defaults.indexType,
          }, newId));
          break;
        }
        case 'place_table': {
          const found = table(operation.table);
          const diagram = current.diagrams.find(item => item.id === operation.diagramId);
          if (!diagram) throw new StepError(`no diagram with id "${operation.diagramId}"`);
          const placed = tablePlacements(diagram).find(item => item.objectId === found.table.id);
          commit(placed ? movePlacements(current, diagram.id, [{ id: placed.id, x: operation.x, y: operation.y }])
            : placeTable(current, diagram.id, newId(), found.table.id, operation.x, operation.y));
          break;
        }
      }
    } catch (error) {
      if (error instanceof StepError) return { error: `Step ${index + 1} (${operation.op}): ${error.message}` };
      throw error;
    }
  }
  return { document: current };
}

class StepError extends Error {}

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** The objects a proposal affects, found by comparing the model before and after it: what the user reviews. */
export function modelChanges(before: ModelDocument, after: ModelDocument): ModelChangeItem[] {
  const items: ModelChangeItem[] = [];
  const old = new Map(before.schemas.flatMap(schema => schema.tables.map(table => [table.id, { schema, table }] as const)));
  for (const schema of after.schemas) {
    for (const table of schema.tables) {
      const definition = table.definition;
      const qualified = `${schema.name}.${definition.name}`;
      const previous = old.get(table.id);
      old.delete(table.id);
      if (!previous) {
        items.push({ change: 'added', object: 'table', name: qualified, detail: `${definition.columns.length} column${definition.columns.length === 1 ? '' : 's'}: ${definition.columns.map(describeColumn).join(', ')}` });
        for (const key of definition.foreignKeys) items.push(foreignKeyItem('added', after, schema.name, definition, key));
        continue;
      }
      const was = previous.table.definition;
      if (was.name !== definition.name) items.push({ change: 'changed', object: 'table', name: qualified, detail: `renamed from ${was.name}` });
      else if (was.comment !== definition.comment) items.push({ change: 'changed', object: 'table', name: qualified, detail: 'comment changed' });
      const columns = new Map(was.columns.map(column => [column.id, column]));
      for (const column of definition.columns) {
        const prior = columns.get(column.id);
        columns.delete(column.id);
        if (!prior) items.push({ change: 'added', object: 'column', name: `${qualified}.${column.name}`, detail: describeColumn(column) });
        else if (!same(prior, column)) items.push({ change: 'changed', object: 'column', name: `${qualified}.${column.name}`, detail: `${describeColumn(prior)} → ${describeColumn(column)}` });
      }
      for (const column of columns.values()) items.push({ change: 'removed', object: 'column', name: `${qualified}.${column.name}`, detail: describeColumn(column) });
      const keys = new Map(was.foreignKeys.map(key => [key.id, key]));
      for (const key of definition.foreignKeys) {
        const prior = keys.get(key.id);
        keys.delete(key.id);
        if (!prior) items.push(foreignKeyItem('added', after, schema.name, definition, key));
        else if (!same(prior, key)) items.push(foreignKeyItem('changed', after, schema.name, definition, key));
      }
      for (const key of keys.values()) items.push(foreignKeyItem('removed', before, previous.schema.name, was, key));
      const indexes = new Map(was.indexes.map(index => [index.id, index]));
      for (const index of definition.indexes) {
        if (!indexes.has(index.id)) items.push({ change: 'added', object: 'index', name: qualified, detail: `${index.unique ? 'unique ' : ''}${index.name}` });
        indexes.delete(index.id);
      }
      for (const index of indexes.values()) items.push({ change: 'removed', object: 'index', name: qualified, detail: index.name });
    }
  }
  for (const { schema, table } of old.values()) items.push({ change: 'removed', object: 'table', name: `${schema.name}.${table.definition.name}`, detail: '' });
  for (const diagram of after.diagrams) {
    const prior = new Map(tablePlacements(before.diagrams.find(item => item.id === diagram.id) ?? { ...diagram, placements: [] }).map(item => [item.id, item]));
    for (const placement of tablePlacements(diagram)) {
      const was = prior.get(placement.id);
      const found = findTable(after, placement.objectId);
      const name = found ? `${found.schema.name}.${found.table.definition.name}` : placement.objectId;
      if (!was) items.push({ change: 'placed', object: 'placement', name, detail: `on ${diagram.name} at ${placement.x}, ${placement.y}` });
      else if (was.x !== placement.x || was.y !== placement.y) items.push({ change: 'moved', object: 'placement', name, detail: `on ${diagram.name} to ${placement.x}, ${placement.y}` });
    }
  }
  return items;
}

function describeColumn(column: ColumnDraft): string {
  const params = Object.values(column.params);
  const type = `${column.typeId ?? '?'}${params.length ? `(${params.map(value => Array.isArray(value) ? value.join('|') : value).join(',')})` : ''}`;
  return `${column.name} ${type}${column.primaryKey ? ' PK' : ''}${column.notNull ? ' NOT NULL' : ''}`;
}

function foreignKeyItem(change: ModelChangeItem['change'], document: ModelDocument, schemaName: string, definition: TableDraft,
  key: TableDraft['foreignKeys'][number]): ModelChangeItem {
  const names = new Map(definition.columns.map(column => [column.id, column.name]));
  const parent = referencedTable(document, key, schemaName);
  const target = `${parent?.schema.name ?? key.referencedSchema ?? schemaName}.${key.referencedTable}`;
  return { change, object: 'foreign key', name: `${schemaName}.${definition.name}`,
    detail: `${key.name} (${key.columns.map(pair => names.get(pair.columnId) ?? '?').join(', ')}) → ${target} (${key.columns.map(pair => pair.referencedColumn).join(', ')})` };
}

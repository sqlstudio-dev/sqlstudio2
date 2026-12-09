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
  ColumnItem, ForeignKeyItem, IndexItem, MetadataFailure, MetadataKind, MetadataOwner, RoutineItem, TableItem, TriggerItem, ViewItem,
} from '../models/metadata';
import type { SchemaIconKind } from '../components/schema/SchemaIcon';
import { mysqlDialect, type SqlDialect } from '../sql/dialects';
import type { DropTarget } from '../sql/identifiers';
import type { MetadataEntry } from './SchemaMetadataStore';

export type SchemaCollection = 'tables' | 'views' | 'procedures' | 'functions';
export type TableChild = 'columns' | 'indexes' | 'foreignKeys' | 'triggers';

/** What a tree row stands for. Names are kept raw; quoting happens only when SQL is built. */
export type SchemaNode =
  | { type: 'schema'; schema: string }
  | { type: 'collection'; schema: string; collection: SchemaCollection }
  | { type: 'table'; schema: string; name: string; item: TableItem }
  | { type: 'view'; schema: string; name: string; item: ViewItem }
  | { type: 'procedure' | 'function'; schema: string; name: string; item: RoutineItem }
  | { type: 'tableCollection'; schema: string; table: string; owner: 'table' | 'view'; collection: TableChild }
  | { type: 'column'; schema: string; table: string; item: ColumnItem; /** A view's column, which cannot be altered or dropped. */ inView?: boolean }
  | { type: 'index'; schema: string; table: string; item: IndexItem }
  | { type: 'foreignKey'; schema: string; table: string; item: ForeignKeyItem }
  | { type: 'trigger'; schema: string; table: string; item: TriggerItem }
  | { type: 'status'; status: 'loading' | 'empty' | 'error' | 'more' | 'loadingMore'; kind: MetadataKind; owner: MetadataOwner; reason?: MetadataFailure; message: string };

export interface SchemaRow {
  key: string;
  node: SchemaNode;
  level: number;
  /** Position among siblings, for aria-setsize / aria-posinset. */
  position: number; siblings: number;
  label: string;
  detail?: string;
  icon: SchemaIconKind | 'status';
  expandable: boolean;
  expanded: boolean;
  parentKey: string | null;
}

export const collectionLabels: Record<SchemaCollection | TableChild, string> = {
  tables: 'Tables', views: 'Views', procedures: 'Stored Procedures', functions: 'Functions',
  columns: 'Columns', indexes: 'Indexes', foreignKeys: 'Foreign Keys', triggers: 'Triggers',
};
const SCHEMA_COLLECTIONS: SchemaCollection[] = ['tables', 'views', 'procedures', 'functions'];
const TABLE_CHILDREN: TableChild[] = ['columns', 'indexes', 'foreignKeys', 'triggers'];
const VIEW_CHILDREN: TableChild[] = ['columns'];

/** Stable, unambiguous key of a tree path; any character may occur in names. */
export const pathKey = (...path: string[]) => JSON.stringify(path);

type Get = <K extends MetadataKind>(kind: K, owner?: MetadataOwner) => MetadataEntry<K>;

export interface TreeInput {
  get: Get;
  expanded: ReadonlySet<string>;
  /** Case-insensitive name filter over schemas and objects already loaded; empty shows everything. */
  filter: string;
  defaultSchema: string | null;
}

/** Where a node's children come from: a metadata level, or a fixed list of collections. */
export function childSource(node: SchemaNode): { kind: MetadataKind; owner: MetadataOwner } | null {
  switch (node.type) {
    case 'collection': return { kind: node.collection, owner: { schema: node.schema } };
    case 'tableCollection': return { kind: node.collection, owner: { schema: node.schema, table: node.table } };
    default: return null;
  }
}

const isExpandable = (node: SchemaNode) => ['schema', 'collection', 'table', 'view', 'tableCollection'].includes(node.type);

function objectNode(collection: SchemaCollection, schema: string, item: TableItem | ViewItem | RoutineItem): SchemaNode {
  switch (collection) {
    case 'tables': return { type: 'table', schema, name: item.name, item };
    case 'views': return { type: 'view', schema, name: item.name, item };
    case 'procedures': return { type: 'procedure', schema, name: item.name, item };
    case 'functions': return { type: 'function', schema, name: item.name, item };
  }
}

function tableChildNode(collection: TableChild, schema: string, table: string, inView: boolean, item: ColumnItem | IndexItem | ForeignKeyItem | TriggerItem): SchemaNode {
  switch (collection) {
    case 'columns': return { type: 'column', schema, table, item: item as ColumnItem, ...(inView ? { inView } : {}) };
    case 'indexes': return { type: 'index', schema, table, item: item as IndexItem };
    case 'foreignKeys': return { type: 'foreignKey', schema, table, item: item as ForeignKeyItem };
    case 'triggers': return { type: 'trigger', schema, table, item: item as TriggerItem };
  }
}

function describe(node: SchemaNode, defaultSchema: string | null): Pick<SchemaRow, 'label' | 'detail' | 'icon'> {
  switch (node.type) {
    case 'schema': return { label: node.schema, detail: node.schema === defaultSchema ? 'default' : undefined, icon: 'schema' };
    case 'collection': case 'tableCollection': return { label: collectionLabels[node.collection], icon: 'collection' };
    case 'table': return { label: node.name, icon: 'table' };
    case 'view': return { label: node.name, icon: 'view' };
    case 'procedure': return { label: node.name, icon: 'procedure' };
    case 'function': return { label: node.name, detail: node.item.returns ?? undefined, icon: 'function' };
    case 'column': return { label: node.item.name, detail: node.item.type, icon: node.item.columnKey === 'PRI' ? 'primary-key-column' : 'column' };
    case 'index': return { label: node.item.name, detail: node.item.columns.join(', '), icon: node.item.primary ? 'primary-key' : 'index' };
    case 'foreignKey': return { label: node.item.name, detail: `→ ${node.item.referencedTable}`, icon: 'foreign-key' };
    case 'trigger': return { label: node.item.name, detail: `${node.item.timing} ${node.item.event}`, icon: 'trigger' };
    case 'status': return { label: node.message, icon: 'status' };
  }
}

const NO_ITEMS: Record<MetadataKind, string> = {
  schemas: 'No schemas', tables: 'No tables', views: 'No views', procedures: 'No stored procedures', functions: 'No functions',
  columns: 'No columns', indexes: 'No indexes', foreignKeys: 'No foreign keys', triggers: 'No triggers',
};

/** Status rows for a level that is loading, failed, empty, or has more items to load. */
function statusRows(entry: MetadataEntry, kind: MetadataKind, owner: MetadataOwner, shown: number, filtering: boolean): SchemaNode[] {
  const status = (value: Extract<SchemaNode, { type: 'status' }>['status'], message: string, reason?: MetadataFailure): SchemaNode =>
    ({ type: 'status', status: value, kind, owner, message, ...(reason ? { reason } : {}) });
  switch (entry.status) {
    case 'idle': case 'loading': return [status('loading', 'Loading…')];
    case 'error': return [status('error', entry.message, entry.reason)];
    case 'ready': {
      const rows: SchemaNode[] = [];
      if (!shown) rows.push(status('empty', filtering && entry.items.length ? 'No matches' : NO_ITEMS[kind]));
      if (entry.loadingMore) rows.push(status('loadingMore', 'Loading more…'));
      else if (entry.hasMore) rows.push(status('more', 'Load more…'));
      return rows;
    }
  }
}

const matches = (name: string, filter: string) => !filter || name.toLowerCase().includes(filter);

/** The rows currently visible, depth first, with what assistive technology needs to describe the tree. */
export function buildRows({ get, expanded, filter: rawFilter, defaultSchema }: TreeInput): SchemaRow[] {
  const filter = rawFilter.trim().toLowerCase();
  const rows: SchemaRow[] = [];

  const add = (path: string[], nodes: SchemaNode[], level: number, parentKey: string | null) => {
    nodes.forEach((node, index) => {
      const key = node.type === 'status' ? pathKey(...path, '#', node.status) : pathKey(...path, ...segment(node));
      const expandable = isExpandable(node);
      const open = expandable && expanded.has(key);
      rows.push({ key, node, level, position: index + 1, siblings: nodes.length, expandable, expanded: open, parentKey, ...describe(node, defaultSchema) });
      if (open) add(JSON.parse(key) as string[], childrenOf(node), level + 1, key);
    });
  };

  const childrenOf = (node: SchemaNode): SchemaNode[] => {
    if (node.type === 'schema') return SCHEMA_COLLECTIONS.map((collection) => ({ type: 'collection', schema: node.schema, collection }));
    if (node.type === 'table' || node.type === 'view') {
      return (node.type === 'table' ? TABLE_CHILDREN : VIEW_CHILDREN)
        .map((collection) => ({ type: 'tableCollection', schema: node.schema, table: node.name, owner: node.type, collection }));
    }
    const source = childSource(node);
    if (!source) return [];
    const entry = get(source.kind, source.owner);
    const items = entry.status === 'ready' || entry.status === 'error' ? entry.items : [];
    // A schema whose name matches shows all its objects; otherwise objects are filtered by their own names.
    const schemaMatches = node.type === 'collection' && matches(node.schema, filter);
    const filterChildren = node.type === 'collection' && !schemaMatches ? filter : '';
    const shown: SchemaNode[] = node.type === 'collection'
      ? (items as (TableItem | ViewItem | RoutineItem)[]).filter((item) => matches(item.name, filterChildren)).map((item) => objectNode(node.collection, node.schema, item))
      : node.type === 'tableCollection'
        ? (items as (ColumnItem | IndexItem | ForeignKeyItem | TriggerItem)[]).map((item) => tableChildNode(node.collection, node.schema, node.table, node.owner === 'view', item))
        : [];
    return [...shown, ...statusRows(entry, source.kind, source.owner, shown.length, Boolean(filterChildren))];
  };

  const schemas = get('schemas');
  const schemaItems = schemas.status === 'ready' || schemas.status === 'error' ? schemas.items : [];
  // A schema stays visible while filtering when its name matches or one of its loaded objects does.
  const visible = schemaItems.filter((item) => matches(item.name, filter) || SCHEMA_COLLECTIONS.some((collection) => {
    const entry = get(collection, { schema: item.name });
    return entry.status === 'ready' && entry.items.some((object) => matches(object.name, filter));
  }));
  const top: SchemaNode[] = visible.map((item) => ({ type: 'schema', schema: item.name }));
  add([], [...top, ...statusRows(schemas, 'schemas', {}, top.length, Boolean(filter))], 1, null);
  return rows;
}

function segment(node: SchemaNode): string[] {
  switch (node.type) {
    case 'schema': return ['s', node.schema];
    case 'collection': return ['c', node.collection];
    case 'table': case 'view': case 'procedure': case 'function': return ['o', node.name];
    case 'tableCollection': return ['t', node.collection];
    case 'column': case 'index': case 'foreignKey': case 'trigger': return ['i', node.item.name];
    case 'status': return ['#', node.status];
  }
}

// --- context menus ----------------------------------------------------------------------------------------------

export type SchemaAction =
  | 'set-default' | 'refresh' | 'copy-name' | 'copy-qualified' | 'create-table' | 'create-view' | 'create-procedure' | 'create-function'
  | 'table-export' | 'select-rows' | 'select-all' | 'edit-data' | 'show-ddl' | 'copy-select' | 'insert-name' | 'column-details'
  | 'show-definition' | 'insert-template' | 'alter-table' | 'alter-column' | 'drop' | 'show-create' | 'copy-ddl' | 'rename-table';

export interface MenuEntry { action: SchemaAction; label: string; disabled?: string; separatorBefore?: boolean }

/** What Drop removes for a node, or null when the node cannot be dropped. */
export function dropTargetFor(node: SchemaNode): DropTarget | null {
  switch (node.type) {
    case 'schema': return { kind: 'schema', schema: node.schema };
    case 'table': case 'view': case 'procedure': case 'function': return { kind: node.type, schema: node.schema, name: node.name };
    case 'trigger': return { kind: 'trigger', schema: node.schema, name: node.item.name };
    case 'column': return node.inView ? null : { kind: 'column', schema: node.schema, table: node.table, name: node.item.name };
    case 'foreignKey': return { kind: 'foreignKey', schema: node.schema, table: node.table, name: node.item.name };
    case 'index': return { kind: 'index', schema: node.schema, table: node.table, name: node.item.name, primary: node.item.primary,
      ...(node.item.constraint ? { constraint: true } : {}) };
    default: return null;
  }
}

/** The cached metadata a Drop makes stale. */
export function dropScope(target: DropTarget): MetadataOwner & { kind?: MetadataKind } {
  switch (target.kind) {
    case 'schema': return {};
    case 'table': return { schema: target.schema, kind: 'tables' };
    case 'view': return { schema: target.schema, kind: 'views' };
    case 'procedure': return { schema: target.schema, kind: 'procedures' };
    case 'function': return { schema: target.schema, kind: 'functions' };
    // Triggers are listed under their table, which only the server knows; reload the schema's levels.
    case 'trigger': return { schema: target.schema };
    case 'column': case 'index': case 'foreignKey': return { schema: target.schema, table: target.table };
  }
}

export const DROP_LABELS: Record<DropTarget['kind'], string> = {
  schema: 'Schema', table: 'Table', view: 'View', procedure: 'Procedure', function: 'Function', trigger: 'Trigger',
  column: 'Column', index: 'Index', foreignKey: 'Foreign Key',
};

/** The context menu of a node, scoped by its type. `disabled` explains why an entry cannot be used. */
export interface MenuOptions {
  previewLimit: number; isDefaultSchema: boolean; busy: boolean; dialect?: SqlDialect;
  /** The plugin has a table designer: tables are altered in it, and their DDL and renames come from the plugin. */
  designer?: boolean;
  tableExport?: boolean;
}

export function menuFor(node: SchemaNode, options: MenuOptions): MenuEntry[] {
  const busy = options.busy ? 'A query is running in this tab.' : undefined;
  if (options.dialect?.id === 'influxsql' || options.dialect?.id === 'oracle') {
    const browseActions = ['refresh', 'select-rows', 'select-all', 'copy-select', 'copy-name', 'copy-qualified', 'insert-name', 'column-details'];
    return entriesForNode(node, options, busy).filter(entry => browseActions.includes(entry.action));
  }
  const target = dropTargetFor(node);
  const drop: MenuEntry[] = target ? [{ action: 'drop', label: `Drop ${DROP_LABELS[target.kind]}…`, disabled: busy, separatorBefore: true }] : [];
  const wizard: MenuEntry[] = node.type === 'table' && options.tableExport
    ? [{ action: 'table-export', label: 'Table Data Export Wizard…', disabled: busy }] : [];
  return [...entriesFor(node, options, busy), ...wizard, ...drop];
}

function entriesFor(node: SchemaNode, options: MenuOptions, busy: string | undefined): MenuEntry[] {
  const dialect = options.dialect ?? mysqlDialect;
  // Entries whose SQL the dialect cannot write are left out rather than shown and failing.
  const expressible = (entry: MenuEntry) =>
    (entry.action !== 'set-default' || dialect.useSchema !== null)
    && (entry.action !== 'show-ddl' || (node.type !== 'table' && node.type !== 'view') || dialect.definition(node.type, 's', 'n') !== null);
  return entriesForNode(node, options, busy).filter(expressible);
}

function entriesForNode(node: SchemaNode, options: MenuOptions, busy: string | undefined): MenuEntry[] {
  switch (node.type) {
    case 'schema': return [
      { action: 'set-default', label: 'Set as Default Schema', disabled: options.isDefaultSchema ? 'Already the default schema.' : busy },
      { action: 'refresh', label: 'Refresh' },
      { action: 'copy-name', label: 'Copy Name', separatorBefore: true }, { action: 'copy-qualified', label: 'Copy Qualified Name' },
      { action: 'create-table', label: 'Create Table…', separatorBefore: true }, { action: 'create-view', label: 'Create View…' },
      { action: 'create-procedure', label: 'Create Procedure…' }, { action: 'create-function', label: 'Create Function…' },
    ];
    case 'collection': return [
      { action: 'refresh', label: 'Refresh' },
      { action: `create-${({ tables: 'table', views: 'view', procedures: 'procedure', functions: 'function' } as const)[node.collection]}`,
        label: `Create ${({ tables: 'Table', views: 'View', procedures: 'Procedure', functions: 'Function' } as const)[node.collection]}…`, separatorBefore: true },
    ];
    case 'tableCollection': return [{ action: 'refresh', label: 'Refresh' }];
    case 'table': case 'view': return [
      { action: 'select-rows', label: `Select Rows (LIMIT ${options.previewLimit})`, disabled: busy },
      { action: 'select-all', label: 'Select All Rows', disabled: busy },
      { action: 'edit-data', label: 'View/Edit Data', disabled: 'Editing table data is not available yet.' },
      ...(node.type === 'table' && options.designer ? [
        { action: 'alter-table', label: 'Alter Table…', disabled: busy, separatorBefore: true },
        { action: 'show-create', label: 'Show Create Statement', disabled: busy },
        { action: 'copy-ddl', label: 'Copy DDL', disabled: busy },
        { action: 'rename-table', label: 'Rename Table…', disabled: busy },
      ] as const : [
        { action: 'show-ddl', label: 'Show DDL', disabled: busy, separatorBefore: true } as const,
        ...(node.type === 'table' ? [{ action: 'alter-table', label: 'Alter Table…' } as const] : []),
      ]),
      { action: 'copy-select', label: 'Copy SELECT Statement', separatorBefore: true },
      { action: 'copy-name', label: 'Copy Name' }, { action: 'copy-qualified', label: 'Copy Qualified Name' },
      { action: 'insert-name', label: 'Insert Name into Editor' },
      { action: 'refresh', label: 'Refresh', separatorBefore: true },
    ];
    case 'column': return [
      { action: 'copy-name', label: 'Copy Name' }, { action: 'copy-qualified', label: 'Copy Qualified Name' },
      { action: 'insert-name', label: 'Insert Column Name into Editor' },
      { action: 'column-details', label: 'Show Column Details', separatorBefore: true },
      ...(node.inView ? [] : [{ action: 'alter-column', label: 'Alter Column…' } as const]),
    ];
    case 'procedure': case 'function': return [
      { action: 'show-definition', label: 'Show Definition', disabled: busy },
      { action: 'copy-name', label: 'Copy Name', separatorBefore: true }, { action: 'copy-qualified', label: 'Copy Qualified Name' },
      { action: 'insert-template', label: node.type === 'procedure' ? 'Insert CALL Template' : 'Insert SELECT Template' },
    ];
    case 'trigger': return [
      { action: 'show-definition', label: 'Show Definition', disabled: busy },
      { action: 'copy-name', label: 'Copy Name', separatorBefore: true },
    ];
    case 'index': case 'foreignKey': return [{ action: 'copy-name', label: 'Copy Name' }];
    case 'status': return [];
  }
}

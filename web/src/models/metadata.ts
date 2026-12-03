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

/** Levels of the schema tree served by POST /api/sessions/{id}/metadata. */
export type MetadataKind = 'schemas' | 'tables' | 'views' | 'procedures' | 'functions' | 'columns' | 'indexes' | 'foreignKeys' | 'triggers';
export type MetadataFailure = 'unauthorized' | 'disconnected' | 'busy' | 'unsupported' | 'failed';

export interface SchemaItem { name: string; charset?: string | null; collation?: string | null }
export interface TableItem { name: string; engine?: string | null; estimatedRows?: number | null; comment?: string | null }
export interface ViewItem { name: string; comment?: string | null }
export interface RoutineItem { name: string; returns?: string | null; comment?: string | null }
export interface ColumnItem {
  name: string; type: string; nullable: 'YES' | 'NO'; columnKey: string; defaultValue: string | null; extra: string; comment: string;
}
export interface IndexItem {
  name: string; indexType: string; unique: boolean; primary: boolean; columns: string[];
  /** A UNIQUE constraint (dropped as a constraint) rather than a standalone unique index. */
  constraint?: boolean;
}
export interface ForeignKeyItem {
  name: string; columns: string[]; referencedSchema: string; referencedTable: string; referencedColumns: string[]; onUpdate: string; onDelete: string;
}
export interface TriggerItem { name: string; timing: string; event: string }

export interface MetadataItems {
  schemas: SchemaItem; tables: TableItem; views: ViewItem; procedures: RoutineItem; functions: RoutineItem;
  columns: ColumnItem; indexes: IndexItem; foreignKeys: ForeignKeyItem; triggers: TriggerItem;
}

/** Where a level hangs in the tree: schemas need nothing, schema collections a schema, table children a table too. */
export interface MetadataOwner { schema?: string; table?: string }
export interface MetadataRequestBody extends MetadataOwner { kind: MetadataKind; filter?: string; offset?: number; limit?: number }
export type MetadataResponse<K extends MetadataKind = MetadataKind> =
  | { type: 'metadata'; items: MetadataItems[K][]; hasMore: boolean }
  | { type: 'error'; error: { reason: MetadataFailure; message: string } };

export const TABLE_CHILD_KINDS = ['columns', 'indexes', 'foreignKeys', 'triggers'] as const satisfies readonly MetadataKind[];
export const SCHEMA_COLLECTION_KINDS = ['tables', 'views', 'procedures', 'functions'] as const satisfies readonly MetadataKind[];

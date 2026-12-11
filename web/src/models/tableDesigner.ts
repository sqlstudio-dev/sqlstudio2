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

/**
 * The table designer contract as the backend serves it (POST /api/sessions/{id}/table-designer/…). Every type, attribute,
 * option and section comes from the connection's plugin; the editor renders them without knowing any dialect.
 */

export type ParameterKind = 'integer' | 'string' | 'enum-list' | 'choice';
export type ParamValue = number | string | string[];
export type AttributeKind = 'flag' | 'integer' | 'choice' | 'text' | 'column';
export type AttributeValue = boolean | number | string;
/** Facts a plugin read from the server (constraint names …); carried back unchanged. */
export type Origin = Record<string, unknown>;

export interface TypeParameterDescriptor {
  id: string; label: string; kind: ParameterKind; required: boolean; min: number | null; max: number | null;
  defaultValue: ParamValue | null;
  /** `choice`: the allowed values. `integer`: keywords accepted instead of a number, such as MAX. */
  choices: string[];
  maxItems: number | null; maxLength: number | null;
}

export interface DataTypeDescriptor {
  id: string; sqlName: string; category: string; parameters: TypeParameterDescriptor[];
  /** Ids of the column attributes that apply to this type. */
  supportedAttributes: string[];
  aliases: string[]; deprecated: boolean; description: string;
  /** Shown in the picker; differs from sqlName for alias types. Older backends omit it. */
  displayName?: string;
  /** The first server version with the type (informational; unavailable types are not declared). */
  minVersion?: string | null;
  /** Restrictions that still apply, e.g. "Cannot be a key column." */
  availability?: string | null;
}

export interface AttributeDescriptor {
  id: string; label: string; kind: AttributeKind;
  /** A flag with a short heading gets its own grid column (UN, AI, ID …); everything else is edited in the details. */
  short: string | null;
  description: string; defaultValue: AttributeValue | null; choices: string[]; min: number | null; max: number | null;
  pattern: string | null; requires: string | null; deprecated: boolean;
  /** `choice`: the choices depend on this other attribute or option (collations of a character set) … */
  filterBy?: string | null;
  /** … as listed here, by that value. */
  choiceGroups?: Record<string, string[]>;
}

export interface ComputedSupport { label: string; short: string; persistedLabel: string; typeRequired: boolean; description: string }

export interface IndexTypeDescriptor {
  id: string; label: string; unique: boolean; descending: boolean; prefixLength: boolean; includedColumns: boolean; filter: boolean; description: string;
}
export interface IndexSupport { types: IndexTypeDescriptor[]; defaultType: string; comments: boolean; uniqueConstraints: boolean; maxColumns: number }
export interface ForeignKeySupport { onDelete: string[]; onUpdate: string[]; defaultAction: string; crossSchema: boolean }
export interface TriggerSupport { timings: string[]; events: string[]; multipleEvents: boolean; bodyTemplate: string; description: string }
export interface PartitionStrategyDescriptor {
  id: string; label: string; input: 'expression' | 'columns' | 'column'; definitions: 'range' | 'list' | 'count' | 'boundaries';
  description: string; settings: AttributeDescriptor[]; valuesHint: string;
}
export interface PartitioningSupport { strategies: PartitionStrategyDescriptor[]; alter: boolean; maxPartitions: number }

export type DesignerSection = 'columns' | 'indexes' | 'foreignKeys' | 'triggers' | 'partitioning' | 'options';

export interface TableDesignerCapabilities {
  dialect: string; serverVersion: string;
  dataTypes: DataTypeDescriptor[]; defaultType: string;
  columnAttributes: AttributeDescriptor[]; tableOptions: AttributeDescriptor[];
  computed: ComputedSupport | null;
  expressionDefaults: boolean; columnComments: boolean; tableComments: boolean;
  maxIdentifierLength: number; maxColumnComment: number; maxTableComment: number; maxColumns: number;
  caseInsensitiveNames: boolean;
  /** Server catalogs that could not be read (often for lack of privileges); names are then typed by hand. */
  warnings: string[];
  /** The designer sections this server supports, in order. Older backends omit the fields below. */
  sections?: DesignerSection[];
  indexes?: IndexSupport | null;
  foreignKeys?: ForeignKeySupport | null;
  triggers?: TriggerSupport | null;
  partitioning?: PartitioningSupport | null;
  /** Existing tables can be altered. */
  alter?: boolean;
  /** Existing columns can change position. */
  columnReorder?: boolean;
}

export type DefaultKind = 'none' | 'null' | 'literal' | 'expression';
/** No default, SQL NULL, a literal the plugin escapes, or an SQL expression written as given. */
export interface DefaultValue { kind: DefaultKind; value: string }

export interface ColumnDraft {
  /** Stable for the column's life; never derived from its name or position. */
  id: string;
  name: string;
  typeId: string | null;
  params: Record<string, ParamValue>;
  primaryKey: boolean; notNull: boolean;
  /** Older drafts only: a one-column unique index. The editor keeps unique indexes in `indexes`. */
  unique: boolean;
  default: DefaultValue;
  comment: string;
  attributes: Record<string, AttributeValue>;
  computed: { expression: string; persisted: boolean } | null;
  origin?: Origin;
}

export interface IndexColumn { columnId: string; descending: boolean; length: number | null }
export interface IndexDraft {
  id: string; name: string; typeId: string; columns: IndexColumn[]; unique: boolean;
  /** A UNIQUE constraint, where the server distinguishes it from a unique index. */
  constraint: boolean;
  included: string[]; filter: string; comment: string; origin?: Origin;
}
export interface ForeignKeyColumn { columnId: string; referencedColumn: string }
export interface ForeignKeyDraft {
  id: string; name: string; referencedSchema: string; referencedTable: string; columns: ForeignKeyColumn[];
  onDelete: string; onUpdate: string; origin?: Origin;
}
export interface TriggerDraft { id: string; name: string; timing: string; events: string[]; body: string; origin?: Origin }
export interface PartitionDefinition { id: string; name: string; values: string }
export interface PartitioningDraft {
  strategy: string; expression: string; columns: string[]; count: number | null; partitions: PartitionDefinition[];
  settings: Record<string, AttributeValue>;
}

export interface TableDraft {
  schema: string; name: string; comment: string;
  options: Record<string, AttributeValue>;
  columns: ColumnDraft[];
  indexes: IndexDraft[];
  foreignKeys: ForeignKeyDraft[];
  triggers: TriggerDraft[];
  partitioning: PartitioningDraft | null;
  origin?: Origin;
}

/** A problem in the draft. `path` names the field: `name`, `options.engine`, `columns.<id>.params.length`, `indexes.<id>.columns` … */
export interface DesignIssue { path: string; message: string }
/** A consequence to accept before applying: `danger` loses data, `caution` may fail or take long. */
export interface ChangeWarning { severity: 'danger' | 'caution'; message: string }

export type DesignerFailure = 'unauthorized' | 'disconnected' | 'busy' | 'unsupported' | 'failed' | 'missing';
export type DesignerError = { type: 'error'; error: { reason: DesignerFailure; message: string } };
export type CapabilitiesResponse = { type: 'capabilities'; capabilities: TableDesignerCapabilities } | DesignerError;
export type PlanResponse = {
  type: 'plan'; issues: DesignIssue[]; statements: string[];
  /** Older backends omit these. */
  warnings?: ChangeWarning[]; script?: string;
} | DesignerError;
export type DefinitionResponse = { type: 'definition'; definition: TableDraft } | DesignerError;
export type DdlResponse = { type: 'ddl'; script: string } | DesignerError;

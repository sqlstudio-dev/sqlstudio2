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

import type { TableDraft } from './tableDesigner';

/** What a migration does: create objects, copy rows, both, or only write a SQL script. */
export type MigrationMode = 'schema-and-data' | 'schema-only' | 'data-only' | 'sql-export';
export type EndpointRole = 'source' | 'target';

export const STEP_IDS = [
  'overview', 'source', 'target', 'fetch-schemas', 'schema-selection', 'reverse-engineer',
  'source-objects', 'migration', 'manual-editing', 'target-options', 'create-schemas', 'create-results',
  'transfer-setup', 'bulk-transfer', 'report',
] as const;
export type StepId = typeof STEP_IDS[number];

/** Persisted outcome of a step; `active`, `running` and `skipped` are derived when the wizard is shown. */
export type StoredStepStatus = 'pending' | 'completed' | 'warning' | 'failed' | 'invalidated';

export interface ProbeCheck { id: string; label: string; status: 'granted' | 'missing' | 'unknown'; required: boolean; detail: string }

/** A server as the migration probe saw it (POST /api/migrations/probe). No credentials. */
export interface ServerProbe {
  engine: string; engineName: string; product: string; version: string; versionNumbers: number[]; edition: string | null;
  dialect: string;
  capabilities: {
    schemaBrowser: boolean; tableDefinitions: boolean; queryCancellation: boolean; transactionalDdl: boolean;
    caseInsensitiveNames: boolean; maxIdentifierLength: number;
  };
  identity: { instance: string; database?: string | null; user?: string; [key: string]: unknown };
  settings: Record<string, string | number | null>;
  checks: ProbeCheck[];
  notes: string[];
  warnings: string[];
}

/** A source or target: a saved connection reference and what its server reported when it was last tested. */
export interface Endpoint {
  connectionId: string; connectionName: string; engine: string; host: string; port: number; database: string; username: string;
  probe: ServerProbe | null; testedAt: string | null;
}

export interface SchemaListing { name: string; system: boolean; charset?: string; collation?: string }
export interface SchemaCatalog { engine: string; catalog: string | null; schemas: SchemaListing[] }
export interface SchemaListResult { source: SchemaCatalog; target?: SchemaCatalog }

/** How SQL Server database.schema names become MySQL database names. */
export type NamespaceStrategy = 'schema' | 'catalog-schema' | 'catalog';
export interface SchemaMapping { source: string; target: string; selected: boolean; targetEdited: boolean }

export type ObjectStatus = 'ok' | 'warning' | 'failed';
export interface CheckConstraint { name: string; expression: string; enabled: boolean }
export interface IntrospectedTable {
  name: string; estimatedRows: number | null; comment: string; status: ObjectStatus; error?: string; notes?: string[];
  definition?: TableDraft; checks?: CheckConstraint[];
}
export interface IntrospectedModule {
  name: string; kind: 'view' | 'procedure' | 'function'; comment: string; returns?: string; status: ObjectStatus; error?: string;
  notes?: string[]; definition?: string | null;
}
export interface IntrospectedSequence {
  name: string; dataType: string; start: string; increment: string; minimum: string; maximum: string; cycle: boolean;
}
export interface IntrospectedSchema {
  name: string; tables: IntrospectedTable[]; views: IntrospectedModule[]; routines: IntrospectedModule[]; sequences: IntrospectedSequence[];
}
export interface IntrospectionResult { engine: string; catalog: string | null; product: string; version: string; schemas: IntrospectedSchema[]; notes: string[] }

export type JobState = 'running' | 'cancelling' | 'cancelled' | 'completed' | 'completed-with-warnings' | 'failed';
export const FINAL_JOB_STATES: readonly JobState[] = ['cancelled', 'completed', 'completed-with-warnings', 'failed'];
export interface JobLogEntry { at: string; level: 'info' | 'warning' | 'error'; message: string }
export interface JobStatus<R = unknown> {
  id: string; kind: string; key: string; status: JobState; createdAt: string; finishedAt: string | null; elapsedMs: number;
  progress: { completed: number; total: number | null; current: string | null };
  warnings: number; errors: number; log: JobLogEntry[]; error: string | null; result?: R | null;
}
export type JobKind = 'list-schemas' | 'introspect';
export type JobRequest =
  | { kind: 'list-schemas'; key: string; sourceSessionId: string; targetSessionId: string | null }
  | { kind: 'introspect'; key: string; sourceSessionId: string; schemas: string[] };

/** A backend job the project started, kept so a reopened project can reconcile with it. */
export interface JobReference { id: string; key: string; startedAt: string; revisions: Revisions }

/** Revisions that make results comparable: a result is current only when it was made from the same revisions. */
export interface Revisions { source: number; target: number; selection: number }

export interface SchemaListSnapshot { source: number; target: number; fetchedAt: string; result: SchemaListResult; status: 'completed' | 'completed-with-warnings' }
export interface IntrospectionSnapshot {
  source: number; selection: number; fetchedAt: string; result: IntrospectionResult; status: 'completed' | 'completed-with-warnings';
}

/** One run of target creation or data transfer; written by later wizard phases, listed in the Migration history. */
export interface ExecutionRecord { id: string; kind: string; status: string; startedAt: string; finishedAt: string | null }

export interface MigrationProjectInfo { id: string; name: string; createdAt: string; modifiedAt: string; revision: number }

/** The persisted project (version 1). Credentials, sessions and live actors are never part of it. */
export interface MigrationProjectDocument {
  format: 'endless.migration'; version: 1; project: MigrationProjectInfo;
  mode: MigrationMode;
  currentStep: StepId;
  steps: Partial<Record<StepId, StoredStepStatus>>;
  source: Endpoint | null;
  target: Endpoint | null;
  revisions: Revisions;
  schemaList: SchemaListSnapshot | null;
  namespaceStrategy: NamespaceStrategy;
  schemaMappings: SchemaMapping[];
  introspection: IntrospectionSnapshot | null;
  /** Keys of source objects left out of the migration (see `objectKey`). Everything else read is included. */
  excludedObjects: string[];
  jobs: { fetchSchemas?: JobReference; reverseEngineer?: JobReference };
  executions: ExecutionRecord[];
}

export interface MigrationProjectSummary {
  id: string; name: string; createdAt?: string; modifiedAt?: string; openedAt?: string | null; revision?: number;
  mode?: MigrationMode | null; currentStep?: StepId | null;
  source?: { name: string | null; engine: string | null } | null; target?: { name: string | null; engine: string | null } | null;
  executionCount?: number; error?: { reason: string; message: string };
}
export interface MigrationHomeData { directory: string; projects: MigrationProjectSummary[]; engines: { id: string; name: string; available: boolean }[] }
export interface ExecutionHistoryRecord extends ExecutionRecord { projectId: string; projectName: string }

export type ProbeResponse = { type: 'probe'; probe: ServerProbe } | { type: 'error'; error: { reason: string; message: string } };

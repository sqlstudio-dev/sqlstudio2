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
export interface Revisions {
  source: number; target: number; selection: number;
  /** Manual edits made in Manual Editing. */
  overrides: number;
}

export interface SchemaListSnapshot { source: number; target: number; fetchedAt: string; result: SchemaListResult; status: 'completed' | 'completed-with-warnings' }
export interface IntrospectionSnapshot {
  source: number; selection: number; fetchedAt: string; result: IntrospectionResult; status: 'completed' | 'completed-with-warnings';
}

export type ConversionStatus = 'converted' | 'warning' | 'unsupported' | 'failed' | 'manually-resolved';
export interface ConversionMessage { severity: 'info' | 'warning' | 'error'; message: string; path?: string }
export interface ColumnMapping { id: string; name: string; sourceType: string; targetType: string; lossy: boolean; review: boolean; notes: string[] }
export type ConvertedKind = 'table' | 'view' | 'routine' | 'sequence' | 'trigger';

/** One source object as the target will get it (POST /api/migrations/convert). */
export interface ConvertedObject {
  key: string; kind: ConvertedKind; routineKind: 'view' | 'procedure' | 'function' | null; schema: string; name: string;
  targetSchema: string; targetName: string; status: ConversionStatus; blocking: boolean; excluded: boolean;
  overridden: 'draft' | 'sql' | null; messages: ConversionMessage[]; columns: ColumnMapping[];
  sourceSql: string | null; targetSql: string[]; dependsOn: string[]; draft: TableDraft | null;
  /** Fingerprint of the generated draft; an edited draft records the one it started from. */
  basis: string | null;
}
export interface PlanItem {
  key: string; label: string; statements: string[]; manual?: boolean; note?: string;
  kind?: string; routineKind?: string | null; schema?: string; name?: string; dependsOn?: string[]; constraints?: string[];
}
export interface PlanPhase { id: 'schemas' | 'sequences' | 'tables' | 'foreign-keys' | 'views' | 'routines' | 'triggers'; label: string; items: PlanItem[] }
export interface ConversionResult {
  target: { product: string; version: string; dialect: string; live: boolean };
  objects: ConvertedObject[];
  plan: { phases: PlanPhase[]; script: string; fingerprint: string; blocked: string[]; complete: boolean };
  summary: Partial<Record<ConversionStatus | 'excluded', number>>;
}

/** A manual change to one converted object; kept across regenerations. */
export interface ObjectOverride { draft?: TableDraft; sql?: string; excluded?: boolean; basis?: string | null; editedAt: string }

export interface ConversionSnapshot { inputs: string; convertedAt: string; result: ConversionResult }

/** One run of target creation or data transfer, listed in the Migration history. */
export interface ExecutionRecord {
  id: string; kind: string; status: string; startedAt: string; finishedAt: string | null;
  fingerprint?: string; counts?: Record<string, number>; retryOf?: string | null;
}

export type ExistingPolicy = 'fail' | 'skip' | 'drop';
export type ErrorPolicy = 'stop' | 'continue';
export interface CreationOptions { existing: ExistingPolicy; errors: ErrorPolicy; verify: boolean }

/** The target as checked right before approval (POST /api/migrations/preflight). */
export interface PreflightResult {
  identity: { instance: string; database?: string | null; [key: string]: unknown };
  problems: string[]; checks: ProbeCheck[]; existing: string[]; unknown: string[]; checkedAt: string;
}
export interface PreflightSnapshot { fingerprint: string; result: PreflightResult }

/** The user's approval of one plan with one set of options; any change to either makes it void. */
export interface Approval { fingerprint: string; optionsKey: string; approvedAt: string; drops: string[] }

export type ExecutionStatus = 'running' | 'cancelling' | 'cancelled' | 'partially-applied' | 'completed-with-warnings' | 'completed' | 'failed'
  | 'interrupted';
export const FINAL_EXECUTION_STATUSES: readonly ExecutionStatus[] = ['cancelled', 'partially-applied', 'completed-with-warnings', 'completed',
  'failed', 'interrupted'];
export type ExecutionItemStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'deferred' | 'not-run' | 'uncertain';
export interface StatementResult { index: number; sql: string; status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'uncertain';
  startedAt: string; durationMs?: number | null; error?: string | null }
export interface ExecutionItem {
  id: string; key: string; phase: string; label: string; kind: string; manual: boolean; statements: string[]; status: ExecutionItemStatus;
  results: StatementResult[]; verification: { status: 'passed' | 'failed' | 'unavailable'; detail?: string | null } | null; reason: string | null;
}
/** An execution as its backend journal records it. */
export interface ExecutionState {
  id: string; projectId?: string; fingerprint?: string; status: ExecutionStatus; startedAt?: string; finishedAt?: string | null;
  options?: CreationOptions & { mode: MigrationMode }; error?: string | null; uncertain?: string[]; counts: Record<string, number>;
  items: ExecutionItem[]; verification?: { passed: number; failed: number; unavailable: number } | null; retryOf?: string | null;
  progress?: { completed: number; total: number | null; current: string | null }; log?: JobLogEntry[];
}
export type RowPolicy = 'fail' | 'append' | 'skip' | 'upsert' | 'truncate';
export interface TransferOptions {
  batchRows: number; batchBytes: number; concurrency: number; existingRows: RowPolicy; preserveIdentity: boolean; checksum: boolean; errors: ErrorPolicy;
}
export interface TransferColumn { source: string; target: string; sourceType: string | null; targetType: string | null; identity: boolean }
/** One table's copy as analyzed on both servers (POST /api/migrations/transfer/analyze). */
export interface TransferTablePlan {
  key: string; label: string; source: { schema: string; name: string }; target: { schema: string; name: string }; columns: TransferColumn[];
  keys: string[]; estimatedRows: number | null; targetRows: number | null; dependsOn: string[]; errors: string[]; warnings: string[];
}
export interface TransferAnalysis { inputs: string; analyzedAt: string; fingerprint: string; tables: TransferTablePlan[] }
export interface TransferApproval { fingerprint: string; optionsKey: string; approvedAt: string; truncate: string[] }
export interface TransferCheck { check: 'rows' | 'checksum' | 'identity'; status: 'passed' | 'failed' | 'skipped' | 'unavailable'; detail: string | null }
export interface TransferTableState {
  key: string; label: string; status: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'not-run' | 'interrupted'; rows: number; skipped: number;
  bytes: number; batches: number; estimatedRows: number | null; error: string | null; checks: TransferCheck[]; uncertain: number | null;
  resumedFrom: unknown; readRows?: number; seconds?: number; consistency: string | null;
}
/** A transfer as its backend journal records it. */
export interface TransferState {
  id: string; kind: 'transfer'; status: ExecutionStatus; startedAt?: string; finishedAt?: string | null; error?: string | null; resumeOf?: string | null;
  tables: TransferTableState[]; items: ExecutionItem[]; rows: number; bytes?: number; estimatedRows?: number | null; elapsedMs?: number | null;
  consistency?: { mode: string; scope: string } | null; verification?: { passed: number; failed: number; skipped: number; unavailable: number } | null;
  counts: Record<string, number>; progress?: { completed: number; total: number | null; current: string | null }; log?: JobLogEntry[];
}

/** The execution the project started last; the backend's journal holds its details. */
export interface ExecutionReference { id: string; key: string; fingerprint: string; startedAt: string; status: ExecutionStatus | null; retryOf?: string | null }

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
  /** The conversion of step 08 and the inputs it was made from. */
  conversion: ConversionSnapshot | null;
  /** Manual edits by object key (step 09). */
  overrides: Record<string, ObjectOverride>;
  /** Target creation options (step 10). */
  creation: CreationOptions;
  preflight: PreflightSnapshot | null;
  approval: Approval | null;
  execution: ExecutionReference | null;
  /** Data transfer (steps 13-14). */
  transferOptions: TransferOptions;
  /** Tables left out of the copy, by object key. */
  transferExcluded: string[];
  transferAnalysis: TransferAnalysis | null;
  transferApproval: TransferApproval | null;
  transfer: ExecutionReference | null;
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

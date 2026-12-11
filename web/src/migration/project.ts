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
 * Pure rules of a migration project: reading a stored document, when a step's result is current, schema mapping
 * collisions, object selection and invalidation. The state machine and the screens both use these, so navigation
 * permissions have one definition.
 */

import type { ConvertRequest, DeferredItem, EndpointSpec, ExecuteRequest, StartTransferRequest, TransferTableRequest } from '../api/migrationsApi';
import type {
  CreationOptions, Endpoint, ExecutionItem, TransferOptions, IntrospectedSchema, MigrationMode, MigrationProjectDocument, NamespaceStrategy, ObjectOverride, SchemaMapping, ServerProbe, StepId,
  StoredStepStatus,
} from '../models/migration';
import { STEP_IDS } from '../models/migration';
import { STEPS, stepIndex } from './steps';

const MODES: readonly MigrationMode[] = ['schema-and-data', 'schema-only', 'data-only', 'sql-export'];
const STRATEGIES: readonly NamespaceStrategy[] = ['schema', 'catalog-schema', 'catalog'];
const STORED: readonly StoredStepStatus[] = ['pending', 'completed', 'warning', 'failed', 'invalidated'];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? value as T : fallback;
const count = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;

export class ProjectFormatError extends Error {}

export const DEFAULT_TRANSFER: TransferOptions = {
  batchRows: 1000, batchBytes: 8 * 1024 * 1024, concurrency: 1, existingRows: 'fail', preserveIdentity: true, checksum: false, errors: 'stop',
};
const bounded = (value: unknown, min: number, max: number, fallback: number) =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
function readTransferOptions(value: unknown): TransferOptions {
  if (!isRecord(value)) return DEFAULT_TRANSFER;
  return {
    batchRows: bounded(value.batchRows, 1, 100_000, DEFAULT_TRANSFER.batchRows),
    batchBytes: bounded(value.batchBytes, 64 * 1024, 512 * 1024 * 1024, DEFAULT_TRANSFER.batchBytes),
    concurrency: bounded(value.concurrency, 1, 8, 1),
    existingRows: pick(value.existingRows, ['fail', 'append', 'skip', 'upsert', 'truncate'] as const, 'fail'),
    preserveIdentity: value.preserveIdentity !== false, checksum: value.checksum === true,
    errors: pick(value.errors, ['stop', 'continue'] as const, 'stop'),
  };
}

export const DEFAULT_CREATION: CreationOptions = { existing: 'fail', errors: 'stop', verify: true };
function readCreation(value: unknown): CreationOptions {
  if (!isRecord(value)) return DEFAULT_CREATION;
  return { existing: pick(value.existing, ['fail', 'skip', 'drop'] as const, 'fail'), errors: pick(value.errors, ['stop', 'continue'] as const, 'stop'),
    verify: value.verify !== false };
}

/**
 * A stored project as this version uses it. Fields a newer or older writer left out get their defaults; a document
 * that is not a version 1 migration project is refused rather than guessed at.
 */
export function readProject(data: unknown): MigrationProjectDocument {
  if (!isRecord(data) || data.format !== 'endless.migration') throw new ProjectFormatError('This is not a migration project.');
  if (data.version !== 1) throw new ProjectFormatError(`Migration project version ${String(data.version)} is not supported.`);
  const project = data.project;
  if (!isRecord(project) || typeof project.id !== 'string' || typeof project.name !== 'string') {
    throw new ProjectFormatError('The project has no id or name.');
  }
  const steps: MigrationProjectDocument['steps'] = {};
  if (isRecord(data.steps)) {
    for (const id of STEP_IDS) {
      const status = data.steps[id];
      if (STORED.includes(status as StoredStepStatus)) steps[id] = status as StoredStepStatus;
    }
  }
  const revisions = isRecord(data.revisions) ? data.revisions : {};
  const mappings = Array.isArray(data.schemaMappings) ? data.schemaMappings.filter((item): item is SchemaMapping =>
    isRecord(item) && typeof item.source === 'string' && typeof item.target === 'string') : [];
  return {
    format: 'endless.migration', version: 1,
    project: {
      id: project.id, name: project.name, createdAt: String(project.createdAt ?? ''), modifiedAt: String(project.modifiedAt ?? ''),
      revision: count(project.revision),
    },
    mode: pick(data.mode, MODES, 'schema-and-data'),
    currentStep: pick(data.currentStep, STEP_IDS, 'overview'),
    steps,
    source: isRecord(data.source) ? data.source as unknown as Endpoint : null,
    target: isRecord(data.target) ? data.target as unknown as Endpoint : null,
    revisions: { source: count(revisions.source), target: count(revisions.target), selection: count(revisions.selection),
      overrides: count(revisions.overrides) },
    schemaList: isRecord(data.schemaList) ? data.schemaList as unknown as MigrationProjectDocument['schemaList'] : null,
    namespaceStrategy: pick(data.namespaceStrategy, STRATEGIES, 'schema'),
    schemaMappings: mappings.map((item) => ({ source: item.source, target: item.target, selected: Boolean(item.selected),
      targetEdited: Boolean(item.targetEdited) })),
    introspection: isRecord(data.introspection) ? data.introspection as unknown as MigrationProjectDocument['introspection'] : null,
    excludedObjects: Array.isArray(data.excludedObjects) ? data.excludedObjects.filter((key): key is string => typeof key === 'string') : [],
    conversion: isRecord(data.conversion) && typeof data.conversion.inputs === 'string' && isRecord(data.conversion.result)
      ? data.conversion as unknown as MigrationProjectDocument['conversion'] : null,
    overrides: isRecord(data.overrides) ? Object.fromEntries(Object.entries(data.overrides).filter(([, value]) => isRecord(value))) as
      Record<string, ObjectOverride> : {},
    creation: readCreation(data.creation),
    preflight: isRecord(data.preflight) && typeof data.preflight.fingerprint === 'string' && isRecord(data.preflight.result)
      ? data.preflight as unknown as MigrationProjectDocument['preflight'] : null,
    approval: isRecord(data.approval) && typeof data.approval.fingerprint === 'string' && typeof data.approval.optionsKey === 'string'
      ? { ...data.approval as unknown as NonNullable<MigrationProjectDocument['approval']>,
        drops: Array.isArray(data.approval.drops) ? data.approval.drops.filter((key): key is string => typeof key === 'string') : [] } : null,
    execution: isRecord(data.execution) && typeof data.execution.id === 'string' && typeof data.execution.fingerprint === 'string'
      ? data.execution as unknown as MigrationProjectDocument['execution'] : null,
    transferOptions: readTransferOptions(data.transferOptions),
    transferExcluded: Array.isArray(data.transferExcluded) ? data.transferExcluded.filter((key): key is string => typeof key === 'string') : [],
    transferAnalysis: isRecord(data.transferAnalysis) && typeof data.transferAnalysis.inputs === 'string' && Array.isArray(data.transferAnalysis.tables)
      ? data.transferAnalysis as unknown as MigrationProjectDocument['transferAnalysis'] : null,
    transferApproval: isRecord(data.transferApproval) && typeof data.transferApproval.fingerprint === 'string'
      ? { ...data.transferApproval as unknown as NonNullable<MigrationProjectDocument['transferApproval']>,
        truncate: Array.isArray(data.transferApproval.truncate) ? data.transferApproval.truncate.filter((key): key is string => typeof key === 'string') : [] } : null,
    transfer: isRecord(data.transfer) && typeof data.transfer.id === 'string' ? data.transfer as unknown as MigrationProjectDocument['transfer'] : null,
    jobs: isRecord(data.jobs) ? data.jobs as MigrationProjectDocument['jobs'] : {},
    executions: Array.isArray(data.executions) ? data.executions as MigrationProjectDocument['executions'] : [],
  };
}

// -- endpoints -----------------------------------------------------------------------------------------------------

export const missingRequiredChecks = (probe: ServerProbe | null | undefined) =>
  probe ? probe.checks.filter((check) => check.required && check.status === 'missing') : [];

/** A connection the wizard can use now: tested, with a live session on the same saved connection, and with the required privileges. */
export function endpointReady(endpoint: Endpoint | null, sessionConnectionId: string | null | undefined): boolean {
  return Boolean(endpoint?.probe && sessionConnectionId === endpoint.connectionId && !missingRequiredChecks(endpoint.probe).length);
}

/** Both endpoints run on the same server instance. */
export function sameInstance(source: Endpoint | null, target: Endpoint | null): boolean {
  const a = source?.probe, b = target?.probe;
  return Boolean(a && b && a.engine === b.engine && a.identity.instance.toLowerCase() === b.identity.instance.toLowerCase());
}

/** Both endpoints resolve names in the same namespace: same instance, and on SQL Server also the same database. */
export function sameNamespace(source: Endpoint | null, target: Endpoint | null): boolean {
  if (!sameInstance(source, target)) return false;
  if (source!.probe!.dialect !== 'tsql') return true;
  return String(source!.probe!.identity.database ?? '').toLowerCase() === String(target!.probe!.identity.database ?? '').toLowerCase();
}

// -- results that depend on revisions -------------------------------------------------------------------------------

export function schemaListCurrent(document: MigrationProjectDocument): boolean {
  const list = document.schemaList;
  return Boolean(list && list.source === document.revisions.source && list.target === document.revisions.target);
}

export function introspectionCurrent(document: MigrationProjectDocument): boolean {
  const snapshot = document.introspection;
  return Boolean(snapshot && snapshot.source === document.revisions.source && snapshot.selection === document.revisions.selection);
}

// -- schema mapping ------------------------------------------------------------------------------------------------

/** Whether the namespace strategy question applies: a SQL Server database.schema source going to a MySQL server. */
export function namespaceStrategyApplies(document: MigrationProjectDocument): boolean {
  return Boolean(document.schemaList?.result.source.catalog) && document.target?.probe?.dialect === 'mysql';
}

export function defaultTargetName(schema: string, document: MigrationProjectDocument): string {
  const catalog = document.schemaList?.result.source.catalog;
  if (!namespaceStrategyApplies(document) || !catalog) return schema;
  if (document.namespaceStrategy === 'catalog-schema') return `${catalog}_${schema}`;
  if (document.namespaceStrategy === 'catalog') return catalog;
  return schema;
}

/** The fully written target namespace, `database.schema` on SQL Server targets. */
export function targetNamespace(name: string, document: MigrationProjectDocument): string {
  const database = document.target?.probe?.dialect === 'tsql' ? document.target.probe.identity.database : null;
  return database ? `${database}.${name}` : name;
}

/** Mappings for a freshly fetched schema list; choices for schemas still listed are kept. */
export function mappingsFor(document: MigrationProjectDocument): SchemaMapping[] {
  const previous = new Map(document.schemaMappings.map((mapping) => [mapping.source, mapping]));
  return (document.schemaList?.result.source.schemas ?? []).map((schema) => {
    const kept = previous.get(schema.name);
    return kept?.targetEdited ? kept
      : { source: schema.name, target: defaultTargetName(schema.name, document), selected: kept?.selected ?? false, targetEdited: false };
  });
}

export interface MappingIssue { source: string | null; severity: 'error' | 'warning'; message: string }

/** Problems of the selected schema mappings. Errors block navigation; warnings are shown and allowed. */
export function mappingIssues(document: MigrationProjectDocument): MappingIssue[] {
  const issues: MappingIssue[] = [];
  const selected = document.schemaMappings.filter((mapping) => mapping.selected);
  const probe = document.target?.probe;
  const fold = (name: string) => probe?.capabilities.caseInsensitiveNames === false ? name : name.toLowerCase();
  const maxLength = probe?.capabilities.maxIdentifierLength ?? 64;
  const existing = new Set((document.schemaList?.result.target?.schemas ?? []).map((schema) => fold(schema.name)));
  const overlap = sameNamespace(document.source, document.target);
  const owners = new Map<string, string[]>();
  for (const mapping of selected) {
    const target = mapping.target.trim();
    if (!target) { issues.push({ source: mapping.source, severity: 'error', message: 'Enter a target name.' }); continue; }
    if (target !== mapping.target) issues.push({ source: mapping.source, severity: 'error', message: 'The target name has leading or trailing spaces.' });
    if (target.length > maxLength) {
      issues.push({ source: mapping.source, severity: 'error', message: `The target name is longer than ${maxLength} characters.` });
    }
    owners.set(fold(target), [...owners.get(fold(target)) ?? [], mapping.source]);
    if (overlap && fold(target) === fold(mapping.source)) {
      issues.push({ source: mapping.source, severity: 'error',
        message: 'Source and target are the same database namespace; the migration would write into the source schema. Choose another target name.' });
    } else if (existing.has(fold(target))) {
      issues.push({ source: mapping.source, severity: 'warning',
        message: document.mode === 'data-only' ? 'Exists on the target; rows go into its existing tables after a compatibility check.'
          : 'Already exists on the target. Existing objects are never overwritten silently; you choose how to handle them before anything is created.' });
    } else if (document.mode === 'data-only') {
      issues.push({ source: mapping.source, severity: 'error', message: 'Data-only migrations need an existing target schema, and this one does not exist.' });
    }
  }
  for (const [, sources] of owners) {
    if (sources.length > 1) {
      for (const source of sources) {
        issues.push({ source, severity: 'error', message: `Maps to the same target as ${sources.filter((other) => other !== source).join(', ')}.` });
      }
    }
  }
  if (!selected.length) issues.push({ source: null, severity: 'error', message: 'Select at least one schema.' });
  return issues;
}

export const selectionReady = (document: MigrationProjectDocument) =>
  schemaListCurrent(document) && !mappingIssues(document).some((issue) => issue.severity === 'error');

// -- source objects ------------------------------------------------------------------------------------------------

export type ObjectKind = 'table' | 'view' | 'routine';
export const objectKey = (schema: string, kind: ObjectKind, name: string) => JSON.stringify([schema, kind, name]);

export interface SourceObject {
  key: string; schema: string; kind: ObjectKind; name: string; status: 'ok' | 'warning' | 'failed';
  /** Read but not migratable until resolved (failed reads, unreadable definitions). */
  blocked: string | null;
  notes: string[];
}

export function sourceObjects(schema: IntrospectedSchema): SourceObject[] {
  const tables = schema.tables.map((table): SourceObject => ({
    key: objectKey(schema.name, 'table', table.name), schema: schema.name, kind: 'table', name: table.name, status: table.status,
    blocked: table.status === 'failed' ? table.error ?? 'Could not be read.' : null, notes: table.notes ?? [],
  }));
  const modules = [...schema.views, ...schema.routines].map((module): SourceObject => ({
    key: objectKey(schema.name, module.kind === 'view' ? 'view' : 'routine', module.name), schema: schema.name,
    kind: module.kind === 'view' ? 'view' : 'routine', name: module.name, status: module.status,
    blocked: module.status === 'failed' ? module.error ?? 'Could not be read.' : module.definition == null ? 'Its definition could not be read.' : null,
    notes: module.notes ?? [],
  }));
  return [...tables, ...modules];
}

/** Objects that take part: read successfully and not excluded. */
export function includedObjects(document: MigrationProjectDocument): SourceObject[] {
  const excluded = new Set(document.excludedObjects);
  return (document.introspection?.result.schemas ?? []).flatMap(sourceObjects).filter((item) => !item.blocked && !excluded.has(item.key));
}

/** Included tables whose foreign keys reference a table that is not included. */
export function missingDependencies(document: MigrationProjectDocument): { table: string; references: string }[] {
  const included = new Set(includedObjects(document).filter((item) => item.kind === 'table').map((item) => item.key));
  const found: { table: string; references: string }[] = [];
  for (const schema of document.introspection?.result.schemas ?? []) {
    for (const table of schema.tables) {
      if (!included.has(objectKey(schema.name, 'table', table.name))) continue;
      for (const key of table.definition?.foreignKeys ?? []) {
        const referencedSchema = key.referencedSchema || schema.name;
        if (!included.has(objectKey(referencedSchema, 'table', key.referencedTable))) {
          found.push({ table: `${schema.name}.${table.name}`, references: `${referencedSchema}.${key.referencedTable}` });
        }
      }
    }
  }
  return found;
}

export const objectsReady = (document: MigrationProjectDocument) => introspectionCurrent(document) && includedObjects(document).length > 0;

// -- step outcomes -------------------------------------------------------------------------------------------------

/** Marks every step from `from` on that had an outcome as invalidated: its result no longer matches the configuration. */
export function invalidateFrom(steps: MigrationProjectDocument['steps'], from: StepId): MigrationProjectDocument['steps'] {
  const start = stepIndex(from);
  const next = { ...steps };
  for (const step of STEPS.slice(start)) {
    const status = next[step.id];
    if (status && status !== 'pending') next[step.id] = 'invalidated';
  }
  return next;
}

// -- conversion (steps 08-09) ---------------------------------------------------------------------------------------

/** What a conversion depends on. A stored conversion is current only while this is unchanged. */
export function conversionInputs(document: MigrationProjectDocument): string {
  const { source, target, selection, overrides } = document.revisions;
  const mappings = document.schemaMappings.filter((mapping) => mapping.selected).map((mapping) => [mapping.source, mapping.target]);
  return JSON.stringify([source, target, selection, overrides, document.target?.connectionId ?? null, mappings, document.excludedObjects]);
}

export const conversionCurrent = (document: MigrationProjectDocument) =>
  Boolean(document.conversion && introspectionCurrent(document) && document.conversion.inputs === conversionInputs(document));

/** The conversion can be passed: it is current and nothing blocks the plan. */
export const conversionReady = (document: MigrationProjectDocument) => conversionCurrent(document) && Boolean(document.conversion?.result.plan.complete);

const endpointSpec = (endpoint: Endpoint, session: { sessionId: string; connectionId: string } | null): EndpointSpec => ({
  engine: endpoint.probe!.engine, product: endpoint.probe!.product, versionNumbers: endpoint.probe!.versionNumbers,
  sessionId: session && session.connectionId === endpoint.connectionId ? session.sessionId : null,
});

/** The convert request: the objects chosen in Source Objects, the namespace mapping, and the manual edits. */
export function conversionRequest(document: MigrationProjectDocument,
  sessions: { source: { sessionId: string; connectionId: string } | null; target: { sessionId: string; connectionId: string } | null }): ConvertRequest {
  if (!document.source?.probe || !document.target?.probe || !document.introspection) throw new Error('Connect, select and read the source first.');
  const included = new Set(includedObjects(document).map((item) => item.key));
  const schemas = document.introspection.result.schemas.map((schema) => ({
    name: schema.name,
    tables: schema.tables.filter((table) => included.has(objectKey(schema.name, 'table', table.name)))
      .map((table) => ({ name: table.name, definition: table.definition, checks: table.checks ?? [] })),
    views: schema.views.filter((view) => included.has(objectKey(schema.name, 'view', view.name)))
      .map((view) => ({ name: view.name, kind: view.kind, definition: view.definition ?? null })),
    routines: schema.routines.filter((routine) => included.has(objectKey(schema.name, 'routine', routine.name)))
      .map((routine) => ({ name: routine.name, kind: routine.kind, definition: routine.definition ?? null })),
    sequences: schema.sequences,
  }));
  return {
    source: endpointSpec(document.source, sessions.source), target: endpointSpec(document.target, sessions.target),
    mappings: document.schemaMappings.filter((mapping) => mapping.selected).map((mapping) => ({ source: mapping.source, target: mapping.target })),
    schemas, existingTargetSchemas: (document.schemaList?.result.target?.schemas ?? []).map((schema) => schema.name),
    overrides: Object.fromEntries(Object.entries(document.overrides).map(([key, value]) => [key,
      { draft: value.draft, sql: value.sql, excluded: value.excluded, basis: value.basis ?? null }])),
  };
}

/** The project with `override` merged into the edit of `key` (an empty edit is removed). */
export function withOverride(document: MigrationProjectDocument, key: string, change: Partial<ObjectOverride> | null): MigrationProjectDocument {
  const overrides = { ...document.overrides };
  if (change === null) delete overrides[key];
  else {
    const merged: ObjectOverride = { ...overrides[key], ...change, editedAt: new Date().toISOString() };
    for (const field of ['draft', 'sql', 'excluded'] as const) if (merged[field] === undefined || merged[field] === false) delete merged[field];
    if (merged.draft === undefined && merged.sql === undefined && !merged.excluded) delete overrides[key]; else overrides[key] = merged;
  }
  return { ...document, overrides, revisions: { ...document.revisions, overrides: document.revisions.overrides + 1 } };
}

// -- target creation (steps 10-12) -------------------------------------------------------------------------------------

export const optionsKey = (options: CreationOptions) => JSON.stringify([options.existing, options.errors, options.verify]);
export const planFingerprint = (document: MigrationProjectDocument) => document.conversion?.result.plan.fingerprint ?? null;

/** The stored target check is for the plan as it is now. */
export const preflightCurrent = (document: MigrationProjectDocument) =>
  conversionReady(document) && Boolean(document.preflight && document.preflight.fingerprint === planFingerprint(document));

/** Why the plan cannot be approved now; empty when it can. */
export function approvalProblems(document: MigrationProjectDocument): string[] {
  if (!conversionReady(document)) return ['Convert the objects and resolve or exclude everything that blocks the plan (steps 08-09).'];
  if (!preflightCurrent(document)) return ['Check the target for this plan first.'];
  const result = document.preflight!.result;
  const problems = [...result.problems];
  if (result.existing.length && document.creation.existing === 'fail') {
    problems.push(`${result.existing.length} planned object(s) already exist on the target. Choose to skip them or to drop and recreate them.`);
  }
  return problems;
}

/** The approval is for exactly this plan and these options, and the target check still holds. */
export function approvalCurrent(document: MigrationProjectDocument): boolean {
  const approval = document.approval;
  return Boolean(approval && approval.fingerprint === planFingerprint(document) && approval.optionsKey === optionsKey(document.creation)
    && !approvalProblems(document).length);
}

/** Objects the approval allows to be dropped: the existing ones, under the drop policy only. */
export const dropsToConfirm = (document: MigrationProjectDocument) =>
  document.creation.existing === 'drop' && preflightCurrent(document) ? document.preflight!.result.existing : [];

export const executionFinished = (document: MigrationProjectDocument) =>
  Boolean(document.execution?.status && document.execution.fingerprint === planFingerprint(document));

/** Items worth running again: what failed, did not run, or may not have run. */
export const retryItems = (items: ExecutionItem[]) =>
  items.filter((item) => item.phase !== 'drop' && ['failed', 'not-run', 'uncertain', 'pending'].includes(item.status)
    || (item.status === 'skipped' && (item.reason ?? '').startsWith('Depends on'))).map((item) => item.id);

/** The request that runs the approved plan; `only` limits it to some items (a retry). */
export function executeRequest(document: MigrationProjectDocument, sessionId: string, only: string[] | null, retryOf: string | null): ExecuteRequest {
  const approval = document.approval!;
  const identity = document.target!.probe!.identity;
  const attempt = document.executions.filter((record) => record.kind === 'create-target').length + 1;
  return {
    key: [document.project.id, 'create', approval.fingerprint, approval.approvedAt, attempt].join('/'), projectId: document.project.id, sessionId,
    mode: document.mode, expected: { instance: identity.instance, database: identity.database ?? null }, phases: document.conversion!.result.plan.phases,
    approvedFingerprint: approval.fingerprint, options: document.creation, confirmedDrops: approval.drops, only, retryOf,
  };
}

// -- data transfer (steps 13-14) -----------------------------------------------------------------------------------------

/**
 * The tables to copy, before exclusions. After target creation: the converted tables, with the column mapping the
 * conversion made (by column id). Data only: the chosen source tables into tables of the same name in the mapped namespace.
 */
export function transferCandidates(document: MigrationProjectDocument): TransferTableRequest[] {
  const sources = new Map((document.introspection?.result.schemas ?? []).flatMap((schema) => schema.tables.map((table) =>
    [objectKey(schema.name, 'table', table.name), { schema: schema.name, table }] as const)));
  if (document.mode === 'data-only') {
    const targets = new Map(document.schemaMappings.filter((mapping) => mapping.selected).map((mapping) => [mapping.source, mapping.target]));
    return includedObjects(document).filter((item) => item.kind === 'table').map((item) => ({
      key: item.key, source: { schema: item.schema, name: item.name }, target: { schema: targets.get(item.schema) ?? item.schema, name: item.name },
      columns: null, estimatedRows: sources.get(item.key)?.table.estimatedRows ?? null,
    }));
  }
  return (document.conversion?.result.objects ?? []).filter((item) => item.kind === 'table' && !item.excluded && !item.blocking && item.draft)
    .map((item) => {
      const source = sources.get(item.key);
      const sourceColumns = new Map(source?.table.definition?.columns.map((column) => [column.id, column.name]) ?? []);
      const columns = item.draft!.columns.filter((column) => sourceColumns.has(column.id))
        .map((column) => ({ source: sourceColumns.get(column.id)!, target: column.name }));
      return { key: item.key, source: { schema: item.schema, name: item.name }, target: { schema: item.targetSchema, name: item.targetName },
        columns, estimatedRows: source?.table.estimatedRows ?? null };
    });
}

export const transferTables = (document: MigrationProjectDocument) =>
  transferCandidates(document).filter((table) => !document.transferExcluded.includes(table.key));

/** What an analysis depends on; a stored analysis is current only while this is unchanged. */
export const transferInputs = (document: MigrationProjectDocument) =>
  JSON.stringify([document.mode, document.revisions.source, document.revisions.target, transferTables(document)]);

export const transferAnalysisCurrent = (document: MigrationProjectDocument) =>
  Boolean(document.transferAnalysis && document.transferAnalysis.inputs === transferInputs(document));

export const transferOptionsKey = (options: TransferOptions) => JSON.stringify(Object.entries(options).sort());

/** Why the copy cannot be approved now; empty when it can. */
export function transferProblems(document: MigrationProjectDocument): string[] {
  if (!transferTables(document).length) return ['Choose at least one table to copy.'];
  if (!transferAnalysisCurrent(document)) return ['Analyze the tables first.'];
  const problems: string[] = [];
  const policy = document.transferOptions.existingRows;
  for (const table of document.transferAnalysis!.tables) {
    if (table.errors.length) problems.push(`${table.label}: ${table.errors[0]} Exclude the table or fix it.`);
    else if (policy === 'fail' && table.targetRows) problems.push(`${table.label} already has ${table.targetRows.toLocaleString()} rows; choose what happens to existing rows.`);
    else if ((policy === 'skip' || policy === 'upsert') && !table.keys.length) problems.push(`${table.label} has no stable key, which "${policy}" needs.`);
  }
  return problems;
}

export function transferApprovalCurrent(document: MigrationProjectDocument): boolean {
  const approval = document.transferApproval;
  return Boolean(approval && approval.fingerprint === document.transferAnalysis?.fingerprint && approval.optionsKey === transferOptionsKey(document.transferOptions)
    && !transferProblems(document).length);
}

/** Tables the truncate policy empties: every table being copied, all of them confirmed by name. */
export const truncateToConfirm = (document: MigrationProjectDocument) =>
  document.transferOptions.existingRows === 'truncate' ? transferTables(document).map((table) => table.key) : [];

export const transferFinished = (document: MigrationProjectDocument) => Boolean(document.transfer?.status
  && document.transfer.fingerprint === document.transferAnalysis?.fingerprint);

/** Foreign keys and triggers that target creation deferred until after the copy (schema and data migrations only). */
export function deferredItems(document: MigrationProjectDocument): DeferredItem[] {
  if (document.mode !== 'schema-and-data' || !document.conversion) return [];
  const copied = new Set(transferTables(document).map((table) => table.key));
  return document.conversion.result.plan.phases.filter((phase) => phase.id === 'foreign-keys' || phase.id === 'triggers')
    // Keys and triggers of copied tables; triggers written by hand (their own objects) always.
    .flatMap((phase) => phase.items.filter((item) => copied.has(item.key) || item.kind === 'trigger').map((item) => ({
      id: `${phase.id}:${item.key}`, key: item.key, phase: phase.id, label: item.label, kind: item.kind ?? 'table', statements: item.statements,
    })));
}

/** The request that copies the approved tables; `resumeOf` continues an earlier run from its committed batches. */
export function transferRequest(document: MigrationProjectDocument, sessions: { source: string; target: string }, resumeOf: string | null): StartTransferRequest {
  const approval = document.transferApproval!;
  const identity = (endpoint: Endpoint) => ({ instance: endpoint.probe!.identity.instance, database: endpoint.probe!.identity.database ?? null });
  const attempt = document.executions.filter((record) => record.kind === 'transfer').length + 1;
  return {
    key: [document.project.id, 'transfer', approval.fingerprint, approval.approvedAt, attempt].join('/'), projectId: document.project.id,
    sourceSessionId: sessions.source, targetSessionId: sessions.target, expected: { source: identity(document.source!), target: identity(document.target!) },
    tables: transferTables(document), approvedFingerprint: approval.fingerprint, options: document.transferOptions, confirmedTruncate: approval.truncate,
    deferred: deferredItems(document), resumeOf,
  };
}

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

import type {
  Endpoint, IntrospectedSchema, MigrationMode, MigrationProjectDocument, NamespaceStrategy, SchemaMapping, ServerProbe, StepId,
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
    revisions: { source: count(revisions.source), target: count(revisions.target), selection: count(revisions.selection) },
    schemaList: isRecord(data.schemaList) ? data.schemaList as unknown as MigrationProjectDocument['schemaList'] : null,
    namespaceStrategy: pick(data.namespaceStrategy, STRATEGIES, 'schema'),
    schemaMappings: mappings.map((item) => ({ source: item.source, target: item.target, selected: Boolean(item.selected),
      targetEdited: Boolean(item.targetEdited) })),
    introspection: isRecord(data.introspection) ? data.introspection as unknown as MigrationProjectDocument['introspection'] : null,
    excludedObjects: Array.isArray(data.excludedObjects) ? data.excludedObjects.filter((key): key is string => typeof key === 'string') : [],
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

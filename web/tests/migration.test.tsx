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

import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createActor, fromCallback, fromPromise } from 'xstate';
import App from '../src/App';
import { AppProviders } from '../src/AppProviders';
import { migrationsApi } from '../src/api/migrationsApi';
import { sqlApi } from '../src/api/sqlApi';
import { MigrationProjectView } from '../src/components/migration/MigrationProjectView';
import { WizardSidebar } from '../src/components/wizard/Wizard';
import type {
  ConversionResult, ConvertedObject, ExecutionState, TransferState, TransferTablePlan, IntrospectionResult, JobStatus, MigrationProjectDocument, PreflightResult, SchemaListResult, ServerProbe,
} from '../src/models/migration';
import type { ConnectionProfile } from '../src/models/sql';
import {
  canReach, connectedDocument, migrationMachine, nextStep, type ConnectOutput, type ConvertInput, type ConvertOutput as ConvertOutput2, type ExecutionInput,
  type MigrationEvent, type PollerInput, type PreflightInput, type PreflightOutput, type SaveInput, type SaveOutput, type AnalyzeInput, type AnalyzeOutput,
  type TransferInput,
} from '../src/migration/migrationMachine';
import {
  conversionCurrent, conversionInputs, conversionRequest, defaultTargetName, includedObjects, invalidateFrom, mappingIssues, missingDependencies,
  approvalCurrent, optionsKey, transferApprovalCurrent, transferCandidates, transferInputs, objectKey, readProject, ProjectFormatError, retryItems, withOverride,
} from '../src/migration/project';
import { skipReason } from '../src/migration/steps';

vi.mock('../src/api/sqlApi', () => ({ sqlApi: {
  listPlugins: vi.fn(), listConnections: vi.fn(), createConnection: vi.fn(), deleteConnection: vi.fn(), importConnections: vi.fn(),
  createSession: vi.fn(), execute: vi.fn(), closeSession: vi.fn(), cancel: vi.fn(), metadata: vi.fn(),
} }));
vi.mock('../src/api/migrationsApi', () => ({ migrationsApi: {
  home: vi.fn(), history: vi.fn(), create: vi.fn(), open: vi.fn(), save: vi.fn(), rename: vi.fn(), duplicate: vi.fn(), remove: vi.fn(),
  probe: vi.fn(), startJob: vi.fn(), job: vi.fn(), cancelJob: vi.fn(),
} }));

// -- fixtures --------------------------------------------------------------------------------------------------------

const PROJECT_ID = '7d0b6c56-9b1f-4a43-9d5c-1a2b3c4d5e6f';
const probe = (engine: 'mysql' | 'sqlserver', instance: string, database: string | null = null, missing = false): ServerProbe => ({
  engine, engineName: engine === 'mysql' ? 'MySQL' : 'SQL Server', product: engine === 'mysql' ? 'MySQL' : 'SQL Server',
  version: engine === 'mysql' ? '8.0.36' : '16.0.1000', versionNumbers: [8, 0, 36], edition: null, dialect: engine === 'mysql' ? 'mysql' : 'tsql',
  capabilities: { schemaBrowser: true, tableDefinitions: true, queryCancellation: true, transactionalDdl: engine !== 'mysql',
    caseInsensitiveNames: true, maxIdentifierLength: engine === 'mysql' ? 64 : 128 },
  identity: { instance, database }, settings: {}, notes: [], warnings: [],
  checks: [{ id: 'create', label: 'Create tables', status: missing ? 'missing' : 'granted', required: true, detail: '' }],
});
const connection = (id: string, type = 'mysql'): ConnectionProfile => ({
  id, name: `${id} server`, type, host: 'localhost', port: 3306, username: 'app', database: '', default: false, lastConnected: null, options: {},
});
const endpoint = (id: string, serverProbe: ServerProbe) => ({
  connectionId: id, connectionName: `${id} server`, engine: serverProbe.engine, host: 'localhost', port: 3306, database: '', username: 'app',
  probe: serverProbe, testedAt: '2026-12-01T10:00:00Z',
});
const blank = (): MigrationProjectDocument => readProject({
  format: 'endless.migration', version: 1, project: { id: PROJECT_ID, name: 'Shop', createdAt: '', modifiedAt: '', revision: 0 },
});
const SCHEMAS: SchemaListResult = {
  source: { engine: 'mysql', catalog: null, schemas: [{ name: 'shop', system: false }, { name: 'crm', system: false }, { name: 'mysql', system: true }] },
  target: { engine: 'mysql', catalog: null, schemas: [{ name: 'archive', system: false }] },
};
const table = (schema: string, name: string, references?: string) => ({
  name, estimatedRows: 10, comment: '', status: 'ok' as const, checks: [],
  definition: { schema, name, comment: '', options: {}, columns: [{ id: 'c1', name: 'id', typeId: 'int', params: {}, primaryKey: true, notNull: true,
    unique: false, default: { kind: 'none' as const, value: '' }, comment: '', attributes: {}, computed: null }], indexes: [], triggers: [], partitioning: null,
  foreignKeys: references ? [{ id: 'fk', name: 'fk', referencedSchema: schema, referencedTable: references, columns: [{ columnId: 'c1', referencedColumn: 'id' }],
    onDelete: '', onUpdate: '' }] : [] },
});
const INTROSPECTION: IntrospectionResult = {
  engine: 'mysql', catalog: null, product: 'MySQL', version: '8.0.36', notes: [],
  schemas: [{ name: 'shop', sequences: [], routines: [],
    tables: [table('shop', 'orders', 'customers'), table('shop', 'customers'), { name: 'audit', estimatedRows: null, comment: '', status: 'failed', error: 'denied' }],
    views: [{ name: 'v_secret', kind: 'view', comment: '', status: 'warning', definition: null, notes: ['not readable'] }] }],
};

/** A project that went through steps 01-05 with live sessions. */
function configured(): MigrationProjectDocument {
  return { ...blank(), source: endpoint('src', probe('mysql', 'uuid-a')), target: endpoint('tgt', probe('mysql', 'uuid-b')),
    schemaList: { source: 0, target: 0, fetchedAt: '2026-12-01T10:00:00Z', result: SCHEMAS, status: 'completed' },
    schemaMappings: [{ source: 'shop', target: 'shop', selected: true, targetEdited: false }, { source: 'crm', target: 'crm', selected: false, targetEdited: false },
      { source: 'mysql', target: 'mysql', selected: false, targetEdited: false }] };
}

const converted = (name: string, overrides: Partial<ConvertedObject> = {}): ConvertedObject => ({
  key: objectKey('shop', 'table', name), kind: 'table', routineKind: null, schema: 'shop', name, targetSchema: 'shop', targetName: name,
  status: 'converted', blocking: false, excluded: false, overridden: null, messages: [], sourceSql: `CREATE TABLE ${name} (id int)`,
  targetSql: [`CREATE TABLE [shop].[${name}] ([id] INT NOT NULL)`], dependsOn: [], draft: null, basis: 'b1',
  columns: [{ id: 'c1', name: 'id', sourceType: 'INT UNSIGNED', targetType: 'BIGINT', lossy: false, review: false, notes: ['INT UNSIGNED becomes BIGINT.'] }],
  ...overrides,
});
/** A conversion of the INTROSPECTION fixture; `blocked` objects make the plan incomplete. */
function conversionResult(objects: ConvertedObject[] = [converted('orders'), converted('customers')]): ConversionResult {
  const blocked = objects.filter((item) => item.blocking && !item.excluded).map((item) => item.key);
  return {
    target: { product: 'SQL Server', version: '16.0', dialect: 'tsql', live: false }, objects,
    plan: { phases: [{ id: 'tables', label: 'Tables', items: objects.filter((item) => !item.blocking && !item.excluded)
      .map((item) => ({ key: item.key, label: `shop.${item.name}`, statements: item.targetSql })) }], script: '-- Tables', fingerprint: 'f'.repeat(64),
    blocked, complete: !blocked.length },
    summary: { converted: objects.length },
  };
}
/** A project that read its objects (steps 01-07 done), ready to convert. */
const readied = (currentStep: MigrationProjectDocument['currentStep']): MigrationProjectDocument => ({
  ...configured(), currentStep, introspection: { source: 0, selection: 0, fetchedAt: '', result: INTROSPECTION, status: 'completed' },
});

const job = (overrides: Partial<JobStatus>): JobStatus => ({
  id: 'job-1', kind: 'list-schemas', key: 'k', status: 'running', createdAt: '2026-12-01T10:00:00Z', finishedAt: null, elapsedMs: 5,
  progress: { completed: 0, total: 2, current: null }, warnings: 0, errors: 0, log: [], error: null, ...overrides,
});

/** The machine with every outside effect replaced, and a record of what it asked for. */
function harness(document: MigrationProjectDocument, options: { saveFails?: boolean; convert?: (input: ConvertInput) => Promise<ConversionResult>;
  preflight?: PreflightResult; analysis?: { tables: TransferTablePlan[]; fingerprint: string } } = {}) {
  const transfers: { input: TransferInput; sendBack: (event: MigrationEvent) => void; stopped: boolean }[] = [];
  const transferCancels: (string | undefined)[] = [];
  const pollers: { input: PollerInput; sendBack: (event: MigrationEvent) => void; stopped: boolean }[] = [];
  const conversions: ConvertInput[] = [];
  const runs: { input: ExecutionInput; sendBack: (event: MigrationEvent) => void; stopped: boolean }[] = [];
  const executionCancels: (string | undefined)[] = [];
  const saves: SaveInput[] = [];
  const cancels: (string | undefined)[] = [];
  const machine = migrationMachine.provide({
    actors: {
      connect: fromPromise<ConnectOutput, { role: 'source' | 'target'; connection: ConnectionProfile; password: string }>(async ({ input }) => ({
        role: input.role, connection: input.connection, probe: probe('mysql', input.connection.id === 'other' ? 'uuid-c' : `uuid-${input.connection.id}`),
        session: { sessionId: `session-${input.connection.id}`, connectionId: input.connection.id, name: '', host: '', port: 0, username: '', type: 'mysql' },
      })),
      jobPoller: fromCallback<MigrationEvent, PollerInput>(({ input, sendBack }) => {
        const entry = { input, sendBack, stopped: false };
        pollers.push(entry);
        return () => { entry.stopped = true; };
      }),
      cancelJob: fromPromise<void, { jobId: string | undefined }>(async ({ input }) => { cancels.push(input.jobId); }),
      preflight: fromPromise<PreflightOutput, PreflightInput>(async ({ input }) => ({ fingerprint: input.fingerprint,
        result: options.preflight ?? preflightResult() })),
      execution: fromCallback<MigrationEvent, ExecutionInput>(({ input, sendBack }) => {
        const entry = { input, sendBack, stopped: false };
        runs.push(entry);
        return () => { entry.stopped = true; };
      }),
      cancelExecution: fromPromise<void, { id: string | undefined }>(async ({ input }) => { executionCancels.push(input.id); }),
      analyzeTransfer: fromPromise<AnalyzeOutput, AnalyzeInput>(async ({ input }) => {
        const result = options.analysis ?? { tables: input.tables.map((table) => tablePlan(table.key)), fingerprint: 'a'.repeat(64) };
        return { inputs: input.inputs, analysis: { inputs: input.inputs, analyzedAt: '2026-12-01T00:00:00Z', ...result } };
      }),
      transfer: fromCallback<MigrationEvent, TransferInput>(({ input, sendBack }) => {
        const entry = { input, sendBack, stopped: false };
        transfers.push(entry);
        return () => { entry.stopped = true; };
      }),
      cancelTransfer: fromPromise<void, { id: string | undefined }>(async ({ input }) => { transferCancels.push(input.id); }),
      convert: fromPromise<ConvertOutput2, ConvertInput>(async ({ input }) => {
        conversions.push(input);
        return { result: await (options.convert ?? (async () => conversionResult()))(input), inputs: input.inputs };
      }),
      saveProject: fromPromise<SaveOutput, SaveInput>(async ({ input }) => {
        saves.push(input);
        if (options.saveFails) throw new Error('The project was saved elsewhere since it was opened.');
        return { document: { ...input.document, project: { ...input.document.project, revision: input.document.project.revision + 1 } }, edits: input.edits };
      }),
    },
  });
  const actor = createActor(machine, { input: { document } }).start();
  return { actor, pollers, saves, cancels, conversions, runs, executionCancels, transfers, transferCancels };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const connectBoth = async (actor: ReturnType<typeof harness>['actor']) => {
  actor.send({ type: 'GOTO', step: 'source' });
  actor.send({ type: 'CONNECT', role: 'source', connection: connection('src'), password: 'pw' });
  await settle();
  actor.send({ type: 'GOTO', step: 'target' });
  actor.send({ type: 'CONNECT', role: 'target', connection: connection('tgt'), password: 'pw' });
  await settle();
};

beforeEach(() => {
  vi.mocked(sqlApi.closeSession).mockResolvedValue(undefined);
  vi.mocked(migrationsApi.cancelJob).mockResolvedValue(job({ status: 'cancelling' }));
});
afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.clear(); });

// -- rules -----------------------------------------------------------------------------------------------------------

describe('migration project rules', () => {
  it('reads stored projects with defaults and refuses other formats', () => {
    const document = blank();
    expect(document.mode).toBe('schema-and-data');
    expect(document.currentStep).toBe('overview');
    expect(document.revisions).toEqual({ source: 0, target: 0, selection: 0, overrides: 0 });
    expect(document.conversion).toBeNull();
    expect(document.overrides).toEqual({});
    expect(readProject({ ...document, currentStep: 'warp', steps: { overview: 'done', source: 'completed' } }).steps).toEqual({ source: 'completed' });
    expect(() => readProject({ ...document, version: 2 })).toThrow(ProjectFormatError);
    expect(() => readProject({ format: 'endless.sqlmodel' })).toThrow(ProjectFormatError);
  });

  it('skips steps by mode and explains why', () => {
    expect(skipReason('schema-only', 'bulk-transfer')).toMatch(/no rows/);
    expect(skipReason('sql-export', 'transfer-setup')).toMatch(/never transfers data/);
    expect(skipReason('data-only', 'create-schemas')).toMatch(/create no objects/);
    expect(skipReason('schema-and-data', 'bulk-transfer')).toBeNull();
    expect(nextStep('create-results', 'schema-only')).toBe('report');
  });

  it('maps SQL Server database.schema names to MySQL with the chosen strategy', () => {
    const document = { ...configured(), target: endpoint('tgt', probe('mysql', 'uuid-b')),
      schemaList: { ...configured().schemaList!, result: { ...SCHEMAS, source: { engine: 'sqlserver', catalog: 'Sales', schemas: [] } } } };
    expect(defaultTargetName('dbo', document)).toBe('dbo');
    expect(defaultTargetName('dbo', { ...document, namespaceStrategy: 'catalog-schema' })).toBe('Sales_dbo');
    expect(defaultTargetName('dbo', { ...document, namespaceStrategy: 'catalog' })).toBe('Sales');
  });

  it('reports collisions, writes into the source namespace and hostile names exactly', () => {
    const document = configured();
    const colliding = { ...document, schemaMappings: [{ source: 'shop', target: 'Shared', selected: true, targetEdited: true },
      { source: 'crm', target: 'shared', selected: true, targetEdited: true }] };
    expect(mappingIssues(colliding).filter((issue) => issue.severity === 'error').map((issue) => issue.source)).toEqual(['shop', 'crm']);

    const sameServer = { ...document, target: endpoint('tgt', probe('mysql', 'uuid-a')) };
    expect(mappingIssues(sameServer)[0]).toMatchObject({ source: 'shop', severity: 'error' });
    expect(mappingIssues({ ...sameServer, schemaMappings: [{ source: 'shop', target: 'shop_copy', selected: true, targetEdited: true }] })).toEqual([]);

    const hostile = 'we`ird]"name ünïcode';
    expect(mappingIssues({ ...document, schemaMappings: [{ source: 'shop', target: hostile, selected: true, targetEdited: true }] })).toEqual([]);
    expect(mappingIssues({ ...document, schemaMappings: [{ source: 'shop', target: 'x'.repeat(65), selected: true, targetEdited: true }] })[0].message)
      .toMatch(/longer than 64/);
    expect(mappingIssues({ ...document, schemaMappings: [{ source: 'shop', target: 'archive', selected: true, targetEdited: true }] })[0].severity).toBe('warning');
    expect(mappingIssues({ ...document, mode: 'data-only' })[0].message).toMatch(/existing target schema/);
  });

  it('keeps failed objects out and finds dependencies on excluded tables', () => {
    const document = { ...configured(), introspection: { source: 0, selection: 0, fetchedAt: '', result: INTROSPECTION, status: 'completed' as const } };
    expect(includedObjects(document).map((item) => item.name)).toEqual(['orders', 'customers']);
    const excluded = { ...document, excludedObjects: [objectKey('shop', 'table', 'customers')] };
    expect(missingDependencies(excluded)).toEqual([{ table: 'shop.orders', references: 'shop.customers' }]);
  });

  it('marks downstream outcomes invalidated', () => {
    expect(invalidateFrom({ source: 'completed', 'fetch-schemas': 'completed', 'schema-selection': 'warning' }, 'fetch-schemas'))
      .toEqual({ source: 'completed', 'fetch-schemas': 'invalidated', 'schema-selection': 'invalidated' });
  });

  it('a different source discards everything read from the old one', () => {
    const document = { ...configured(), introspection: { source: 0, selection: 0, fetchedAt: '', result: INTROSPECTION, status: 'completed' as const },
      steps: { source: 'completed' as const, 'fetch-schemas': 'completed' as const, 'reverse-engineer': 'completed' as const } };
    const output = { role: 'source' as const, connection: connection('other'), probe: probe('mysql', 'uuid-c'),
      session: { sessionId: 's', connectionId: 'other', name: '', host: '', port: 0, username: '', type: 'mysql' } };
    const next = connectedDocument(document, output, 'now');
    expect(next.revisions.source).toBe(1);
    expect(next.schemaList).toBeNull();
    expect(next.introspection).toBeNull();
    expect(next.schemaMappings).toEqual([]);
    expect(next.steps).toMatchObject({ source: 'completed', 'fetch-schemas': 'invalidated', 'reverse-engineer': 'invalidated' });
    // Testing the same server again changes nothing downstream.
    const same = connectedDocument(document, { ...output, connection: connection('src'), probe: probe('mysql', 'uuid-a') }, 'now');
    expect(same.schemaList).toBe(document.schemaList);
  });
});

// -- state machine ---------------------------------------------------------------------------------------------------

describe('migration machine', () => {
  it('guards navigation by the outcome of each step', async () => {
    const { actor } = harness(blank());
    expect(actor.getSnapshot().can({ type: 'NEXT' })).toBe(true);
    actor.send({ type: 'NEXT' });
    expect(actor.getSnapshot().context.document.currentStep).toBe('source');
    expect(actor.getSnapshot().can({ type: 'NEXT' })).toBe(false);
    actor.send({ type: 'GOTO', step: 'schema-selection' });
    expect(actor.getSnapshot().context.document.currentStep).toBe('source');
    actor.send({ type: 'CONNECT', role: 'source', connection: connection('src'), password: 'pw' });
    expect(actor.getSnapshot().matches({ wizard: { source: 'connecting' } })).toBe(true);
    await settle();
    expect(actor.getSnapshot().context.sessions.source).toEqual({ sessionId: 'session-src', connectionId: 'src' });
    expect(actor.getSnapshot().context.document.source?.probe?.identity.instance).toBe('uuid-src');
    expect(JSON.stringify(actor.getSnapshot().context.document)).not.toContain('pw');
    actor.send({ type: 'NEXT' });
    expect(actor.getSnapshot().context.document.currentStep).toBe('target');
    actor.send({ type: 'BACK' });
    expect(actor.getSnapshot().context.document.currentStep).toBe('source');
    actor.stop();
  });

  it('refuses a target login that lacks a required privilege', async () => {
    const { actor } = harness({ ...blank(), currentStep: 'target', source: endpoint('src', probe('mysql', 'a')) });
    const failed = connectedDocument(actor.getSnapshot().context.document, { role: 'target', connection: connection('tgt'), probe: probe('mysql', 'b', null, true),
      session: { sessionId: 's', connectionId: 'tgt', name: '', host: '', port: 0, username: '', type: 'mysql' } }, 'now');
    expect(failed.steps.target).toBe('failed');
    expect(canReach('fetch-schemas', failed)).toBe(false);
    actor.stop();
  });

  it('runs a fetch job once, applies its result and ignores stale and duplicate events', async () => {
    const { actor, pollers } = harness({ ...configured(), schemaList: null, currentStep: 'target' });
    await connectBoth(actor);
    actor.send({ type: 'NEXT' });
    // Entering the step starts the read-only listing because both connections are live.
    expect(actor.getSnapshot().matches({ wizard: { 'fetch-schemas': 'running' } })).toBe(true);
    actor.send({ type: 'START_JOB' });
    expect(pollers).toHaveLength(1);
    const [poller] = pollers;
    expect(poller.input.request).toMatchObject({ kind: 'list-schemas', sourceSessionId: 'session-src', targetSessionId: 'session-tgt' });
    poller.sendBack({ type: 'JOB.STARTED', step: 'fetch-schemas', ref: { id: 'job-1', key: 'k', startedAt: '', revisions: poller.input.revisions } });
    expect(actor.getSnapshot().context.document.jobs.fetchSchemas?.id).toBe('job-1');
    poller.sendBack({ type: 'JOB.PROGRESS', job: job({ progress: { completed: 1, total: 2, current: 'target' } }) });
    expect(actor.getSnapshot().context.job?.progress.completed).toBe(1);
    poller.sendBack({ type: 'JOB.FINISHED', step: 'fetch-schemas', revisions: poller.input.revisions,
      job: job({ status: 'completed', result: SCHEMAS, finishedAt: '2026-12-01T10:01:00Z' }) });
    const snapshot = actor.getSnapshot();
    expect(snapshot.matches({ wizard: { 'fetch-schemas': 'done' } })).toBe(true);
    expect(snapshot.context.document.schemaList?.result.source.schemas).toHaveLength(3);
    expect(snapshot.context.document.jobs.fetchSchemas).toBeUndefined();
    // The harness's source reports another server instance than the fixture, so earlier choices were discarded with it.
    expect(snapshot.context.document.schemaMappings.map((mapping) => [mapping.source, mapping.selected])).toEqual([['shop', false], ['crm', false], ['mysql', false]]);
    expect(snapshot.context.document.steps['fetch-schemas']).toBe('completed');
    expect(poller.stopped).toBe(true);
    actor.stop();
  });

  it('drops a result produced for revisions that changed meanwhile', async () => {
    const { actor, pollers } = harness({ ...configured(), schemaList: null, currentStep: 'target' });
    await connectBoth(actor);
    actor.send({ type: 'NEXT' });
    const [poller] = pollers;
    poller.sendBack({ type: 'JOB.FINISHED', step: 'fetch-schemas', revisions: { ...poller.input.revisions, target: 99 },
      job: job({ status: 'completed', result: SCHEMAS }) });
    expect(actor.getSnapshot().context.document.schemaList).toBeNull();
    expect(actor.getSnapshot().matches({ wizard: { 'fetch-schemas': 'idle' } })).toBe(true);
    actor.stop();
  });

  it('cancels through the backend and reports lost jobs as interrupted', async () => {
    const { actor, pollers, cancels } = harness({ ...configured(), schemaList: null, currentStep: 'target' });
    await connectBoth(actor);
    actor.send({ type: 'NEXT' });
    pollers[0].sendBack({ type: 'JOB.PROGRESS', job: job({}) });
    actor.send({ type: 'CANCEL_JOB' });
    await settle();
    expect(cancels).toEqual(['job-1']);
    expect(actor.getSnapshot().matches({ wizard: { 'fetch-schemas': { running: 'cancelling' } } })).toBe(true);
    pollers[0].sendBack({ type: 'JOB.FINISHED', step: 'fetch-schemas', revisions: pollers[0].input.revisions, job: job({ status: 'cancelled', error: 'Cancelled' }) });
    expect(actor.getSnapshot().matches({ wizard: { 'fetch-schemas': 'idle' } })).toBe(true);
    expect(actor.getSnapshot().context.document.steps['fetch-schemas']).toBeUndefined();
    expect(actor.getSnapshot().context.document.jobs.fetchSchemas).toBeUndefined();
    actor.send({ type: 'START_JOB' });
    pollers[1].sendBack({ type: 'JOB.LOST', message: 'The backend no longer knows this job.' });
    expect(actor.getSnapshot().matches({ wizard: { 'fetch-schemas': 'failed' } })).toBe(true);
    expect(actor.getSnapshot().context.jobError).toMatch(/Interrupted/);
    actor.stop();
  });

  it('restores a project without starting jobs, and reconciles a recorded job instead of starting another', () => {
    const restored = harness({ ...configured(), currentStep: 'reverse-engineer' });
    expect(restored.actor.getSnapshot().matches({ wizard: { 'reverse-engineer': 'idle' } })).toBe(true);
    expect(restored.pollers).toHaveLength(0);
    expect(restored.actor.getSnapshot().context.edits).toBe(0);
    restored.actor.stop();

    const pending = harness({ ...configured(), currentStep: 'reverse-engineer',
      jobs: { reverseEngineer: { id: 'job-7', key: 'k', startedAt: '', revisions: { source: 0, target: 0, selection: 0 } } } });
    expect(pending.pollers).toHaveLength(1);
    expect(pending.pollers[0].input).toMatchObject({ resumeId: 'job-7' });
    expect(pending.pollers[0].input.request).toBeUndefined();
    pending.actor.stop();
  });

  it('changing the schema selection invalidates the objects read and the job watching them', async () => {
    const document = { ...configured(), currentStep: 'schema-selection' as const,
      introspection: { source: 0, selection: 0, fetchedAt: '', result: INTROSPECTION, status: 'completed' as const },
      steps: { 'reverse-engineer': 'completed' as const } };
    const { actor } = harness(document);
    expect(canReach('source-objects', actor.getSnapshot().context.document)).toBe(true);
    actor.send({ type: 'SELECT_SCHEMAS', sources: ['crm'], selected: true });
    const changed = actor.getSnapshot().context.document;
    expect(changed.revisions.selection).toBe(1);
    expect(changed.steps['reverse-engineer']).toBe('invalidated');
    expect(canReach('source-objects', changed)).toBe(false);
    // Renaming a target keeps the objects read: they depend on the source only.
    actor.send({ type: 'RENAME_TARGET', source: 'shop', target: 'shop_new' });
    expect(actor.getSnapshot().context.document.revisions.selection).toBe(1);
    actor.stop();
  });

  it('saves through the backend, tracks unsaved edits and reports save failures', async () => {
    const ok = harness(blank());
    ok.actor.send({ type: 'SET_MODE', mode: 'sql-export' });
    await settle();
    expect(ok.saves).toHaveLength(1);
    expect(ok.saves[0].document.mode).toBe('sql-export');
    expect(ok.actor.getSnapshot().context.document.project.revision).toBe(1);
    expect(ok.actor.getSnapshot().context.edits).toBe(ok.actor.getSnapshot().context.savedEdits);
    ok.actor.stop();

    const failing = harness(blank(), { saveFails: true });
    failing.actor.send({ type: 'SET_MODE', mode: 'schema-only' });
    await settle();
    expect(failing.actor.getSnapshot().matches({ persistence: 'failed' })).toBe(true);
    expect(failing.actor.getSnapshot().context.saveError).toMatch(/saved elsewhere/);
    failing.actor.stop();
  });

  it('converts on entering Migration and opens Manual Editing', async () => {
    const { actor, conversions } = harness(readied('source-objects'));
    actor.send({ type: 'SET_OBJECTS_EXCLUDED', keys: [objectKey('shop', 'table', 'orders')], excluded: true });
    expect(actor.getSnapshot().context.document.excludedObjects).toEqual([objectKey('shop', 'table', 'orders')]);
    actor.send({ type: 'NEXT' });
    expect(actor.getSnapshot().matches({ wizard: { migration: 'converting' } })).toBe(true);
    await settle();
    expect(actor.getSnapshot().matches({ wizard: { migration: 'done' } })).toBe(true);
    expect(conversions).toHaveLength(1);
    // Only included, readable objects are sent: orders is excluded, audit could not be read, v_secret has no definition.
    const [schema] = conversions[0].request.schemas as { tables: { name: string }[]; views: unknown[] }[];
    expect(schema.tables.map((table) => table.name)).toEqual(['customers']);
    expect(schema.views).toEqual([]);
    expect(conversionCurrent(actor.getSnapshot().context.document)).toBe(true);
    actor.send({ type: 'NEXT' });
    expect(actor.getSnapshot().context.document.currentStep).toBe('manual-editing');
    expect(actor.getSnapshot().can({ type: 'NEXT' })).toBe(true);  // the plan is complete, so Target Creation Options opens
    actor.stop();
  });
});

describe('conversion (steps 08-09)', () => {
  it('reconverts when the inputs change during a conversion and drops the stale result', async () => {
    let release!: () => void;
    const first = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const { actor, conversions } = harness(readied('migration'), { convert: async () => {
      calls += 1;
      if (calls === 1) await first;
      return conversionResult();
    } });
    expect(actor.getSnapshot().matches({ wizard: { migration: 'converting' } })).toBe(true);
    actor.send({ type: 'GOTO', step: 'source-objects' });
    actor.send({ type: 'SET_OBJECTS_EXCLUDED', keys: [objectKey('shop', 'table', 'orders')], excluded: true });
    actor.send({ type: 'NEXT' });
    release();
    await settle(); await settle();
    expect(conversions.length).toBeGreaterThanOrEqual(2);
    const document = actor.getSnapshot().context.document;
    expect(document.conversion?.inputs).toBe(conversionInputs(document));
    actor.stop();
  });

  it('reports a failed conversion and converts again on request', async () => {
    let fail = true;
    const { actor } = harness(readied('migration'), { convert: async () => { if (fail) throw new Error('The target designer is unavailable.'); return conversionResult(); } });
    await settle();
    expect(actor.getSnapshot().matches({ wizard: { migration: 'failed' } })).toBe(true);
    expect(actor.getSnapshot().context.convertError).toMatch(/unavailable/);
    fail = false;
    actor.send({ type: 'CONVERT' });
    await settle();
    expect(actor.getSnapshot().matches({ wizard: { migration: 'done' } })).toBe(true);
    expect(actor.getSnapshot().context.convertError).toBeNull();
    actor.stop();
  });

  it('sends edits with every conversion, keeps them and needs blockers resolved', async () => {
    const blocker = converted('audit', { status: 'unsupported', blocking: true, targetSql: [] });
    const { actor, conversions } = harness(readied('migration'), { convert: async (input) => {
      const excluded = Boolean((input.request.overrides[blocker.key] ?? {}).excluded);
      return conversionResult([converted('orders'), { ...blocker, excluded, blocking: !excluded }]);
    } });
    await settle();
    expect(actor.getSnapshot().can({ type: 'NEXT' })).toBe(true);
    actor.send({ type: 'NEXT' });
    expect(actor.getSnapshot().context.document.conversion?.result.plan.complete).toBe(false);
    actor.send({ type: 'SET_OVERRIDE', key: blocker.key, change: { excluded: true } });
    expect(actor.getSnapshot().matches({ wizard: { 'manual-editing': 'converting' } })).toBe(true);
    await settle();
    expect(conversions.at(-1)!.request.overrides[blocker.key]).toMatchObject({ excluded: true });
    expect(actor.getSnapshot().context.document.conversion?.result.plan.complete).toBe(true);
    actor.send({ type: 'SET_OVERRIDE', key: objectKey('shop', 'table', 'orders'), change: { sql: 'CREATE TABLE x (id int)' } });
    await settle();
    expect(conversions.at(-1)!.request.overrides[objectKey('shop', 'table', 'orders')]).toMatchObject({ sql: 'CREATE TABLE x (id int)' });
    actor.send({ type: 'RESET_OVERRIDE', key: objectKey('shop', 'table', 'orders') });
    await settle();
    expect(actor.getSnapshot().context.document.overrides[objectKey('shop', 'table', 'orders')]).toBeUndefined();
    expect(actor.getSnapshot().context.document.overrides[blocker.key]).toMatchObject({ excluded: true });
    actor.stop();
  });

  it('restores a current conversion without converting, and a new source discards conversion and edits', () => {
    const document = readied('manual-editing');
    const withEdit = withOverride(document, objectKey('shop', 'table', 'orders'), { sql: 'CREATE TABLE x (id int)' });
    const stored = { ...withEdit, conversion: { inputs: conversionInputs(withEdit), convertedAt: '', result: conversionResult() } };
    const { actor, conversions } = harness(stored);
    expect(actor.getSnapshot().matches({ wizard: { 'manual-editing': 'done' } })).toBe(true);
    expect(conversions).toHaveLength(0);
    expect(actor.getSnapshot().context.edits).toBe(0);
    actor.stop();
    const output = { role: 'source' as const, connection: connection('other'), probe: probe('mysql', 'uuid-c'),
      session: { sessionId: 's', connectionId: 'other', name: '', host: '', port: 0, username: '', type: 'mysql' } };
    const moved = connectedDocument(stored, output, 'now');
    expect(moved.conversion).toBeNull();
    expect(moved.overrides).toEqual({});
    const otherDialect = connectedDocument(stored, { ...output, role: 'target', connection: connection('tgt2', 'sqlserver'),
      probe: probe('sqlserver', 'uuid-d', 'Target') }, 'now');
    expect(otherDialect.overrides).toEqual({});
    expect(conversionCurrent(otherDialect)).toBe(false);
  });

  it('builds the request from included objects, mappings and edits', () => {
    const document = withOverride({ ...readied('migration'), schemaMappings: [{ source: 'shop', target: 'shop_copy', selected: true, targetEdited: true }] },
      'k', { excluded: true });
    const request = conversionRequest(document, { source: { sessionId: 's1', connectionId: 'src' }, target: { sessionId: 't1', connectionId: 'elsewhere' } });
    expect(request.mappings).toEqual([{ source: 'shop', target: 'shop_copy' }]);
    expect(request.source.sessionId).toBe('s1');
    expect(request.target.sessionId).toBeNull();
    expect(request.existingTargetSchemas).toEqual(['archive']);
    expect(request.overrides).toEqual({ k: { draft: undefined, sql: undefined, excluded: true, basis: null } });
    expect(document.revisions.overrides).toBe(1);
    expect(withOverride(document, 'k', { excluded: false }).overrides).toEqual({});
  });

  it('shows statuses, column mappings and the plan', async () => {
    const lossy = converted('customers', { status: 'warning', messages: [{ severity: 'warning', message: 'notes: LONGTEXT holds up to 4 GB.' }],
      columns: [{ id: 'c1', name: 'notes', sourceType: 'LONGTEXT', targetType: 'NVARCHAR(MAX)', lossy: true, review: true, notes: ['LONGTEXT holds up to 4 GB.'] }] });
    const { actor } = harness(readied('migration'), { convert: async () => conversionResult([converted('orders'), lossy]) });
    await settle();
    render(<MigrationProjectView actor={actor} onClose={() => undefined} />);
    expect(screen.getByText(/1 object\(s\), 1 statement\(s\)|2 object\(s\), 2 statement\(s\)/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show details of shop.customers' }));
    expect(screen.getByText('NVARCHAR(MAX)')).toBeTruthy();
    expect(screen.getByText('possible data loss')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(false);
    actor.stop();
  });

  it('excludes objects and replaces their SQL in Manual Editing', async () => {
    const blocker = converted('audit', { status: 'unsupported', blocking: true, targetSql: [],
      messages: [{ severity: 'error', message: 'Views are not converted between MySQL and SQL Server.' }] });
    const { actor, conversions } = harness(readied('manual-editing'), { convert: async () => conversionResult([converted('orders'), blocker]) });
    await settle();
    render(<MigrationProjectView actor={actor} onClose={() => undefined} />);
    expect(screen.getAllByText(/1 object\(s\) still block the plan/).length).toBeGreaterThan(0);
    expect(screen.getByText('Views are not converted between MySQL and SQL Server.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Write manual SQL/ }));
    expect(screen.getByText(/runs exactly as written/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: /Exclude/ }));
    await settle();
    expect(conversions.at(-1)!.request.overrides[blocker.key]).toMatchObject({ excluded: true });
    actor.stop();
  });
});

// -- screens ---------------------------------------------------------------------------------------------------------

describe('migration screens', () => {
  it('lists the 15 steps in the five groups with statuses and keyboard navigation', () => {
    const onSelect = vi.fn();
    render(<WizardSidebar label="Steps" activeId="b" onSelect={onSelect} groups={[
      { id: 'g1', label: 'First', steps: [{ id: 'a', label: 'Alpha', status: 'completed' }, { id: 'b', label: 'Beta', status: 'pending' }] },
      { id: 'g2', label: 'Second', steps: [{ id: 'c', label: 'Gamma', status: 'skipped', disabledReason: 'Not in this mode.' }] },
    ]} />);
    expect((screen.getByRole('button', { name: /Beta/ })).getAttribute('aria-current')).toBe('step');
    expect((screen.getByRole('button', { name: /Alpha/ })).textContent).toContain('Completed');
    fireEvent.keyDown(screen.getByRole('button', { name: /Beta/ }), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Gamma/ }));
    fireEvent.click(screen.getByRole('button', { name: /Gamma/ }));
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }));
    expect(onSelect).toHaveBeenCalledWith('a');
  });

  it('shows every step, why later steps are closed, and edits the schema mapping', () => {
    const { actor } = harness({ ...configured(), currentStep: 'schema-selection' });
    render(<MigrationProjectView actor={actor} onClose={() => undefined} />);
    const nav = screen.getByRole('navigation', { name: 'Migration task list' });
    expect(within(nav).getAllByRole('button')).toHaveLength(15);
    for (const group of ['Overview', 'Source & Target', 'Object Migration', 'Data Migration', 'Report']) {
      expect(within(nav).getByRole('heading', { name: group })).toBeTruthy();
    }
    expect((within(nav).getByRole('button', { name: /Bulk Data Transfer/ })).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('heading', { level: 2, name: /Schemas Selection/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Migrate crm' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Target name for crm' }), { target: { value: 'shop' } });
    const mapping = screen.getByRole('table');
    expect(within(mapping).getAllByText(/Maps to the same target as/)).toHaveLength(2);
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Reset the target name of crm' }));
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(false);
    actor.stop();
  });

  it('marks unreadable objects as unsupported and counts what is included', () => {
    const { actor } = harness({ ...configured(), currentStep: 'source-objects',
      introspection: { source: 0, selection: 0, fetchedAt: '', result: INTROSPECTION, status: 'completed' } });
    render(<MigrationProjectView actor={actor} onClose={() => undefined} />);
    expect((screen.getByRole('checkbox', { name: 'Include shop.audit' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Unsupported until resolved: denied/)).toBeTruthy();
    expect(screen.getByText('2 of 4 objects included')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Include shop.customers' }));
    expect(screen.getByText(/shop\.orders → shop\.customers/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(false);
    const nav = screen.getByRole('navigation', { name: 'Migration task list' });
    expect(within(nav).getByRole('button', { name: /Migration Report/ }).getAttribute('title')).toMatch(/not available in this build/);
    actor.stop();
  });

  it('opens Migration from the activity bar, creates a project and reopens it in a tab', async () => {
    vi.mocked(sqlApi.listPlugins).mockResolvedValue([]);
    vi.mocked(sqlApi.listConnections).mockResolvedValue([]);
    vi.mocked(migrationsApi.home).mockResolvedValue({ directory: 'C:\\projects', projects: [], engines: [{ id: 'mysql', name: 'MySQL', available: true }] });
    vi.mocked(migrationsApi.history).mockResolvedValue([]);
    vi.mocked(migrationsApi.save).mockImplementation(async (_id, document) => ({ ...document, project: { ...document.project, revision: document.project.revision + 1 } }));
    vi.mocked(migrationsApi.create).mockResolvedValue({ format: 'endless.migration', version: 1,
      project: { id: PROJECT_ID, name: 'Orders', createdAt: '', modifiedAt: '', revision: 0 } });
    render(<StrictMode><AppProviders><App /></AppProviders></StrictMode>);
    fireEvent.click(screen.getByRole('button', { name: 'Database Migration' }));
    fireEvent.click(await screen.findByRole('button', { name: /New Project/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Project name' }), { target: { value: 'Orders' } });
    fireEvent.click(screen.getByRole('button', { name: /Create/ }));
    expect((await screen.findByRole('tab', { name: /Orders/ })).getAttribute('aria-selected')).toBe('true');
    expect(migrationsApi.create).toHaveBeenCalledWith('Orders');
    expect(screen.getByRole('heading', { level: 2, name: /Overview/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /SQL script export/ }));
    await waitFor(() => expect(migrationsApi.save).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Close Orders' }));
  });
});

// -- target creation (steps 10-12) ---------------------------------------------------------------------------------------

const preflightResult = (existing: string[] = [], problems: string[] = []): PreflightResult => ({
  identity: { instance: 'uuid-tgt', database: null }, problems, checks: [], existing, unknown: [], checkedAt: '2099-01-01T00:00:00.000Z',
});
/** A converted, ready plan at `step`, with the target tested; `live` adds the target session in the harness. */
function planned(step: MigrationProjectDocument['currentStep'], patch: Partial<MigrationProjectDocument> = {}): MigrationProjectDocument {
  const base = { ...readied(step), target: endpoint('tgt', probe('mysql', 'uuid-tgt')), ...patch };
  return { ...base, conversion: { inputs: conversionInputs(base), convertedAt: '', result: conversionResult() } };
}
const connectTarget = async (actor: ReturnType<typeof harness>['actor'], step: MigrationProjectDocument['currentStep']) => {
  actor.send({ type: 'GOTO', step: 'target' });
  actor.send({ type: 'CONNECT', role: 'target', connection: connection('tgt'), password: 'pw' });
  await settle();
  actor.send({ type: 'GOTO', step });
};
const ORDERS = objectKey('shop', 'table', 'orders');
const executionState = (status: ExecutionState['status'], items: ExecutionState['items'] = []): ExecutionState => ({
  id: 'exec-1', status, counts: { succeeded: 1 }, items, startedAt: '2026-12-01T10:00:00.000Z', finishedAt: '2026-12-01T10:01:00.000Z',
});

describe('target creation (steps 10-12)', () => {
  it('approves only a checked plan, and edits or option changes void the approval', async () => {
    const { actor } = harness(planned('target-options'), { preflight: preflightResult([ORDERS]) });
    expect(actor.getSnapshot().can({ type: 'PREFLIGHT' })).toBe(false);  // no live target yet
    await connectTarget(actor, 'target-options');
    expect(actor.getSnapshot().context.document.currentStep).toBe('target-options');
    actor.send({ type: 'PREFLIGHT' });
    await settle();
    expect(actor.getSnapshot().context.document.preflight?.result.existing).toEqual([ORDERS]);
    // An existing object with the default "stop" policy cannot be approved.
    expect(actor.getSnapshot().can({ type: 'APPROVE', drops: [] })).toBe(false);
    actor.send({ type: 'SET_CREATION_OPTIONS', patch: { existing: 'drop' } });
    expect(actor.getSnapshot().can({ type: 'APPROVE', drops: [] })).toBe(false);  // drops must name exactly the existing objects
    actor.send({ type: 'APPROVE', drops: [ORDERS] });
    expect(approvalCurrent(actor.getSnapshot().context.document)).toBe(true);
    expect(actor.getSnapshot().context.document.approval?.drops).toEqual([ORDERS]);
    expect(actor.getSnapshot().can({ type: 'NEXT' })).toBe(true);
    actor.send({ type: 'SET_CREATION_OPTIONS', patch: { verify: false } });
    expect(actor.getSnapshot().context.document.approval).toBeNull();
    actor.send({ type: 'SET_CREATION_OPTIONS', patch: { existing: 'skip' } });
    actor.send({ type: 'APPROVE', drops: [] });
    const approved = actor.getSnapshot().context.document;
    expect(approvalCurrent(approved)).toBe(true);
    // A different plan (an edit converted again) is not the approved one.
    const edited = { ...approved, conversion: { ...approved.conversion!, result: { ...approved.conversion!.result,
      plan: { ...approved.conversion!.result.plan, fingerprint: 'e'.repeat(64) } } } };
    expect(approvalCurrent(edited)).toBe(false);
    actor.stop();
  });

  it('never starts on entry or restore, starts once when asked, and records the outcome', async () => {
    const document = planned('target-options');
    const { actor, runs, executionCancels } = harness(document);
    await connectTarget(actor, 'target-options');
    actor.send({ type: 'PREFLIGHT' });
    await settle();
    actor.send({ type: 'APPROVE', drops: [] });
    actor.send({ type: 'NEXT' });
    expect(actor.getSnapshot().context.document.currentStep).toBe('create-schemas');
    expect(runs).toHaveLength(0);
    actor.send({ type: 'START_EXECUTION' });
    actor.send({ type: 'START_EXECUTION' });
    expect(runs).toHaveLength(1);
    const [run] = runs;
    expect(run.input.start).toMatchObject({ mode: 'schema-and-data', approvedFingerprint: 'f'.repeat(64), confirmedDrops: [], only: null,
      options: { existing: 'fail', errors: 'stop', verify: true }, expected: { instance: 'uuid-tgt' } });
    run.sendBack({ type: 'EXEC.STARTED', ref: { id: 'exec-1', key: run.input.start!.key, fingerprint: 'f'.repeat(64), startedAt: '', status: null } });
    expect(actor.getSnapshot().context.document.execution?.id).toBe('exec-1');
    actor.send({ type: 'CANCEL_EXECUTION' });
    await settle();
    expect(executionCancels).toEqual(['exec-1']);
    // Reopening while it runs resumes watching the same execution; it never starts another.
    const reopened = harness(actor.getSnapshot().context.document);
    expect(reopened.runs).toHaveLength(1);
    expect(reopened.runs[0].input).toMatchObject({ resumeId: 'exec-1' });
    expect(reopened.runs[0].input.start).toBeUndefined();
    reopened.actor.stop();
    run.sendBack({ type: 'EXEC.FINISHED', state: executionState('partially-applied') });
    const finished = actor.getSnapshot().context.document;
    expect(finished.execution?.status).toBe('partially-applied');
    expect(finished.executions.map((record) => [record.kind, record.status])).toEqual([['create-target', 'partially-applied']]);
    expect(finished.steps['create-schemas']).toBe('failed');
    expect(actor.getSnapshot().can({ type: 'NEXT' })).toBe(true);
    actor.stop();
  });

  it('never executes in SQL export mode', () => {
    const { actor, runs } = harness(planned('create-schemas', { mode: 'sql-export' }));
    actor.send({ type: 'START_EXECUTION' });
    expect(runs).toHaveLength(0);
    expect(skipReason('sql-export', 'create-results')).toMatch(/executes nothing/);
    actor.stop();
  });

  it('retries only what did not apply, after checking the target again', async () => {
    const items: ExecutionState['items'] = [
      { id: 'tables:a', key: 'a', phase: 'tables', label: 'shop.a', kind: 'table', manual: false, statements: [], status: 'succeeded', results: [], verification: null, reason: null },
      { id: 'tables:b', key: 'b', phase: 'tables', label: 'shop.b', kind: 'table', manual: false, statements: [], status: 'failed', results: [], verification: null, reason: 'x' },
      { id: 'foreign-keys:b', key: 'b', phase: 'foreign-keys', label: 'shop.b', kind: 'table', manual: false, statements: [], status: 'skipped', results: [],
        verification: null, reason: 'Depends on objects that failed: b.' },
      { id: 'views:v', key: 'v', phase: 'views', label: 'shop.v', kind: 'view', manual: false, statements: [], status: 'uncertain', results: [], verification: null, reason: null },
      { id: 'drop:c', key: 'c', phase: 'drop', label: 'Drop c', kind: 'drop', manual: false, statements: [], status: 'failed', results: [], verification: null, reason: null },
    ];
    expect(retryItems(items)).toEqual(['tables:b', 'foreign-keys:b', 'views:v']);
    const base = planned('target-options');
    const finishedAt = '2026-12-01T10:01:00.000Z';
    const document: MigrationProjectDocument = { ...base, creation: { existing: 'skip', errors: 'stop', verify: true },
      execution: { id: 'exec-1', key: 'k', fingerprint: 'f'.repeat(64), startedAt: '', status: 'failed' },
      executions: [{ id: 'exec-1', kind: 'create-target', status: 'failed', startedAt: '', finishedAt }],
      preflight: { fingerprint: 'f'.repeat(64), result: { ...preflightResult(), checkedAt: '2026-12-01T09:00:00.000Z' } } };
    const { actor, runs } = harness(document);
    await connectTarget(actor, 'target-options');
    actor.send({ type: 'APPROVE', drops: [] });
    actor.send({ type: 'GOTO', step: 'create-results' });
    expect(actor.getSnapshot().context.document.currentStep).toBe('create-results');
    runs.at(-1)!.sendBack({ type: 'EXEC.FINISHED', state: executionState('failed', items) });
    expect(actor.getSnapshot().can({ type: 'RETRY_EXECUTION', only: ['tables:b'] })).toBe(false);  // checked before the run finished
    actor.send({ type: 'PREFLIGHT' });
    await settle();
    expect(actor.getSnapshot().can({ type: 'RETRY_EXECUTION', only: ['tables:b'] })).toBe(true);
    actor.send({ type: 'RETRY_EXECUTION', only: ['tables:b', 'foreign-keys:b'] });
    expect(actor.getSnapshot().context.document.currentStep).toBe('create-schemas');
    expect(runs.at(-1)!.input.start).toMatchObject({ only: ['tables:b', 'foreign-keys:b'], retryOf: 'exec-1' });
    actor.stop();
  });

  it('asks for the target name before approving drops', async () => {
    const { actor } = harness(planned('target-options', { creation: { existing: 'drop', errors: 'stop', verify: true } }), { preflight: preflightResult([ORDERS]) });
    await connectTarget(actor, 'target-options');
    actor.send({ type: 'PREFLIGHT' });
    await settle();
    render(<MigrationProjectView actor={actor} onClose={() => undefined} />);
    expect(screen.getByText(/they will be dropped after a separate confirmation/)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed the plan/ }));
    fireEvent.click(screen.getByRole('button', { name: /Approve the plan/ }));
    const confirm = screen.getByRole('button', { name: 'Approve dropping these objects' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: 'Type uuid-tgt to confirm' }), { target: { value: 'uuid-tgt' } });
    fireEvent.click(confirm);
    expect(actor.getSnapshot().context.document.approval?.drops).toEqual([ORDERS]);
    expect(screen.getByRole('heading', { name: /Approved/ })).toBeTruthy();
    actor.stop();
  });

  it('shows per-statement results', async () => {
    const document: MigrationProjectDocument = { ...planned('create-results'),
      execution: { id: 'exec-1', key: 'k', fingerprint: 'f'.repeat(64), startedAt: '', status: 'partially-applied' } };
    const { actor, runs } = harness(document);
    runs[0].sendBack({ type: 'EXEC.FINISHED', state: executionState('partially-applied', [
      { id: 'tables:o', key: ORDERS, phase: 'tables', label: 'shop.orders', kind: 'table', manual: false, statements: ['CREATE TABLE o'],
        status: 'failed', reason: 'Table exists', verification: null,
        results: [{ index: 0, sql: 'CREATE TABLE o', status: 'failed', startedAt: 'x', durationMs: 4, error: 'Table exists' }] },
    ]) });
    render(<MigrationProjectView actor={actor} onClose={() => undefined} />);
    expect(screen.getByText('Partially applied')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show statements of shop.orders' }));
    expect(screen.getByText('CREATE TABLE o')).toBeTruthy();
    expect(screen.getAllByText('Table exists').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /Retry 1/ })).toBeTruthy();
    actor.stop();
  });
});

// -- data transfer (steps 13-14) -------------------------------------------------------------------------------------

const tablePlan = (key: string, patch: Partial<TransferTablePlan> = {}): TransferTablePlan => ({
  key, label: `shop.${JSON.parse(key)[2]}`, source: { schema: 'shop', name: JSON.parse(key)[2] }, target: { schema: 'shop', name: JSON.parse(key)[2] },
  columns: [], keys: ['id'], estimatedRows: 10, targetRows: 0, dependsOn: [], errors: [], warnings: [], ...patch,
});
const ordersDraft = { schema: 'shop', name: 'orders', comment: '', options: {}, indexes: [], foreignKeys: [], triggers: [], partitioning: null,
  columns: [{ id: 'c1', name: 'order_id', typeId: 'int', params: {}, primaryKey: true, notNull: true, unique: false,
    default: { kind: 'none' as const, value: '' }, comment: '', attributes: {}, computed: null }] };
/** A project whose target tables were created (step 12 done) and that is ready for the copy at `step`. */
function created(step: MigrationProjectDocument['currentStep'], patch: Partial<MigrationProjectDocument> = {}): MigrationProjectDocument {
  // The same servers the harness connects to, so connecting them is not a change of source or target.
  const base = planned(step, { source: endpoint('src', probe('mysql', 'uuid-src')), ...patch });
  const objects = [converted('orders', { draft: ordersDraft })];
  // Steps 10-12 done: the plan was checked, approved and run, so every earlier step's gate passes.
  return { ...base, conversion: { ...base.conversion!, result: conversionResult(objects) },
    preflight: { fingerprint: 'f'.repeat(64), result: preflightResult() },
    approval: { fingerprint: 'f'.repeat(64), optionsKey: optionsKey(base.creation), approvedAt: '2026-12-01T00:00:00Z', drops: [] },
    execution: { id: 'exec-1', key: 'k', fingerprint: 'f'.repeat(64), startedAt: '', status: 'completed' } };
}
const connectBothFor = async (actor: ReturnType<typeof harness>['actor'], step: MigrationProjectDocument['currentStep']) => {
  await connectTarget(actor, 'source');
  actor.send({ type: 'CONNECT', role: 'source', connection: connection('src'), password: 'pw' });
  await settle();
  actor.send({ type: 'GOTO', step });
};
const transferState = (status: TransferState['status']): TransferState => ({
  id: 'tx-1', kind: 'transfer', status, rows: 10, counts: {}, items: [], startedAt: '2026-12-01T10:00:00Z', finishedAt: '2026-12-01T10:01:00Z',
  tables: [{ key: ORDERS, label: 'shop.orders', status: status === 'completed' ? 'succeeded' : 'failed', rows: 10, skipped: 0, bytes: 100, batches: 1,
    estimatedRows: 20, error: null, checks: [{ check: 'rows', status: 'passed', detail: 'source 10, target 10' }], uncertain: null, resumedFrom: null,
    consistency: null }],
});

describe('data transfer (steps 13-14)', () => {
  it('copies converted tables with the conversion\'s column mapping, and data-only tables by name', () => {
    const document = created('transfer-setup');
    const [table] = transferCandidates(document);
    expect(table).toMatchObject({ key: ORDERS, target: { schema: 'shop', name: 'orders' } });
    // Column c1 is "id" on the source and was renamed "order_id" in the target draft: the copy follows the conversion's ids.
    expect(table.columns).toEqual([{ source: 'id', target: 'order_id' }]);
    const dataOnly = { ...readied('source-objects'), mode: 'data-only' as const,
      schemaMappings: [{ source: 'shop', target: 'archive', selected: true, targetEdited: true }] };
    expect(transferCandidates(dataOnly).map((item) => `${item.target.schema}.${item.target.name}`)).toEqual(['archive.orders', 'archive.customers']);
    expect(transferCandidates(dataOnly)[0].columns).toBeNull();
    const { actor } = harness(dataOnly);
    actor.send({ type: 'NEXT' });
    expect(actor.getSnapshot().context.document.currentStep).toBe('transfer-setup');  // the object steps are skipped
    actor.send({ type: 'BACK' });
    expect(actor.getSnapshot().context.document.currentStep).toBe('source-objects');
    actor.stop();
  });

  it('approves only an analyzed copy whose rows can go where the options say', async () => {
    const { actor } = harness(created('transfer-setup'), { analysis: { tables: [tablePlan(ORDERS, { targetRows: 5, keys: [] })], fingerprint: 'a'.repeat(64) } });
    expect(actor.getSnapshot().can({ type: 'ANALYZE_TRANSFER' })).toBe(false);
    await connectBothFor(actor, 'transfer-setup');
    actor.send({ type: 'ANALYZE_TRANSFER' });
    await settle();
    expect(actor.getSnapshot().context.document.transferAnalysis?.inputs).toBe(transferInputs(actor.getSnapshot().context.document));
    expect(actor.getSnapshot().can({ type: 'APPROVE_TRANSFER', truncate: [] })).toBe(false);  // 5 rows already there
    actor.send({ type: 'SET_TRANSFER_OPTIONS', patch: { existingRows: 'skip' } });
    expect(actor.getSnapshot().can({ type: 'APPROVE_TRANSFER', truncate: [] })).toBe(false);  // skip needs a key
    actor.send({ type: 'SET_TRANSFER_OPTIONS', patch: { existingRows: 'truncate' } });
    expect(actor.getSnapshot().can({ type: 'APPROVE_TRANSFER', truncate: [] })).toBe(false);  // every emptied table must be named
    actor.send({ type: 'APPROVE_TRANSFER', truncate: [ORDERS] });
    expect(transferApprovalCurrent(actor.getSnapshot().context.document)).toBe(true);
    expect(actor.getSnapshot().can({ type: 'NEXT' })).toBe(true);
    actor.send({ type: 'SET_TRANSFER_OPTIONS', patch: { batchRows: 500 } });
    expect(actor.getSnapshot().context.document.transferApproval).toBeNull();
    actor.send({ type: 'APPROVE_TRANSFER', truncate: [ORDERS] });
    actor.send({ type: 'SET_TRANSFER_EXCLUDED', keys: [ORDERS], excluded: true });
    expect(actor.getSnapshot().context.document.transferApproval).toBeNull();
    actor.stop();
  });

  it('never copies on entry, starts once, resumes watching after a reopen, and resumes a stopped copy', async () => {
    const { actor, transfers, transferCancels } = harness(created('transfer-setup'));
    await connectBothFor(actor, 'transfer-setup');
    actor.send({ type: 'ANALYZE_TRANSFER' });
    await settle();
    actor.send({ type: 'APPROVE_TRANSFER', truncate: [] });
    actor.send({ type: 'NEXT' });
    expect(actor.getSnapshot().context.document.currentStep).toBe('bulk-transfer');
    expect(transfers).toHaveLength(0);
    actor.send({ type: 'START_TRANSFER' });
    actor.send({ type: 'START_TRANSFER' });
    expect(transfers).toHaveLength(1);
    const [run] = transfers;
    expect(run.input.start).toMatchObject({ approvedFingerprint: 'a'.repeat(64), confirmedTruncate: [], resumeOf: null,
      options: { existingRows: 'fail', batchRows: 1000, concurrency: 1 }, expected: { source: { instance: 'uuid-src' }, target: { instance: 'uuid-tgt' } } });
    expect(run.input.start!.tables.map((table) => table.key)).toEqual([ORDERS]);
    run.sendBack({ type: 'TRANSFER.STARTED', ref: { id: 'tx-1', key: run.input.start!.key, fingerprint: 'a'.repeat(64), startedAt: '', status: null } });
    actor.send({ type: 'CANCEL_TRANSFER' });
    await settle();
    expect(transferCancels).toEqual(['tx-1']);
    const reopened = harness(actor.getSnapshot().context.document);
    expect(reopened.transfers[0].input).toMatchObject({ resumeId: 'tx-1' });
    reopened.actor.stop();
    run.sendBack({ type: 'TRANSFER.FINISHED', state: transferState('partially-applied') });
    const finished = actor.getSnapshot().context.document;
    expect(finished.transfer?.status).toBe('partially-applied');
    expect(finished.executions.map((record) => [record.kind, record.status])).toEqual([['transfer', 'partially-applied']]);
    actor.send({ type: 'RESUME_TRANSFER' });
    expect(transfers.at(-1)!.input.start).toMatchObject({ resumeOf: 'tx-1' });
    actor.stop();
  });

  it('never copies rows in schema-only or SQL export migrations', () => {
    expect(skipReason('schema-only', 'transfer-setup')).toMatch(/no rows/);
    const { actor, transfers } = harness(created('bulk-transfer', { mode: 'schema-only' }));
    actor.send({ type: 'START_TRANSFER' });
    expect(transfers).toHaveLength(0);
    actor.stop();
  });

  it('asks for the target name before emptying tables, and shows per-table results', async () => {
    const { actor } = harness(created('transfer-setup', { transferOptions: { ...created('x').transferOptions, existingRows: 'truncate' } }),
      { analysis: { tables: [tablePlan(ORDERS, { targetRows: 7 })], fingerprint: 'a'.repeat(64) } });
    await connectBothFor(actor, 'transfer-setup');
    actor.send({ type: 'ANALYZE_TRANSFER' });
    await settle();
    render(<MigrationProjectView actor={actor} onClose={() => undefined} />);
    fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed the tables/ }));
    fireEvent.click(screen.getByRole('button', { name: /Approve the copy/ }));
    expect(screen.getByText(/shop.orders — 7 rows/)).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: 'Type uuid-tgt to confirm' }), { target: { value: 'uuid-tgt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve emptying these tables' }));
    expect(actor.getSnapshot().context.document.transferApproval?.truncate).toEqual([ORDERS]);
    cleanup();
    actor.send({ type: 'NEXT' });
    actor.send({ type: 'START_TRANSFER' });
    render(<MigrationProjectView actor={actor} onClose={() => undefined} />);
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    actor.stop();
  });
});


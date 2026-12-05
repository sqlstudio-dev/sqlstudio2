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
  IntrospectionResult, JobStatus, MigrationProjectDocument, SchemaListResult, ServerProbe,
} from '../src/models/migration';
import type { ConnectionProfile } from '../src/models/sql';
import {
  canReach, connectedDocument, migrationMachine, nextStep, type ConnectOutput, type MigrationEvent, type PollerInput, type SaveInput, type SaveOutput,
} from '../src/migration/migrationMachine';
import {
  defaultTargetName, includedObjects, invalidateFrom, mappingIssues, missingDependencies, objectKey, readProject, ProjectFormatError,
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

const job = (overrides: Partial<JobStatus>): JobStatus => ({
  id: 'job-1', kind: 'list-schemas', key: 'k', status: 'running', createdAt: '2026-12-01T10:00:00Z', finishedAt: null, elapsedMs: 5,
  progress: { completed: 0, total: 2, current: null }, warnings: 0, errors: 0, log: [], error: null, ...overrides,
});

/** The machine with every outside effect replaced, and a record of what it asked for. */
function harness(document: MigrationProjectDocument, options: { saveFails?: boolean } = {}) {
  const pollers: { input: PollerInput; sendBack: (event: MigrationEvent) => void; stopped: boolean }[] = [];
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
      saveProject: fromPromise<SaveOutput, SaveInput>(async ({ input }) => {
        saves.push(input);
        if (options.saveFails) throw new Error('The project was saved elsewhere since it was opened.');
        return { document: { ...input.document, project: { ...input.document.project, revision: input.document.project.revision + 1 } }, edits: input.edits };
      }),
    },
  });
  const actor = createActor(machine, { input: { document } }).start();
  return { actor, pollers, saves, cancels };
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
    expect(document.revisions).toEqual({ source: 0, target: 0, selection: 0 });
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

  it('keeps NEXT closed at the last step this build implements', () => {
    const document = { ...configured(), currentStep: 'source-objects' as const,
      introspection: { source: 0, selection: 0, fetchedAt: '', result: INTROSPECTION, status: 'completed' as const } };
    const { actor } = harness(document);
    expect(actor.getSnapshot().can({ type: 'NEXT' })).toBe(false);
    actor.send({ type: 'SET_OBJECTS_EXCLUDED', keys: [objectKey('shop', 'table', 'orders')], excluded: true });
    expect(actor.getSnapshot().context.document.excludedObjects).toEqual([objectKey('shop', 'table', 'orders')]);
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
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByText(/not available in this build/).length).toBeGreaterThan(0);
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

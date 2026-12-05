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
 * Opt-in live run of migration steps 01-12: the real state machine, its real actors and a running backend.
 *
 *   MIGRATION_LIVE_API=1 VITE_API_URL=http://127.0.0.1:8000 MIGRATION_LIVE_PASSWORD=... \
 *   MIGRATION_LIVE_PAIRS="mysql-a>mssql-b:shop;mssql-a>mysql-b:dbo" npx vitest run tests/migration-live.test.tsx
 *
 * Each pair names two saved connections (source>target) and the source schemas to select. Sources are only read. On the
 * target the run creates objects (steps 10-12), but only in new namespaces named zz_mig_<random>_<n>, which it drops again
 * at the end; existing target objects are never touched. Projects created by the run are deleted at the end.
 */

import { describe, expect, it } from 'vitest';
import { createActor, waitFor } from 'xstate';
import { migrationsApi } from '../src/api/migrationsApi';
import { sqlApi } from '../src/api/sqlApi';
import { migrationMachine, type MigrationActor } from '../src/migration/migrationMachine';
import { approvalProblems, includedObjects, readProject } from '../src/migration/project';
import type { MigrationProjectDocument } from '../src/models/migration';

const live = process.env.MIGRATION_LIVE_API === '1';
const password = process.env.MIGRATION_LIVE_PASSWORD ?? '';
const pairs = (process.env.MIGRATION_LIVE_PAIRS ?? '').split(';').filter(Boolean).map((pair) => {
  const [route, schemas = ''] = pair.split(':');
  const [source, target] = route.split('>');
  return { source, target, schemas: schemas.split(',').filter(Boolean) };
});
const TIMEOUT = 120_000;
const step = (actor: MigrationActor) => actor.getSnapshot().context.document.currentStep;

/** Drops the zz_mig_ namespaces the run created, through a session of the target connection. */
async function dropTestNamespaces(document: MigrationProjectDocument, connectionId: string) {
  const names = document.schemaMappings.filter((mapping) => mapping.selected && mapping.target.startsWith('zz_mig_')).map((mapping) => mapping.target);
  if (!names.length) return;
  const session = await sqlApi.createSession(connectionId, password);
  try {
    for (const name of names) {
      if (document.target?.probe?.dialect === 'mysql') {
        await sqlApi.execute(session.sessionId, `DROP DATABASE IF EXISTS \`${name}\``);
        continue;
      }
      // SQL Server: keys first, then every object of the schema, then the schema.
      await sqlApi.execute(session.sessionId, `DECLARE @sql nvarchar(max) = N'';
        SELECT @sql += N'ALTER TABLE ' + QUOTENAME(s.name) + N'.' + QUOTENAME(t.name) + N' DROP CONSTRAINT ' + QUOTENAME(f.name) + N';'
          FROM sys.foreign_keys f JOIN sys.tables t ON t.object_id = f.parent_object_id JOIN sys.schemas s ON s.schema_id = t.schema_id WHERE s.name = N'${name}';
        SELECT @sql += N'DROP ' + CASE o.type WHEN 'V' THEN N'VIEW' WHEN 'P' THEN N'PROCEDURE' WHEN 'SO' THEN N'SEQUENCE' WHEN 'U' THEN N'TABLE' ELSE N'FUNCTION' END
          + N' ' + QUOTENAME(s.name) + N'.' + QUOTENAME(o.name) + N';'
          FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id
          WHERE s.name = N'${name}' AND o.type IN ('V', 'P', 'FN', 'IF', 'TF', 'SO', 'U') ORDER BY CASE o.type WHEN 'U' THEN 2 WHEN 'SO' THEN 3 ELSE 1 END;
        SET @sql += N'DROP SCHEMA ' + QUOTENAME(N'${name}') + N';';
        EXEC sp_executesql @sql;`);
    }
  } finally {
    await sqlApi.closeSession(session.sessionId);
  }
}

describe.skipIf(!live)('migration steps 01-12 against a live backend', () => {
  for (const pair of pairs) {
    it(`${pair.source} -> ${pair.target}`, async () => {
      const connections = await sqlApi.listConnections();
      const find = (name: string) => {
        const found = connections.find((connection) => connection.name === name);
        if (!found) throw new Error(`No saved connection is named ${name}.`);
        return found;
      };
      const document = readProject(await migrationsApi.create(`Live ${pair.source} to ${pair.target}`));
      const actor = createActor(migrationMachine, { input: { document, pollInterval: 100 } }).start();
      const run = Math.random().toString(36).slice(2, 8);
      try {
        // Schema only: every object, keys and triggers included, is created and verified now.
        actor.send({ type: 'SET_MODE', mode: 'schema-only' });
        actor.send({ type: 'NEXT' });
        for (const role of ['source', 'target'] as const) {
          expect(step(actor)).toBe(role);
          actor.send({ type: 'CONNECT', role, connection: find(role === 'source' ? pair.source : pair.target), password });
          const tested = await waitFor(actor, (snapshot) => snapshot.matches({ wizard: { [role]: 'idle' } }), { timeout: TIMEOUT });
          expect(tested.context.connectError[role]).toBeUndefined();
          expect(tested.context.document[role]?.probe?.version).toBeTruthy();
          actor.send({ type: 'NEXT' });
        }
        // Entering Fetch Schemas List starts the read-only listing.
        const listed = await waitFor(actor, (snapshot) => snapshot.matches({ wizard: { 'fetch-schemas': 'done' } })
          || snapshot.matches({ wizard: { 'fetch-schemas': 'failed' } }), { timeout: TIMEOUT });
        expect(listed.context.jobError).toBeFalsy();
        actor.send({ type: 'NEXT' });
        expect(step(actor)).toBe('schema-selection');
        actor.send({ type: 'SELECT_SCHEMAS', sources: pair.schemas, selected: true });
        pair.schemas.forEach((schema, index) => actor.send({ type: 'RENAME_TARGET', source: schema, target: `zz_mig_${run}_${index}` }));
        expect(actor.getSnapshot().can({ type: 'NEXT' })).toBe(true);
        actor.send({ type: 'NEXT' });
        const read = await waitFor(actor, (snapshot) => snapshot.matches({ wizard: { 'reverse-engineer': 'done' } })
          || snapshot.matches({ wizard: { 'reverse-engineer': 'failed' } }), { timeout: TIMEOUT });
        expect(read.context.jobError).toBeFalsy();
        expect(read.context.document.introspection?.result.schemas.map((schema) => schema.name).sort()).toEqual([...pair.schemas].sort());
        actor.send({ type: 'NEXT' });
        expect(step(actor)).toBe('source-objects');
        expect(includedObjects(actor.getSnapshot().context.document).length).toBeGreaterThan(0);

        // 08 Migration: converting starts on entry; it reads catalogs only.
        actor.send({ type: 'NEXT' });
        const converted = await waitFor(actor, (snapshot) => snapshot.matches({ wizard: { migration: 'done' } })
          || snapshot.matches({ wizard: { migration: 'failed' } }), { timeout: TIMEOUT });
        expect(converted.context.convertError).toBeNull();
        const result = converted.context.document.conversion!.result;
        expect(result.objects.length).toBeGreaterThan(0);
        expect(result.plan.phases.some((phase) => phase.id === 'tables')).toBe(true);
        actor.send({ type: 'NEXT' });
        expect(step(actor)).toBe('manual-editing');

        // 09 Manual Editing: exclude what blocks the plan, one edit at a time, as a user would.
        for (const key of result.plan.blocked) {
          actor.send({ type: 'SET_OVERRIDE', key, change: { excluded: true } });
          await waitFor(actor, (snapshot) => snapshot.matches({ wizard: { 'manual-editing': 'done' } }), { timeout: TIMEOUT });
        }
        const resolved = actor.getSnapshot().context.document.conversion!.result;
        expect(resolved.plan.complete).toBe(true);
        expect(Object.keys(actor.getSnapshot().context.document.overrides).sort()).toEqual([...result.plan.blocked].sort());

        // 10 Target Creation Options: check the target, then approve exactly this plan.
        actor.send({ type: 'NEXT' });
        expect(step(actor)).toBe('target-options');
        actor.send({ type: 'PREFLIGHT' });
        const checked = await waitFor(actor, (snapshot) => snapshot.matches({ wizard: { 'target-options': 'idle' } })
          && Boolean(snapshot.context.document.preflight || snapshot.context.preflightError), { timeout: TIMEOUT });
        expect(checked.context.preflightError).toBeNull();
        expect(checked.context.document.preflight!.result.existing).toEqual([]);
        expect(approvalProblems(checked.context.document)).toEqual([]);
        actor.send({ type: 'APPROVE', drops: [] });
        actor.send({ type: 'NEXT' });
        expect(step(actor)).toBe('create-schemas');

        // 11 Create Schemas: nothing has run until it is started.
        expect(actor.getSnapshot().context.document.execution).toBeNull();
        actor.send({ type: 'START_EXECUTION' });
        const executed = await waitFor(actor, (snapshot) => (snapshot.matches({ wizard: { 'create-schemas': 'idle' } })
          && Boolean(snapshot.context.document.execution?.status)) || Boolean(snapshot.context.executionError), { timeout: TIMEOUT });
        expect(executed.context.executionError).toBeNull();
        expect(executed.context.document.execution!.status).toBe('completed');

        // 12 Create Target Results: read back from the backend's journal.
        actor.send({ type: 'NEXT' });
        const results = await waitFor(actor, (snapshot) => snapshot.matches({ wizard: { 'create-results': 'idle' } }), { timeout: TIMEOUT });
        const state = results.context.executionState!;
        expect(state.items.every((item) => item.status === 'succeeded')).toBe(true);
        expect(state.verification!.failed).toBe(0);
        expect(state.verification!.passed).toBeGreaterThan(0);
        actor.send({ type: 'SAVE' });
        const saved = await waitFor(actor, (snapshot) => snapshot.matches({ persistence: 'idle' })
          && snapshot.context.edits === snapshot.context.savedEdits, { timeout: TIMEOUT });
        expect(saved.context.saveError).toBeNull();

        // Reopening restores the step and the results without starting a job or needing a password.
        const reopened = readProject(await migrationsApi.open(document.project.id));
        expect(JSON.stringify(reopened)).not.toContain(password);
        const restored = createActor(migrationMachine, { input: { document: reopened } }).start();
        expect(restored.getSnapshot().context.document.currentStep).toBe('create-results');
        expect(restored.getSnapshot().context.document.executions).toHaveLength(1);
        expect(restored.getSnapshot().context.edits).toBe(0);
        expect(includedObjects(restored.getSnapshot().context.document).length).toBe(includedObjects(saved.context.document).length);
        restored.send({ type: 'GOTO', step: 'reverse-engineer' });
        expect(restored.getSnapshot().matches({ wizard: { 'reverse-engineer': 'done' } })).toBe(true);
        restored.stop();
      } finally {
        const { sessions } = actor.getSnapshot().context;
        actor.stop();
        for (const session of Object.values(sessions)) if (session) await sqlApi.closeSession(session.sessionId);
        const final = actor.getSnapshot().context.document;
        if (final.execution) await dropTestNamespaces(final, find(pair.target).id);
        await migrationsApi.remove(document.project.id);
      }
    }, TIMEOUT * 3);
  }
});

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
 * Opt-in live run of migration steps 01-07: the real state machine, its real actors and a running backend.
 *
 *   MIGRATION_LIVE_API=1 VITE_API_URL=http://127.0.0.1:8000 MIGRATION_LIVE_PASSWORD=... \
 *   MIGRATION_LIVE_PAIRS="mysql-a>mssql-b:shop;mssql-a>mysql-b:dbo" npx vitest run tests/migration-live.test.tsx
 *
 * Each pair names two saved connections (source>target) and the source schemas to select. Only catalogs are read;
 * nothing is written to any database. Projects created by the run are deleted at the end.
 */

import { describe, expect, it } from 'vitest';
import { createActor, waitFor } from 'xstate';
import { migrationsApi } from '../src/api/migrationsApi';
import { sqlApi } from '../src/api/sqlApi';
import { migrationMachine, type MigrationActor } from '../src/migration/migrationMachine';
import { includedObjects, readProject } from '../src/migration/project';

const live = process.env.MIGRATION_LIVE_API === '1';
const password = process.env.MIGRATION_LIVE_PASSWORD ?? '';
const pairs = (process.env.MIGRATION_LIVE_PAIRS ?? '').split(';').filter(Boolean).map((pair) => {
  const [route, schemas = ''] = pair.split(':');
  const [source, target] = route.split('>');
  return { source, target, schemas: schemas.split(',').filter(Boolean) };
});
const TIMEOUT = 120_000;
const step = (actor: MigrationActor) => actor.getSnapshot().context.document.currentStep;

describe.skipIf(!live)('migration steps 01-07 against a live backend', () => {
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
      try {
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
        expect(actor.getSnapshot().can({ type: 'NEXT' })).toBe(true);
        actor.send({ type: 'NEXT' });
        const read = await waitFor(actor, (snapshot) => snapshot.matches({ wizard: { 'reverse-engineer': 'done' } })
          || snapshot.matches({ wizard: { 'reverse-engineer': 'failed' } }), { timeout: TIMEOUT });
        expect(read.context.jobError).toBeFalsy();
        expect(read.context.document.introspection?.result.schemas.map((schema) => schema.name).sort()).toEqual([...pair.schemas].sort());
        actor.send({ type: 'NEXT' });
        expect(step(actor)).toBe('source-objects');
        expect(includedObjects(actor.getSnapshot().context.document).length).toBeGreaterThan(0);
        actor.send({ type: 'SAVE' });
        const saved = await waitFor(actor, (snapshot) => snapshot.matches({ persistence: 'idle' })
          && snapshot.context.edits === snapshot.context.savedEdits, { timeout: TIMEOUT });
        expect(saved.context.saveError).toBeNull();

        // Reopening restores the step and the results without starting a job or needing a password.
        const reopened = readProject(await migrationsApi.open(document.project.id));
        expect(JSON.stringify(reopened)).not.toContain(password);
        const restored = createActor(migrationMachine, { input: { document: reopened } }).start();
        expect(restored.getSnapshot().context.document.currentStep).toBe('source-objects');
        expect(restored.getSnapshot().context.edits).toBe(0);
        expect(includedObjects(restored.getSnapshot().context.document).length).toBe(includedObjects(saved.context.document).length);
        restored.send({ type: 'GOTO', step: 'reverse-engineer' });
        expect(restored.getSnapshot().matches({ wizard: { 'reverse-engineer': 'done' } })).toBe(true);
        restored.stop();
      } finally {
        const { sessions } = actor.getSnapshot().context;
        actor.stop();
        for (const session of Object.values(sessions)) if (session) await sqlApi.closeSession(session.sessionId);
        await migrationsApi.remove(document.project.id);
      }
    }, TIMEOUT * 3);
  }
});

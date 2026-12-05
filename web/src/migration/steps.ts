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

import type { MigrationMode, StepId } from '../models/migration';

export interface StepInfo { id: StepId; number: number; label: string; description: string }
export interface StepGroup { id: string; label: string; steps: readonly StepId[] }

/** The five groups of the Workbench-style task list, in order. Every step stays listed even when a mode skips it. */
export const STEP_GROUPS: readonly StepGroup[] = [
  { id: 'overview', label: 'Overview', steps: ['overview'] },
  { id: 'source-target', label: 'Source & Target', steps: ['source', 'target', 'fetch-schemas', 'schema-selection', 'reverse-engineer'] },
  { id: 'object-migration', label: 'Object Migration',
    steps: ['source-objects', 'migration', 'manual-editing', 'target-options', 'create-schemas', 'create-results'] },
  { id: 'data-migration', label: 'Data Migration', steps: ['transfer-setup', 'bulk-transfer'] },
  { id: 'report', label: 'Report', steps: ['report'] },
];

const INFO: Record<StepId, Omit<StepInfo, 'id' | 'number'>> = {
  overview: { label: 'Overview', description: 'What the wizard does, what it needs, and how the migration is run.' },
  source: { label: 'Source Selection', description: 'The database to read from. The wizard never writes to the source.' },
  target: { label: 'Target Selection', description: 'The server the migrated objects and rows go to. Nothing is written yet.' },
  'fetch-schemas': { label: 'Fetch Schemas List', description: 'Reads the schema lists of the source and target servers.' },
  'schema-selection': { label: 'Schemas Selection', description: 'Choose the source schemas and the target namespaces they become.' },
  'reverse-engineer': { label: 'Reverse Engineer Source', description: 'Reads the complete definitions of every object in the selected schemas.' },
  'source-objects': { label: 'Source Objects', description: 'Choose the tables, views and routines to migrate.' },
  migration: { label: 'Migration', description: 'Converts definitions and maps types for the target dialect.' },
  'manual-editing': { label: 'Manual Editing', description: 'Review and edit names, types and generated SQL.' },
  'target-options': { label: 'Target Creation Options', description: 'How objects are created, and what happens with existing ones.' },
  'create-schemas': { label: 'Create Schemas', description: 'Runs the approved statements on the target.' },
  'create-results': { label: 'Create Target Results', description: 'The outcome of every statement.' },
  'transfer-setup': { label: 'Data Transfer Setup', description: 'Tables, batching and existing-row policies for the copy.' },
  'bulk-transfer': { label: 'Bulk Data Transfer', description: 'Streams the rows to the target.' },
  report: { label: 'Migration Report', description: 'What was migrated, skipped and verified.' },
};

export const STEPS: readonly StepInfo[] = STEP_GROUPS.flatMap((group) => group.steps).map((id, index) => ({ id, number: index + 1, ...INFO[id] }));
export const stepInfo = (id: StepId): StepInfo => STEPS.find((step) => step.id === id)!;
export const stepIndex = (id: StepId) => STEPS.findIndex((step) => step.id === id);

/**
 * The last step this build implements. The steps after it (conversion, creation, transfer and reporting) are listed with
 * their place in the workflow but cannot be entered; the wizard says so instead of showing a mock screen.
 */
export const LAST_AVAILABLE_STEP: StepId = 'source-objects';
export const isStepAvailable = (id: StepId) => stepIndex(id) <= stepIndex(LAST_AVAILABLE_STEP);
export const UNAVAILABLE_REASON = 'Conversion, target creation, data transfer and reporting are not available in this build yet.';

export const MODE_LABELS: Record<MigrationMode, string> = {
  'schema-and-data': 'Schema and data',
  'schema-only': 'Schema only',
  'data-only': 'Data only',
  'sql-export': 'SQL script export',
};
export const MODE_DESCRIPTIONS: Record<MigrationMode, string> = {
  'schema-and-data': 'Create the selected objects on the target, then copy their rows.',
  'schema-only': 'Create the selected objects on the target without copying rows.',
  'data-only': 'Copy rows into tables that already exist on the target. Their compatibility is checked before any row is written.',
  'sql-export': 'Generate the target SQL as a script. Nothing is executed and no rows are copied.',
};

/** Why `mode` skips `step`, or `null` when the step applies. */
export function skipReason(mode: MigrationMode, step: StepId): string | null {
  const dataSteps: StepId[] = ['transfer-setup', 'bulk-transfer'];
  const creationSteps: StepId[] = ['migration', 'manual-editing', 'target-options', 'create-schemas', 'create-results'];
  if (mode === 'schema-only' && dataSteps.includes(step)) return 'Schema-only migrations copy no rows.';
  if (mode === 'sql-export' && dataSteps.includes(step)) return 'SQL script export never transfers data.';
  if (mode === 'sql-export' && step === 'create-results') return 'SQL script export executes nothing, so there are no results.';
  if (mode === 'data-only' && creationSteps.includes(step)) return 'Data-only migrations copy rows into existing tables and create no objects.';
  return null;
}

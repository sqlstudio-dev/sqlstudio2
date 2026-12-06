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
 * One open migration project as an XState machine.
 *
 * Two parallel regions: `wizard` (the step being shown, with the connect and job lifecycles inside their steps) and
 * `persistence` (saving the project). Navigation permissions are the guards of NEXT / BACK / GOTO, so screens ask the
 * snapshot (`snapshot.can(...)`) instead of keeping flags of their own.
 *
 * Metadata jobs run in the backend. The poller actor only watches a job: leaving a step stops watching, not the job, and
 * the job reference stays in the project so the step reconciles with the backend when it is shown again (also after a
 * restart). Results are applied only when they were produced for the current revisions; anything else is stale.
 * Restoring a project never starts a job or writes to a database.
 */

import { assign, enqueueActions, fromCallback, fromPromise, setup, type ActorRefFrom, type SnapshotFrom } from 'xstate';
import { ApiError } from '../api/apiError';
import { migrationsApi } from '../api/migrationsApi';
import { sqlApi } from '../api/sqlApi';
import type { ConvertRequest, ExecuteRequest, StartTransferRequest, TransferTableRequest } from '../api/migrationsApi';
import type {
  Approval, ConversionResult, CreationOptions, Endpoint, ExecutionReference, ExecutionState, PlanPhase, PreflightResult, TransferAnalysis,
  TransferOptions, TransferState, EndpointRole, IntrospectionResult, JobReference, JobRequest, JobStatus, MigrationMode, MigrationProjectDocument,
  NamespaceStrategy, ObjectOverride, Revisions, SchemaListResult, ServerProbe, StepId, StoredStepStatus,
} from '../models/migration';
import { FINAL_EXECUTION_STATUSES, FINAL_JOB_STATES } from '../models/migration';
import type { ConnectionProfile, SqlSession } from '../models/sql';
import {
  approvalCurrent, approvalProblems, conversionCurrent, conversionInputs, conversionReady, conversionRequest, defaultTargetName, dropsToConfirm,
  executeRequest, executionFinished, optionsKey, planFingerprint, preflightCurrent, transferApprovalCurrent, transferFinished,
  transferInputs, transferOptionsKey, transferProblems, transferRequest, transferTables, truncateToConfirm, endpointReady, introspectionCurrent, invalidateFrom,
  mappingIssues, mappingsFor, missingRequiredChecks, objectsReady, schemaListCurrent, selectionReady, sourceObjects, withOverride,
} from './project';
import { isStepAvailable, LAST_AVAILABLE_STEP, skipReason, STEPS, stepIndex } from './steps';

export interface LiveSession { sessionId: string; connectionId: string }
export type JobStep = 'fetch-schemas' | 'reverse-engineer';

export interface MigrationContext {
  document: MigrationProjectDocument;
  /** Sessions opened with the user's password in this window; never persisted. */
  sessions: Record<EndpointRole, LiveSession | null>;
  connectError: Partial<Record<EndpointRole, string>>;
  /** The job the current step watches; progress only, results live in the document. */
  job: JobStatus | null;
  jobError: string | null;
  /** Counts document edits; the project is dirty while the count differs from the one last saved. */
  edits: number;
  savedEdits: number;
  saveQueued: boolean;
  saveError: string | null;
  convertError: string | null;
  preflightError: string | null;
  /** The watched or last loaded execution, as the backend's journal reports it. */
  executionState: ExecutionState | null;
  executionError: string | null;
  /** Items a requested retry runs, and the execution it retries; set until the backend accepts the start. */
  retry: { only: string[]; of: string } | null;
  analyzeError: string | null;
  /** The watched or last loaded transfer, as the backend's journal reports it. */
  transferState: TransferState | null;
  transferError: string | null;
  /** The transfer a requested resume continues; set until the backend accepts the start. */
  resumeOf: string | null;
  /** How often a watched job's status is read, in milliseconds. */
  pollInterval: number;
}

export type MigrationEvent =
  | { type: 'NEXT' } | { type: 'BACK' } | { type: 'GOTO'; step: StepId }
  | { type: 'SET_MODE'; mode: MigrationMode }
  | { type: 'CONNECT'; role: EndpointRole; connection: ConnectionProfile; password: string }
  | { type: 'DISCONNECT'; role: EndpointRole }
  | { type: 'START_JOB' } | { type: 'CANCEL_JOB' }
  | { type: 'SET_NAMESPACE_STRATEGY'; strategy: NamespaceStrategy }
  | { type: 'SELECT_SCHEMAS'; sources: string[]; selected: boolean }
  | { type: 'RENAME_TARGET'; source: string; target: string }
  | { type: 'RESET_TARGET'; source: string }
  | { type: 'SET_OBJECTS_EXCLUDED'; keys: string[]; excluded: boolean }
  | { type: 'SAVE' }
  | { type: 'CONVERT' }
  | { type: 'SET_OVERRIDE'; key: string; change: Partial<Omit<ObjectOverride, 'editedAt'>> }
  | { type: 'RESET_OVERRIDE'; key: string }
  | { type: 'RENAMED'; name: string; revision: number }
  | { type: 'SET_CREATION_OPTIONS'; patch: Partial<CreationOptions> }
  | { type: 'PREFLIGHT' }
  | { type: 'APPROVE'; drops: string[] }
  | { type: 'REVOKE_APPROVAL' }
  | { type: 'START_EXECUTION' }
  | { type: 'CANCEL_EXECUTION' }
  | { type: 'RETRY_EXECUTION'; only: string[] }
  | { type: 'EXEC.STARTED'; ref: ExecutionReference }
  | { type: 'EXEC.PROGRESS'; state: ExecutionState }
  | { type: 'EXEC.FINISHED'; state: ExecutionState }
  | { type: 'EXEC.ERROR'; message: string }
  | { type: 'SET_TRANSFER_OPTIONS'; patch: Partial<TransferOptions> }
  | { type: 'SET_TRANSFER_EXCLUDED'; keys: string[]; excluded: boolean }
  | { type: 'ANALYZE_TRANSFER' }
  | { type: 'APPROVE_TRANSFER'; truncate: string[] }
  | { type: 'REVOKE_TRANSFER_APPROVAL' }
  | { type: 'START_TRANSFER' }
  | { type: 'RESUME_TRANSFER' }
  | { type: 'CANCEL_TRANSFER' }
  | { type: 'TRANSFER.STARTED'; ref: ExecutionReference }
  | { type: 'TRANSFER.PROGRESS'; state: TransferState }
  | { type: 'TRANSFER.FINISHED'; state: TransferState }
  | { type: 'TRANSFER.ERROR'; message: string }
  | { type: 'JOB.STARTED'; step: JobStep; ref: JobReference }
  | { type: 'JOB.PROGRESS'; job: JobStatus }
  | { type: 'JOB.FINISHED'; step: JobStep; job: JobStatus; revisions: Revisions }
  | { type: 'JOB.LOST'; message: string }
  | { type: 'JOB.ERROR'; message: string };

export interface ConnectInput { role: EndpointRole; connection: ConnectionProfile; password: string }
export interface ConnectOutput { role: EndpointRole; connection: ConnectionProfile; session: SqlSession; probe: ServerProbe }
export interface PollerInput { step: JobStep; revisions: Revisions; request?: JobRequest; resumeId?: string; interval: number }
export interface ConvertInput { request: ConvertRequest; inputs: string }
export interface ConvertOutput { result: ConversionResult; inputs: string }
export interface PreflightInput { sessionId: string; expected: { instance: string; database?: string | null }; phases: PlanPhase[]; fingerprint: string }
export interface PreflightOutput { fingerprint: string; result: PreflightResult }
export interface ExecutionInput { start?: ExecuteRequest; resumeId?: string; fingerprint: string; interval: number }
export interface AnalyzeInput { sourceSessionId: string; targetSessionId: string; tables: TransferTableRequest[]; inputs: string }
export interface AnalyzeOutput { inputs: string; analysis: TransferAnalysis }
export interface TransferInput { start?: StartTransferRequest; resumeId?: string; fingerprint: string; interval: number }
export interface SaveInput { document: MigrationProjectDocument; edits: number }
export interface SaveOutput { document: MigrationProjectDocument; edits: number }

const message = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback;
const delay = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

// -- actors ----------------------------------------------------------------------------------------------------------

/** Opens a session with the user's password and probes its server; a session whose probe fails is closed again. */
export const connectActor = fromPromise<ConnectOutput, ConnectInput>(async ({ input, signal }) => {
  const session = await sqlApi.createSession(input.connection.id, input.password, input.connection);
  try {
    signal.throwIfAborted();
    const probed = await migrationsApi.probe(session.sessionId, input.role, signal);
    if (probed.type === 'error') throw new Error(probed.error.message);
    return { role: input.role, connection: input.connection, session, probe: probed.probe };
  } catch (error) {
    void sqlApi.closeSession(session.sessionId).catch(() => undefined);
    throw error;
  }
});

/** Starts (or resumes watching) a backend job and reports its progress until it is final. Stopping it stops watching only. */
export const jobPollerActor = fromCallback<MigrationEvent, PollerInput>(({ sendBack, input }) => {
  const controller = new AbortController();
  const { signal } = controller;
  void (async () => {
    try {
      let job: JobStatus;
      if (input.resumeId) {
        job = await migrationsApi.job(input.resumeId, false, signal);
      } else {
        job = (await migrationsApi.startJob(input.request!, signal)).job;
        sendBack({ type: 'JOB.STARTED', step: input.step, ref: { id: job.id, key: job.key, startedAt: job.createdAt, revisions: input.revisions } });
      }
      while (!FINAL_JOB_STATES.includes(job.status)) {
        sendBack({ type: 'JOB.PROGRESS', job });
        await delay(input.interval, signal);
        job = await migrationsApi.job(job.id, false, signal);
      }
      const final = await migrationsApi.job(job.id, true, signal);
      sendBack({ type: 'JOB.FINISHED', step: input.step, job: final, revisions: input.revisions });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 404 && input.resumeId) sendBack({ type: 'JOB.LOST', message: error.message });
      else sendBack({ type: 'JOB.ERROR', message: message(error, 'The backend could not run the job.') });
    }
  })();
  return () => controller.abort();
});

/** Asks the backend to stop a job. The job reports `cancelled` only once it has actually stopped. */
export const cancelJobActor = fromPromise<void, { jobId: string | undefined }>(async ({ input }) => {
  if (input.jobId) await migrationsApi.cancelJob(input.jobId);
});

/** Converts the chosen objects for the target (step 08). Reads catalogs only; nothing is executed. */
export const convertActor = fromPromise<ConvertOutput, ConvertInput>(async ({ input, signal }) => ({
  result: await migrationsApi.convert(input.request, signal), inputs: input.inputs,
}));

/** Checks the target for the plan: identity, privileges, existing objects. Reads catalogs only. */
export const preflightActor = fromPromise<PreflightOutput, PreflightInput>(async ({ input, signal }) => ({
  fingerprint: input.fingerprint,
  result: await migrationsApi.preflight({ sessionId: input.sessionId, expected: input.expected, phases: input.phases }, signal),
}));

/**
 * Starts an approved execution, or resumes watching one, until its journal reports a final status. Stopping the actor stops
 * watching only: the backend keeps running the statements and keeps their journal.
 */
export const executionActor = fromCallback<MigrationEvent, ExecutionInput>(({ sendBack, input }) => {
  const controller = new AbortController();
  const { signal } = controller;
  void (async () => {
    try {
      let id = input.resumeId;
      if (!id) {
        const started = await migrationsApi.startExecution(input.start!, signal);
        id = started.execution.id;
        sendBack({ type: 'EXEC.STARTED', ref: { id, key: input.start!.key, fingerprint: input.fingerprint, startedAt: new Date().toISOString(),
          status: null, retryOf: input.start!.retryOf ?? null } });
      }
      for (;;) {
        const state = await migrationsApi.execution(id, signal);
        if (FINAL_EXECUTION_STATUSES.includes(state.status)) { sendBack({ type: 'EXEC.FINISHED', state }); return; }
        sendBack({ type: 'EXEC.PROGRESS', state });
        await delay(input.interval, signal);
      }
    } catch (error) {
      if (!signal.aborted) sendBack({ type: 'EXEC.ERROR', message: message(error, 'The execution could not be started or read.') });
    }
  })();
  return () => controller.abort();
});

export const cancelExecutionActor = fromPromise<void, { id: string | undefined }>(async ({ input }) => {
  if (input.id) await migrationsApi.cancelExecution(input.id);
});

/** Reads both sides of every table to copy. Nothing is written. */
export const analyzeTransferActor = fromPromise<AnalyzeOutput, AnalyzeInput>(async ({ input, signal }) => {
  const result = await migrationsApi.analyzeTransfer({ sourceSessionId: input.sourceSessionId, targetSessionId: input.targetSessionId,
    tables: input.tables }, signal);
  return { inputs: input.inputs, analysis: { inputs: input.inputs, analyzedAt: new Date().toISOString(), ...result } };
});

/** Starts an approved transfer, or resumes watching one, until its journal reports a final status. Stopping only stops watching. */
export const transferActor = fromCallback<MigrationEvent, TransferInput>(({ sendBack, input }) => {
  const controller = new AbortController();
  const { signal } = controller;
  void (async () => {
    try {
      let id = input.resumeId;
      if (!id) {
        const started = await migrationsApi.startTransfer(input.start!, signal);
        id = started.execution.id;
        sendBack({ type: 'TRANSFER.STARTED', ref: { id, key: input.start!.key, fingerprint: input.fingerprint, startedAt: new Date().toISOString(),
          status: null, retryOf: input.start!.resumeOf } });
      }
      for (;;) {
        const state = await migrationsApi.transfer(id, signal);
        if (FINAL_EXECUTION_STATUSES.includes(state.status)) { sendBack({ type: 'TRANSFER.FINISHED', state }); return; }
        sendBack({ type: 'TRANSFER.PROGRESS', state });
        await delay(input.interval, signal);
      }
    } catch (error) {
      if (!signal.aborted) sendBack({ type: 'TRANSFER.ERROR', message: message(error, 'The transfer could not be started or read.') });
    }
  })();
  return () => controller.abort();
});

export const cancelTransferActor = fromPromise<void, { id: string | undefined }>(async ({ input }) => {
  if (input.id) await migrationsApi.cancelTransfer(input.id);
});

export const saveProjectActor = fromPromise<SaveOutput, SaveInput>(async ({ input, signal }) => ({
  document: await migrationsApi.save(input.document.project.id, input.document, input.document.project.revision, signal), edits: input.edits,
}));

// -- rules -----------------------------------------------------------------------------------------------------------

const withStatus = (steps: MigrationProjectDocument['steps'], step: StepId, status: StoredStepStatus) => ({ ...steps, [step]: status });

/** Whether the outcome of `step` allows going past it. */
export function stepGate(step: StepId, document: MigrationProjectDocument): boolean {
  switch (step) {
    case 'overview': return true;
    case 'source': return Boolean(document.source?.probe && !missingRequiredChecks(document.source.probe).length);
    case 'target': return Boolean(document.target?.probe && !missingRequiredChecks(document.target.probe).length);
    case 'fetch-schemas': return schemaListCurrent(document);
    case 'schema-selection': return selectionReady(document);
    case 'reverse-engineer': return introspectionCurrent(document);
    case 'source-objects': return objectsReady(document);
    case 'migration': return conversionCurrent(document);
    case 'manual-editing': return conversionReady(document);
    case 'target-options': return document.mode === 'sql-export' ? conversionReady(document) : approvalCurrent(document);
    case 'create-schemas': return document.mode === 'sql-export' ? conversionReady(document) : executionFinished(document);
    case 'create-results': return executionFinished(document);
    case 'transfer-setup': return transferApprovalCurrent(document);
    case 'bulk-transfer': return transferFinished(document);
    default: return false;
  }
}

/** The step NEXT leads to from `step`: the following step the mode does not skip, or `null` at the end. */
export function nextStep(step: StepId, mode: MigrationMode): StepId | null {
  return STEPS.slice(stepIndex(step) + 1).find((candidate) => !skipReason(mode, candidate.id))?.id ?? null;
}

/** Whether every step before `step` that the mode does not skip has passed its gate. */
export function canReach(step: StepId, document: MigrationProjectDocument): boolean {
  if (!isStepAvailable(step) || skipReason(document.mode, step)) return false;
  return STEPS.slice(0, stepIndex(step)).every((candidate) => skipReason(document.mode, candidate.id) || stepGate(candidate.id, document));
}

const refKeyOf = (step: JobStep) => step === 'fetch-schemas' ? 'fetchSchemas' as const : 'reverseEngineer' as const;
/** A job reference is current when the revisions its result depends on have not changed since it started. */
export function refCurrent(ref: JobReference | undefined, revisions: Revisions, step: JobStep): boolean {
  return Boolean(ref && ref.revisions.source === revisions.source
    && (step === 'fetch-schemas' ? ref.revisions.target === revisions.target : ref.revisions.selection === revisions.selection));
}
const resultFor = (step: JobStep, revisions: Revisions, current: Revisions) => revisions.source === current.source
  && (step === 'fetch-schemas' ? revisions.target === current.target : revisions.selection === current.selection);

export function pollerInput(context: MigrationContext, step: JobStep): PollerInput {
  const { document, sessions, pollInterval: interval } = context;
  const ref = document.jobs[refKeyOf(step)];
  if (ref && refCurrent(ref, document.revisions, step)) return { step, revisions: ref.revisions, resumeId: ref.id, interval };
  const { revisions } = document;
  const source = sessions.source?.sessionId ?? '';
  const key = (...parts: string[]) => [document.project.id, step, `s${revisions.source}`, `t${revisions.target}`, `x${revisions.selection}`, ...parts].join('/');
  if (step === 'fetch-schemas') {
    const target = sessions.target?.sessionId ?? null;
    return { step, revisions, interval, request: { kind: 'list-schemas', key: key(source, target ?? '-'), sourceSessionId: source, targetSessionId: target } };
  }
  const schemas = document.schemaMappings.filter((mapping) => mapping.selected).map((mapping) => mapping.source);
  return { step, revisions, interval, request: { kind: 'introspect', key: key(source), sourceSessionId: source, schemas } };
}

/** Keeps the job references that the new revisions still use. */
const keepCurrentJobs = (document: MigrationProjectDocument): MigrationProjectDocument => {
  const jobs: MigrationProjectDocument['jobs'] = {};
  for (const step of ['fetch-schemas', 'reverse-engineer'] as const) {
    const ref = document.jobs[refKeyOf(step)];
    if (ref && refCurrent(ref, document.revisions, step)) jobs[refKeyOf(step)] = ref;
  }
  return { ...document, jobs };
};

/** The project after a successful connection test, with the invalidation a change of server implies. */
export function connectedDocument(document: MigrationProjectDocument, output: ConnectOutput, testedAt: string): MigrationProjectDocument {
  const { role, connection, probe } = output;
  const previous = document[role];
  const endpoint: Endpoint = {
    connectionId: connection.id, connectionName: connection.name, engine: probe.engine, host: connection.host, port: connection.port,
    database: connection.database, username: connection.username, probe, testedAt,
  };
  const status: StoredStepStatus = missingRequiredChecks(probe).length ? 'failed'
    : probe.checks.some((check) => check.status !== 'granted') || probe.warnings.length ? 'warning' : 'completed';
  const changed = !previous?.probe || previous.connectionId !== connection.id || previous.probe.engine !== probe.engine
    || previous.probe.identity.instance !== probe.identity.instance || previous.probe.identity.database !== probe.identity.database;
  const next: MigrationProjectDocument = { ...document, [role]: endpoint, steps: withStatus(document.steps, role, status) };
  if (!changed) return next;
  if (role === 'source') {
    // A different source makes every read result and choice after it meaningless.
    const steps = invalidateFrom(next.steps, 'fetch-schemas');
    return keepCurrentJobs({ ...next, steps, revisions: { ...document.revisions, source: document.revisions.source + 1 }, schemaList: null,
      schemaMappings: [], introspection: null, excludedObjects: [], conversion: null, overrides: {} });
  }
  // A different target changes the collision checks and target names; the source objects read stay valid.
  const steps = { ...next.steps };
  for (const step of ['fetch-schemas', 'schema-selection'] as const) if (steps[step] && steps[step] !== 'pending') steps[step] = 'invalidated';
  // Edits are written for the target's dialect; another dialect makes them meaningless.
  const overrides = previous?.probe?.dialect === probe.dialect ? document.overrides : {};
  return keepCurrentJobs({ ...next, steps: invalidateFrom(steps, 'migration'), revisions: { ...document.revisions, target: document.revisions.target + 1 },
    schemaList: null, overrides });
}

/** The project after the user selected or deselected source schemas: the objects read before no longer match. */
export function selectedDocument(document: MigrationProjectDocument, sources: string[], selected: boolean): MigrationProjectDocument {
  const schemaMappings = document.schemaMappings.map((mapping) => sources.includes(mapping.source) ? { ...mapping, selected } : mapping);
  if (schemaMappings.every((mapping, index) => mapping.selected === document.schemaMappings[index].selected)) return document;
  return keepCurrentJobs({ ...document, schemaMappings, revisions: { ...document.revisions, selection: document.revisions.selection + 1 },
    steps: invalidateFrom(document.steps, 'reverse-engineer') });
}

/** The project after a job of `step` finished for the current revisions. */
export function jobResultDocument(document: MigrationProjectDocument, step: JobStep, job: JobStatus, revisions: Revisions): MigrationProjectDocument {
  const { [refKeyOf(step)]: _finished, ...jobs } = document.jobs;
  void _finished;
  // A cancelled run changes nothing but forgetting the job.
  if (job.status === 'cancelled') return { ...document, jobs };
  const succeeded = job.status === 'completed' || job.status === 'completed-with-warnings';
  const status: StoredStepStatus = job.status === 'completed' ? 'completed' : job.status === 'completed-with-warnings' ? 'warning' : 'failed';
  const base = { ...document, jobs, steps: withStatus(document.steps, step, status) };
  if (!succeeded) return base;
  const fetchedAt = job.finishedAt ?? new Date().toISOString();
  const resultStatus = job.status as 'completed' | 'completed-with-warnings';
  if (step === 'fetch-schemas') {
    const listed = { ...base, schemaList: { source: revisions.source, target: revisions.target, fetchedAt, result: job.result as SchemaListResult,
      status: resultStatus } };
    return { ...listed, schemaMappings: mappingsFor(listed) };
  }
  const result = job.result as IntrospectionResult;
  // Exclusions of objects that still exist are kept; the others are dropped with the objects.
  const known = new Set(result.schemas.flatMap(sourceObjects).map((item) => item.key));
  return { ...base, steps: invalidateFrom(base.steps, 'source-objects'), introspection: { source: revisions.source, selection: revisions.selection,
    fetchedAt, result, status: resultStatus }, excludedObjects: document.excludedObjects.filter((key) => known.has(key)) };
}

/** Only the revision and time of a save are taken from the server: edits made while saving stay unsaved. */
function savedPatch(context: MigrationContext, output: SaveOutput): Partial<MigrationContext> {
  return {
    document: { ...context.document, project: { ...context.document.project, revision: output.document.project.revision,
      modifiedAt: output.document.project.modifiedAt } },
    savedEdits: output.edits, saveError: null,
  };
}

// -- machine ---------------------------------------------------------------------------------------------------------

const AVAILABLE_STEPS = STEPS.filter((step) => isStepAvailable(step.id)).map((step) => step.id);

export const migrationMachine = setup({
  types: {
    context: {} as MigrationContext,
    events: {} as MigrationEvent,
    input: {} as { document: MigrationProjectDocument; pollInterval?: number },
  },
  actors: { connect: connectActor, jobPoller: jobPollerActor, cancelJob: cancelJobActor, saveProject: saveProjectActor, convert: convertActor,
    preflight: preflightActor, execution: executionActor, cancelExecution: cancelExecutionActor, analyzeTransfer: analyzeTransferActor,
    transfer: transferActor, cancelTransfer: cancelTransferActor },
  guards: {
    canGoNext: ({ context }, params: { step: StepId }) => {
      const next = nextStep(params.step, context.document.mode);
      return Boolean(next && isStepAvailable(next) && stepGate(params.step, context.document));
    },
    canGoNextTo: ({ context }, params: { step: StepId; to: StepId }) =>
      nextStep(params.step, context.document.mode) === params.to && isStepAvailable(params.to) && stepGate(params.step, context.document),
    dataOnly: ({ context }) => context.document.mode === 'data-only',
    canAnalyzeTransfer: ({ context }) => transferTables(context.document).length > 0 && liveSource(context) !== null && liveTarget(context) !== null,
    sameTransferInputs: ({ context }, params: { inputs: string }) => params.inputs === transferInputs(context.document),
    canApproveTransfer: ({ context, event }) => event.type === 'APPROVE_TRANSFER' && !transferProblems(context.document).length
      && JSON.stringify([...event.truncate].sort()) === JSON.stringify([...truncateToConfirm(context.document)].sort()),
    transferPending: ({ context }) => Boolean(context.document.transfer && context.document.transfer.status === null
      && context.document.transfer.fingerprint === context.document.transferAnalysis?.fingerprint),
    canStartTransfer: ({ context }) => (context.document.mode === 'schema-and-data' || context.document.mode === 'data-only')
      && transferApprovalCurrent(context.document) && liveSource(context) !== null && liveTarget(context) !== null,
    canResumeTransfer: ({ context }) => {
      const reference = context.document.transfer;
      return Boolean(reference?.status && ['partially-applied', 'cancelled', 'interrupted', 'failed'].includes(reference.status)
        && reference.fingerprint === context.document.transferAnalysis?.fingerprint)
        && transferApprovalCurrent(context.document) && liveSource(context) !== null && liveTarget(context) !== null;
    },
    canGoTo: ({ context, event }, params: { step: StepId }) =>
      event.type === 'GOTO' && event.step === params.step && canReach(params.step, context.document),
    isCurrentStep: ({ context }, params: { step: StepId }) => context.document.currentStep === params.step,
    connectingRole: ({ event }, params: { role: EndpointRole }) => event.type === 'CONNECT' && event.role === params.role,
    jobPending: ({ context }, params: { step: JobStep }) =>
      refCurrent(context.document.jobs[refKeyOf(params.step)], context.document.revisions, params.step),
    resultCurrent: ({ context }, params: { step: JobStep }) =>
      params.step === 'fetch-schemas' ? schemaListCurrent(context.document) : introspectionCurrent(context.document),
    canStartJob: ({ context }, params: { step: JobStep }) => {
      const { document, sessions } = context;
      if (!endpointReady(document.source, sessions.source?.connectionId)) return false;
      if (params.step === 'fetch-schemas') return endpointReady(document.target, sessions.target?.connectionId);
      return schemaListCurrent(document) && selectionReady(document);
    },
    finishedForCurrentRevisions: ({ context, event }, params: { outcome: 'succeeded' | 'cancelled' | 'failed' }) =>
      event.type === 'JOB.FINISHED' && resultFor(event.step, event.revisions, context.document.revisions)
      && params.outcome === (event.job.status === 'completed' || event.job.status === 'completed-with-warnings' ? 'succeeded'
        : event.job.status === 'cancelled' ? 'cancelled' : 'failed'),
    dirty: ({ context }) => context.edits !== context.savedEdits,
    conversionCurrent: ({ context }) => conversionCurrent(context.document),
    canConvert: ({ context }) => Boolean(context.document.source?.probe && context.document.target?.probe && objectsReady(context.document)),
    sameInputs: ({ context }, params: { inputs: string }) => params.inputs === conversionInputs(context.document),
    canPreflight: ({ context }) => conversionReady(context.document) && liveTarget(context) !== null,
    samePlan: ({ context }, params: { fingerprint: string }) => params.fingerprint === planFingerprint(context.document),
    canApprove: ({ context, event }) => event.type === 'APPROVE' && !approvalProblems(context.document).length
      && JSON.stringify([...event.drops].sort()) === JSON.stringify([...dropsToConfirm(context.document)].sort()),
    executionPending: ({ context }) => Boolean(context.document.execution && context.document.execution.status === null
      && context.document.execution.fingerprint === planFingerprint(context.document)),
    executionFinished: ({ context }) => executionFinished(context.document),
    canStartExecution: ({ context }) => context.document.mode !== 'sql-export' && approvalCurrent(context.document) && liveTarget(context) !== null,
    canRetry: ({ context, event }) => event.type === 'RETRY_EXECUTION' && event.only.length > 0 && context.document.mode !== 'sql-export'
      && approvalCurrent(context.document) && liveTarget(context) !== null && checkedAfterExecution(context.document),
    saveQueued: ({ context }) => context.saveQueued,
  },
  actions: {
    /**
     * The one way the project document changes: replaces it, counts the edit, and cancels backend jobs whose results the
     * new revisions no longer use (they only read, but they hold the session).
     */
    commit: enqueueActions(({ context, enqueue }, params: { document: MigrationProjectDocument }) => {
      if (params.document === context.document) return;
      for (const [key, ref] of Object.entries(context.document.jobs)) {
        const kept = params.document.jobs[key as keyof MigrationProjectDocument['jobs']];
        const step: JobStep = key === 'fetchSchemas' ? 'fetch-schemas' : 'reverse-engineer';
        if (ref && !kept && !refCurrent(ref, params.document.revisions, step)) {
          enqueue(() => { void migrationsApi.cancelJob(ref.id).catch(() => undefined); });
        }
      }
      enqueue.assign({ document: params.document, edits: context.edits + 1 });
    }),
    requestSave: enqueueActions(({ enqueue }) => enqueue.raise({ type: 'SAVE' })),
    clearJob: assign({ job: null, jobError: null }),
    closeSession: (_, params: { sessionId: string | undefined }) => {
      if (params.sessionId) void sqlApi.closeSession(params.sessionId).catch(() => undefined);
    },
    setSession: assign(({ context }, params: { role: EndpointRole; session: LiveSession | null }) => ({
      sessions: { ...context.sessions, [params.role]: params.session },
    })),
    setConnectError: assign(({ context }, params: { role: EndpointRole; error: string | undefined }) => ({
      connectError: { ...context.connectError, [params.role]: params.error },
    })),
    trackJob: assign({ job: (_, params: { job: JobStatus }) => params.job }),
    setJobError: assign({ jobError: (_, params: { message: string }) => params.message }),
    savedProject: assign(({ context }, params: { output: SaveOutput }) => savedPatch(context, params.output)),
    saveFailed: assign({ saveError: (_, params: { error: unknown }) => message(params.error, 'The project could not be saved.') }),
    setConvertError: assign({ convertError: (_, params: { message: string | null }) => params.message }),
    setPreflightError: assign({ preflightError: (_, params: { message: string | null }) => params.message }),
    setExecutionState: assign({ executionState: (_, params: { state: ExecutionState | null }) => params.state }),
    setExecutionError: assign({ executionError: (_, params: { message: string | null }) => params.message }),
    setRetry: assign({ retry: (_, params: { retry: { only: string[]; of: string } | null }) => params.retry }),
    setAnalyzeError: assign({ analyzeError: (_, params: { message: string | null }) => params.message }),
    setTransferState: assign({ transferState: (_, params: { state: TransferState | null }) => params.state }),
    setTransferError: assign({ transferError: (_, params: { message: string | null }) => params.message }),
    setResumeOf: assign({ resumeOf: (_, params: { id: string | null }) => params.id }),
  },
}).createMachine({
  id: 'migration',
  type: 'parallel',
  context: ({ input }) => ({
    document: input.document, sessions: { source: null, target: null }, connectError: {}, job: null, jobError: null,
    edits: 0, savedEdits: 0, saveQueued: false, saveError: null, convertError: null, preflightError: null, executionState: null, executionError: null,
    retry: null, analyzeError: null, transferState: null, transferError: null, resumeOf: null, pollInterval: input.pollInterval ?? 400,
  }),
  states: {
    wizard: {
      initial: 'restoring',
      on: {
        GOTO: AVAILABLE_STEPS.map((step) => ({ guard: { type: 'canGoTo' as const, params: { step } }, target: `.${step}` })),
        SET_MODE: { actions: [{ type: 'commit', params: ({ context, event }) => ({ document: { ...context.document, mode: event.mode } }) }, 'requestSave'] },
        DISCONNECT: { actions: [
          { type: 'closeSession', params: ({ context, event }) => ({ sessionId: context.sessions[event.role]?.sessionId }) },
          { type: 'setSession', params: ({ event }) => ({ role: event.role, session: null }) },
        ] },
        RENAMED: { actions: assign(({ context, event }) => ({
          document: { ...context.document, project: { ...context.document.project, name: event.name, revision: event.revision } },
        })) },
      },
      states: {
        // A restored project shows its last step. Nothing is started: jobs are only reconciled when their step is entered.
        restoring: {
          always: [
            ...AVAILABLE_STEPS.map((step) => ({ guard: { type: 'isCurrentStep' as const, params: { step } }, target: step })),
            { target: LAST_AVAILABLE_STEP },
          ],
        },
        overview: {
          entry: { type: 'commit', params: ({ context }) => ({ document: atStep(context.document, 'overview') }) },
          on: { NEXT: { guard: { type: 'canGoNext', params: { step: 'overview' } }, target: 'source', actions: 'requestSave' } },
        },
        source: {
          entry: { type: 'commit', params: ({ context }) => ({ document: atStep(context.document, 'source') }) },
          initial: 'idle',
          states: {
            idle: { on: { CONNECT: { guard: { type: 'connectingRole', params: { role: 'source' } }, target: 'connecting' } } },
            connecting: {
              entry: { type: 'setConnectError', params: { role: 'source', error: undefined } },
              invoke: {
                src: 'connect',
                input: ({ event }) => connectInput(event),
                onDone: { target: 'idle', actions: [
                  { type: 'closeSession', params: ({ context, event }) => ({ sessionId: replacedSession(context.sessions.source, event.output) }) },
                  { type: 'commit', params: ({ context, event }) => ({ document: connectedDocument(context.document, event.output, new Date().toISOString()) }) },
                  { type: 'setSession', params: ({ event }) => ({ role: 'source', session: liveSession(event.output) }) },
                  'requestSave',
                ] },
                onError: { target: 'idle', actions: { type: 'setConnectError',
                  params: ({ event }) => ({ role: 'source', error: message(event.error, 'The connection could not be tested.') }) } },
              },
            },
          },
          on: {
            NEXT: { guard: { type: 'canGoNext', params: { step: 'source' } }, target: 'target', actions: 'requestSave' },
            BACK: 'overview',
          },
        },
        target: {
          entry: { type: 'commit', params: ({ context }) => ({ document: atStep(context.document, 'target') }) },
          initial: 'idle',
          states: {
            idle: { on: { CONNECT: { guard: { type: 'connectingRole', params: { role: 'target' } }, target: 'connecting' } } },
            connecting: {
              entry: { type: 'setConnectError', params: { role: 'target', error: undefined } },
              invoke: {
                src: 'connect',
                input: ({ event }) => connectInput(event),
                onDone: { target: 'idle', actions: [
                  { type: 'closeSession', params: ({ context, event }) => ({ sessionId: replacedSession(context.sessions.target, event.output) }) },
                  { type: 'commit', params: ({ context, event }) => ({ document: connectedDocument(context.document, event.output, new Date().toISOString()) }) },
                  { type: 'setSession', params: ({ event }) => ({ role: 'target', session: liveSession(event.output) }) },
                  'requestSave',
                ] },
                onError: { target: 'idle', actions: { type: 'setConnectError',
                  params: ({ event }) => ({ role: 'target', error: message(event.error, 'The connection could not be tested.') }) } },
              },
            },
          },
          on: {
            NEXT: { guard: { type: 'canGoNext', params: { step: 'target' } }, target: 'fetch-schemas', actions: 'requestSave' },
            BACK: 'source',
          },
        },
        'fetch-schemas': {
          entry: [{ type: 'commit', params: ({ context }) => ({ document: atStep(context.document, 'fetch-schemas') }) }, 'clearJob'],
          initial: 'checking',
          states: {
            checking: {
              always: [
                { guard: { type: 'jobPending', params: { step: 'fetch-schemas' } }, target: 'running' },
                { guard: { type: 'resultCurrent', params: { step: 'fetch-schemas' } }, target: 'done' },
                // Listing schemas only reads catalogs, so entering the step starts it when both connections are live.
                { guard: { type: 'canStartJob', params: { step: 'fetch-schemas' } }, target: 'running' },
                { target: 'idle' },
              ],
            },
            idle: {}, done: {}, failed: {},
            running: {
              initial: 'active',
              invoke: { src: 'jobPoller', input: ({ context }) => pollerInput(context, 'fetch-schemas') },
              states: {
                active: { on: { CANCEL_JOB: 'cancelling' } },
                cancelling: { invoke: { src: 'cancelJob', input: ({ context }) => ({ jobId: context.job?.id ?? context.document.jobs.fetchSchemas?.id }),
                  onError: { actions: { type: 'setJobError', params: ({ event }) => ({ message: message(event.error, 'The cancel request failed.') }) } } } },
              },
              on: {
                // One job per step: a second start while one is being started or watched is ignored.
                START_JOB: { actions: [] },
                'JOB.STARTED': { actions: [{ type: 'commit', params: ({ context, event }) => ({ document: { ...context.document,
                  jobs: { ...context.document.jobs, fetchSchemas: event.ref } } }) }, 'requestSave'] },
                'JOB.PROGRESS': { actions: { type: 'trackJob', params: ({ event }) => ({ job: event.job }) } },
                'JOB.FINISHED': [
                  { guard: { type: 'finishedForCurrentRevisions', params: { outcome: 'succeeded' } }, target: 'done', actions: [
                    { type: 'trackJob', params: ({ event }) => ({ job: event.job }) },
                    { type: 'commit', params: ({ context, event }) => ({ document: jobResultDocument(context.document, 'fetch-schemas', event.job, event.revisions) }) },
                    'requestSave'] },
                  { guard: { type: 'finishedForCurrentRevisions', params: { outcome: 'cancelled' } }, target: 'idle', actions: [
                    { type: 'trackJob', params: ({ event }) => ({ job: event.job }) },
                    { type: 'commit', params: ({ context, event }) => ({ document: jobResultDocument(context.document, 'fetch-schemas', event.job, event.revisions) }) },
                    'requestSave'] },
                  { guard: { type: 'finishedForCurrentRevisions', params: { outcome: 'failed' } }, target: 'failed', actions: [
                    { type: 'trackJob', params: ({ event }) => ({ job: event.job }) },
                    { type: 'setJobError', params: ({ event }) => ({ message: jobFailure(event.job) }) },
                    { type: 'commit', params: ({ context, event }) => ({ document: jobResultDocument(context.document, 'fetch-schemas', event.job, event.revisions) }) },
                    'requestSave'] },
                  // A result for revisions that changed meanwhile is stale: it is dropped and the step offers a new run.
                  { target: 'idle', actions: [{ type: 'commit', params: ({ context }) => ({ document: keepCurrentJobs(context.document) }) }, 'clearJob'] },
                ],
                'JOB.LOST': { target: 'failed', actions: [
                  { type: 'setJobError', params: ({ event }) => ({ message: `Interrupted. ${event.message} Run it again.` }) },
                  { type: 'commit', params: ({ context }) => ({ document: lostJobDocument(context.document, 'fetch-schemas') }) }, 'requestSave'] },
                'JOB.ERROR': { target: 'failed', actions: { type: 'setJobError', params: ({ event }) => ({ message: event.message }) } },
              },
            },
          },
          on: {
            START_JOB: { guard: { type: 'canStartJob', params: { step: 'fetch-schemas' } }, target: '.running', actions: 'clearJob' },
            NEXT: { guard: { type: 'canGoNext', params: { step: 'fetch-schemas' } }, target: 'schema-selection', actions: 'requestSave' },
            BACK: 'target',
          },
        },
        'schema-selection': {
          entry: { type: 'commit', params: ({ context }) => ({ document: atStep(context.document, 'schema-selection') }) },
          on: {
            NEXT: { guard: { type: 'canGoNext', params: { step: 'schema-selection' } }, target: 'reverse-engineer', actions: [
              { type: 'commit', params: ({ context }) => ({ document: { ...context.document, steps: withStatus(context.document.steps, 'schema-selection',
                mappingIssues(context.document).some((issue) => issue.severity === 'warning') ? 'warning' : 'completed') } }) },
              'requestSave'] },
            BACK: 'fetch-schemas',
            SET_NAMESPACE_STRATEGY: { actions: { type: 'commit', params: ({ context, event }) => {
              const changed = { ...context.document, namespaceStrategy: event.strategy };
              return { document: { ...changed, schemaMappings: changed.schemaMappings.map((mapping) =>
                mapping.targetEdited ? mapping : { ...mapping, target: defaultTargetName(mapping.source, changed) }) } };
            } } },
            SELECT_SCHEMAS: { actions: { type: 'commit', params: ({ context, event }) => ({ document: selectedDocument(context.document, event.sources, event.selected) }) } },
            RENAME_TARGET: { actions: { type: 'commit', params: ({ context, event }) => ({ document: { ...context.document,
              schemaMappings: context.document.schemaMappings.map((mapping) => mapping.source === event.source
                ? { ...mapping, target: event.target, targetEdited: true } : mapping),
              steps: invalidateFrom(context.document.steps, 'migration') } }) } },
            RESET_TARGET: { actions: { type: 'commit', params: ({ context, event }) => ({ document: { ...context.document,
              schemaMappings: context.document.schemaMappings.map((mapping) => mapping.source === event.source
                ? { ...mapping, target: defaultTargetName(mapping.source, context.document), targetEdited: false } : mapping) } }) } },
          },
        },
        'reverse-engineer': {
          entry: [{ type: 'commit', params: ({ context }) => ({ document: atStep(context.document, 'reverse-engineer') }) }, 'clearJob'],
          initial: 'checking',
          states: {
            checking: {
              always: [
                { guard: { type: 'jobPending', params: { step: 'reverse-engineer' } }, target: 'running' },
                { guard: { type: 'resultCurrent', params: { step: 'reverse-engineer' } }, target: 'done' },
                { guard: { type: 'canStartJob', params: { step: 'reverse-engineer' } }, target: 'running' },
                { target: 'idle' },
              ],
            },
            idle: {}, done: {}, failed: {},
            running: {
              initial: 'active',
              invoke: { src: 'jobPoller', input: ({ context }) => pollerInput(context, 'reverse-engineer') },
              states: {
                active: { on: { CANCEL_JOB: 'cancelling' } },
                cancelling: { invoke: { src: 'cancelJob', input: ({ context }) => ({ jobId: context.job?.id ?? context.document.jobs.reverseEngineer?.id }),
                  onError: { actions: { type: 'setJobError', params: ({ event }) => ({ message: message(event.error, 'The cancel request failed.') }) } } } },
              },
              on: {
                // One job per step: a second start while one is being started or watched is ignored.
                START_JOB: { actions: [] },
                'JOB.STARTED': { actions: [{ type: 'commit', params: ({ context, event }) => ({ document: { ...context.document,
                  jobs: { ...context.document.jobs, reverseEngineer: event.ref } } }) }, 'requestSave'] },
                'JOB.PROGRESS': { actions: { type: 'trackJob', params: ({ event }) => ({ job: event.job }) } },
                'JOB.FINISHED': [
                  { guard: { type: 'finishedForCurrentRevisions', params: { outcome: 'succeeded' } }, target: 'done', actions: [
                    { type: 'trackJob', params: ({ event }) => ({ job: event.job }) },
                    { type: 'commit', params: ({ context, event }) => ({ document: jobResultDocument(context.document, 'reverse-engineer', event.job, event.revisions) }) },
                    'requestSave'] },
                  { guard: { type: 'finishedForCurrentRevisions', params: { outcome: 'cancelled' } }, target: 'idle', actions: [
                    { type: 'trackJob', params: ({ event }) => ({ job: event.job }) },
                    { type: 'commit', params: ({ context, event }) => ({ document: jobResultDocument(context.document, 'reverse-engineer', event.job, event.revisions) }) },
                    'requestSave'] },
                  { guard: { type: 'finishedForCurrentRevisions', params: { outcome: 'failed' } }, target: 'failed', actions: [
                    { type: 'trackJob', params: ({ event }) => ({ job: event.job }) },
                    { type: 'setJobError', params: ({ event }) => ({ message: jobFailure(event.job) }) },
                    { type: 'commit', params: ({ context, event }) => ({ document: jobResultDocument(context.document, 'reverse-engineer', event.job, event.revisions) }) },
                    'requestSave'] },
                  { target: 'idle', actions: [{ type: 'commit', params: ({ context }) => ({ document: keepCurrentJobs(context.document) }) }, 'clearJob'] },
                ],
                'JOB.LOST': { target: 'failed', actions: [
                  { type: 'setJobError', params: ({ event }) => ({ message: `Interrupted. ${event.message} Run it again.` }) },
                  { type: 'commit', params: ({ context }) => ({ document: lostJobDocument(context.document, 'reverse-engineer') }) }, 'requestSave'] },
                'JOB.ERROR': { target: 'failed', actions: { type: 'setJobError', params: ({ event }) => ({ message: event.message }) } },
              },
            },
          },
          on: {
            START_JOB: { guard: { type: 'canStartJob', params: { step: 'reverse-engineer' } }, target: '.running', actions: 'clearJob' },
            NEXT: { guard: { type: 'canGoNext', params: { step: 'reverse-engineer' } }, target: 'source-objects', actions: 'requestSave' },
            BACK: 'schema-selection',
          },
        },
        'source-objects': {
          entry: { type: 'commit', params: ({ context }) => ({ document: atStep(context.document, 'source-objects') }) },
          on: {
            NEXT: [
              // Data only: rows go into existing tables, so the object steps are skipped.
              { guard: { type: 'canGoNextTo', params: { step: 'source-objects', to: 'transfer-setup' } }, target: 'transfer-setup', actions: 'requestSave' },
              { guard: { type: 'canGoNextTo', params: { step: 'source-objects', to: 'migration' } }, target: 'migration', actions: 'requestSave' },
            ],
            BACK: 'reverse-engineer',
            SET_OBJECTS_EXCLUDED: { actions: { type: 'commit', params: ({ context, event }) => {
              const excluded = new Set(context.document.excludedObjects);
              for (const key of event.keys) if (event.excluded) excluded.add(key); else excluded.delete(key);
              return { document: { ...context.document, excludedObjects: [...excluded].sort(),
                steps: invalidateFrom(withStatus(context.document.steps, 'source-objects', 'completed'), 'migration') } };
            } } },
          },
        },
        migration: {
          entry: { type: 'commit', params: ({ context }) => ({ document: atStep(context.document, 'migration') }) },
          initial: 'checking',
          states: {
            checking: {
              always: [
                { guard: 'conversionCurrent', target: 'done' },
                // Converting reads nothing from a database and writes nothing, so entering the step converts.
                { guard: 'canConvert', target: 'converting' },
                { target: 'idle' },
              ],
            },
            idle: {}, done: {}, failed: {},
            converting: {
              invoke: {
                src: 'convert',
                input: ({ context }) => ({ request: conversionRequest(context.document, context.sessions), inputs: conversionInputs(context.document) }),
                onDone: [
                  { guard: { type: 'sameInputs', params: ({ event }) => ({ inputs: event.output.inputs }) }, target: 'done', actions: [
                    { type: 'commit', params: ({ context, event }) => ({ document: convertedDocument(context.document, event.output) }) },
                    { type: 'setConvertError', params: { message: null } }, 'requestSave'] },
                  // The inputs changed while converting (an edit, an exclusion): convert again.
                  { target: 'converting', reenter: true },
                ],
                onError: { target: 'failed', actions: { type: 'setConvertError',
                  params: ({ event }) => ({ message: message(event.error, 'The objects could not be converted.') }) } },
              },
            },
          },
          on: {
            CONVERT: { guard: 'canConvert', target: '.converting', reenter: true },
            NEXT: { guard: { type: 'canGoNext', params: { step: 'migration' } }, target: 'manual-editing', actions: 'requestSave' },
            BACK: 'source-objects',
          },
        },
        'manual-editing': {
          entry: { type: 'commit', params: ({ context }) => ({ document: atStep(context.document, 'manual-editing') }) },
          initial: 'checking',
          states: {
            checking: {
              always: [
                { guard: 'conversionCurrent', target: 'done' },
                // Converting reads nothing from a database and writes nothing, so entering the step converts.
                { guard: 'canConvert', target: 'converting' },
                { target: 'idle' },
              ],
            },
            idle: {}, done: {}, failed: {},
            converting: {
              invoke: {
                src: 'convert',
                input: ({ context }) => ({ request: conversionRequest(context.document, context.sessions), inputs: conversionInputs(context.document) }),
                onDone: [
                  { guard: { type: 'sameInputs', params: ({ event }) => ({ inputs: event.output.inputs }) }, target: 'done', actions: [
                    { type: 'commit', params: ({ context, event }) => ({ document: convertedDocument(context.document, event.output) }) },
                    { type: 'setConvertError', params: { message: null } }, 'requestSave'] },
                  // The inputs changed while converting (an edit, an exclusion): convert again.
                  { target: 'converting', reenter: true },
                ],
                onError: { target: 'failed', actions: { type: 'setConvertError',
                  params: ({ event }) => ({ message: message(event.error, 'The objects could not be converted.') }) } },
              },
            },
          },
          on: {
            CONVERT: { guard: 'canConvert', target: '.converting', reenter: true },
            // Every edit is converted and validated again at once; the results replace the previous ones.
            SET_OVERRIDE: [
              { guard: 'canConvert', target: '.converting', reenter: true,
                actions: { type: 'commit', params: ({ context, event }) => ({ document: withOverride(context.document, event.key, event.change) }) } },
              { actions: { type: 'commit', params: ({ context, event }) => ({ document: withOverride(context.document, event.key, event.change) }) } },
            ],
            RESET_OVERRIDE: [
              { guard: 'canConvert', target: '.converting', reenter: true,
                actions: { type: 'commit', params: ({ context, event }) => ({ document: withOverride(context.document, event.key, null) }) } },
              { actions: { type: 'commit', params: ({ context, event }) => ({ document: withOverride(context.document, event.key, null) }) } },
            ],
            NEXT: { guard: { type: 'canGoNext', params: { step: 'manual-editing' } }, target: 'target-options', actions: 'requestSave' },
            BACK: 'migration',
          },
        },
        'target-options': {
          entry: { type: 'commit', params: ({ context }) => ({ document: atStep(context.document, 'target-options') }) },
          initial: 'idle',
          states: {
            idle: {},
            checking: {
              invoke: {
                src: 'preflight',
                input: ({ context }) => preflightInput(context),
                onDone: [
                  { guard: { type: 'samePlan', params: ({ event }) => ({ fingerprint: event.output.fingerprint }) }, target: 'idle', actions: [
                    { type: 'commit', params: ({ context, event }) => ({ document: { ...context.document,
                      preflight: { fingerprint: event.output.fingerprint, result: event.output.result } } }) },
                    { type: 'setPreflightError', params: { message: null } }, 'requestSave'] },
                  { target: 'idle' },
                ],
                onError: { target: 'idle', actions: { type: 'setPreflightError', params: ({ event }) => ({ message: message(event.error, 'The target could not be checked.') }) } },
              },
            },
          },
          on: {
            // Changing an option voids the approval: it was given for the old options.
            SET_CREATION_OPTIONS: { actions: [{ type: 'commit', params: ({ context, event }) => ({ document: { ...context.document,
              creation: { ...context.document.creation, ...event.patch }, approval: null } }) }, 'requestSave'] },
            PREFLIGHT: { guard: 'canPreflight', target: '.checking' },
            APPROVE: { guard: 'canApprove', actions: [{ type: 'commit', params: ({ context, event }) => ({ document: { ...context.document,
              approval: approvalFor(context.document, event.drops) } }) }, 'requestSave'] },
            REVOKE_APPROVAL: { actions: [{ type: 'commit', params: ({ context }) => ({ document: { ...context.document, approval: null } }) }, 'requestSave'] },
            NEXT: { guard: { type: 'canGoNext', params: { step: 'target-options' } }, target: 'create-schemas', actions: 'requestSave' },
            BACK: 'manual-editing',
          },
        },
        'create-schemas': {
          entry: [{ type: 'commit', params: ({ context }) => ({ document: atStep(context.document, 'create-schemas') }) },
            { type: 'setExecutionError', params: { message: null } }],
          initial: 'checking',
          states: {
            checking: {
              always: [
                // An execution that was running when the project closed is watched again; nothing is started on entry.
                { guard: 'executionPending', target: 'watching' },
                { target: 'idle' },
              ],
            },
            idle: {},
            watching: {
              initial: 'active',
              invoke: { src: 'execution', input: ({ context }) => executionInput(context) },
              states: {
                active: { on: { CANCEL_EXECUTION: 'cancelling' } },
                cancelling: { invoke: { src: 'cancelExecution', input: ({ context }) => ({ id: context.document.execution?.id }),
                  onError: { actions: { type: 'setExecutionError', params: ({ event }) => ({ message: message(event.error, 'The cancel request failed.') }) } } } },
              },
              on: {
                // One execution at a time: a second start while one is starting or running is ignored.
                START_EXECUTION: { actions: [] },
                'EXEC.STARTED': { actions: [{ type: 'setRetry', params: { retry: null } },
                  { type: 'commit', params: ({ context, event }) => ({ document: { ...context.document, execution: event.ref } }) }, 'requestSave'] },
                'EXEC.PROGRESS': { actions: { type: 'setExecutionState', params: ({ event }) => ({ state: event.state }) } },
                'EXEC.FINISHED': { target: 'idle', actions: [{ type: 'setExecutionState', params: ({ event }) => ({ state: event.state }) },
                  { type: 'commit', params: ({ context, event }) => ({ document: finishedDocument(context.document, event.state) }) }, 'requestSave'] },
                'EXEC.ERROR': { target: 'idle', actions: [{ type: 'setRetry', params: { retry: null } },
                  { type: 'setExecutionError', params: ({ event }) => ({ message: event.message }) }] },
              },
            },
          },
          on: {
            START_EXECUTION: { guard: 'canStartExecution', target: '.watching', actions: { type: 'setExecutionError', params: { message: null } } },
            NEXT: { guard: { type: 'canGoNext', params: { step: 'create-schemas' } }, target: 'create-results', actions: 'requestSave' },
            BACK: 'target-options',
          },
        },
        'create-results': {
          entry: { type: 'commit', params: ({ context }) => ({ document: atStep(context.document, 'create-results') }) },
          initial: 'loading',
          states: {
            loading: {
              // The journal in the backend is the record of what happened; it is read, never recomputed here.
              invoke: { src: 'execution', input: ({ context }) => ({ resumeId: context.document.execution?.id, fingerprint: context.document.execution?.fingerprint ?? '',
                interval: context.pollInterval }) },
              on: {
                'EXEC.FINISHED': { target: 'idle', actions: { type: 'setExecutionState', params: ({ event }) => ({ state: event.state }) } },
                'EXEC.PROGRESS': { actions: { type: 'setExecutionState', params: ({ event }) => ({ state: event.state }) } },
                'EXEC.ERROR': { target: 'idle', actions: { type: 'setExecutionError', params: ({ event }) => ({ message: event.message }) } },
              },
            },
            idle: {},
            checking: {
              invoke: {
                src: 'preflight',
                input: ({ context }) => preflightInput(context),
                onDone: [
                  { guard: { type: 'samePlan', params: ({ event }) => ({ fingerprint: event.output.fingerprint }) }, target: 'idle', actions: [
                    { type: 'commit', params: ({ context, event }) => ({ document: { ...context.document,
                      preflight: { fingerprint: event.output.fingerprint, result: event.output.result } } }) },
                    { type: 'setPreflightError', params: { message: null } }, 'requestSave'] },
                  { target: 'idle' },
                ],
                onError: { target: 'idle', actions: { type: 'setPreflightError', params: ({ event }) => ({ message: message(event.error, 'The target could not be checked.') }) } },
              },
            },
          },
          on: {
            PREFLIGHT: { guard: 'canPreflight', target: '.checking' },
            // A retry runs only what did not take effect, after the target was checked again, and asks the backend to skip nothing else.
            RETRY_EXECUTION: { guard: 'canRetry', target: '#migration.wizard.create-schemas.watching',
              actions: { type: 'setRetry', params: ({ context, event }) => ({ retry: { only: event.only, of: context.document.execution!.id } }) } },
            NEXT: { guard: { type: 'canGoNextTo', params: { step: 'create-results', to: 'transfer-setup' } }, target: 'transfer-setup', actions: 'requestSave' },
            BACK: 'create-schemas',
          },
        },
        'transfer-setup': {
          entry: { type: 'commit', params: ({ context }) => ({ document: atStep(context.document, 'transfer-setup') }) },
          initial: 'idle',
          states: {
            idle: {},
            analyzing: {
              invoke: {
                src: 'analyzeTransfer',
                input: ({ context }) => ({ sourceSessionId: liveSource(context)!, targetSessionId: liveTarget(context)!,
                  tables: transferTables(context.document), inputs: transferInputs(context.document) }),
                onDone: [
                  { guard: { type: 'sameTransferInputs', params: ({ event }) => ({ inputs: event.output.inputs }) }, target: 'idle', actions: [
                    { type: 'commit', params: ({ context, event }) => ({ document: { ...context.document, transferAnalysis: event.output.analysis } }) },
                    { type: 'setAnalyzeError', params: { message: null } }, 'requestSave'] },
                  { target: 'idle' },
                ],
                onError: { target: 'idle', actions: { type: 'setAnalyzeError', params: ({ event }) => ({ message: message(event.error, 'The tables could not be analyzed.') }) } },
              },
            },
          },
          on: {
            // An approval was given for the old options or tables; it does not carry over.
            SET_TRANSFER_OPTIONS: { actions: [{ type: 'commit', params: ({ context, event }) => ({ document: { ...context.document,
              transferOptions: { ...context.document.transferOptions, ...event.patch }, transferApproval: null } }) }, 'requestSave'] },
            SET_TRANSFER_EXCLUDED: { actions: [{ type: 'commit', params: ({ context, event }) => {
              const excluded = new Set(context.document.transferExcluded);
              for (const key of event.keys) if (event.excluded) excluded.add(key); else excluded.delete(key);
              return { document: { ...context.document, transferExcluded: [...excluded].sort(), transferApproval: null } };
            } }, 'requestSave'] },
            ANALYZE_TRANSFER: { guard: 'canAnalyzeTransfer', target: '.analyzing' },
            APPROVE_TRANSFER: { guard: 'canApproveTransfer', actions: [{ type: 'commit', params: ({ context, event }) => ({ document: { ...context.document,
              transferApproval: { fingerprint: context.document.transferAnalysis!.fingerprint, optionsKey: transferOptionsKey(context.document.transferOptions),
                approvedAt: new Date().toISOString(), truncate: [...event.truncate].sort() } } }) }, 'requestSave'] },
            REVOKE_TRANSFER_APPROVAL: { actions: [{ type: 'commit', params: ({ context }) => ({ document: { ...context.document, transferApproval: null } }) }, 'requestSave'] },
            NEXT: { guard: { type: 'canGoNext', params: { step: 'transfer-setup' } }, target: 'bulk-transfer', actions: 'requestSave' },
            BACK: [{ guard: 'dataOnly', target: 'source-objects' }, { target: 'create-results' }],
          },
        },
        'bulk-transfer': {
          entry: [{ type: 'commit', params: ({ context }) => ({ document: atStep(context.document, 'bulk-transfer') }) },
            { type: 'setTransferError', params: { message: null } }],
          initial: 'checking',
          states: {
            checking: {
              always: [
                // A transfer that was running when the project closed is watched again; nothing starts on entry.
                { guard: 'transferPending', target: 'watching' },
                { target: 'idle' },
              ],
            },
            idle: {},
            watching: {
              initial: 'active',
              invoke: { src: 'transfer', input: ({ context }) => transferInput(context) },
              states: {
                active: { on: { CANCEL_TRANSFER: 'cancelling' } },
                cancelling: { invoke: { src: 'cancelTransfer', input: ({ context }) => ({ id: context.document.transfer?.id }),
                  onError: { actions: { type: 'setTransferError', params: ({ event }) => ({ message: message(event.error, 'The cancel request failed.') }) } } } },
              },
              on: {
                START_TRANSFER: { actions: [] },
                RESUME_TRANSFER: { actions: [] },
                'TRANSFER.STARTED': { actions: [{ type: 'setResumeOf', params: { id: null } },
                  { type: 'commit', params: ({ context, event }) => ({ document: { ...context.document, transfer: event.ref } }) }, 'requestSave'] },
                'TRANSFER.PROGRESS': { actions: { type: 'setTransferState', params: ({ event }) => ({ state: event.state }) } },
                'TRANSFER.FINISHED': { target: 'idle', actions: [{ type: 'setTransferState', params: ({ event }) => ({ state: event.state }) },
                  { type: 'commit', params: ({ context, event }) => ({ document: transferredDocument(context.document, event.state) }) }, 'requestSave'] },
                'TRANSFER.ERROR': { target: 'idle', actions: [{ type: 'setResumeOf', params: { id: null } },
                  { type: 'setTransferError', params: ({ event }) => ({ message: event.message }) }] },
              },
            },
          },
          on: {
            START_TRANSFER: { guard: 'canStartTransfer', target: '.watching', actions: { type: 'setTransferError', params: { message: null } } },
            // Resuming continues after the committed batches of the last run; the backend reconciles an uncertain batch first.
            RESUME_TRANSFER: { guard: 'canResumeTransfer', target: '.watching', actions: [{ type: 'setTransferError', params: { message: null } },
              { type: 'setResumeOf', params: ({ context }) => ({ id: context.document.transfer!.id }) }] },
            NEXT: { guard: { type: 'canGoNext', params: { step: 'bulk-transfer' } } },
            BACK: 'transfer-setup',
          },
        },
      },
    },
    persistence: {
      initial: 'idle',
      states: {
        idle: { on: { SAVE: { guard: 'dirty', target: 'saving' } } },
        saving: {
          entry: assign({ saveQueued: false }),
          on: { SAVE: { actions: assign({ saveQueued: true }) } },
          invoke: {
            src: 'saveProject',
            input: ({ context }) => ({ document: context.document, edits: context.edits }),
            onDone: [
              { guard: 'saveQueued', target: 'saving', reenter: true, actions: { type: 'savedProject', params: ({ event }) => ({ output: event.output }) } },
              { target: 'idle', actions: { type: 'savedProject', params: ({ event }) => ({ output: event.output }) } },
            ],
            onError: { target: 'failed', actions: { type: 'saveFailed', params: ({ event }) => ({ error: event.error }) } },
          },
        },
        failed: { on: { SAVE: 'saving' } },
      },
    },
  },
});

function liveSource(context: MigrationContext): string | null {
  const session = context.sessions.source;
  return session && session.connectionId === context.document.source?.connectionId ? session.sessionId : null;
}

function transferInput(context: MigrationContext): TransferInput {
  const { document } = context;
  const fingerprint = document.transferAnalysis!.fingerprint;
  if (document.transfer && document.transfer.status === null && document.transfer.fingerprint === fingerprint) {
    return { resumeId: document.transfer.id, fingerprint, interval: context.pollInterval };
  }
  return { start: transferRequest(document, { source: liveSource(context)!, target: liveTarget(context)! }, context.resumeOf), fingerprint,
    interval: context.pollInterval };
}

/** The project after a transfer finished: its outcome in the history and on the steps. */
function transferredDocument(document: MigrationProjectDocument, state: TransferState): MigrationProjectDocument {
  const reference = document.transfer && document.transfer.id === state.id ? document.transfer
    : { id: state.id, key: state.id, fingerprint: document.transferAnalysis?.fingerprint ?? '', startedAt: state.startedAt ?? '', status: null };
  const record = { id: state.id, kind: 'transfer', status: state.status, startedAt: state.startedAt ?? reference.startedAt,
    finishedAt: state.finishedAt ?? new Date().toISOString(), fingerprint: reference.fingerprint, counts: state.counts, retryOf: state.resumeOf ?? null };
  const outcome: StoredStepStatus = state.status === 'completed' ? 'completed' : state.status === 'completed-with-warnings' ? 'warning' : 'failed';
  return { ...document, transfer: { ...reference, status: state.status },
    executions: [...document.executions.filter((item) => item.id !== state.id), record],
    steps: { ...document.steps, 'transfer-setup': outcome === 'failed' ? document.steps['transfer-setup'] ?? 'completed' : 'completed', 'bulk-transfer': outcome } };
}

function liveTarget(context: MigrationContext): string | null {
  const session = context.sessions.target;
  return session && session.connectionId === context.document.target?.connectionId ? session.sessionId : null;
}

function preflightInput(context: MigrationContext): PreflightInput {
  const { document } = context;
  const identity = document.target!.probe!.identity;
  return { sessionId: liveTarget(context)!, expected: { instance: identity.instance, database: identity.database ?? null },
    phases: document.conversion!.result.plan.phases, fingerprint: planFingerprint(document)! };
}

function approvalFor(document: MigrationProjectDocument, drops: string[]): Approval {
  return { fingerprint: planFingerprint(document)!, optionsKey: optionsKey(document.creation), approvedAt: new Date().toISOString(), drops: [...drops].sort() };
}

function executionInput(context: MigrationContext): ExecutionInput {
  const { document } = context;
  const fingerprint = planFingerprint(document)!;
  if (document.execution && document.execution.status === null && document.execution.fingerprint === fingerprint) {
    return { resumeId: document.execution.id, fingerprint, interval: context.pollInterval };
  }
  const retry = context.retry;
  return { start: executeRequest(document, liveTarget(context)!, retry?.only ?? null, retry?.of ?? null), fingerprint, interval: context.pollInterval };
}

/** The target was checked after the last execution finished: a retry starts from what the target really has. */
function checkedAfterExecution(document: MigrationProjectDocument): boolean {
  const finished = document.executions.find((record) => record.id === document.execution?.id)?.finishedAt;
  return Boolean(preflightCurrent(document) && finished && document.preflight!.result.checkedAt > finished);
}

/** The project after an execution finished: its outcome in the history and on the steps. */
function finishedDocument(document: MigrationProjectDocument, state: ExecutionState): MigrationProjectDocument {
  const reference = document.execution && document.execution.id === state.id ? document.execution
    : { id: state.id, key: state.id, fingerprint: state.fingerprint ?? '', startedAt: state.startedAt ?? '', status: null };
  const record = { id: state.id, kind: 'create-target', status: state.status, startedAt: state.startedAt ?? reference.startedAt,
    finishedAt: state.finishedAt ?? new Date().toISOString(), fingerprint: reference.fingerprint, counts: state.counts, retryOf: state.retryOf ?? null };
  const outcome: StoredStepStatus = state.status === 'completed' ? 'completed' : state.status === 'completed-with-warnings' ? 'warning' : 'failed';
  return { ...document, execution: { ...reference, status: state.status },
    executions: [...document.executions.filter((item) => item.id !== state.id), record],
    steps: { ...document.steps, 'create-schemas': outcome, 'create-results': outcome } };
}

/** The project with a conversion's result, and the step outcome it implies. */
function convertedDocument(document: MigrationProjectDocument, output: ConvertOutput): MigrationProjectDocument {
  const { result } = output;
  const attention = !result.plan.complete || result.objects.some((item) => !item.excluded && item.status === 'warning');
  return { ...document, conversion: { inputs: output.inputs, convertedAt: new Date().toISOString(), result },
    steps: withStatus(document.steps, 'migration', attention ? 'warning' : 'completed') };
}

/** The project showing `step`; the same document when it already does, so entering a step is not an edit. */
const atStep = (document: MigrationProjectDocument, step: StepId) => document.currentStep === step ? document : { ...document, currentStep: step };

function connectInput(event: MigrationEvent): ConnectInput {
  if (event.type !== 'CONNECT') throw new Error('Connecting needs a CONNECT event.');
  return { role: event.role, connection: event.connection, password: event.password };
}
const liveSession = (output: ConnectOutput): LiveSession => ({ sessionId: output.session.sessionId, connectionId: output.connection.id });
const replacedSession = (previous: LiveSession | null, output: ConnectOutput) =>
  previous && previous.sessionId !== output.session.sessionId ? previous.sessionId : undefined;
const jobFailure = (job: JobStatus) =>
  job.status === 'completed' || job.status === 'completed-with-warnings' ? '' : job.error ?? `The job ended ${job.status}.`;
function lostJobDocument(document: MigrationProjectDocument, step: JobStep): MigrationProjectDocument {
  const { [refKeyOf(step)]: _lost, ...jobs } = document.jobs;
  void _lost;
  return { ...document, jobs, steps: withStatus(document.steps, step, 'failed') };
}

export type MigrationActor = ActorRefFrom<typeof migrationMachine>;
export type MigrationSnapshot = SnapshotFrom<typeof migrationMachine>;

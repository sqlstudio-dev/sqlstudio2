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

import { ApiError } from './apiError';
import { apiFetch } from './apiRuntime';
import type { CapabilitiesResponse, PlanResponse, TableDraft } from '../models/tableDesigner';
import type {
  ConversionResult, CreationOptions, ExecutionHistoryRecord, ExecutionState, MigrationMode, PlanPhase, PreflightResult, TransferOptions,
  TransferState, TransferTablePlan, JobRequest, JobStatus, MigrationHomeData, MigrationProjectDocument, ProbeResponse, EndpointRole,
} from '../models/migration';

import { diagnosticHeaders, operationId } from '../logging/diagnostics';

async function request<T>(path: string, method: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await apiFetch(`/api/migrations${path}`, {
    method, signal, headers: { ...diagnosticHeaders(operationId()), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 204) return undefined as T;
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(typeof data?.detail === 'string' ? data.detail : `Migration request failed (${response.status})`, response.status);
  if (data === null) throw new Error('The backend returned an invalid response.');
  return data as T;
}

const project = (id: string) => `/projects/${encodeURIComponent(id)}`;

/** Migration projects, read-only server probes and backend metadata jobs (`/api/migrations`). */
export const migrationsApi = {
  home: () => request<MigrationHomeData>('', 'GET'),
  history: () => request<ExecutionHistoryRecord[]>('/history', 'GET'),
  create: (name: string) => request<unknown>('/projects', 'POST', { name }),
  open: (id: string) => request<unknown>(project(id), 'GET'),
  save: (id: string, document: MigrationProjectDocument, baseRevision: number, signal?: AbortSignal) =>
    request<MigrationProjectDocument>(project(id), 'PUT', { document, baseRevision }, signal),
  rename: (id: string, name: string) => request<unknown>(`${project(id)}/rename`, 'POST', { name }),
  duplicate: (id: string) => request<unknown>(`${project(id)}/duplicate`, 'POST'),
  remove: (id: string) => request<void>(project(id), 'DELETE'),
  probe: (sessionId: string, role: EndpointRole, signal?: AbortSignal) => request<ProbeResponse>('/probe', 'POST', { sessionId, role }, signal),
  startJob: (body: JobRequest, signal?: AbortSignal) => request<{ created: boolean; job: JobStatus }>('/jobs', 'POST', body, signal),
  job: <R>(id: string, withResult: boolean, signal?: AbortSignal) =>
    request<JobStatus<R>>(`/jobs/${encodeURIComponent(id)}${withResult ? '?result=true' : ''}`, 'GET', undefined, signal),
  cancelJob: (id: string) => request<JobStatus>(`/jobs/${encodeURIComponent(id)}/cancel`, 'POST'),
  /** Converts source objects for the target and plans their creation. Runs nothing. */
  convert: (body: ConvertRequest, signal?: AbortSignal) => request<ConversionResult>('/convert', 'POST', body, signal),
  targetCapabilities: (target: EndpointSpec) => request<CapabilitiesResponse>('/designer/capabilities', 'POST', { target }),
  /** Validates an edited target table and returns its SQL. Runs nothing. */
  targetPlan: (target: EndpointSpec, draft: TableDraft, references: TableDraft[], signal?: AbortSignal) =>
    request<PlanResponse>('/designer/plan', 'POST', { target, draft, references }, signal),
  /** The target's identity, privileges and existing planned objects. Reads catalogs only. */
  preflight: (body: { sessionId: string; expected: TargetIdentity; phases: PlanPhase[] }, signal?: AbortSignal) =>
    request<PreflightResult>('/preflight', 'POST', body, signal),
  /** Runs an approved plan on the target. The backend checks the target again before the first write. */
  startExecution: (body: ExecuteRequest, signal?: AbortSignal) =>
    request<{ created: boolean; execution: ExecutionState }>('/executions', 'POST', body, signal),
  execution: (id: string, signal?: AbortSignal) => request<ExecutionState>(`/executions/${encodeURIComponent(id)}`, 'GET', undefined, signal),
  cancelExecution: (id: string) => request<ExecutionState>(`/executions/${encodeURIComponent(id)}/cancel`, 'POST'),
  /** Both sides of every table to copy: column mapping, stable key, target rows and what blocks it. Reads only. */
  analyzeTransfer: (body: { sourceSessionId: string; targetSessionId: string; tables: TransferTableRequest[] }, signal?: AbortSignal) =>
    request<{ tables: TransferTablePlan[]; fingerprint: string }>('/transfer/analyze', 'POST', body, signal),
  startTransfer: (body: StartTransferRequest, signal?: AbortSignal) =>
    request<{ created: boolean; execution: { id: string; status: string } }>('/transfers', 'POST', body, signal),
  transfer: (id: string, signal?: AbortSignal) => request<TransferState>(`/transfers/${encodeURIComponent(id)}`, 'GET', undefined, signal),
  cancelTransfer: (id: string) => request<TransferState>(`/transfers/${encodeURIComponent(id)}/cancel`, 'POST'),
};

export interface TransferTableRequest {
  key: string; source: { schema: string; name: string }; target: { schema: string; name: string };
  columns: { source: string; target: string }[] | null; estimatedRows: number | null;
}
export interface DeferredItem { id: string; key: string; phase: string; label: string; kind: string; statements: string[] }
export interface StartTransferRequest {
  key: string; projectId: string; sourceSessionId: string; targetSessionId: string;
  expected: { source: TargetIdentity; target: TargetIdentity }; tables: TransferTableRequest[]; approvedFingerprint: string;
  options: TransferOptions; confirmedTruncate: string[]; deferred: DeferredItem[]; resumeOf: string | null;
}

export interface TargetIdentity { instance: string; database?: string | null }
export interface ExecuteRequest {
  key: string; projectId: string; sessionId: string; mode: MigrationMode; expected: TargetIdentity; phases: PlanPhase[];
  approvedFingerprint: string; options: CreationOptions; confirmedDrops: string[]; only?: string[] | null; retryOf?: string | null;
}

/** A server by what its probe reported, with its live session when one is open. */
export interface EndpointSpec { engine: string; product: string; versionNumbers: number[]; sessionId?: string | null }
export interface ConvertRequest {
  source: EndpointSpec; target: EndpointSpec;
  mappings: { source: string; target: string }[];
  schemas: unknown[];
  existingTargetSchemas: string[];
  overrides: Record<string, { draft?: TableDraft; sql?: string; excluded?: boolean; basis?: string | null }>;
}

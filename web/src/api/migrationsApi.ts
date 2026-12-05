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
import type {
  ExecutionHistoryRecord, JobRequest, JobStatus, MigrationHomeData, MigrationProjectDocument, ProbeResponse, EndpointRole,
} from '../models/migration';

const apiBase = (import.meta.env.VITE_API_URL ?? 'http://127.0.0.1:8000').replace(/\/$/, '');

async function request<T>(path: string, method: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`${apiBase}/api/migrations${path}`, {
    method, signal, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
};

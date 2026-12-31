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
import type { MetadataKind, MetadataRequestBody, MetadataResponse } from '../models/metadata';
import type { CapabilitiesResponse, DdlResponse, DefinitionResponse, PlanResponse, TableDraft } from '../models/tableDesigner';
import type { ConnectionImportResult, ConnectionInput, ConnectionProfile, ConnectorPlugin, McpAccessInput, SqlExecutionResponse, SqlSession, TimeSeriesQueryRequest, TimeSeriesQueryResponse } from '../models/sql';


async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(path, {
    ...init, headers: { 'Content-Type': 'application/json', ...init?.headers },
  });
  if (response.status === 204) return undefined as T;
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(typeof body?.detail === 'string' ? body.detail : 'Backend request failed (' + response.status + ')', response.status);
  }
  if (!body) throw new Error('The backend returned an invalid response.');
  return body as T;
}

export interface AdministrationPage {
  id: string;
  group: string;
  label: string;
  kind: 'metrics' | 'table' | 'server' | 'variables' | 'dashboard' | 'live' | 'instrumentation' | 'export' | 'restore' | 'planned';
  views?: [string, string][];
}

export interface AdministrationTable {
  columns: string[];
  rows: (string | number | null)[][];
  scope: string;
  truncated: boolean;
}

export interface RestoreJob {
  id: string;
  status: 'running' | 'cancelling' | 'completed' | 'completed-with-warnings' | 'cancelled' | 'failed';
  progress: { completed: number; total: number | null; current: string | null };
  error?: string;
}
const restoreUrl = (session: string) => '/api/sessions/' + encodeURIComponent(session) + '/administration/restore';

/**
 * One figure of a metrics or live page. On a live page a `gauge` is charted as read, a `counter` as its rate between
 * samples and a `ratio` as `100 · Δparts[0] / (Δparts[0] + Δparts[1])`; `text` is shown as it is.
 */
export interface AdministrationMetric {
  label: string;
  value: string | number | null;
  unit: string;
  restriction: string;
  id?: string;
  kind?: 'text' | 'gauge' | 'counter' | 'ratio';
  /** What the figure covers, such as "Server" or "Logical database 0". */
  scope?: string;
  group?: string;
  parts?: string[];
}

export type AdministrationSample = { sampledAt: string; table: AdministrationTable } | { sampledAt: string; metrics: AdministrationMetric[] };

/** A key as the server stores it: `id` is base64 of its bytes, `name` a readable rendering that may not round-trip. */
export interface KeyReference { id: string; name: string }
export interface KeyBatch { cursor: string; done: boolean; keys: KeyReference[] }
export interface KeyDetails { key: KeyReference; exists: boolean; type: string | null; ttlMs: number | null; sampledAt: string }

export const sqlApi = {
  scanKeys: (session: string, body: { cursor: string; match?: string; count?: number }, signal?: AbortSignal) => request<KeyBatch>(
    '/api/sessions/' + encodeURIComponent(session) + '/keyspace/scan', { method: 'POST', body: JSON.stringify(body), signal }),
  describeKey: (session: string, key: string, signal?: AbortSignal) => request<KeyDetails>(
    '/api/sessions/' + encodeURIComponent(session) + '/keyspace/key', { method: 'POST', body: JSON.stringify({ key }), signal }),
  startRestore: async (session: string, file: File, schema: string, confirm: string, attempt: string) => {
    const format = file.name.toLowerCase().endsWith('.zip') ? 'zip' : 'sql';
    const query = new URLSearchParams({ schema, confirm, format, attempt });
    const response = await apiFetch(restoreUrl(session) + '?' + query, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
    });
    const data = await response.json();
    if (!response.ok || typeof data?.id !== 'string') throw new Error(typeof data?.detail === 'string' ? data.detail : 'Upload failed.');
    return data.id as string;
  },
  restoreStatus: (session: string, id: string, signal: AbortSignal) =>
    request<RestoreJob>(restoreUrl(session) + '/' + encodeURIComponent(id), { signal }),
  cancelRestore: (session: string, id: string) =>
    request<RestoreJob>(restoreUrl(session) + '/' + encodeURIComponent(id) + '/cancel', { method: 'POST' }),
  configureInstrumentation: (session: string, action: string) => request<{ applied: boolean }>(
    '/api/sessions/' + encodeURIComponent(session) + '/administration/performance-schema',
    { method: 'POST', body: JSON.stringify({ action }) }),
  exportData: async (session: string, options: Record<string, unknown>, signal: AbortSignal) => {
    const response = await apiFetch('/api/sessions/' + encodeURIComponent(session) + '/administration/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options), signal,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(typeof body?.detail === 'string' ? body.detail : 'Could not export the selected objects.');
    }
    return response.blob();
  },
  administrationCatalog: (session: string, signal: AbortSignal) => request<AdministrationPage[]>(
    '/api/sessions/' + encodeURIComponent(session) + '/administration', { signal }),
  administrationPage: (session: string, page: string, signal: AbortSignal, view?: string) => request<AdministrationSample>(
    '/api/sessions/' + encodeURIComponent(session) + '/administration/pages/' + encodeURIComponent(page) +
    (view ? '?view=' + encodeURIComponent(view) : ''), { signal }),
  listPlugins: () => request<ConnectorPlugin[]>('/api/plugins'),
  listConnections: () => request<ConnectionProfile[]>('/api/connections'),
  createConnection: (input: ConnectionInput) => request<ConnectionProfile>('/api/connections', { method: 'POST', body: JSON.stringify(input) }),
  updateConnection: (id: string, input: ConnectionInput) => request<ConnectionProfile>('/api/connections/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify(input) }),
  setMcpAccess: (id: string, { target, ...input }: McpAccessInput) => request<ConnectionProfile>(
    '/api/connections/' + encodeURIComponent(id) + '/' + target, { method: 'PUT', body: JSON.stringify(input) }),
  /** Every call creates a new secret key, which only this response contains. */
  createMcpClientConfig: (id: string) => request<{ mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> }>(
    '/api/connections/' + encodeURIComponent(id) + '/mcp/client-config', { method: 'POST' }),
  deleteConnection: (id: string) => request<void>('/api/connections/' + encodeURIComponent(id), { method: 'DELETE' }),
  importConnections: (xml: string) => request<ConnectionImportResult>('/api/connections/import', { method: 'POST', body: JSON.stringify({ xml }) }),
  createSession: (connectionId: string, password: string, profile?: ConnectionProfile) => request<SqlSession>('/api/sessions', {
    method: 'POST', body: JSON.stringify({ connectionId, password, expectedParameters: profile?.parameters,
      expectedEndpoint: profile && [profile.type, profile.host, profile.port, profile.username, profile.database,
        ...('tls' in profile ? [profile.tls?.caFile ?? null] : [])] }),
  }),
  closeSession: (id: string) => request<void>('/api/sessions/' + encodeURIComponent(id), { method: 'DELETE', keepalive: true }),
  execute: (sessionId: string, sql: string, signal?: AbortSignal) => request<SqlExecutionResponse>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/execute', { method: 'POST', body: JSON.stringify({ sql }), signal },
  ),
  cancel: (sessionId: string) => request<{ cancelled: boolean }>('/api/sessions/' + encodeURIComponent(sessionId) + '/cancel', { method: 'POST' }),
  metadata: <K extends MetadataKind>(sessionId: string, body: MetadataRequestBody & { kind: K }, signal?: AbortSignal) => request<MetadataResponse<K>>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/metadata', { method: 'POST', body: JSON.stringify(body), signal },
  ),
  timeSeries: (sessionId: string, body: TimeSeriesQueryRequest, signal?: AbortSignal) => request<TimeSeriesQueryResponse>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/time-series', { method: 'POST', body: JSON.stringify(body), signal },
  ),
  designerCapabilities: (sessionId: string, refresh = false) => request<CapabilitiesResponse>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/table-designer/capabilities', { method: 'POST', body: JSON.stringify({ refresh }) },
  ),
  /** Validates a draft and returns the statements that would create it. Runs nothing. */
  planTable: (sessionId: string, draft: TableDraft, signal?: AbortSignal, original?: TableDraft | null) => request<PlanResponse>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/table-designer/plan',
    { method: 'POST', body: JSON.stringify(original ? { draft, original } : { draft }), signal },
  ),
  /** An existing table as the designer edits it. */
  tableDefinition: (sessionId: string, schema: string, table: string, signal?: AbortSignal) => request<DefinitionResponse>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/table-designer/definition', { method: 'POST', body: JSON.stringify({ schema, table }), signal },
  ),
  tableDdl: (sessionId: string, schema: string, table: string) => request<DdlResponse>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/table-designer/ddl', { method: 'POST', body: JSON.stringify({ schema, table }) },
  ),
  /** The statements that rename a table. Runs nothing. */
  renameTable: (sessionId: string, schema: string, table: string, newName: string) => request<PlanResponse>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/table-designer/rename', { method: 'POST', body: JSON.stringify({ schema, table, newName }) },
  ),
};

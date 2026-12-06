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
import type { MetadataKind, MetadataRequestBody, MetadataResponse } from '../models/metadata';
import type { CapabilitiesResponse, DdlResponse, DefinitionResponse, PlanResponse, TableDraft } from '../models/tableDesigner';
import type { ConnectionImportResult, ConnectionInput, ConnectionProfile, ConnectorPlugin, SqlExecutionResponse, SqlSession, TimeSeriesQueryRequest, TimeSeriesQueryResponse } from '../models/sql';

const apiBase = (import.meta.env.VITE_API_URL ?? 'http://127.0.0.1:8000').replace(/\/$/, '');

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(apiBase + path, {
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

export const sqlApi = {
  listPlugins: () => request<ConnectorPlugin[]>('/api/plugins'),
  listConnections: () => request<ConnectionProfile[]>('/api/connections'),
  createConnection: (input: ConnectionInput) => request<ConnectionProfile>('/api/connections', { method: 'POST', body: JSON.stringify(input) }),
  updateConnection: (id: string, input: ConnectionInput) => request<ConnectionProfile>('/api/connections/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify(input) }),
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

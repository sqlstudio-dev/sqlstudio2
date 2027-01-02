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
import type { ModelDocument, ModelEngineeringResult, ModelingHomeData, ModelSummary, NewModelRequest, OpenedModel } from '../models/modeling';
import type { CapabilitiesResponse, PlanResponse, TableDraft } from '../models/tableDesigner';

import { diagnosticHeaders, operationId } from '../logging/diagnostics';

async function request<T>(path: string, method: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await apiFetch(`/api/models${path}`, {
    method, signal, headers: { ...diagnosticHeaders(operationId()), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(typeof data?.detail === 'string' ? data.detail : `Model request failed (${response.status})`, response.status);
  if (data === null) throw new Error('The backend returned an invalid response.');
  return data as T;
}

/** Offline models (`/api/models`); nothing here needs a connection. */
export const modelsApi = {
  home: () => request<ModelingHomeData>('', 'GET'),
  files: () => request<ModelSummary[]>('/files', 'GET'),
  create: (body: NewModelRequest) => request<OpenedModel>('', 'POST', body),
  open: (path: string) => request<OpenedModel>('/open', 'POST', { path }),
  read: (path: string) => request<{ path: string; document: ModelDocument }>('/read', 'POST', { path }),
  save: (path: string, document: ModelDocument, baseRevision: number | null) =>
    request<{ path: string; document: ModelDocument }>('/save', 'POST', { path, document, baseRevision }),
  saveAs: (path: string, document: ModelDocument, overwrite = false) => request<OpenedModel>('/save-as', 'POST', { path, document, overwrite }),
  rename: (path: string, name: string, renameFile = true) => request<OpenedModel>('/rename', 'POST', { path, name, renameFile }),
  duplicate: (path: string) => request<OpenedModel>('/duplicate', 'POST', { path }),
  importDocument: (document: unknown, directory: string | null = null) => request<OpenedModel>('/import', 'POST', { document, directory }),
  remove: (path: string) => request<{ status: string }>('/delete', 'POST', { path }),
  forget: (path: string) => request<{ status: string }>('/recents/remove', 'POST', { path }),
  reveal: (path: string) => request<{ status: string }>('/reveal', 'POST', { path }),
  writeRecovery: (document: ModelDocument) => request<{ status: string }>('/recovery', 'PUT', { document }),
  /** The table designer for a model's target engine and version, without a server. */
  designerCapabilities: (engine: string, version: string) => request<CapabilitiesResponse>('/designer/capabilities', 'POST', { engine, version }),
  /** Validates a model table offline; `references` are the model tables its foreign keys point at, checked for compatibility. */
  planTable: (engine: string, version: string, draft: TableDraft, original: TableDraft | null, references: TableDraft[] = []) =>
    request<PlanResponse>('/designer/plan', 'POST', { engine, version, draft, ...(original ? { original } : {}), ...(references.length ? { references } : {}) }),
  engineer: (document: ModelDocument, generateSql: boolean, signal?: AbortSignal) =>
    request<ModelEngineeringResult>('/engineering', 'POST', { document, generateSql }, signal),
  discardRecovery: (modelId: string) => request<{ status: string }>('/recovery/discard', 'POST', { modelId }),
};

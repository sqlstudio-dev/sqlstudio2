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


import { sqlApi } from '../api/sqlApi';
import type { CapabilitiesResponse } from '../models/tableDesigner';

/**
 * A session's table designer capabilities, requested once per session and shared by every design in the workspace.
 * A new session (reconnect) starts over, so capabilities never mix between servers.
 */
export class TableDesignerCatalog {
  #sessionId: string | null = null;
  #request: Promise<CapabilitiesResponse> | null = null;

  get sessionId(): string | null { return this.#sessionId; }

  setSession(sessionId: string | null): void {
    if (sessionId === this.#sessionId) return;
    this.#sessionId = sessionId;
    this.#request = null;
  }

  /** The capabilities of the current session; `refresh` discovers the server again. Failures are not cached. */
  load(refresh = false): Promise<CapabilitiesResponse> {
    const sessionId = this.#sessionId;
    if (!sessionId) return Promise.resolve({ type: 'error', error: { reason: 'disconnected', message: 'Connect to design tables.' } });
    if (this.#request && !refresh) return this.#request;
    const request = sqlApi.designerCapabilities(sessionId, refresh).catch((error: unknown): CapabilitiesResponse => ({
      type: 'error', error: { reason: 'failed', message: error instanceof Error ? error.message : 'Could not read the server capabilities.' },
    }));
    this.#request = request;
    void request.then((response) => { if (response.type === 'error' && this.#request === request) this.#request = null; });
    return request;
  }
}

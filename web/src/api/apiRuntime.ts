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
 * The one place that knows where the backend is. A desktop host that owns the backend defines
 * `window.__ENDLESS_DESKTOP__` before any page script runs, with the backend's actual URL and this launch's credential.
 * Otherwise (a browser on the Vite server, or a host whose backend runs separately) `VITE_API_URL` or the default
 * `http://127.0.0.1:8000` is used, without a credential. SQL, modeling and migrations all go through `apiFetch`.
 */

export const DESKTOP_CONFIG = '__ENDLESS_DESKTOP__';
export const CREDENTIAL_HEADER = 'X-Endless-Credential';
const DEFAULT_API_URL = 'http://127.0.0.1:8000';

export interface ApiRuntime {
  /** Without a trailing slash. */
  readonly baseUrl: string;
  /** Sent with every request when the host supplied one. */
  readonly credential: string | null;
}

interface DesktopConfig { apiUrl: string; credential: string }

/** Only a loopback backend and a credential of the shape hosts generate are accepted. */
function isDesktopConfig(value: unknown): value is DesktopConfig {
  if (typeof value !== 'object' || value === null) return false;
  const { apiUrl, credential } = value as Record<string, unknown>;
  return typeof apiUrl === 'string' && /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(apiUrl) &&
    typeof credential === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(credential);
}

export function resolveApiRuntime(desktop: unknown, configuredUrl: string | undefined): ApiRuntime {
  if (isDesktopConfig(desktop)) return { baseUrl: desktop.apiUrl.replace(/\/$/, ''), credential: desktop.credential };
  return { baseUrl: (configuredUrl || DEFAULT_API_URL).replace(/\/$/, ''), credential: null };
}

export const apiRuntime: ApiRuntime = resolveApiRuntime(
  (globalThis as Record<string, unknown>)[DESKTOP_CONFIG], import.meta.env.VITE_API_URL as string | undefined);

/** `fetch` against the backend: `path` starts with `/api/`. Adds the launch credential when there is one. */
export function apiFetch(path: string, init: RequestInit = {}, runtime: ApiRuntime = apiRuntime): Promise<Response> {
  const headers = new Headers(init.headers);
  if (runtime.credential) headers.set(CREDENTIAL_HEADER, runtime.credential);
  return fetch(runtime.baseUrl + path, { ...init, headers });
}

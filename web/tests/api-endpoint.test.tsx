import { afterEach, expect, it, vi } from 'vitest';
import { apiFetch, CREDENTIAL_HEADER, resolveApiRuntime } from '../src/api/apiRuntime';
import { modelsApi } from '../src/api/modelsApi';
import { migrationsApi } from '../src/api/migrationsApi';
import { sqlApi } from '../src/api/sqlApi';

afterEach(() => { vi.unstubAllGlobals(); });

const credential = 'c'.repeat(43);

it('uses the backend a desktop host started, with its credential', () => {
  expect(resolveApiRuntime({ apiUrl: 'http://127.0.0.1:8002', credential }, 'http://127.0.0.1:9999'))
    .toEqual({ baseUrl: 'http://127.0.0.1:8002', credential });
});

it('accepts a configured loopback development server with a credential', () => {
  for (const host of ['localhost', '[::1]']) {
    const baseUrl = `http://${host}:8100`;
    expect(resolveApiRuntime({ apiUrl: baseUrl + '/', credential }, undefined)).toEqual({ baseUrl, credential });
  }
});

it('falls back to VITE_API_URL, then port 8000, without an injected configuration', () => {
  expect(resolveApiRuntime(undefined, 'http://localhost:8100/')).toEqual({ baseUrl: 'http://localhost:8100', credential: null });
  expect(resolveApiRuntime(undefined, undefined)).toEqual({ baseUrl: 'http://127.0.0.1:8000', credential: null });
});

it('ignores a desktop configuration that is not a loopback backend with a proper credential', () => {
  for (const desktop of [
    { apiUrl: 'https://example.com', credential },
    { apiUrl: 'http://localhost.example.com:8000', credential },
    { apiUrl: 'http://127.0.0.1:8002', credential: 'short' },
    { apiUrl: 'http://127.0.0.1:8002' },
    'http://127.0.0.1:8002',
    null,
  ]) {
    expect(resolveApiRuntime(desktop, undefined).credential).toBeNull();
  }
});

it('sends the credential with every request and keeps the caller\'s headers', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  await apiFetch('/api/health', { headers: { 'Content-Type': 'application/json' } }, { baseUrl: 'http://127.0.0.1:8002', credential });
  const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
  expect(url).toBe('http://127.0.0.1:8002/api/health');
  const headers = new Headers(init.headers);
  expect(headers.get(CREDENTIAL_HEADER)).toBe(credential);
  expect(headers.get('Content-Type')).toBe('application/json');
  await apiFetch('/api/health', {}, { baseUrl: 'http://127.0.0.1:8000', credential: null });
  expect(new Headers((fetch.mock.calls[1] as [string, RequestInit])[1].headers).has(CREDENTIAL_HEADER)).toBe(false);
});

it('routes SQL, modeling and migrations through the same backend', async () => {
  const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response('[]', { status: 200 })));
  vi.stubGlobal('fetch', fetch);
  await sqlApi.listConnections();
  await modelsApi.files();
  await migrationsApi.history();
  const urls = fetch.mock.calls.map(([url]) => String(url));
  expect(urls).toEqual(['http://127.0.0.1:8000/api/connections', 'http://127.0.0.1:8000/api/models/files',
    'http://127.0.0.1:8000/api/migrations/history']);
});

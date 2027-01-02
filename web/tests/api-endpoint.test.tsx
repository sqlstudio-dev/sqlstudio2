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

it('falls back to VITE_API_URL, then port 8000, for a browser on the development server', () => {
  expect(resolveApiRuntime(undefined, 'http://localhost:8100/')).toEqual({ baseUrl: 'http://localhost:8100', credential: null });
  expect(resolveApiRuntime(undefined, undefined)).toEqual({ baseUrl: 'http://127.0.0.1:8000', credential: null });
});

it('ignores a desktop configuration that is not a loopback backend with a proper credential', () => {
  for (const desktop of [
    { apiUrl: 'https://example.com', credential },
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
  for (const [, init] of fetch.mock.calls) {
    expect(new Headers(init.headers).get('X-Operation-Id')).toMatch(/^[a-f0-9-]{36}$/);
  }
});

it('sends WebKit diagnostics to the owned port with the launch credential', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('__ENDLESS_DESKTOP__', { apiUrl: 'http://127.0.0.1:8009', credential });
  vi.resetModules();
  const { record } = await import('../src/logging/diagnostics');
  record('ReactInitialized');
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe('http://127.0.0.1:8009/api/diagnostics/events');
  expect(new Headers(init.headers).get(CREDENTIAL_HEADER)).toBe(credential);
  expect(init.body).not.toContain(credential);
  vi.resetModules();
});

// @vitest-environment node
import { createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { devCredential } from '../devCredential.js';

const launchCredential = 'e'.repeat(43);
const fetchIdentity = vi.fn<typeof fetch>();
function listener(credential: string, address = '127.0.0.1', listeningPort?: number) {
  return async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input));
    const nonce = url.searchParams.get('nonce');
    const proof = createHmac('sha256', credential)
      .update(`sqlstudio2-identity-v1\n${address}\n${listeningPort ?? url.port}\n${nonce}`).digest('base64url');
    return Response.json({ proof });
  };
}

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'api-credential-'));
  vi.stubEnv('ENDLESS_DATA_DIR', directory);
  vi.stubEnv('__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS', undefined);
  vi.stubGlobal('fetch', fetchIdentity.mockReset().mockImplementation(listener(launchCredential)));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const write = (value: string) => writeFile(join(directory, 'api-credential.json'), value);
const context = (apiUrl?: string, host?: string | boolean, allowedHosts?: true | string[]) => ({
  server: { config: { env: { VITE_API_URL: apiUrl }, server: { host, allowedHosts }, logger: { warn: vi.fn() } } },
});

it('resolves a relative data directory from the backend working directory', async () => {
  const folder = await mkdtemp(join(import.meta.dirname, '../../backend/api-credential-'));
  try {
    vi.stubEnv('ENDLESS_DATA_DIR', basename(folder));
    await writeFile(join(folder, 'api-credential.json'), JSON.stringify({ credential: launchCredential }));
    expect(await devCredential().transformIndexHtml('', context())).toHaveLength(1);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it.each(['127.0.0.1', 'localhost', '::1', false])('injects on loopback host %s', async (host) => {
  await write(JSON.stringify({ credential: launchCredential }));
  expect(await devCredential().transformIndexHtml('', context(undefined, host))).toHaveLength(1);
});

it.each([['127.0.0.1', '127.0.0.1'], ['[::1]', '::1']])('accepts a loopback API and allowlist for %s', async (name, address) => {
  await write(JSON.stringify({ credential: launchCredential }));
  fetchIdentity.mockImplementation(listener(launchCredential, address));
  const ctx = context(`http://${name}:8100`, undefined, [name]);
  expect(await devCredential().transformIndexHtml('', ctx)).toHaveLength(1);
});

async function expectDisabled(ctx: ReturnType<typeof context>) {
  await write(JSON.stringify({ credential: 'f'.repeat(43) }));
  const plugin = devCredential();
  expect(await plugin.transformIndexHtml('', ctx)).toBeUndefined();
  expect(await plugin.transformIndexHtml('', ctx)).toBeUndefined();
  expect(ctx.server.config.logger.warn).toHaveBeenCalledTimes(1);
  expect(fetchIdentity).not.toHaveBeenCalled();
}

it.each(['0.0.0.0', '::', 'devbox', true])('skips injection and warns once for host %s', async (host) => {
  await expectDisabled(context(undefined, host));
});

it.each([
  'https://example.org', 'http://localhost.example.org', 'http://127.0.0.1@example.org', 'http://[::]:8000', 'invalid',
  'http://user@127.0.0.1:8000', 'http://:password@[::1]:8000',
])('skips injection and warns once for API URL %s', async (apiUrl) => {
  await expectDisabled(context(apiUrl));
});

it('warns once that a localhost API cannot be verified', async () => {
  const ctx = context('http://localhost:8100');
  await expectDisabled(ctx);
  expect(ctx.server.config.logger.warn).toHaveBeenCalledWith(
    expect.stringContaining('use 127.0.0.1 or [::1]; localhost cannot be verified'),
  );
});

it('skips injection when Vite allows all hosts or any additional host', async () => {
  await expectDisabled(context(undefined, 'localhost', true));
  await expectDisabled(context(undefined, 'localhost', ['localhost', 'devbox']));
});

it('skips injection when the additional hosts environment variable is set', async () => {
  vi.stubEnv('__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS', 'devbox');
  await expectDisabled(context(undefined, '127.0.0.1', []));
});

it('only injects a valid standalone credential in development and rereads it on reload', async () => {
  const plugin = devCredential();
  expect(plugin.apply).toBe('serve');
  const render = () => plugin.transformIndexHtml('', context());
  expect(await render()).toBeUndefined();
  await write('{');
  expect(await render()).toBeUndefined();
  await write(JSON.stringify({ credential: 'short' }));
  expect(await render()).toBeUndefined();
  expect(fetchIdentity).not.toHaveBeenCalled();
  for (const credential of ['a'.repeat(43), 'b'.repeat(43)]) {
    await write(JSON.stringify({ pid: 123, credential }));
    fetchIdentity.mockImplementation(listener(credential));
    const [tag] = await render();
    expect(tag).toMatchObject({ tag: 'script', injectTo: 'head-prepend' });
    const window = { get top() { return this; } };
    runInNewContext(tag.children, { window });
    const descriptor = Object.getOwnPropertyDescriptor(window, '__ENDLESS_DESKTOP__')!;
    expect(descriptor.value).toEqual({ apiUrl: 'http://127.0.0.1:8000', credential });
    expect(Object.isFrozen(descriptor.value)).toBe(true);
    expect(descriptor.writable).toBe(false);
    expect(descriptor.configurable).toBe(false);
  }
});

it('sends only a fresh challenge to the configured port with a timeout and no redirects', async () => {
  await write(JSON.stringify({ credential: launchCredential }));
  const plugin = devCredential();
  const ctx = context('http://127.0.0.1:8100/');
  expect(await plugin.transformIndexHtml('', ctx)).toHaveLength(1);
  expect(await plugin.transformIndexHtml('', ctx)).toHaveLength(1);
  const challenges = fetchIdentity.mock.calls.map(([url, options]) => {
    expect(String(url)).toMatch(/^http:\/\/127\.0\.0\.1:8100\/api\/identity\?nonce=[A-Za-z0-9_-]{22,128}$/);
    expect(String(url)).not.toContain(launchCredential);
    expect(options).toEqual({ redirect: 'error', signal: expect.any(AbortSignal) });
    return String(url);
  });
  expect(new Set(challenges).size).toBe(2);
});

it.each([
  ['proof for another address on the same port', listener(launchCredential, '::1')],
  ['proof for another port', listener(launchCredential, '127.0.0.1', 8100)],
  ['proof from another launch', listener('x'.repeat(43))],
  ['invalid proof', async () => Response.json({ proof: 'short' })],
  ['opt-out', async () => new Response(null, { status: 404 })],
  ['non-JSON reply', async () => new Response('<html>')],
  ['timeout', async () => { throw new DOMException('timeout', 'TimeoutError'); }],
] as const)('skips injection for %s and warns once per reason', async (_reason, reply) => {
  await write(JSON.stringify({ credential: launchCredential }));
  const plugin = devCredential();
  const ctx = context();
  fetchIdentity.mockImplementation(reply);
  expect(await plugin.transformIndexHtml('', ctx)).toBeUndefined();
  expect(await plugin.transformIndexHtml('', ctx)).toBeUndefined();
  expect(ctx.server.config.logger.warn).toHaveBeenCalledTimes(1);
  expect(ctx.server.config.logger.warn.mock.calls.flat().join('')).not.toContain(launchCredential);
  await write('{}');
  expect(await plugin.transformIndexHtml('', ctx)).toBeUndefined();
  expect(ctx.server.config.logger.warn).toHaveBeenCalledTimes(2);
});

it('escapes inline script data and preserves a host-provided configuration', async () => {
  const credential = 'c'.repeat(43);
  fetchIdentity.mockImplementation(listener(credential));
  await write(JSON.stringify({ credential }));
  const apiUrl = 'http://127.0.0.1:8100/</script><script>"';
  const [tag] = await devCredential().transformIndexHtml('', context(apiUrl));
  expect(tag.children).not.toContain('<');
  const window = { get top() { return this; } };
  runInNewContext(tag.children, { window });
  expect(window).toHaveProperty('__ENDLESS_DESKTOP__', { apiUrl, credential });
  const host = { get top() { return this; }, __ENDLESS_DESKTOP__: Object.freeze({ apiUrl: 'host' }) };
  runInNewContext(tag.children, { window: host });
  expect(host.__ENDLESS_DESKTOP__).toEqual({ apiUrl: 'host' });
});

// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { devCredential } from '../devCredential.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'api-credential-'));
  vi.stubEnv('ENDLESS_DATA_DIR', directory);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const write = (value: string) => writeFile(join(directory, 'api-credential.json'), value);
const context = (apiUrl?: string, host?: string | boolean) => ({
  server: { config: { env: { VITE_API_URL: apiUrl }, server: { host }, logger: { warn: vi.fn() } } },
});

it('resolves a relative data directory from the backend working directory', async () => {
  const folder = await mkdtemp(join(import.meta.dirname, '../../backend/api-credential-'));
  try {
    vi.stubEnv('ENDLESS_DATA_DIR', basename(folder));
    await writeFile(join(folder, 'api-credential.json'), JSON.stringify({ credential: 'd'.repeat(43) }));
    expect(await devCredential().transformIndexHtml('', context())).toHaveLength(1);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it.each(['127.0.0.1', 'localhost', '::1', false])('injects on loopback host %s', async (host) => {
  await write(JSON.stringify({ credential: 'e'.repeat(43) }));
  expect(await devCredential().transformIndexHtml('', context(undefined, host))).toHaveLength(1);
});

it.each(['0.0.0.0', '::', 'devbox', true])('skips injection and warns once for host %s', async (host) => {
  await write(JSON.stringify({ credential: 'f'.repeat(43) }));
  const plugin = devCredential();
  const ctx = context(undefined, host);
  expect(await plugin.transformIndexHtml('', ctx)).toBeUndefined();
  expect(await plugin.transformIndexHtml('', ctx)).toBeUndefined();
  expect(ctx.server.config.logger.warn).toHaveBeenCalledTimes(1);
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
  for (const credential of ['a'.repeat(43), 'b'.repeat(43)]) {
    await write(JSON.stringify({ pid: 123, credential }));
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

it('escapes inline script data and preserves a host-provided configuration', async () => {
  const credential = 'c'.repeat(43);
  await write(JSON.stringify({ credential }));
  const apiUrl = 'http://localhost:8100/</script><script>"';
  const [tag] = await devCredential().transformIndexHtml('', context(apiUrl));
  expect(tag.children).not.toContain('<');
  const window = { get top() { return this; } };
  runInNewContext(tag.children, { window });
  expect(window).toHaveProperty('__ENDLESS_DESKTOP__', { apiUrl, credential });
  const host = { get top() { return this; }, __ENDLESS_DESKTOP__: Object.freeze({ apiUrl: 'host' }) };
  runInNewContext(tag.children, { window: host });
  expect(host.__ENDLESS_DESKTOP__).toEqual({ apiUrl: 'host' });
});

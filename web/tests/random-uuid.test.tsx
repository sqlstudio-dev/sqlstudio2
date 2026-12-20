import { expect, it } from 'vitest';
import { ensureRandomUuid } from '../src/host/randomUuid';

it('adds a version 4 UUID generator where the context has none', () => {
  const target = { getRandomValues: (array: Uint8Array) => globalThis.crypto.getRandomValues(array) } as unknown as Crypto;
  ensureRandomUuid(target);
  const values = new Set(Array.from({ length: 100 }, () => target.randomUUID()));
  expect(values.size).toBe(100);
  for (const value of values) expect(value).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

it('keeps the native generator', () => {
  const native = () => '00000000-0000-4000-8000-000000000000' as const;
  const target = { randomUUID: native } as unknown as Crypto;
  ensureRandomUuid(target);
  expect(target.randomUUID).toBe(native);
});

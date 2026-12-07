import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

import { expect, test } from 'vitest';

// `vite-plus/pack` re-exports the tsdown build bundled into core, so it must keep tsdown's runtime API.
test('exposes every tsdown value export from vite-plus/pack', async () => {
  const [pack, tsdown] = await Promise.all([import('../pack.ts'), import('tsdown')]);
  const expected = Object.keys(tsdown).filter((key) => key !== 'default');
  expect(expected.length, 'sanity: tsdown should expose value exports').toBeGreaterThan(0);
  const available = new Map(Object.entries(pack));
  const missing = expected.filter((key) => available.get(key) === undefined);
  expect(missing, 'tsdown value exports missing from vite-plus/pack').toEqual([]);
});

function isTsrsModuleUrl(value: unknown): value is () => string | undefined {
  return typeof value === 'function';
}

// Core does not depend on `tsrs`. Its bundled declaration plugin calls this
// function when a config selects `generator: 'tsrs'` without `dts.tsrs.moduleUrl`.
test('registers the tsrs of vite-plus for the declaration plugin in core', async () => {
  await import('../pack.ts');
  const registered: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    Symbol.for('vite-plus:tsrs-module-url'),
  )?.value;
  assert.ok(isTsrsModuleUrl(registered));
  expect(registered()).toBe(pathToFileURL(createRequire(import.meta.url).resolve('tsrs')).href);
});

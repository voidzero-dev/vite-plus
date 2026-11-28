import type { PluginOption } from 'vite';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { withConfigMetadataResolution } from '../define-config.ts';
import { defineConfig, lazyPlugins } from '../index.ts';

let originalMetadataEnv: string | undefined;

beforeEach(() => {
  originalMetadataEnv = process.env.VP_RESOLVING_CONFIG_METADATA;
  delete process.env.VP_RESOLVING_CONFIG_METADATA;
});

afterEach(() => {
  if (originalMetadataEnv === undefined) {
    delete process.env.VP_RESOLVING_CONFIG_METADATA;
  } else {
    process.env.VP_RESOLVING_CONFIG_METADATA = originalMetadataEnv;
  }
});

// lazyPlugins tests — plugins load by default, and are skipped only while a
// config-metadata resolution is in progress (withConfigMetadataResolution).
// The decision does not depend on which command is running, so a build spawned
// by a `vp run` verbatim task or a `vp exec` child keeps its plugins.

test('lazyPlugins executes the callback by default', () => {
  const result = lazyPlugins(() => [{ name: 'test' }]);
  expect(result).toEqual([{ name: 'test' }]);
});

test('lazyPlugins returns an empty array during a config-metadata resolution', () => {
  process.env.VP_RESOLVING_CONFIG_METADATA = '1';
  const cb = vi.fn<() => Array<PluginOption>>(() => [{ name: 'my-plugin' }]);
  const result = lazyPlugins(cb);
  expect(result).toEqual([]);
  expect(cb).not.toHaveBeenCalled();
});

test('withConfigMetadataResolution skips plugins during the resolution and restores after', async () => {
  const cb = vi.fn<() => Array<PluginOption>>(() => [{ name: 'my-plugin' }]);
  // Initialized so the assignment inside the async closure satisfies
  // definite-assignment analysis now that the return type excludes `undefined`.
  let during: ReturnType<typeof lazyPlugins> = [];
  const returned = await withConfigMetadataResolution(async () => {
    during = lazyPlugins(cb);
    return 'result';
  });
  expect(returned).toBe('result');
  expect(during).toEqual([]);
  expect(cb).not.toHaveBeenCalled();
  // marker cleared after → plugins load again
  expect(lazyPlugins(() => [{ name: 'after' }])).toEqual([{ name: 'after' }]);
});

test('withConfigMetadataResolution restores a pre-existing marker (nesting)', async () => {
  process.env.VP_RESOLVING_CONFIG_METADATA = '1';
  await withConfigMetadataResolution(async () => {
    expect(process.env.VP_RESOLVING_CONFIG_METADATA).toBe('1');
  });
  expect(process.env.VP_RESOLVING_CONFIG_METADATA).toBe('1');
});

test('withConfigMetadataResolution keeps the marker set across overlapping resolutions', async () => {
  let releaseFirst!: () => void;
  const firstPending = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  // Two metadata resolutions overlap; the second finishes while the first is
  // still awaiting. The marker must stay set until BOTH complete.
  const first = withConfigMetadataResolution(async () => {
    await firstPending;
    return 'first';
  });
  const second = withConfigMetadataResolution(async () => 'second');
  expect(await second).toBe('second');
  // first is still in flight → lazyPlugins must still skip
  expect(lazyPlugins(() => [{ name: 'plugin' }])).toEqual([]);
  releaseFirst();
  expect(await first).toBe('first');
  // both done → marker cleared, plugins load again
  expect(lazyPlugins(() => [{ name: 'after' }])).toEqual([{ name: 'after' }]);
});

test('lazyPlugins supports async callback', async () => {
  const result = lazyPlugins(async () => {
    const plugin = await Promise.resolve({ name: 'async-plugin' });
    return [plugin];
  });
  // Async factory wraps the promise in an array for Vite's asyncFlatten
  expect(await Promise.all(result)).toEqual([[{ name: 'async-plugin' }]]);
});

test('lazyPlugins returns an empty array for async callback during metadata resolution', () => {
  process.env.VP_RESOLVING_CONFIG_METADATA = '1';
  const result = lazyPlugins(async () => {
    return [{ name: 'async-plugin' }];
  });
  expect(result).toEqual([]);
});

test('lazyPlugins wraps sync function returning a Promise into array', async () => {
  // A sync function that returns a Promise (not an async function) — same handling as async
  const result = lazyPlugins(() => Promise.resolve([{ name: 'sync-promise-plugin' }]));
  expect(await Promise.all(result)).toEqual([[{ name: 'sync-promise-plugin' }]]);
});

// defineConfig auto-injects four internal plugins before user-supplied
// plugins: vite-plus:vitest-resolver, vite-plus:auto-inline-matcher-deps,
// vite-plus:coverage-version-guard, and vite-plus:vitest-cache-paths. The
// helper below strips those prefix entries so tests can assert on
// user-supplied plugins only.
const RESOLVER_PLUGIN_NAME = 'vite-plus:vitest-resolver';
const AUTO_INLINE_PLUGIN_NAME = 'vite-plus:auto-inline-matcher-deps';
const COVERAGE_GUARD_PLUGIN_NAME = 'vite-plus:coverage-version-guard';
const CACHE_PATHS_PLUGIN_NAME = 'vite-plus:vitest-cache-paths';
const userPlugins = (plugins: unknown): Array<unknown> => {
  expect(Array.isArray(plugins)).toBe(true);
  if (!Array.isArray(plugins)) {
    throw new TypeError('Expected a plugin array');
  }
  const arr: Array<unknown> = plugins;
  expect(arr[0]).toHaveProperty('name', RESOLVER_PLUGIN_NAME);
  expect(arr[1]).toHaveProperty('name', AUTO_INLINE_PLUGIN_NAME);
  expect(arr[2]).toHaveProperty('name', COVERAGE_GUARD_PLUGIN_NAME);
  expect(arr[3]).toHaveProperty('name', CACHE_PATHS_PLUGIN_NAME);
  return arr.slice(4);
};

// lazyPlugins type compatibility tests — these verify at compile time that
// lazyPlugins return types satisfy Vite's plugins?: PluginOption[] field.

// Regression test for gh-3597: under `exactOptionalPropertyTypes`, Vite's
// optional `plugins?: PluginOption[]` property rejects an explicit `undefined`,
// so the public `lazyPlugins` return type must never include `undefined`.
// When it does, this annotation resolves to `never` and fails to compile.
const lazyPluginsReturnExcludesUndefined: [undefined] extends [ReturnType<typeof lazyPlugins>]
  ? never
  : true = true;

test('lazyPlugins return type never includes undefined (exactOptionalPropertyTypes)', () => {
  expect(lazyPluginsReturnExcludesUndefined).toBe(true);
});

test('lazyPlugins sync return type satisfies plugins field', () => {
  // Must compile: plugins accepts PluginOption[]
  const config = defineConfig({
    plugins: lazyPlugins(() => [{ name: 'sync-type-test' }]),
  });
  expect(userPlugins(config.plugins).length).toBe(1);
});

test('lazyPlugins async return type satisfies plugins field', async () => {
  // Must compile: async overload returns PluginOption[], not Promise
  const config = defineConfig({
    plugins: lazyPlugins(async () => {
      return [{ name: 'async-type-test' }];
    }),
  });
  expect(await Promise.all(userPlugins(config.plugins))).toEqual([[{ name: 'async-type-test' }]]);
});

test('lazyPlugins empty-array return during metadata resolution satisfies plugins field', () => {
  process.env.VP_RESOLVING_CONFIG_METADATA = '1';
  // Must compile: the empty array is accepted by plugins?: PluginOption[]
  const config = defineConfig({
    plugins: lazyPlugins(() => [{ name: 'skipped' }]),
  });
  // lazyPlugins returns an empty array, but defineConfig still injects its rewrite plugin.
  expect(userPlugins(config.plugins).length).toBe(0);
});

test('lazyPlugins with vitest configureVitest plugin satisfies plugins field', () => {
  const config = defineConfig({
    plugins: lazyPlugins(() => [
      {
        name: 'vitest-plugin',
        configureVitest() {},
      },
    ]),
  });
  const userOnly = userPlugins(config.plugins);
  expect(userOnly.length).toBe(1);
  expect(userOnly[0]).toHaveProperty('name', 'vitest-plugin');
});

// defineConfig compatibility tests

test('defineConfig supports mixed PluginOption types in array', () => {
  const plugins: Array<PluginOption> = [
    { name: 'sync-plugin' },
    false,
    Promise.resolve({ name: 'promised-plugin' }),
    [{ name: 'nested-plugin' }],
    null,
    undefined,
  ];
  const config = defineConfig({ plugins });
  expect(userPlugins(config.plugins)).toEqual(plugins);
});

test('defineConfig supports empty plugins array', () => {
  const config = defineConfig({
    plugins: [],
  });
  expect(userPlugins(config.plugins).length).toBe(0);
});

test('defineConfig supports config without plugins', () => {
  const config = defineConfig({});
  // defineConfig always injects its rewrite plugin even when user omits `plugins`.
  expect(userPlugins(config.plugins).length).toBe(0);
});

test('defineConfig supports function config with plain plugins array', () => {
  const configFn = defineConfig(() => ({
    plugins: [{ name: 'fn-plugin' }],
  }));
  const config = configFn({ command: 'build', mode: 'production' });
  expect(userPlugins(config.plugins).length).toBe(1);
});

test('defineConfig contextually types tool config in async functions', async () => {
  const configFn = defineConfig(async () => ({
    lint: {
      rules: {
        'no-console': 'warn',
      },
    },
    plugins: [{ name: 'async-fn-plugin' }],
  }));
  const config = await configFn({ command: 'build', mode: 'production' });
  expect(userPlugins(config.plugins).length).toBe(1);
  expect(config.lint?.rules?.['no-console']).toBe('warn');
});

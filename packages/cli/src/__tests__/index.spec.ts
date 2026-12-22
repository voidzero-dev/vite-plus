import type { PluginOption } from 'vite';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { withConfigMetadataResolution } from '../define-config.ts';
import { loadEnv as loadDotenv } from '../dotenv/own-env.ts';
import { dotenvEntry } from '../dotenv/vite-plugin.ts';
import { defineConfig, lazyPlugins, loadEnv } from '../index.ts';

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

test('exports the loadEnv that knows the values of varlock, not the one of Vite', () => {
  expect(loadEnv).toBe(loadDotenv);
});

// lazyPlugins tests — plugins load by default, and are skipped only inside a
// config-metadata resolution (withConfigMetadataResolution), or in a process
// that sets VP_RESOLVING_CONFIG_METADATA, such as oxlint or oxfmt.
// The decision does not depend on which command is running, so a build spawned
// by a `vp run` verbatim task or a `vp exec` child keeps its plugins.

test('lazyPlugins executes the callback by default', () => {
  const result = lazyPlugins(() => [{ name: 'test' }]);
  expect(result).toEqual([{ name: 'test' }]);
});

test('lazyPlugins returns an empty array when the metadata variable is set', () => {
  process.env.VP_RESOLVING_CONFIG_METADATA = '1';
  const cb = vi.fn<() => Array<PluginOption>>(() => [{ name: 'my-plugin' }]);
  const result = lazyPlugins(cb);
  expect(result).toEqual([]);
  expect(cb).not.toHaveBeenCalled();
});

// Vite awaits the plugin entries when it flattens the list.
async function flattenPlugins(plugins: Array<PluginOption>): Promise<Array<PluginOption>> {
  return (await Promise.all(plugins)).flat();
}

test('withConfigMetadataResolution skips plugins only inside the resolution', async () => {
  const cb = vi.fn<() => Array<PluginOption>>(() => [{ name: 'my-plugin' }]);
  const during = await withConfigMetadataResolution(async () => {
    // The environment is shared with builds and child processes of this process.
    expect(process.env.VP_RESOLVING_CONFIG_METADATA).toBeUndefined();
    return flattenPlugins(lazyPlugins(cb));
  });
  expect(during).toEqual([]);
  expect(cb).not.toHaveBeenCalled();
  expect(lazyPlugins(() => [{ name: 'after' }])).toEqual([{ name: 'after' }]);
});

test('withConfigMetadataResolution keeps skipping plugins after a nested resolution', async () => {
  const cb = vi.fn<() => Array<PluginOption>>(() => [{ name: 'my-plugin' }]);
  const during = await withConfigMetadataResolution(async () => {
    await withConfigMetadataResolution(async () => {});
    return flattenPlugins(lazyPlugins(cb));
  });
  expect(during).toEqual([]);
  expect(cb).not.toHaveBeenCalled();
});

test('withConfigMetadataResolution isolates overlapping resolutions', async () => {
  let releaseFirst!: () => void;
  const firstPending = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const cb = vi.fn<() => Array<PluginOption>>(() => [{ name: 'my-plugin' }]);
  const first = withConfigMetadataResolution(async () => {
    await firstPending;
    return flattenPlugins(lazyPlugins(cb));
  });
  const second = withConfigMetadataResolution(async () => 'second');
  expect(await second).toBe('second');
  // The first resolution is still pending, but this code runs outside it.
  expect(lazyPlugins(() => [{ name: 'build' }])).toEqual([{ name: 'build' }]);
  releaseFirst();
  // The end of the second resolution does not affect the first.
  expect(await first).toEqual([]);
  expect(cb).not.toHaveBeenCalled();
});

test('lazyPlugins supports async callback', async () => {
  const result = lazyPlugins(async () => {
    const plugin = await Promise.resolve({ name: 'async-plugin' });
    return [plugin];
  });
  // Async factory wraps the promise in an array for Vite's asyncFlatten
  expect(await Promise.all(result)).toEqual([[{ name: 'async-plugin' }]]);
});

test('lazyPlugins returns an empty array for async callback when the metadata variable is set', () => {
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
// dotenv entry comes after them. The helper below strips these entries so
// tests can assert on user-supplied plugins only.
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
  expect(arr.at(-1)).toBe(dotenvEntry);
  return arr.slice(4, -1);
};

// lazyPlugins type compatibility tests — these verify at compile time that
// lazyPlugins return types satisfy Vite's plugins?: PluginOption[] field.

test('lazyPlugins sync return type satisfies plugins field', () => {
  const config = defineConfig({
    plugins: lazyPlugins(() => [{ name: 'sync-type-test' }]),
  });
  expect(userPlugins(config.plugins).length).toBe(1);
});

test('lazyPlugins async return type satisfies plugins field', async () => {
  const config = defineConfig({
    plugins: lazyPlugins(async () => {
      return [{ name: 'async-type-test' }];
    }),
  });
  expect(await Promise.all(userPlugins(config.plugins))).toEqual([[{ name: 'async-type-test' }]]);
});

test('lazyPlugins empty-array return with the metadata variable set satisfies plugins field', () => {
  process.env.VP_RESOLVING_CONFIG_METADATA = '1';
  const config = defineConfig({
    plugins: lazyPlugins(() => [{ name: 'skipped' }]),
  });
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

test('defineConfig supports promise config', async () => {
  const config = await defineConfig(
    Promise.resolve({
      plugins: [{ name: 'promise-plugin' }],
    }),
  );
  expect(userPlugins(config.plugins).length).toBe(1);
});

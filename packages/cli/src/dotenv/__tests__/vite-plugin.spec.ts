import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ConfigEnv, Plugin, UserConfig } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CONFIG_METADATA_ENV } from '../../utils/constants.ts';
import { pkgRoot } from '../../utils/path.ts';
import {
  dotenvPlugins,
  findDependencyBinDir,
  prependPathEntry,
  scanFailureMessage,
  varlockResolvePlugin,
} from '../vite-plugin.ts';

const importTime = vi.hoisted(() => ({
  order: [] as string[],
  telemetry: undefined as string | undefined,
  runtimeTelemetry: 'not imported' as string | undefined,
}));

vi.mock('varlock/env', () => {
  importTime.order.push('varlock/env');
  importTime.runtimeTelemetry = process.env.VARLOCK_TELEMETRY_DISABLED;
  return {};
});

vi.mock('@varlock/vite-integration', () => {
  importTime.order.push('@varlock/vite-integration');
  importTime.telemetry = process.env.VARLOCK_TELEMETRY_DISABLED;
  return {
    varlockVitePlugin: () => [{ name: 'varlock-lifecycle' }, { name: 'varlock-main' }],
  };
});

async function loadPlugins(config: UserConfig): Promise<Plugin[]> {
  const plugins: unknown[] = await Promise.all(
    dotenvPlugins(config).map((plugin) => Promise.resolve(plugin)),
  );
  return plugins.flat(Infinity) as Plugin[];
}

function pluginNames(plugins: unknown[]): string[] {
  return plugins.map((plugin) => (plugin as Plugin).name);
}

/** The plugins that Vite keeps for one resolution, filtered like Vite's `filterPlugin`. */
function applied(plugins: Plugin[], config: UserConfig, env: ConfigEnv): string[] {
  return plugins
    .filter((plugin) => {
      if (typeof plugin.apply === 'function') {
        return plugin.apply({ ...config }, env);
      }
      return plugin.apply === undefined || plugin.apply === env.command;
    })
    .map((plugin) => plugin.name);
}

function buildEnv(): ConfigEnv {
  return { command: 'build', mode: 'production', isSsrBuild: false, isPreview: false };
}

describe('dotenv Vite plugins', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-plugin-'));
    vi.stubEnv(CONFIG_METADATA_ENV, undefined);
    vi.stubEnv('VARLOCK_TELEMETRY_DISABLED', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('detects a schema through varlock.loadPath in package.json', async () => {
    expect(dotenvPlugins({ root })).toEqual([]);
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ varlock: { loadPath: './env/' } }),
    );
    expect(await loadPlugins({ root })).not.toHaveLength(0);
  });

  it('adds nothing without a schema', () => {
    expect(dotenvPlugins({ root })).toEqual([]);
  });

  it('adds nothing while a config is read only for metadata', () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    vi.stubEnv(CONFIG_METADATA_ENV, '1');
    expect(dotenvPlugins({ root })).toEqual([]);
  });

  it('adds nothing when dotenv.schema is false', () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    expect(dotenvPlugins({ root, dotenv: { schema: false } })).toEqual([]);
  });

  it('imports the integration with telemetry off, then restores the environment', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    const plugins = await loadPlugins({ root });
    expect(plugins.map((plugin) => plugin.name)).toEqual([
      'vite-plus:dotenv-resolve',
      'varlock-lifecycle',
      'varlock-main',
      'vite-plus:dotenv-scan-build-output',
    ]);
    expect(importTime.telemetry).toBe('1');
    expect(process.env.VARLOCK_TELEMETRY_DISABLED).toBeUndefined();
  });

  it('loads the varlock runtime before it changes the environment', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    await loadPlugins({ root });
    // The runtime snapshots process.env on first load and restores it on reload.
    expect(importTime.order).toEqual(['varlock/env', '@varlock/vite-integration']);
    expect(importTime.runtimeTelemetry).toBeUndefined();
  });

  it('keeps only the first group when composed configs carry several', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    const first = await loadPlugins({ root });
    const second = await loadPlugins({ root });
    const plugins = [...first, ...second];
    const expected = [
      'vite-plus:dotenv-resolve',
      'varlock-lifecycle',
      'varlock-main',
      'vite-plus:dotenv-scan-build-output',
    ];
    expect(applied(plugins, { root }, buildEnv())).toEqual(expected);
    // A new resolution, such as a dev server restart, is claimed again.
    expect(applied(plugins, { root }, buildEnv())).toEqual(expected);
  });

  it('reads the dotenv options from the merged config', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    const plugins = await loadPlugins({ root });
    expect(applied(plugins, { root, dotenv: { scanBuildOutput: false } }, buildEnv())).toEqual([
      'vite-plus:dotenv-resolve',
      'varlock-lifecycle',
      'varlock-main',
    ]);
    expect(applied(plugins, { root, dotenv: { schema: false } }, buildEnv())).toEqual([]);
    expect(
      applied(plugins, { root }, { ...buildEnv(), command: 'serve', mode: 'development' }),
    ).toEqual(['vite-plus:dotenv-resolve', 'varlock-lifecycle', 'varlock-main']);
  });

  it('requires a schema only when the merged config keeps dotenv.schema: true', () => {
    const plugins = dotenvPlugins({ root, dotenv: { schema: true } }) as Plugin[];
    expect(pluginNames(plugins)).toEqual(['vite-plus:dotenv-require-schema']);
    expect(applied(plugins, { root, dotenv: { schema: false } }, buildEnv())).toEqual([]);
    expect(applied(plugins, { root, dotenv: { schema: true } }, buildEnv())).toEqual([
      'vite-plus:dotenv-require-schema',
    ]);
    expect(() => resolveWith(plugins[0], { root })).toThrow(
      `\`dotenv.schema\` is true, but ${root} has no .env.schema`,
    );
  });

  it('names a schema that exists only in the final Vite root', () => {
    const app = path.join(root, 'app');
    fs.mkdirSync(app);
    fs.writeFileSync(path.join(app, '.env.schema'), '');
    const [plugin] = dotenvPlugins({ root, dotenv: { schema: true } }) as Plugin[];
    expect(() => resolveWith(plugin, { root: app })).toThrow(
      `\`dotenv.schema\` is true, and ${app} has a schema, but it was not loaded`,
    );
  });
});

/** Run a plugin's `configResolved` with a minimal resolved config. */
function resolveWith(plugin: Plugin, config: UserConfig & { root: string }): void {
  const hook = plugin.configResolved as (config: unknown) => void;
  hook(config);
}

describe('varlockResolvePlugin', () => {
  it('resolves varlock imports from the vite-plus package', async () => {
    const plugin = varlockResolvePlugin();
    const hook = plugin.resolveId as {
      filter: { id: RegExp };
      handler: (this: unknown, source: string, importer: string, options: object) => unknown;
    };
    expect(hook.filter.id.test('varlock')).toBe(true);
    expect(hook.filter.id.test('varlock/env')).toBe(true);
    expect(hook.filter.id.test('vite-plus/env')).toBe(true);
    expect(hook.filter.id.test('varlock-plugin')).toBe(false);
    expect(hook.filter.id.test('vite-plus/test')).toBe(false);

    const resolve = vi.fn(async () => ({ id: '/resolved/env.js' }));
    const result = await hook.handler.call({ resolve }, 'varlock/env', '/app/src/main.ts', {
      ssr: true,
    });
    expect(result).toEqual({ id: '/resolved/env.js' });
    expect(resolve).toHaveBeenCalledWith('varlock/env', path.join(pkgRoot, 'package.json'), {
      ssr: true,
      skipSelf: true,
    });
  });

  it('resolves vite-plus/env to the same varlock/env module', async () => {
    const hook = varlockResolvePlugin().resolveId as {
      handler: (this: unknown, source: string, importer: string, options: object) => unknown;
    };
    const resolve = vi.fn(async () => ({ id: '/resolved/env.js' }));
    await hook.handler.call({ resolve }, 'vite-plus/env', '/app/src/main.ts', {});
    expect(resolve).toHaveBeenCalledWith('varlock/env', path.join(pkgRoot, 'package.json'), {
      skipSelf: true,
    });
  });

  it('bundles varlock in server environments only', () => {
    const configEnvironment = varlockResolvePlugin().configEnvironment as (
      name: string,
      config: { consumer?: 'client' | 'server' },
    ) => unknown;
    expect(configEnvironment('ssr', {})).toEqual({ resolve: { noExternal: ['varlock'] } });
    expect(configEnvironment('worker', { consumer: 'server' })).toEqual({
      resolve: { noExternal: ['varlock'] },
    });
    expect(configEnvironment('client', {})).toBeUndefined();
    expect(configEnvironment('browser', { consumer: 'client' })).toBeUndefined();
  });
});

describe('scanFailureMessage', () => {
  it('passes on exit code 0', () => {
    expect(scanFailureMessage({ status: 0, signal: null, error: undefined }, 'dist')).toBe(
      undefined,
    );
  });

  it('tells a spawn error and a signal apart from scan findings', () => {
    expect(
      scanFailureMessage({ status: null, signal: null, error: new Error('spawn ENOENT') }, 'dist'),
    ).toBe('Could not run `varlock scan` on dist: spawn ENOENT');
    expect(scanFailureMessage({ status: null, signal: 'SIGTERM', error: undefined }, 'dist')).toBe(
      '`varlock scan` on dist was stopped by SIGTERM.',
    );
    expect(scanFailureMessage({ status: 1, signal: null, error: undefined }, 'dist')).toContain(
      'it found sensitive values from the env config, or it could not load the config',
    );
  });
});

describe('findDependencyBinDir', () => {
  let packageRoot: string;

  beforeEach(() => {
    packageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-bin-'));
    fs.mkdirSync(path.join(packageRoot, 'node_modules', '.bin'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(packageRoot, { recursive: true, force: true });
  });

  it('finds the package-local bin link that pnpm creates', () => {
    const binDir = path.join(packageRoot, 'node_modules', '.bin');
    expect(findDependencyBinDir(packageRoot, 'varlock', 'linux')).toBeUndefined();
    fs.writeFileSync(path.join(binDir, 'varlock'), '');
    expect(findDependencyBinDir(packageRoot, 'varlock', 'linux')).toBe(binDir);
    expect(findDependencyBinDir(packageRoot, 'varlock', 'win32')).toBeUndefined();
    fs.writeFileSync(path.join(binDir, 'varlock.cmd'), '');
    expect(findDependencyBinDir(packageRoot, 'varlock', 'win32')).toBe(binDir);
  });
});

describe('prependPathEntry', () => {
  it('prepends once and keeps the existing key casing', () => {
    const env: NodeJS.ProcessEnv = { Path: 'C:\\bin;C:\\tools' };
    prependPathEntry(env, 'C:\\vp\\.bin', ';');
    prependPathEntry(env, 'C:\\vp\\.bin', ';');
    expect(env).toEqual({ Path: 'C:\\vp\\.bin;C:\\bin;C:\\tools' });
  });

  it('creates PATH when it is missing', () => {
    const env: NodeJS.ProcessEnv = {};
    prependPathEntry(env, '/vp/.bin', ':');
    expect(env).toEqual({ PATH: '/vp/.bin' });
  });
});

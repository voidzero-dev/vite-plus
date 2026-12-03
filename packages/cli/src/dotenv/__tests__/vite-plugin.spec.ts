import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ConfigEnv, Plugin, UserConfig } from 'vite';
import { mergeConfig } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defineConfig } from '../../define-config.ts';
import { CONFIG_METADATA_ENV } from '../../utils/constants.ts';
import { pkgRoot } from '../../utils/path.ts';
import { findDependencyBinDir, prependPathEntry } from '../integration.ts';
import {
  dotenvPlugins,
  dotenvProjectPlugins,
  isDotenvEntry,
  scanFailureMessage,
  varlockResolvePlugin,
  clientEnvFilterPlugin,
  validationGuardPlugin,
} from '../vite-plugin.ts';

const importTime = vi.hoisted(() => ({
  order: [] as Array<string>,
  telemetry: undefined as string | undefined,
  runtimeTelemetry: 'not imported' as string | undefined,
  pluginOptions: [] as Array<unknown>,
}));

vi.mock('varlock/env', () => {
  importTime.order.push('varlock/env');
  importTime.runtimeTelemetry = process.env.VARLOCK_TELEMETRY_DISABLED;
  return { getPreInjectionProcessEnv: () => process.env };
});

vi.mock('@varlock/vite-integration', () => {
  importTime.order.push('@varlock/vite-integration');
  importTime.telemetry = process.env.VARLOCK_TELEMETRY_DISABLED;
  return {
    varlockVitePlugin: (options: unknown) => {
      importTime.pluginOptions.push(options);
      return [{ name: 'varlock-lifecycle' }, { name: 'varlock-main' }];
    },
  };
});

function isPlugin(value: unknown): value is Plugin {
  return (
    typeof value === 'object' && value !== null && 'name' in value && typeof value.name === 'string'
  );
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

function flattenPlugins(value: unknown): Array<Plugin> {
  if (Array.isArray(value)) {
    return value.flatMap((item: unknown) => flattenPlugins(item));
  }
  return isPlugin(value) ? [value] : [];
}

async function loadPlugins(config: UserConfig): Promise<Array<Plugin>> {
  const plugins: Array<unknown> = await Promise.all(
    dotenvPlugins(config).map((plugin) => Promise.resolve(plugin)),
  );
  return flattenPlugins(plugins);
}

function pluginNames(plugins: Array<unknown>): Array<string> {
  return flattenPlugins(plugins).map((plugin) => plugin.name);
}

/** The plugins that Vite keeps for one resolution, filtered like Vite's `filterPlugin`. */
function applied(plugins: Array<Plugin>, config: UserConfig, env: ConfigEnv): Array<string> {
  return plugins.flatMap((plugin) => {
    const keep =
      typeof plugin.apply === 'function'
        ? plugin.apply({ ...config }, env)
        : plugin.apply === undefined || plugin.apply === env.command;
    return keep ? [plugin.name] : [];
  });
}

function buildEnv(): ConfigEnv {
  return { command: 'build', mode: 'production', isSsrBuild: false, isPreview: false };
}

// The owner record lives on globalThis; keep it out of other test files.
afterEach(() => {
  resetIntegrationOwner();
});

describe('dotenv Vite plugins', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-plugin-'));
    vi.stubEnv(CONFIG_METADATA_ENV, undefined);
    vi.stubEnv('VARLOCK_TELEMETRY_DISABLED', undefined);
    resetIntegrationOwner();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Must stay first: the integration import is cached for the whole file.
  it('does not import the integration until Vite awaits the entry', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    const [entry] = dotenvPlugins({ root });
    expect(isDotenvEntry(entry)).toBe(true);
    expect(importTime.order).toEqual([]);
    const pending: unknown = entry;
    if (!isThenable(pending)) {
      throw new TypeError('Expected the lazy dotenv entry');
    }
    await pending;
    expect(importTime.order).toEqual(['varlock/env', '@varlock/vite-integration']);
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
      'vite-plus:dotenv-client-env',
      'vite-plus:dotenv-validation',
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
      'vite-plus:dotenv-client-env',
      'vite-plus:dotenv-validation',
      'vite-plus:dotenv-scan-build-output',
    ];
    expect(applied(plugins, { root }, buildEnv())).toEqual(expected);
    // A new resolution, such as a dev server restart, is claimed again.
    expect(applied(plugins, { root }, buildEnv())).toEqual(expected);
  });

  it('fails when a second config loads a different schema in the same process', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    const app = path.join(root, 'packages/app');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, '.env.schema'), '');
    const first = await loadPlugins({ root });
    const second = await loadPlugins({ root: app });
    expect(applied(first, { root }, buildEnv())).toContain('varlock-main');
    expect(() => applied(second, { root: app }, buildEnv())).toThrow(
      'Two configs in one vp process load different .env.schema files',
    );
  });

  it('fails when merged configs bring different schemas into one resolution', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    const app = path.join(root, 'app');
    fs.mkdirSync(app);
    fs.writeFileSync(path.join(app, '.env.schema'), '');
    const plugins = [...(await loadPlugins({ root })), ...(await loadPlugins({ root: app }))];
    expect(() => applied(plugins, { root: app }, buildEnv())).toThrow(
      'Two configs in one vp process load different .env.schema files',
    );
  });

  it('reuses the claimed schema in independent projects, without validation or scan', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    expect(dotenvProjectPlugins({})).toEqual([]);
    applied(await loadPlugins({ root }), { root }, buildEnv());
    const [entry] = dotenvProjectPlugins({ root: path.join(root, 'packages/a') });
    expect(isDotenvEntry(entry)).toBe(true);
    const plugins = flattenPlugins(await Promise.resolve(entry));
    expect(applied(plugins, { root: path.join(root, 'packages/a') }, buildEnv())).toEqual([
      'vite-plus:dotenv-resolve',
      'varlock-lifecycle',
      'varlock-main',
      'vite-plus:dotenv-client-env',
    ]);
    expect(dotenvProjectPlugins({ dotenv: { schema: false } })).toEqual([]);
  });

  it('keeps the integration on the detected schema root in every project', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    const plugins = await loadPlugins({ root });
    // The integration loads from rootDir, so another Vite root does not reload it.
    expect(importTime.pluginOptions.at(-1)).toEqual({ rootDir: root });
    expect(applied(plugins, { root }, buildEnv())).toContain('varlock-main');
    // An inherited project with its own root keeps the transforms and ENV setup.
    expect(applied(plugins, { root: path.join(root, 'packages/a') }, buildEnv())).toContain(
      'varlock-main',
    );
  });

  it('accepts a config evaluated again for another root with the same schema', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    const first = await loadPlugins({ root });
    // Vitest loads the parent config again for an inline project with its own root.
    const again = await loadPlugins({ root });
    expect(applied(first, { root }, buildEnv())).toContain('varlock-main');
    expect(applied(again, { root: path.join(root, 'packages/a') }, buildEnv())).toContain(
      'varlock-main',
    );
  });

  it('reads the dotenv options from the merged config', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    const plugins = await loadPlugins({ root });
    expect(applied(plugins, { root, dotenv: { scanBuildOutput: false } }, buildEnv())).toEqual([
      'vite-plus:dotenv-resolve',
      'varlock-lifecycle',
      'varlock-main',
      'vite-plus:dotenv-client-env',
      'vite-plus:dotenv-validation',
    ]);
    expect(applied(plugins, { root, dotenv: { schema: false } }, buildEnv())).toEqual([]);
    expect(
      applied(plugins, { root }, { ...buildEnv(), command: 'serve', mode: 'development' }),
    ).toEqual([
      'vite-plus:dotenv-resolve',
      'varlock-lifecycle',
      'varlock-main',
      'vite-plus:dotenv-client-env',
      'vite-plus:dotenv-validation',
    ]);
  });

  it('requires a schema only when the merged config keeps dotenv.schema: true', () => {
    const plugins = flattenPlugins(dotenvPlugins({ root, dotenv: { schema: true } }));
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
    const [plugin] = flattenPlugins(dotenvPlugins({ root, dotenv: { schema: true } }));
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
      handler: (
        this: unknown,
        source: string,
        importer: string,
        options: { ssr?: boolean },
      ) => Promise<{ id: string } | null>;
    };
    expect(hook.filter.id.test('varlock')).toBe(true);
    expect(hook.filter.id.test('varlock/env')).toBe(true);
    expect(hook.filter.id.test('vite-plus/dotenv')).toBe(true);
    expect(hook.filter.id.test('varlock-plugin')).toBe(false);
    expect(hook.filter.id.test('vite-plus/test')).toBe(false);

    const resolve = vi.fn<
      (
        id: string,
        importer: string,
        options: { ssr?: boolean; skipSelf?: boolean },
      ) => Promise<{ id: string }>
    >(async () => ({ id: '/resolved/env.js' }));
    const result = await hook.handler.call({ resolve }, 'varlock/env', '/app/src/main.ts', {
      ssr: true,
    });
    expect(result).toEqual({ id: '/resolved/env.js' });
    expect(resolve).toHaveBeenCalledWith('varlock/env', path.join(pkgRoot, 'package.json'), {
      ssr: true,
      skipSelf: true,
    });
  });

  it('resolves vite-plus/dotenv to the same varlock/env module', async () => {
    const hook = varlockResolvePlugin().resolveId as {
      handler: (
        this: unknown,
        source: string,
        importer: string,
        options: { ssr?: boolean },
      ) => Promise<{ id: string } | null>;
    };
    const resolve = vi.fn<
      (
        id: string,
        importer: string,
        options: { ssr?: boolean; skipSelf?: boolean },
      ) => Promise<{ id: string }>
    >(async () => ({ id: '/resolved/env.js' }));
    await hook.handler.call({ resolve }, 'vite-plus/dotenv', '/app/src/main.ts', {});
    expect(resolve).toHaveBeenCalledWith('varlock/env', path.join(pkgRoot, 'package.json'), {
      skipSelf: true,
    });
  });

  it('bundles varlock in server environments only', () => {
    const configEnvironment = varlockResolvePlugin().configEnvironment as (
      name: string,
      config: { consumer?: 'client' | 'server' },
    ) => { resolve: { noExternal: Array<string> } } | undefined;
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

/** Resolve the guard plugin for one command; returns the check to run. */
function resolveGuard(
  state: { varlockLastError?: string; varlockLoadedEnv?: unknown },
  run: 'vitest' | 'preview' | 'dev' | 'build' = 'vitest',
  options: {
    mode?: string;
    schemaRoot?: string;
    warnings?: Array<string>;
    userEnv?: NodeJS.ProcessEnv;
  } = {},
) {
  const schemaRoot = options.schemaRoot ?? path.join(os.tmpdir(), 'vp-dotenv-no-schema');
  const userEnv = options.userEnv ?? {};
  const plugin = validationGuardPlugin(state as never, schemaRoot, () => userEnv);
  const config = plugin.config as { handler: (config: UserConfig, env: ConfigEnv) => void };
  config.handler(
    { environments: run === 'vitest' ? { __vitest__: {} } : {} },
    {
      command: run === 'build' ? 'build' : 'serve',
      mode: options.mode ?? 'test',
      isSsrBuild: false,
      isPreview: run === 'preview',
    },
  );
  const logger = { warn: (message: string) => options.warnings?.push(message) };
  return () => (plugin.configResolved as (config: unknown) => void)({ logger });
}

function resetIntegrationOwner(): void {
  Reflect.deleteProperty(globalThis, Symbol.for('vite-plus:dotenv-integration-owner'));
}

function dotenvEntries(config: UserConfig): Array<unknown> {
  return (config.plugins ?? []).filter((plugin) => isDotenvEntry(plugin));
}

describe('validationGuardPlugin', () => {
  it('fails a Vitest run or a preview when the last load reported errors', () => {
    expect(resolveGuard({ varlockLastError: 'STRIPE_SECRET_KEY is required' })).toThrow(
      'The env config failed validation, so the tests did not run.',
    );
    expect(resolveGuard({ varlockLoadedEnv: { errors: { STRIPE_SECRET_KEY: [] } } })).toThrow(
      'The env config failed validation',
    );
    expect(resolveGuard({ varlockLastError: 'invalid' }, 'preview')).toThrow(
      'The env config failed validation, so the preview did not start.',
    );
  });

  it('lets a valid config run, and leaves `vp dev` to the error page', () => {
    expect(resolveGuard({ varlockLoadedEnv: { config: {} } })).not.toThrow();
    expect(resolveGuard({ varlockLastError: 'invalid' }, 'dev')).not.toThrow();
  });
});

function loadedAs(appEnv: string) {
  return { varlockLoadedEnv: { config: { APP_ENV: { value: appEnv } } } };
}

describe('validationGuardPlugin mode check', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-mode-'));
    fs.writeFileSync(
      path.join(root, '.env.schema'),
      '# @currentEnv=$APP_ENV\n# ---\nAPP_ENV=development\n',
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('warns when a Vite mode does not match the varlock environment', () => {
    const warnings: Array<string> = [];
    resolveGuard(loadedAs('development'), 'build', {
      mode: 'staging',
      schemaRoot: root,
      warnings,
    })();
    expect(warnings).toEqual([expect.stringContaining('or run `APP_ENV=staging vp build`')]);
  });

  it('warns for the default mode only when Vite would read .env.[mode]', () => {
    const warnings: Array<string> = [];
    const build = { mode: 'production', schemaRoot: root, warnings };
    resolveGuard(loadedAs('development'), 'build', build)();
    expect(warnings).toEqual([]);

    fs.writeFileSync(path.join(root, '.env.production.local'), 'API_URL=https://example.com\n');
    resolveGuard(loadedAs('development'), 'build', {
      ...build,
      userEnv: { APP_ENV: 'development' },
    })();
    expect(warnings).toEqual([]);
    resolveGuard(loadedAs('development'), 'build', build)();
    expect(warnings).toEqual([
      expect.stringContaining('Vite mode "production" does not select the varlock environment'),
    ]);
  });

  it('stays quiet for a matching environment', () => {
    const warnings: Array<string> = [];
    resolveGuard(loadedAs('staging'), 'build', { mode: 'staging', schemaRoot: root, warnings })();
    resolveGuard(loadedAs('test'), 'vitest', { mode: 'test', schemaRoot: root, warnings })();
    expect(warnings).toEqual([]);
  });
});

describe('clientEnvFilterPlugin', () => {
  it('removes sensitive keys from import.meta.env and keeps public ones', () => {
    const plugin = clientEnvFilterPlugin({
      varlockLoadedEnv: {
        config: { VITE_SECRET: { isSensitive: true }, VITE_API_URL: { isSensitive: false } },
      },
    } as never);
    const warnings: Array<string> = [];
    const env = { VITE_SECRET: 'sk_live', VITE_API_URL: 'https://api', MODE: 'development' };
    (plugin.configResolved as (config: unknown) => void)({
      env,
      logger: { warn: (message: string) => warnings.push(message) },
    });
    expect(env).toEqual({ VITE_API_URL: 'https://api', MODE: 'development' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      'Removed values that varlock treats as sensitive from import.meta.env: VITE_SECRET.',
    );
    expect(warnings[0]).toContain('or when the schema does not declare it');
  });

  it('stays quiet when no sensitive key reached the client env', () => {
    const plugin = clientEnvFilterPlugin({
      varlockLoadedEnv: { config: { STRIPE_SECRET_KEY: { isSensitive: true } } },
    } as never);
    const warnings: Array<string> = [];
    (plugin.configResolved as (config: unknown) => void)({
      env: { MODE: 'development' },
      logger: { warn: (message: string) => warnings.push(message) },
    });
    expect(warnings).toEqual([]);
  });
});

describe('defineConfig and dotenv entries', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-define-'));
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    vi.stubEnv(CONFIG_METADATA_ENV, undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps one entry when defineConfig calls compose', () => {
    expect(dotenvEntries(defineConfig({ root }))).toHaveLength(1);
    expect(dotenvEntries(defineConfig(defineConfig({ root })))).toHaveLength(1);
  });

  it('adds a follower entry to independent projects of a root with a schema', () => {
    const config = defineConfig({
      root,
      test: {
        projects: [{ extends: false, test: { name: 'browser' } }, { test: { name: 'inherited' } }],
      },
    });
    const [independent, inherited] = config.test!.projects! as Array<UserConfig>;
    expect(dotenvEntries(independent)).toHaveLength(1);
    expect(inherited.plugins).toBeUndefined();
  });

  it('drops the entry when an outer defineConfig disables the schema', () => {
    const config = defineConfig(mergeConfig(defineConfig({ root }), { dotenv: { schema: false } }));
    expect(dotenvEntries(config)).toEqual([]);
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
    const env: NodeJS.ProcessEnv = { Path: String.raw`C:\bin;C:\tools` };
    prependPathEntry(env, String.raw`C:\vp\.bin`, ';');
    prependPathEntry(env, String.raw`C:\vp\.bin`, ';');
    expect(env).toEqual({ Path: String.raw`C:\vp\.bin;C:\bin;C:\tools` });
  });

  it('creates PATH when it is missing', () => {
    const env: NodeJS.ProcessEnv = {};
    prependPathEntry(env, '/vp/.bin', ':');
    expect(env).toEqual({ PATH: '/vp/.bin' });
  });
});

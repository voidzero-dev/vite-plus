import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ConfigEnv, Plugin, UserConfig } from 'vite';
import { mergeConfig } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defineConfig } from '../../define-config.ts';
import { CONFIG_METADATA_ENV } from '../../utils/constants.ts';
import {
  dotenvPlugins,
  dotenvProjectPlugins,
  isDotenvEntry,
  keepExternalFunction,
  requireLoadedFilesPlugin,
  scanFailureMessage,
  clientEnvFilterPlugin,
  unloadedModeFilesPlugin,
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
      'varlock-lifecycle',
      'varlock-main',
      'vite-plus:dotenv-client-env',
      'vite-plus:dotenv-require-loaded-files',
      'vite-plus:dotenv-mode-files',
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
      'varlock-lifecycle',
      'varlock-main',
      'vite-plus:dotenv-client-env',
      'vite-plus:dotenv-mode-files',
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
      'varlock-lifecycle',
      'varlock-main',
      'vite-plus:dotenv-client-env',
    ]);
    expect(dotenvProjectPlugins({ dotenv: { schema: false } })).toEqual([]);
  });

  it('loads the schema in the root of a project when no config loaded one', async () => {
    const app = path.join(root, 'packages/app');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, '.env.schema'), '');
    const [entry] = dotenvProjectPlugins({ root: app });
    const plugins = flattenPlugins(await Promise.resolve(entry));
    expect(applied(plugins, { root: app }, buildEnv())).toContain('vite-plus:dotenv-validation');
    expect(importTime.pluginOptions.at(-1)).toMatchObject({ rootDir: app });
  });

  it('fails when a project root has another schema than the loaded one', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    applied(await loadPlugins({ root }), { root }, buildEnv());
    const app = path.join(root, 'packages/app');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, '.env.schema'), '');
    const [entry] = dotenvProjectPlugins({ root: app });
    const plugins = flattenPlugins(await Promise.resolve(entry));
    expect(() => applied(plugins, { root: app }, buildEnv())).toThrow(
      'Two configs in one vp process load different .env.schema files',
    );
  });

  it('keeps the integration on the detected schema root in every project', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    const plugins = await loadPlugins({ root });
    // The integration loads from rootDir, so another Vite root does not reload it.
    expect(importTime.pluginOptions.at(-1)).toEqual({ rootDir: root, ssrInjectMode: undefined });
    expect(applied(plugins, { root }, buildEnv())).toContain('varlock-main');
    // An inherited project with its own root keeps the transforms and ENV setup.
    expect(applied(plugins, { root: path.join(root, 'packages/a') }, buildEnv())).toContain(
      'varlock-main',
    );
  });

  it('passes dotenv.ssrInjectMode from the merged config to the integration', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    const plugins = await loadPlugins({ root, dotenv: { ssrInjectMode: 'auto-load' } });
    const options = importTime.pluginOptions.at(-1);
    applied(plugins, { root, dotenv: { ssrInjectMode: 'auto-load' } }, buildEnv());
    expect(options).toEqual({ rootDir: root, ssrInjectMode: 'auto-load' });
    // A later config, as in `mergeConfig(defineConfig({}), { dotenv: { ssrInjectMode } })`.
    applied(plugins, { root, dotenv: { ssrInjectMode: 'resolved-env' } }, buildEnv());
    expect(options).toEqual({ rootDir: root, ssrInjectMode: 'resolved-env' });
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
      'varlock-lifecycle',
      'varlock-main',
      'vite-plus:dotenv-client-env',
      'vite-plus:dotenv-mode-files',
      'vite-plus:dotenv-validation',
    ]);
    expect(applied(plugins, { root, dotenv: { schema: false } }, buildEnv())).toEqual([]);
    expect(
      applied(plugins, { root }, { ...buildEnv(), command: 'serve', mode: 'development' }),
    ).toEqual([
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

  it('checks the loaded files only when the merged config keeps dotenv.schema: true', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    const plugins = await loadPlugins({ root, dotenv: { schema: true } });
    const check = 'vite-plus:dotenv-require-loaded-files';
    expect(applied(plugins, { root, dotenv: { schema: true } }, buildEnv())).toContain(check);
    expect(applied(plugins, { root }, buildEnv())).not.toContain(check);
    expect(applied(plugins, { root, dotenv: { schema: 'auto' } }, buildEnv())).not.toContain(check);
    // An independent project that requires a schema checks the files of the root too.
    const app = path.join(root, 'packages/app');
    const [entry] = dotenvProjectPlugins({ root: app, dotenv: { schema: true } });
    const follower = flattenPlugins(await Promise.resolve(entry));
    expect(applied(follower, { root: app, dotenv: { schema: true } }, buildEnv())).toEqual([
      'varlock-lifecycle',
      'varlock-main',
      'vite-plus:dotenv-client-env',
      check,
    ]);
  });

  describe('a project that requires a schema', () => {
    let app: string;

    beforeEach(() => {
      app = path.join(root, 'packages/app');
      fs.mkdirSync(app, { recursive: true });
    });

    it('loads its own schema', async () => {
      fs.writeFileSync(path.join(app, '.env.schema'), '');
      const [entry] = dotenvProjectPlugins({ root: app, dotenv: { schema: true } });
      const plugins = flattenPlugins(await Promise.resolve(entry));
      const config = { root: app, dotenv: { schema: true } } satisfies UserConfig;
      expect(applied(plugins, config, buildEnv())).toContain('vite-plus:dotenv-validation');
      expect(pluginNames(plugins)).not.toContain('vite-plus:dotenv-require-schema');
    });

    it('uses the schema that the root config loaded', async () => {
      fs.writeFileSync(path.join(root, '.env.schema'), '');
      const plugins = flattenPlugins(
        await Promise.all(dotenvProjectPlugins({ root: app, dotenv: { schema: true } }, root)),
      );
      expect(pluginNames(plugins)).toContain('varlock-main');
      expect(pluginNames(plugins)).not.toContain('vite-plus:dotenv-require-schema');
    });

    it('fails when it has no schema and no config loaded one', () => {
      const plugins = flattenPlugins(dotenvProjectPlugins({ root: app, dotenv: { schema: true } }));
      expect(pluginNames(plugins)).toEqual(['vite-plus:dotenv-require-schema']);
      expect(isDotenvEntry(plugins[0])).toBe(true);
      const config = { root: app, dotenv: { schema: true } } satisfies UserConfig;
      expect(applied(plugins, config, buildEnv())).toEqual(['vite-plus:dotenv-require-schema']);
      expect(applied(plugins, { root: app, dotenv: { schema: false } }, buildEnv())).toEqual([]);
      expect(() => resolveWith(plugins[0], { root: app })).toThrow(
        `\`dotenv.schema\` is true in a test project, but ${app} has no .env.schema and its package.json sets no \`varlock.loadPath\`, and no other config loaded a schema that the project can use. Run \`vp dotenv init\` in ${app} or in the workspace root.`,
      );
    });

    it('names a schema in the directory of a project config that sets no root', () => {
      fs.writeFileSync(path.join(app, '.env.schema'), '');
      // Without `root`, the project config looks in the working directory.
      vi.spyOn(process, 'cwd').mockReturnValue(root);
      const [plugin] = flattenPlugins(dotenvProjectPlugins({ dotenv: { schema: true } }));
      expect(() => resolveWith(plugin, { root: app })).toThrow(
        `\`dotenv.schema\` is true in a test project, and ${app} has a schema, but it was not loaded. A project config looks for .env.schema in its own \`root\`, or else in the working directory (${root}). Set \`root: import.meta.dirname\` in the config of the project.`,
      );
    });

    it('stays without plugins when the schema is optional', () => {
      expect(dotenvProjectPlugins({ root: app })).toEqual([]);
      expect(dotenvProjectPlugins({ root: app, dotenv: { schema: 'auto' } })).toEqual([]);
    });
  });
});

describe('requireLoadedFilesPlugin', () => {
  const schemaRoot = path.join(os.tmpdir(), 'vp-dotenv-load-path');
  const envs = path.join(schemaRoot, 'envs');

  function resolveLoaded(state: { varlockLastError?: string; varlockLoadedEnv?: unknown }): void {
    const plugin = requireLoadedFilesPlugin(state as never, schemaRoot);
    resolveWith(plugin, { root: schemaRoot });
  }

  it('fails when varlock loaded no file, as with a `varlock.loadPath` to an empty directory', () => {
    const container = { type: 'container', label: `directory - ${envs}`, enabled: true };
    expect(() =>
      resolveLoaded({ varlockLoadedEnv: { basePath: envs, sources: [container], config: {} } }),
    ).toThrow(
      `\`dotenv.schema\` is true, but varlock loaded no .env.schema or env file from ${envs}, so no value has validation. Point \`varlock.loadPath\` in package.json at the directory of the schema.`,
    );
    // A file that a decorator disables is not loaded.
    const disabled = { type: 'file', label: '.env.schema', enabled: false, path: '.env.schema' };
    expect(() =>
      resolveLoaded({ varlockLoadedEnv: { basePath: envs, sources: [disabled], config: {} } }),
    ).toThrow('varlock loaded no .env.schema or env file');
    expect(() => resolveLoaded({ varlockLoadedEnv: { config: {} } })).toThrow(
      `varlock loaded no .env.schema or env file from ${schemaRoot}`,
    );
  });

  it('passes when varlock loaded a file', () => {
    const schema = { type: 'file', label: '.env.schema', enabled: true, path: '.env.schema' };
    expect(() =>
      resolveLoaded({ varlockLoadedEnv: { basePath: envs, sources: [schema], config: {} } }),
    ).not.toThrow();
    // An env file without a schema still gives varlock values to check.
    const env = { type: 'file', label: '.env', enabled: true, path: '.env' };
    expect(() =>
      resolveLoaded({ varlockLoadedEnv: { basePath: envs, sources: [env], config: {} } }),
    ).not.toThrow();
  });

  it('leaves a failed load to the validation guard', () => {
    expect(() => resolveLoaded({ varlockLastError: 'boom' })).not.toThrow();
  });
});

/** Run a plugin's `configResolved` with a minimal resolved config. */
function resolveWith(plugin: Plugin, config: UserConfig & { root: string }): void {
  const hook = plugin.configResolved as (config: unknown) => void;
  hook(config);
}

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
    const failure = scanFailureMessage({ status: 1, signal: null, error: undefined }, 'dist');
    expect(failure).toContain(
      'it found sensitive values from the env config, or it could not load the config',
    );
    expect(failure).toContain('mark its item `@public` in .env.schema');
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
    plugins?: Array<{ name: string }>;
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
  return () =>
    (plugin.configResolved as (config: unknown) => void)({
      command: run === 'build' ? 'build' : 'serve',
      logger,
      plugins: options.plugins,
    });
}

function resetIntegrationOwner(): void {
  Reflect.deleteProperty(globalThis, Symbol.for('vite-plus:dotenv-integration-owner'));
}

function dotenvEntries(config: UserConfig): Array<unknown> {
  return (config.plugins ?? []).filter((plugin) => isDotenvEntry(plugin));
}

describe('validationGuardPlugin', () => {
  it('fails a Vitest run when the last load reported errors', () => {
    expect(resolveGuard({ varlockLastError: 'STRIPE_SECRET_KEY is required' })).toThrow(
      'The env config failed validation, so the tests did not run.',
    );
    expect(resolveGuard({ varlockLoadedEnv: { errors: { STRIPE_SECRET_KEY: [] } } })).toThrow(
      'The env config failed validation',
    );
  });

  it('warns in a preview, which serves the existing build output', () => {
    const warnings: Array<string> = [];
    expect(resolveGuard({ varlockLastError: 'invalid' }, 'preview', { warnings })).not.toThrow();
    expect(warnings).toEqual([
      'The env config failed validation. The preview serves the existing build output; fix the varlock errors above before the next build.',
    ]);
  });

  it('warns when the config adds the varlock integration a second time', () => {
    const warnings: Array<string> = [];
    const integration = { name: 'inject-varlock-config' };
    resolveGuard({ varlockLoadedEnv: { config: {} } }, 'build', {
      warnings,
      plugins: [integration, { name: 'vite:css' }],
    })();
    expect(warnings).toEqual([]);
    resolveGuard({ varlockLoadedEnv: { config: {} } }, 'build', {
      warnings,
      plugins: [integration, integration],
    })();
    expect(warnings).toEqual([
      expect.stringContaining(
        'The config adds varlockVitePlugin(), and Vite+ adds the varlock integration too',
      ),
    ]);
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

  it('warns when varlock loads the env files of another environment', () => {
    const warnings: Array<string> = [];
    fs.writeFileSync(path.join(root, '.env.staging'), 'API_URL=https://staging.example.com\n');
    resolveGuard(loadedAs('development'), 'build', {
      mode: 'staging',
      schemaRoot: root,
      warnings,
    })();
    expect(warnings).toEqual([
      expect.stringContaining('run `APP_ENV=staging vp build --mode staging`'),
    ]);
  });

  it('warns only when an env file of either environment exists', () => {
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
      expect.stringContaining('varlock loads .env.development for Vite mode "production"'),
    ]);
  });

  it('points a schema without @currentEnv to it when .env.[mode] exists', () => {
    const warnings: Array<string> = [];
    fs.writeFileSync(path.join(root, '.env.schema'), '# @defaultSensitive=false\n# ---\nA=1\n');
    fs.writeFileSync(path.join(root, '.env.production'), 'A=2\n');
    resolveGuard({ varlockLoadedEnv: { config: {} } }, 'build', {
      mode: 'production',
      schemaRoot: root,
      warnings,
    })();
    expect(warnings).toEqual([expect.stringContaining('.env.schema has no @currentEnv')]);
  });

  it('stays quiet for a matching environment', () => {
    const warnings: Array<string> = [];
    resolveGuard(loadedAs('staging'), 'build', { mode: 'staging', schemaRoot: root, warnings })();
    resolveGuard(loadedAs('test'), 'vitest', { mode: 'test', schemaRoot: root, warnings })();
    expect(warnings).toEqual([]);
  });
});

// Vite's own keys, and an env-prefixed key for each of two prefixes.
const VITE_ENV = {
  MODE: 'production',
  PROD: true,
  BASE_URL: '/',
  VITE_TOKEN: 'v',
  APP_TOKEN: 'a',
};
describe('clientEnvFilterPlugin', () => {
  it('removes sensitive keys from import.meta.env and keeps public ones', () => {
    const plugin = clientEnvFilterPlugin({
      varlockLoadedEnv: {
        config: {
          VITE_SECRET: { isSensitive: true, value: 'sk_live' },
          VITE_API_URL: { isSensitive: false, value: 'https://api' },
        },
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

  it("keeps Vite's own keys and follows envPrefix", () => {
    const plugin = clientEnvFilterPlugin({
      varlockLoadedEnv: {
        config: {
          MODE: { isSensitive: true },
          PROD: { isSensitive: true },
          BASE_URL: { isSensitive: true },
          VITE_TOKEN: { isSensitive: true },
          APP_TOKEN: { isSensitive: true },
        },
      },
    } as never);
    const warnings: Array<string> = [];
    const logger = { warn: (message: string) => warnings.push(message) };
    const env = { ...VITE_ENV };
    (plugin.configResolved as (config: unknown) => void)({ env, logger });
    expect(env).toEqual({ MODE: 'production', PROD: true, BASE_URL: '/', APP_TOKEN: 'a' });
    const custom = { ...VITE_ENV };
    (plugin.configResolved as (config: unknown) => void)({
      env: custom,
      envPrefix: ['VITE_', 'APP_'],
      logger,
    });
    expect(custom).toEqual({ MODE: 'production', PROD: true, BASE_URL: '/' });
    expect(warnings.at(-1)).toContain('import.meta.env: VITE_TOKEN, APP_TOKEN.');
  });

  it('removes keys that only an env file that varlock does not load sets', () => {
    const plugin = clientEnvFilterPlugin({
      varlockLoadedEnv: { config: { VITE_API_URL: { isSensitive: false, value: 'https://api' } } },
    } as never);
    const warnings: Array<string> = [];
    const env = { VITE_API_URL: 'https://api', VITE_MODE_ONLY: 'm', VITE_FROM_SHELL: 's' };
    vi.stubEnv('VITE_FROM_SHELL', 's');
    try {
      (plugin.configResolved as (config: unknown) => void)({
        env,
        mode: 'development',
        logger: { warn: (message: string) => warnings.push(message) },
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(env).toEqual({ VITE_API_URL: 'https://api', VITE_FROM_SHELL: 's' });
    expect(warnings).toEqual([
      expect.stringContaining(
        'such as .env.development: VITE_MODE_ONLY. varlock does not validate them',
      ),
    ]);
  });

  it('removes a declared key whose value comes only from a file that varlock does not load', () => {
    // `APP_ENV=staging vp build`: Vite reads `.env.production` for its mode,
    // and varlock loads `.env.staging`, so it resolved no value for `VITE_SITE`.
    const plugin = clientEnvFilterPlugin({
      varlockLoadedEnv: {
        config: {
          VITE_SITE: { isSensitive: false },
          VITE_API_URL: { isSensitive: false, value: 'https://api' },
        },
      },
    } as never);
    const warnings: Array<string> = [];
    const env = { VITE_SITE: 'not-a-url', VITE_API_URL: 'https://api' };
    // varlock writes each value that it resolved into `process.env`.
    vi.stubEnv('VITE_API_URL', 'https://api');
    try {
      (plugin.configResolved as (config: unknown) => void)({
        env,
        mode: 'production',
        logger: { warn: (message: string) => warnings.push(message) },
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(env).toEqual({ VITE_API_URL: 'https://api' });
    expect(warnings).toEqual([
      expect.stringContaining('such as .env.production: VITE_SITE. varlock does not validate'),
    ]);
  });

  it('keeps a value that varlock resolved when it does not write to process.env', () => {
    // With `@disableProcessEnvInjection`, the value reaches Vite from the env
    // file only. It stays when varlock resolved the same value.
    const plugin = clientEnvFilterPlugin({
      varlockLoadedEnv: {
        config: {
          VITE_API_URL: { isSensitive: false, value: 'https://api' },
          VITE_PORT: { isSensitive: false, value: 3000 },
          VITE_SITE: { isSensitive: false, value: 'https://staging' },
        },
      },
    } as never);
    const warnings: Array<string> = [];
    const env = { VITE_API_URL: 'https://api', VITE_PORT: '3000', VITE_SITE: 'https://prod' };
    (plugin.configResolved as (config: unknown) => void)({
      env,
      mode: 'production',
      logger: { warn: (message: string) => warnings.push(message) },
    });
    expect(env).toEqual({ VITE_API_URL: 'https://api', VITE_PORT: '3000' });
    expect(warnings).toEqual([expect.stringContaining('such as .env.production: VITE_SITE.')]);
  });

  it('fails an HTML page that reads a removed key, before Vite fills it in', () => {
    const plugin = clientEnvFilterPlugin({
      varlockLoadedEnv: { config: { VITE_SECRET: { isSensitive: true } } },
    } as never);
    (plugin.configResolved as (config: unknown) => void)({
      env: { VITE_SECRET: 'sk_live', VITE_MODE_ONLY: 'm' },
      mode: 'production',
      logger: { warn: () => {} },
    });
    const hook = plugin.transformIndexHtml as {
      order: string;
      handler: (html: string, context: { filename: string }) => string;
    };
    expect(hook.order).toBe('pre');
    const context = { filename: '/app/index.html' };
    expect(hook.handler('<title>%MODE% %VITE_API_URL%</title>', context)).toBe(
      '<title>%MODE% %VITE_API_URL%</title>',
    );
    expect(() => hook.handler('<p>%VITE_SECRET% %VITE_MODE_ONLY%</p>', context)).toThrow(
      'index.html reads %VITE_SECRET%, %VITE_MODE_ONLY%, which Vite+ removed from import.meta.env',
    );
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

describe('unloadedModeFilesPlugin', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-mode-files-'));
    fs.writeFileSync(path.join(root, '.env.schema'), '# @defaultSensitive=false\n# ---\nA=1\n');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const runConfig = (mode: string) => {
    const plugin = unloadedModeFilesPlugin(root);
    const hook = plugin.config as {
      order: string;
      handler: (config: unknown, env: unknown) => void;
    };
    expect(plugin.apply).toBe('build');
    expect(hook.order).toBe('pre');
    hook.handler({}, { command: 'build', mode });
  };

  it('stops a build whose mode has env files that varlock does not load', () => {
    runConfig('production');
    fs.writeFileSync(path.join(root, '.env.production'), 'A=2\n');
    fs.writeFileSync(path.join(root, '.env.production.local'), 'A=3\n');
    expect(() => runConfig('production')).toThrow(
      'Vite mode "production" has .env.production and .env.production.local, but varlock does not load them',
    );
    expect(() => runConfig('production')).toThrow('run `APP_ENV=production vp build`');
    runConfig('staging');
  });

  it('lets @currentEnv select the files', () => {
    fs.writeFileSync(path.join(root, '.env.production'), 'A=2\n');
    fs.writeFileSync(path.join(root, '.env.schema'), '# @currentEnv=$APP_ENV\n# ---\nAPP_ENV=\n');
    expect(() => runConfig('production')).not.toThrow();
  });
});

/** A plugin like the main one of the varlock integration, which adds external ids. */
const fakeIntegration = (): Plugin => ({
  name: 'inject-varlock-config',
  config: () => ({ build: { rollupOptions: { external: ['cloudflare:workers'] } } }),
});

const runPluginConfig = (plugin: Plugin, config: UserConfig) =>
  (plugin.config as (config: UserConfig, env: ConfigEnv) => Promise<UserConfig>).call({}, config, {
    command: 'build',
    mode: 'production',
  });

describe('keepExternalFunction', () => {
  it('keeps a function external a function that also excludes the integration ids', async () => {
    const user = vi.fn<(id: string) => boolean>((id) => id === 'vue');
    const result = await runPluginConfig(keepExternalFunction(fakeIntegration()), {
      build: { rolldownOptions: { external: user } },
    });
    const external = result.build?.rollupOptions?.external as (id: string) => boolean;
    expect(typeof external).toBe('function');
    expect(external('cloudflare:workers')).toBe(true);
    expect(external('vue')).toBe(true);
    expect(external('react')).toBe(false);
    const merged = mergeConfig({ build: { rolldownOptions: { external: user } } }, result);
    expect(merged.build?.rolldownOptions?.external).toBe(external);
  });

  it('leaves other external options to the merge', async () => {
    for (const external of [undefined, 'vue', ['vue']]) {
      const result = await runPluginConfig(keepExternalFunction(fakeIntegration()), {
        build: { rolldownOptions: { external } },
      });
      expect(result.build?.rollupOptions?.external).toEqual(['cloudflare:workers']);
    }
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

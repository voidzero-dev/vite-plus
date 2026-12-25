import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Plugin } from 'vite';
import { build, createServer } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVitest } from 'vitest/node';

import { pkgRoot } from '../../utils/path.ts';
import { LEAK_ERROR } from '../dev-server.ts';
import { callConfigHooks, integrationHooks } from '../integration-hooks.ts';
import type { VarlockIntegration } from '../integration.ts';
import { TEST_ENV_MARK } from '../integration.ts';
import { PARENT_VALUES } from '../parent-env.ts';
import { configRoot, flattenPlugins, isTestProject, isVitestConfig } from '../process-schema.ts';
import { importVarlock } from '../varlock-modules.ts';
import { resolveTestConfig } from './test-config.ts';

// The other specs replace the integration. These cases use the real packages,
// for the behavior that Vite+ needs and that their types do not show. When an
// upgrade fails here, compare the code of `integration-hooks.ts`,
// `schema-plugins.ts`, `varlock-exec.ts`, and `process-schema.ts` with the new
// version.

describe('@varlock/vite-integration', () => {
  let integration: VarlockIntegration;

  beforeEach(async () => {
    // With this graph, the import does not start the CLI of varlock. The first
    // import reads it, so it has what all cases need.
    vi.stubGlobal('__varlockLoadedEnv', {
      basePath: process.cwd(),
      sources: [],
      config: { DB_HOST: { value: 'db.internal.example.com', isSensitive: true } },
    });
    integration = await import('@varlock/vite-integration');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('has one plugin with other hooks than `config`', () => {
    const plugins = flattenPlugins(integration.varlockVitePlugin());
    expect(plugins.map(({ name }) => name)).toEqual([
      'varlock-dev-key-lifecycle',
      'inject-varlock-config',
    ]);
    const hooks = plugins.map((plugin) =>
      Object.keys(plugin).filter((key) => !/^(?:name|enforce|config)$/.test(key)),
    );
    expect(hooks).toEqual([
      [],
      // `applySchema` adds each one after Vite called the `config` hooks.
      [
        'resolveId',
        'load',
        'configEnvironment',
        'configResolved',
        'configureServer',
        'transform',
        'renderChunk',
        'transformIndexHtml',
      ],
    ]);
  });

  it('reads `rootDir` after the last `await` before it checks the loaded env', async () => {
    let steps: Array<string> = [];
    const plugins = flattenPlugins(
      integration.varlockVitePlugin({
        get rootDir() {
          steps.push('rootDir');
          return process.cwd();
        },
      }),
    );
    const last: Plugin = {
      get name() {
        steps.push('plugin');
        return 'last';
      },
    };
    let stepsOfHooks: Array<string> = [];
    const main: Plugin = {
      name: 'main',
      async config(config, env) {
        steps = [];
        await callConfigHooks(this, plugins, config, env);
        stepsOfHooks = steps;
        steps = [];
      },
    };
    await resolveTestConfig({ plugins: [main, last] }, { command: 'build', mode: 'production' });
    // It waits for the plugins of the config. The getter in `schema-plugins.ts` then
    // gives the config its env back.
    expect(stepsOfHooks.slice(0, 2)).toEqual(['plugin', 'rootDir']);
  });

  it('adds only external ids to the config', async () => {
    const plugins = flattenPlugins(integration.varlockVitePlugin({ rootDir: os.tmpdir() }));
    let added: Awaited<ReturnType<typeof callConfigHooks>> | undefined;
    const main: Plugin = {
      name: 'main',
      async config(config, env) {
        added = await callConfigHooks(this, plugins, config, env);
      },
    };
    await resolveTestConfig({ plugins: [main] }, { command: 'serve', mode: 'development' });
    expect(added).toEqual({
      config: { build: { rollupOptions: {} } },
      externals: ['cloudflare:workers'],
    });
  });

  it('keeps each variable that changed after its import', async () => {
    const { getPreInjectionProcessEnv, initVarlockEnv } = await import('varlock/env');
    await importVarlock(pkgRoot, pkgRoot, 'test');
    // The import copied these two from the shell.
    getPreInjectionProcessEnv().VP_TEST_CHANGED = 'of the shell';
    getPreInjectionProcessEnv().VP_TEST_GONE = 'of the shell';
    // Vite+ sets these two for its child processes, and so did the parent process.
    const ofVitePlus = [TEST_ENV_MARK, PARENT_VALUES];
    for (const name of ofVitePlus) {
      getPreInjectionProcessEnv()[name] = 'of the parent';
    }
    // Server code calls it when it imports varlock.
    initVarlockEnv();
    for (const text of ['of a plugin', 'of its next change']) {
      vi.stubEnv('VP_TEST_CHANGED', text);
      vi.stubEnv('VP_TEST_GONE', undefined);
      vi.stubEnv('VP_TEST_ADDED', text);
      for (const name of ofVitePlus) {
        vi.stubEnv(name, text);
      }
      initVarlockEnv();
      expect(ofVitePlus.map((name) => process.env[name])).toEqual([text, text]);
      const names = ['VP_TEST_CHANGED', 'VP_TEST_GONE', 'VP_TEST_ADDED', 'DB_HOST'];
      expect(names.map((name) => process.env[name])).toEqual([
        text,
        undefined,
        text,
        'db.internal.example.com',
      ]);
    }
  });

  it('names the item when it stops a response with a secret', async () => {
    const { scanForLeaks } = await import('varlock/env');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => scanForLeaks('<p>db.internal.example.com</p>')).toThrow(LEAK_ERROR);
    error.mockRestore();
  });

  it('gives the init modules under the ids that Vite+ uses', async () => {
    const { resolveId, load } = integrationHooks(flattenPlugins(integration.varlockVitePlugin()), {
      externals: [],
      serverInitHasSecrets: true,
    });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-varlock-'));
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { middlewareMode: true, ws: false },
      plugins: [{ name: 'varlock', resolveId, load }],
    });
    try {
      const { client, ssr } = server.environments;
      const id = '\0varlock-ssr-init';
      expect((await ssr.transformRequest(id))?.code).toContain('varlock');
      await expect(client.transformRequest(id)).rejects.toThrow(
        'The browser cannot load the server init module',
      );
      // The page of `vp dev` names this one (`clientInitTag`).
      const clientInit = await client.transformRequest('\0virtual:varlock-client-init');
      expect(clientInit?.code).toContain('__varlockThrowOnMissingKeys = true');
    } finally {
      await server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('creates a key for a dev server, which no build uses', async () => {
    vi.stubEnv('_VARLOCK_ENV_KEY', undefined);
    const graph = integration.varlockLoadedEnv ?? { config: {} };
    graph.settings = { encryptInjectedEnv: true };
    const plugins = flattenPlugins(
      integration.varlockVitePlugin({ ssrInjectMode: 'resolved-env' }),
    );
    const main: Plugin = {
      name: 'main',
      async config(config, env) {
        await callConfigHooks(this, plugins, config, env);
      },
    };
    await resolveTestConfig({ plugins: [main] }, { command: 'serve', mode: 'development' });
    const { resolveId, load } = integrationHooks(plugins, {
      externals: [],
      serverInitHasSecrets: true,
      serverInitNeedsKey: true,
      isBuild: true,
    });
    const result = build({
      root: pkgRoot,
      configFile: false,
      logLevel: 'silent',
      plugins: [
        {
          name: 'entry',
          resolveId: (id) => (/\bserver$/.test(id) ? '\0varlock-ssr-init' : undefined),
        },
        { name: 'varlock', resolveId, load },
      ],
      build: { ssr: 'server', write: false },
    });
    await expect(result).rejects.toThrow('`_VARLOCK_ENV_KEY` is not set');
    delete graph.settings;
  });

  it('runs other code to set up `ENV` in server code', async () => {
    const { resolveId, load } = integrationHooks(flattenPlugins(integration.varlockVitePlugin()), {
      externals: [],
      serverInitHasSecrets: false,
      serverInitCode: 'globalThis.vpDotenvInit ? vpDotenvInit() : initVarlockRuntime();',
    });
    const server = await createServer({
      // From here, the init module finds varlock.
      root: pkgRoot,
      configFile: false,
      logLevel: 'silent',
      server: { middlewareMode: true, ws: false },
      optimizeDeps: { noDiscovery: true },
      plugins: [{ name: 'varlock', resolveId, load }],
    });
    const init = async () => {
      vi.stubEnv('DB_HOST', 'of a global setup');
      server.environments.ssr.moduleGraph.invalidateAll();
      await server.ssrLoadModule('\0varlock-ssr-init');
      return process.env.DB_HOST;
    };
    const otherInit = vi.fn<() => void>();
    vi.stubGlobal('vpDotenvInit', otherInit);
    expect(await init()).toBe('of a global setup');
    expect(otherInit).toHaveBeenCalledOnce();
    vi.stubGlobal('vpDotenvInit', undefined);
    expect(await init()).toBe('db.internal.example.com');
    await server.close();
  });

  // The last case, because the others need the env.
  it('forgets the values of `ENV` and the secrets', async () => {
    const { ENV, getPreInjectionProcessEnv, redactSensitiveConfig } = await import('varlock/env');
    const { forgetEnv } = await importVarlock(pkgRoot, pkgRoot, 'test');
    const env: { DB_HOST?: string } = ENV;
    const value = 'db.internal.example.com';
    expect(env.DB_HOST).toBe(value);
    expect(redactSensitiveConfig(value)).not.toBe(value);
    vi.stubEnv('__VARLOCK_ENV', undefined);
    // The init module for server code sets it.
    vi.stubGlobal('__varlockThrowOnMissingKeys', true);
    getPreInjectionProcessEnv().DB_HOST = 'of the shell';
    forgetEnv();
    expect(process.env.DB_HOST).toBe('of the shell');
    expect(() => env.DB_HOST).toThrow('`ENV.DB_HOST` does not exist');
    expect(redactSensitiveConfig(value)).toBe(value);
  });
});

interface Seen {
  root: string;
  finalRoot: string;
  isVitest: boolean;
  isProject: boolean;
}

describe('vitest', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-vitest-')));
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'vpDotenvProbe');
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('marks its configs, and sets their roots, with plugins that Vite+ knows', async () => {
    const seen: Array<Seen> = [];
    // The place of the dotenv plugin: the config file of the root or of a project.
    const probe = (): Plugin => {
      let early: Omit<Seen, 'finalRoot'>;
      return {
        name: 'probe',
        enforce: 'pre',
        config: {
          order: 'pre',
          handler(config, env) {
            early = {
              root: configRoot(this, config, env),
              isVitest: isVitestConfig(config),
              isProject: isTestProject(config),
            };
          },
        },
        configResolved: (config) =>
          void seen.push({ ...early, finalRoot: path.resolve(config.root) }),
      };
    };
    Reflect.set(globalThis, 'vpDotenvProbe', probe);
    const roots = ['by-directory', 'by-file', 'inline'].map((name) =>
      path.join(directory, 'packages', name),
    );
    for (const root of roots) {
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(
        path.join(root, 'vite.config.mjs'),
        'export default { plugins: [globalThis.vpDotenvProbe()] };',
      );
    }
    const vitest = await createVitest(
      'test',
      {
        root: directory,
        config: false,
        watch: false,
        projects: [
          'packages/by-file/vite.config.mjs',
          'packages/by-directory',
          { root: 'packages/inline', plugins: [probe()], test: { name: 'inline' } },
        ],
      },
      { plugins: [probe()] },
    );
    await vitest.close();
    const [rootConfig, ...projects] = seen;
    expect(rootConfig).toEqual({
      root: directory,
      finalRoot: directory,
      isVitest: true,
      isProject: false,
    });
    expect(projects.toSorted((a, b) => a.root.localeCompare(b.root))).toEqual(
      roots.map((root) => ({ root, finalRoot: root, isVitest: true, isProject: true })),
    );
  });
});

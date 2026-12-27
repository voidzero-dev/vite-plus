import { once } from 'node:events';
import fs from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { encryptEnvBlobSync } from 'varlock/encrypt-env';
import type { InlineConfig, Plugin, ResolvedConfig, UserConfig, ViteDevServer } from 'vite';
import {
  build,
  createLogger,
  createServer,
  loadEnv,
  mergeConfig,
  normalizePath,
  preview,
} from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withConfigMetadataResolution } from '../../config-metadata.ts';
import { CONFIG_METADATA_ENV } from '../../utils/constants.ts';
import { parseEnvGraph } from '../env-graph.ts';
import { handlerOf } from '../integration-hooks.ts';
import type { LoadedEnvGraph } from '../integration.ts';
import { BUILD_PHASE, loadedText, TEST_ENV_MARK } from '../integration.ts';
import { loadedSchema, recordAutoLoad } from '../process-schema.ts';
import type { DotenvPlugins } from '../schema-plugins.ts';
import { ensureTestEnv, recordTestEnv } from '../test-env-setup.ts';
import { isClientKey } from '../vite-env-files.ts';
import type { DotenvOptions } from '../vite-plugin.ts';
import type { FakeVarlock } from './fake-integration.ts';
import { resetProcessState } from './fake-integration.ts';
import type { TestConfig } from './test-config.ts';
import { resolveTestConfig } from './test-config.ts';

let root: string;
let varlock: FakeVarlock;
/** The modules of varlock that Vite+ imported. */
let imports: Array<string>;
/** The environment that varlock takes for the one of the shell. */
let userEnv: NodeJS.ProcessEnv;
let defineConfig: (config: UserConfig) => InlineConfig;
let defineProject: (config: UserConfig) => InlineConfig;
/** Gives `ENV` the values of `process.env.__VARLOCK_ENV`. */
const initVarlockEnv = vi.fn<() => void>();
/** The dev servers that a test started. */
const servers: Array<ViteDevServer> = [];

beforeEach(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-plugin-')));
  // Vite+ sets the second one for the processes below this one.
  for (const name of [CONFIG_METADATA_ENV, '__VARLOCK_PARENT_VALUES']) {
    vi.stubEnv(name, undefined);
  }
  // A process loads one schema, and each test has its own mocks of varlock.
  resetProcessState();
  vi.resetModules();
  const { createFakeVarlock } = await import('./fake-integration.ts');
  varlock = createFakeVarlock();
  imports = [];
  vi.doMock('varlock/env', () => {
    imports.push('varlock/env');
    userEnv = { ...process.env };
    return { getPreInjectionProcessEnv: () => userEnv, initVarlockEnv };
  });
  vi.doMock('@varlock/vite-integration', () => {
    imports.push('@varlock/vite-integration');
    return varlock.importIntegration();
  });
  const config = await import('../../define-config.ts');
  defineConfig = config.defineConfig;
  defineProject = config.defineProject;
});

afterEach(async () => {
  initVarlockEnv.mockReset();
  vi.doUnmock('../process-schema.ts');
  vi.doUnmock('@voidzero-dev/vite-task-client');
  await Promise.all(servers.splice(0).map((server) => server.close()));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetProcessState();
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * Go on with another copy of Vite+, as its CommonJS build is one next to the ES
 * module. A hook of an earlier config that imports a module then gets the new one.
 */
async function importOtherCopy(): Promise<void> {
  vi.resetModules();
  ({ defineConfig } = await import('../../define-config.ts'));
}

interface ParentEnv {
  /** The items that the shell set. */
  overrideKeys?: Array<string>;
  /** The directory that varlock loaded from, and the files that it looked for. */
  files?: Pick<LoadedEnvGraph, 'basePath' | 'absentSourcePaths'>;
  /** Whether it is the one of `varlock run`, and not the env of the tests. */
  isOfVarlockRun?: boolean;
  /** The key with which the parent process encrypted it. */
  key?: string;
  /** Whether this process is a cached `vp run` task, which hides the graph. */
  isHidden?: boolean;
}

/** Go on as in a process that has `items` from its parent, such as a worker of `vp test`. */
async function inheritEnv(
  items: LoadedEnvGraph['config'],
  { overrideKeys = [], files, isOfVarlockRun = false, key, isHidden = false }: ParentEnv = {},
): Promise<void> {
  for (const [name, item] of Object.entries(items)) {
    vi.stubEnv(name, loadedText(item));
  }
  const graph = JSON.stringify({ ...files, config: items, overrideKeys });
  const env: NodeJS.Dict<string> = {
    __VARLOCK_ENV: key === undefined ? graph : encryptEnvBlobSync(graph, key),
    _VARLOCK_ENV_KEY: key,
  };
  for (const [name, value] of Object.entries(env)) {
    vi.stubEnv(name, isHidden ? undefined : value);
  }
  vi.stubEnv(TEST_ENV_MARK, isOfVarlockRun ? undefined : 'test');
  vi.doMock('@voidzero-dev/vite-task-client', () => ({
    getEnv: (name: string) => (isHidden ? env[name] : undefined),
    getEnvs: () => (isHidden ? env : {}),
  }));
  resetProcessState();
  await importOtherCopy();
}

/** Write a file below `root`, and return its directory. */
function write(file: string, text = ''): string {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  return path.dirname(target);
}

interface Resolution extends TestConfig {
  /** The hooks and options of each dotenv plugin. */
  hooks: Record<string, Array<string>>;
}

/** Resolve a config as Vite does for a command. */
async function resolve(
  config: InlineConfig,
  command: 'build' | 'serve' = 'build',
  isPreview = false,
): Promise<Resolution> {
  const mode = command === 'build' || isPreview ? 'production' : 'development';
  const test = await resolveTestConfig(config, { command, mode, isPreview });
  const hooks = test.resolved.plugins
    .filter(({ name }) => name.startsWith('vite-plus:dotenv'))
    .map((plugin) => {
      const set = Object.entries(plugin).filter(([, value]) => value !== undefined);
      const keys = set.map(([key]) => key);
      return [plugin.name, keys.filter((key) => !/^(name|apply|enforce)$/.test(key))];
    });
  return { ...test, hooks: Object.fromEntries(hooks) };
}

/** Send a request to `server`. */
async function request(server: ViteDevServer, url: string): Promise<void> {
  const http = createHttpServer(server.middlewares).listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  const port = typeof address === 'object' ? address?.port : undefined;
  await fetch(`http://127.0.0.1:${port}${url}`);
  http.close();
}

async function startServer(config: InlineConfig): Promise<ViteDevServer> {
  const server = await createServer({
    configFile: false,
    logLevel: 'silent',
    server: { middlewareMode: true, ws: false },
    // The optimizer goes on after the test, which removes its files.
    optimizeDeps: { noDiscovery: true },
    ...config,
  });
  servers.push(server);
  return server;
}

/**
 * A plugin that fails in a restart, before Vite+ loads the env, as a mistake in
 * the config file does, or after it.
 */
function failInRestart(order: 'pre' | 'post'): Plugin {
  return {
    name: 'broken',
    enforce: order,
    config: {
      order,
      handler() {
        if (servers.length > 0) {
          throw new Error('A mistake in vite.config.ts');
        }
      },
    },
  };
}

/** The context of a hook, without its environment. */
function withoutEnvironment<T extends object>(context: T): T {
  return Object.create(context, { environment: { value: undefined } }) as T;
}

/** `config` without its environments. A hook can change it. */
function withoutEnvironments(config: ResolvedConfig): ResolvedConfig {
  return new Proxy(config, {
    get: (target, key) =>
      key === 'environments' ? undefined : (target[key as keyof ResolvedConfig] as unknown),
  });
}

/**
 * The `this` of a hook that Vite 5 calls without a context: nothing in an ES
 * module, and the global object in a CommonJS module that is not strict.
 */
type NoContext = undefined | typeof globalThis;

/** `plugin` as Vite 5 runs it: without hook filters, environments, and a context for `config`. */
function inVite5(plugin: Plugin, noContext: NoContext): Plugin {
  const adapted: Plugin = {
    ...plugin,
    config: {
      order: typeof plugin.config === 'object' ? plugin.config.order : undefined,
      async handler(config, env) {
        const added = await handlerOf(plugin.config)?.call(noContext as never, config, env);
        // The plugins of Vite+ get their other hooks in this one.
        const { config: _config, ...rest } = plugin;
        Object.assign(adapted, rest, hooks);
        return added;
      },
    },
  };
  const hooks: Partial<Plugin> = {
    configEnvironment: undefined,
    configResolved(resolved) {
      const config = withoutEnvironments(resolved);
      return handlerOf(plugin.configResolved)?.call(noContext as never, config);
    },
    resolveId(id, importer, options) {
      const context = withoutEnvironment(this);
      return handlerOf(plugin.resolveId)?.call(context, id, importer, options);
    },
    load(id, options) {
      return handlerOf(plugin.load)?.call(withoutEnvironment(this), id, options);
    },
    writeBundle(options, bundle) {
      return handlerOf(plugin.writeBundle)?.call(withoutEnvironment(this), options, bundle);
    },
  };
  return adapted;
}

/** The client keys that the parser of Vite 5 finds in `.env`, and the one of Vite 8 does not. */
function readByVite5(config: ResolvedConfig): Record<string, string> {
  const file = path.join(config.envDir || config.root, '.env');
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const env: Record<string, string> = {};
  for (const [, key, value] of text.matchAll(/^(\w+): (.*)$/gm)) {
    if (isClientKey(key, config)) {
      env[key] = value;
    }
  }
  return env;
}

/** Give `target` the entries of `source`, and no other. */
function replaceEntries(target: ResolvedConfig['env'], source: ResolvedConfig['env']): void {
  for (const key of Object.keys(target)) {
    delete target[key];
  }
  Object.assign(target, source);
}

/**
 * The first and the last plugin of a build. Its client code gets the client env
 * and the `define` options from before `configResolved`, because Vite 5 copies
 * them when it creates its plugins.
 */
function copyDefines(): [Plugin, Plugin] {
  let copy: Required<Pick<ResolvedConfig, 'define' | 'env'>>;
  const first: Plugin = {
    name: 'copy-defines',
    apply: 'build',
    enforce: 'pre',
    configResolved: {
      order: 'pre',
      handler(config) {
        const { define, env } = config;
        copy = { define: { ...define }, env: { ...env, ...readByVite5(config) } };
      },
    },
  };
  const last: Plugin = {
    name: 'use-copied-defines',
    apply: 'build',
    enforce: 'post',
    configResolved: {
      order: 'post',
      handler({ env, environments }) {
        replaceEntries(env, copy.env);
        for (const { define = {} } of Object.values(environments)) {
          replaceEntries(define, copy.define);
        }
      },
    },
  };
  return [first, last];
}

/** The config of a site that VitePress 1 loads with its own Vite 5. */
async function vitePressConfig(
  config: UserConfig = {},
  noContext?: NoContext,
): Promise<InlineConfig> {
  const { plugins = [], ...options } = defineConfig({ root, ...config });
  const list = (await Promise.all(plugins)).flat() as Array<Plugin>;
  const [first, last] = copyDefines();
  return {
    ...options,
    plugins: [first, ...list.map((plugin) => inVite5(plugin, noContext)), last],
  };
}

const IDLE = {
  'vite-plus:dotenv': ['config', 'configResolved', 'resolveId'],
  'vite-plus:dotenv-integration': ['config', 'configEnvironment'],
  'vite-plus:dotenv-scan-build-output': ['sharedDuringBuild'],
};
/** A test project without a schema can run next to one that has a schema. */
const IDLE_PROJECT = {
  ...IDLE,
  'vite-plus:dotenv': ['config', 'configResolved', 'configureVitest'],
  'vite-plus:dotenv-integration': ['config'],
};
/** A build without a schema, in a process that has the values of another config. */
const IDLE_BUILD = {
  ...IDLE,
  'vite-plus:dotenv': [...IDLE['vite-plus:dotenv'], 'transformIndexHtml'],
};
const METADATA = {
  ...IDLE,
  'vite-plus:dotenv': ['config'],
  'vite-plus:dotenv-integration': ['config'],
};
const INTEGRATION_HOOKS = [
  'config',
  'configureServer',
  'resolveId',
  'load',
  'transform',
  'renderChunk',
  'transformIndexHtml',
];
const LOADED = {
  'vite-plus:dotenv': [
    'config',
    'configResolved',
    'configEnvironment',
    'buildStart',
    'transformIndexHtml',
  ],
  'vite-plus:dotenv-integration': INTEGRATION_HOOKS,
  'vite-plus:dotenv-scan-build-output': [
    'sharedDuringBuild',
    'configResolved',
    'writeBundle',
    'closeBundle',
  ],
};

// The plugins that mark the configs of Vitest.
const testRun: Array<Plugin> = [{ name: 'vitest:config' }];
const testProject: Array<Plugin> = [...testRun, { name: 'vitest:project' }];

/** The module that sets up `ENV` in server code. */
const SERVER_INIT = '\0varlock-ssr-init';

const isExternal = (id: string) => id === 'vue';

async function runBuild(config: InlineConfig): Promise<void> {
  await build({ configFile: false, logLevel: 'silent', ...config });
}

const isActive = (plugin: Plugin) =>
  plugin.name === 'vite-plus:dotenv-integration' && plugin.configureServer !== undefined;

describe('a config without a schema', () => {
  it('does not import varlock', async () => {
    expect((await resolve(defineConfig({ root }))).hooks).toEqual(IDLE);
    expect(imports).toEqual([]);
  });

  it('does not load a schema for config metadata or with `dotenv.schema: false`', async () => {
    write('.env.schema');
    expect((await resolve(defineConfig({ root, dotenv: { schema: false } }))).hooks).toEqual(IDLE);
    const read = await withConfigMetadataResolution(() => resolve(defineConfig({ root })));
    expect(read.hooks).toEqual(METADATA);
    // oxlint and oxfmt load the config in their own process.
    vi.stubEnv(CONFIG_METADATA_ENV, '1');
    expect((await resolve(defineConfig({ root }))).hooks).toEqual(METADATA);
    expect(imports).toEqual([]);
  });

  it('restarts `vp dev` when a schema appears', async () => {
    const config = { root, envDir: 'env' };
    const { resolved } = await resolve(defineConfig(config), 'serve');
    expect(resolved.configFileDependencies).toEqual([
      `${resolved.root}/.env.schema`,
      `${resolved.envDir}/.env.schema`,
    ]);
    const built = await resolve(defineConfig(config));
    expect(built.resolved.configFileDependencies).toEqual([]);
    const preview = await resolve(defineConfig(config), 'serve', true);
    expect(preview.resolved.configFileDependencies).toEqual([]);
  });

  it('says that a schema in the working directory has no effect', async () => {
    write('.env.schema');
    fs.mkdirSync(path.join(root, 'app'));
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const { warnings } = await resolve(defineConfig({ root: path.join(root, 'app') }));
    expect(warnings).toEqual([
      `${path.join(root, '.env.schema')} has no effect, because the Vite root is ${path.join(root, 'app')}. Vite+ loads the schema of the root, or else of \`envDir\`. To use this one, set \`envDir: '..'\` in vite.config.ts. If the app needs no schema, set \`dotenv: { schema: false }\`.`,
    ]);
  });

  it('names the file that `varlock.loadPath` in the working directory sets', async () => {
    write('config/.env.schema');
    write('package.json', JSON.stringify({ varlock: { loadPath: './config/' } }));
    fs.mkdirSync(path.join(root, 'app'));
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const { warnings } = await resolve(defineConfig({ root: path.join(root, 'app') }));
    expect(warnings).toEqual([
      expect.stringContaining(`${path.join(root, 'config', '.env.schema')} has no effect`),
    ]);
  });

  it('fails with `dotenv.schema: true`, unless a merged config changes it', async () => {
    const config = defineConfig({ root, dotenv: { schema: true } });
    await expect(resolve(config)).rejects.toThrow(
      `\`dotenv.schema\` is true, but ${root} has no .env.schema and its package.json sets no \`varlock.loadPath\`. Run \`vp dotenv init\` there to create one.`,
    );
    // The env files are there, so `vp dotenv init` refuses the root.
    await expect(resolve(mergeConfig(config, { envDir: 'env' }))).rejects.toThrow(
      `but ${path.join(root, 'env')} has no .env.schema`,
    );
    expect((await resolve(mergeConfig(config, { dotenv: { schema: false } }))).hooks).toEqual(IDLE);
  });
});

/** The options that collect the warnings of a command in `warnings`. */
function collect(warnings: Array<string>): InlineConfig {
  const customLogger = createLogger('silent');
  const warn = (message: string) => void warnings.push(message);
  Object.assign(customLogger, { warn, warnOnce: warn });
  return { configFile: false, customLogger };
}

async function warningsOf(config: InlineConfig): Promise<Array<string>> {
  const warnings: Array<string> = [];
  await build({ ...collect(warnings), ...config });
  return warnings;
}

const buildWarnings = (config: UserConfig = {}) => warningsOf(defineConfig({ root, ...config }));

describe('client code that imports `varlock/env` without a schema', () => {
  beforeEach(() => {
    write('index.html', '<script type="module" src="/main.js"></script>');
    write('main.js', "import { ENV } from 'varlock/env';\nconsole.log(ENV.VITE_API_URL);\n");
    write('node_modules/varlock/env.js', 'export const ENV = {};\n');
    const manifest = { name: 'varlock', type: 'module', exports: { './env': './env.js' } };
    write('node_modules/varlock/package.json', JSON.stringify(manifest));
  });

  const result = 'so each value of `ENV` is `undefined` there.';

  it('gets a warning', async () => {
    write('other.js', "import { ENV } from 'varlock/env';\nconsole.log(ENV.VITE_MODE);\n");
    write(
      'main.js',
      "import './other.js';\nimport { ENV } from 'varlock/env';\nconsole.log(ENV);\n",
    );
    expect(await buildWarnings()).toEqual([
      `Client code imports \`varlock/env\`, but ${root} has no .env.schema, ${result} Add the file, also to the image of a container build, or read \`import.meta.env\`.`,
    ]);
  });

  it('gets a warning with `dotenv.schema: false`', async () => {
    write('.env.schema');
    expect(await buildWarnings({ dotenv: { schema: false } })).toEqual([
      `Client code imports \`varlock/env\`, but \`dotenv.schema\` is \`false\`, ${result} Remove the option, or read \`import.meta.env\`.`,
    ]);
  });

  it('gets a warning in `vp dev`', async () => {
    const warnings: Array<string> = [];
    const server = await startServer({ ...collect(warnings), ...defineConfig({ root }) });
    await server.transformRequest('/main.js');
    expect(warnings).toEqual([expect.stringContaining(`${root} has no .env.schema, ${result}`)]);
  });

  it('gets a warning from VitePress 1', async () => {
    const server = await vitePressConfig({ build: { ssr: 'main.js' } });
    expect(await warningsOf(server)).toEqual([]);
    expect(await warningsOf(await vitePressConfig())).toEqual([
      expect.stringContaining(`${root} has no .env.schema, ${result}`),
    ]);
  });

  it('gets no warning about an option of Vite that Vite+ uses', async () => {
    const future = 'warn';
    expect(await buildWarnings({ future })).toEqual([expect.stringContaining(result)]);
    expect(await buildWarnings({ future, build: { ssr: 'main.js' } })).toEqual([]);
  });

  it('gets no warning when the config adds another integration', async () => {
    const plugins = [{ name: '@varlock/vite-integration' }];
    expect(await buildWarnings({ plugins, dotenv: { schema: false } })).toEqual([]);
  });

  it('does not count when only server code imports it', async () => {
    expect(await buildWarnings({ build: { ssr: 'main.js' } })).toEqual([]);
  });
});

describe('a config with a schema', () => {
  it('loads the env once, for the mode', async () => {
    write('.env.schema');
    expect((await resolve(defineConfig({ root }))).hooks).toEqual(LOADED);
    // The runtime copies `process.env` when it is first imported.
    expect(imports).toEqual(['varlock/env', '@varlock/vite-integration']);
    await resolve(defineConfig({ root }));
    expect(varlock.loads).toEqual([
      { root, environment: 'production', allowsMissingBootValues: true },
    ]);
    await resolve(defineConfig({ root }), 'serve');
    expect(varlock.loads.at(-1)).toMatchObject({ root, environment: 'development' });
  });

  it('loads the env during a read of config metadata, which loads none', async () => {
    write('.env.schema');
    const build = Promise.withResolvers<void>();
    const read = withConfigMetadataResolution(async () => {
      await build.promise;
      return resolve(defineConfig({ root }));
    });
    expect((await resolve(defineConfig({ root }))).hooks).toEqual(LOADED);
    build.resolve();
    expect((await read).hooks).toEqual(METADATA);
    expect(varlock.loads).toHaveLength(1);
  });

  it('lets varlock read the env files that the config copies into `process.env`', async () => {
    write('.env.schema');
    write('.env.production', 'VITE_KEY=exec("get-key")\n');
    vi.stubEnv('VITE_KEY', loadEnv('production', root).VITE_KEY);
    vi.stubEnv('VITE_VERSION', '1.2.3');
    await resolve(defineConfig({ root }));
    expect(userEnv).toMatchObject({ VITE_VERSION: '1.2.3' });
    expect(userEnv).not.toHaveProperty('VITE_KEY');
  });

  it('needs every value in a build that writes them into the server output', async () => {
    write('.env.schema');
    await resolve(defineConfig({ root, dotenv: { ssrInjectMode: 'resolved-env' } }));
    expect(varlock.loads).toEqual([{ root, environment: 'production' }]);
  });

  it.each<[string, () => InlineConfig]>([
    ['a root that only the command line sets', () => ({ root: write('app/.env.schema') })],
    ['the last root of merged configs', () => defineConfig({ root: write('app/.env.schema') })],
    ['`envDir`', () => ({ root, envDir: write('app/.env.schema') })],
  ])('has the schema of %s', async (_, override) => {
    fs.mkdirSync(path.join(root, 'other'));
    const file = defineConfig({ root: path.join(root, 'other') });
    // Vite merges the options of the command line over the config file.
    const { resolved } = await resolve(mergeConfig(file, override()));
    expect(resolved.plugins.filter(isActive)).toHaveLength(1);
    expect(varlock.loads).toMatchObject([{ root: path.join(root, 'app') }]);
    expect(varlock.options).toMatchObject([{ rootDir: path.join(root, 'app') }]);
  });

  // Vite gives the root the spelling on disk. The short names of Windows, such
  // as `RUNNER~1`, are another spelling too.
  it.skipIf(!fs.existsSync(import.meta.filename.toUpperCase()))(
    'has the schema of a root in another letter case',
    async () => {
      write('app/.env.schema');
      const { hooks } = await resolve(defineConfig({ root: path.join(root, 'APP') }));
      expect(hooks).toEqual(LOADED);
    },
  );

  it('has a schema that `varlock.loadPath` in package.json names', async () => {
    write('package.json', JSON.stringify({ varlock: { loadPath: './env/' } }));
    expect((await resolve(defineConfig({ root }))).hooks).toEqual(LOADED);
  });

  it('prefers the schema of the root over the one of `envDir`', async () => {
    write('.env.schema');
    await resolve(defineConfig({ root, envDir: write('env/.env.schema') }));
    expect(varlock.loads).toMatchObject([{ root }]);
  });

  it('follows the options of the merged config', async () => {
    write('.env.schema');
    const file = defineConfig({ root });
    const { hooks } = await resolve(
      mergeConfig(file, { dotenv: { scanBuildOutput: false, ssrInjectMode: 'auto-load' } }),
    );
    expect(hooks).toEqual({
      ...LOADED,
      'vite-plus:dotenv-scan-build-output': ['sharedDuringBuild'],
    });
    expect(varlock.options).toMatchObject([{ rootDir: root, ssrInjectMode: 'auto-load' }]);
    const served = await resolve(file, 'serve');
    expect(served.hooks['vite-plus:dotenv-scan-build-output']).toEqual(['sharedDuringBuild']);
  });

  it.each([
    ['build', []],
    ['serve', []],
    ['serve', testRun],
  ] as const)('has one set of plugins when configs compose (%s, %j)', async (command, plugins) => {
    write('.env.schema');
    const own = defineConfig({ root, plugins: [...plugins] });
    const config = mergeConfig(own, defineConfig({}));
    const { resolved } = await resolve(config, command);
    expect(resolved.plugins.filter(isActive)).toHaveLength(1);
    // Vitest warns about a plugin that a project applies twice.
    const names = resolved.plugins
      .map(({ name }) => name)
      .filter((name) => name.startsWith('vite-plus:'));
    expect(names).toEqual([...new Set(names)]);
    const once = defineConfig({ root }).plugins ?? [];
    expect(defineConfig(defineConfig({ root })).plugins).toHaveLength(once.length);
  });

  it('gives each resolution of a shared config object its own plugins', async () => {
    write('.env.schema');
    const shared = defineConfig({ root });
    const off: InlineConfig = { dotenv: { schema: false } };
    const results = await Promise.all([
      resolve(shared),
      resolve(mergeConfig(shared, off)),
      resolve(shared),
      resolve(mergeConfig(shared, off)),
    ]);
    expect(results.map(({ hooks }) => hooks)).toEqual([LOADED, IDLE, LOADED, IDLE]);
  });

  it('runs before a `config` hook that reads the env', async () => {
    write('.env.schema');
    const loads: Array<number> = [];
    const reader: Plugin = {
      name: 'vite-plugin-sveltekit-setup',
      config: { order: 'pre', handler: () => void loads.push(varlock.loads.length) },
    };
    await resolve(defineConfig({ root, plugins: [reader] }));
    expect(loads).toEqual([1]);
  });

  it('filters the client env before a `configResolved` hook that copies it', async () => {
    write('.env.schema', 'VITE_SECRET=\nVITE_PUBLIC=\n');
    varlock.graph = {
      basePath: root,
      sources: [{ enabled: true, path: '.env.schema' }],
      config: { VITE_SECRET: { isSensitive: true, value: 'sk' }, VITE_PUBLIC: { value: 'p' } },
    };
    vi.stubEnv('VITE_SECRET', 'sk');
    let copied: ResolvedConfig['env'] | undefined;
    const copy: Plugin = {
      name: 'copy',
      enforce: 'pre',
      configResolved: ({ env }) => void (copied = { ...env }),
    };
    const { warnings } = await resolve(defineConfig({ root, plugins: [copy] }));
    expect(copied).toMatchObject({ VITE_PUBLIC: 'p' });
    expect(copied).not.toHaveProperty('VITE_SECRET');
    expect(warnings).toEqual([
      expect.stringContaining('Removed VITE_SECRET from import.meta.env, because varlock treats'),
    ]);
  });

  it.each<[string, ParentEnv & { isInTest?: boolean }]>([
    ['the parent process', {}],
    ['a parent that encrypts them', { key: 'a'.repeat(64) }],
    ['a parent whose graph a cached task hides', { isHidden: true }],
    ['the parent of `vp test`, whose tests have no schema', { isInTest: true }],
  ])('removes a secret of %s that the schema does not have', async (_name, parent) => {
    vi.doMock(import('../process-schema.ts'), async (importOriginal) => ({
      ...(await importOriginal()),
      isTestWorker: () => parent.isInTest === true,
    }));
    const items = {
      VITE_KEY: { value: 'sk', isSensitive: true },
      VITE_SHELL: { value: 'shell', isSensitive: true },
      VITE_PUBLIC: { value: 'public' },
    };
    await inheritEnv(items, { ...parent, overrideKeys: ['VITE_SHELL'], isOfVarlockRun: true });
    write('.env.schema');
    const { resolved, warnings } = await resolve(defineConfig({ root }), 'serve');
    expect(resolved.env).toMatchObject({ VITE_SHELL: 'shell', VITE_PUBLIC: 'public' });
    expect(resolved.env).not.toHaveProperty('VITE_KEY');
    expect(warnings).toEqual([
      'Removed VITE_KEY from import.meta.env, because the parent process, such as `vp dotenv exec`, resolved VITE_KEY as a secret. Mark an item whose value is not a secret `@public` in the .env.schema of that process.',
    ]);
  });

  it('keeps an `external` function', async () => {
    write('.env.schema');
    const build = { rolldownOptions: { external: isExternal } };
    const { resolved } = await resolve(defineConfig({ root, build }));
    expect(resolved.build.rolldownOptions.external).toBe(isExternal);
  });

  it('adds no HTML hook when the integration removes its own', async () => {
    write('.env.schema');
    varlock.keepsHtmlHook = false;
    const { hooks } = await resolve(defineConfig({ root }));
    expect(Object.values(hooks).flat()).not.toContain('transformIndexHtml');
  });

  it('warns when the config adds the integration too', async () => {
    write('.env.schema');
    const plugins = [{ name: 'inject-varlock-config' }];
    const { warnings } = await resolve(defineConfig({ root, plugins }));
    expect(warnings).toEqual([expect.stringContaining('so it runs twice')]);
  });

  it('stops a build with an invalid env, and shows the errors in `vp dev`', async () => {
    write('.env.schema');
    varlock.error = 'SESSION_SECRET is required';
    await expect(resolve(defineConfig({ root }))).rejects.toThrow('so nothing was built');
    const { resolved } = await resolve(defineConfig({ root }), 'serve');
    expect(resolved.clearScreen).toBe(false);
  });

  it('has the env in `vp dev` that the integration loads again after an invalid one', async () => {
    write('.env.schema');
    varlock.error = 'The vault is locked';
    varlock.duringConfigHook = () => {
      varlock.error = undefined;
      varlock.graph = { config: { VITE_ID: { value: 'of the vault' } } };
    };
    const { resolved } = await resolve(defineConfig({ root }), 'serve');
    expect(resolved.env).toMatchObject({ VITE_ID: 'of the vault' });
  });

  it('does not have the env of another dev server when its own one is invalid', async () => {
    write('.env.schema');
    varlock.graphs.staging = { config: { VITE_STAGE: { value: 'staging' } } };
    const other = await startServer(defineConfig({ root, mode: 'staging' }));
    varlock.error = 'TOKEN is required';
    varlock.duringConfigHook = async () => {
      await request(other, '/');
    };
    const { resolved } = await resolve(defineConfig({ root }), 'serve');
    expect(varlock.restored).toEqual(['staging']);
    expect(resolved.env).not.toHaveProperty('VITE_STAGE');
  });

  it('stops a build without a key also when a text turns `@encryptInjectedEnv` on', async () => {
    write('.env.schema');
    // As for `@encryptInjectedEnv=$VERCEL`.
    const graph = parseEnvGraph('{"config":{},"settings":{"encryptInjectedEnv":"1"}}');
    varlock.graph = graph ?? { config: {} };
    vi.stubEnv('_VARLOCK_ENV_KEY', undefined);
    const entry: Plugin = {
      name: 'entry',
      resolveId: (id) => (/\bserver$/.test(id) ? SERVER_INIT : undefined),
    };
    const config = defineConfig({
      root,
      plugins: [entry],
      dotenv: { ssrInjectMode: 'resolved-env' },
      build: { ssr: 'server', write: false },
    });
    await expect(runBuild(config)).rejects.toThrow('`_VARLOCK_ENV_KEY` is not set');
  });

  it('needs loaded files with `dotenv.schema: true`', async () => {
    write('package.json', JSON.stringify({ varlock: { loadPath: './env/' } }));
    varlock.graph = { basePath: path.join(root, 'env'), sources: [{ enabled: true }], config: {} };
    const config = defineConfig({ root, dotenv: { schema: true } });
    await expect(resolve(config)).rejects.toThrow(
      `varlock loaded no .env.schema or env file from ${path.join(root, 'env')}`,
    );
  });

  it('names varlock when the project does not have it', async () => {
    write('.env.schema');
    const modules = await import('../varlock.ts');
    vi.spyOn(modules, 'findVarlockPackage').mockReturnValue(undefined);
    await expect(resolve(defineConfig({ root }))).rejects.toThrow(
      `${root} has .env.schema, but varlock is not installed.`,
    );
  });
});

/** Start a server with a schema and `plugins`. Its next config has the returned options. */
async function startWithSchema(
  ...plugins: Array<Plugin>
): Promise<{ server: ViteDevServer; dotenv: DotenvOptions }> {
  write('.env.schema');
  varlock.injectsEnv = true;
  varlock.graph = { config: { VITE_STAGE: { value: 'schema' } } };
  vi.stubEnv('VITE_STAGE', undefined);
  const dotenv: DotenvOptions = {};
  const switcher: Plugin = {
    name: 'switcher',
    enforce: 'pre',
    config: { order: 'pre', handler: () => ({ dotenv }) },
  };
  const server = await startServer(defineConfig({ root, plugins: [switcher, ...plugins] }));
  return { server, dotenv };
}

describe('`vp dev`', () => {
  it('loads a changed env before a restart runs the config', async () => {
    write('.env.schema');
    const loads: Array<number> = [];
    // Vite calls this hook after the config file and before the one of Vite+.
    const reader: Plugin = {
      name: 'reader',
      enforce: 'pre',
      config: { order: 'pre', handler: () => void loads.push(varlock.loads.length) },
    };
    const server = await startServer(defineConfig({ root, plugins: [reader] }));
    await server.restart();
    varlock.hasChangedFile = true;
    await server.restart();
    expect(loads).toEqual([0, 1, 2]);
    expect(varlock.loads).toHaveLength(2);
  });

  it('follows a schema that moved to another directory', async () => {
    const directories = ['a', 'b'].map((name) => write(`${name}/.env.schema`));
    let [envDir] = directories;
    const mover: Plugin = {
      name: 'mover',
      enforce: 'pre',
      config: { order: 'pre', handler: () => ({ envDir }) },
    };
    const server = await startServer(defineConfig({ root, plugins: [mover] }));
    [, envDir] = directories;
    fs.rmSync(path.join(directories[0], '.env.schema'));
    await server.restart();
    expect(varlock.loads.map((load) => load.root)).toEqual(directories);
  });

  it.each(['turns it off', 'deletes it'])('forgets the schema when the user %s', async (name) => {
    const { server, dotenv } = await startWithSchema();
    expect(process.env.VITE_STAGE).toBe('schema');
    let graph: string | undefined;
    initVarlockEnv.mockImplementation(() => {
      ({ __VARLOCK_ENV: graph } = process.env);
    });
    if (name === 'turns it off') {
      dotenv.schema = false;
    } else {
      fs.rmSync(path.join(root, '.env.schema'));
    }
    await server.restart();
    expect(process.env.VITE_STAGE).toBeUndefined();
    expect(JSON.parse(graph ?? '')).toMatchObject({ config: {} });
    expect(process.env).not.toHaveProperty('__VARLOCK_ENV');
  });

  it.each(['turns the schema off', 'deletes the schema'])(
    'keeps its env when the user %s, and the restart fails after that',
    async (name) => {
      const broken: Plugin = {
        name: 'broken',
        configResolved() {
          if (servers.length > 0) {
            throw new Error('A mistake in a plugin');
          }
        },
      };
      const { server, dotenv } = await startWithSchema(broken);
      if (name === 'turns the schema off') {
        dotenv.schema = false;
      } else {
        fs.rmSync(path.join(root, '.env.schema'));
      }
      await server.restart();
      // Server code reads it.
      await request(server, '/api');
      expect(process.env.VITE_STAGE).toBe('schema');
    },
  );

  it('keeps the env that vite.config.ts loads itself without a schema', async () => {
    const { server, dotenv } = await startWithSchema();
    // As for a config that imports `varlock/auto-load`.
    recordAutoLoad();
    dotenv.schema = false;
    await server.restart();
    expect(process.env.VITE_STAGE).toBe('schema');
    expect(initVarlockEnv).not.toHaveBeenCalled();
  });

  it('keeps its own env when a plugin builds something else', async () => {
    write('.env.schema');
    write('main.js', 'console.log(ENV.STAGE);');
    varlock.injectsEnv = true;
    varlock.graphs = {
      development: { config: { STAGE: { value: 'development' } } },
      production: { config: { STAGE: { value: 'production' } } },
    };
    vi.stubEnv('STAGE', undefined);
    const states: Array<{ stage?: string; phase?: string }> = [];
    const recordState = () => {
      states.push({ stage: process.env.STAGE, phase: process.env[BUILD_PHASE] });
    };
    const builder: Plugin = {
      name: 'builder',
      enforce: 'pre',
      async configureServer({ middlewares }) {
        await resolve(defineConfig({ root }), 'build');
        recordState();
        // For example the handler of an API.
        middlewares.use((_request, response) => {
          recordState();
          response.end();
        });
      },
    };
    const server = await startServer(defineConfig({ root, plugins: [builder] }));
    expect((await server.transformRequest('/main.js'))?.code).toContain('log("development")');
    await resolve(defineConfig({ root }), 'build');
    await request(server, '/api');
    // In a build, `ENV` refuses the values that only a server has.
    expect(states).toEqual([{ stage: 'production', phase: 'build' }, { stage: 'development' }]);
  });

  it.each(['pre', 'post'] as const)(
    'keeps its env when a restart fails, and an app without a schema starts (%s)',
    async (order) => {
      write('.env.schema');
      write('main.js', 'log(ENV.STAGE);');
      varlock.injectsEnv = true;
      varlock.graph = { config: { STAGE: { value: 'schema' } } };
      vi.stubEnv('STAGE', undefined);
      const server = await startServer(defineConfig({ root, plugins: [failInRestart(order)] }));
      await server.restart();
      await startServer(defineConfig({ root: write('other/index.html') }));
      expect((await server.transformRequest('/main.js'))?.code).toContain('log("schema")');
      expect(process.env.STAGE).toBe('schema');
      expect(initVarlockEnv).not.toHaveBeenCalled();
    },
  );

  it.each(['pre', 'post'] as const)(
    'shows the errors of an invalid env after a restart that fails (%s)',
    async (order) => {
      write('.env.schema');
      const server = await startServer(defineConfig({ root, plugins: [failInRestart(order)] }));
      varlock.error = 'invalid';
      varlock.hasChangedFile = true;
      await server.restart();
      await request(server, '/');
      expect(varlock.integration.varlockLastError).toBe('invalid');
      // The next change repairs the env, but not the config.
      varlock.error = undefined;
      varlock.graph = { config: { STAGE: { value: 'new' } } };
      await server.restart();
      await startServer(defineConfig({ root: write('other/index.html') }));
      await request(server, '/');
      expect(varlock.restored).toEqual(['development']);
    },
  );

  it('does not show the errors of a build in the same process after a restart fails', async () => {
    write('.env.schema');
    const server = await startServer(defineConfig({ root, plugins: [failInRestart('pre')] }));
    // The developer does not have the secrets of production.
    varlock.error = 'TOKEN is required';
    await expect(resolve(defineConfig({ root }))).rejects.toThrow('so nothing was built');
    await server.restart();
    await request(server, '/');
    expect(varlock.integration.varlockLastError).toBeUndefined();
    expect(varlock.restored).toEqual(['development']);
  });

  it('keeps a variable of the shell that server code takes away with an invalid env', async () => {
    write('.env.schema');
    vi.stubEnv('TITLE', 'of the shell');
    varlock.injectsEnv = true;
    varlock.graph = { config: { TITLE: {} } };
    varlock.error = 'TITLE is not a number';
    const server = await startServer(defineConfig({ root }));
    // Server code imports varlock, which then applies the invalid env.
    vi.stubEnv('TITLE', undefined);
    await server.restart();
    expect(process.env.TITLE).toBe('of the shell');
    expect(varlock.loads.at(-1)).not.toHaveProperty('variables');
    vi.stubEnv('TITLE', undefined);
    // The user removes the item.
    varlock.graph = { config: {} };
    varlock.error = undefined;
    await server.restart();
    expect(process.env.TITLE).toBe('of the shell');
  });

  it('has the variables that a script sets after a build, when it restarts', async () => {
    write('.env.schema');
    varlock.injectsEnv = true;
    for (const value of ['development', 'production']) {
      varlock.graphs[value] = { config: { STAGE: { value }, TITLE: { value } } };
    }
    vi.stubEnv('STAGE', undefined);
    vi.stubEnv('TITLE', 'of the shell');
    const server = await startServer(defineConfig({ root }));
    await resolve(defineConfig({ root }), 'build');
    vi.stubEnv('STAGE', 'of the script');
    vi.stubEnv('TITLE', undefined);
    await server.restart();
    expect(varlock.loads.at(-1)).toEqual({
      root,
      environment: 'development',
      variables: { STAGE: 'of the script', TITLE: undefined },
    });
    // Without a new value, the server keeps its own env.
    await resolve(defineConfig({ root }), 'build');
    const { length } = varlock.loads;
    await server.restart();
    expect(varlock.loads).toHaveLength(length);
  });

  it('does not bring the old env back when it answers in a restart', async () => {
    write('.env.schema');
    varlock.injectsEnv = true;
    varlock.graph = { config: { STAGE: { value: 'old' } } };
    vi.stubEnv('STAGE', undefined);
    const stages: Array<string | undefined> = [];
    const reader: Plugin = {
      name: 'reader',
      enforce: 'pre',
      config: {
        order: 'pre',
        async handler() {
          // No server runs yet at the start.
          await Promise.all(servers.map((server) => request(server, '/')));
          stages.push(process.env.STAGE);
        },
      },
    };
    const server = await startServer(defineConfig({ root, plugins: [reader] }));
    varlock.graph = { config: { STAGE: { value: 'new' } } };
    varlock.hasChangedFile = true;
    await server.restart();
    expect(stages).toEqual([undefined, 'new']);
  });

  it.each(['/', '/app/'])('sets up `ENV` first in a page, with the base %s', async (base) => {
    write('.env.schema');
    const server = await startServer(defineConfig({ root, base }));
    const page = '<head><script type="module">run()</script></head>';
    const html = await server.transformIndexHtml('/about.html', page);
    const scripts = html.matchAll(/<script type="module" src="([^"]*)"/g);
    const sources = Array.from(scripts, ([, src]) => src);
    expect(sources.filter((src) => !src.endsWith('/@vite/client'))).toEqual([
      `${base}@id/__x00__virtual:varlock-client-init`,
      // Vite serves the inline script as a module.
      expect.stringContaining('/about.html?html-proxy'),
    ]);
  });
});

/** Build a page that has a secret in its script. Returns the code of the script. */
async function buildPage(plugin: Plugin): Promise<string> {
  write('.env.schema');
  write('index.html', '<script type="module" src="/main.js"></script>');
  write('main.js', "console.log(ENV.STAGE, 'a-secret-of-production');");
  const config = defineConfig({ root, plugins: [plugin] });
  await build({ configFile: false, logLevel: 'silent', ...config });
  const assets = path.join(root, 'dist/assets');
  const [script] = fs.readdirSync(assets);
  return fs.readFileSync(path.join(assets, script), 'utf8');
}

/** Resolve the config of a dev server, as a plugin can do in a build. */
async function serve(): Promise<void> {
  await resolve(defineConfig({ root }), 'serve');
}

describe('a config that VitePress 1 loads', () => {
  const SECRET = 'a-secret-of-the-server';

  beforeEach(() => {
    write('index.html', '<script type="module" src="/main.js"></script>');
    write('main.js', "import './title.js';\n");
    write('title.js', 'console.log(import.meta.env.VITE_TITLE);\n');
    varlock.graph = {
      config: {
        VITE_TITLE: { value: 'of the schema' },
        TOKEN: { value: SECRET, isSensitive: true },
      },
    };
  });

  it('needs no schema', async () => {
    write('.env', 'VITE_TITLE: of the env file\n');
    const warnings: Array<string> = [];
    const server = await startServer({ ...collect(warnings), ...(await vitePressConfig()) });
    await expect(server.transformRequest('/main.js')).resolves.toHaveProperty('code');
    // It would restart on a late event for the new `.env`, and read the file again.
    await server.close();
    const read = vi.spyOn(fs, 'readFileSync');
    const output = await buildOutput(root, { ...(await vitePressConfig()), ...collect(warnings) });
    expect(output).toContain('of the env file');
    // Vite and `readByVite5` read it. If the file is a named pipe, one more read
    // can wait for ever.
    const file = normalizePath(path.join(root, '.env'));
    const reads = read.mock.calls.filter(([name]) => normalizePath(String(name)) === file);
    expect(reads).toHaveLength(2);
    expect(warnings).toEqual([]);
  });

  it('gives client code the values of the schema', async () => {
    write('.env.schema');
    const server = await startServer(await vitePressConfig());
    const { code } = (await server.transformRequest('/title.js')) ?? {};
    expect(code).toContain('of the schema');
    expect(await buildOutput(root, await vitePressConfig())).toContain('of the schema');
  });

  it.each([
    ['an ES module', undefined],
    ['a CommonJS module', globalThis],
  ])('gives client code no key that Vite+ removes, as %s', async (_name, noContext) => {
    write('.env.schema');
    // varlock does not load this file.
    write(
      'env/.env',
      'VITE_COLON: only-in-vite-5\nVITE_OTHER=not-in-the-schema\nVITE_NAME=of the env file\nVITE_LIST[0]=\nMODE=of the env file\n',
    );
    write(
      'title.js',
      'console.log(import.meta.env.VITE_PIN, import.meta.env.VITE_NAME, import.meta.env);\n',
    );
    varlock.injectsEnv = true;
    varlock.graph = {
      config: {
        VITE_PIN: { value: '48219377', isSensitive: true },
        VITE_NAME: { value: 'removed', isSensitive: true },
      },
    };
    // Vitest sets it.
    vi.stubEnv('MODE', undefined);
    // VitePress adds the `vite` options of its own config in this hook.
    const vitePress: Plugin = {
      name: 'vitepress',
      config: () => ({
        envDir: 'env',
        envPrefix: ['VITE_', 'MODE'],
        define: { 'import.meta.env.VITE_NAME': '"defined"' },
      }),
      configResolved({ env, mode }) {
        expect(env.MODE).toBe(mode);
      },
    };
    const warnings: Array<string> = [];
    const config = await vitePressConfig({ plugins: [vitePress] }, noContext);
    const output = await buildOutput(root, { ...config, ...collect(warnings) });
    expect(output).not.toMatch(/48219377|only-in-vite-5|not-in-the-schema|of the env file|removed/);
    expect(output).not.toMatch(/VITE_(?:PIN|COLON|OTHER)/);
    expect(output).toContain('defined');
    expect(warnings).toEqual([
      expect.stringContaining('Removed VITE_PIN from import.meta.env'),
      expect.stringContaining('Removed VITE_OTHER from import.meta.env'),
    ]);
  });

  it('fails for a prefix that each variable has, as Vite does', async () => {
    write('.env.schema');
    const config = await vitePressConfig({ envPrefix: ['VITE_', ''] });
    await expect(runBuild(config)).rejects.toThrow("envPrefix option contains value ''");
  });

  it('looks for secrets in the client output only', async () => {
    write('.env.schema');
    write('title.js', `console.log('${SECRET}');\n`);
    await runBuild(await vitePressConfig({ build: { ssr: 'title.js' } }));
    await expect(runBuild(await vitePressConfig())).rejects.toThrow('TOKEN: dist/assets/index-');
  });

  it('keeps the server init module with the secrets from the browser', async () => {
    write('.env.schema');
    const server = await startServer(
      await vitePressConfig({ dotenv: { ssrInjectMode: 'resolved-env' } }),
    );
    await expect(server.transformRequest(SERVER_INIT)).rejects.toThrow('The browser cannot load');
    await expect(server.transformRequest(SERVER_INIT, { ssr: true })).resolves.toHaveProperty(
      'code',
    );
  });
});

describe('a build that resolves another config', () => {
  it.each(['configResolved', 'buildStart', 'transform'] as const)(
    'in `%s` keeps its own env',
    async (hook) => {
      varlock.graph = { config: { STAGE: { value: 'production' } } };
      const nested: Plugin = {
        name: 'nested',
        async [hook]() {
          varlock.graph = { config: { STAGE: { value: 'development' } } };
          await serve();
        },
      };
      expect(await buildPage(nested)).toContain('console.log(`production`');
      expect(varlock.loads.map(({ environment }) => environment).slice(0, 2)).toEqual([
        'production',
        'development',
      ]);
    },
  );

  it('looks for its own secrets in the output', async () => {
    varlock.graph = {
      config: { TOKEN: { value: 'a-secret-of-production', isSensitive: true } },
    };
    const nested: Plugin = {
      name: 'nested',
      async generateBundle() {
        varlock.graph = { config: {} };
        await serve();
      },
    };
    await expect(buildPage(nested)).rejects.toThrow('TOKEN: dist/assets/index-');
  });
});

/** Build the page of `directory` with `config`. Returns the page and the code of its script. */
async function buildOutput(directory: string, config: InlineConfig): Promise<string> {
  const outDir = path.join(directory, 'dist', config.mode ?? '');
  const inline = { configFile: false, logLevel: 'silent', ...config } as const;
  await build({ ...inline, build: { outDir, modulePreload: { polyfill: false } } });
  const files = fs.readdirSync(outDir, { recursive: true, encoding: 'utf8' });
  return files
    .filter((file) => /\.(?:html|js)$/.test(file))
    .toSorted((a, b) => b.localeCompare(a))
    .map((file) => fs.readFileSync(path.join(outDir, file), 'utf8'))
    .join('');
}

describe('several builds in one process', () => {
  const PAGE =
    '<title>%VITE_STAGE%|%VITE_ONLY%</title><script type="module" src="/main.js"></script>';
  const SCRIPT = 'console.log(import.meta.env.VITE_STAGE, import.meta.env.VITE_ONLY);';

  beforeEach(() => {
    varlock.injectsEnv = true;
    varlock.graphs = {
      staging: { config: { VITE_STAGE: { value: 'staging' }, VITE_ONLY: { value: '' } } },
      production: { config: { VITE_STAGE: { value: 'production' }, VITE_ONLY: { value: 'live' } } },
    };
    vi.stubEnv('VITE_STAGE', undefined);
    vi.stubEnv('VITE_ONLY', undefined);
  });

  it.each([
    ['no other plugin', { isSlow: false, isVitePress: false, hasCopy: false }],
    ['a plugin with an async `config` hook', { isSlow: true, isVitePress: false, hasCopy: false }],
    ['such a plugin in VitePress 1', { isSlow: true, isVitePress: true, hasCopy: false }],
    ['two copies of Vite+', { isSlow: true, isVitePress: false, hasCopy: true }],
  ])(
    'have the values of their own modes when they run in parallel, with %s',
    async (_name, { isSlow, isVitePress, hasCopy }) => {
      write('.env.schema');
      write('index.html', PAGE);
      write('main.js', `${SCRIPT}\nconsole.log(import.meta.env.VITE_INTERNAL);`);
      Object.assign(varlock.graphs.staging.config, { VITE_INTERNAL: { value: 'only-staging' } });
      Object.assign(varlock.graphs.production.config, { VITE_INTERNAL: {} });
      vi.stubEnv('VITE_INTERNAL', undefined);
      const slow: Plugin = {
        name: 'slow',
        async config() {
          await setImmediate();
        },
      };
      const modes = ['staging', 'production', 'staging', 'production'];
      const configs: Array<InlineConfig> = [];
      for (const mode of modes) {
        const config = { root, mode, plugins: isSlow ? [slow] : [] };
        configs.push(isVitePress ? await vitePressConfig(config) : defineConfig(config));
        if (hasCopy) {
          await importOtherCopy();
        }
      }
      const outputs = await Promise.all(
        configs.map((config, index) => buildOutput(path.join(root, `out-${index}`), config)),
      );
      for (const [index, mode] of modes.entries()) {
        const only = mode === 'staging' ? '' : 'live';
        expect(outputs[index]).toContain(`<title>${mode}|${only}</title>`);
        expect(outputs[index]).toContain(`console.log(\`${mode}\`,\`${only}\`)`);
        expect(outputs[index].includes('only-staging')).toBe(mode === 'staging');
      }
    },
  );

  it('load their schemas one after the other, also with two copies of Vite+', async () => {
    write('.env.schema');
    const modes = ['staging', 'production'];
    const configs: Array<InlineConfig> = [];
    while (configs.length < modes.length) {
      // Both copies are ready before the first load.
      const { applySchema } = await import('../schema-plugins.ts');
      const plugins: DotenvPlugins = {
        main: { name: 'main' },
        integration: { name: 'integration' },
        scan: { name: 'scan' },
      };
      configs.push({
        plugins: [
          {
            name: 'apply-schema',
            config(config, env) {
              return applySchema(this, plugins, root, config, env);
            },
          },
        ],
      });
      vi.resetModules();
    }
    await Promise.all(
      modes.map((mode, index) => resolveTestConfig(configs[index], { command: 'build', mode })),
    );
    // The integration ends the process when it finds an invalid env in its
    // `config` hook, also the env of another build.
    expect(varlock.loads.map(({ environment }) => environment)).toEqual(modes);
    expect(varlock.configured).toEqual([1, 2]);
  });

  const COPIES: Array<[string, () => Promise<void>]> = [
    ['one copy', async () => {}],
    ['two copies', importOtherCopy],
  ];

  it.each(COPIES)(
    'keep their own values in VitePress 1 without a schema, with %s of Vite+',
    async (_name, prepare) => {
      write('web/.env.schema');
      write('web/index.html', PAGE);
      write('web/main.js', SCRIPT);
      write('index.html', PAGE);
      write('main.js', `${SCRIPT}\nconsole.log(import.meta.env);`);
      write(
        '.env',
        'VITE_STAGE=docs\nVITE_LIST[0]=a\nVITE_A-B=a\nVITE_1.2=a\nVITE_APP.TITLE=dot\nVITE_$X=dollar\nVITE_GRÖSSE=letter\n',
      );
      const web = path.join(root, 'web');
      const mode = 'production';
      expect(await buildOutput(web, defineConfig({ root: web, mode }))).toContain('`live`');
      await prepare();
      const output = await buildOutput(root, await vitePressConfig({ mode }));
      expect(output).toContain('console.log(`docs`,void 0)');
      expect(output).not.toContain('live');
      // The names that a `define` entry can have.
      for (const value of ['dot', 'dollar', 'letter']) {
        expect(output).toContain(`\`${value}\``);
      }
    },
  );

  it.each([
    ['before it', {}],
    ['before it, with another copy of Vite+', { hasCopy: true }],
    ['while its config resolves', { hook: 'config' }],
    ['in the last hook of its config', { hook: 'configEnvironment' }],
  ] as Array<[string, { hasCopy?: boolean; hook?: 'config' | 'configEnvironment' }]>)(
    'keep their own page without a schema when an app with one builds %s',
    async (_name, { hasCopy = false, hook }) => {
      write('web/.env.schema');
      for (const app of ['web', 'docs']) {
        write(`${app}/index.html`, PAGE);
        write(`${app}/main.js`, SCRIPT);
      }
      const docs = write('docs/.env', 'VITE_STAGE=docs\n');
      const web = path.join(root, 'web');
      const mode = 'production';
      const webConfig = defineConfig({ root: web, mode });
      const buildWeb = async () => {
        expect(await buildOutput(web, webConfig)).toContain('<title>production|live</title>');
      };
      if (hook === undefined) {
        await buildWeb();
      }
      if (hasCopy) {
        await importOtherCopy();
      }
      const slow: Plugin = { name: 'slow' };
      if (hook !== undefined) {
        slow[hook] = { order: 'post', handler: buildWeb };
      }
      const plugins = [slow];
      const define = { 'import.meta.env.VITE_ONLY': '"defined"' };
      const output = await buildOutput(docs, defineConfig({ root: docs, mode, define, plugins }));
      expect(output).toContain('<title>docs|defined</title>');
      expect(output).toContain('console.log(`docs`,`defined`)');
    },
  );
});

/** Write an app with a schema of its own, and return its directory. */
function writeOtherApp(): string {
  write('other/index.html', '<script type="module" src="/main.js"></script>');
  write('other/main.js', 'log(ENV.STAGE);');
  return write('other/.env.schema');
}

describe('a command that a global setup of `vp test` calls', () => {
  let stages: Array<string | undefined>;
  const recordStage = () => void stages.push(process.env.STAGE);

  beforeEach(async () => {
    write('.env.schema');
    write('index.html', '<script type="module" src="/main.js"></script>');
    write('main.js', 'log(ENV.STAGE);');
    vi.stubEnv('STAGE', undefined);
    varlock.injectsEnv = true;
    varlock.graphs = {
      development: { config: { STAGE: { value: 'development' } } },
      production: { config: { STAGE: { value: 'production' } } },
      test: { config: { STAGE: { value: 'test' } } },
    };
    stages = [];
    // Vitest resolves its config, and then calls the setups.
    const config = defineConfig({ root, plugins: testRun });
    await resolveTestConfig(config, { command: 'serve', mode: 'test' });
    const { keepLoadedEnv } = await import('../load-schema.ts');
    const schema = loadedSchema();
    const testEnv = schema && keepLoadedEnv(schema.varlock, root);
    if (testEnv !== undefined) {
      recordTestEnv(testEnv);
    }
  });

  it('has its env until the build is complete', async () => {
    const reader: Plugin = {
      name: 'reader',
      configResolved: recordStage,
      // For example, a plugin renders pages here.
      closeBundle: recordStage,
    };
    await runBuild(defineConfig({ root, plugins: [reader] }));
    // Then the setup fills the database of the tests.
    recordStage();
    expect(stages).toEqual(['production', 'production', 'test']);
  });

  it('has its env until a build fails', async () => {
    const failing: Plugin = {
      name: 'failing',
      renderStart() {
        recordStage();
        throw new Error('of a plugin');
      },
    };
    const config = defineConfig({ root, plugins: [failing] });
    await expect(runBuild(config)).rejects.toThrow('of a plugin');
    recordStage();
    expect(stages).toEqual(['production', 'test']);
  });

  it('has its env until a dev server has its config', async () => {
    const reader: Plugin = {
      name: 'reader',
      configResolved: { order: 'post', handler: recordStage },
    };
    const server = await startServer(defineConfig({ root, plugins: [reader] }));
    recordStage();
    // The server stays open for the tests.
    expect((await server.transformRequest('/main.js'))?.code).toContain('log("development")');
    recordStage();
    await request(server, '/api');
    recordStage();
    expect(stages).toEqual(['development', 'test', 'test', 'test']);
    // Its server code runs in the process that has the variables of the setups.
    const init = await server.environments.ssr.transformRequest(SERVER_INIT);
    expect(init?.code).toContain("Symbol.for('vite-plus:dotenv-test-env')");
  });

  it('sets no variable when an open server answers after a build fails', async () => {
    const server = await startServer(defineConfig({ root }));
    varlock.error = 'STAGE is not valid';
    await expect(runBuild(defineConfig({ root }))).rejects.toThrow('so nothing was built');
    varlock.error = undefined;
    expect((await server.transformRequest('/main.js'))?.code).toContain('log("development")');
    await runBuild(defineConfig({ root }));
    // The values of the tests are not those of the setup.
    expect(varlock.loads.at(-1)).toEqual({
      root,
      environment: 'production',
      allowsMissingBootValues: true,
    });
  });

  it('does not change what the modules of the tests get', async () => {
    const tests = await startServer(defineConfig({ root, mode: 'test', plugins: testRun }));
    // A build has its config, and its bundle did not start yet.
    await resolve(defineConfig({ root }));
    recordStage();
    expect((await tests.transformRequest('/main.js'))?.code).toContain('log("test")');
    recordStage();
    expect(stages).toEqual(['production', 'production']);
    const init = await tests.environments.ssr.transformRequest(SERVER_INIT);
    expect(init?.code).toContain("Symbol.for('vite-plus:dotenv-test-env')");
  });

  it('gives a build its env back, when a server that the build starts has its config', async () => {
    const starter: Plugin = {
      name: 'starter',
      async renderStart() {
        await importOtherCopy();
        await startServer(defineConfig({ root }));
        recordStage();
      },
    };
    await runBuild(defineConfig({ root, plugins: [starter] }));
    recordStage();
    expect(stages).toEqual(['production', 'test']);
  });

  it('can have another schema than the tests', async () => {
    const other = writeOtherApp();
    const reader: Plugin = { name: 'reader', closeBundle: recordStage };
    await runBuild(defineConfig({ root: other, plugins: [reader] }));
    recordStage();
    expect(varlock.loads.map((load) => load.root)).toEqual([root, other]);
    expect(stages).toEqual(['production', 'test']);
    expect(loadedSchema()?.root).toBe(root);
  });

  it('loads no env for `preview()`, whose server code has the env of the tests', async () => {
    write('dist/index.html');
    const reader: Plugin = { name: 'reader', configResolved: recordStage };
    const config = defineConfig({ root, plugins: [reader], preview: { port: 0 } });
    const server = await preview({ configFile: false, logLevel: 'silent', ...config });
    await server.close();
    expect(stages).toEqual(['test']);
    expect(varlock.loads.map(({ environment }) => environment)).toEqual(['test']);
  });
});

describe('a command that a test file calls', () => {
  let stages: Array<string | undefined>;
  const recordStage = () => void stages.push(process.env.STAGE);
  const reader: Plugin = { name: 'reader', closeBundle: recordStage };

  beforeEach(async () => {
    write('.env.schema');
    write('index.html', '<script type="module" src="/main.js"></script>');
    write('main.js', 'log(ENV.STAGE);');
    varlock.injectsEnv = true;
    varlock.graphs = {
      development: { config: { STAGE: { value: 'development' } } },
      production: { config: { STAGE: { value: 'production' }, ONLY_LIVE: { value: 'live' } } },
    };
    stages = [];
    // The worker of the test has the env of the tests from the main process.
    vi.stubEnv('ONLY_LIVE', undefined);
    await inheritEnv({ STAGE: { value: 'test' } });
  });

  it.each([
    ['without a schema', { hasSchema: false, isVitePress: false }],
    ['without a schema, in VitePress 1', { hasSchema: false, isVitePress: true }],
    ['with its own schema', { hasSchema: true, isVitePress: false }],
    ['with its own schema, in VitePress 1', { hasSchema: true, isVitePress: true }],
  ])(
    'has no value of the tests in the client code of an app %s',
    async (_name, { hasSchema, isVitePress }) => {
      await inheritEnv(
        {
          VITE_NAME: { value: 'of the tests' },
          VITE_PIN: { value: '48219377', isSensitive: true },
          VITE_SHELL: { value: 'of the shell' },
        },
        { overrideKeys: ['VITE_SHELL'] },
      );
      write('app/index.html', '<title>%VITE_NAME%</title><script type="module" src="/main.js">');
      write('app/main.js', 'console.log(import.meta.env.VITE_NAME, import.meta.env);');
      const app = write('app/.env', 'VITE_NAME=of the app\n');
      if (hasSchema) {
        write('app/.env.schema');
        varlock.graphs.production = { config: { VITE_NAME: { value: 'of the app' } } };
      }
      const mode = 'production';
      const config = { root: app, mode };
      const output = await buildOutput(
        app,
        isVitePress ? await vitePressConfig(config) : defineConfig(config),
      );
      expect(output).toContain('<title>of the app</title>');
      expect(output).toContain('console.log(`of the app`');
      expect(output).toContain('of the shell');
      expect(output).not.toMatch(/of the tests|48219377/);
      expect(process.env).toMatchObject({ VITE_NAME: 'of the tests', VITE_PIN: '48219377' });
    },
  );

  it.each([
    ['without a schema', false],
    ['with its own schema', true],
  ])(
    'has the values of `varlock run` in an app %s when the tests have no schema',
    async (_name, hasSchema) => {
      const items = {
        VITE_NAME: { value: 'of the workspace' },
        VITE_PIN: { value: '48219377', isSensitive: true },
      };
      await inheritEnv(items, { isOfVarlockRun: true });
      write('app/main.js', 'console.log(import.meta.env);');
      const app = write('app/index.html', '<script type="module" src="/main.js"></script>');
      if (hasSchema) {
        write('app/.env.schema');
      }
      const output = await buildOutput(app, defineConfig({ root: app, mode: 'production' }));
      expect(output).toContain('of the workspace');
      // As for each command below `varlock run`, only a schema removes the secret.
      expect(output.includes('48219377')).toBe(!hasSchema);
      expect(process.env).toMatchObject({ VITE_NAME: 'of the workspace', VITE_PIN: '48219377' });
    },
  );

  it('ends its env when the scan finds a secret in a page that a plugin writes last', async () => {
    const secret = 'a-secret-of-production';
    Object.assign(varlock.graphs.production.config, {
      TOKEN: { value: secret, isSensitive: true },
    });
    vi.stubEnv('TOKEN', undefined);
    const renderer: Plugin = {
      name: 'renderer',
      closeBundle: () => void write('dist/page.html', secret),
    };
    await expect(runBuild(defineConfig({ root, plugins: [renderer] }))).rejects.toThrow(
      'TOKEN: dist/page.html',
    );
    recordStage();
    expect(stages).toEqual(['test']);
  });

  it('ends its env with the next command when a plugin fails in `closeBundle`', async () => {
    const failing: Plugin = {
      name: 'failing',
      closeBundle() {
        throw new Error('The page is not valid');
      },
    };
    await expect(runBuild(defineConfig({ root, plugins: [failing] }))).rejects.toThrow('not valid');
    await runBuild(defineConfig({ root, plugins: [reader] }));
    recordStage();
    expect(stages).toEqual(['production', 'test']);
  });

  it('has its env until the build is complete', async () => {
    const before = { ...process.env };
    await runBuild(defineConfig({ root, plugins: [reader] }));
    expect(stages).toEqual(['production']);
    const { __VARLOCK_PARENT_VALUES: _items, ...after } = process.env;
    expect(after).toEqual(before);
    // With this one, a public item with `@dynamic` would throw in the test.
    expect(process.env[BUILD_PHASE]).toBeUndefined();
  });

  it('has the variables that the test sets for it, and leaves them as they are', async () => {
    vi.stubEnv('STAGE', 'of the test');
    await runBuild(defineConfig({ root, plugins: [reader] }));
    recordStage();
    vi.stubEnv('STAGE', 'test');
    await runBuild(defineConfig({ root, plugins: [reader] }));
    recordStage();
    vi.stubEnv('STAGE', undefined);
    await runBuild(defineConfig({ root, plugins: [reader] }));
    recordStage();
    expect(varlock.loads.map(({ variables }) => variables)).toEqual([
      { STAGE: 'of the test' },
      { STAGE: 'test' },
      { STAGE: undefined },
    ]);
    expect(stages).toEqual([
      'production',
      'of the test',
      'production',
      'test',
      'production',
      undefined,
    ]);
  });

  it('leaves a variable that the test sets while several builds run', async () => {
    const modes = ['production', 'development', 'staging'];
    varlock.graphs.staging = { config: { STAGE: { value: 'staging' } } };
    // For example the address of a container that starts in the meantime.
    const setter: Plugin = {
      name: 'setter',
      buildStart: () => void vi.stubEnv('STAGE', 'of the test'),
    };
    const outputs = await Promise.all(
      modes.map((mode, index) =>
        buildOutput(root, defineConfig({ root, mode, plugins: index === 0 ? [setter] : [] })),
      ),
    );
    recordStage();
    expect(stages).toEqual(['of the test']);
    for (const [index, mode] of modes.entries()) {
      expect(outputs[index]).toContain(`log(\`${mode}\`)`);
    }
  });

  it('leaves a variable that the test sets before it starts an app with a placeholder', async () => {
    const other = writeOtherApp();
    write('other/.env', 'STAGE=\n');
    const settings = { injectUndefinedAsEmpty: true };
    varlock.graphs.production = { config: { STAGE: {} }, settings };
    const starter: Plugin = {
      name: 'starter',
      buildStart() {
        ensureTestEnv();
        vi.stubEnv('STAGE', 'of the test');
      },
      async renderStart() {
        recordStage();
        await startServer(defineConfig({ root: other }));
      },
    };
    await runBuild(defineConfig({ root, plugins: [starter] }));
    recordStage();
    expect(stages).toEqual(['', 'of the test']);
  });

  it('leaves a variable that one of its plugins sets, as without a schema', async () => {
    const setter: Plugin = {
      name: 'setter',
      buildStart: () => void vi.stubEnv('STAGE', 'of a plugin'),
    };
    await runBuild(defineConfig({ root, plugins: [setter] }));
    recordStage();
    expect(stages).toEqual(['of a plugin']);
  });

  it('leaves a variable that one of its plugins copies from an env file', async () => {
    // A placeholder for the name, without a value.
    write('.env', 'STAGE=\n');
    varlock.graphs.production = { basePath: root, config: { STAGE: {} } };
    const framework: Plugin = {
      name: 'framework',
      config: (_, { mode }) => void vi.stubEnv('STAGE', loadEnv(mode, root, '').STAGE),
    };
    await runBuild(defineConfig({ root, plugins: [framework, reader] }));
    recordStage();
    expect(stages).toEqual(['', 'test']);
  });

  it('leaves no text for an item of the tests without a value', async () => {
    await inheritEnv({ STAGE: {} });
    // A plugin of the tests copied a placeholder, `STAGE=`, in the main process. The first
    // server module of the test imports varlock, which takes the variable away.
    vi.stubEnv('STAGE', '');
    await import('varlock/env');
    vi.stubEnv('STAGE', undefined);
    await runBuild(defineConfig({ root, plugins: [reader] }));
    recordStage();
    // Each server module of the test does this.
    ensureTestEnv();
    recordStage();
    expect(stages).toEqual(['production', undefined, undefined]);
  });

  it.each([
    ['of the tests', false],
    ['of `varlock run`', true],
  ])('can run when `@currentEnv` %s selects "local"', async (_name, isOfVarlockRun) => {
    // Vite refuses a mode with this name.
    const files = { basePath: root, absentSourcePaths: ['.env.local', '.env.local.local'] };
    write('.env', 'STAGE=local\n');
    await inheritEnv({ STAGE: { value: 'local' } }, { files, isOfVarlockRun });
    await runBuild(defineConfig({ root, plugins: [reader] }));
    recordStage();
    expect(stages).toEqual(['production', 'local']);
  });

  it('can have another schema than the tests, also after a build of the first one', async () => {
    const other = writeOtherApp();
    await runBuild(defineConfig({ root, plugins: [reader] }));
    await runBuild(defineConfig({ root: other, plugins: [reader] }));
    recordStage();
    expect(varlock.loads.map((load) => load.root)).toEqual([root, other]);
    expect(stages).toEqual(['production', 'production', 'test']);
  });

  it('leaves no schema for the next one, also when a dev server stays open', async () => {
    const server = await startServer(defineConfig({ root }));
    expect(loadedSchema()).toBeUndefined();
    expect((await server.transformRequest('/main.js'))?.code).toContain('log("development")');
    // A fixture without a schema then gets the same as without the server.
    expect(loadedSchema()).toBeUndefined();
    await runBuild(defineConfig({ root: writeOtherApp(), plugins: [reader] }));
    recordStage();
    expect(stages).toEqual(['production', 'test']);
  });

  it('has only its own variables while another one runs', async () => {
    vi.stubEnv('STAGE', 'of the test');
    await Promise.all([
      runBuild(defineConfig({ root })),
      runBuild(defineConfig({ root, mode: 'development', build: { outDir: 'dist-dev' } })),
    ]);
    recordStage();
    expect(varlock.loads.map(({ environment, variables }) => ({ environment, variables }))).toEqual(
      [
        { environment: 'production', variables: { STAGE: 'of the test' } },
        { environment: 'development', variables: { STAGE: 'of the test' } },
      ],
    );
    expect(stages).toEqual(['of the test']);
  });

  it('has its env until a dev server has its config', async () => {
    const server = await startServer(
      defineConfig({ root, plugins: [{ name: 'reader', configResolved: recordStage }] }),
    );
    recordStage();
    expect((await server.transformRequest('/main.js'))?.code).toContain('log("development")');
    recordStage();
    expect(stages).toEqual(['development', 'test', 'test']);
    const init = await server.environments.ssr.transformRequest(SERVER_INIT);
    expect(init?.code).toContain("Symbol.for('vite-plus:dotenv-test-env')");
  });

  it('starts again with the variables that the test sets when a dev server restarts', async () => {
    await runBuild(defineConfig({ root: writeOtherApp() }));
    // What the app of the server has in the mode of the tests.
    varlock.graph = { config: { STAGE: { value: 'test of the app' } } };
    const configReader: Plugin = {
      name: 'config-reader',
      enforce: 'pre',
      config: { order: 'pre', handler: recordStage },
    };
    const server = await startServer(defineConfig({ root, plugins: [configReader] }));
    vi.stubEnv('STAGE', 'of the test');
    await server.restart();
    recordStage();
    expect(stages).toEqual(['test', 'of the test', 'of the test']);
    expect(varlock.loads.at(-1)).toMatchObject({
      environment: 'development',
      variables: { STAGE: 'of the test' },
    });
  });

  it.each(['buildStart', 'renderStart'] as const)(
    'ends when a dev server restarts with an invalid env in the `%s` hook of a build',
    async (hook) => {
      const server = await startServer(defineConfig({ root }));
      const restarter: Plugin = {
        name: 'restarter',
        async [hook]() {
          varlock.error = 'STAGE is not valid';
          await server.restart();
          varlock.error = undefined;
        },
      };
      await runBuild(defineConfig({ root: writeOtherApp(), plugins: [restarter, reader] }));
      recordStage();
      expect(stages).toEqual(['production', 'test']);
    },
  );

  it('has its env until its `config` hooks end, also when another one ends then', async () => {
    const other = writeOtherApp();
    await runBuild(defineConfig({ root: other }));
    varlock.duringConfigHook = ensureTestEnv;
    await runBuild(defineConfig({ root, plugins: [reader] }));
    recordStage();
    expect(varlock.loads.map((load) => load.root)).toEqual([other, root]);
    expect(stages).toEqual(['production', 'test']);
  });

  it('has its values in a request to a dev server while that restarts', async () => {
    const codes: Array<string | undefined> = [];
    const requester: Plugin = {
      name: 'requester',
      enforce: 'pre',
      config: {
        order: 'pre',
        async handler() {
          for (const server of servers) {
            codes.push((await server.transformRequest('/main.js?early'))?.code);
          }
        },
      },
    };
    const server = await startServer(defineConfig({ root, plugins: [requester] }));
    await server.restart();
    expect(codes).toEqual([expect.stringContaining('log("development")')]);
  });

  it('keeps its env after the build when the tests have no schema', async () => {
    vi.stubEnv('STAGE', undefined);
    vi.stubEnv('__VARLOCK_ENV', undefined);
    resetProcessState();
    await runBuild(defineConfig({ root, plugins: [reader] }));
    recordStage();
    await runBuild(defineConfig({ root, mode: 'development', plugins: [reader] }));
    recordStage();
    expect(stages).toEqual(['production', 'production', 'development', 'development']);
  });
});

describe('a copy of an env file in vite.config.ts', () => {
  it('gets a warning when another file overrides it', async () => {
    write('.env.schema');
    write('.env', 'VITE_API=https://staging.test\nVITE_FLAG=false\n');
    write('.env.production', 'VITE_API=https://live.test\nVITE_FLAG=true\n');
    varlock.graph = {
      config: { VITE_API: { value: 'https://live.test' }, VITE_FLAG: { value: true } },
    };
    const config = defineConfig({ root });
    vi.stubEnv('VITE_API', 'https://staging.test');
    vi.stubEnv('VITE_FLAG', 'false');
    const { warnings } = await resolve(config);
    expect(warnings).toEqual([
      'vite.config.ts sets VITE_API, VITE_FLAG to the text of .env. That counts as a copy of the file, so .env.production decides. Remove the copy, or set the variable in the shell to override the env files.',
    ]);
  });
});

describe('several configs in one process', () => {
  it('fails for a second schema', async () => {
    write('.env.schema');
    const app = write('packages/app/.env.schema');
    await resolve(defineConfig({ root }));
    await expect(resolve(defineConfig({ root: app }))).rejects.toThrow(
      `Two configs in one vp process load different .env.schema files: ${root} and ${app}.`,
    );
    expect(varlock.loads).toHaveLength(1);
  });

  it('accepts a schema that the loaded one imports', async () => {
    write('.env.schema', '# @import(./packages/app/)\n# ---\n');
    const app = write('packages/app/.env.schema');
    await resolve(defineConfig({ root }));
    expect((await resolve(defineConfig({ root: app }))).hooks).toEqual(LOADED);
    expect(varlock.loads).toHaveLength(1);
    expect(varlock.options).toMatchObject([{ rootDir: root }, { rootDir: root }]);
  });

  it.each(['root', 'envDir'])('stops a build when a plugin sets another `%s`', async (option) => {
    const app = write('app/.env.schema');
    const plugin: Plugin = { name: 'move', config: () => ({ [option]: app }) };
    const message = `A plugin set \`${option}\` to ${app} after Vite+ looked for .env.schema`;
    await expect(resolve(defineConfig({ root, plugins: [plugin] }))).rejects.toThrow(message);
    const { warnings } = await resolve(defineConfig({ root, plugins: [plugin] }), 'serve');
    expect(warnings).toEqual([expect.stringContaining(message)]);
  });

  it('stops a build when a plugin moves the root from one schema to another', async () => {
    write('.env.schema');
    const app = write('app/.env.schema');
    const plugin: Plugin = { name: 'move', config: () => ({ root: app }) };
    await expect(resolve(defineConfig({ root, plugins: [plugin] }))).rejects.toThrow(
      `A plugin set \`root\` to ${app}`,
    );
  });
});

describe('the configs of a test run', () => {
  const TEST_HOOKS = ['config', 'configureVitest', 'transform'];

  it('use the hooks for tests, and keep secrets out of the module cache', async () => {
    write('.env.schema');
    const config = defineConfig({
      root,
      plugins: testRun,
      dotenv: { ssrInjectMode: 'resolved-env' },
    });
    const { hooks } = await resolve(config, 'serve');
    expect(hooks['vite-plus:dotenv']).toEqual(TEST_HOOKS);
    expect(Object.values(hooks).flat()).not.toContain('transformIndexHtml');
    expect(varlock.options).toMatchObject([{ ssrInjectMode: 'init-only' }]);
  });

  it('give varlock the variables of `test.env`, which `vp build` does not use', async () => {
    write('.env.schema');
    const testEnv = { STAGE: 'test' };
    const config = { root, test: { env: testEnv } };
    await resolve(defineConfig({ ...config, plugins: testRun }), 'serve');
    await resolve(defineConfig(config));
    expect(varlock.loads.map((load) => load.testEnv)).toEqual([testEnv, undefined]);
  });

  it('share the schema of the root config', async () => {
    write('.env.schema');
    const app = path.join(root, 'packages/app');
    await resolve(defineConfig({ root, plugins: testRun }), 'serve');
    const project = defineProject({ root: app, plugins: testProject });
    const { hooks } = await resolve(project, 'serve');
    expect(hooks['vite-plus:dotenv']).toEqual(TEST_HOOKS);
    expect(varlock.loads).toMatchObject([{ root }]);
    // Another config of the process has no schema.
    expect((await resolve(defineConfig({ root: app }))).hooks).toEqual(IDLE_BUILD);
  });

  it.each<['config' | 'configResolved', string]>([
    ['config', 'has none'],
    ['config', 'has one'],
    ['configResolved', 'has none'],
    ['configResolved', 'has one'],
  ])(
    'share the schema of the root config, which builds an app in `%s` that %s',
    async (hook, name) => {
      const hasSchema = name === 'has one';
      const app = write(hasSchema ? 'app/.env.schema' : 'app/index.html');
      if (!hasSchema) {
        write('.env.schema');
      }
      const builder: Plugin = {
        name: 'builder',
        async [hook]() {
          await resolve(defineConfig({ root: app }));
        },
      };
      await resolve(defineConfig({ root, plugins: [...testRun, builder] }), 'serve');
      const project = defineProject({ root: path.join(root, 'web'), plugins: testProject });
      const { hooks } = await resolve(project, 'serve');
      expect(hooks['vite-plus:dotenv']).toEqual(
        hasSchema ? IDLE_PROJECT['vite-plus:dotenv'] : TEST_HOOKS,
      );
    },
  );

  it('follow `dotenv.schema: false` of the root config, unless a project sets `true`', async () => {
    const app = write('packages/app/.env.schema');
    const rootConfig = { root, plugins: testRun, dotenv: { schema: false } };
    await resolve(defineConfig(rootConfig), 'serve');
    const project = { root: app, plugins: testProject };
    expect((await resolve(defineProject(project), 'serve')).hooks).toEqual(IDLE_PROJECT);
    const own = defineProject({ ...project, dotenv: { schema: true } });
    expect((await resolve(own, 'serve')).hooks['vite-plus:dotenv']).toEqual(TEST_HOOKS);
  });

  it('report the error of a project only when it runs', async () => {
    await resolve(defineConfig({ root, plugins: testRun }), 'serve');
    const project = { root, plugins: testProject, dotenv: { schema: true } };
    const { resolved } = await resolve(defineProject(project), 'serve');
    const plugin = resolved.plugins.find(({ name }) => name === 'vite-plus:dotenv');
    const hook = plugin?.configureVitest as () => void;
    expect(hook).toThrow('`dotenv.schema` is true, but');
  });

  it('have the root that the plugins of Vitest set', async () => {
    const app = write('packages/app/.env.schema');
    const setRoot: Plugin = {
      name: 'vitest:project-root',
      config: { order: 'pre', handler: (config) => void (config.root = app) },
    };
    await resolve(defineProject({ plugins: [...testProject, setRoot] }), 'serve');
    expect(varlock.loads).toMatchObject([{ root: app }]);
  });
});

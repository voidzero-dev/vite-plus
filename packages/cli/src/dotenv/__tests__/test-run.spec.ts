import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Plugin } from 'vite';
import { loadEnv, normalizePath } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TestProjectInlineConfiguration, ViteUserConfig } from 'vitest/config';
import type { Vitest, VitestPluginContext } from 'vitest/node';
import { createVitest } from 'vitest/node';

import { defineConfig } from '../../define-config.ts';
import { displayRelative } from '../../utils/path.ts';
import type { LoadedEnvGraph, VarlockPluginOptions } from '../integration.ts';
import { BUILD_PHASE, TEST_ENV_MARK } from '../integration.ts';
import type { VarlockModules } from '../varlock-modules.ts';
import type { FakeVarlock } from './fake-integration.ts';
import { resetProcessState } from './fake-integration.ts';

type TestEnvOption = NonNullable<ViteUserConfig['test']>['env'];
type CacheKey = Parameters<VitestPluginContext['defineCacheKeyGenerator']>[0];

const warnings = vi.hoisted(() => [] as Array<string>);

vi.mock(import('../warn-once.ts'), () => ({
  warnOnce: (_, message) => void warnings.push(message),
}));

// `defineConfig` runs in the test here, and not in the config of the tests.
vi.mock(import('../process-schema.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  isTestWorker: () => false,
}));

const importModules = async () => ({
  ...(await import('../load-request.ts')),
  ...(await import('../load-schema.ts')),
  ...(await import('../own-env.ts')),
  ...(await import('../parent-env.ts')),
  ...(await import('../process-schema.ts')),
  ...(await import('../test-env-setup.ts')),
  ...(await import('../test-run.ts')),
  ...(await import('./fake-integration.ts')),
});

let root: string;
let modules: Awaited<ReturnType<typeof importModules>>;
let varlock: FakeVarlock;
let options: VarlockPluginOptions;
/** The roots of the configs that got the env. */
let applied: Array<string>;
let cacheKeys: Array<CacheKey>;
/** The variables of the shell. */
let userEnv: NodeJS.ProcessEnv;
/** The modules that the integration transformed as server code. */
let serverCode: Array<string>;
/** The value of `ENV.STAGE` for each module that the integration transformed. */
let stages: Array<unknown>;

beforeEach(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-test-run-')));
  // A run with a schema sets it.
  vi.stubEnv(TEST_ENV_MARK, undefined);
  // A second load sets the variable of an item that this varlock did not write.
  vi.stubEnv('STAGE', undefined);
  resetProcessState();
  modules = await importModules();
  // vite.config.ts imports vite-plus first.
  modules.startEnvironment();
  varlock = modules.createFakeVarlock();
  options = { ssrEntryModuleIds: [] };
  applied = [];
  cacheKeys = [];
  serverCode = [];
  stages = [];
  userEnv = {};
  warnings.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetProcessState();
  fs.rmSync(root, { recursive: true, force: true });
});

const recordCacheKey = (key: CacheKey) => void cacheKeys.push(key);

function write(file: string, text = ''): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

function varlockModules(): VarlockModules {
  return {
    integration: varlock.integration,
    userEnv: () => userEnv,
    forgetEnv() {},
    directory: '/app',
  };
}

/**
 * Start Vitest for `projects`, each with the hooks of a config that has a
 * schema. No test runs. `rootTest` has options of the root config.
 */
async function startVitest(
  projects: Array<TestProjectInlineConfiguration>,
  rootTest: Pick<NonNullable<ViteUserConfig['test']>, 'env' | 'globalSetup'> = {},
): Promise<Vitest> {
  const { main, adaptTransform } = modules.testHooks(
    varlockModules(),
    options,
    (config) => void applied.push(path.relative(root, config.root)),
  );
  const plugins: Array<Plugin> = [
    {
      ...main,
      name: 'dotenv',
      configureVitest(context: VitestPluginContext) {
        main.configureVitest({ ...context, defineCacheKeyGenerator: recordCacheKey });
      },
    },
    {
      name: 'integration',
      enforce: 'post',
      // `schema-plugins.ts` runs each hook of the integration in this way.
      transform: adaptTransform((_, id, context) =>
        modules.runWithTestEnv(() => {
          stages.push(varlock.integration.varlockLoadedEnv?.config.STAGE?.value);
          if (context?.ssr === true) {
            serverCode.push(displayRelative(id, root));
          }
        }),
      ),
    },
  ];
  for (const { root: directory } of projects) {
    fs.mkdirSync(path.join(root, directory ?? '.'), { recursive: true });
  }
  return createVitest('test', {
    root,
    config: false,
    watch: false,
    ...rootTest,
    projects: projects.map((project, index) => ({
      plugins,
      ...project,
      test: { name: `${index}`, ...project.test },
    })),
  });
}

async function run(projects: Array<TestProjectInlineConfiguration>): Promise<void> {
  const vitest = await startVitest(projects);
  await vitest.close();
}

const loadedRoots = () => varlock.loads.map((load) => path.relative(root, load.root ?? ''));

describe('the schema of a test run', () => {
  it('is the one of the projects that have one', async () => {
    write('app/.env.schema');
    await run([{ root: 'lib' }, { root: 'app' }, { root: 'app' }]);
    expect(varlock.loads).toEqual([{ root: path.join(root, 'app'), environment: 'test' }]);
    expect(options.rootDir).toBe(path.join(root, 'app'));
    expect(applied.toSorted()).toEqual(['app', 'app', 'lib']);
  });

  it('has the mode of the root config, unless no project that runs has it', async () => {
    write('app/.env.schema');
    modules.recordRootConfig({ isSchemaOff: false, schemaRoot: undefined, mode: 'test' });
    const staging = { root: 'app', mode: 'staging' };
    await run([staging, { root: 'app' }]);
    await run([staging]);
    // The mode of a project without a schema does not count.
    await run([staging, { root: 'lib' }]);
    expect(varlock.loads.map(({ environment }) => environment)).toEqual(['test', 'staging']);
  });

  it.each([
    ['app', 'env'],
    ['env', 'app'],
  ])('is the one that imports the others, for the projects %s and %s', async (...names) => {
    write('app/.env.schema', '# @import(../env/)\n# ---\n');
    write('env/.env.schema');
    await run(names.map((name) => ({ root: name })));
    expect(loadedRoots()).toEqual(['app']);
  });

  it('is an error when the one that imports the others takes only some items', async () => {
    write('app/.env.schema', '# @import(../env/, pick=[TOKEN])\n# ---\n');
    write('env/.env.schema');
    await expect(run([{ root: 'app' }, { root: 'env' }])).rejects.toThrow('different schemas');
  });

  it('replaces the one of a project that does not run', async () => {
    write('app/.env.schema');
    write('other/.env.schema');
    await run([{ root: 'other' }]);
    await run([{ root: 'app' }]);
    expect(loadedRoots()).toEqual(['other', 'app']);
    expect(options.rootDir).toBe(path.join(root, 'app'));
  });

  it('is an error when the projects that run have different ones', async () => {
    write('app/.env.schema');
    write('other/.env.schema');
    await expect(run([{ root: 'app' }, { root: 'other' }])).rejects.toThrow(
      /^The projects of this test run have different schemas: .*app\/\.env\.schema, .*other\/\.env\.schema\.[^]+`vp run -r test`/,
    );
  });

  it('is the one of the root config for projects without their own', async () => {
    write('.env.schema');
    write('app/.env.schema');
    modules.recordRootConfig({ isSchemaOff: false, schemaRoot: root, mode: 'test' });
    await run([{ root: 'lib' }]);
    expect(loadedRoots()).toEqual(['']);
    // The root config itself does not run.
    await run([{ root: 'app' }]);
    expect(loadedRoots()).toEqual(['', 'app']);
    await expect(run([{ root: 'lib' }, { root: 'app' }])).rejects.toThrow('different schemas');
    write('.env.schema', '# @import(./app/)\n# ---\n');
    await run([{ root: 'lib' }, { root: 'app' }]);
    expect(loadedRoots()).toEqual(['', 'app', '']);
    // The one that the root config has also counts for a project with its own.
    await run([{ root: 'app' }]);
    expect(loadedRoots()).toHaveLength(3);
  });

  it('leaves the process when no project that runs uses it', async () => {
    write('app/.env.schema');
    const app = await startVitest([{ root: 'app' }]);
    const lib = await startVitest([{ root: 'lib' }]);
    const { config, vite } = lib;
    const all = [...lib.projects, ...app.projects];
    await modules.unloadUnusedSchema({ config, projects: all, vite });
    expect(modules.loadedSchemaRoot()).toBe(path.join(root, 'app'));
    await modules.unloadUnusedSchema({ config, projects: lib.projects, vite });
    expect(modules.loadedSchemaRoot()).toBeUndefined();
    await Promise.all([app.close(), lib.close()]);
  });

  it('leaves the `test.env` of the projects too when none of them uses it', async () => {
    write('app/.env.schema');
    // The project that does not run loaded its schema before another config copied `process.env`.
    varlock.graph = { config: { STAGE: { value: 'app', isSensitive: true } } };
    const app = await startVitest([{ root: 'app' }]);
    const env = { ...modules.startEnvironment(), STAGE: 'app', __VARLOCK_ENV: '{}', MINE: 'on' };
    const lib = await startVitest([projectWith('lib', env), projectWith('own', { STAGE: 'app' })]);
    await modules.unloadUnusedSchema(lib);
    const [copy, own] = lib.projects.map(({ config }) => config.env);
    expect(copy).toHaveProperty('MINE', 'on');
    expect(copy).not.toHaveProperty('STAGE');
    expect(copy).not.toHaveProperty('__VARLOCK_ENV');
    expect(own).toEqual({ STAGE: 'app' });
    await Promise.all([app.close(), lib.close()]);
  });

  it('is not the one of a project with `dotenv.schema: false`', async () => {
    write('app/.env.schema');
    write('other/.env.schema');
    await run([{ root: 'other', dotenv: { schema: false } }, { root: 'app' }]);
    expect(loadedRoots()).toEqual(['app']);
  });
});

/** A test project with variables, in a directory of the same name. */
const projectWith = (name: string, env: NodeJS.ProcessEnv) => ({ root: name, test: { name, env } });

/** A result of the `loadEnv` that Vite+ exports. */
const loaded = () => modules.loadEnv('test', path.join(root, 'app'), '');

/** What varlock gets for a project with `env`, when the root config has `ofRoot`. */
const testEnvWith = async (env: TestEnvOption, ofRoot?: TestEnvOption) => {
  const { test } = defineConfig({ test: { env: ofRoot, projects: [{ test: { env } }] } });
  const { projects: [project] = [], ...rootTest } = test ?? {};
  const vitest = await startVitest([{ ...Object(project), root: 'app' }], rootTest);
  await vitest.close();
  const { STAGE, FLAG } = { STAGE: 'none', FLAG: 'none', ...varlock.loads.at(-1)?.testEnv };
  return { STAGE, FLAG };
};

describe('the variables of `test.env`', () => {
  beforeEach(() => {
    write('app/.env.schema');
    varlock.graph = { config: { STAGE: { value: 'x' }, FLAG: {}, SHARED: {} } };
  });

  it('count as variables of the shell, those of the root config for each project', async () => {
    const app = projectWith('app', { STAGE: 'app' });
    const vitest = await startVitest([app], { env: { STAGE: 'root', SHARED: 'root', TZ: 'UTC' } });
    await vitest.close();
    const testEnv = { STAGE: 'app', SHARED: 'root', TZ: 'UTC' };
    expect(varlock.loads).toEqual([{ root: path.join(root, 'app'), environment: 'test', testEnv }]);
    expect(warnings).toEqual([]);
  });

  it('have no env of another load, which a copy of `process.env` has', async () => {
    const graph = { __VARLOCK_ENV: '{}', __VARLOCK_RUN: '1', _VARLOCK_ENV_KEY: 'key' };
    const env = { ...graph, STAGE: 'app' };
    const vitest = await startVitest([projectWith('app', env), projectWith('lib', env)], { env });
    // Vitest writes these variables over those of the process in each worker.
    const configs = [vitest.config, ...vitest.projects.map(({ config }) => config)];
    expect(configs.map((config) => config.env)).toEqual(
      configs.map(() => ({ STAGE: 'app', _VARLOCK_ENV_KEY: 'key' })),
    );
    expect(varlock.loads.map((load) => load.testEnv)).toEqual([
      { STAGE: 'app', _VARLOCK_ENV_KEY: 'key' },
    ]);
    await vitest.close();
  });

  it('have no value of a parent process with `@disableProcessEnvInjection`', async () => {
    const parent = JSON.stringify({ config: { STAGE: { value: 'live' } } });
    vi.stubEnv('STAGE', 'live');
    resetProcessState();
    modules.recordParentValues(
      (name) => (name === '__VARLOCK_ENV' ? parent : undefined),
      () => '',
    );
    // varlock then writes no value over those of `test.env` in a worker.
    varlock.graph = { ...varlock.graph, settings: { disableProcessEnvInjection: true } };
    const env = { ...modules.startEnvironment(), STAGE: 'live', SHARED: 'on' };
    const vitest = await startVitest([projectWith('app', env)], { env });
    const configs = [vitest.config, ...vitest.projects.map(({ config }) => config)];
    for (const config of configs) {
      expect(config.env).toMatchObject({ SHARED: 'on' });
      expect(config.env).not.toHaveProperty('STAGE');
    }
    await vitest.close();
  });

  it('have no value of a schema that the run does not load', async () => {
    // The config of another project loaded its schema first.
    const other = { config: { STAGE: { value: 'app' }, OTHER: { value: 'on' } } };
    modules.recordAppliedGraph(other, 'test');
    const values = { STAGE: 'app', OTHER: 'on', __VARLOCK_ENV: '{}' };
    const env = { ...modules.startEnvironment(), ...values, MINE: 'on' };
    const vitest = await startVitest([
      projectWith('app', env),
      projectWith('lib', env),
      { ...projectWith('off', env), dotenv: { schema: false } },
      projectWith('own', { OTHER: 'on' }),
    ]);
    const names = [...Object.keys(values), 'MINE'];
    const left = vitest.projects.map(({ config }) =>
      names.filter((name) => config.env?.[name] !== undefined),
    );
    expect(left).toEqual([['MINE'], ['MINE'], ['MINE'], ['OTHER']]);
    await vitest.close();
  });

  it('can be a condition that is not true', async () => {
    // A config in JavaScript can have `env: isCi && { STAGE: 'ci' }`.
    const { env }: Pick<Vitest['config'], 'env'> = JSON.parse('{ "env": false }');
    const vitest = await startVitest([{ root: 'app', test: { env } }], { env });
    expect(loadedRoots()).toEqual(['app']);
    await vitest.close();
  });

  it('stay as they are when the project has the same text in its own env file', async () => {
    modules.recordAppliedGraph({ config: { STAGE: { value: 'app' } } }, 'test');
    write('lib/.env.test', 'STAGE=app\nFLAG=lib\n');
    // A `loadEnv` gets the value of the other schema when `process.env` has it.
    const env = { ...modules.startEnvironment(), STAGE: 'app', FLAG: 'lib' };
    const projects = [projectWith('lib', env), projectWith('other', env)];
    const vitest = await startVitest([{ root: 'app' }, ...projects]);
    const [, lib, other] = vitest.projects.map(({ config }) => config);
    expect(lib.env).toMatchObject({ STAGE: 'app', FLAG: 'lib' });
    expect(other.env).not.toHaveProperty('STAGE');
    await vitest.close();
    // The same when no project uses the schema.
    const alone = await startVitest(projects);
    const all = [...alone.projects, ...vitest.projects.slice(0, 1)];
    await modules.unloadUnusedSchema({ config: alone.config, projects: all, vite: alone.vite });
    expect(alone.projects[0].config.env).toMatchObject({ STAGE: 'app', FLAG: 'lib' });
    await alone.close();
  });

  it('get the text of the own env file in place of the one of another load', async () => {
    modules.recordAppliedGraph({ config: { STAGE: { value: 'app' } } }, 'test');
    write('lib/.env.test', 'STAGE=lib\nFLAG=lib\n');
    varlock.injectsEnv = true;
    vi.stubEnv('STAGE', 'app');
    const env = loadEnv('test', path.join(root, 'lib'), '');
    expect(env).toMatchObject({ STAGE: 'app', FLAG: 'lib' });
    const vitest = await startVitest([{ root: 'app' }, projectWith('lib', env)]);
    expect(vitest.projects[1].config.env).toMatchObject({ STAGE: 'lib', FLAG: 'lib' });
    await vitest.close();
  });

  it('of the root config stay for a project without a schema', async () => {
    modules.recordAppliedGraph({ config: { STAGE: { value: 'test' } } }, 'test');
    write('.env.test', 'STAGE=test\n');
    const env = { ...modules.startEnvironment(), STAGE: 'test' };
    const legacy = { root: 'legacy', dotenv: { schema: false } };
    const live = projectWith('live', process.env);
    const app = projectWith('app', { STAGE: 'app' });
    const vitest = await startVitest([app, legacy, { ...live, dotenv: { schema: false } }], {
      env,
    });
    const [, ofLegacy, ofLive] = vitest.projects.map(({ config }) => config.env);
    // The project with the schema sets another value, which `process.env` then has.
    expect(vitest.config.env).not.toHaveProperty('STAGE');
    expect(ofLegacy).toHaveProperty('STAGE', 'test');
    expect(ofLive).not.toHaveProperty('STAGE', 'test');
    await vitest.close();
  });

  it('of the root config do not reach a browser test of a project without a schema', async () => {
    const vitest = await startVitest(
      [{ root: 'app' }, { root: 'web', dotenv: { schema: false } }],
      {
        env: { STAGE: 'root', LOCALE: 'en' },
      },
    );
    const web = vitest.projects[1];
    expect(web.config.env).toEqual({ STAGE: 'root', LOCALE: 'en' });
    // For a browser, Vitest sends only the variables of the project.
    vi.spyOn(web, 'isBrowserEnabled').mockReturnValue(true);
    web.config.env = { LOCALE: 'fr' };
    modules.finishTestEnv(vitest);
    expect(web.config.env).toEqual({ LOCALE: 'fr' });
    await vitest.close();
  });

  it('keep no copy of the root schema next to another variable of the root config', async () => {
    modules.recordAppliedGraph({ config: { STAGE: { value: 'test' } } }, 'test');
    write('.env.test', 'STAGE=test\n');
    const copy = projectWith('web', { ...modules.startEnvironment(), STAGE: 'test' });
    const projects = [{ root: 'app' }, { ...copy, dotenv: { schema: false } }];
    const vitest = await startVitest(projects, { env: { LOCALE: 'en' } });
    const { env } = vitest.projects[1].config;
    expect(env).toHaveProperty('LOCALE', 'en');
    expect(env).not.toHaveProperty('STAGE');
    await vitest.close();
  });

  it('give a browser test no secret of a parent process', async () => {
    const parent = { TOKEN: { value: 'secret', isSensitive: true }, HOST: { value: 'dev.test' } };
    vi.stubEnv('TOKEN', 'secret');
    vi.stubEnv('HOST', 'dev.test');
    resetProcessState();
    modules.recordParentValues(
      (name) => (name === '__VARLOCK_ENV' ? JSON.stringify({ config: parent }) : undefined),
      () => '',
    );
    const vitest = await startVitest([{ root: 'app' }]);
    const [project] = vitest.projects;
    const finish = () => {
      project.config.env = { ...modules.startEnvironment(), TOKEN: 'secret', HOST: 'dev.test' };
      const define = {
        'import.meta.env.TOKEN': '"secret"',
        'import.meta.env.HOST': '"dev.test"',
      };
      Object.assign(project.vite.config, { define });
      modules.finishTestEnv(vitest, vitest.projects, varlock.graph);
      return define;
    };
    finish();
    // The code of a Node.js test can read the variables of the shell.
    expect(project.config.env).toHaveProperty('TOKEN', 'secret');
    vi.spyOn(project, 'isBrowserEnabled').mockReturnValue(true);
    expect(finish()).toEqual({ 'import.meta.env.HOST': '"dev.test"' });
    expect(project.config.env).toHaveProperty('HOST', 'dev.test');
    expect(project.config.env).not.toHaveProperty('TOKEN');
    await vitest.close();
  });

  it('give `process.env` the copied values with `@disableProcessEnvInjection`', async () => {
    write('app/.env.test', 'STAGE=x\n');
    const config = { STAGE: { value: 'x' }, FLAG: {} };
    varlock.graph = { config, settings: { disableProcessEnvInjection: true } };
    const { test } = defineConfig({ test: { env: loaded() } });
    const vitest = await startVitest([{ root: 'app', test }]);
    // varlock writes nothing in a worker, which starts with the variables of this process.
    expect(vitest.projects[0].config.env).not.toHaveProperty('STAGE');
    expect(process.env.STAGE).toBe('x');
    await vitest.close();
  });

  it('give a browser test the values of its own load', async () => {
    const other = { STAGE: { value: 'dev' }, FLAG: { value: 'dev' } };
    modules.recordAppliedGraph({ config: other }, 'test');
    const vitest = await startVitest([{ root: 'app' }]);
    const [project] = vitest.projects;
    vi.spyOn(project, 'isBrowserEnabled').mockReturnValue(true);
    /** The `define` of the project after the final load, or without a load of its own. */
    const finalDefine = (graph?: LoadedEnvGraph) => {
      const env = { ...modules.startEnvironment(), STAGE: 'dev', FLAG: 'dev', MINE: 'on' };
      project.config.env = { ...env, __VARLOCK_ENV: '{}' };
      // The browser plugin of Vitest adds an entry for each variable.
      const define = {
        'import.meta.env.STAGE': '"dev"',
        'import.meta.env.FLAG': '"dev"',
        'import.meta.env.MINE': '"on"',
        'import.meta.env.__VARLOCK_ENV': '"{}"',
      };
      Object.assign(project.vite.config, { define });
      modules.finishTestEnv(vitest, graph && vitest.projects, graph);
      return define;
    };
    const mine = { 'import.meta.env.MINE': '"on"' };
    const graph = { config: { STAGE: { value: 'app' }, FLAG: {} } };
    expect(finalDefine(graph)).toEqual({ ...mine, 'import.meta.env.STAGE': '"app"' });
    // Vite writes each entry into the client code.
    const secret = { config: { STAGE: { value: 'app', isSensitive: true }, FLAG: {} } };
    expect(finalDefine(secret)).toEqual(mine);
    expect(finalDefine()).toEqual(mine);
    await vitest.close();
  });

  it('can be `process.env` itself', async () => {
    vi.stubEnv('__VARLOCK_ENV', '{}');
    const vitest = await startVitest([{ root: 'app', test: { env: process.env } }]);
    vi.stubEnv('SHARED', 'global setup');
    expect(vitest.projects.map(({ config }) => config.env?.SHARED)).toEqual(['global setup']);
    expect(process.env).toHaveProperty('__VARLOCK_ENV');
    await vitest.close();
  });

  it('win over the shell also when an env file has the same text', async () => {
    write('app/.env.test', 'STAGE=test\nFLAG=exec("get-flag")\n');
    userEnv = { STAGE: 'live', FLAG: 'live', SHARED: 'live' };
    const app = projectWith('app', { STAGE: 'test', FLAG: 'exec("get-flag")', SHARED: undefined });
    await run([app]);
    const testEnv = { STAGE: undefined, FLAG: undefined, SHARED: undefined };
    expect(varlock.loads.map((load) => load.testEnv)).toStrictEqual([testEnv]);
    expect(warnings).toEqual([]);
    await run([app, { root: 'app', test: { name: 'without' } }]);
    expect(warnings).toEqual([
      expect.stringContaining('have the same STAGE, FLAG, SHARED in `test.env`'),
    ]);
  });

  it('come from `loadEnv` only in the config that has its result', async () => {
    write('app/.env.test', 'STAGE=test\nFLAG=\n');
    const set = { STAGE: 'test', FLAG: '' };
    // varlock reads the text in the file, and not in the shell.
    const own = { STAGE: undefined, FLAG: '' };
    const none = { STAGE: 'none', FLAG: 'none' };
    expect(await testEnvWith(set)).toStrictEqual(own);
    expect(await testEnvWith(loaded())).toStrictEqual(none);
    expect(await testEnvWith(set, loaded())).toStrictEqual(own);
    expect(await testEnvWith(loaded(), set)).toStrictEqual(none);
    expect(await testEnvWith({}, loaded())).toStrictEqual(none);
    // A copy of `process.env` in the project does not hide what the root config sets.
    vi.stubEnv('STAGE', 'test');
    expect(await testEnvWith({ ...process.env }, set)).toStrictEqual(own);
  });

  it('come from the first project when the projects do not agree, with a warning', async () => {
    const lib = projectWith('lib', { STAGE: 'lib', FLAG: 'lib' });
    const first = projectWith('app', { STAGE: 'first', SHARED: 'on', TZ: 'UTC' });
    const second = { ...first, test: { name: 'second', env: { ...lib.test.env, SHARED: 'on' } } };
    const vitest = await startVitest([lib, first, second]);
    await vitest.close();
    const testEnv = { STAGE: 'first', FLAG: 'lib', SHARED: 'on', TZ: 'UTC' };
    // The project without a schema gets its own ones from Vitest.
    expect(varlock.loads.map((load) => load.testEnv)).toEqual([testEnv]);
    expect(warnings).toEqual([
      'Not all test projects have the same STAGE, FLAG in `test.env`. A test run has one env, so each test gets the value of the first project that sets it. To test a project with its own values, run it alone: `vp test --project <name>`.',
    ]);
  });
});

describe('a text of an env file in `test.env`', () => {
  it('is one that varlock reads in the file', async () => {
    write('app/.env.schema');
    write('app/.env.test', 'STAGE=exec("get-stage")\nFLAG=on\n');
    vi.stubEnv('SHARED', 'shell');
    userEnv = { SHARED: 'shell' };
    varlock.graph = { config: { STAGE: { value: 'x' }, FLAG: {}, SHARED: {} } };
    const { FLAG, SHARED, STAGE } = loadEnv('test', path.join(root, 'app'), '');
    const vitest = await startVitest([
      projectWith('app', { FLAG, SHARED, STAGE }),
      { root: 'app', test: { name: 'without' } },
    ]);
    await vitest.close();
    // The other project gets the same value of the file.
    expect(varlock.loads.map((load) => load.testEnv)).toStrictEqual([
      { FLAG: undefined, SHARED: 'shell' },
    ]);
    expect(warnings).toEqual([]);
  });

  it.each<[string, string, Record<string, string>, boolean]>([
    ['the file of the root', 'root', { 'app/.env.test': 'STAGE=root' }, false],
    ['the file of an import', 'shared', { 'app/.env.test': 'STAGE=root' }, true],
    ['the file of an import', 'shared', {}, false],
    ['the file of an earlier import', 'shared', { 'app/later/.env.test': 'STAGE=later' }, true],
    ['a file below a value of the schema', 'shared', { 'app/.env.schema': 'STAGE=schema' }, true],
  ])('compares %s with the value that varlock gives', async (_, stage, files, isDifferent) => {
    const header = '# @import(./shared/)\n# @import(./later/)\n# ---\n';
    write('app/.env.schema', `${header}STAGE=\n`);
    write('app/shared/.env.test', 'STAGE=shared\n');
    write('app/later/.env.schema', 'STAGE=\n');
    for (const [file, text] of Object.entries(files)) {
      write(file, file.endsWith('.schema') ? `${header}${text}\n` : `${text}\n`);
    }
    varlock.graph = { config: { STAGE: { value: stage } } };
    await run([projectWith('app', { STAGE: stage }), { root: 'app', test: { name: 'without' } }]);
    const isAboutStage = warnings.map((text) => text.includes('have the same STAGE in `test.env`'));
    expect(isAboutStage).toEqual(isDifferent ? [true] : []);
  });

  it('compares it with the file of the environment that `@currentEnv` selects', async () => {
    write('app/.env.schema');
    write('app/.env.test', 'STAGE=test\n');
    write('app/.env.staging', 'STAGE=staging\n');
    varlock.graph = {
      config: { APP_ENV: { value: 'staging' }, STAGE: { value: 'test' } },
      basePath: path.join(root, 'app'),
      sources: [{ path: '.env.schema' }, { path: '.env.staging' }],
      absentSourcePaths: ['.env.staging.local'],
    };
    await run([projectWith('app', { STAGE: 'test' }), { root: 'app', test: { name: 'without' } }]);
    expect(warnings).toEqual([expect.stringContaining('have the same STAGE in `test.env`')]);
    // The first load takes the file of the mode. varlock does not read that one.
    expect(varlock.loads.map((load) => load.testEnv)).toStrictEqual([
      { STAGE: undefined },
      { STAGE: 'test' },
    ]);
    // Then the environment is known.
    await run([projectWith('app', { STAGE: 'staging' })]);
    expect(varlock.loads.at(-1)?.testEnv).toStrictEqual({ STAGE: undefined });
  });

  it('compares it also for an environment whose name Vite refuses', async () => {
    write('app/.env.schema');
    write('app/.env.local', 'STAGE=local\n');
    varlock.graph = {
      config: { APP_ENV: { value: 'local' }, STAGE: { value: 'local' } },
      basePath: path.join(root, 'app'),
      sources: [{ path: '.env.schema' }, { path: '.env.local' }],
      absentSourcePaths: ['.env.local.local'],
    };
    const without = { root: 'app', test: { name: 'without' } };
    await run([projectWith('app', { STAGE: 'local' }), without]);
    expect(warnings).toEqual([]);
    await run([projectWith('app', { STAGE: 'other' }), without]);
    expect(warnings).toEqual([expect.stringContaining('have the same STAGE in `test.env`')]);
  });

  it('gives the empty text to the tests of each project, with a warning', async () => {
    write('app/.env.schema');
    write('app/.env.test', 'FLAG=\n');
    varlock.graph = { config: { FLAG: { value: '' } } };
    await run([projectWith('app', { FLAG: '' }), { root: 'app', test: { name: 'without' } }]);
    expect(varlock.loads.map((load) => load.testEnv)).toEqual([{ FLAG: '' }]);
    expect(warnings).toEqual([expect.stringContaining('have the same FLAG in `test.env`')]);
  });
});

/** The global setups of the root config, which Vitest runs last. */
const setupsOfRoot = (vitest: Vitest) =>
  [vitest.getRootProject().config.globalSetup].flat().map((file) => path.basename(file));

/** The end of the global setups: Vitest loads the added file with its own module runner. */
async function endSetups(): Promise<void> {
  vi.resetModules();
  const addedFile = await import('../test-env-setup.ts');
  addedFile.default();
}

/** What `build()` in a global setup does. */
function buildInSetup(): void {
  const options = { mode: 'production', isBuild: true };
  modules.loadSchema(varlockModules(), path.join(root, 'app'), options);
  vi.stubEnv(BUILD_PHASE, 'build');
}
const stageAndPhase = () => ({ stage: process.env.STAGE, phase: process.env[BUILD_PHASE] });

/** The graph from which the test workers get their env. */
const graphForWorkers = () => process.env['__VARLOCK_ENV'];

describe('the env of a test run', () => {
  beforeEach(() => {
    write('app/.env.schema');
    write('app/a.test.ts');
    write('setup.ts');
    varlock.injectsEnv = true;
    varlock.graphs = {
      test: { config: { STAGE: { value: 'test' } } },
      production: { config: { STAGE: { value: 'production' } } },
    };
    vi.stubEnv('STAGE', undefined);
    vi.stubEnv(BUILD_PHASE, undefined);
  });

  it('has a mark for the workers, which can have the one of `varlock run` without it', async () => {
    const lib = await startVitest([{ root: 'lib', plugins: [] }]);
    await lib.close();
    expect(process.env).not.toHaveProperty(TEST_ENV_MARK);
    const app = await startVitest([{ root: 'app', mode: 'staging' }]);
    await app.close();
    expect(process.env[TEST_ENV_MARK]).toBe('staging');
  });

  const ofProject = { globalSetup: [path.join('..', 'setup.ts')] };
  it.each([
    ['a project', { root: 'app', test: ofProject }, []],
    ['a project without a schema', { root: 'lib', plugins: [], test: ofProject }, []],
    ['the root config', { root: 'app' }, ['setup.ts']],
  ])('comes back after the global setup of %s', async (_, project, ofRoot) => {
    const vitest = await startVitest([project, { root: 'app' }], { globalSetup: ofRoot });
    expect(setupsOfRoot(vitest)).toEqual([...ofRoot, 'test-env-setup.js']);
    buildInSetup();
    expect(stageAndPhase()).toEqual({ stage: 'production', phase: 'build' });
    // Then Vitest starts the workers.
    await endSetups();
    expect(stageAndPhase()).toEqual({ stage: 'test' });
    expect(varlock.loads).toHaveLength(2);
    await vitest.close();
  });

  it.each([
    ['', ['test', 'test']],
    [' and calls `build()`', ['test', 'production', 'test']],
  ])('has the variables that a global setup sets%s', async (name, environments) => {
    write('app/.env.test', 'KEY=exec("get-key")\n');
    const config = { STAGE: { value: 'test' }, KEY: { value: 'k' }, MODE: { value: 'test' } };
    varlock.graphs.test = { config };
    const vitest = await startVitest([{ root: 'app' }]);
    // varlock writes the values.
    for (const [key, { value }] of Object.entries(config)) {
      vi.stubEnv(key, value);
    }
    // For example the address of a container, and the text of an env file.
    vi.stubEnv('STAGE', 'container');
    vi.stubEnv('KEY', 'exec("get-key")');
    varlock.graphs.test = { config: { ...config, STAGE: { value: 'container' } } };
    if (name !== '') {
      buildInSetup();
    }
    await endSetups();
    expect(varlock.loads.map(({ environment }) => environment)).toEqual(environments);
    expect(varlock.loads.at(-1)?.variables).toEqual({ STAGE: 'container' });
    expect(process.env).toMatchObject({ STAGE: 'container', KEY: 'k' });
    // The next modules of the run have it too.
    buildInSetup();
    const { ssr } = vitest.projects[0].vite.environments;
    await ssr.transformRequest(path.join(root, 'app/a.test.ts'));
    expect(stages).toEqual(['container']);
    await vitest.close();
  });

  it('has the last value that a global setup sets between two builds', async () => {
    const vitest = await startVitest([{ root: 'app' }], { globalSetup: ['setup.ts'] });
    for (const value of ['one', 'two']) {
      vi.stubEnv('STAGE', value);
      varlock.graphs = {
        production: { config: { STAGE: { value } } },
        test: { config: { STAGE: { value } } },
      };
      buildInSetup();
      modules.ensureTestEnv();
      expect(varlock.loads.at(-1)?.variables).toEqual({ STAGE: value });
      expect(stageAndPhase()).toEqual({ stage: value });
    }
    const { length } = varlock.loads;
    await endSetups();
    expect(varlock.loads).toHaveLength(length);
    await vitest.close();
  });

  it('comes back after a command with an invalid env', async () => {
    const vitest = await startVitest([{ root: 'app' }], { globalSetup: ['setup.ts'] });
    varlock.error = 'invalid';
    buildInSetup();
    varlock.error = undefined;
    expect(graphForWorkers()).toBe(JSON.stringify(varlock.graphs.production));
    const { ssr } = vitest.projects[0].vite.environments;
    await ssr.transformRequest(path.join(root, 'app/a.test.ts'));
    await endSetups();
    expect(graphForWorkers()).toBe(JSON.stringify(varlock.graphs.test));
    expect(varlock.loads).toHaveLength(2);
    await vitest.close();
  });

  it('stays as a global setup leaves it while Vitest transforms a module', async () => {
    const vitest = await startVitest([{ root: 'app' }], { globalSetup: ['setup.ts'] });
    // The setup starts a container, and then builds the app with its address.
    vi.stubEnv('STAGE', 'container');
    const container = { config: { STAGE: { value: 'container' } } };
    varlock.graphs = { production: container, test: container };
    buildInSetup();
    const before = { ...process.env };
    const { ssr } = vitest.projects[0].vite.environments;
    await ssr.transformRequest(path.join(root, 'app/a.test.ts'));
    const key = cacheKeys[0]({ environment: ssr, id: '/main.ts', sourceCode: 'ENV.STAGE' });
    expect({ ...process.env }).toEqual(before);
    expect(stages).toEqual(['test']);
    expect(key).toBe('[["STAGE","test"]]');
    // The build ends, and the setup goes on.
    modules.ensureTestEnv();
    expect(stageAndPhase()).toEqual({ stage: 'container' });
    vi.stubEnv('STAGE', 'other container');
    await endSetups();
    expect(varlock.loads.at(-1)).toMatchObject({
      environment: 'test',
      variables: { STAGE: 'other container' },
    });
    await vitest.close();
  });

  it('keeps a variable that its config sets, unless a global setup changes it', async () => {
    vi.stubEnv('STAGE', 'by the config');
    varlock.graphs.test = { config: { STAGE: { value: 'by the config' } } };
    // varlock copies the variables after the config set it.
    userEnv = { STAGE: 'by the config' };
    const vitest = await startVitest([{ root: 'app' }], { globalSetup: ['setup.ts'] });
    vi.stubEnv('STAGE', 'by the config of a build');
    varlock.graphs.production = { config: { STAGE: { value: 'by the config of a build' } } };
    buildInSetup();
    modules.ensureTestEnv();
    expect(stageAndPhase()).toEqual({ stage: 'by the config' });
    expect(varlock.loads).toHaveLength(2);
    vi.stubEnv('STAGE', 'by the setup');
    await endSetups();
    expect(varlock.loads.at(-1)?.variables).toEqual({ STAGE: 'by the setup' });
    await vitest.close();
  });

  it.each([
    ['turns the value of an item off', { value: 'of the shell' }, [{ STAGE: '' }]],
    ['is a copy of an env file for an item without a value', {}, []],
  ])('gets the empty text of a global setup, which %s', async (_, item, expected) => {
    // A placeholder in Git, for the names that a developer has to set.
    write('app/.env', 'STAGE=\n');
    varlock.graphs.test = { config: { STAGE: item } };
    const vitest = await startVitest([{ root: 'app' }], { globalSetup: ['setup.ts'] });
    vi.stubEnv('STAGE', '');
    varlock.graphs.test = { config: { STAGE: {} } };
    await endSetups();
    expect(varlock.loads.slice(1).map(({ variables }) => variables)).toEqual(expected);
    await vitest.close();
  });

  it('has its value after a build whose plugin copies an empty text', async () => {
    write('app/.env', 'STAGE=\n');
    varlock.graphs.production = { basePath: path.join(root, 'app'), config: { STAGE: {} } };
    const vitest = await startVitest([{ root: 'app' }], { globalSetup: ['setup.ts'] });
    buildInSetup();
    vi.stubEnv('STAGE', loadEnv('production', path.join(root, 'app'), '').STAGE);
    expect(process.env.STAGE).toBe('');
    await endSetups();
    expect(stageAndPhase()).toEqual({ stage: 'test' });
    expect(varlock.loads).toHaveLength(2);
    await vitest.close();
  });

  it('keeps a copy of its value when a global setup sets another variable', async () => {
    const config = { STAGE: { value: 'test' }, TOKEN: { value: 'token' } };
    const settings = { disableProcessEnvInjection: true };
    varlock.graphs.test = { config, settings };
    vi.stubEnv('TOKEN', undefined);
    const vitest = await startVitest([{ root: 'app' }], { globalSetup: ['setup.ts'] });
    // As in `process.env.TOKEN = ENV.TOKEN`.
    vi.stubEnv('TOKEN', 'token');
    vi.stubEnv('STAGE', 'by the setup');
    buildInSetup();
    expect(process.env).not.toHaveProperty('TOKEN');
    varlock.graphs.test = { config: { ...config, STAGE: { value: 'by the setup' } }, settings };
    await endSetups();
    expect(process.env).toMatchObject({ STAGE: 'by the setup', TOKEN: 'token' });
    expect(varlock.loads.at(-1)?.variables).toEqual({ STAGE: 'by the setup' });
    await vitest.close();
  });

  it('stops for an invalid variable of a global setup', async () => {
    const vitest = await startVitest([{ root: 'app' }]);
    vi.stubEnv('STAGE', 'invalid');
    varlock.error = 'STAGE is invalid';
    await expect(endSetups()).rejects.toThrow('A global setup sets STAGE');
    await vitest.close();
  });

  it('needs no global setup when the run has none', async () => {
    const vitest = await startVitest([{ root: 'app' }]);
    await vitest.close();
    expect(setupsOfRoot(vitest)).toEqual([]);
  });
});

describe('the modules of a test run', () => {
  it('make every test file and setup file set up `ENV`', async () => {
    const files = ['a.test.ts', 'main.ts', 'b.test.ts', 'setup.ts'];
    for (const file of ['.env.schema', ...files]) {
      write(path.join('app', file));
    }
    const vitest = await startVitest([{ root: 'app', test: { setupFiles: ['./setup.ts'] } }]);
    const { ssr } = vitest.projects[0].vite.environments;
    const ids = files.map((file) => normalizePath(path.join(root, 'app', file)));
    for (const id of [...ids, `${ids[0]}?v=1`]) {
      await ssr.transformRequest(id);
      ssr.moduleGraph.invalidateAll();
      await ssr.transformRequest(id);
    }
    await vitest.close();
    const [a, , b, setup] = ids;
    expect(options.ssrEntryModuleIds).toEqual([a, b, setup, `${a}?v=1`]);
  });

  it.each([
    ['as server code for a test with a DOM library', false, ['app/a.test.ts']],
    ['as client code for a test in a browser', true, []],
  ])('are transformed %s', async (_, isBrowser, expected) => {
    for (const file of ['.env.schema', 'a.test.ts', 'main.ts']) {
      write(path.join('app', file));
    }
    const vitest = await startVitest([{ root: 'app' }]);
    vi.spyOn(vitest.projects[0], 'isBrowserEnabled').mockReturnValue(isBrowser);
    // Vitest uses this environment for both.
    const { client } = vitest.projects[0].vite.environments;
    await client.transformRequest(path.join(root, 'app/a.test.ts'));
    await client.transformRequest(path.join(root, 'app/main.ts'));
    await vitest.close();
    expect(serverCode).toEqual(expected);
  });

  it('cause no warning about an option of Vite that Vite+ uses', async () => {
    write('app/.env.schema');
    write('app/a.test.ts');
    const vitest = await startVitest([{ root: 'app', future: 'warn' }]);
    const { config, environments } = vitest.projects[0].vite;
    const warn = vi.spyOn(config.logger, 'warnOnce').mockReturnValue();
    await environments.ssr.transformRequest(path.join(root, 'app/a.test.ts'));
    await vitest.close();
    expect(serverCode).toEqual(['app/a.test.ts']);
    expect(warn.mock.calls.filter(([message]) => message.includes('"integration"'))).toEqual([]);
  });

  it('have the public values of `ENV` in their cache key', async () => {
    write('app/.env.schema');
    const vitest = await startVitest([{ root: 'app' }]);
    const { ssr } = vitest.projects[0].vite.environments;
    await vitest.close();
    const keyFor = (sourceCode: string) =>
      cacheKeys[0]({ environment: ssr, id: '/main.ts', sourceCode });
    varlock.integration.varlockLoadedEnv = {
      config: {
        API_URL: { value: 'https://api' },
        TOKEN: { value: 'secret', isSensitive: true },
        PORT: { value: 1, isDynamic: true },
      },
    };
    expect(keyFor('export const a = 1;')).toBeUndefined();
    expect(keyFor('fetch(ENV.API_URL)')).toBe('[["API_URL","https://api"]]');
    varlock.integration.varlockLoadedEnv = { config: { API_URL: { value: 'https://new' } } };
    expect(keyFor('fetch(ENV.API_URL)')).toBe('[["API_URL","https://new"]]');
  });
});

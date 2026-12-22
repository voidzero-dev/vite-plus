import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Plugin } from 'vite';
import { normalizePath } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TestProjectInlineConfiguration } from 'vitest/config';
import type { Vitest, VitestPluginContext } from 'vitest/node';
import { createVitest } from 'vitest/node';

import { displayRelative } from '../../utils/path.ts';
import type { VarlockPluginOptions } from '../integration.ts';
import type { FakeVarlock } from './fake-integration.ts';
import { resetProcessState } from './fake-integration.ts';

type CacheKey = Parameters<VitestPluginContext['defineCacheKeyGenerator']>[0];

const importModules = async () => ({
  ...(await import('../own-env.ts')),
  ...(await import('../process-schema.ts')),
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
/** The modules that the integration transformed as server code. */
let serverCode: Array<string>;

beforeEach(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-test-run-')));
  // The modules keep the last load of the process.
  vi.resetModules();
  resetProcessState();
  modules = await importModules();
  varlock = modules.createFakeVarlock();
  options = { ssrEntryModuleIds: [] };
  applied = [];
  cacheKeys = [];
  serverCode = [];
});

afterEach(() => {
  resetProcessState();
  fs.rmSync(root, { recursive: true, force: true });
});

const recordCacheKey = (key: CacheKey) => void cacheKeys.push(key);

function write(file: string, text = ''): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

/**
 * Start Vitest for `projects`, each with the hooks of a config that has a
 * schema. No test runs.
 */
async function startVitest(projects: Array<TestProjectInlineConfiguration>): Promise<Vitest> {
  const { main, adaptTransform } = modules.testHooks(
    { integration: varlock.integration, userEnv: () => ({}), directory: '/app' },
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
      transform: adaptTransform((_, id, context) => {
        if (context?.ssr === true) {
          serverCode.push(displayRelative(id, root));
        }
      }),
    },
  ];
  for (const { root: directory } of projects) {
    fs.mkdirSync(path.join(root, directory ?? '.'), { recursive: true });
  }
  return createVitest('test', {
    root,
    config: false,
    watch: false,
    projects: projects.map((project, index) => ({
      ...project,
      plugins,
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
    await Promise.all([app.close(), lib.close()]);
    modules.unloadUnusedSchema([...lib.projects, ...app.projects]);
    expect(modules.loadedSchemaRoot()).toBe(path.join(root, 'app'));
    modules.unloadUnusedSchema(lib.projects);
    expect(modules.loadedSchemaRoot()).toBeUndefined();
  });

  it('is not the one of a project with `dotenv.schema: false`', async () => {
    write('app/.env.schema');
    write('other/.env.schema');
    await run([{ root: 'other', dotenv: { schema: false } }, { root: 'app' }]);
    expect(loadedRoots()).toEqual(['app']);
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

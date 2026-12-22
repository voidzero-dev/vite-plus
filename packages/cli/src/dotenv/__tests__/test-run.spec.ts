import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TestProjectInlineConfiguration } from 'vitest/config';
import type { Vitest, VitestPluginContext } from 'vitest/node';
import { createVitest } from 'vitest/node';

import type { VarlockPluginOptions } from '../integration.ts';
import type { FakeVarlock } from './fake-integration.ts';
import { resetProcessState } from './fake-integration.ts';

type CacheKey = Parameters<VitestPluginContext['defineCacheKeyGenerator']>[0];

const importModules = async () => ({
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

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-test-run-')));
  // The modules keep the last load of the process.
  vi.resetModules();
  resetProcessState();
  modules = await importModules();
  varlock = modules.createFakeVarlock();
  options = { ssrEntryModuleIds: [] };
  applied = [];
  cacheKeys = [];
});

afterEach(() => {
  resetProcessState();
  fs.rmSync(root, { recursive: true, force: true });
});

const recordCacheKey = (key: CacheKey) => void cacheKeys.push(key);

function write(file: string): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, '');
}

/**
 * Start Vitest for `projects`, each with the hooks of a config that has a
 * schema. No test runs.
 */
async function startVitest(projects: Array<TestProjectInlineConfiguration>): Promise<Vitest> {
  const hooks = modules.testHooks(
    { integration: varlock.integration, userEnv: () => ({}) },
    options,
    (config) => void applied.push(path.relative(root, config.root)),
  );
  const plugin = {
    ...hooks,
    name: 'dotenv',
    configureVitest(context: VitestPluginContext) {
      hooks.configureVitest({ ...context, defineCacheKeyGenerator: recordCacheKey });
    },
  };
  for (const { root: directory } of projects) {
    fs.mkdirSync(path.join(root, directory ?? '.'), { recursive: true });
  }
  return createVitest('test', {
    root,
    config: false,
    watch: false,
    projects: projects.map((project, index) => ({
      ...project,
      plugins: [plugin],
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
  it('is the one of the first project with a schema, for its mode', async () => {
    write('app/.env.schema');
    await run([{ root: 'lib' }, { root: 'app', mode: 'staging' }, { root: 'app' }]);
    expect(varlock.loads).toEqual([{ root: path.join(root, 'app'), environment: 'staging' }]);
    expect(options.rootDir).toBe(path.join(root, 'app'));
    expect(applied.toSorted()).toEqual(['app', 'app', 'lib']);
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
    modules.recordRootConfig({ isSchemaOff: false, schemaRoot: root });
    await run([{ root: 'lib' }]);
    expect(loadedRoots()).toEqual(['']);
    // The root config itself does not run.
    await run([{ root: 'app' }]);
    expect(loadedRoots()).toEqual(['', 'app']);
    await expect(run([{ root: 'lib' }, { root: 'app' }])).rejects.toThrow('different schemas');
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
    const ids = files.map((file) => path.join(root, 'app', file));
    for (const id of [...ids, `${ids[0]}?v=1`]) {
      await ssr.transformRequest(id);
      ssr.moduleGraph.invalidateAll();
      await ssr.transformRequest(id);
    }
    await vitest.close();
    const [a, , b, setup] = ids;
    expect(options.ssrEntryModuleIds).toEqual([a, b, setup, `${a}?v=1`]);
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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ConfigEnv, InlineConfig, Plugin, UserConfig } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TEST_ENV_MARK } from '../integration.ts';
import {
  allowOtherSchema,
  claimResolution,
  configRoot,
  directoryToLoad,
  flattenPlugins,
  includesSchema,
  isSchemaLoaded,
  ownSchemaRoot,
  recordLoadedSchema,
  recordRootConfig,
} from '../process-schema.ts';
import { createFakeVarlock, resetProcessState } from './fake-integration.ts';
import { resolveTestConfig } from './test-config.ts';

const varlock = {
  integration: createFakeVarlock().integration,
  userEnv: () => ({}),
  forgetEnv() {},
  directory: '/app',
};

let root: string;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-process-')));
  resetProcessState();
});

afterEach(() => {
  resetProcessState();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A directory below `root` with a `.env.schema`, whose header has `decorators`. */
function withSchema(name: string, decorators = ''): string {
  const directory = path.join(root, name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, '.env.schema'), decorators && `# ${decorators}\n# ---\n`);
  return directory;
}

/** A directory below `root` whose `package.json` has a `varlock.loadPath`. */
function withLoadPath(name: string, loadPath: string): string {
  const directory = path.join(root, name);
  fs.mkdirSync(directory, { recursive: true });
  const manifest = JSON.stringify({ varlock: { loadPath } });
  fs.writeFileSync(path.join(directory, 'package.json'), manifest);
  return directory;
}

/** A plugin that sets the root in its `config` hook, as those of Vitest do. */
function rootPlugin(name: string, set: (config: UserConfig) => void): Plugin {
  return { name, enforce: 'pre', config: { order: 'pre', handler: set } };
}

/** The result of `configRoot` in the `config` hook of the first plugin. */
async function rootOf(config: InlineConfig): Promise<string | undefined> {
  let result: string | undefined;
  const probe: Plugin = {
    name: 'probe',
    enforce: 'pre',
    config: {
      order: 'pre',
      handler(view, env) {
        result = configRoot(this, view, env);
      },
    },
  };
  const plugins = [probe, config.plugins];
  await resolveTestConfig({ ...config, plugins }, { command: 'serve', mode: 'test' });
  return result;
}

describe('configRoot', () => {
  const vitest: Plugin = { name: 'vitest:config' };

  it('is `root`, or else the working directory', async () => {
    expect(await rootOf({ root })).toBe(root);
    expect(await rootOf({})).toBe(process.cwd());
  });

  it('is `test.root` for Vitest only', async () => {
    const testRoot = path.join(root, 'test');
    const config = { root, test: { root: testRoot } };
    expect(await rootOf({ ...config, plugins: [vitest] })).toBe(testRoot);
    expect(await rootOf(config)).toBe(root);
  });

  it('applies the hooks of Vitest that set the root', async () => {
    const cli = rootPlugin('vitest:config:cli', (config) => {
      config.test = { ...config.test, root };
    });
    const project = rootPlugin('vitest:project-root', (config) => {
      config.root = root;
    });
    const other = rootPlugin('other', (config) => {
      config.root = path.join(root, 'other');
    });
    expect(await rootOf({ root: 'packages/app', plugins: [vitest, cli, other] })).toBe(root);
    expect(await rootOf({ root: 'packages/app', plugins: [vitest, project, other] })).toBe(root);
  });
});

describe('ownSchemaRoot', () => {
  it('looks in the root, then in `envDir`', () => {
    const app = path.join(root, 'app');
    expect(ownSchemaRoot({}, app)).toBeUndefined();
    const env = withSchema('env');
    expect(ownSchemaRoot({ envDir: '../env' }, app)).toBe(env);
    expect(ownSchemaRoot({ envDir: env }, app)).toBe(env);
    expect(ownSchemaRoot({ envDir: false }, app)).toBeUndefined();
    withSchema('app');
    expect(ownSchemaRoot({ envDir: '../env' }, app)).toBe(app);
  });
});

describe('includesSchema', () => {
  it.each([
    ['@import(../packages/env/)', true],
    ['@import("../packages/env/", allowMissing=true)', true],
    // Without the env files next to the schema.
    ['@import(../packages/env/.env.schema)', false],
    ['@import(../packages/env/, pick=[TOKEN])', false],
    ['@import(../packages/env/, omit=[TOKEN])', false],
    ['@import(../packages/env/, enabled=forEnv(test))', false],
    ['@import(../packages/env/, TOKEN)', false],
    ['@import(../packages/)', false],
    ['', false],
  ])('is right for the header %j', (decorators, expected) => {
    const app = withSchema('app', decorators);
    expect(includesSchema(app, withSchema('packages/env'))).toBe(expected);
  });

  it('follows the imports of an imported schema, also in a circle', () => {
    const env = withSchema('env', '@import(../app/)');
    const shared = withSchema('shared', '@import(../env/)');
    const app = withSchema('app', '@import(../shared/)');
    expect(includesSchema(app, env)).toBe(true);
    expect(includesSchema(app, shared)).toBe(true);
    expect(includesSchema(app, withSchema('other'))).toBe(false);
  });

  it('is right for packages that share a `varlock.loadPath`', () => {
    withSchema('env');
    const [a, b] = ['a', 'b'].map((name) => withLoadPath(name, '../env/'));
    expect(includesSchema(a, b)).toBe(true);
    expect(includesSchema(withLoadPath('c', '../env/.env.schema'), a)).toBe(false);
    expect(includesSchema(a, withLoadPath('d', '../env/.env.schema'))).toBe(true);
  });
});

describe('the loaded schema', () => {
  it('covers the directories that it imports', () => {
    withSchema('.', '@import(./packages/app/)');
    const app = withSchema('packages/app');
    const other = withSchema('packages/other');
    expect(directoryToLoad(app)).toBe(app);
    recordLoadedSchema(root, varlock);
    expect([root, app, other].map(isSchemaLoaded)).toEqual([true, true, false]);
    expect(directoryToLoad(app)).toBe(root);
    expect(() => directoryToLoad(other)).toThrow(
      `Two configs in one vp process load different .env.schema files: ${root} and ${other}.`,
    );
  });

  it('can be another one after a restart of `vp dev`', () => {
    const [a, b] = ['a', 'b'].map((name) => withSchema(name));
    recordLoadedSchema(a, varlock);
    allowOtherSchema();
    expect(directoryToLoad(a)).toBe(a);
    expect(directoryToLoad(b)).toBe(b);
    recordLoadedSchema(b, varlock);
    expect(() => directoryToLoad(a)).toThrow('Two configs in one vp process');
  });

  it('is shared by the copies of vite-plus in one process', async () => {
    recordLoadedSchema(root, varlock);
    vi.resetModules();
    const copy = await import('../process-schema.ts');
    expect(copy.isSchemaLoaded).not.toBe(isSchemaLoaded);
    expect(copy.loadedSchemaRoot()).toBe(root);
  });
});

describe('recordRootConfig', () => {
  it('forgets the mark of another test run, whose test started this command', () => {
    vi.stubEnv(TEST_ENV_MARK, 'test');
    recordRootConfig({ isSchemaOff: false, schemaRoot: undefined, mode: 'test' });
    expect(process.env).not.toHaveProperty(TEST_ENV_MARK);
    vi.unstubAllEnvs();
  });
});

describe('claimResolution', () => {
  it('accepts one claim for each config resolution', () => {
    const env: ConfigEnv = { command: 'build', mode: 'production' };
    expect([env, env, { ...env }].map(claimResolution)).toEqual([true, false, true]);
  });
});

describe('flattenPlugins', () => {
  it('lists nested plugins, without falsy entries and promises', () => {
    const [a, b] = [{ name: 'a' }, { name: 'b' }];
    expect(flattenPlugins([a, [false, [b]], undefined, Promise.resolve(a)])).toEqual([a, b]);
    expect(flattenPlugins(undefined)).toEqual([]);
  });
});

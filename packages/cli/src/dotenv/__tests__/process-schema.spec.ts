import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ConfigEnv, InlineConfig, Plugin, UserConfig } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  claimResolution,
  configRoot,
  directoryToLoad,
  flattenPlugins,
  isSchemaLoaded,
  ownSchemaRoot,
  recordLoadedSchema,
} from '../process-schema.ts';
import { resetProcessState } from './fake-integration.ts';
import { resolveTestConfig } from './test-config.ts';

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-process-')));
  resetProcessState();
});

afterEach(() => {
  resetProcessState();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A directory below `root` with an empty `.env.schema`. */
function withSchema(name: string): string {
  const directory = path.join(root, name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, '.env.schema'), '');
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
  it('prefers `test.root`, then `root`, then the working directory', async () => {
    const testRoot = path.join(root, 'test');
    expect(await rootOf({ root, test: { root: testRoot } })).toBe(testRoot);
    expect(await rootOf({ root })).toBe(root);
    expect(await rootOf({})).toBe(process.cwd());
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
    expect(await rootOf({ root: 'packages/app', plugins: [cli, other] })).toBe(root);
    expect(await rootOf({ root: 'packages/app', plugins: [project, other] })).toBe(root);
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

describe('the loaded schema', () => {
  it('covers the directories whose schema files it includes', () => {
    const app = withSchema('packages/app');
    const other = withSchema('packages/other');
    expect(directoryToLoad(app)).toBe(app);
    recordLoadedSchema(root, [path.join(root, '.env.schema'), path.join(app, '.env.schema')]);
    expect([root, app, other].map(isSchemaLoaded)).toEqual([true, true, false]);
    expect(directoryToLoad(app)).toBe(root);
    expect(() => directoryToLoad(other)).toThrow(
      `Two configs in one vp process load different .env.schema files: ${root} and ${other}.`,
    );
  });

  it('is the same for packages that share a `varlock.loadPath`', () => {
    const env = withSchema('env');
    const packages = ['a', 'b'].map((name) => {
      const directory = path.join(root, name);
      fs.mkdirSync(directory);
      fs.writeFileSync(
        path.join(directory, 'package.json'),
        JSON.stringify({ varlock: { loadPath: '../env/' } }),
      );
      return directory;
    });
    recordLoadedSchema(packages[0], [path.join(env, '.env.schema')]);
    expect(packages.map(isSchemaLoaded)).toEqual([true, true]);
  });

  it('is shared by the copies of vite-plus in one process', async () => {
    recordLoadedSchema(root, []);
    vi.resetModules();
    const copy = await import('../process-schema.ts');
    expect(copy.loadedSchemaRoot).not.toBe(isSchemaLoaded);
    expect(copy.loadedSchemaRoot()).toBe(root);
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

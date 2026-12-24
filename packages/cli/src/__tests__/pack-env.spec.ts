import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getEnvs } from '@voidzero-dev/vite-task-client';
import type { InlineConfig } from 'vite/pack';
import { resolveUserConfig } from 'vite/pack/internal';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { addRunnerEnvsPlugin } from '../pack-env.js';

vi.mock('@voidzero-dev/vite-task-client', { spy: true });

type Filter = InlineConfig['filter'];

// CI images set variables such as `APP_UID`, so the prefixes are specific to this spec.
const runnerEnvs: Record<string, string> = {
  SPEC_APP_FOO: 'app',
  SPEC_CJS_FOO: 'cjs',
  VITE_PACK_FOO: 'pack',
};

describe('addRunnerEnvsPlugin', () => {
  let root: string;
  let packageDir: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-pack-env-')));
    packageDir = path.join(root, 'packages', 'a');
    fs.mkdirSync(path.join(packageDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(packageDir, 'package.json'), '{ "name": "@scope/a" }');
    fs.writeFileSync(path.join(packageDir, 'src', 'index.ts'), 'export {};\n');
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.mocked(getEnvs).mockImplementation((query) => {
      const prefix = typeof query === 'string' ? query : query.prefix;
      return Object.fromEntries(
        Object.entries(runnerEnvs).filter(([name]) => name.startsWith(prefix)),
      );
    });
    for (const name of Object.keys(runnerEnvs)) {
      vi.stubEnv(name, undefined);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.mocked(getEnvs).mockReset();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** The env of each config that tsdown builds, and the prefixes that the runner tracks. */
  async function resolve(config: InlineConfig, filter?: Filter) {
    const userConfig: InlineConfig = {
      cwd: packageDir,
      envPrefix: 'SPEC_APP_',
      logLevel: 'silent',
      ...config,
    };
    addRunnerEnvsPlugin(userConfig, filter);
    const configs = await resolveUserConfig(userConfig, { filter }, new Set());
    return {
      envs: configs.map(({ env }) => env),
      prefixes: vi
        .mocked(getEnvs)
        .mock.calls.map(([query]) => (typeof query === 'string' ? query : query.prefix)),
    };
  }

  it('gives tsdown only the variables that match a prefix', async () => {
    await expect(resolve({ envPrefix: ['SPEC_APP_', 'SPEC_CJS_'] })).resolves.toEqual({
      envs: [{ SPEC_APP_FOO: 'app', SPEC_CJS_FOO: 'cjs' }],
      prefixes: ['SPEC_APP_', 'SPEC_CJS_'],
    });
    expect(process.env.VITE_PACK_FOO).toBeUndefined();
  });

  it('keeps a value that the command sets, as in `SPEC_APP_FOO=inline vp pack`', async () => {
    vi.stubEnv('SPEC_APP_FOO', 'inline');
    const { envs } = await resolve({});
    expect(envs).toEqual([{ SPEC_APP_FOO: 'inline' }]);
  });

  it('requests nothing for an empty prefix list', async () => {
    await expect(resolve({ envPrefix: [] })).resolves.toEqual({ envs: [{}], prefixes: [] });
  });

  it('uses the prefix of each format', async () => {
    await expect(
      resolve({ format: { esm: {}, cjs: { envPrefix: 'SPEC_CJS_' } } }),
    ).resolves.toEqual({
      envs: [{ SPEC_APP_FOO: 'app' }, { SPEC_CJS_FOO: 'cjs' }],
      prefixes: ['SPEC_APP_', 'SPEC_CJS_'],
    });
  });

  it('does not request a prefix that every format replaces', async () => {
    const { prefixes } = await resolve({ format: { cjs: { envPrefix: 'SPEC_CJS_' } } });
    expect(prefixes).toEqual(['SPEC_CJS_']);
  });

  it('uses only the prefix that a plugin of a format sets', async () => {
    const plugins = [{ name: 'user', tsdownConfig: () => ({ envPrefix: 'SPEC_CJS_' }) }];
    await expect(resolve({ format: { cjs: { plugins } } })).resolves.toEqual({
      envs: [{ SPEC_CJS_FOO: 'cjs' }],
      prefixes: ['SPEC_CJS_'],
    });
  });

  it('uses the default prefix of tsdown when a plugin removes the prefix', async () => {
    const { prefixes } = await resolve({
      plugins: [
        {
          name: 'user',
          tsdownConfig(config) {
            config.envPrefix = undefined;
          },
        },
      ],
    });
    expect(prefixes).toEqual(['TSDOWN_']);
  });

  it('uses the prefix and the formats that a plugin sets', async () => {
    const { envs } = await resolve({
      envPrefix: 'OTHER_',
      plugins: [
        {
          name: 'user',
          tsdownConfig: () => ({
            envPrefix: 'SPEC_APP_',
            format: { esm: {}, cjs: { envPrefix: 'SPEC_CJS_' } },
          }),
        },
      ],
    });
    expect(envs).toEqual([{ SPEC_APP_FOO: 'app' }, { SPEC_CJS_FOO: 'cjs' }]);
  });

  // The filter check repeats tsdown's own. When they disagree, a build misses its variables.
  describe('requests prefixes only for the configs that tsdown builds with --filter', () => {
    const configs: Record<string, InlineConfig> = {
      'workspace package': { workspace: ['packages/*'] },
      'named workspace package': { workspace: ['packages/*'], name: 'custom' },
      'single package': {},
      'root directory': { cwd: undefined, entry: 'packages/a/src/index.ts' },
      'name of one format': {
        format: { esm: { name: 'custom' }, cjs: { envPrefix: 'SPEC_CJS_' } },
      },
      'name from a plugin': {
        plugins: [{ name: 'user', tsdownConfig: () => ({ name: 'custom' }) }],
      },
      'name from a plugin of a format': {
        name: 'other',
        format: {
          esm: { plugins: [{ name: 'user', tsdownConfig: () => ({ name: 'custom' }) }] },
        },
      },
      'directory from a plugin': {
        cwd: undefined,
        plugins: [{ name: 'user', tsdownConfig: () => ({ cwd: packageDir }) }],
      },
    };
    const filters: Array<Filter> = [
      '@scope/a',
      'custom',
      'a',
      '.',
      path.join('packages', 'a'),
      ['other', 'custom'],
      ['other', path.join('packages', 'a')],
      '/a$/',
      /\/a$/,
      /^custom$/,
      /^other/,
    ];

    it.each(Object.keys(configs))('%s', async (name) => {
      const selected: Array<Filter> = [];
      for (const filter of filters) {
        vi.mocked(getEnvs).mockClear();
        for (const env of Object.keys(runnerEnvs)) {
          vi.stubEnv(env, undefined);
        }
        const { envs, prefixes } = await resolve({ ...configs[name] }, filter);
        const embedded = envs.flatMap((env) => Object.keys(env));
        expect({ filter, prefixes: prefixes.map((prefix) => `${prefix}FOO`) }).toEqual({
          filter,
          prefixes: embedded,
        });
        if (envs.length > 0) {
          selected.push(filter);
        }
      }
      // Both outcomes occur, so the comparison above is not trivial.
      expect(selected.length).toBeGreaterThan(0);
      expect(selected.length).toBeLessThan(filters.length);
    });
  });
});

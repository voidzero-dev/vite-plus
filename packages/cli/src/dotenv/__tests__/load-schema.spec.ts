import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LoadOptions } from '../load-schema.ts';
import type { FakeVarlock } from './fake-integration.ts';
import { resetProcessState } from './fake-integration.ts';

const root = path.join(os.tmpdir(), 'vp-dotenv-load');

type Load = (mode: string, options?: Omit<LoadOptions, 'mode'> & { root?: string }) => void;

let varlock: FakeVarlock;
let load: Load;
let restore: Load;

beforeEach(async () => {
  // The modules keep the last load of the process.
  vi.resetModules();
  resetProcessState();
  const { createFakeVarlock } = await import('./fake-integration.ts');
  varlock = createFakeVarlock();
  const { loadSchema, restoreSchema } = await import('../load-schema.ts');
  const modules = { integration: varlock.integration, userEnv: () => ({}), directory: root };
  load = (mode, { root: schemaRoot = root, ...options } = {}) =>
    loadSchema(modules, schemaRoot, { mode, ...options });
  restore = (mode, { root: schemaRoot = root, ...options } = {}) =>
    restoreSchema(modules, schemaRoot, { mode, ...options });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetProcessState();
});

describe('loadSchema', () => {
  it('loads again only for another mode or another schema', () => {
    load('production');
    load('production');
    load('staging');
    load('staging', { root: path.join(root, 'app') });
    expect(varlock.loads).toEqual([
      { root, environment: 'production' },
      { root, environment: 'staging' },
      { root: path.join(root, 'app'), environment: 'staging' },
    ]);
  });

  it('keeps the first mode for the test projects, until the final load', () => {
    load('test', { isProvisional: true });
    load('staging', { isProvisional: true });
    expect(varlock.loads).toEqual([{ root, environment: 'test', isProvisional: true }]);
    load('test');
    expect(varlock.loads).toHaveLength(1);
    load('staging');
    expect(varlock.loads.at(-1)).toEqual({ root, environment: 'staging' });
  });

  it('accepts a missing boot value in a build, unless the output has the values', () => {
    const lenient = { root, environment: 'production', allowsMissingBootValues: true };
    load('production', { isBuild: true });
    // A dev server that a framework starts in the build.
    load('production');
    expect(varlock.loads).toEqual([lenient]);
    load('production', { isBuild: true, outputHasSecrets: true });
    expect(varlock.loads).toEqual([lenient, { root, environment: 'production' }]);
  });

  it('loads the env of a build again only when another config replaced it', () => {
    const build = { isBuild: true };
    load('production', build);
    varlock.hasChangedFile = true;
    // A rebuild of `vp build --watch`: the rest of the config has the old values.
    restore('production', build);
    expect(varlock.loads).toHaveLength(1);
    // The config of a dev server that a plugin starts in the build.
    load('development');
    restore('production', build);
    expect(varlock.loads.map(({ environment }) => environment)).toEqual([
      'production',
      'development',
      'production',
    ]);
  });

  it('refuses a mode that the command line of varlock would split', () => {
    expect(() => load('a b')).toThrow('varlock cannot load the env files of the Vite mode "a b"');
    expect(() => load('--path')).toThrow('Vite mode "--path"');
    for (const mode of ['prod-eu', 'v1.2', 'été']) {
      load(mode);
    }
    expect(varlock.loads.map(({ environment }) => environment)).toEqual(['prod-eu', 'v1.2', 'été']);
  });
});

describe('an env that vite.config.ts loaded with `varlock/auto-load`', () => {
  let directory: string;
  let warnings: Array<unknown>;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-auto-load-'));
    warnings = [];
    vi.spyOn(console, 'warn').mockImplementation((message: unknown) => void warnings.push(message));
    // The integration adopts the graph at its import.
    varlock.integration.varlockLoadedEnv = { basePath: directory, config: {} };
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('gets the files of the mode, with a warning', () => {
    fs.writeFileSync(path.join(directory, '.env.production'), 'A=1\n');
    load('production', { root: directory });
    expect(varlock.loads).toEqual([{ root: directory, environment: 'production' }]);
    expect(warnings).toEqual([
      expect.stringContaining('so the config did not see the values of .env.production.'),
    ]);
  });

  it('gives no warning when `@currentEnv` selects the files', () => {
    fs.writeFileSync(path.join(directory, '.env.production'), 'A=1\n');
    varlock.integration.varlockLoadedEnv = {
      basePath: directory,
      config: {},
      absentSourcePaths: ['.env.development', '.env.development.local'],
    };
    load('production', { root: directory });
    expect(warnings).toEqual([]);
  });
});

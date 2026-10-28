import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CONFIG_METADATA_ENV } from '../../utils/constants.ts';
import {
  dotenvPlugins,
  findDependencyBinDir,
  hasDotenvSchema,
  prependPathEntry,
} from '../vite-plugin.ts';

vi.mock('@varlock/vite-integration', () => ({
  varlockVitePlugin: () => ({ name: 'varlock-vite-plugin' }),
}));

function pluginNames(plugins: unknown[]): string[] {
  return plugins.flat().map((plugin) => (plugin as { name: string }).name);
}

describe('dotenv Vite plugins', () => {
  let root: string;
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-plugin-'));
    savedEnv = { ...process.env };
    delete process.env[CONFIG_METADATA_ENV];
  });

  afterEach(() => {
    process.env = savedEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('detects .env.schema or a varlock.loadPath in package.json', () => {
    expect(hasDotenvSchema(root)).toBe(false);
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ varlock: { loadPath: './env/' } }),
    );
    expect(hasDotenvSchema(root)).toBe(true);
    fs.rmSync(path.join(root, 'package.json'));
    fs.writeFileSync(path.join(root, '.env.schema'), '# @defaultSensitive=false\n# ---\n');
    expect(hasDotenvSchema(root)).toBe(true);
  });

  it('adds nothing without a schema', () => {
    expect(dotenvPlugins({ root })).toEqual([]);
  });

  it('adds nothing while a config is read only for metadata', () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    process.env[CONFIG_METADATA_ENV] = '1';
    expect(dotenvPlugins({ root })).toEqual([]);
  });

  it('adds nothing when dotenv.schema is false', () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    expect(dotenvPlugins({ root, dotenv: { schema: false } })).toEqual([]);
  });

  it('loads the varlock integration with the resolve and scan plugins', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    const plugins = dotenvPlugins({ root });
    expect(plugins).toHaveLength(1);
    expect(pluginNames(await Promise.all(plugins))).toEqual([
      'vite-plus:dotenv-resolve',
      'varlock-vite-plugin',
      'vite-plus:dotenv-scan-build-output',
    ]);
    expect(process.env.VARLOCK_TELEMETRY_DISABLED).toBe('1');
  });

  it('leaves out the build output scan when it is disabled', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    const plugins = dotenvPlugins({ root, dotenv: { scanBuildOutput: false } });
    expect(pluginNames(await Promise.all(plugins))).toEqual([
      'vite-plus:dotenv-resolve',
      'varlock-vite-plugin',
    ]);
  });

  it('fails when dotenv.schema is true and no schema exists', async () => {
    const [plugins] = dotenvPlugins({ root, dotenv: { schema: true } });
    await expect(plugins).rejects.toThrow('`dotenv.schema` is true');
  });
});

describe('findDependencyBinDir', () => {
  let packageRoot: string;

  beforeEach(() => {
    packageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-bin-'));
    fs.mkdirSync(path.join(packageRoot, 'node_modules', '.bin'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(packageRoot, { recursive: true, force: true });
  });

  it('finds the package-local bin link that pnpm creates', () => {
    const binDir = path.join(packageRoot, 'node_modules', '.bin');
    expect(findDependencyBinDir(packageRoot, 'varlock', 'linux')).toBeUndefined();
    fs.writeFileSync(path.join(binDir, 'varlock'), '');
    expect(findDependencyBinDir(packageRoot, 'varlock', 'linux')).toBe(binDir);
    expect(findDependencyBinDir(packageRoot, 'varlock', 'win32')).toBeUndefined();
    fs.writeFileSync(path.join(binDir, 'varlock.cmd'), '');
    expect(findDependencyBinDir(packageRoot, 'varlock', 'win32')).toBe(binDir);
  });
});

describe('prependPathEntry', () => {
  it('prepends once and keeps the existing key casing', () => {
    const env: NodeJS.ProcessEnv = { Path: 'C:\\bin;C:\\tools' };
    prependPathEntry(env, 'C:\\vp\\.bin', ';');
    prependPathEntry(env, 'C:\\vp\\.bin', ';');
    expect(env).toEqual({ Path: 'C:\\vp\\.bin;C:\\bin;C:\\tools' });
  });

  it('creates PATH when it is missing', () => {
    const env: NodeJS.ProcessEnv = {};
    prependPathEntry(env, '/vp/.bin', ':');
    expect(env).toEqual({ PATH: '/vp/.bin' });
  });
});

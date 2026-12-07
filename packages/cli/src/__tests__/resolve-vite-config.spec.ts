import fs from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { normalizePath } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolvePackConfig } from '../pack-config.ts';
import { findViteConfigUp, resolveRunConfig, resolveViteConfig } from '../resolve-vite-config.ts';
import { parseJsonObject } from '../utils/json-value.ts';

let tempDir: string;

beforeEach(() => {
  // Resolve symlinks (macOS /var -> /private/var) to match path.resolve behavior
  tempDir = fs.realpathSync(mkdtempSync(path.join(tmpdir(), 'vite-config-test-')));
});

afterEach(async () => {
  // Vite removes its bundled config asynchronously. Allow transient Windows
  // file locks to clear; persistent cleanup errors still fail the test.
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('findViteConfigUp', () => {
  it('should find config in the start directory', () => {
    fs.writeFileSync(path.join(tempDir, 'vite.config.ts'), '');
    const result = findViteConfigUp(tempDir, tempDir);
    expect(result).toBe(path.join(tempDir, 'vite.config.ts'));
  });

  it('should find config in a parent directory', () => {
    const subDir = path.join(tempDir, 'packages', 'my-lib');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'vite.config.ts'), '');

    const result = findViteConfigUp(subDir, tempDir);
    expect(result).toBe(path.join(tempDir, 'vite.config.ts'));
  });

  it('should find config in an intermediate directory', () => {
    const subDir = path.join(tempDir, 'packages', 'my-lib', 'src');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'packages', 'vite.config.ts'), '');

    const result = findViteConfigUp(subDir, tempDir);
    expect(result).toBe(path.join(tempDir, 'packages', 'vite.config.ts'));
  });

  it('should return undefined when no config exists', () => {
    const subDir = path.join(tempDir, 'packages', 'my-lib');
    fs.mkdirSync(subDir, { recursive: true });

    const result = findViteConfigUp(subDir, tempDir);
    expect(result).toBeUndefined();
  });

  it('should not traverse beyond stopDir', () => {
    const parentConfig = path.join(tempDir, 'vite.config.ts');
    fs.writeFileSync(parentConfig, '');
    const stopDir = path.join(tempDir, 'packages');
    const subDir = path.join(stopDir, 'my-lib');
    fs.mkdirSync(subDir, { recursive: true });

    const result = findViteConfigUp(subDir, stopDir);
    // Should not find the config in tempDir because stopDir is packages/
    expect(result).toBeUndefined();
  });

  it('should not search above stopDir when starting from its parent', () => {
    fs.writeFileSync(path.join(tempDir, 'vite.config.ts'), '');
    const stopDir = path.join(tempDir, 'monorepo');
    fs.mkdirSync(stopDir);

    const result = findViteConfigUp(tempDir, stopDir);
    expect(result).toBeUndefined();
  });

  it('should prefer the closest config file', () => {
    const subDir = path.join(tempDir, 'packages', 'my-lib');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'vite.config.ts'), '');
    fs.writeFileSync(path.join(tempDir, 'packages', 'vite.config.ts'), '');

    const result = findViteConfigUp(subDir, tempDir);
    expect(result).toBe(path.join(tempDir, 'packages', 'vite.config.ts'));
  });

  it.each(['js', 'mts', 'cjs', 'cts', 'mjs'])('should find .%s config files', (extension) => {
    const subDir = path.join(tempDir, 'packages', 'my-lib');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(tempDir, `vite.config.${extension}`), '');

    const result = findViteConfigUp(subDir, tempDir);
    expect(result).toBe(path.join(tempDir, `vite.config.${extension}`));
  });
});

// Plugins read `root` in their `config` hook, as TanStack Start does to find
// its entries, so the fixture plugin records the value it sees there.
function writeConfig(dir: string, root?: string): string {
  const configFile = path.join(dir, 'vite.config.mjs');
  const rootField = root === undefined ? '' : `root: ${JSON.stringify(root)},`;
  fs.writeFileSync(
    configFile,
    `export default {
  ${rootField}
  plugins: [{ name: 'record-root', config: (config) => ({ seenRoot: config.root }) }],
};
`,
  );
  return configFile;
}

// Vite stores the real path, which may differ from `tempDir` in casing or
// short names on Windows.
function realPath(file: string): string {
  return fs.realpathSync.native(file);
}

describe('resolveViteConfig', () => {
  it.each(['unset', 'relative', 'absolute'] as const)(
    'uses the caller root when the local config root is %s',
    async (kind) => {
      const root = {
        unset: undefined,
        relative: 'app',
        absolute: path.join(tempDir, 'app'),
      }[kind];
      const configFile = writeConfig(tempDir, root);

      const config = await resolveViteConfig(tempDir);

      expect(config.configFile).toBe(normalizePath(configFile));
      expect(config).toHaveProperty('seenRoot', tempDir);
      expect(realPath(config.root)).toBe(realPath(tempDir));
      expect(config.inlineConfig.root).toBe(tempDir);
    },
  );

  it('resolves without a config file', async () => {
    const config = await resolveViteConfig(tempDir);

    expect(config.configFile).toBeUndefined();
    expect(config.lint).toBeUndefined();
    expect(realPath(config.root)).toBe(realPath(tempDir));
    expect(config.inlineConfig.root).toBe(tempDir);
  });
});

describe('resolveRunConfig', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads only the tasks declared by the package config function', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const file = path.join(tempDir, 'vite.config.mjs');
    fs.writeFileSync(
      file,
      `export default async ({ command, mode }) => ({
        run: { tasks: { probe: { command: ['echo', command, mode, process.env.NODE_ENV].join(' ') } } },
        plugins: [{ name: 'unexpected', config() { throw new Error('unexpected hook') } }],
        get lint() { throw new Error('unexpected lint settings') },
      })`,
    );

    expect(parseJsonObject(await resolveRunConfig(null, tempDir))).toStrictEqual({
      configFile: file,
      run: { tasks: { probe: { command: 'echo build development production' } } },
    });
  });

  it('does not inherit tasks from a parent config when the package has no config', async () => {
    vi.stubEnv('NODE_ENV', undefined);
    fs.writeFileSync(
      path.join(tempDir, 'vite.config.mjs'),
      'export default { run: { tasks: {} } }',
    );
    const child = path.join(tempDir, 'child');
    fs.mkdirSync(child);
    expect(parseJsonObject(await resolveRunConfig(null, child))).toStrictEqual({});
  });
});

describe('resolvePackConfig', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('loads the nearest workspace config and keeps pack paths relative to the package', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    fs.writeFileSync(path.join(tempDir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
    fs.writeFileSync(path.join(tempDir, 'package.json'), '{"name":"fixture"}');
    const packageDir = path.join(tempDir, 'packages', 'lib');
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(path.join(packageDir, 'package.json'), '{"name":"lib"}');
    const configFile = path.join(tempDir, 'vite.config.mjs');
    fs.writeFileSync(
      configFile,
      `export default async () => ({
      root: 'app',
      plugins: [{ name: 'unused', config() { throw new Error('unexpected hook') } }],
      pack: { entry: ['src/index.ts'], outDir: process.env.NODE_ENV },
    })`,
    );
    expect(await resolvePackConfig(packageDir)).toStrictEqual({
      path: configFile,
      dependencies: [configFile],
      config: { pack: { entry: ['src/index.ts'], outDir: 'production' } },
    });

    const local = path.join(packageDir, 'vite.config.mjs');
    fs.writeFileSync(local, 'export default { pack: [{ dts: false }] }');
    expect(await resolvePackConfig(packageDir)).toStrictEqual({
      path: local,
      dependencies: [local],
      config: { pack: [{ dts: false }] },
    });
  });
});

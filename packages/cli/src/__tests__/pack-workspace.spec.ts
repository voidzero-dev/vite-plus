import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { InlineConfig, UserConfig } from 'vite/pack';
import { afterEach, describe, expect, it } from 'vitest';

import { expandWorkspaceConfigs } from '../pack-workspace.js';

const tempDirs: Array<string> = [];

function createProject(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-pack-workspace-'));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function packageJson(name: string) {
  return `${JSON.stringify({ name, type: 'module' })}\n`;
}

// `path.relative` returns `packages\a` on Windows. Compare with `/` on every platform.
function relativePosix(from: string, to: string) {
  return path.relative(from, to).replaceAll('\\', '/');
}

function packageNames(configs: Array<InlineConfig>, root: string) {
  return configs.map((config) => relativePosix(root, config.cwd ?? '')).toSorted();
}

describe('expandWorkspaceConfigs', () => {
  it('returns the config unchanged without a workspace option', async () => {
    const config: InlineConfig = { dts: false };

    await expect(expandWorkspaceConfigs(config)).resolves.toEqual([config]);
  });

  it('expands a glob into one config per package', async () => {
    const root = createProject({
      'package.json': packageJson('root'),
      'packages/a/package.json': packageJson('a'),
      'packages/a/src/index.ts': 'export const a = 1;',
      'packages/b/package.json': packageJson('b'),
      'packages/b/src/index.ts': 'export const b = 1;',
    });

    const configs = await expandWorkspaceConfigs({
      cwd: root,
      workspace: ['packages/*'],
      dts: false,
    });

    expect(packageNames(configs, root)).toEqual(['packages/a', 'packages/b']);
    for (const config of configs) {
      // The workspace option stays set, so tsdown defaults the config name
      // from each package's package.json and logs it as the `[name]` label.
      expect(config.workspace).toEqual(['packages/*']);
      expect(config.dts).toBe(false);
    }
  });

  it('auto-detects packages with workspace: true, skipping the root', async () => {
    const root = createProject({
      'package.json': packageJson('root'),
      'packages/a/package.json': packageJson('a'),
      'packages/a/src/index.ts': 'export const a = 1;',
      'packages/nested/b/package.json': packageJson('b'),
      'packages/nested/b/src/index.ts': 'export const b = 1;',
    });

    const configs = await expandWorkspaceConfigs({ cwd: root, workspace: true });

    expect(packageNames(configs, root)).toEqual(['packages/a', 'packages/nested/b']);
  });

  it('honors the default excludes in auto mode', async () => {
    const root = createProject({
      'package.json': packageJson('root'),
      'packages/a/package.json': packageJson('a'),
      'packages/a/src/index.ts': 'export const a = 1;',
      'packages/b/dist/package.json': packageJson('b-dist'),
      'packages/c/test/package.json': packageJson('c'),
      'packages/d/tmp/package.json': packageJson('d'),
    });

    const configs = await expandWorkspaceConfigs({ cwd: root, workspace: true });

    expect(packageNames(configs, root)).toEqual(['packages/a']);
  });

  it('keeps the default entry file and drops packages without one', async () => {
    const root = createProject({
      'package.json': packageJson('root'),
      // `src/index.ts` default entry.
      'packages/a/package.json': packageJson('a'),
      'packages/a/src/index.ts': 'export const a = 1;',
      // Neither an entry nor the default entry file.
      'packages/b/package.json': packageJson('b'),
      'packages/b/src/main.ts': 'export const b = 1;',
    });

    const configs = await expandWorkspaceConfigs({ cwd: root, workspace: ['packages/*'] });

    expect(packageNames(configs, root)).toEqual(['packages/a']);
  });

  it('keeps every package when the pack block sets an entry', async () => {
    const root = createProject({
      'package.json': packageJson('root'),
      'packages/a/package.json': packageJson('a'),
      'packages/a/src/main.ts': 'export const a = 1;',
      'packages/b/package.json': packageJson('b'),
    });

    const configs = await expandWorkspaceConfigs({
      cwd: root,
      workspace: ['packages/*'],
      entry: ['src/main.ts'],
    });

    expect(packageNames(configs, root)).toEqual(['packages/a', 'packages/b']);
    for (const config of configs) {
      // Like tsdown, the root entry is inherited by every package.
      expect(config.entry).toEqual(['src/main.ts']);
    }
  });

  it('keeps packages whose entry is set only for a format', async () => {
    const root = createProject({
      'package.json': packageJson('root'),
      'packages/a/package.json': packageJson('a'),
      'packages/a/src/main.ts': 'export const a = 1;',
      'packages/b/package.json': packageJson('b'),
      'packages/b/src/main.ts': 'export const b = 1;',
    });
    const loadPackageConfigs = async (dir: string): Promise<Array<UserConfig>> =>
      relativePosix(root, dir) === 'packages/b'
        ? [{ format: { esm: { entry: ['src/main.ts'] } } }]
        : [];

    // Only the pack block of package b sets a format entry.
    const packageConfigs = await expandWorkspaceConfigs(
      { cwd: root, workspace: ['packages/*'] },
      { loadPackageConfigs },
    );
    expect(packageNames(packageConfigs, root)).toEqual(['packages/b']);

    // The root block sets a format entry for every package.
    const rootConfigs = await expandWorkspaceConfigs({
      cwd: root,
      workspace: ['packages/*'],
      format: { esm: { entry: ['src/main.ts'] } },
    });
    expect(packageNames(rootConfigs, root)).toEqual(['packages/a', 'packages/b']);
  });

  it('keeps a package whose format entry --format selects', async () => {
    const root = createProject({
      'package.json': packageJson('root'),
      'packages/a/package.json': packageJson('a'),
      'packages/a/src/main.ts': 'export const a = 1;',
    });

    // `vp pack --format esm`
    const configs = await expandWorkspaceConfigs(
      { cwd: root, workspace: ['packages/*'] },
      {
        flags: { format: 'esm' },
        loadPackageConfigs: async () => [{ format: { esm: { entry: ['src/main.ts'] } } }],
      },
    );

    expect(packageNames(configs, root)).toEqual(['packages/a']);
    expect(configs[0].format).toEqual({ esm: { entry: ['src/main.ts'] } });
  });

  it('keeps the root format entry that --format selects', async () => {
    const root = createProject({
      'package.json': packageJson('root'),
      'packages/a/package.json': packageJson('a'),
      'packages/a/src/main.ts': 'export const a = 1;',
    });

    // `vp pack --format esm` with the format entry in the root block
    const configs = await expandWorkspaceConfigs(
      { cwd: root, workspace: ['packages/*'], format: { esm: { entry: ['src/main.ts'] } } },
      { flags: { format: 'esm' } },
    );

    expect(packageNames(configs, root)).toEqual(['packages/a']);
    expect(configs[0].format).toEqual({ esm: { entry: ['src/main.ts'] } });
  });

  it('throws when no package matches the workspace', async () => {
    const root = createProject({ 'package.json': packageJson('root') });

    await expect(expandWorkspaceConfigs({ cwd: root, workspace: ['packages/*'] })).rejects.toThrow(
      'No workspace packages found, please check your config',
    );
  });

  it("merges each package's own pack block over the root block", async () => {
    const root = createProject({
      'package.json': packageJson('root'),
      'packages/a/package.json': packageJson('a'),
      'packages/a/src/index.ts': 'export const a = 1;',
      // Only the package's own pack block names this entry.
      'packages/b/package.json': packageJson('b'),
      'packages/b/src/main.ts': 'export const b = 1;',
    });
    const loadPackageConfigs = async (dir: string): Promise<Array<UserConfig>> =>
      relativePosix(root, dir) === 'packages/b' ? [{ entry: ['src/main.ts'], outDir: 'lib' }] : [];

    const configs = await expandWorkspaceConfigs(
      { cwd: root, workspace: ['packages/*'], outDir: 'dist', dts: false },
      { loadPackageConfigs },
    );

    expect(packageNames(configs, root)).toEqual(['packages/a', 'packages/b']);
    const [a, b] = configs.toSorted((x, y) => (x.cwd ?? '').localeCompare(y.cwd ?? ''));
    expect(a).toMatchObject({ outDir: 'dist', dts: false });
    expect(b).toMatchObject({ entry: ['src/main.ts'], outDir: 'lib', dts: false });
  });

  it('passes the resolved root config to the package config loader', async () => {
    const root = createProject({
      'package.json': packageJson('root'),
      'packages/a/package.json': packageJson('a'),
      'packages/a/src/index.ts': 'export const a = 1;',
    });
    const rootConfigs: Array<UserConfig | undefined> = [];

    await expandWorkspaceConfigs(
      { cwd: path.relative(process.cwd(), root), workspace: ['packages/*'], format: 'esm' },
      {
        flags: { format: 'cjs' },
        loadPackageConfigs: async (_dir, rootConfig) => {
          rootConfigs.push(rootConfig);
          return [];
        },
      },
    );

    expect(rootConfigs).toEqual([expect.objectContaining({ cwd: root, format: 'cjs' })]);
  });

  it('lets CLI flags win over the package pack block', async () => {
    const root = createProject({
      'package.json': packageJson('root'),
      'packages/a/package.json': packageJson('a'),
      'packages/a/src/index.ts': 'export const a = 1;',
    });
    const flags: InlineConfig = { outDir: 'out' };

    const configs = await expandWorkspaceConfigs(
      { cwd: root, workspace: ['packages/*'], outDir: 'dist' },
      { flags, loadPackageConfigs: async () => [{ outDir: 'lib' }] },
    );

    expect(configs).toHaveLength(1);
    expect(configs[0].outDir).toBe('out');
  });

  it('merges nested CLI flags into the root and package blocks', async () => {
    const root = createProject({
      'package.json': packageJson('root'),
      'packages/a/package.json': packageJson('a'),
      'packages/a/src/index.ts': 'export const a = 1;',
    });
    // `vp pack --env.FROM_CLI=cli`
    const flags: InlineConfig = { env: { FROM_CLI: 'cli' } };

    const configs = await expandWorkspaceConfigs(
      { cwd: root, workspace: ['packages/*'], env: { FROM_ROOT: 'root' } },
      { flags, loadPackageConfigs: async () => [{ env: { FROM_PACKAGE: 'package' } }] },
    );

    expect(configs).toHaveLength(1);
    // A nested flag adds to the objects of both blocks.
    expect(configs[0].env).toEqual({
      FROM_ROOT: 'root',
      FROM_PACKAGE: 'package',
      FROM_CLI: 'cli',
    });
  });

  it('expands a package pack array into one config per element', async () => {
    const root = createProject({
      'package.json': packageJson('root'),
      'packages/a/package.json': packageJson('a'),
      'packages/a/src/node.ts': 'export const a = 1;',
      'packages/a/src/browser.ts': 'export const a = 2;',
    });

    const configs = await expandWorkspaceConfigs(
      { cwd: root, workspace: ['packages/*'] },
      {
        loadPackageConfigs: async () => [
          { entry: ['src/node.ts'], platform: 'node' },
          { entry: ['src/browser.ts'], platform: 'browser' },
        ],
      },
    );

    expect(configs.map((config) => config.platform)).toEqual(['node', 'browser']);
    for (const config of configs) {
      expect(relativePosix(root, config.cwd ?? '')).toBe('packages/a');
    }
  });
});

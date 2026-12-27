import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PackageManager } from '../../types/index.ts';
import type { JsonObject } from '../../utils/json.ts';
import { writeJsonFile } from '../../utils/json.ts';
import { downloadPackageManager } from '../../utils/prompts.ts';
import { withProjectPackageManager } from '../utils.ts';
import { makeWorkspaceInfo } from './workspace-fixture.ts';

vi.mock(import('../../utils/prompts.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  downloadPackageManager: vi.fn<typeof downloadPackageManager>(async (name, version) => ({
    name,
    version,
    installDir: '',
    binPrefix: '',
    binPaths: {},
    packageName: name,
  })),
}));

const download = vi.mocked(downloadPackageManager);

const devEngines = (name: string, version: string) => ({
  devEngines: { packageManager: { name, version, onFail: 'error' } },
});

describe('withProjectPackageManager', () => {
  let cwd: string;
  let projectDir: string;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-create-project-pm-'));
    projectDir = path.join(cwd, 'demo');
    fs.mkdirSync(projectDir);
    download.mockClear();
  });

  afterEach(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  const adopt = async (
    {
      packageManager,
      override,
      launcher,
    }: { packageManager: PackageManager; override?: string; launcher?: { binPrefix: string } },
    manifest: JsonObject,
    { isDefault = true, files = {} }: { isDefault?: boolean; files?: Record<string, string> } = {},
  ) => {
    writeJsonFile(path.join(projectDir, 'package.json'), { name: 'demo', ...manifest });
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(projectDir, name), content);
    }
    const workspace = makeWorkspaceInfo(cwd, {
      isMonorepo: false,
      packageManager,
      packageManagerVersion: '1.0.0',
      packageManagerOverride: override,
      downloadPackageManager: {
        name: packageManager,
        version: '1.0.0',
        installDir: '',
        binPrefix: '',
        binPaths: {},
        packageName: packageManager,
        ...launcher,
      },
    });
    const result = await withProjectPackageManager(workspace, projectDir, {
      interactive: false,
      silent: true,
      isDefault,
    });
    // Only the package manager changes. `vp create` still resolves paths from its own directory.
    expect(result.rootDir).toBe(cwd);
    // The migration reads the version of the download.
    expect(result.downloadPackageManager.version).toBe(result.packageManagerVersion);
    return result;
  };

  const select = async (...args: Parameters<typeof adopt>) => {
    const { packageManager, packageManagerVersion } = await adopt(...args);
    return `${packageManager}@${packageManagerVersion}`;
  };

  it.each([
    [PackageManager.pnpm, devEngines('npm', '10.9.9'), 'npm@10.9.9'],
    [PackageManager.npm, { packageManager: 'pnpm@10.18.0' }, 'pnpm@10.18.0'],
    // Another version of the same package manager can need other settings.
    [PackageManager.pnpm, { packageManager: 'pnpm@9.15.9' }, 'pnpm@9.15.9'],
  ] as const)(
    'replaces %s with the declaration of the project: %j',
    async (packageManager, manifest, expected) => {
      // The declaration stays in the project, so it also replaces a choice of the user.
      for (const isDefault of [true, false]) {
        expect(await select({ packageManager }, manifest, { isDefault })).toBe(expected);
      }
      // The npm config of the project selects the registry, as in `vp install`.
      expect(download.mock.lastCall?.[4]).toBe(projectDir);
    },
  );

  it('downloads the release that the hash of the declaration pins', async () => {
    const manifest = { packageManager: 'pnpm@10.18.0+sha512.abc' };
    expect(await select({ packageManager: PackageManager.npm }, manifest)).toBe('pnpm@10.18.0');
    expect(download.mock.lastCall?.[5]).toBe('sha512.abc');
  });

  it('keeps the `VP_PACKAGE_MANAGER` override', async () => {
    const override = 'pnpm@1.0.0+sha512.abc';
    expect(
      await select({ packageManager: PackageManager.pnpm, override }, devEngines('npm', '10.9.9')),
    ).toBe('pnpm@1.0.0');
    expect(download).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing', {}],
    ['an unsupported package manager', { packageManager: 'vlt@1.0.0' }],
  ])('keeps the package manager when the project declares %s', async (_, manifest) => {
    expect(await select({ packageManager: PackageManager.pnpm }, manifest)).toBe('pnpm@1.0.0');
    expect(download).not.toHaveBeenCalled();
  });

  it('lets a lockfile replace only the default package manager', async () => {
    const files = { 'package-lock.json': '' };
    const pnpm = { packageManager: PackageManager.pnpm };
    expect(await select(pnpm, {}, { files, isDefault: false })).toBe('pnpm@1.0.0');
    expect(download).not.toHaveBeenCalled();
    expect(await select(pnpm, {}, { files })).toMatch(/^npm@/);
  });

  it('keeps the resolved version when the lockfile matches', async () => {
    expect(
      await select(
        { packageManager: PackageManager.npm },
        {},
        { files: { 'package-lock.json': '' } },
      ),
    ).toBe('npm@1.0.0');
    expect(download).not.toHaveBeenCalled();
  });

  it('does not let a settings file replace the default package manager', async () => {
    const files = { 'pnpm-workspace.yaml': 'allowBuilds:\n  esbuild: true\n' };
    const npm = { packageManager: PackageManager.npm };
    expect(await select(npm, {}, { files })).toBe('npm@1.0.0');
    expect(download).not.toHaveBeenCalled();
    expect(await select(npm, {}, { files: { ...files, 'pnpm-lock.yaml': '' } })).toMatch(/^pnpm@/);
  });

  describe('with a `yarnPath` release', () => {
    const files = { 'yarn.lock': '', '.yarnrc.yml': 'yarnPath: .yarn/releases/yarn-3.8.7.cjs\n' };
    let launcher: { binPrefix: string };

    beforeEach(() => {
      // Yarn reports the version of the release that `yarnPath` selects.
      const binPrefix = path.join(cwd, 'bin');
      fs.mkdirSync(binPrefix);
      fs.writeFileSync(path.join(binPrefix, 'yarn'), '#!/bin/sh\necho 3.8.7\n', { mode: 0o755 });
      fs.writeFileSync(path.join(binPrefix, 'yarn.cmd'), '@echo 3.8.7\r\n');
      launcher = { binPrefix };
      download.mockImplementation(async (name, version) => ({
        name,
        version,
        installDir: '',
        binPaths: {},
        packageName: name,
        ...launcher,
      }));
    });

    it('returns the version that runs in the project', async () => {
      const pnpm = { packageManager: PackageManager.pnpm };
      expect(await select(pnpm, {}, { files })).toBe('yarn@3.8.7');
      expect(await select(pnpm, { packageManager: 'yarn@4.19.0' }, { files })).toBe('yarn@3.8.7');
    });

    it('keeps the version of the launcher for the pin', async () => {
      // `vp install` starts the pinned Yarn, which is then the one that is already on disk.
      const yarn = { packageManager: PackageManager.yarn, launcher };
      expect(await adopt(yarn, {}, { files })).toMatchObject({
        packageManagerVersion: '3.8.7',
        packageManagerPinVersion: '1.0.0',
      });
    });

    it('also applies to the Yarn that the user selects', async () => {
      const yarn = { packageManager: PackageManager.yarn, launcher };
      expect(await select(yarn, {}, { files, isDefault: false })).toBe('yarn@3.8.7');
      const override = 'yarn@1.0.0';
      expect(await select({ ...yarn, override }, {}, { files })).toBe('yarn@3.8.7');
      expect(download).not.toHaveBeenCalled();
    });
  });
});

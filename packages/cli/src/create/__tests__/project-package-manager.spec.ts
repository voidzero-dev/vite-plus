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

  const select = async (
    { packageManager, override }: { packageManager: PackageManager; override?: string },
    manifest: JsonObject,
    { isDefault = true, lockfile }: { isDefault?: boolean; lockfile?: string } = {},
  ) => {
    writeJsonFile(path.join(projectDir, 'package.json'), { name: 'demo', ...manifest });
    if (lockfile) {
      fs.writeFileSync(path.join(projectDir, lockfile), '');
    }
    const workspace = makeWorkspaceInfo(cwd, {
      isMonorepo: false,
      packageManager,
      packageManagerVersion: '1.0.0',
      packageManagerOverride: override,
    });
    const result = await withProjectPackageManager(workspace, projectDir, {
      interactive: false,
      silent: true,
      isDefault,
    });
    // Only the package manager changes. `vp create` still resolves paths from its own directory.
    expect(result.rootDir).toBe(cwd);
    return `${result.packageManager}@${result.packageManagerVersion}`;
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
    const lockfile = 'package-lock.json';
    const pnpm = { packageManager: PackageManager.pnpm };
    expect(await select(pnpm, {}, { lockfile, isDefault: false })).toBe('pnpm@1.0.0');
    expect(download).not.toHaveBeenCalled();
    expect(await select(pnpm, {}, { lockfile })).toMatch(/^npm@/);
  });

  it('keeps the resolved version when the lockfile matches', async () => {
    expect(
      await select({ packageManager: PackageManager.npm }, {}, { lockfile: 'package-lock.json' }),
    ).toBe('npm@1.0.0');
    expect(download).not.toHaveBeenCalled();
  });
});

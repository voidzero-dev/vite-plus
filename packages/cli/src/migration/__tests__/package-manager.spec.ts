import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { systemPackageManager } from '../../../binding/index.js';
import { PackageManager } from '../../types/index.ts';
import type { JsonObject } from '../../utils/json.ts';
import { readJsonFile, writeJsonFile } from '../../utils/json.ts';
import { downloadPackageManager, upgradeYarn } from '../../utils/prompts.ts';
import { detectWorkspace } from '../../utils/workspace.ts';
import {
  downloadSupportedPackageManager,
  withSystemPackageManagerVersion,
  withYarnPathVersion,
} from '../package-manager.ts';

vi.mock(import('../../utils/prompts.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  downloadPackageManager: vi.fn<typeof downloadPackageManager>(),
  upgradeYarn: vi.fn<typeof upgradeYarn>(),
}));

// The binding reads its environment once, so a test cannot select a system Yarn.
vi.mock(import('../../../binding/index.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  systemPackageManager: vi.fn<typeof systemPackageManager>(),
}));

const download = vi.mocked(downloadPackageManager);
const upgrade = vi.mocked(upgradeYarn);
const system = vi.mocked(systemPackageManager);

/** The Yarn that a project without a declaration gets. */
const DEFAULT_YARN = '4.19.0';
/** The Yarn that `yarn set version stable` selects. */
const UPGRADED_YARN = '4.20.0';

const yarn = (version: string) => ({ packageManager: `yarn@${version}` });
const yarnDevEngines = (version: string) => ({
  devEngines: { packageManager: { name: 'yarn', version } },
});
const lockfile = { 'yarn.lock': '' };

describe('the package manager of a migration', () => {
  let dir: string;
  let projectDir: string;

  beforeEach(() => {
    vi.stubEnv('YARN_IGNORE_PATH', undefined);
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-migrate-pm-')));
    projectDir = path.join(dir, 'project');
    fs.mkdirSync(projectDir);
    download.mockReset();
    upgrade.mockReset();
    system.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Write a project, and let a fake launcher report the release that `yarnPath` selects. */
  const project = (manifest: JsonObject, files: Record<string, string>, yarnPath?: string) => {
    let selected = yarnPath;
    // Like `yarn set version stable`, pin the latest release and select it.
    upgrade.mockImplementation(async () => {
      const file = path.join(projectDir, 'package.json');
      writeJsonFile(file, { ...readJsonFile(file), ...yarn(UPGRADED_YARN) });
      selected &&= UPGRADED_YARN;
      return true;
    });
    writeJsonFile(path.join(projectDir, 'package.json'), { name: 'project', ...manifest });
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(projectDir, name), content);
    }
    if (yarnPath) {
      fs.appendFileSync(
        path.join(projectDir, '.yarnrc.yml'),
        `yarnPath: .yarn/releases/yarn-${yarnPath}.cjs\n`,
      );
    }
    download.mockImplementation(async (name, version) => {
      const launcher = version === 'default' ? DEFAULT_YARN : version;
      const binPrefix = path.join(dir, 'bin');
      fs.mkdirSync(binPrefix, { recursive: true });
      const runs = selected ?? launcher;
      fs.writeFileSync(path.join(binPrefix, 'yarn'), `#!/bin/sh\necho ${runs}\n`, { mode: 0o755 });
      fs.writeFileSync(path.join(binPrefix, 'yarn.cmd'), `@echo ${runs}\r\n`);
      return {
        name,
        version: launcher,
        installDir: dir,
        binPrefix,
        binPaths: { yarn: path.join(binPrefix, 'yarn') },
        packageName: name,
      };
    });
  };

  const prepare = async () => {
    const workspace = await withYarnPathVersion(await detectWorkspace(projectDir), false);
    const result = await downloadSupportedPackageManager({
      workspace,
      packageManager: workspace.packageManager ?? PackageManager.pnpm,
      interactive: false,
      updateMigrationProgress: () => {},
      failMigrationProgress: () => {},
    });
    return { workspace, version: result.version };
  };

  it.each([
    ['an undeclared Yarn', {}, '3.8.7'],
    ['a declared Yarn 4', yarn('4.19.0'), '3.8.7'],
    // The launcher alone selects the automatic upgrade, but Yarn 3 stays untouched.
    ['a declared Yarn 4 before catalogs', yarn('4.5.0'), '3.8.7'],
    ['an older launcher', yarn('1.22.22'), '4.19.0'],
    ['a launcher before catalogs', yarn('4.5.0'), '4.19.0'],
  ] as const)('uses the release that `yarnPath` selects for %s', async (_, manifest, yarnPath) => {
    project(manifest, lockfile, yarnPath);
    const { workspace, version } = await prepare();
    expect(version).toBe(yarnPath);
    // The checks before the download read the version of the workspace.
    expect(workspace.packageManagerVersion).toBe(yarnPath);
    expect(upgrade).not.toHaveBeenCalled();
    // The launcher stays the one that the project selects, and one download is enough.
    expect(download.mock.calls.map((args) => args[1])).toEqual([
      'packageManager' in manifest ? manifest.packageManager.slice('yarn@'.length) : 'default',
    ]);
  });

  it.each([
    ['a Yarn 1 lockfile', {}, '1.x'],
    ['a newer lockfile', {}, 'default'],
    // `VP_PACKAGE_MANAGER` and `vp env default` can name a version with a hash.
    ['a selected version', {}, '4.12.0'],
    ['a declaration without a version', { devEngines: { packageManager: 'yarn' } }, 'default'],
  ] as const)('uses the version of the system Yarn for %s', async (_, manifest, version) => {
    project(manifest, lockfile);
    const workspace = {
      ...(await detectWorkspace(projectDir)),
      packageManager: PackageManager.yarn,
      packageManagerVersion: version,
      packageManagerHash: 'sha512.abc',
    };
    system.mockResolvedValue({ version: '4.19.0' });
    expect(await withSystemPackageManagerVersion(workspace)).toEqual({
      ...workspace,
      packageManagerVersion: '4.19.0',
      // The hash belongs to the other version.
      packageManagerHash: undefined,
    });
    expect(system).toHaveBeenCalledWith('yarn', projectDir);

    // Corepack must download Yarn before it can report the version.
    system.mockResolvedValue({});
    expect(await withSystemPackageManagerVersion(workspace)).toEqual({
      ...workspace,
      hasUnknownPackageManagerVersion: true,
    });

    // Vite+ downloads Yarn, or no Yarn exists.
    system.mockResolvedValue(null);
    expect(await withSystemPackageManagerVersion(workspace)).toBe(workspace);
  });

  it('keeps a declared version, because the system Yarn follows or rejects it', async () => {
    project(yarn('4.12.0'), lockfile);
    const workspace = await detectWorkspace(projectDir);
    expect(await withSystemPackageManagerVersion(workspace)).toBe(workspace);
    expect(system).not.toHaveBeenCalled();
  });

  it('downloads nothing for the early checks without a `yarnPath`', async () => {
    project({}, lockfile);
    const workspace = await detectWorkspace(projectDir);
    expect(await withYarnPathVersion(workspace, false)).toBe(workspace);
    expect(download).not.toHaveBeenCalled();
    expect((await prepare()).version).toBe(DEFAULT_YARN);
  });

  it('passes the hash of the declaration, so that the install shares the download', async () => {
    project({ packageManager: 'pnpm@10.18.0+sha512.abc' }, {});
    expect((await prepare()).version).toBe('10.18.0');
    expect(download.mock.lastCall?.slice(0, 2)).toEqual(['pnpm', '10.18.0']);
    expect(download.mock.lastCall?.[5]).toBe('sha512.abc');
  });

  it.each([
    ['the launcher', yarn('4.5.0'), undefined],
    ['the launcher and `yarnPath`', yarn('4.5.0'), '4.5.0'],
    ['only `yarnPath`', yarn('4.19.0'), '4.5.0'],
  ] as const)('upgrades a declared Yarn when %s has no catalogs', async (_, manifest, yarnPath) => {
    project(manifest, lockfile, yarnPath);
    // The install runs the new release, so the settings must fit it.
    expect((await prepare()).version).toBe(UPGRADED_YARN);
    // PATH can have another Yarn, or none.
    expect(upgrade.mock.calls.map((args) => args.slice(0, 2))).toEqual([
      [projectDir, path.join(dir, 'bin', 'yarn')],
    ]);
  });

  it('keeps the version of the old Yarn if the upgrade fails', async () => {
    project(yarn('4.5.0'), lockfile, '4.5.0');
    upgrade.mockImplementation(async () => false);
    expect((await prepare()).version).toBe('4.5.0');
    expect(upgrade).toHaveBeenCalledOnce();
  });

  // `yarn set version` writes only the `packageManager` field.
  it.each([
    ['no declaration', {}, '4.5.0'],
    ['a `devEngines` declaration', yarnDevEngines('4.18.1'), '4.5.0'],
    ['a `devEngines` declaration and no `yarnPath`', yarnDevEngines('4.5.0'), undefined],
    ['both declarations', { ...yarn('4.18.1'), ...yarnDevEngines('4.18.1') }, '4.5.0'],
  ] as const)('keeps the Yarn release of a project with %s', async (_, manifest, yarnPath) => {
    project(manifest, lockfile, yarnPath);
    expect((await prepare()).version).toBe('4.5.0');
    expect(upgrade).not.toHaveBeenCalled();
  });
});

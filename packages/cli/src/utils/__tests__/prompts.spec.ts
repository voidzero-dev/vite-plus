import { describe, expect, it, vi } from 'vitest';

import { downloadPackageManager as downloadPackageManagerBinding } from '../../../binding/index.js';
import { PackageManager } from '../../types/index.ts';
import {
  downloadPackageManager,
  resolveGitInit,
  shouldRelaxStrictDepBuildsForAutoInstall,
} from '../prompts.ts';

vi.mock(import('../../../binding/index.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  downloadPackageManager: vi.fn<typeof downloadPackageManagerBinding>(),
}));

describe('downloadPackageManager', () => {
  it('forwards the target workspace directory to the native binding', async () => {
    const result = {
      name: 'pnpm',
      version: '11.24.0',
      installDir: '/cache/pnpm',
      binPrefix: '/cache/pnpm/bin',
      binPaths: {},
      packageName: 'pnpm',
    };
    vi.mocked(downloadPackageManagerBinding).mockResolvedValueOnce(result);
    expect(
      await downloadPackageManager(PackageManager.pnpm, 'latest', false, true, '/target/workspace'),
    ).toBe(result);
    expect(downloadPackageManagerBinding).toHaveBeenLastCalledWith({
      name: 'pnpm',
      version: 'latest',
      cwd: '/target/workspace',
      expectedHash: undefined,
    });
  });

  it('preserves the integrity hash from a package manager override', async () => {
    vi.mocked(downloadPackageManagerBinding).mockResolvedValueOnce({
      name: 'pnpm',
      version: '10.6.1',
      installDir: '/cache/pnpm',
      binPrefix: '/cache/pnpm/bin',
      binPaths: {},
      packageName: 'pnpm',
    });
    await downloadPackageManager(
      PackageManager.pnpm,
      '10.6.1',
      false,
      true,
      '/target/workspace',
      'sha512.0123456789abcdef',
    );
    expect(downloadPackageManagerBinding).toHaveBeenLastCalledWith({
      name: 'pnpm',
      version: '10.6.1',
      cwd: '/target/workspace',
      expectedHash: 'sha512.0123456789abcdef',
    });
  });
});

describe('resolveGitInit', () => {
  it('never initializes git when adding a package to an existing monorepo', async () => {
    // A sub-package shares the monorepo's repository, so git setup must be
    // skipped even if `--git` is forced — and no interactive prompt is shown.
    expect(await resolveGitInit({ git: true, interactive: true }, true)).toBe(false);
    expect(await resolveGitInit({ git: undefined, interactive: true }, true)).toBe(false);
    expect(await resolveGitInit({ git: undefined, interactive: false }, true)).toBe(false);
  });

  it('respects the git option for a new standalone project', async () => {
    expect(await resolveGitInit({ git: true, interactive: false }, false)).toBe(true);
    expect(await resolveGitInit({ git: false, interactive: false }, false)).toBe(false);
    // non-interactive default is no git
    expect(await resolveGitInit({ git: undefined, interactive: false }, false)).toBe(false);
  });
});

describe('shouldRelaxStrictDepBuildsForAutoInstall', () => {
  it('returns true for pnpm >= 11.0.0', () => {
    expect(shouldRelaxStrictDepBuildsForAutoInstall(PackageManager.pnpm, '11.0.0')).toBe(true);
    expect(shouldRelaxStrictDepBuildsForAutoInstall(PackageManager.pnpm, '11.0.8')).toBe(true);
    expect(shouldRelaxStrictDepBuildsForAutoInstall(PackageManager.pnpm, '12.0.0')).toBe(true);
  });

  it('returns false for pnpm < 11.0.0', () => {
    expect(shouldRelaxStrictDepBuildsForAutoInstall(PackageManager.pnpm, '10.33.2')).toBe(false);
    expect(shouldRelaxStrictDepBuildsForAutoInstall(PackageManager.pnpm, '9.5.0')).toBe(false);
  });

  it('returns false for non-pnpm package managers', () => {
    expect(shouldRelaxStrictDepBuildsForAutoInstall(PackageManager.npm, '11.0.0')).toBe(false);
    expect(shouldRelaxStrictDepBuildsForAutoInstall(PackageManager.yarn, '11.0.0')).toBe(false);
    expect(shouldRelaxStrictDepBuildsForAutoInstall(PackageManager.bun, '11.0.0')).toBe(false);
  });

  it('returns false when version is unknown or unparsable', () => {
    expect(shouldRelaxStrictDepBuildsForAutoInstall(PackageManager.pnpm, undefined)).toBe(false);
    expect(shouldRelaxStrictDepBuildsForAutoInstall(PackageManager.pnpm, 'latest')).toBe(false);
    expect(shouldRelaxStrictDepBuildsForAutoInstall(PackageManager.pnpm, '')).toBe(false);
  });

  it('returns false when packageManager is undefined', () => {
    expect(shouldRelaxStrictDepBuildsForAutoInstall(undefined, '11.0.0')).toBe(false);
  });

  it('coerces non-strict semver pnpm versions', () => {
    expect(shouldRelaxStrictDepBuildsForAutoInstall(PackageManager.pnpm, 'v11.0.0')).toBe(true);
    expect(shouldRelaxStrictDepBuildsForAutoInstall(PackageManager.pnpm, '11')).toBe(true);
    expect(shouldRelaxStrictDepBuildsForAutoInstall(PackageManager.pnpm, '10')).toBe(false);
  });
});

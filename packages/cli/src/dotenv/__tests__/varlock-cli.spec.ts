import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getPackageManagerOverride } from '../../../binding/index.js';
import { installArgs, installCommand } from '../varlock-cli.ts';
import { supportedVarlockRange } from '../varlock.ts';

// The binding reads the environment once per process.
vi.mock(import('../../../binding/index.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  getPackageManagerOverride: vi.fn<typeof getPackageManagerOverride>(),
}));

describe('installArgs', () => {
  const dependency = `varlock@${supportedVarlockRange()}`;
  let dir: string;

  beforeEach(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-install-args-')));
    vi.mocked(getPackageManagerOverride).mockReturnValue(null);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeWorkspace(packageManager: string): void {
    const packageJson = { packageManager, workspaces: ['apps/*'] };
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(packageJson));
  }

  it('has -w at the root of a Yarn 1 workspace', async () => {
    writeWorkspace('yarn@1.22.22');
    expect(await installArgs(dir)).toEqual(['add', '-w', dependency]);
    expect(await installCommand(dir)).toBe(`vp add -w "${dependency}"`);
  });

  it('follows the package manager that VP_PACKAGE_MANAGER selects', async () => {
    writeWorkspace('yarn@4.9.2');
    expect(await installArgs(dir)).toEqual(['add', dependency]);
    vi.mocked(getPackageManagerOverride).mockReturnValue({ name: 'yarn', version: '1.22.22' });
    expect(await installArgs(dir)).toEqual(['add', '-w', dependency]);

    writeWorkspace('yarn@1.22.22');
    for (const name of ['bun', 'npm', 'pnpm']) {
      vi.mocked(getPackageManagerOverride).mockReturnValue({ name, version: 'latest' });
      expect(await installArgs(dir)).toEqual(['add', dependency]);
      expect(await installCommand(dir)).toBe(`vp add "${dependency}"`);
    }
  });

  it('uses the package manager of package.json when VP_PACKAGE_MANAGER is invalid', async () => {
    writeWorkspace('yarn@1.22.22');
    vi.mocked(getPackageManagerOverride).mockImplementation(() => {
      throw new Error('Invalid package manager');
    });
    expect(await installCommand(dir)).toBe(`vp add -w "${dependency}"`);
  });
});

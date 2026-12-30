import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getPackageManagerOverride } from '../../../binding/index.js';
import { installArgs, installCommand, possibleApps } from '../varlock-cli.ts';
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

describe('possibleApps', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-possible-apps-')));
    vi.mocked(getPackageManagerOverride).mockReturnValue(null);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(...files: Array<string>): void {
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), file.endsWith('.json') ? '{}' : '');
    }
  }

  /** The apps for the directory `cwd`, as paths from the root. */
  async function appsFor(cwd: string): Promise<Array<string>> {
    const apps = await possibleApps(path.join(dir, cwd));
    return apps.map((app) => path.relative(dir, app).replaceAll('\\', '/') || '.');
  }

  it('are the packages of the workspace', async () => {
    write('apps/web/package.json', 'packages/ui/package.json', 'other/package.json', 'env/.env');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ workspaces: ['.', 'apps/*', 'packages/*'] }),
    );
    for (const cwd of ['.', 'env', 'apps/web']) {
      // The root can be an app too, with its `envDir` in a package.
      expect(await appsFor(cwd)).toEqual(['.', 'apps/web', 'packages/ui']);
    }
  });

  it('are also the directories with a Vite config in the workspace', async () => {
    write('apps/web/package.json', 'apps/web/client/vite.config.ts', 'site/vite.config.ts');
    fs.writeFileSync(path.join(dir, 'package.json'), '{ "workspaces": ["apps/*"] }');
    const expected = ['.', 'apps/web', 'apps/web/client', 'site'];
    for (const cwd of ['.', 'apps/web']) {
      expect(await appsFor(cwd)).toEqual(expected);
    }
  });

  it('are the directories with a Vite config near the directory without a workspace', async () => {
    write('repo/web/vite.config.ts', 'repo/apps/admin/vite.config.mts', 'repo/env/.env');
    write('repo/a/b/c/vite.config.ts', 'repo/node_modules/x/vite.config.ts', 'vite.config.ts');
    write('repo/web/vite.config.js', 'next/vite.config.ts');
    expect(await appsFor('repo')).toEqual(['repo/apps/admin', 'repo/web']);
    expect(await appsFor('repo/env')).toEqual([]);
    // Only a repository says that the directories next to it belong to the project.
    fs.mkdirSync(path.join(dir, 'repo/.git'));
    expect(await appsFor('repo')).toEqual(['repo/apps/admin', 'repo/web']);
    expect(await appsFor('repo/env')).toEqual(['repo', 'repo/apps/admin', 'repo/web']);
  });

  it('are also those below the project, for a directory deep in it', async () => {
    write('package.json', 'web/vite.config.ts', 'config/env/.env');
    expect(await appsFor('config/env')).toEqual(['.', 'web']);
  });

  it('are not those in another repository', async () => {
    // A home directory with its dotfiles in Git, for example.
    write('api/package.json', 'shop/vite.config.ts', 'shop/web/vite.config.ts');
    for (const directory of ['.git', 'api/.git', 'shop/.git']) {
      fs.mkdirSync(path.join(dir, directory));
    }
    expect(await appsFor('api')).toEqual([]);
  });
});

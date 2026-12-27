import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pack, resolvePackBin } from '../resolve-pack.ts';
import {
  CORE_VERSION,
  writeCli,
  writeCore,
  writePackageJson,
  writeRolldown,
} from './vite-plus-fixture.ts';

// A `vite-plus` installation with its pack entry and the core that its `vite` alias selects.
function writeInstallation(directory: string, coreVersion = CORE_VERSION): void {
  writeCli(directory, undefined, `npm:@voidzero-dev/vite-plus-core@${coreVersion}`);
  writeCore(join(directory, 'node_modules', 'vite'), undefined, coreVersion);
  mkdirSync(join(directory, 'dist'), { recursive: true });
  writeFileSync(packBin(directory), '');
}

function packBin(installation: string): string {
  return join(installation, 'dist', 'pack-bin.js');
}

function link(target: string, path: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  symlinkSync(target, path, 'junction');
}

describe('resolvePackBin', () => {
  let root: string;
  // The installation that runs `vp run` at the workspace root.
  let cli: string;
  // The installation that pnpm creates for a package with other peer versions.
  let instance: string;
  let pkg: string;

  const resolveFrom = (cwd: string) => resolvePackBin(cwd, join(cli, 'dist'));
  const resolvePack = () => pack(null, { cwd: pkg, args: [], useProjectVite: false });

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'vp-pack-resolver-')));
    cli = join(root, 'store', 'vite-plus_typescript@6', 'vite-plus');
    instance = join(root, 'store', 'vite-plus_typescript@7', 'vite-plus');
    writeInstallation(cli);
    writeInstallation(instance);
    const workspace = join(root, 'workspace');
    link(cli, join(workspace, 'node_modules', 'vite-plus'));
    pkg = join(workspace, 'packages', 'model');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("starts the pack entry of the package's own installation", () => {
    link(instance, join(pkg, 'node_modules', 'vite-plus'));

    expect(resolveFrom(pkg)).toBe(packBin(instance));
    expect(resolveFrom(join(pkg, 'src'))).toBe(packBin(instance));
  });

  it('keeps the running installation when the package resolves it', () => {
    // The package inherits the workspace root's installation through its symlink.
    expect(resolveFrom(pkg)).toBe(packBin(cli));
    link(cli, join(pkg, 'node_modules', 'vite-plus'));
    expect(resolveFrom(pkg)).toBe(packBin(cli));
  });

  it('keeps the running installation when the other one has no pack entry', () => {
    link(instance, join(pkg, 'node_modules', 'vite-plus'));
    rmSync(packBin(instance));

    expect(resolveFrom(pkg)).toBe(packBin(cli));
  });

  it('keeps the running installation when the project resolves no vite-plus', () => {
    // pnpm injects NODE_PATH, which can supply an unrelated vite-plus.
    // Resolve in a process without global search paths.
    const binPath = execFileSync(
      process.execPath,
      [
        '--no-global-search-paths',
        '--input-type=module',
        '--eval',
        `import { resolvePackBin } from ${JSON.stringify(new URL('../resolve-pack.ts', import.meta.url).href)};
         process.stdout.write(resolvePackBin(${JSON.stringify(join(root, 'standalone'))}, ${JSON.stringify(join(cli, 'dist'))}));`,
      ],
      { encoding: 'utf8' },
    );
    expect(binPath).toBe(packBin(cli));
  });

  describe('the Vite that supplies Rolldown', () => {
    beforeEach(() => {
      link(instance, join(pkg, 'node_modules', 'vite-plus'));
    });

    it('checks core against the alias of the selected installation', async () => {
      writeInstallation(instance, '0.0.0-instance');
      await expect(resolvePack()).resolves.toMatchObject({ binPath: packBin(instance) });

      writeCore(join(instance, 'node_modules', 'vite'), undefined, '0.0.0-stale');
      await expect(resolvePack()).rejects.toThrow('found @voidzero-dev/vite-plus-core@0.0.0-stale');
    });

    it('accepts an upstream Vite that depends on Rolldown', async () => {
      const vite = join(instance, 'node_modules', 'vite');
      writeCore(vite, 'vite', '8.4.6');
      writeRolldown(join(vite, 'node_modules', 'rolldown'));
      await expect(resolvePack()).resolves.toMatchObject({ binPath: packBin(instance) });
    });

    it('rejects a stale core in the project but accepts another Vite', async () => {
      const vite = join(pkg, 'node_modules', 'vite');
      writePackageJson(pkg, { devDependencies: { vite: '7.3.8' } });
      writeCore(vite, 'vite', '7.3.8');
      await expect(resolvePack()).resolves.toMatchObject({ binPath: packBin(instance) });

      writeCore(vite, undefined, '0.0.0-stale');
      await expect(resolvePack()).rejects.toThrow('found @voidzero-dev/vite-plus-core@0.0.0-stale');
    });
  });
});

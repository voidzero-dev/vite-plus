import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import corePkg from '../../../core/package.json' with { type: 'json' };
import cliPkg from '../../package.json' with { type: 'json' };
import { resolveCore } from '../resolve-core.ts';
import { resolvePackBin } from '../resolve-pack.ts';
import type { JsonObject } from '../utils/json-value.ts';

const CORE_VERSION = corePkg.version;

function writePackageJson(directory: string, manifest: JsonObject): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest));
}

// A `vite-plus` installation with its pack entry and the core that its `vite` alias selects.
function writeInstallation(directory: string, coreVersion = CORE_VERSION): void {
  writePackageJson(directory, {
    name: 'vite-plus',
    version: cliPkg.version,
    dependencies: { vite: `npm:@voidzero-dev/vite-plus-core@${coreVersion}` },
    exports: { './package.json': './package.json' },
  });
  mkdirSync(join(directory, 'dist'), { recursive: true });
  writeFileSync(join(directory, 'dist', 'pack-bin.js'), '');
  const core = join(directory, 'node_modules', 'vite');
  writePackageJson(core, {
    name: '@voidzero-dev/vite-plus-core',
    version: coreVersion,
    exports: { './pack': './pack.js', './package.json': './package.json' },
  });
  writeFileSync(join(core, 'pack.js'), '');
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
  let workspace: string;
  let pkg: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'vp-pack-resolver-')));
    cli = join(root, 'store', 'vite-plus_typescript@6', 'vite-plus');
    instance = join(root, 'store', 'vite-plus_typescript@7', 'vite-plus');
    writeInstallation(cli);
    writeInstallation(instance);
    workspace = join(root, 'workspace');
    writePackageJson(workspace, { devDependencies: { 'vite-plus': cliPkg.version } });
    link(cli, join(workspace, 'node_modules', 'vite-plus'));
    pkg = join(workspace, 'packages', 'model');
    writePackageJson(pkg, { devDependencies: { 'vite-plus': cliPkg.version } });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("starts the pack entry of the package's own installation", () => {
    link(instance, join(pkg, 'node_modules', 'vite-plus'));
    const src = join(pkg, 'src');
    mkdirSync(src);

    expect(resolvePackBin(pkg, join(cli, 'dist'))).toBe(join(instance, 'dist', 'pack-bin.js'));
    expect(resolvePackBin(src, join(cli, 'dist'))).toBe(join(instance, 'dist', 'pack-bin.js'));
  });

  it('keeps the running installation when the package resolves it', () => {
    // The package inherits the workspace root's installation through its symlink.
    expect(resolvePackBin(pkg, join(cli, 'dist'))).toBe(join(cli, 'dist', 'pack-bin.js'));
    link(cli, join(pkg, 'node_modules', 'vite-plus'));
    expect(resolvePackBin(pkg, join(cli, 'dist'))).toBe(join(cli, 'dist', 'pack-bin.js'));
  });

  it('keeps the running installation when the other one has no pack entry', () => {
    link(instance, join(pkg, 'node_modules', 'vite-plus'));
    rmSync(join(instance, 'dist', 'pack-bin.js'));

    expect(resolvePackBin(pkg, join(cli, 'dist'))).toBe(join(cli, 'dist', 'pack-bin.js'));
  });

  it('keeps the running installation when the project resolves no vite-plus', () => {
    const project = join(root, 'standalone');
    writePackageJson(project, {});
    // pnpm injects NODE_PATH, which can supply an unrelated vite-plus.
    // Resolve in a process without global search paths.
    expect(() =>
      execFileSync(process.execPath, [
        '--no-global-search-paths',
        '--input-type=module',
        '--eval',
        `import { strict as assert } from 'node:assert';
       import { resolvePackBin } from ${JSON.stringify(new URL('../resolve-pack.ts', import.meta.url).href)};
       assert.equal(
         resolvePackBin(${JSON.stringify(project)}, ${JSON.stringify(join(cli, 'dist'))}),
         ${JSON.stringify(join(cli, 'dist', 'pack-bin.js'))},
       );`,
      ]),
    ).not.toThrow();
  });

  it('validates the project core against the selected installation', () => {
    writeInstallation(instance, '0.0.0-instance');
    link(instance, join(pkg, 'node_modules', 'vite-plus'));
    writePackageJson(pkg, {
      devDependencies: {
        vite: 'npm:@voidzero-dev/vite-plus-core@0.0.0-instance',
        'vite-plus': cliPkg.version,
      },
    });
    writePackageJson(join(pkg, 'node_modules', 'vite'), {
      name: '@voidzero-dev/vite-plus-core',
      version: '0.0.0-instance',
    });

    const binPath = resolvePackBin(pkg, join(cli, 'dist'));
    expect(resolveCore('/pack', pkg, binPath)).toBe(
      join(instance, 'node_modules', 'vite', 'pack.js'),
    );
    // The running installation's core does not match the package's alias.
    expect(() => resolveCore('/pack', pkg, join(cli, 'dist', 'pack-bin.js'))).toThrow(
      'found @voidzero-dev/vite-plus-core@0.0.0-instance',
    );
  });
});

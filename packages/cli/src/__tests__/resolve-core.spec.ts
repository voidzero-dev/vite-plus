import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import cliPkg from '../../package.json' with { type: 'json' };
import { findSharedUpstreamVite, resolveCore } from '../resolve-core.ts';
import { CORE_VERSION, writeCli, writeCore, writePackageJson } from './vite-plus-fixture.ts';

describe('resolveCore', () => {
  let root: string;
  let project: string;
  let cliModule: string;
  let bundled: string;
  let projectCore: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'vp-core-resolver-')));
    project = join(root, 'project');
    writePackageJson(project, {
      devDependencies: { vite: `npm:@voidzero-dev/vite-plus-core@${CORE_VERSION}` },
    });
    cliModule = join(root, 'cli', 'dist', 'bin.js');
    bundled = join(root, 'cli', 'node_modules', 'vite');
    projectCore = join(project, 'node_modules', 'vite');
    writeCli(join(root, 'cli'));
    writeCore(bundled);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('supports a CLI installation without a project-level vite alias', () => {
    writePackageJson(project, { devDependencies: { 'vite-plus': cliPkg.version } });
    expect(resolveCore(project, cliModule)).toBe(join(bundled, 'index.js'));
  });

  it('ignores an upstream Vite peer hoisted by npm in a CLI-only project', () => {
    writePackageJson(project, { devDependencies: { 'vite-plus': cliPkg.version } });
    writeCore(projectCore, 'vite', '8.2.2');
    expect(resolveCore(project, cliModule)).toBe(join(bundled, 'index.js'));
  });

  it.each(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'])(
    'validates an explicit Vite declaration in %s from a project subdirectory',
    (field) => {
      writePackageJson(project, { [field]: { vite: '^8.0.0' } });
      writeCore(projectCore, 'vite', '8.2.2');
      const subdirectory = join(project, 'src');
      mkdirSync(subdirectory);
      expect(() => resolveCore(subdirectory, cliModule)).toThrow('found vite@8.2.2');
    },
  );

  it('keeps the same anchor as static exports when the project has a matching copy', () => {
    writeCore(projectCore);
    expect(resolveCore(project, cliModule)).toBe(join(bundled, 'index.js'));
  });

  it.each([
    ['0.0.0', '8.3.5999'],
    ['0.0.0-commit.1234567', '0.0.0-commit.1234567'],
  ])('uses the installed CLI manifest after repacking as %s', (version, coreVersion) => {
    writeCli(join(root, 'cli'), version, `npm:@voidzero-dev/vite-plus-core@${coreVersion}`);
    writeCore(bundled, '@voidzero-dev/vite-plus-core', coreVersion);
    writeCore(projectCore, '@voidzero-dev/vite-plus-core', coreVersion);
    expect(resolveCore(project, cliModule)).toBe(join(bundled, 'index.js'));
  });

  it.each(['project', 'bundled'])(
    'still rejects a mismatched %s core after repacking the CLI',
    (location) => {
      writeCli(join(root, 'cli'), '0.0.0', 'npm:@voidzero-dev/vite-plus-core@8.3.5999');
      writeCore(bundled, '@voidzero-dev/vite-plus-core', '8.3.5999');
      writeCore(location === 'project' ? projectCore : bundled);
      expect(() => resolveCore(project, cliModule)).toThrow(
        `Expected @voidzero-dev/vite-plus-core@8.3.5999, but found @voidzero-dev/vite-plus-core@${CORE_VERSION}`,
      );
    },
  );

  it('rejects a core that matches the CLI version instead of its alias', () => {
    writeCore(bundled, '@voidzero-dev/vite-plus-core', cliPkg.version);
    expect(() => resolveCore(project, cliModule)).toThrow(
      `Expected @voidzero-dev/vite-plus-core@${CORE_VERSION}, but found @voidzero-dev/vite-plus-core@${cliPkg.version}`,
    );
  });

  describe('with the repository workspace spec', () => {
    beforeEach(() => {
      writeCli(join(root, 'cli'), cliPkg.version, 'workspace:@voidzero-dev/vite-plus-core@*');
      writeCore(bundled, '@voidzero-dev/vite-plus-core', '0.0.0-any');
    });

    it('compares the project core with the core that the CLI resolves', () => {
      writeCore(projectCore, '@voidzero-dev/vite-plus-core', '0.0.0-any');
      expect(resolveCore(project, cliModule)).toBe(join(bundled, 'index.js'));
    });

    it('rejects a stale project core', () => {
      writeCore(projectCore, '@voidzero-dev/vite-plus-core', '0.0.0-stale');
      expect(() => resolveCore(project, cliModule)).toThrow(
        'Expected @voidzero-dev/vite-plus-core@0.0.0-any, but found @voidzero-dev/vite-plus-core@0.0.0-stale',
      );
    });

    it('rejects upstream Vite in the CLI dependency', () => {
      writeCore(bundled, 'vite', '8.2.2');
      expect(() => resolveCore(project, cliModule)).toThrow(
        'Expected @voidzero-dev/vite-plus-core, but found vite@8.2.2',
      );
    });
  });

  it('does not fall back to the project when the CLI dependency is missing', () => {
    writeCore(projectCore);
    rmSync(bundled, { recursive: true });
    // pnpm injects NODE_PATH, which can supply an unrelated Vite package.
    // Check the missing dependency in a process without global search paths.
    expect(() =>
      execFileSync(process.execPath, [
        '--no-global-search-paths',
        '--input-type=module',
        '--eval',
        `import { strict as assert } from 'node:assert';
       import { resolveCore } from ${JSON.stringify(new URL('../resolve-core.ts', import.meta.url).href)};
       assert.throws(
         () => resolveCore(${JSON.stringify(project)}, ${JSON.stringify(cliModule)}),
         /Could not resolve the bundled Vite/,
       );`,
      ]),
    ).not.toThrow();
  });

  it.each(['project', 'bundled'])('rejects upstream Vite in the %s dependency', (location) => {
    writeCore(location === 'project' ? projectCore : bundled, 'vite', '8.2.2');
    expect(() => resolveCore(project, cliModule)).toThrow('found vite@8.2.2');
  });

  it.each(['project', 'bundled'])('rejects a stale core in the %s dependency', (location) => {
    writeCore(
      location === 'project' ? projectCore : bundled,
      '@voidzero-dev/vite-plus-core',
      '0.0.0-stale',
    );
    expect(() => resolveCore(project, cliModule)).toThrow(
      'found @voidzero-dev/vite-plus-core@0.0.0-stale',
    );
  });

  it('does not name the opt-in variable when only one dependency is upstream Vite', () => {
    writeCore(projectCore, 'vite', '8.4.6');
    expect(() => resolveCore(project, cliModule)).toThrow(/run `vp install`\.$/);
  });
});

describe('findSharedUpstreamVite', () => {
  let root: string;
  let project: string;
  let cliModule: string;
  let cliVite: string;
  let projectVite: string;

  // An override makes the CLI and the project resolve one Vite package.
  function shareVite(name: string, version: string): void {
    writeCore(cliVite, name, version);
    mkdirSync(join(project, 'node_modules'), { recursive: true });
    symlinkSync(cliVite, projectVite, 'junction');
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'vp-upstream-vite-')));
    project = join(root, 'project');
    cliModule = join(root, 'cli', 'dist', 'bin.js');
    cliVite = join(root, 'cli', 'node_modules', 'vite');
    projectVite = join(project, 'node_modules', 'vite');
    writePackageJson(project, { devDependencies: { vite: '8.4.6' } });
    writeCli(join(root, 'cli'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['8.4.6', '9.0.0-beta.0'])('finds upstream Vite %s', (version) => {
    shareVite('vite', version);
    expect(findSharedUpstreamVite(project, cliModule)).toBe(join(cliVite, 'package.json'));
  });

  // The `vp` shims of pnpm put the CLI's dependencies in NODE_PATH, so the result
  // must be the same with and without them.
  it.each(['', 'cli/node_modules', 'other/node_modules'])(
    'finds upstream Vite for a project without a Vite when NODE_PATH is "%s"',
    (nodePath) => {
      writePackageJson(project, { devDependencies: { 'vite-plus': cliPkg.version } });
      writeCore(cliVite, 'vite', '8.4.6');
      writeCore(join(root, 'other', 'node_modules', 'vite'), 'vite', '7.3.1');
      const stdout = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `import { findSharedUpstreamVite } from ${JSON.stringify(new URL('../resolve-core.ts', import.meta.url).href)};
           process.stdout.write(String(findSharedUpstreamVite(${JSON.stringify(project)}, ${JSON.stringify(cliModule)})));`,
        ],
        { encoding: 'utf8', env: { ...process.env, NODE_PATH: nodePath && join(root, nodePath) } },
      );
      expect(stdout).toBe(join(cliVite, 'package.json'));
    },
  );

  it.skipIf(!existsSync(import.meta.filename.toUpperCase()))(
    'finds upstream Vite when the project path has another letter case',
    () => {
      const cli = join(root, 'node_modules', 'vite-plus');
      const vite = join(root, 'node_modules', 'vite');
      writeCli(cli);
      writeCore(vite, 'vite', '8.4.6');
      const cwd = join(dirname(root), basename(root).toUpperCase());
      expect(findSharedUpstreamVite(cwd, join(cli, 'dist', 'bin.js'))).toBe(
        join(vite, 'package.json'),
      );
    },
  );

  it('names the opt-in variable in the core check', () => {
    shareVite('vite', '8.4.6');
    expect(() => resolveCore(project, cliModule)).toThrow(
      /found vite@8\.4\.6 .* set `VP_USE_PROJECT_VITE=1`\.$/,
    );
  });

  it.each([
    ['@voidzero-dev/vite-plus-core', CORE_VERSION],
    ['@voidzero-dev/vite-plus-core', '0.0.0-stale'],
    ['rolldown-vite', '7.3.1'],
  ])('ignores a shared %s@%s', (name, version) => {
    shareVite(name, version);
    expect(findSharedUpstreamVite(project, cliModule)).toBeUndefined();
  });

  it('ignores separate copies of one version', () => {
    writeCore(cliVite, 'vite', '8.4.6');
    writeCore(projectVite, 'vite', '8.4.6');
    expect(findSharedUpstreamVite(project, cliModule)).toBeUndefined();
  });

  it.each(['project', 'CLI'])('ignores an override that only the %s gets', (location) => {
    writeCore(cliVite, ...(location === 'CLI' ? (['vite', '8.4.6'] as const) : []));
    writeCore(projectVite, ...(location === 'project' ? (['vite', '8.4.6'] as const) : []));
    expect(findSharedUpstreamVite(project, cliModule)).toBeUndefined();
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeWorkspaceInfo } from '../../create/__tests__/workspace-fixture.ts';
import { DependencyType, PackageManager } from '../../types/index.ts';
import {
  discoverWorkspacePackages,
  findPackageJsonFilesFromPatterns,
  hasMemberPackages,
  updatePackageJsonWithDeps,
  updateWorkspaceConfig,
  workspaceDependencySpec,
} from '../workspace.ts';
import { readYamlFile } from '../yaml.ts';

let tmpDir: string;
let home: string;

function isolateYarnSettings() {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-workspace-home-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  for (const name of Object.keys(process.env)) {
    if (/^yarn_(yarn_path|rc_filename)$/i.test(name)) {
      vi.stubEnv(name, undefined);
    }
  }
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-workspace-test-'));
  isolateYarnSettings();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

function writeJson(p: string, data: unknown) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(data, null, 2));
}

describe('updateWorkspaceConfig pattern derivation', () => {
  it('derives "packages/*" from a nested project path (pnpm)', () => {
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
    updateWorkspaceConfig(
      'packages/my-app',
      makeWorkspaceInfo(tmpDir, { workspacePatterns: ['apps/*'] }),
    );
    const parsed = readYamlFile(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(parsed?.packages).toEqual(['apps/*', 'packages/*']);
  });

  it('derives "foo/bar/*" from a deeply nested project path (pnpm)', () => {
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'packages: []\n');
    updateWorkspaceConfig('foo/bar/app', makeWorkspaceInfo(tmpDir, { workspacePatterns: [] }));
    const parsed = readYamlFile(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(parsed?.packages).toEqual(['foo/bar/*']);
  });

  it('keeps a single-segment project path literal (pnpm)', () => {
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'packages: []\n');
    updateWorkspaceConfig('website', makeWorkspaceInfo(tmpDir, { workspacePatterns: [] }));
    const parsed = readYamlFile(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(parsed?.packages).toEqual(['website']);
  });

  it('adds a pattern when the workspace has a negated pattern (pnpm)', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      "packages:\n  - 'packages/*'\n  - '!**/test/**'\n",
    );
    updateWorkspaceConfig(
      'tools/foo',
      makeWorkspaceInfo(tmpDir, { workspacePatterns: ['packages/*', '!**/test/**'] }),
    );
    const parsed = readYamlFile(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(parsed?.packages).toEqual(['packages/*', '!**/test/**', 'tools/*']);
  });

  it.each([
    ['./packages/pkg-*', '!./packages/pkg-test'],
    ['packages/pkg-*/**', '!**/test/**'],
    ['packages/pkg-*/', '!**/test/**'],
  ])('does not widen %s to include a sibling (pnpm)', (include, exclude) => {
    const workspacePatterns = [include, exclude];
    const workspaceYaml = `packages:\n  - '${include}'\n  - '${exclude}'\n`;
    const file = path.join(tmpDir, 'pnpm-workspace.yaml');
    fs.writeFileSync(file, workspaceYaml);
    for (const name of ['pkg-core', 'legacy', 'pkg-api']) {
      writeJson(path.join(tmpDir, 'packages', name, 'package.json'), { name });
    }

    updateWorkspaceConfig('packages/pkg-api', makeWorkspaceInfo(tmpDir, { workspacePatterns }));

    expect(fs.readFileSync(file, 'utf8')).toBe(workspaceYaml);
    const members = discoverWorkspacePackages(workspacePatterns, tmpDir);
    expect(members.map((pkg) => pkg.name).toSorted()).toEqual(['pkg-api', 'pkg-core']);
  });

  it.each(['tools/test', 'tools/test/foo'])(
    'skips update when a negated pattern excludes %s (pnpm)',
    (projectPath) => {
      const workspaceYaml = "packages:\n  - 'packages/*'\n  - '!**/test/**'\n";
      fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), workspaceYaml);
      updateWorkspaceConfig(
        projectPath,
        makeWorkspaceInfo(tmpDir, { workspacePatterns: ['packages/*', '!**/test/**'] }),
      );
      expect(fs.readFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'utf8')).toBe(workspaceYaml);
    },
  );

  it.each([
    [['./packages/**', '!./packages/private/*']],
    [['./apps/*', '!./packages/private/*']],
    [['/packages/**', '!/packages/private/*']],
    [['/apps/*', '!/packages/private/*']],
    [['/packages/private/foo', '!/packages/private/bar']],
    [['packages/private/foo/**', '!packages/private/*']],
    [['packages/private/foo/**', 'packages/private/*']],
  ])('skips update when %j covers the project path (npm)', (workspaces) => {
    writeJson(path.join(tmpDir, 'package.json'), { name: 'root', workspaces });
    updateWorkspaceConfig(
      'packages/private/foo',
      makeWorkspaceInfo(tmpDir, {
        packageManager: PackageManager.npm,
        workspacePatterns: workspaces,
      }),
    );
    const pkg = JSON.parse(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8'));
    expect(pkg.workspaces).toEqual(workspaces);
  });

  it('adds a pattern when a negated pattern starts with a slash (pnpm)', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      "packages:\n  - 'packages/*'\n  - '!/tools/test'\n",
    );
    updateWorkspaceConfig(
      'tools/test',
      makeWorkspaceInfo(tmpDir, { workspacePatterns: ['packages/*', '!/tools/test'] }),
    );
    const parsed = readYamlFile(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(parsed?.packages).toEqual(['packages/*', '!/tools/test', 'tools/*']);
  });

  it.each([
    [PackageManager.npm, 'tools', ['packages/**', 'tools/**']],
    [PackageManager.yarn, 'tools', ['packages/**', 'tools/**']],
    [PackageManager.yarn, 'packages/pkg-api', ['packages/pkg-api/**', '!**/test/**']],
  ])(
    'adds only the directory named by a recursive pattern (%s, %s)',
    (packageManager, projectPath, workspaces) => {
      const file = path.join(tmpDir, 'package.json');
      writeJson(file, { name: 'root', workspaces });
      updateWorkspaceConfig(
        projectPath,
        makeWorkspaceInfo(tmpDir, { packageManager, workspacePatterns: workspaces }),
      );
      const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(pkg.workspaces).toEqual([...workspaces, projectPath]);
    },
  );

  it('skips update when the project path already matches an existing pattern', () => {
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
    updateWorkspaceConfig(
      'apps/admin',
      makeWorkspaceInfo(tmpDir, { workspacePatterns: ['apps/*'] }),
    );
    const parsed = readYamlFile(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(parsed?.packages).toEqual(['apps/*']);
  });

  it.each([PackageManager.npm, PackageManager.bun, PackageManager.yarn])(
    'skips update when the project path already matches an existing pattern (%s)',
    (packageManager) => {
      writeJson(path.join(tmpDir, 'package.json'), {
        name: 'root',
        workspaces: ['apps/*'],
      });
      updateWorkspaceConfig(
        'apps/admin',
        makeWorkspaceInfo(tmpDir, { packageManager, workspacePatterns: ['apps/*'] }),
      );
      const pkg = JSON.parse(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8'));
      expect(pkg.workspaces).toEqual(['apps/*']);
    },
  );

  it('initializes packages key when pnpm-workspace.yaml has no packages field', () => {
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'catalog:\n  foo: ^1.0.0\n');
    updateWorkspaceConfig('website', makeWorkspaceInfo(tmpDir, { workspacePatterns: [] }));
    const parsed = readYamlFile(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(parsed?.packages).toEqual(['website']);
    expect(parsed?.catalog).toEqual({ foo: '^1.0.0' });
  });

  it('initializes workspaces field when package.json has none (npm)', () => {
    writeJson(path.join(tmpDir, 'package.json'), { name: 'root' });
    updateWorkspaceConfig(
      'packages/foo',
      makeWorkspaceInfo(tmpDir, { packageManager: PackageManager.npm, workspacePatterns: [] }),
    );
    const pkg = JSON.parse(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8'));
    expect(pkg.workspaces).toEqual(['packages/*']);
  });

  it('appends to npm-style array workspaces in package.json', () => {
    writeJson(path.join(tmpDir, 'package.json'), {
      name: 'root',
      workspaces: ['apps/*'],
    });
    updateWorkspaceConfig(
      'packages/foo',
      makeWorkspaceInfo(tmpDir, {
        packageManager: PackageManager.npm,
        workspacePatterns: ['apps/*'],
      }),
    );
    const pkg = JSON.parse(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8'));
    expect(pkg.workspaces).toEqual(['apps/*', 'packages/*']);
  });

  it('preserves object-form workspaces (bun catalogs / yarn nohoist)', () => {
    writeJson(path.join(tmpDir, 'package.json'), {
      name: 'root',
      workspaces: {
        packages: ['apps/*'],
        catalog: { react: '^19.0.0' },
      },
    });
    updateWorkspaceConfig(
      'packages/foo',
      makeWorkspaceInfo(tmpDir, {
        packageManager: PackageManager.bun,
        workspacePatterns: ['apps/*'],
      }),
    );
    const pkg = JSON.parse(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8'));
    expect(pkg.workspaces).toEqual({
      packages: ['apps/*', 'packages/*'],
      catalog: { react: '^19.0.0' },
    });
  });
});

describe('hasMemberPackages', () => {
  it.each<{ patterns: Array<string>; expected: boolean }>([
    { patterns: ['packages/*'], expected: true },
    { patterns: ['.', 'apps/*'], expected: true },
    // A pnpm-workspace.yaml that holds only settings, such as allowBuilds.
    { patterns: [], expected: false },
    { patterns: ['.'], expected: false },
    { patterns: ['!**/test/**'], expected: false },
  ])('returns $expected for $patterns', ({ patterns, expected }) => {
    expect(hasMemberPackages({ isMonorepo: true, workspacePatterns: patterns })).toBe(expected);
  });

  it('returns false outside a monorepo', () => {
    expect(hasMemberPackages({ isMonorepo: false, workspacePatterns: ['packages/*'] })).toBe(false);
  });
});

describe('discoverWorkspacePackages', () => {
  it('returns an empty list when no patterns are provided', () => {
    expect(discoverWorkspacePackages([], tmpDir)).toEqual([]);
  });

  it('finds packages matching workspace patterns', () => {
    writeJson(path.join(tmpDir, 'packages/foo/package.json'), {
      name: 'foo',
      version: '1.0.0',
      description: 'a foo',
    });
    writeJson(path.join(tmpDir, 'packages/bar/package.json'), {
      name: 'bar',
      version: '2.0.0',
    });
    // package.json without "name" must be skipped
    writeJson(path.join(tmpDir, 'packages/nameless/package.json'), {
      version: '0.0.0',
    });

    const packages = discoverWorkspacePackages(['packages/*'], tmpDir);
    const names = packages.map((p) => p.name).toSorted();
    expect(names).toEqual(['bar', 'foo']);
    const foo = packages.find((p) => p.name === 'foo')!;
    // pkg.path uses forward slashes on every platform, so it compares cleanly
    // against workspace patterns.
    expect(foo.path).toBe('packages/foo');
    expect(foo.description).toBe('a foo');
    expect(foo.version).toBe('1.0.0');
  });

  it('ignores node_modules during discovery', () => {
    writeJson(path.join(tmpDir, 'packages/a/package.json'), { name: 'a' });
    writeJson(path.join(tmpDir, 'packages/a/node_modules/dep/package.json'), {
      name: 'dep',
    });
    const packages = discoverWorkspacePackages(['packages/*'], tmpDir);
    expect(packages.map((p) => p.name)).toEqual(['a']);
  });

  it('skips packages excluded by negated patterns', () => {
    writeJson(path.join(tmpDir, 'packages/a/package.json'), { name: 'a' });
    writeJson(path.join(tmpDir, 'packages/excluded/package.json'), { name: 'excluded' });
    const packages = discoverWorkspacePackages(['packages/*', '!packages/excluded'], tmpDir);
    expect(packages.map((p) => p.name)).toEqual(['a']);
  });
});

describe('workspaceDependencySpec', () => {
  it.each([
    [PackageManager.pnpm, '10.18.0', '1.0.0', 'workspace:*'],
    [PackageManager.bun, '1.3.11', '1.0.0', 'workspace:*'],
    [PackageManager.yarn, '4.19.0', '2.0.0-beta.1', 'workspace:*'],
    [PackageManager.npm, '11.19.1', '1.0.0', '*'],
    [PackageManager.npm, '11.19.1', '2.0.0-beta.1', '*'],
    [PackageManager.yarn, '1.22.22', '1.0.0', '*'],
    [PackageManager.yarn, '1.22.22', undefined, '*'],
    [PackageManager.yarn, '1.22.22', '2.0.0-beta.1', '2.0.0-beta.1'],
    [PackageManager.yarn, 'latest', '1.0.0', '*'],
  ])(
    'uses the spec %s %s understands for a %s package',
    (packageManager, version, packageVersion, expected) => {
      expect(
        workspaceDependencySpec(
          { packageManager, packageManagerVersion: version, rootDir: tmpDir },
          packageVersion,
        ),
      ).toBe(expected);
    },
  );

  it.each([
    ['.yarnrc.yml', 'yarnPath: .yarn/releases/yarn-4.12.0.cjs\n'],
    ['.yarnrc', 'yarn-path ".yarn/releases/yarn-1.22.21.cjs"\n'],
  ])('keeps workspace:* when %s can delegate Yarn 1', (file, content) => {
    fs.writeFileSync(path.join(tmpDir, file), content);
    expect(
      workspaceDependencySpec(
        { packageManager: PackageManager.yarn, packageManagerVersion: '1.22.22', rootDir: tmpDir },
        '1.0.0',
      ),
    ).toBe('workspace:*');
  });

  it('finds a delegating Yarn setting in a parent directory or the home directory', () => {
    const rootDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(rootDir);
    fs.writeFileSync(path.join(tmpDir, '.yarnrc.yml'), 'yarnPath: yarn.cjs\n');
    expect(
      workspaceDependencySpec(
        { packageManager: PackageManager.yarn, packageManagerVersion: '1.22.22', rootDir },
        '1.0.0',
      ),
    ).toBe('workspace:*');

    fs.rmSync(path.join(tmpDir, '.yarnrc.yml'));
    fs.writeFileSync(path.join(home, '.yarnrc.yml'), 'yarnPath: yarn.cjs\n');
    expect(
      workspaceDependencySpec(
        { packageManager: PackageManager.yarn, packageManagerVersion: '1.22.22', rootDir },
        '1.0.0',
      ),
    ).toBe('workspace:*');
  });

  it('honors YARN_YARN_PATH and YARN_RC_FILENAME', () => {
    vi.stubEnv('YARN_YARN_PATH', 'yarn.cjs');
    expect(
      workspaceDependencySpec(
        { packageManager: PackageManager.yarn, packageManagerVersion: '1.22.22', rootDir: tmpDir },
        '1.0.0',
      ),
    ).toBe('workspace:*');

    vi.stubEnv('YARN_YARN_PATH', undefined);
    vi.stubEnv('YARN_RC_FILENAME', '.custom.yml');
    fs.writeFileSync(path.join(tmpDir, '.custom.yml'), 'yarnPath: yarn.cjs\n');
    expect(
      workspaceDependencySpec(
        { packageManager: PackageManager.yarn, packageManagerVersion: '1.22.22', rootDir: tmpDir },
        '1.0.0',
      ),
    ).toBe('workspace:*');
  });
});

describe('updatePackageJsonWithDeps', () => {
  it('adds workspace:* deps under the requested dependency type', () => {
    writeJson(path.join(tmpDir, 'apps/app/package.json'), { name: 'app' });
    updatePackageJsonWithDeps(
      makeWorkspaceInfo(tmpDir),
      'apps/app',
      ['shared', 'ui'],
      DependencyType.dependencies,
    );
    const pkg = JSON.parse(fs.readFileSync(path.join(tmpDir, 'apps/app/package.json'), 'utf8'));
    expect(pkg.dependencies).toEqual({ shared: 'workspace:*', ui: 'workspace:*' });
  });

  it('preserves existing entries of the same dependency type', () => {
    writeJson(path.join(tmpDir, 'apps/app/package.json'), {
      name: 'app',
      devDependencies: { existing: '^1.0.0' },
    });
    updatePackageJsonWithDeps(
      makeWorkspaceInfo(tmpDir),
      'apps/app',
      ['lint'],
      DependencyType.devDependencies,
    );
    const pkg = JSON.parse(fs.readFileSync(path.join(tmpDir, 'apps/app/package.json'), 'utf8'));
    expect(pkg.devDependencies).toEqual({ existing: '^1.0.0', lint: 'workspace:*' });
  });

  it('writes the exact version of a prerelease package for Yarn Classic', () => {
    writeJson(path.join(tmpDir, 'apps/app/package.json'), { name: 'app' });
    updatePackageJsonWithDeps(
      makeWorkspaceInfo(tmpDir, {
        packageManager: PackageManager.yarn,
        packageManagerVersion: '1.22.22',
        packages: [
          { name: 'shared', path: 'packages/shared', version: '2.0.0-beta.1' },
          { name: 'ui', path: 'packages/ui', version: '1.0.0' },
        ],
      }),
      'apps/app',
      ['shared', 'ui'],
      DependencyType.dependencies,
    );
    const pkg = JSON.parse(fs.readFileSync(path.join(tmpDir, 'apps/app/package.json'), 'utf8'));
    expect(pkg.dependencies).toEqual({ shared: '2.0.0-beta.1', ui: '*' });
  });
});

describe('findPackageJsonFilesFromPatterns', () => {
  it('returns absolute paths with forward slashes for matching package.json files', () => {
    writeJson(path.join(tmpDir, 'packages/a/package.json'), { name: 'a' });
    writeJson(path.join(tmpDir, 'packages/b/package.json'), { name: 'b' });
    const result = findPackageJsonFilesFromPatterns(['packages/*'], tmpDir).toSorted();
    expect(result).toEqual(
      [
        `${tmpDir.replaceAll('\\', '/')}/packages/a/package.json`,
        `${tmpDir.replaceAll('\\', '/')}/packages/b/package.json`,
      ].toSorted(),
    );
  });

  it('returns empty when given no patterns', () => {
    expect(findPackageJsonFilesFromPatterns([], tmpDir)).toEqual([]);
  });

  it('skips installed dependencies under recursive workspace patterns', () => {
    writeJson(path.join(tmpDir, 'apps/web/package.json'), { name: 'web' });
    writeJson(path.join(tmpDir, 'apps/web/node_modules/dep/package.json'), { name: 'dep' });
    expect(findPackageJsonFilesFromPatterns(['apps/**'], tmpDir)).toEqual([
      `${tmpDir.replaceAll('\\', '/')}/apps/web/package.json`,
    ]);
  });
});

import fs from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WorkspaceInfo } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import type { JsonObject } from '../../utils/json.ts';
import { readJsonFile } from '../../utils/json.ts';
import {
  retryPreservedOxlintConfigs,
  rewriteMergedConfigFlags,
  rewriteMonorepo,
  rewriteStandaloneProject,
} from '../migrator.ts';
import { createMigrationReport } from '../report.ts';

describe('cleanup of merged Oxc configs', () => {
  let directory: string;
  let project: string;

  function write(filename: string, content: string | JsonObject) {
    const target = path.join(project, filename);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  }

  function exists(filename: string) {
    return fs.existsSync(path.join(project, filename));
  }

  function migrate(packages: Array<string> = []) {
    const report = createMigrationReport();
    const isMonorepo = packages.length > 0;
    const workspaceInfo: WorkspaceInfo = {
      rootDir: project,
      isMonorepo,
      monorepoScope: '',
      workspacePatterns: isMonorepo ? ['packages/*'] : [],
      parentDirs: isMonorepo ? ['packages'] : [],
      packageManager: PackageManager.npm,
      packageManagerVersion: '11.0.0',
      downloadPackageManager: {
        name: PackageManager.npm,
        installDir: project,
        binPrefix: project,
        binPaths: {},
        packageName: 'npm',
        version: '11.0.0',
      },
      packages: packages.map((name) => ({ name, path: `packages/${name}` })),
    };
    if (isMonorepo) {
      rewriteMonorepo(workspaceInfo, true, true, report);
    } else {
      rewriteStandaloneProject(project, workspaceInfo, true, true, report);
    }
    return report;
  }

  beforeEach(() => {
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-oxc-cleanup-')));
    project = path.join(directory, 'project');
    write('package.json', { name: 'cleanup-test', type: 'module' });
    write('vite.config.ts', 'export default {};\n');
    write('.oxlintrc.json', { rules: { 'no-debugger': 'error' } });
    write('.oxfmtrc.json', { singleQuote: true });
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('drops config flags in scripts and removes the merged configs', () => {
    write('package.json', {
      name: 'cleanup-test',
      scripts: {
        lint: 'FOO=1 oxlint --config=./.oxlintrc.json src',
        fmt: 'oxfmt -c .oxfmtrc.json --check && oxlint -c .oxlintrc.json',
        '//': ['a comment'],
      },
    });

    expect(migrate().warnings).toEqual([]);

    expect(readJsonFile(path.join(project, 'package.json')).scripts).toEqual({
      lint: 'FOO=1 vp lint src',
      fmt: 'vp fmt --check && vp lint',
      '//': ['a comment'],
    });
    expect(exists('.oxlintrc.json')).toBe(false);
    expect(exists('.oxfmtrc.json')).toBe(false);
  });

  it.each<[string, string, string | JsonObject]>([
    ['a CI workflow', '.github/workflows/ci.yml', 'run: npx oxlint -c .oxlintrc.json src\n'],
    ['a Node.js script', 'scripts/rules.mjs', "readFileSync('.oxlintrc.json');\n"],
    ['a custom config', 'config/ci.json', { extends: ['../.oxlintrc.json'] }],
    ['a shell variable', 'scripts/lint.sh', 'oxlint -c "$ROOT/.oxlintrc.json"\n'],
    ['a container path', 'Dockerfile', 'RUN oxlint -c /app/.oxlintrc.json\n'],
    [
      'lint-staged',
      'package.json',
      { name: 'cleanup-test', 'lint-staged': { '*.js': 'oxlint -c .oxlintrc.json' } },
    ],
  ])('merges a config but keeps the file for %s', (_, filename, content) => {
    write(filename, content);

    const { warnings } = migrate();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('still in use by');
    expect(warnings[0]).toContain(filename);
    expect(fs.readFileSync(path.join(project, 'vite.config.ts'), 'utf8')).toContain('no-debugger');
    expect(exists('.oxlintrc.json')).toBe(true);
    expect(exists('.oxfmtrc.json')).toBe(false);
  });

  it('keeps the flag of a config that the Vite config block replaces', () => {
    write('vite.config.ts', 'export default { fmt: { printWidth: 120 } };\n');
    write('package.json', { name: 'cleanup-test', scripts: { fmt: 'oxfmt -c .oxfmtrc.json' } });

    const { warnings } = migrate();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('these were not merged');
    expect(readJsonFile(path.join(project, 'package.json')).scripts).toEqual({
      fmt: 'vp fmt -c .oxfmtrc.json',
    });
    expect(exists('.oxfmtrc.json')).toBe(true);
  });

  it('does not update commands in the Vite config, which can run in another directory', () => {
    write(
      'vite.config.ts',
      `export default {
  staged: { '*.js': 'vp lint -c .oxlintrc.json' },
  run: { tasks: { example: { cwd: 'examples', command: 'vp lint -c .oxlintrc.json' } } },
};
`,
    );

    const { warnings } = migrate();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('still in use by vite.config.ts');
    expect(
      fs.readFileSync(path.join(project, 'vite.config.ts'), 'utf8').match(/-c \.oxlintrc\.json/g),
    ).toHaveLength(2);
    expect(exists('.oxlintrc.json')).toBe(true);
  });

  it('does not count a path that leads to another config', () => {
    write('examples/.oxlintrc.json', { rules: { 'no-console': 'error' } });
    write('Makefile', 'lint:\n\tnpx oxlint -c examples/.oxlintrc.json examples\n');

    expect(migrate().warnings).toEqual([]);

    expect(exists('.oxlintrc.json')).toBe(false);
    expect(exists('examples/.oxlintrc.json')).toBe(true);
  });

  it('prefers a merged config over one outside the project', () => {
    write('../.oxlintrc.json', {});
    write('examples/.oxlintrc.json', { extends: ['../.oxlintrc.json'] });

    expect(migrate().warnings).toHaveLength(1);

    expect(exists('.oxlintrc.json')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('keeps a config behind a referenced symlink', () => {
    fs.mkdirSync(path.join(project, 'examples'));
    fs.symlinkSync('../.oxlintrc.json', path.join(project, 'examples/.oxlintrc.json'));
    write('Makefile', 'lint:\n\tnpx oxlint -c examples/.oxlintrc.json examples\n');

    expect(migrate().warnings).toHaveLength(1);

    expect(exists('.oxlintrc.json')).toBe(true);
  });

  it('keeps the flags of a config that another script writes', () => {
    write('package.json', {
      name: 'cleanup-test',
      scripts: {
        prelint: 'cp ci.json .oxlintrc.json',
        lint: 'oxlint -c .oxlintrc.json',
        fmt: 'oxfmt -c .oxfmtrc.json',
      },
    });

    expect(migrate().warnings).toHaveLength(1);

    expect(readJsonFile(path.join(project, 'package.json')).scripts).toMatchObject({
      lint: 'vp lint -c .oxlintrc.json',
      fmt: 'vp fmt',
    });
    expect(exists('.oxlintrc.json')).toBe(true);
    expect(exists('.oxfmtrc.json')).toBe(false);
  });

  it('ignores files that list or describe a config', () => {
    write('README.md', 'See .oxlintrc.json.\n');
    write('.github/CODEOWNERS', '.oxlintrc.json @owner\n');
    write('.prettierignore', '.oxfmtrc.json\n');
    write('.gitignore', 'out/\n');
    write('out/lint.sh', 'oxlint -c .oxlintrc.json\n');
    write('lint.sh', 'oxlint -c strict.oxlintrc.json\n');

    expect(migrate().warnings).toEqual([]);
    expect(exists('.oxlintrc.json')).toBe(false);
    expect(exists('.oxfmtrc.json')).toBe(false);
  });

  it('keeps referenced workspace configs in this run and in later runs', () => {
    write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] });
    write('packages/a/package.json', {
      name: 'a',
      scripts: { lint: 'oxlint -c ../../.oxlintrc.json' },
    });
    write('packages/a/.oxlintrc.json', { extends: ['../../.oxlintrc.json'] });
    write('packages/a/.oxfmtrc.json', { semi: false });
    write('Makefile', 'lint:\n\tnpx oxlint -c .oxlintrc.json\n\tnpx oxfmt -c ./.oxfmtrc.json\n');

    expect(migrate(['a']).warnings).toHaveLength(1);
    retryPreservedOxlintConfigs(project, true, createMigrationReport(), [
      { name: 'a', path: 'packages/a' },
    ]);

    expect(readJsonFile(path.join(project, 'packages/a/package.json')).scripts).toEqual({
      lint: 'vp lint -c ../../vite.config.ts',
    });
    expect(exists('.oxlintrc.json')).toBe(true);
    expect(exists('.oxfmtrc.json')).toBe(true);
  });

  it('keeps only the workspace config that a path leads to', () => {
    write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] });
    for (const name of ['a', 'my app']) {
      write(`packages/${name}/package.json`, { name: name.replace(' ', '-') });
      write(`packages/${name}/.oxfmtrc.json`, { semi: false });
    }
    write('lint.cmd', 'oxfmt -c packages\\\\a\\\\.oxfmtrc.json\n');

    expect(migrate(['a', 'my app']).warnings).toHaveLength(1);

    expect(exists('packages/a/.oxfmtrc.json')).toBe(true);
    expect(exists('packages/my app/.oxfmtrc.json')).toBe(false);
    expect(exists('.oxfmtrc.json')).toBe(false);
  });

  it('keeps the package config that a package file names', () => {
    write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] });
    write('packages/a/package.json', { name: 'a' });
    write('packages/a/.oxfmtrc.json', { semi: false });
    write('packages/a/Makefile', 'fmt:\n\tnpx oxfmt -c .oxfmtrc.json\n');

    expect(migrate(['a']).warnings).toHaveLength(1);

    expect(exists('packages/a/.oxfmtrc.json')).toBe(true);
  });

  it.each([
    ['a shared config', ['../../shared.json'], 'shared.json'],
    [
      'an unreadable config',
      ['./missing.json', '../../.oxlintrc.json'],
      'packages/a/.oxlintrc.jsonc',
    ],
  ])('names %s that still extends a kept config', (_, inherited, user) => {
    write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] });
    write('packages/a/package.json', { name: 'a' });
    write('packages/a/.oxlintrc.jsonc', { extends: inherited });
    write('shared.json', { extends: ['./.oxlintrc.json'] });
    write('.github/workflows/ci.yml', 'run: npx oxlint -c .oxlintrc.json\n');

    const warning = migrate(['a']).warnings.find((message) => message.startsWith('Kept'));

    expect(warning).toContain('.github/workflows/ci.yml');
    expect(warning).toContain(user);
    // The warning does not name a config that the migration removed.
    expect(warning?.includes('packages/a')).toBe(exists('packages/a/.oxlintrc.jsonc'));
  });

  it('updates the scripts of a workspace root', () => {
    write('package.json', {
      name: 'root',
      private: true,
      workspaces: ['packages/*'],
      scripts: { fmt: 'oxfmt -c .oxfmtrc.json' },
    });
    write('.oxfmtrc.json', {});
    write('packages/a/package.json', { name: 'a' });

    const report = migrate(['a']);

    expect(report.warnings).toEqual([]);
    expect(report.mergedConfigCount).toBe(2);
    expect(readJsonFile(path.join(project, 'package.json')).scripts).toMatchObject({
      fmt: 'vp fmt',
    });
    expect(exists('.oxfmtrc.json')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('keeps the target of a referenced symlink', () => {
    write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] });
    write('packages/a/package.json', { name: 'a' });
    write('packages/b/package.json', { name: 'b' });
    fs.symlinkSync('../b/.oxfmtrc.json', path.join(project, 'packages/a/.oxfmtrc.json'));
    fs.symlinkSync('../../.oxfmtrc.json', path.join(project, 'packages/b/.oxfmtrc.json'));
    write('Makefile', 'fmt:\n\tnpx oxfmt -c packages/a/.oxfmtrc.json\n');

    expect(migrate(['a', 'b']).warnings).toHaveLength(1);

    expect(exists('packages/a/.oxfmtrc.json')).toBe(true);
  });

  it('updates the commands when a retry merges a config', () => {
    write('.oxlintrc.json', { extends: ['./base.json'] });
    write('package.json', { name: 'root', scripts: { lint: 'oxlint -c .oxlintrc.json' } });
    write('Makefile', 'lint:\n\tnpx oxlint -c .oxlintrc.json\n');
    migrate();
    write('base.json', { rules: { 'no-debugger': 'error' } });
    const report = createMigrationReport();

    expect(retryPreservedOxlintConfigs(project, true, report)).toBe(true);

    expect(report.warnings).toHaveLength(1);
    expect(readJsonFile(path.join(project, 'package.json')).scripts).toEqual({ lint: 'vp lint' });
    expect(exists('.oxlintrc.json')).toBe(true);
  });

  it('removes all workspace configs when only migration comments name them', () => {
    write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] });
    write('packages/a/package.json', { name: 'a' });
    write('packages/a/.oxlintrc.json', { extends: ['../../.oxlintrc.json'] });

    expect(migrate(['a']).warnings).toEqual([]);

    expect(exists('.oxlintrc.ts')).toBe(true);
    expect(exists('.oxlintrc.json')).toBe(false);
    expect(exists('packages/a/.oxlintrc.json')).toBe(false);
  });

  it.each([
    ['cd src && vp lint -c .oxlintrc.json', 'cd src && vp lint -c .oxlintrc.json'],
    ['A=1 cd src && vp lint -c .oxlintrc.json', 'A=1 cd src && vp lint -c .oxlintrc.json'],
    ['vp lint -c other.json', 'vp lint -c other.json'],
    ['npx oxlint -c .oxlintrc.json', 'npx oxlint -c .oxlintrc.json'],
    ['vp lint -c=.oxlintrc.json src', 'vp lint src'],
    ['cross-env A=1 vp lint -c .oxlintrc.json', 'cross-env A=1 vp lint'],
    ['vp lint -c.oxlintrc.json src', 'vp lint src'],
    ['vp lint -c packages/a/.oxlintrc.json', 'vp lint -c packages/a/vite.config.ts'],
    ['vp lint -c "my app/.oxlintrc.json"', 'vp lint -c "my app/.oxlintrc.json"'],
  ])('rewrites %s to %s', (script, expected) => {
    const merged = new Map(
      ['', 'packages/a', 'my app'].map((directory) => [
        path.join(project, directory, '.oxlintrc.json'),
        path.join(project, directory, 'vite.config.ts'),
      ]),
    );
    expect(rewriteMergedConfigFlags(script, project, merged)).toBe(expected);
  });
});

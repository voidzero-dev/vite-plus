import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WorkspaceInfo } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import type { JsonObject } from '../../utils/json.ts';
import { readJsonFile } from '../../utils/json.ts';
import {
  finalizeExistingVitePlusFullConfigs,
  findSelectedOxcConfigs,
  hasStandaloneOxcConfigs,
  retryPreservedOxlintConfigs,
  rewriteMergedConfigFlags,
  rewriteMonorepo,
  rewriteStandaloneProject,
} from '../migrator.ts';
import { createMigrationReport } from '../report.ts';

const require = createRequire(import.meta.url);
const CLI_BIN = path.resolve(import.meta.dirname, '../../../node_modules/.bin');

/** The text after " because " in each warning. */
function reasons(warnings: Array<string>) {
  return warnings.map((text) => text.split(' because ')[1]);
}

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

  /** The JSON configs that are still on disk, in the root and in the packages `a` and `b`. */
  function configs() {
    return ['.', 'packages/a', 'packages/b']
      .flatMap((dir) =>
        ['.oxfmtrc.json', '.oxlintrc.json'].map((name) => path.posix.join(dir, name)),
      )
      .filter(exists);
  }

  function writeHook(command: string) {
    write('.git/hooks/pre-commit', `#!/bin/sh\n${command}\n`);
    fs.chmodSync(path.join(project, '.git/hooks/pre-commit'), 0o755);
  }

  function readViteConfig() {
    return fs.readFileSync(path.join(project, 'vite.config.ts'), 'utf8');
  }

  function workspace(packages: Array<string> = []): WorkspaceInfo {
    const isMonorepo = packages.length > 0;
    return {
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
  }

  function migrate(packages: Array<string> = []) {
    const report = createMigrationReport();
    const workspaceInfo = workspace(packages);
    if (workspaceInfo.isMonorepo) {
      rewriteMonorepo(workspaceInfo, true, true, report);
    } else {
      rewriteStandaloneProject(project, workspaceInfo, true, true, report);
    }
    return report;
  }

  /** The config step of `vp migrate --full` in a project that already uses Vite+. */
  function migrateFullAgain(
    packages: Array<string> = [],
    eslintMigrated = false,
    report = createMigrationReport(),
  ) {
    const { changed } = finalizeExistingVitePlusFullConfigs(workspace(packages), {
      eslintMigrated,
      prettierMigrated: false,
      tsupMigrated: false,
      mergeStandaloneOxc: true,
      report,
    });
    return { changed, updates: report.mergedConfigCount, warnings: report.warnings };
  }

  /** Add fields to a `package.json` and return its new content. */
  function writeManifest(directory: string, fields: JsonObject) {
    const filename = path.posix.join(directory, 'package.json');
    const manifest = { ...readJsonFile(path.join(project, filename)), ...fields };
    write(filename, manifest);
    return manifest;
  }

  /** Run the config step once more. `isActionable` tells if `vp migrate --full` starts this step. */
  function rerunFull(packages: Array<string> = []) {
    const files = ['vite.config.ts', '.oxlintrc.json', '.oxfmtrc.json'].filter(exists);
    const read = () => files.map((name) => fs.readFileSync(path.join(project, name), 'utf8'));
    const contents = read();
    const isActionable = hasStandaloneOxcConfigs(workspace(packages), { includeConflicts: true });
    const result = migrateFullAgain(packages);
    expect(read()).toEqual(contents);
    return { ...result, isActionable };
  }

  function lintStaged(...args: Array<string>) {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [require.resolve('lint-staged/bin'), ...args],
      {
        cwd: project,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${CLI_BIN}${path.delimiter}${process.env.PATH}` },
      },
    );
    return { status, output: stdout + stderr };
  }

  const NO_UPDATE = { changed: false, updates: 0, warnings: [], isActionable: false };

  function manualMerge(key: string) {
    return {
      ...NO_UPDATE,
      warnings: [expect.stringContaining(`already has a ${key} config. Merge it manually.`)],
      isActionable: true,
    };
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
    write('README.md', 'See .oxlintrc.json.\n');
    write('package.json', {
      name: 'cleanup-test',
      scripts: {
        lint: 'FOO=1 oxlint --config=./.oxlintrc.json src',
        fmt: 'oxfmt -c .oxfmtrc.json --check && oxlint -c .oxlintrc.json package.json README.md',
        '//': ['a comment'],
      },
    });

    expect(migrate().warnings).toEqual([]);

    expect(readJsonFile(path.join(project, 'package.json')).scripts).toEqual({
      lint: 'FOO=1 vp lint src',
      fmt: 'vp fmt --check && vp lint package.json README.md',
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

  // The rules in the Vite config are the ones from before the file changes.
  it.each([
    ['a script', { prelint: 'cp ci.json\t.oxlintrc.json' }, 'ci.json', '{}'],
    [
      'a copy from another directory',
      { prelint: 'cp ci/.oxlintrc.json .' },
      'ci/.oxlintrc.json',
      '{}',
    ],
    [
      'a Node.js helper',
      { prelint: 'node scripts/prepare-lint.mjs' },
      'scripts/prepare-lint.mjs',
      "import { copyFileSync } from 'node:fs';\ncopyFileSync('ci.json', '.oxlintrc.json');\n",
    ],
    [
      'a helper outside the project',
      { prelint: `node ../scripts/prepare-lint.mjs ${'a'.repeat(5000)} < /dev/null` },
      '../scripts/prepare-lint.mjs',
      "copyFileSync('ci.json', '.oxlintrc.json');\n",
    ],
    [
      'a helper with a config flag',
      { prelint: 'node copy-oxlint.mjs --config ci/.oxlintrc.json' },
      'ci/.oxlintrc.json',
      '{}',
    ],
    [
      'a download',
      { prelint: 'curl -so.oxlintrc.json https://example.invalid/oxlint.json' },
      'ci.json',
      '{}',
    ],
    [
      'a CI step',
      {},
      '.github/workflows/ci.yml',
      'run: cp ci.json .oxlintrc.json && npm run lint\n',
    ],
  ])('keeps the flag of a config that %s can write', (_, scripts, filename, content) => {
    write('package.json', {
      name: 'cleanup-test',
      scripts: { lint: 'oxlint -c .oxlintrc.json', fmt: 'oxfmt -c .oxfmtrc.json', ...scripts },
    });
    write(filename, content);

    const { warnings } = migrate();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/still in use by .*package\.json/);
    expect(readJsonFile(path.join(project, 'package.json')).scripts).toEqual({
      ...scripts,
      lint: 'vp lint -c .oxlintrc.json',
      fmt: 'vp fmt',
    });
    expect(exists('.oxlintrc.json')).toBe(true);
    expect(exists('.oxfmtrc.json')).toBe(false);
  });

  it('keeps the flag of a package config that a root helper can write', () => {
    write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] });
    for (const name of ['a', 'b']) {
      write(`packages/${name}/package.json`, {
        name,
        scripts: { lint: 'oxlint -c .oxlintrc.json', root: 'oxfmt -c ../../.oxfmtrc.json' },
      });
      write(`packages/${name}/.oxlintrc.json`, {});
    }
    write('scripts/sync.mjs', "cpSync('packages/a/.oxlintrc.json', `packages/${name}/`);\n");

    expect(migrate(['a', 'b']).warnings).toHaveLength(1);

    for (const name of ['a', 'b']) {
      expect(readJsonFile(path.join(project, `packages/${name}/package.json`)).scripts).toEqual({
        lint: 'vp lint -c .oxlintrc.json',
        root: 'vp fmt -c ../../vite.config.ts',
      });
      expect(exists(`packages/${name}/.oxlintrc.json`)).toBe(true);
    }
  });

  it('checks the scripts of a workspace package in a gitignored directory', () => {
    write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] });
    write('.gitignore', 'packages/a\n');
    const scripts = { prelint: 'node prepare.mjs', lint: 'oxlint -c .oxlintrc.json' };
    write('packages/a/package.json', { name: 'a', scripts });
    write('packages/a/prepare.mjs', "copyFileSync('ci.json', '.oxlintrc.json');\n");
    write('packages/a/.oxlintrc.json', {});

    expect(migrate(['a']).warnings[0]).toContain('packages/a/package.json');

    expect(readJsonFile(path.join(project, 'packages/a/package.json')).scripts).toEqual({
      ...scripts,
      lint: 'vp lint -c .oxlintrc.json',
    });
    expect(exists('packages/a/.oxlintrc.json')).toBe(true);
  });

  it('lists only the packages that still select a kept config', () => {
    write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] });
    for (const name of ['a', 'b']) {
      write(`packages/${name}/package.json`, {
        name,
        scripts: { lint: 'oxlint -c .oxlintrc.json' },
      });
      write(`packages/${name}/.oxlintrc.json`, {});
    }
    write('lint.sh', 'npx oxlint -c packages/b/.oxlintrc.json\n');

    const { warnings } = migrate(['a', 'b']);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      'Kept packages/b/.oxlintrc.json, still in use by lint.sh, packages/b/package.json.',
    );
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
      lint: 'vp lint -c ../../.oxlintrc.json',
    });
    expect(exists('.oxlintrc.json')).toBe(true);
    expect(exists('.oxfmtrc.json')).toBe(true);
  });

  const replaced = 'vite.config.ts already has a fmt config. Merge it manually.';
  const canReplace =
    'another object in vite.config.ts can also set the fmt config. Check that the merged config applies, then delete the file.';

  it.each([
    ['always sets fmt', '...shared', replaced],
    ['sets fmt in one mode', "...(mode === 'test' ? shared : {})", canReplace],
    ['sets fmt in another file', '...imported', replaced],
    ['comes from a package', '...preset', canReplace],
    ['has no fmt', '...base, ...importedBase', undefined],
  ])('keeps an .oxfmtrc.json that a spread can replace: a spread %s', (_, spread, warning) => {
    fs.rmSync(path.join(project, '.oxlintrc.json'));
    write(
      'vite.shared.ts',
      `export default { fmt: { printWidth: 120 } };\nexport const base = { base: '/' };\n`,
    );
    const source = `import preset from '@repo/preset';
import imported, { base as importedBase } from './vite.shared.ts';

const shared = { fmt: { printWidth: 120 } };
const base = { base: '/' };
export default defineConfig(({ mode }) => ({ fmt: {}, ${spread} }));
`;
    write('vite.config.ts', source);

    const { changed, warnings } = migrateFullAgain();

    const viteConfig = fs.readFileSync(path.join(project, 'vite.config.ts'), 'utf8');
    expect(changed).toBe(warning !== replaced);
    expect(exists('.oxfmtrc.json')).toBe(!!warning);
    expect(reasons(warnings)).toEqual(warning ? [warning] : []);
    expect(viteConfig === source).toBe(warning === replaced);
    expect(viteConfig.includes('singleQuote')).toBe(warning !== replaced);

    // The next run finds the merged settings and does not change them.
    const rerun = migrateFullAgain();
    expect(rerun.changed).toBe(false);
    expect(exists('.oxfmtrc.json')).toBe(!!warning);
    expect(reasons(rerun.warnings)).toEqual(warning === replaced ? [replaced] : []);
    expect(fs.readFileSync(path.join(project, 'vite.config.ts'), 'utf8')).toBe(viteConfig);
  });

  it.each([
    ['a single project', []],
    ['a workspace', ['a']],
  ])(
    'merges and keeps configs that a preset can replace in a first migration of %s',
    (_, packages) => {
      write('package.json', { scripts: { lint: 'oxlint -c .oxlintrc.json', fmt: 'oxfmt' } });
      if (packages.length > 0) {
        write('packages/a/package.json', { name: 'a' });
        write('packages/a/vite.config.ts', 'export default { ...preset };\n');
        write('packages/a/.oxlintrc.json', { rules: { 'no-alert': 'error' } });
      }
      write(
        'vite.config.ts',
        "import preset from '@repo/preset';\nexport default { ...preset, base: '/' };\n",
      );

      const { warnings } = migrate(packages);

      const viteConfig = fs.readFileSync(path.join(project, 'vite.config.ts'), 'utf8');
      expect(viteConfig).toMatch(/\.\.\.preset[^]*no-debugger/);
      expect(viteConfig).toMatch(/\.\.\.preset[^]*singleQuote/);
      expect(viteConfig).not.toContain('// vp migrate:');
      const kept = [
        '.oxlintrc.json',
        '.oxfmtrc.json',
        ...packages.map((name) => `packages/${name}/.oxlintrc.json`),
      ];
      expect(kept.filter(exists)).toEqual(kept);
      expect(warnings).toHaveLength(kept.length + 1);
      const lintConfigs = kept.filter((file) => file.endsWith('.oxlintrc.json')).join(', ');
      expect(warnings.pop()).toBe(
        `Kept ${lintConfigs}, still in use by package.json. Update these references before you delete the kept files.`,
      );
      for (const warning of warnings) {
        expect(warning).toMatch(/^Preserved .* can also set the (lint|fmt) config\. /);
      }
      expect(readJsonFile(path.join(project, 'package.json')).scripts).toEqual({
        lint: 'vp lint -c .oxlintrc.json',
        fmt: 'vp fmt',
      });

      // The next run does not remove the sources.
      retryPreservedOxlintConfigs(project, true, undefined, workspace(packages).packages);
      expect(kept.filter(exists)).toEqual(kept);
    },
  );

  it('keeps the root config that a kept package config extends', () => {
    fs.rmSync(path.join(project, '.oxfmtrc.json'));
    write('packages/a/package.json', { name: 'a' });
    write(
      'packages/a/vite.config.ts',
      "import preset from '@repo/preset';\nexport default { ...preset };\n",
    );
    write('packages/a/.oxlintrc.json', { extends: ['../../.oxlintrc.json'] });

    const { warnings } = migrate(['a']);

    expect(exists('packages/a/.oxlintrc.json')).toBe(true);
    expect(exists('.oxlintrc.json')).toBe(true);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('packages/a/.oxlintrc.json because another object');
    expect(warnings[1]).toContain(
      'Kept .oxlintrc.json, still in use by packages/a/.oxlintrc.json.',
    );
  });

  it('warns once when a retry merges a config that a preset can replace', () => {
    fs.rmSync(path.join(project, '.oxfmtrc.json'));
    write('.oxlintrc.json', { extends: ['./base.json'] });
    write(
      'vite.config.ts',
      "import preset from '@repo/preset';\nexport default { ...preset, base: '/' };\n",
    );
    migrate();
    write('base.json', { rules: { 'no-debugger': 'error' } });
    const report = createMigrationReport();

    expect(retryPreservedOxlintConfigs(project, true, report)).toBe(true);
    migrateFullAgain([], false, report);

    expect(exists('.oxlintrc.json')).toBe(true);
    expect(reasons(report.warnings)).toEqual([canReplace.replace('fmt', 'lint')]);
  });

  it.each([
    ['the workspace root', '../../vite.config.ts'],
    ['a package that merges later', '../b/vite.config.ts'],
  ])('keeps the config of a package that spreads the Vite config of %s', (_, source) => {
    fs.rmSync(path.join(project, '.oxlintrc.json'));
    fs.rmSync(path.join(project, '.oxfmtrc.json'));
    for (const name of ['a', 'b']) {
      write(`packages/${name}/package.json`, { name });
      write(`packages/${name}/.oxfmtrc.json`, { semi: name === 'b' });
    }
    write('packages/b/vite.config.ts', 'export default {};\n');
    write(
      'packages/a/vite.config.ts',
      `import shared from '${source}';\nexport default { ...shared, base: '/a/' };\n`,
    );

    const { warnings } = migrate(['a', 'b']);

    expect(exists('packages/a/.oxfmtrc.json')).toBe(true);
    expect(exists('packages/b/.oxfmtrc.json')).toBe(false);
    expect(reasons(warnings)).toEqual([canReplace]);
  });

  it.each([
    ['always sets fmt', '({ ...shared })'],
    [
      'sets fmt in one of two results',
      "{ if (mode === 'test') return { ...shared }; return createConfig(); }",
    ],
  ])('keeps the configs in a first migration if a shared object %s', (_, body) => {
    fs.rmSync(path.join(project, '.oxlintrc.json'));
    write(
      'vite.config.ts',
      `const shared = { fmt: { printWidth: 120 } };\nexport default defineConfig(({ mode }) => ${body});\n`,
    );

    const { warnings } = migrate();

    expect(exists('.oxfmtrc.json')).toBe(true);
    expect(reasons(warnings)).toEqual([replaced]);
  });

  it.each([
    ['is in a variable', 'const config = { test };\nexport default defineConfig(config);', false],
    ['is inline', 'export default defineConfig({ test });', true],
  ])(
    'merges into the root config and not into a named Vitest project: it %s',
    (_, root, merged) => {
      fs.rmSync(path.join(project, '.oxlintrc.json'));
      const unit = "const unit = defineConfig(() => ({ test: { name: 'unit' } }));";
      write('vite.config.ts', `${unit}\nconst test = { projects: [unit] };\n${root}\n`);

      migrateFullAgain();

      const viteConfig = fs.readFileSync(path.join(project, 'vite.config.ts'), 'utf8');
      expect(viteConfig).toContain(unit);
      expect(viteConfig.match(/singleQuote/g) ?? []).toHaveLength(merged ? 1 : 0);
      expect(exists('.oxfmtrc.json')).toBe(!merged);
    },
  );

  it.each([
    [
      "const unit = defineConfig({ fmt: {}, test: { name: 'unit' } });",
      'defineConfig(config)',
      'Failed to merge',
    ],
    [
      'const vitest = defineConfig({ fmt: {}, test: {} });',
      'process.env.VITEST ? vitest : config',
      'Preserved',
    ],
  ])('does not replace the default fmt block of another config: %s', (other, root, warning) => {
    fs.rmSync(path.join(project, '.oxlintrc.json'));
    const source = `${other}
const config = { test: { projects: [${other.split(' ')[1]}] } };
export default ${root};
`;
    write('vite.config.ts', source);

    const { warnings } = migrateFullAgain();

    expect(fs.readFileSync(path.join(project, 'vite.config.ts'), 'utf8')).toBe(source);
    expect(exists('.oxfmtrc.json')).toBe(true);
    expect(warnings).toEqual([expect.stringContaining(warning)]);
  });

  it.each<[string, string, string, string | JsonObject]>([
    [
      '.oxfmtrc.json',
      'a CI workflow',
      '.github/workflows/ci.yml',
      'run: npx oxfmt -c .oxfmtrc.json --check\n',
    ],
    [
      '.oxfmtrc.json',
      'an editor setting',
      '.vscode/settings.json',
      { 'oxc.fmt.configPath': '.oxfmtrc.json' },
    ],
    [
      '.oxlintrc.json',
      'a CI workflow',
      '.github/workflows/ci.yml',
      'run: npx oxlint -c .oxlintrc.json src\n',
    ],
    [
      '.oxlintrc.json',
      'an editor setting',
      '.vscode/settings.json',
      { 'oxc.configPath': '.oxlintrc.json' },
    ],
  ])('keeps a new %s for %s in a full run', (config, _, filename, content) => {
    const configs = ['.oxlintrc.json', '.oxfmtrc.json'];
    const contents = configs.map((name) => fs.readFileSync(path.join(project, name), 'utf8'));
    for (const name of configs) {
      fs.rmSync(path.join(project, name));
    }
    write(filename, content);
    expect(migrate().warnings).toEqual([]);
    for (const [index, name] of configs.entries()) {
      write(name, contents[index]);
    }

    expect(migrateFullAgain()).toEqual({
      changed: true,
      updates: 2,
      warnings: [expect.stringContaining(`Kept ${config}, still in use by ${filename}.`)],
    });

    const viteConfig = fs.readFileSync(path.join(project, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toContain('"no-debugger": "error"');
    expect(viteConfig).toMatch(/"singleQuote":\s*true/);
    expect(configs.filter(exists)).toEqual([config]);

    expect(rerunFull()).toEqual(NO_UPDATE);
    expect(fs.readFileSync(path.join(project, config), 'utf8')).toBe(
      contents[configs.indexOf(config)],
    );
  });

  it.skipIf(process.platform === 'win32')(
    'keeps the root config behind the symlink of an unmerged package config',
    () => {
      write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] });
      // A runtime dependency keeps the config of this package out of the merge.
      write('packages/a/package.json', {
        name: 'a',
        scripts: { fmt: 'vp fmt -c .oxfmtrc.json' },
        dependencies: { oxfmt: '^0.84.0' },
      });
      fs.symlinkSync('../../.oxfmtrc.json', path.join(project, 'packages/a/.oxfmtrc.json'));

      expect(migrate(['a']).warnings).toEqual([
        expect.stringContaining('Kept .oxfmtrc.json, still in use by packages/a/package.json.'),
      ]);

      expect(exists('packages/a/.oxfmtrc.json')).toBe(true);
    },
  );

  describe('commands that select a package config in a full run', () => {
    beforeEach(() => {
      write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] });
      write('packages/a/package.json', { name: 'a' });
      write('packages/a/.oxlintrc.json', { rules: { 'no-console': 'error' } });
      write('packages/a/.oxfmtrc.json', { semi: false });
    });

    it.each<[string, string]>([
      ['packages/a', 'pnpm exec vp fmt -c .oxfmtrc.json --check src'],
      ['packages/a', 'npx oxfmt -c .oxfmtrc.json --check src'],
      ['packages/a', 'npx --yes oxfmt@latest --config=./.oxfmtrc.json'],
      ['packages/a', 'npm exec -- oxlint -c.oxlintrc.json src'],
      ['packages/a', 'vpx oxlint -c .oxlintrc.json && vp exec oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'NODE_ENV=test pnpm exec cross-env CI=1 vp lint --config .oxlintrc.json'],
      ['packages/a', 'cd src && yarn oxfmt -c ../.oxfmtrc.json'],
      ['packages/a', '../../node_modules/.bin/oxfmt -c .oxfmtrc.json || true'],
      ['.', 'cd packages/a && vp fmt -c .oxfmtrc.json'],
      ['.', 'pnpm -C packages/a exec vp fmt -c .oxfmtrc.json'],
      ['.', 'vp -C packages/a fmt -c .oxfmtrc.json'],
      ['packages/a', 'env CI=1 oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'npx cross-env CI=1 npx oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'pnpm --silent exec oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'npm --prefix ../.. exec -- oxfmt -c .oxfmtrc.json'],
      ['.', 'rm -rf dist; cd packages/a && oxfmt -c .oxfmtrc.json'],
      ['.', 'test -d dist || vp build && cd packages/a && oxfmt -c .oxfmtrc.json'],
      ['.', 'FOO=1 cd packages/a && oxfmt -c .oxfmtrc.json'],
      ['.', 'pnpm --dir=packages/a exec oxfmt -c .oxfmtrc.json'],
      ['.', 'vp -Cpackages/a exec oxfmt -c .oxfmtrc.json'],
    ])('removes the root configs when a script in %s runs `%s`', (directory, command) => {
      const manifest = writeManifest(directory, { scripts: { check: command } });

      expect(migrateFullAgain(['a'])).toEqual({ changed: true, updates: 2, warnings: [] });

      expect(readJsonFile(path.join(project, directory, 'package.json'))).toEqual(manifest);
      expect(exists('.oxlintrc.json')).toBe(false);
      expect(exists('.oxfmtrc.json')).toBe(false);
      expect(exists('packages/a/.oxlintrc.json')).toBe(true);
      expect(exists('packages/a/.oxfmtrc.json')).toBe(true);
    });

    it.each<[string, string, Array<string>]>([
      [
        'keeps',
        'run: npx oxlint -c .oxlintrc.json && npx oxfmt -c .oxfmtrc.json\n',
        ['Kept .oxlintrc.json, .oxfmtrc.json, still in use by .github/workflows/ci.yml'],
      ],
      ['removes', 'run: npm run lint\n', []],
    ])('%s the root configs of a workspace in a full run', (action, workflow, expected) => {
      const isKept = action === 'keeps';
      const packages = ['a'];
      // A full run does not merge the package configs, so these scripts select files that stay.
      const scripts = { lint: 'vp lint -c .oxlintrc.json', fmt: 'vp fmt -c ./.oxfmtrc.json' };
      writeManifest('packages/a', { scripts });
      write('.github/workflows/ci.yml', workflow);

      const { changed, warnings } = migrateFullAgain(packages);

      expect(changed).toBe(true);
      expect(warnings.map((warning) => warning.split('. ')[0])).toEqual(expected);
      const viteConfig = fs.readFileSync(path.join(project, 'vite.config.ts'), 'utf8');
      expect(viteConfig).toContain('"no-debugger": "error"');
      expect(viteConfig).toMatch(/"singleQuote":\s*true/);

      const report = createMigrationReport();
      expect(retryPreservedOxlintConfigs(project, true, report, workspace(packages).packages)).toBe(
        false,
      );
      expect(report.warnings).toEqual([]);
      expect(rerunFull(packages)).toEqual(NO_UPDATE);

      expect(fs.readFileSync(path.join(project, 'vite.config.ts'), 'utf8')).toBe(viteConfig);
      expect(exists('.oxlintrc.json')).toBe(isKept);
      expect(exists('.oxfmtrc.json')).toBe(isKept);
      expect(readJsonFile(path.join(project, 'packages/a/package.json')).scripts).toEqual(scripts);
      expect(readJsonFile(path.join(project, 'packages/a/.oxlintrc.json'))).toEqual({
        rules: { 'no-console': 'error' },
      });
      expect(readJsonFile(path.join(project, 'packages/a/.oxfmtrc.json'))).toEqual({ semi: false });
      expect(exists('packages/a/vite.config.ts')).toBe(false);
    });

    // Each script selects the root config, or can select it because its directory is not clear.
    it.each<[string, string]>([
      ['packages/a', 'pnpm exec vp fmt -c ../../.oxfmtrc.json --check src'],
      ['packages/a', 'npx oxfmt -c ../../.oxfmtrc.json --check src'],
      ['packages/a', 'cd ../.. && npx oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'pushd ../.. && npx oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'FOO=1 cd ../.. && npx oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'command cd ../.. && npx oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'cd ../..; vp exec oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'pnpm -C ../.. exec oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'pnpm -C../.. exec oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'pnpm -wC../.. exec oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'pnpm -F root exec oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'pnpm -Froot exec oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'pnpm -Fmissing exec oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'pnpm --parallel exec oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'pnpm --workspace-root exec oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'pnpm --workspace-root=true exec oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'pnpm -rw exec oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'pnpm -w oxfmt -c .oxfmtrc.json'],
      ['packages/a', 'vp -C ../.. exec oxfmt -c .oxfmtrc.json'],
      ['.', 'npx oxfmt -c .oxfmtrc.json'],
      ['.', 'npx --yes oxfmt@latest -c .oxfmtrc.json'],
      ['.', 'vpx oxfmt -c .oxfmtrc.json'],
      ['.', 'vp exec oxfmt -c .oxfmtrc.json'],
      ['.', 'vp dlx oxfmt -c .oxfmtrc.json'],
      ['.', 'pnpm exec vp exec -- oxfmt -c .oxfmtrc.json'],
      ['.', 'npx cross-env CI=1 npx oxfmt -c .oxfmtrc.json'],
      ['.', 'CI=1 cross-env-shell FOO=1 "vp exec oxfmt -c .oxfmtrc.json"'],
      ['.', 'pnpm exec cross-env-shell oxfmt -c .oxfmtrc.json'],
      ['.', 'test -d dist || cd packages/a && npx oxfmt -c .oxfmtrc.json'],
      ['.', 'npm --prefix packages/a exec -- oxfmt -c .oxfmtrc.json'],
      ['.', 'pnpm -w -C packages/a exec oxfmt -c .oxfmtrc.json'],
      // Yarn 1 runs `exec` in the current directory, and Yarn 4 in `packages/a`.
      ['.', 'yarn --cwd packages/a exec oxfmt -c .oxfmtrc.json'],
    ])('does not merge the root config when a script in %s runs `%s`', (directory, command) => {
      const manifest = writeManifest(directory, { scripts: { check: command } });

      // The only update is the merge of `.oxlintrc.json`.
      expect(migrateFullAgain(['a'])).toEqual({ changed: true, updates: 1, warnings: [] });

      expect(readJsonFile(path.join(project, directory, 'package.json'))).toEqual(manifest);
      expect(readJsonFile(path.join(project, '.oxfmtrc.json'))).toEqual({ singleQuote: true });
      expect(readJsonFile(path.join(project, 'packages/a/.oxfmtrc.json'))).toEqual({ semi: false });
      // The cleanup reads the same script, and must not take the root config for the package config.
      const selected = findSelectedOxcConfigs(command, path.join(project, directory));
      expect(selected.map(({ file }) => file)).not.toContain(
        path.join(project, 'packages/a/.oxfmtrc.json'),
      );
    });

    it('keeps the merged root config when a script names it outside an Oxfmt command', () => {
      const scripts = { check: 'npx oxfmt -c .oxfmtrc.json && node format.js .oxfmtrc.json' };
      writeManifest('packages/a', { scripts });

      expect(migrateFullAgain(['a'])).toEqual({
        changed: true,
        updates: 2,
        warnings: [
          expect.stringContaining('Kept .oxfmtrc.json, still in use by packages/a/package.json.'),
        ],
      });

      expect(readJsonFile(path.join(project, 'packages/a/package.json')).scripts).toEqual(scripts);
      expect(exists('.oxfmtrc.json')).toBe(true);
    });

    it
      .skipIf(process.platform === 'win32')
      .each(['pnpm exec vp fmt -c .oxfmtrc.json', 'npx oxfmt -c .oxfmtrc.json'])(
      'keeps the root config when `%s` selects a symlink to it',
      (command) => {
        const manifest = writeManifest('packages/a', { scripts: { check: command } });
        fs.rmSync(path.join(project, 'packages/a/.oxfmtrc.json'));
        fs.symlinkSync('../../.oxfmtrc.json', path.join(project, 'packages/a/.oxfmtrc.json'));

        migrateFullAgain(['a']);

        expect(readJsonFile(path.join(project, 'packages/a/package.json'))).toEqual(manifest);
        expect(readJsonFile(path.join(project, 'packages/a/.oxfmtrc.json'))).toEqual({
          singleQuote: true,
        });
      },
    );
  });

  // lint-staged runs the tasks of a single config in the directory where it starts.
  describe('a lint-staged config in only one package', () => {
    const TASKS = { '*.js': 'oxlint -c .oxlintrc.json' };

    beforeEach(() => {
      write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] });
      write('packages/a/package.json', { name: 'a', 'lint-staged': TASKS });
      write('packages/a/src/index.js', "console.log('a');\n");
    });

    it('keeps the root config that its tasks can read in a full run', () => {
      write('packages/a/.oxlintrc.json', { rules: { 'no-console': 'error' } });

      expect(migrateFullAgain(['a']).warnings).toEqual([
        expect.stringContaining('Kept .oxlintrc.json, still in use by packages/a/package.json.'),
      ]);

      expect(readJsonFile(path.join(project, 'packages/a/package.json'))).toEqual({
        name: 'a',
        'lint-staged': TASKS,
      });
      expect(exists('.oxlintrc.json')).toBe(true);
    });

    it('runs its tasks from the root and from the package after a later migration', () => {
      migrate(['a']);
      write('packages/a/.oxlintrc.json', { rules: { 'no-console': 'error' } });
      const { packages } = workspace(['a']);
      retryPreservedOxlintConfigs(project, true, createMigrationReport(), packages);
      execFileSync('git', ['init'], { cwd: project, stdio: 'ignore' });
      execFileSync('git', ['add', '.'], { cwd: project, stdio: 'ignore' });

      expect(lintStaged()).toMatchObject({ status: 0 });
      // Only the package config has the `no-console` rule.
      expect(lintStaged('--cwd', 'packages/a')).toEqual({
        status: 1,
        output: expect.stringContaining('no-console'),
      });
    });
  });

  it.each([
    { first: 'the first migration', run: migrate, packages: [] },
    { first: 'the first migration', run: migrate, packages: ['a'] },
    { first: 'a full run', run: migrateFullAgain, packages: [] },
    { first: 'a full run', run: migrateFullAgain, packages: ['a'] },
  ])(
    'merges a new .oxlintrc.json after a later run removed the one that $first kept (packages: $packages)',
    ({ packages, run }) => {
      const workflow = '.github/workflows/ci.yml';
      const retry = () =>
        retryPreservedOxlintConfigs(
          project,
          true,
          createMigrationReport(),
          workspace(packages).packages,
        );
      write('packages/a/package.json', { name: 'a' });
      write('.oxlintrc.json', '{}\n');
      write(workflow, 'run: npx oxlint -c .oxlintrc.json && npx oxfmt -c .oxfmtrc.json --check\n');
      run(packages);
      const kept = readViteConfig();

      expect(retry()).toBe(false);
      expect(exists('.oxlintrc.json')).toBe(true);
      expect(readViteConfig()).toBe(kept);

      write(workflow, 'run: vp lint src && npx oxfmt -c .oxfmtrc.json --check\n');
      expect(retry()).toBe(true);
      expect(exists('.oxlintrc.json')).toBe(false);
      expect(readViteConfig()).toBe(kept.replace(/^\/\/ vp migrate: merged \.oxlintrc.*\n/m, ''));
      expect(readViteConfig()).toContain('// vp migrate: merged .oxfmtrc.json.\n');

      write('.oxlintrc.json', { rules: { 'no-console': 'error' } });
      expect(migrateFullAgain(packages)).toEqual({ changed: true, updates: 1, warnings: [] });
      expect(exists('.oxlintrc.json')).toBe(false);
      expect(readViteConfig()).toContain('"no-console": "error"');
    },
  );

  // The merged settings can look like the default block, which a new config replaces.
  it.each(
    [
      { config: '.oxlintrc.json', key: 'lint', command: 'vp lint src' },
      { config: '.oxfmtrc.json', key: 'fmt', command: 'vp fmt --check src' },
    ].flatMap((row) => [
      { ...row, first: 'the first migration', run: () => migrate(), isUsed: true },
      { ...row, first: 'a full run', run: () => migrateFullAgain(), isUsed: true },
      { ...row, first: 'a full run', run: () => migrateFullAgain(), isUsed: false },
    ]),
  )(
    'needs a manual merge when an empty $config changes after $first kept it (still used: $isUsed)',
    ({ config, key, command, run, isUsed }) => {
      const workflow = '.github/workflows/ci.yml';
      write('.oxlintrc.json', '{}\n');
      write('.oxfmtrc.json', '{}\n');
      write(workflow, 'run: npx oxlint -c .oxlintrc.json && npx oxfmt -c .oxfmtrc.json --check\n');
      expect(run().warnings).toEqual([
        expect.stringContaining('Kept .oxlintrc.json, .oxfmtrc.json, still in use by'),
      ]);
      expect(rerunFull()).toEqual(NO_UPDATE);

      write(config, key === 'lint' ? { rules: { 'no-console': 'error' } } : { semi: false });
      if (!isUsed) {
        write(workflow, `run: ${command}\n`);
      }

      expect(rerunFull()).toEqual(manualMerge(key));
    },
  );

  it.each([
    { first: 'the first migration', run: () => migrate(['a']) },
    { first: 'a full run', run: () => migrateFullAgain(['a']) },
  ])('merges a new root .oxlintrc.json after $first of a workspace removed one', ({ run }) => {
    write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] });
    write('packages/a/package.json', { name: 'a' });
    write('.oxlintrc.json', '{}\n');
    expect(run().warnings).toEqual([]);
    expect(exists('.oxlintrc.json')).toBe(false);

    write('.oxlintrc.json', { rules: { 'no-console': 'error' } });
    expect(migrateFullAgain(['a'])).toEqual({ changed: true, updates: 1, warnings: [] });

    expect(exists('.oxlintrc.json')).toBe(false);
    expect(readViteConfig()).toContain('"no-console": "error"');
    expect(readViteConfig()).not.toContain('// vp migrate: merged');
  });

  describe('an .oxfmtrc.json that an earlier full run merged', () => {
    const workflow = '.github/workflows/ci.yml';

    function mergeOnce(content: string) {
      fs.rmSync(path.join(project, '.oxlintrc.json'));
      write('.oxfmtrc.json', content);
      write(workflow, 'run: npx oxfmt -c .oxfmtrc.json --check src\n');
      expect(migrateFullAgain()).toEqual({
        changed: true,
        updates: 1,
        warnings: [expect.stringContaining(`Kept .oxfmtrc.json, still in use by ${workflow}.`)],
      });
    }

    it.each([
      ['no settings', '{}\n'],
      ['only a schema', '{\n  "$schema": "./schema.json"\n}\n'],
      ['a setting', '{ "semi": false }\n'],
      ['a schema on the same line', '{ "$schema": "./schema.json", "semi": false }\n'],
      [
        'comments and nested settings',
        '{\n  // Style\n  "printWidth": 100,\n  "overrides": [{ "files": ["*.md"], "options": { "semi": true } }],\n}\n',
      ],
      ['ignore patterns', '{ "ignorePatterns": ["dist/**", "!dist/keep.js"], "tabWidth": 4 }\n'],
      ['an empty ignore list', '{ "ignorePatterns": [] }\n'],
    ])('stays without a warning when it has %s', (_, content) => {
      mergeOnce(content);

      expect(rerunFull()).toEqual(NO_UPDATE);
      // The file no longer has a user, but its settings are still in the Vite config.
      write(workflow, 'run: vp fmt --check src\n');
      expect(rerunFull()).toEqual(NO_UPDATE);
    });

    describe('into several returned configs', () => {
      const results = [
        "if (command === 'serve') return { server: { port: 3000 } };",
        'if (isPreview) return shared;',
        'return { build: { sourcemap: true } };',
      ];

      beforeEach(() => {
        write(
          'vite.config.ts',
          `const shared = {};\nexport default defineConfig(({ command, isPreview }) => {\n${results.join('\n')}\n});\n`,
        );
      });

      it.each([
        '{}\n',
        '{ "semi": false }\n',
        '{ "ignorePatterns": ["dist/**"], "tabWidth": 4 }\n',
      ])('stays without a warning when it has %s', (content) => {
        mergeOnce(content);

        expect(rerunFull()).toEqual(NO_UPDATE);
        write(workflow, 'run: vp fmt --check src\n');
        expect(rerunFull()).toEqual(NO_UPDATE);
      });

      it.each(
        [0, 1, 2].flatMap((index) => [
          { index, change: 'changes', block: 'fmt: { semi: true },' },
          { index, change: 'removes', block: '' },
        ]),
      )('needs a manual merge when the user $change block $index', ({ index, block }) => {
        mergeOnce('{ "semi": false }\n');
        const config = fs.readFileSync(path.join(project, 'vite.config.ts'), 'utf8');
        const blocks = [...config.matchAll(/fmt: \{[^}]*\},/g)];
        expect(blocks).toHaveLength(results.length);
        const { 0: merged, index: start } = blocks[index];
        write(
          'vite.config.ts',
          config.slice(0, start) + block + config.slice(start + merged.length),
        );

        expect(rerunFull()).toEqual(manualMerge('fmt'));
      });
    });

    it('stays without a warning after `vp fmt` and a new route tree change the block', () => {
      const content = '{ "semi": false, "ignorePatterns": ["dist/**"] }\n';
      mergeOnce(content);
      write(
        'vite.config.ts',
        "export default {\n  fmt: { ignorePatterns: ['dist/**', 'src/routeTree.gen.ts'], semi: false },\n}\n",
      );

      expect(rerunFull()).toEqual(NO_UPDATE);
    });

    it.each([
      ['a changed setting', '{ "semi": true }\n'],
      ['a new setting', '{ "semi": false, "tabWidth": 4 }\n'],
      ['a removed setting', '{}\n'],
      ['a new ignore pattern', '{ "semi": false, "ignorePatterns": ["dist/**"] }\n'],
    ])('needs a manual merge when it has %s', (_, content) => {
      mergeOnce('{ "semi": false }\n');
      write('.oxfmtrc.json', content);

      expect(rerunFull()).toEqual(manualMerge('fmt'));
    });
  });

  it('updates the scripts that select a converted ESLint config in a full run', () => {
    write('package.json', {
      name: 'cleanup-test',
      scripts: { lint: 'vp lint -c .oxlintrc.json src' },
    });

    expect(migrateFullAgain([], true)).toEqual({ changed: true, updates: 2, warnings: [] });

    expect(readJsonFile(path.join(project, 'package.json')).scripts).toEqual({
      lint: 'vp lint src',
    });
    expect(exists('.oxlintrc.json')).toBe(false);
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

  it('keeps a config that a connected TypeScript config imports', () => {
    write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] });
    write('packages/a/package.json', {
      name: 'a',
      type: 'module',
      scripts: { lint: 'oxlint -c oxlint.config.ts && oxfmt -c .oxfmtrc.json' },
    });
    write('packages/a/.oxfmtrc.json', { semi: false });
    write(
      'packages/a/oxlint.config.ts',
      "import base from '../../.oxlintrc.json' with { type: 'json' };\n\nexport default { extends: [base] };\n",
    );

    expect(migrate(['a']).warnings).toEqual([
      expect.stringContaining('Kept .oxlintrc.json, still in use by packages/a/oxlint.config.ts.'),
    ]);

    expect(exists('.oxlintrc.json')).toBe(true);
    expect(exists('packages/a/.oxfmtrc.json')).toBe(false);
    expect(readJsonFile(path.join(project, 'packages/a/package.json')).scripts).toEqual({
      lint: 'vp lint -c vite.config.ts && vp fmt',
    });
    expect(fs.readFileSync(path.join(project, 'packages/a/vite.config.ts'), 'utf8')).toContain(
      "import oxlintConfig from './oxlint.config.js';",
    );
  });

  it('updates the scripts of a workspace', () => {
    write('package.json', {
      name: 'root',
      private: true,
      workspaces: ['packages/*'],
      scripts: { fmt: 'oxfmt -c .oxfmtrc.json' },
    });
    write('.oxfmtrc.json', {});
    write('packages/a/package.json', {
      name: 'a',
      scripts: { fmt: 'oxfmt -c ../../.oxfmtrc.json' },
    });

    const report = migrate(['a']);

    expect(report.warnings).toEqual([]);
    expect(report.mergedConfigCount).toBe(2);
    expect(readJsonFile(path.join(project, 'package.json')).scripts).toMatchObject({
      fmt: 'vp fmt',
    });
    expect(readJsonFile(path.join(project, 'packages/a/package.json')).scripts).toEqual({
      fmt: 'vp fmt -c ../../vite.config.ts',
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

  it.skipIf(process.platform === 'win32')('keeps the target of a kept symlink', () => {
    write('packages/a/package.json', { name: 'a' });
    write(
      'packages/a/vite.config.ts',
      "import preset from '@repo/preset';\nexport default { ...preset };\n",
    );
    fs.symlinkSync('../../.oxfmtrc.json', path.join(project, 'packages/a/.oxfmtrc.json'));

    expect(reasons(migrate(['a']).warnings)).toEqual([canReplace]);

    expect(exists('packages/a/.oxfmtrc.json')).toBe(true);
    expect(exists('.oxfmtrc.json')).toBe(true);
  });

  it.each([
    ['updates', 'vp lint', ''],
    ['keeps', 'vp lint -c .oxlintrc.json', 'lint:\n\tnpx oxlint -c .oxlintrc.json\n'],
  ])('%s the commands when a retry merges a config', (_, lint, makefile) => {
    write('.oxlintrc.json', { extends: ['./base.json'] });
    write('package.json', { name: 'root', scripts: { lint: 'oxlint -c .oxlintrc.json' } });
    write('Makefile', makefile);
    migrate();
    write('base.json', { rules: { 'no-debugger': 'error' } });
    const report = createMigrationReport();

    expect(retryPreservedOxlintConfigs(project, true, report)).toBe(true);

    expect(report.warnings).toHaveLength(makefile ? 1 : 0);
    expect(readJsonFile(path.join(project, 'package.json')).scripts).toEqual({ lint });
    expect(exists('.oxlintrc.json')).toBe(!!makefile);
  });

  describe('with Git hooks', () => {
    beforeEach(() => {
      execFileSync('git', ['init', '-q'], { cwd: project });
      write('package.json', {
        name: 'cleanup-test',
        devDependencies: { oxfmt: '^0.84.0', oxlint: '^1.0.0' },
      });
    });

    it.each([
      ['./node_modules/.bin/oxfmt --check index.js', ['.oxfmtrc.json']],
      ['npx oxfmt --config .oxfmtrc.json --check index.js', ['.oxfmtrc.json']],
      ['npx oxfmt -c "$PWD/.oxfmtrc.json" --check index.js', ['.oxfmtrc.json']],
      ['cd src && npx --no-install oxlint .', ['.oxlintrc.json']],
      ['npx oxfmt && npx oxlint', ['.oxfmtrc.json', '.oxlintrc.json']],
      ['npx oxfmt -c format.json --check index.js', []],
      ['npx vp fmt --check index.js', []],
    ])('keeps the configs that the hook reads: %s', (command, expected) => {
      write('src/index.js', '');
      writeHook(command);

      const { warnings } = migrate();

      expect(configs()).toEqual(expected);
      expect(warnings.map((warning) => warning.split('. ')[0])).toEqual(
        expected.length > 0
          ? [`Kept ${expected.toReversed().join(', ')}, still in use by .git/hooks/pre-commit`]
          : [],
      );
      expect(readViteConfig()).toContain('singleQuote');
      // A later run keeps them too.
      expect(rerunFull()).toEqual(NO_UPDATE);
      expect(retryPreservedOxlintConfigs(project, true)).toBe(false);
      expect(configs()).toEqual(expected);
    });

    it.each([
      ['lefthook.toml', '[pre-commit.commands.fmt]\nrun = "npx oxfmt --check {staged_files}"\n'],
      [
        'package.json',
        {
          name: 'cleanup-test',
          devDependencies: { oxfmt: '^0.84.0' },
          'lint-staged': { '*.js': 'oxfmt --check' },
        },
      ],
      [
        '.pre-commit-config.yaml',
        'repos:\n  - repo: https://github.com/oxc-project/mirrors-oxfmt\n    hooks:\n      - id: oxfmt\n',
      ],
    ])('keeps the config that a command in %s reads', (file, content) => {
      write(file, content);

      expect(migrate().warnings).toEqual([
        expect.stringContaining(`Kept .oxfmtrc.json, still in use by ${file}.`),
      ]);

      expect(configs()).toEqual(['.oxfmtrc.json']);
    });

    it.each([
      ['npx oxfmt --check .', ['.oxfmtrc.json', 'packages/a/.oxfmtrc.json']],
      ['npx oxfmt --check --disable-nested-config .', ['.oxfmtrc.json']],
      ['cd packages/a && npx oxfmt --check .', ['packages/a/.oxfmtrc.json']],
      ['cd packages/b && npx oxfmt --check .', ['.oxfmtrc.json']],
      // The tool of a package runs in the root here.
      [
        './packages/a/node_modules/.bin/oxfmt --check .',
        ['.oxfmtrc.json', 'packages/a/.oxfmtrc.json'],
      ],
      ['pnpm --filter a exec oxfmt --check .', ['packages/a/.oxfmtrc.json']],
      ['pnpm --filter a exec lint-staged --config checks.json', ['packages/a/.oxfmtrc.json']],
      ['npx --prefix packages/a oxfmt --check --disable-nested-config .', ['.oxfmtrc.json']],
      ['cd "$DIR" && npx oxfmt --check .', ['.oxfmtrc.json', 'packages/a/.oxfmtrc.json']],
    ])('keeps the configs in a workspace that the hook finds: %s', (command, expected) => {
      write('package.json', { name: 'root', private: true, workspaces: ['packages/*'] });
      write('packages/a/package.json', { name: 'a' });
      write('packages/a/.oxfmtrc.json', { semi: false });
      write('packages/a/checks.json', { '*.js': 'oxfmt --check' });
      write('packages/b/package.json', { name: 'b' });
      writeHook(command);

      migrate(['a', 'b']);

      expect(configs()).toEqual(expected);
    });

    it('keeps the config that a local script of the hook reads', () => {
      write('scripts/check.sh', '#!/bin/sh\ncd src\nnpx oxfmt --check .\n');
      write('src/index.js', '');
      writeHook('sh scripts/check.sh');

      expect(migrate().warnings).toEqual([
        expect.stringContaining('Kept .oxfmtrc.json, still in use by scripts/check.sh.'),
      ]);

      expect(configs()).toEqual(['.oxfmtrc.json']);
    });

    it('keeps the config that a command in a selected lint-staged config reads', () => {
      write('checks.json', { '*.js': 'oxfmt --check' });
      writeHook('npx lint-staged --config checks.json');

      expect(migrate().warnings).toEqual([
        expect.stringContaining('Kept .oxfmtrc.json, still in use by checks.json.'),
      ]);
    });

    it('names the package.json whose script the hook runs', () => {
      write('package.json', { scripts: { check: 'npx oxfmt --check .' } });
      writeHook('npm run check');

      expect(migrate().warnings).toEqual([
        expect.stringContaining('Kept .oxfmtrc.json, still in use by package.json.'),
      ]);
    });

    it.each([
      ['args: [-c, format.json]', []],
      ['args: [--check]', ['.oxfmtrc.json']],
    ])('reads the arguments of a pre-commit hook: %s', (args, expected) => {
      write(
        '.pre-commit-config.yaml',
        `repos:\n  - repo: local\n    hooks:\n      - { id: fmt, language: system, entry: npx oxfmt, ${args} }\n`,
      );

      migrate();

      expect(configs()).toEqual(expected);
    });

    it('keeps the config that a hook of the repository finds in a subdirectory project', () => {
      fs.renameSync(path.join(project, '.git'), path.join(directory, '.git'));
      const hook = path.join(directory, '.git/hooks/pre-commit');
      fs.mkdirSync(path.dirname(hook), { recursive: true });
      fs.writeFileSync(hook, '#!/bin/sh\nnpx oxfmt --check .\n', { mode: 0o755 });

      migrate();

      expect(configs()).toEqual(['.oxfmtrc.json']);
    });

    it('removes the configs when Vite+ hooks replace the hook', () => {
      writeHook('npx oxfmt --check index.js');
      const report = createMigrationReport();

      rewriteStandaloneProject(project, workspace(), false, true, report);

      expect(report.warnings).toEqual([]);
      expect(configs()).toEqual([]);
    });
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

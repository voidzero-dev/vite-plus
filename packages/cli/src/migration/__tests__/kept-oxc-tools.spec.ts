import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WorkspaceInfo } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import { readJsonFile } from '../../utils/json.ts';
import {
  collectRetainedImportDependencies,
  connectOxcConfigs,
  detectPendingCoreMigration,
  finalizeCoreMigrationForExistingVitePlus,
  finalizeExistingVitePlusFullConfigs,
  injectLintTypeCheckDefaults,
  installGitHooks,
  keepsEslint,
  retryPreservedOxlintConfigs,
  rewriteMonorepo,
  rewriteStandaloneProject,
  shouldSkipStagedMigrationForHooks,
} from '../migrator.ts';
import { createMigrationReport } from '../report.ts';

const EDITABLE = `import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({});\n`;
// Migration cannot see the object that the function returns.
const OPAQUE = `import { createConfig } from './create-config.ts';\n\nexport default createConfig();\n`;
const SCRIPTS = {
  lint: 'oxlint src --deny-warnings',
  format: 'oxfmt src',
  ci: 'oxlint && oxfmt --check',
};
const TOOLS = { oxlint: '^1.60.0', oxfmt: '^0.60.0', 'oxlint-tsgolint': '^0.20.0' };
const LINT = { rules: { 'no-console': 'error' } };
const FMT = { semi: false };

describe('Oxlint and Oxfmt configs that the Vite config cannot get', () => {
  let root: string;

  const write = (filename: string, content: string | object) => {
    const file = path.join(root, filename);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  };
  const read = (filename: string) => fs.readFileSync(path.join(root, filename), 'utf8');
  const exists = (filename: string) => fs.existsSync(path.join(root, filename));
  const manifest = (dir = '.') => readJsonFile(path.join(root, dir, 'package.json'));
  const writeManifest = (dir = '.', extra: object = {}) =>
    write(path.join(dir, 'package.json'), {
      name: path.basename(dir),
      scripts: SCRIPTS,
      devDependencies: { vite: '^7.0.0', ...TOOLS },
      ...extra,
    });
  const workspace = (packages: Array<string> = []): WorkspaceInfo => ({
    rootDir: root,
    isMonorepo: packages.length > 0,
    monorepoScope: '',
    workspacePatterns: packages,
    parentDirs: [],
    packages: packages.map((dir) => ({ name: path.basename(dir), path: dir })),
    packageManager: PackageManager.pnpm,
    packageManagerVersion: '12.11.2',
    downloadPackageManager: {
      name: PackageManager.pnpm,
      packageName: 'pnpm',
      version: '12.11.2',
      installDir: root,
      binPrefix: root,
      binPaths: {},
    },
  });
  /** The steps of the first migration with Git hooks. */
  const migrate = (packages: Array<string> = []) => {
    const report = createMigrationReport();
    const info = workspace(packages);
    const skipStaged = shouldSkipStagedMigrationForHooks(
      root,
      true,
      info.packageManager,
      info.packages,
    );
    if (packages.length) {
      rewriteMonorepo(info, skipStaged, true, report);
    } else {
      rewriteStandaloneProject(root, info, skipStaged, true, report);
    }
    const hasHooks = installGitHooks(root, true, report, undefined, info.packages);
    return { ...report, hasHooks };
  };
  /** The steps of `vp migrate` in an existing Vite+ project that read or change these tools. */
  const migrateExisting = ({
    full = false,
    packages = [],
    migrateTsup,
    keepsHooks,
  }: {
    full?: boolean;
    packages?: Array<string>;
    migrateTsup?: () => void;
    keepsHooks?: boolean;
  } = {}) => {
    const report = createMigrationReport();
    const info = workspace(packages);
    if (full) {
      connectOxcConfigs([root], true, report);
    }
    const retained = collectRetainedImportDependencies(info, undefined, report, {
      merges: full ? 'root' : 'pending',
    });
    const { keptTools } = retained;
    const { manualWarnings } = finalizeCoreMigrationForExistingVitePlus(
      info,
      true,
      report,
      detectPendingCoreMigration(info, keptTools),
      undefined,
      keptTools,
    );
    retryPreservedOxlintConfigs(root, true, report, info.packages);
    if (full) {
      migrateTsup?.();
      finalizeExistingVitePlusFullConfigs(info, {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: !!migrateTsup,
        mergeStandaloneOxc: true,
        keepsHooks,
        report,
        keptTools,
      });
    }
    return { report, manualWarnings, bundled: retained.bundled };
  };
  /** Run one kind of migration. Return the tools and the JSON configs that stay, with the reason. */
  const run = (isFirst: boolean, keepsHooks = true) => {
    let warnings: Array<string>;
    let bundled: ReadonlySet<string> | undefined;
    if (isFirst) {
      ({ warnings } = migrate());
    } else {
      const result = migrateExisting({ full: true, keepsHooks });
      ({ warnings } = result.report);
      bundled = result.bundled.get(root) ?? new Set();
    }
    const declared = Object.keys(manifest().devDependencies ?? {});
    const tools = declared.filter((name) => name === 'oxlint' || name === 'oxfmt');
    return {
      // A later step of an existing project removes the other dependencies.
      tools: bundled ? tools.filter((name) => bundled.has(name)) : tools,
      configs: ['.oxlintrc.json', '.oxfmtrc.json'].filter(exists),
      users: warnings.flatMap((text) => /^Kept .*, still in use by (.*?)\. /.exec(text)?.[1] ?? []),
    };
  };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-kept-oxc-tools-')));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps both tools if the Vite config cannot get their JSON configs', () => {
    writeManifest();
    write('vite.config.ts', OPAQUE);
    write('.oxlintrc.json', LINT);
    write('.oxfmtrc.json', FMT);

    const { warnings } = migrate();

    expect(manifest().scripts).toEqual(SCRIPTS);
    expect(manifest().devDependencies).toMatchObject(TOOLS);
    expect(exists('.oxlintrc.json')).toBe(true);
    expect(exists('.oxfmtrc.json')).toBe(true);
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Kept oxlint because `vp lint` does not read .*\.oxlintrc\.json\./),
        expect.stringMatching(/^Kept oxfmt because `vp fmt` does not read .*\.oxfmtrc\.json\./),
      ]),
    );
  });

  it('replaces the tool whose config merges, and only that one', () => {
    writeManifest();
    write('vite.config.ts', EDITABLE);
    write('.oxlintrc.json', { extends: ['./missing.json'] });
    write('.oxfmtrc.json', FMT);

    migrate();

    expect(manifest().scripts).toEqual({
      lint: 'oxlint src --deny-warnings',
      format: 'vp fmt src',
      ci: 'oxlint && vp fmt --check',
    });
    expect(manifest().devDependencies).toMatchObject({ oxlint: '^1.60.0' });
    expect(manifest().devDependencies).not.toHaveProperty('oxfmt');
    expect(read('vite.config.ts')).toContain('fmt: {"semi":false}');
  });

  it('keeps Oxlint if the Vite config cannot import shared rules from node_modules', () => {
    writeManifest();
    write('node_modules/team/oxlint.json', LINT);
    write('.oxlintrc.json', { extends: ['./node_modules/team/oxlint.json'] });

    migrate();

    expect(manifest().scripts).toHaveProperty('lint', SCRIPTS.lint);
    expect(manifest().devDependencies).toHaveProperty('oxlint');
    expect(exists('.oxlintrc.json')).toBe(true);
  });

  it('keeps Oxlint if the Vite config cannot import oxlint.config.ts', () => {
    writeManifest();
    write('vite.config.ts', OPAQUE);
    write('oxlint.config.ts', `import { defineConfig } from 'oxlint';\n\nexport default {};\n`);

    migrate();

    expect(manifest().scripts).toHaveProperty('lint', SCRIPTS.lint);
    expect(manifest().devDependencies).toMatchObject({
      oxlint: '^1.60.0',
      'oxlint-tsgolint': '^0.20.0',
    });
  });

  it('replaces both tools if a project has no config for them', () => {
    writeManifest();
    write('vite.config.ts', OPAQUE);

    expect(migrate().warnings.join('\n')).not.toContain('Kept');

    expect(manifest().scripts).toHaveProperty('ci', 'vp lint && vp fmt --check');
    expect(manifest().devDependencies).not.toHaveProperty('oxlint');
  });

  it('keeps the Git hooks until the Vite config has the settings', () => {
    const rules = { '*.ts': ['oxlint --fix', 'oxfmt'] };
    writeManifest('.', { 'lint-staged': rules });
    write('vite.config.ts', EDITABLE);
    write('.oxlintrc.json', { extends: ['./missing.json'] });

    const { hasHooks, warnings } = migrate();

    expect(hasHooks).toBe(false);
    expect(warnings).toContainEqual(expect.stringContaining('run `vp migrate --hooks`'));
    expect(manifest()).toHaveProperty('lint-staged', rules);
    expect(manifest().devDependencies).toMatchObject({ oxlint: '^1.60.0', oxfmt: '^0.60.0' });

    write('vite.config.ts', EDITABLE.replace('{}', '{ lint: {} }'));
    fs.rmSync(path.join(root, '.oxlintrc.json'));
    migrateExisting();

    expect(installGitHooks(root, true, createMigrationReport())).toBe(true);
    expect(read('vite.config.ts')).toMatch(/"vp lint --fix",\s*"vp fmt"/);
  });

  // The hook formats the staged files of all packages.
  it.each([
    ['.oxlintrc.json', LINT, true],
    ['.oxfmtrc.json', FMT, false],
    ['oxfmt.config.ts', `export default { semi: false };\n`, false],
  ])('checks %s of a package before the hook setup', (filename, config, hasHooks) => {
    writeManifest('.', { 'lint-staged': { '*.ts': 'oxfmt' } });
    write('vite.config.ts', EDITABLE);
    writeManifest('packages/web');
    write('packages/web/vite.config.ts', OPAQUE);
    write(`packages/web/${filename}`, config);

    expect(migrate(['packages/web']).hasHooks).toBe(hasHooks);
    expect(read('vite.config.ts').includes('staged')).toBe(hasHooks);
    expect('lint-staged' in manifest()).toBe(!hasHooks);
  });

  it('does not set up hooks for a staged block of the user', () => {
    writeManifest();
    write('vite.config.ts', EDITABLE.replace('{}', `{ staged: { '*': 'vp check --fix' } }`));
    write('.oxfmtrc.json', '{ "semi": }');

    expect(migrate().hasHooks).toBe(false);
  });

  // The merge would remove a semicolon that this syntax needs.
  it('keeps the tool if the merged Vite config has a syntax error', () => {
    const vite = `import { defineConfig } from 'vite';
export default defineConfig(({ mode }) => {
  switch (mode) {
    case 'lib': return { base: '/lib/' }; default: return { base: '/' };
  }
});
`;
    writeManifest();
    write('vite.config.ts', vite);
    write('.oxfmtrc.json', FMT);

    migrate();

    expect(read('vite.config.ts')).not.toContain('semi');
    expect(manifest().scripts).toHaveProperty('format', SCRIPTS.format);
  });

  it('decides for each package of a workspace', () => {
    const packages = ['packages/web', 'packages/lib'];
    ['.', ...packages].forEach((dir) => writeManifest(dir));
    write('packages/web/vite.config.ts', OPAQUE);
    ['.', ...packages].forEach((dir) => write(path.join(dir, '.oxlintrc.json'), LINT));

    const { warnings } = migrate(packages);

    expect(manifest('packages/web').scripts).toHaveProperty('ci', 'oxlint && vp fmt --check');
    expect(manifest('packages/web').devDependencies).toHaveProperty('oxlint');
    for (const dir of ['.', 'packages/lib']) {
      expect(manifest(dir).scripts).toHaveProperty('ci', 'vp lint && vp fmt --check');
      expect(manifest(dir).devDependencies).not.toHaveProperty('oxlint');
      expect(read(path.join(dir, 'vite.config.ts'))).toContain('no-console');
    }
    expect(warnings.filter((warning) => warning.startsWith('Kept'))).toEqual([
      expect.stringMatching(/does not read \S*packages\/web\/\.oxlintrc\.json\./),
    ]);

    // The next run completes the migration.
    write('packages/web/vite.config.ts', EDITABLE.replace('{}', `{ lint: {} }`));
    fs.rmSync(path.join(root, 'packages/web/.oxlintrc.json'));
    const { manualWarnings } = migrateExisting({ packages });

    expect(manifest('packages/web').scripts).toHaveProperty('ci', 'vp lint && vp fmt --check');
    expect(manualWarnings).toEqual([]);
  });

  it('keeps the tool in a package that uses the config of the root', () => {
    const packages = ['packages/web', 'packages/lib'];
    writeManifest();
    packages.forEach((dir) => writeManifest(dir, { devDependencies: {} }));
    write('vite.config.ts', OPAQUE);
    write('.oxlintrc.json', LINT);
    write('packages/lib/.oxlintrc.json', LINT);

    migrate(packages);

    expect(manifest().devDependencies).toMatchObject({ oxlint: '^1.60.0' });
    expect(manifest().scripts).toHaveProperty('ci', 'oxlint && vp fmt --check');
    expect(manifest('packages/web').scripts).toHaveProperty('ci', 'oxlint && vp fmt --check');
    expect(manifest('packages/lib').scripts).toHaveProperty('ci', 'vp lint && vp fmt --check');
  });

  it('uses the tool of the nearest package that has a config', () => {
    const packages = ['packages/web', 'packages/web/examples/demo', 'packages/lib/examples/demo'];
    ['.', 'packages/lib', ...packages].forEach((dir) => writeManifest(dir));
    write('vite.config.ts', OPAQUE);
    write('packages/lib/vite.config.ts', OPAQUE);
    write('.oxlintrc.json', { rules: { 'no-console': 'off' } });
    write('packages/web/.oxlintrc.json', LINT);
    write('packages/lib/.oxfmtrc.json', FMT);

    migrate(['packages/lib', ...packages]);

    for (const dir of ['packages/web', 'packages/web/examples/demo']) {
      expect(manifest(dir).scripts).toHaveProperty('ci', 'vp lint && vp fmt --check');
    }
    expect(manifest().scripts).toHaveProperty('ci', 'oxlint && vp fmt --check');
    for (const dir of ['packages/lib', 'packages/lib/examples/demo']) {
      expect(manifest(dir).scripts).toHaveProperty('ci', 'oxlint && oxfmt --check');
    }
  });

  it('uses the tool of the package that a script changes to', () => {
    const moved = {
      web: 'cd packages/web && oxlint src && oxfmt --check src',
      src: 'cd packages/web/src && oxlint && cd ../../lib && NO_COLOR=1 oxlint',
      lib: 'oxlint && cd "packages/lib" && oxlint src',
      unknown: 'cd $DIR && oxlint',
      report: 'cd packages/web && oxlint --format=json src > report.json',
      variable: 'export CI=1 && cd packages/web && oxlint && echo "$CI"',
      pipe: 'cd packages/web; oxlint "src/a b" 2>&1 | tee oxlint.log; cd ../.. && oxlint | cat',
      subshell: '(cd packages/web && oxlint) && oxlint',
      name: 'cd packages/oxlint && oxlint',
    };
    const packages = ['packages/web', 'packages/lib', 'packages/oxlint'];
    writeManifest('.', { scripts: moved });
    packages.forEach((dir) => writeManifest(dir));
    write('vite.config.ts', OPAQUE);
    write('.oxlintrc.json', { rules: { 'no-console': 'off' } });
    write('packages/web/.oxlintrc.json', LINT);
    write('packages/oxlint/.oxlintrc.json', LINT);

    migrate(packages);

    const expected = {
      web: 'cd packages/web && vp lint src && vp fmt --check src',
      src: 'cd packages/web/src && vp lint && cd ../../lib && NO_COLOR=1 oxlint',
      lib: moved.lib,
      unknown: moved.unknown,
      report: 'cd packages/web && vp lint --format=json src > report.json',
      variable: 'export CI=1 && cd packages/web && vp lint && echo "$CI"',
      pipe: 'cd packages/web; vp lint "src/a b" 2>&1 | tee oxlint.log; cd ../.. && oxlint | cat',
      subshell: '(cd packages/web && vp lint) && oxlint',
      name: 'cd packages/oxlint && vp lint',
    };
    expect(manifest().scripts).toEqual(expected);
    expect(migrateExisting({ packages }).manualWarnings).toHaveLength(1);
    expect(manifest().scripts).toEqual(expected);
  });

  it('keeps the tool in a script that changes to a package that needs it', () => {
    writeManifest('.', { scripts: { web: 'cd packages/web && oxlint src', lint: 'oxlint' } });
    writeManifest('packages/web', { devDependencies: {} });
    write('.oxlintrc.json', LINT);
    write('packages/web/vite.config.ts', OPAQUE);
    write('packages/web/.oxlintrc.json', LINT);

    migrate(['packages/web']);

    expect(manifest().scripts).toMatchObject({
      web: 'cd packages/web && oxlint src',
      lint: 'vp lint',
    });
    expect(manifest().devDependencies).toHaveProperty('oxlint');
    expect(manifest().devDependencies).not.toHaveProperty('oxfmt');
  });

  it('keeps the tool in a package if the root runs it at runtime', () => {
    writeManifest('.', { devDependencies: {}, dependencies: { oxlint: '^1.60.0' } });
    writeManifest('packages/web', { devDependencies: {} });
    write('vite.config.ts', EDITABLE);
    write('.oxlintrc.json', LINT);

    const { hasHooks } = migrate(['packages/web']);

    expect(hasHooks).toBe(true);
    expect(manifest('packages/web').scripts).toHaveProperty('ci', 'oxlint && vp fmt --check');
  });

  it('keeps the dependency in the package that supplies the tool', () => {
    const packages = ['packages/web', 'packages/lib'];
    writeManifest('.', { devDependencies: {} });
    writeManifest('packages/web');
    writeManifest('packages/lib', { devDependencies: {} });
    write('packages/lib/vite.config.ts', OPAQUE);
    write('packages/lib/.oxlintrc.json', LINT);

    migrate(packages);

    expect(manifest('packages/lib').scripts).toHaveProperty('ci', 'oxlint && vp fmt --check');
    expect(manifest('packages/web').scripts).toHaveProperty('ci', 'vp lint && vp fmt --check');
    expect(manifest('packages/web').devDependencies).toHaveProperty('oxlint');
  });

  // `pnpm run` puts the binaries of the package and of the root on the PATH.
  it('keeps the dependency in the root for a package in another package', () => {
    const packages = ['packages/web', 'packages/web/examples/demo'];
    writeManifest();
    writeManifest('packages/web');
    writeManifest('packages/web/examples/demo', { devDependencies: {} });
    write('packages/web/vite.config.ts', OPAQUE);
    write('packages/web/.oxlintrc.json', LINT);

    migrate(packages);

    expect(manifest('packages/web/examples/demo').scripts).toHaveProperty(
      'ci',
      'oxlint && vp fmt --check',
    );
    for (const dir of ['.', 'packages/web']) {
      expect(manifest(dir).devDependencies).toHaveProperty('oxlint');
      expect(manifest(dir).devDependencies).not.toHaveProperty('oxfmt');
    }
    expect(manifest().scripts).toHaveProperty('ci', 'vp lint && vp fmt --check');
  });

  // The rules move to a module that both Vite configs import.
  it('keeps the tool if a CommonJS Vite config cannot import the shared rules', () => {
    writeManifest();
    writeManifest('packages/web');
    write('vite.config.js', `module.exports = {};\n`);
    write('.oxlintrc.json', LINT);
    write('packages/web/.oxlintrc.json', { extends: ['../../.oxlintrc.json'] });

    migrate(['packages/web']);

    expect(read('vite.config.js')).not.toContain('no-console');
    expect(manifest().scripts).toHaveProperty('ci', 'oxlint && vp fmt --check');
  });

  describe('in an existing Vite+ project', () => {
    it.each([false, true])('keeps the scripts and the dependencies with --full %s', (full) => {
      writeManifest();
      write('vite.config.ts', OPAQUE);
      write('.oxlintrc.json', LINT);
      write('.oxfmtrc.json', FMT);

      const { bundled, manualWarnings } = migrateExisting({ full });

      expect(manifest().scripts).toEqual(SCRIPTS);
      expect(bundled.get(root)).toEqual(new Set(['oxlint', 'oxfmt', 'oxlint-tsgolint']));
      expect(manualWarnings).toHaveLength(2);
    });

    it('asks for --full if only that merges the config', () => {
      writeManifest();
      write('vite.config.ts', EDITABLE);
      write('.oxlintrc.json', LINT);

      const { manualWarnings } = migrateExisting();

      expect(manifest().scripts).toHaveProperty('ci', 'oxlint && vp fmt --check');
      expect(manualWarnings).toEqual([expect.stringContaining('Run `vp migrate --full`')]);

      migrateExisting({ full: true });

      expect(manifest().scripts).toHaveProperty('ci', 'vp lint && vp fmt --check');
      expect(read('vite.config.ts')).toContain('no-console');
      expect(exists('.oxlintrc.json')).toBe(false);
    });

    // `--full` merges only the configs in the root.
    it('keeps the tool in a package whose config --full does not merge', () => {
      writeManifest();
      writeManifest('packages/web');
      write('vite.config.ts', EDITABLE);
      write('.oxfmtrc.json', FMT);
      write('packages/web/.oxfmtrc.json', { semi: true });

      migrateExisting({ full: true, packages: ['packages/web'] });

      expect(manifest().scripts).toHaveProperty('format', 'vp fmt src');
      expect(read('vite.config.ts')).toContain('"semi":false');
      expect(manifest('packages/web').scripts).toHaveProperty('format', SCRIPTS.format);
    });

    // `--full` leaves these configs too.
    it.each([
      ['a command names it', false, LINT, { 'lint:ci': 'oxlint -c .oxlintrc.json' }],
      ['it extends a file and Vite+ added a lint block', true, { extends: ['./base.json'] }, {}],
    ])(
      'keeps the tool if --full does not merge the config: %s',
      (_, hasDefaults, config, scripts) => {
        writeManifest('.', { scripts: { ...SCRIPTS, ...scripts } });
        write('vite.config.ts', EDITABLE);
        if (hasDefaults) {
          injectLintTypeCheckDefaults(root, true);
        }
        write('base.json', LINT);
        write('.oxlintrc.json', config);

        for (const full of [false, true]) {
          const { manualWarnings } = migrateExisting({ full });

          expect(manualWarnings).toEqual([expect.stringContaining('Move the settings')]);
          expect(read('vite.config.ts')).not.toContain('no-console');
          expect(manifest().scripts).toHaveProperty('ci', 'oxlint && vp fmt --check');
        }
      },
    );

    it('does not read the default fmt blocks of two returns as settings', () => {
      writeManifest();
      write(
        'vite.config.ts',
        `import { defineConfig } from 'vite';
export default defineConfig(({ command }) => {
  if (command === 'serve') {
    return { base: '/' };
  }
  return { base: '/app/' };
});
`,
      );
      write('.oxfmtrc.json', '{ "semi": }');
      migrate();
      expect(read('vite.config.ts').match(/fmt: \{\}/g)).toHaveLength(2);

      for (const full of [false, true]) {
        migrateExisting({ full });
        expect(manifest().scripts).toHaveProperty('format', SCRIPTS.format);
        expect(exists('.oxfmtrc.json')).toBe(true);
      }
    });

    // Each run retries a config that the first migration could not merge.
    it('replaces the tool if a retry merges a config that a command names', () => {
      writeManifest('.', { scripts: { ...SCRIPTS, 'lint:ci': 'oxlint -c .oxlintrc.json' } });
      write('vite.config.ts', OPAQUE);
      write('.oxlintrc.json', LINT);
      migrate();
      expect(manifest().scripts).toHaveProperty('ci', 'oxlint && vp fmt --check');

      write('vite.config.ts', read('vite.config.ts').replace('createConfig()', '{}'));
      expect(migrateExisting().manualWarnings).toEqual([]);

      expect(read('vite.config.ts')).toContain('no-console');
      expect(manifest().scripts).toHaveProperty('ci', 'vp lint && vp fmt --check');
    });

    // The root config can merge only after the package config no longer extends it.
    it('replaces the tool if the merge of a package lets the root config merge', () => {
      writeManifest();
      writeManifest('packages/web');
      write('vite.config.ts', EDITABLE);
      injectLintTypeCheckDefaults(root, true);
      write('.oxlintrc.json', LINT);
      write('packages/web/vite.config.ts', OPAQUE);
      write('packages/web/.oxlintrc.json', { extends: ['../../.oxlintrc.json'] });
      migrate(['packages/web']);
      expect(manifest().scripts).toHaveProperty('lint', SCRIPTS.lint);

      write(
        'packages/web/vite.config.ts',
        read('packages/web/vite.config.ts').replace('createConfig()', '{}'),
      );
      migrateExisting({ full: true, packages: ['packages/web'] });

      expect(read('vite.config.ts')).toContain('no-console');
      expect(manifest().scripts).toHaveProperty('lint', 'vp lint src --deny-warnings');
    });

    it('leaves the build script to the step that adds the pack block', () => {
      const scripts = { build: 'tsup', format: 'oxfmt src' };
      const devDependencies = { 'vite-plus': 'latest', ...TOOLS };
      writeManifest('.', { scripts, devDependencies });
      write('vite.config.ts', OPAQUE);
      write('.oxfmtrc.json', FMT);

      migrateExisting({
        full: true,
        // What `tsdown-migrate` does.
        migrateTsup: () => {
          writeManifest('.', {
            scripts: { ...scripts, build: 'tsdown' },
            devDependencies: { ...devDependencies, tsdown: '0.22.14' },
          });
          write('tsdown.config.ts', `export default { entry: ['src/module.ts'] };\n`);
        },
      });

      expect(manifest().scripts).toEqual({ ...scripts, build: 'tsdown' });
      expect(manifest().devDependencies).toHaveProperty('tsdown');
    });

    it('keeps the target of a symlink that a package still uses', () => {
      writeManifest();
      writeManifest('packages/web');
      write('vite.config.ts', EDITABLE);
      write('.oxfmtrc.json', FMT);
      fs.symlinkSync('../../.oxfmtrc.json', path.join(root, 'packages/web/.oxfmtrc.json'));

      migrateExisting({ full: true, packages: ['packages/web'] });

      expect(read('vite.config.ts')).toContain('"semi":false');
      expect(manifest('packages/web').scripts).toHaveProperty('format', SCRIPTS.format);
      expect(exists('packages/web/.oxfmtrc.json')).toBe(true);
    });

    it('replaces the tools if the Vite config has its own settings', () => {
      writeManifest();
      write('vite.config.ts', EDITABLE.replace('{}', '{ lint: { rules: {} } }'));
      write('.oxlintrc.json', LINT);

      migrateExisting();

      expect(manifest().scripts).toHaveProperty('lint', 'vp lint src --deny-warnings');
    });
  });

  // Migration rewrites `oxlint`, but not the commands below.
  describe('with a command that still runs the tool', () => {
    const NONE = { tools: [], configs: [] };
    const OXLINT = { tools: ['oxlint'], configs: ['.oxlintrc.json'] };
    const OXFMT = { tools: ['oxfmt'], configs: ['.oxfmtrc.json'] };
    const BOTH = { tools: ['oxlint', 'oxfmt'], configs: ['.oxlintrc.json', '.oxfmtrc.json'] };

    beforeEach(() => {
      write('vite.config.ts', EDITABLE);
      write('.oxlintrc.json', LINT);
      write('.oxfmtrc.json', FMT);
    });

    describe.each([
      ['the first migration', true],
      ['--full', false],
    ])('in %s', (_, isFirst) => {
      it.each([
        ['npx oxlint src', OXLINT],
        ['npm exec oxlint -- src', OXLINT],
        ['pnpm exec oxlint src', OXLINT],
        ['pnpm dlx oxlint src', OXLINT],
        ['yarn oxlint src', OXLINT],
        ['vp exec oxlint src', OXLINT],
        ['vp dlx oxlint src', OXLINT],
        ['vpx oxlint src', OXLINT],
        ['./node_modules/.bin/oxlint src', OXLINT],
        ['vp build && CI=1 npx oxlint src', OXLINT],
        ['concurrently "oxlint" "tsc"', OXLINT],
        ["sh -c 'oxlint'", OXLINT],
        ['npx oxfmt --write src', OXFMT],
        ['oxlint src && npx oxfmt src', OXFMT],
        // Another config has the settings.
        ['npx oxlint -c ci.json src', { tools: ['oxlint'], configs: [] }],
        // Nothing here runs a standalone tool after the migration.
        ['oxlint src && oxfmt src', NONE],
        ['vp exec vp lint src', NONE],
        ['echo npx oxlint', NONE],
        ['run-s oxlint', NONE],
      ])('checks the script `%s`', (script, expected) => {
        writeManifest('.', { scripts: { check: script } });

        const { users, ...result } = run(isFirst);

        expect(result).toEqual(expected);
        expect(users).toEqual(expected.configs.length > 0 ? ['package.json'] : []);
        // The Vite config gets the settings in any case.
        expect(read('vite.config.ts')).toMatch(/no-console[^]*semi|semi[^]*no-console/);
      });

      it.each([
        [`{ '*.ts': 'oxlint' }`, OXLINT],
        [`{ '*.ts': ['npx oxfmt', 'vp lint'] }`, OXFMT],
        ["{ '*.ts': (files) => `oxlint --fix ${files.join(' ')}` }", OXLINT],
        [`{ '*.ts': 'vp check --fix' }`, NONE],
        [`{ oxlint: 'vp lint', 'oxfmt': 'vp fmt' }`, NONE],
      ])('checks the staged rules `%s`', (rules, expected) => {
        writeManifest('.', { scripts: {} });
        write('vite.config.ts', EDITABLE.replace('{}', `{ staged: ${rules} }`));

        const { users, ...result } = run(isFirst);

        expect(result).toEqual(expected);
        expect(users).toEqual(expected.configs.length > 0 ? ['vite.config.ts'] : []);
      });

      it.each([
        [`{ lint: 'npx oxlint' }`, OXLINT],
        [`{ lint: { command: 'npx oxlint' }, fmt: { command: ['npx oxfmt'] } }`, BOTH],
        ['{ check: { command: `npx oxlint src &&\n  tsc` } }', OXLINT],
        [`{ oxlint: 'vp lint', check: { command: 'tsc', dependsOn: ['oxlint'] } }`, NONE],
      ])('checks the tasks `%s`', (tasks, expected) => {
        writeManifest('.', { scripts: {} });
        write('vite.config.ts', EDITABLE.replace('{}', `{ run: { tasks: ${tasks} } }`));

        const { users, ...result } = run(isFirst);

        expect(result).toEqual(expected);
        expect(users).toEqual(expected.configs.length > 0 ? ['vite.config.ts'] : []);
      });

      it('does not read the merged settings as commands', () => {
        writeManifest('.', { scripts: {} });
        write('.oxlintrc.json', { ignorePatterns: ['oxlint'] });
        write('.oxfmtrc.json', { ignorePatterns: ['oxfmt'] });

        expect(run(isFirst)).toEqual({ ...NONE, users: [] });
        expect(read('vite.config.ts')).toContain('ignorePatterns');
      });
    });

    it.each(['null', '[]'])('ignores the lint-staged config `%s`', (content) => {
      writeManifest('.', { scripts: {} });
      write('.lintstagedrc.json', content);

      expect(run(false)).toEqual({ ...NONE, users: [] });
    });

    it('checks other commands in the Vite config, but not its imports', () => {
      writeManifest('.', { scripts: {} });
      write(
        'vite.config.ts',
        `import { defineConfig } from 'vite-plus';
import type { OxlintConfig } from 'oxlint';

const command = 'oxfmt --check';
const rules: OxlintConfig = {};

export default defineConfig({ run: { tasks: { format: { command } } } });
`,
      );

      expect(run(false)).toMatchObject({ configs: ['.oxfmtrc.json'], users: ['vite.config.ts'] });
    });

    it.each([
      ['package.json', true],
      ['.lintstagedrc.json', true],
      ['package.json', false],
      ['.lintstagedrc.json', false],
    ])('keeps the tool for a rule that moves from %s to staged', (file, isFirst) => {
      const rules = { '*.ts': 'npx oxlint' };
      writeManifest('.', { scripts: {}, ...(file === 'package.json' && { 'lint-staged': rules }) });
      if (file !== 'package.json') {
        write(file, rules);
      }

      expect(run(isFirst, false)).toEqual({ ...OXLINT, users: ['vite.config.ts'] });
      expect(installGitHooks(root, true, createMigrationReport())).toBe(true);
      expect(read('vite.config.ts')).toContain('npx oxlint');
      // The rule is now only in the Vite config, and a later run still keeps its tool.
      const { bundled } = migrateExisting();
      expect(bundled.get(root)).toContain('oxlint');
      expect(exists('.oxlintrc.json')).toBe(true);
    });

    it.each([
      ['package.json', '.'],
      ['packages/web/package.json', 'packages/web'],
      ['packages/web/.lintstagedrc.json', 'packages/web'],
    ])('names %s if the hook setup does not move its rule', (file, dir) => {
      const rules = { '*.ts': 'npx oxlint' };
      writeManifest('.', { scripts: {} });
      writeManifest('packages/web', { scripts: {} });
      if (dir === '.') {
        write('vite.config.ts', EDITABLE.replace('{}', "{ staged: { '*': 'vp check' } }"));
      }
      if (file.endsWith('package.json')) {
        writeManifest(dir, { scripts: {}, 'lint-staged': rules });
      } else {
        write(file, rules);
      }

      const { report } = migrateExisting({
        full: true,
        packages: ['packages/web'],
        keepsHooks: false,
      });

      expect(report.warnings.join('\n')).toContain(
        `Kept .oxlintrc.json, still in use by ${file}. `,
      );
    });

    it('finds the config in the directory of a task', () => {
      const packages = ['packages/web', 'packages/lib'];
      writeManifest('.', { scripts: {} });
      packages.forEach((dir) => writeManifest(dir, { scripts: {} }));
      write('packages/web/.oxlintrc.json', LINT);
      write(
        'packages/lib/vite.config.ts',
        EDITABLE.replace(
          '{}',
          "{ run: { tasks: { lint: { command: 'npx oxlint', cwd: '../web' } } } }",
        ),
      );

      migrate(packages);

      expect(exists('packages/web/.oxlintrc.json')).toBe(true);
      expect(manifest('packages/web').devDependencies).toHaveProperty('oxlint');
    });

    it('removes a config that the migration generated from ESLint', () => {
      writeManifest('.', { scripts: { fast: 'npx oxlint' } });
      const report = createMigrationReport();
      report.generatedOxlintConfig = path.join(root, '.oxlintrc.json');

      rewriteStandaloneProject(root, workspace(), false, true, report);

      expect(exists('.oxlintrc.json')).toBe(false);
      expect(manifest().devDependencies).toHaveProperty('oxlint');
    });

    it('keeps only the configs that the command finds', () => {
      const packages = ['packages/web', 'packages/lib'];
      writeManifest('.', { scripts: { web: 'cd packages/web && npx oxlint' } });
      packages.forEach((dir) => writeManifest(dir));
      packages.forEach((dir) => write(path.join(dir, '.oxlintrc.json'), LINT));

      migrate(packages);

      expect(exists('packages/web/.oxlintrc.json')).toBe(true);
      expect(exists('packages/lib/.oxlintrc.json')).toBe(false);
      expect(exists('.oxlintrc.json')).toBe(false);
      expect(manifest().devDependencies).toHaveProperty('oxlint');
      expect(manifest('packages/lib').devDependencies).not.toHaveProperty('oxlint');
    });

    it('keeps the tool without a config', () => {
      writeManifest('.', { scripts: { lint: 'npx oxlint' } });
      fs.rmSync(path.join(root, '.oxlintrc.json'));

      const { warnings } = migrate();

      expect(manifest().devDependencies).toMatchObject({
        oxlint: '^1.60.0',
        'oxlint-tsgolint': '^0.20.0',
      });
      expect(warnings.join('\n')).not.toContain('Kept');
    });
  });

  it('keeps ESLint if Oxlint stays, because a merge of its rules must wait', () => {
    writeManifest();
    write('vite.config.ts', EDITABLE);
    write('.oxlintrc.json', { extends: ['./missing.json'] });
    const report = createMigrationReport();

    expect(keepsEslint(workspace(), report)).toBe(true);

    expect(report.warnings).toEqual([expect.stringContaining('migration also keeps oxlint')]);
  });

  it('does not keep ESLint for an Oxlint config that a later step connects', () => {
    writeManifest();
    write('vite.config.ts', EDITABLE);
    write('oxlint.config.ts', `import { defineConfig } from 'oxlint';\n\nexport default {};\n`);

    expect(keepsEslint(workspace())).toBe(false);
  });

  it.each([
    ['*.json', 'eslint --fix', 'does not support *.json files'],
    ['*.ts', 'npx eslint --fix', 'does not automatically replace eslint in this command'],
  ])('keeps ESLint again for the staged rule %j: %j', (pattern, command, reason) => {
    const config = `{ lint: { rules: {} }, staged: { '${pattern}': '${command}' } }`;
    write('eslint.config.js', 'export default [];\n');
    write(
      'vite.config.ts',
      `// vp migrate: merged eslint.config.js.\n${EDITABLE.replace('{}', config)}`,
    );
    const report = createMigrationReport();

    expect(keepsEslint(workspace(), report)).toBe(true);

    expect(report.warnings).toEqual([
      `Kept eslint and its config for vite.config.ts staged "${pattern}", because vp lint ${reason}.`,
    ]);
  });

  it('converts ESLint if the lint block is not from an earlier run', () => {
    writeManifest('.', { scripts: { lint: 'eslint src', 'lint:test': 'npx eslint test' } });
    write('eslint.config.js', 'export default [];\n');
    write(
      'vite.config.ts',
      EDITABLE.replace('{}', `{ lint: { rules: { 'no-console': 'error' } } }`),
    );
    const report = createMigrationReport();

    expect(keepsEslint(workspace(), report)).toBe(false);

    expect(report.warnings).toEqual([]);
  });

  it.each([
    ['cannot get', OPAQUE, true],
    ['can get', EDITABLE, false],
    ['already has', EDITABLE.replace('{}', '{ lint: {} }'), false],
  ])('decides about ESLint if the Vite config %s a lint block', (_, viteConfig, expected) => {
    write('vite.config.ts', viteConfig);
    const report = createMigrationReport();

    expect(keepsEslint(workspace(), report)).toBe(expected);

    expect(report.warnings).toHaveLength(expected ? 1 : 0);
  });
});

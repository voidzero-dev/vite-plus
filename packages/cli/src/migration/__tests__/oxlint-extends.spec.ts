import fs from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import { loadConfigFromFile } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PackageManager } from '../../types/index.ts';
import type { JsonObject } from '../../utils/json.ts';
import {
  getWorkspaceProjectPaths,
  injectLintTypeCheckDefaults,
  mergeViteConfigFiles,
  prepareOxlintConfigs,
  resolveOxlintConfigExtends,
  retryPreservedOxlintConfigs,
  rewriteMonorepo,
} from '../migrator.ts';
import { createMigrationReport } from '../report.ts';

describe('Oxlint JSON extends migration', () => {
  let project: string;

  function write(filename: string, content: string | JsonObject) {
    const filenamePath = path.join(project, filename);
    fs.mkdirSync(path.dirname(filenamePath), { recursive: true });
    fs.writeFileSync(filenamePath, typeof content === 'string' ? content : JSON.stringify(content));
    return filenamePath;
  }

  async function loadConfig(directory = project) {
    const result = await loadConfigFromFile(
      { command: 'build', mode: 'test' },
      path.join(directory, 'vite.config.mjs'),
      directory,
      'silent',
    );
    return result!.config;
  }

  function createWorkspace(names = ['a', 'b']) {
    write('package.json', {
      name: 'root',
      type: 'module',
      private: true,
      workspaces: ['packages/*'],
    });
    for (const name of names) {
      write(`packages/${name}/package.json`, { name, type: 'module' });
      write(`packages/${name}/vite.config.mjs`, 'export default {};');
    }
  }

  function migrateWorkspace(names = ['a', 'b'], report = createMigrationReport()) {
    rewriteMonorepo(
      {
        rootDir: project,
        isMonorepo: true,
        monorepoScope: '',
        workspacePatterns: ['packages/*'],
        parentDirs: ['packages'],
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
        packages: names.map((name) => ({ name, path: name === 'root' ? '.' : `packages/${name}` })),
      },
      true,
      true,
      report,
    );
    return report;
  }

  beforeEach(() => {
    project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-oxlint-extends-')));
    write('package.json', { name: 'extends-test', type: 'module' });
    write('vite.config.mjs', 'export default {};');
  });

  afterEach(async () => {
    // Vite removes its bundled config asynchronously. Async rm lets that finish
    // and retries Windows EPERM errors that rmSync can throw without retrying.
    await rm(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('reads a sibling manifest only once across root and inherited Oxlint configs', () => {
    createWorkspace();
    const manifest = write('packages/b/package.json', {
      name: 'b',
      devDependencies: { 'eslint-plugin-demo': '1.0.0' },
    });
    write('.oxlintrc.json', { jsPlugins: ['eslint-plugin-demo'] });
    write('packages/a/base.json', {});
    write('packages/a/.oxlintrc.json', {
      extends: ['./base.json'],
      jsPlugins: ['eslint-plugin-demo'],
    });
    const packages = ['a', 'b'].map((name) => ({ name, path: `packages/${name}` }));
    const paths = getWorkspaceProjectPaths({ rootDir: project, packages });
    const report = createMigrationReport();
    const reads = vi.spyOn(fs, 'readFileSync');
    try {
      const prepared = prepareOxlintConfigs(paths);
      expect(prepared.installedPackageCounts).toBeUndefined();
      mergeViteConfigFiles(project, true, report, packages, project, prepared);
      mergeViteConfigFiles(paths[1], true, report, packages, project, prepared);
      expect(reads.mock.calls.filter(([file]) => file === manifest)).toHaveLength(1);
    } finally {
      reads.mockRestore();
    }
    expect(report.mergedConfigCount).toBe(2);
    expect(report.warnings).toEqual([]);
  });

  it('drops a removed root dependency even when the workspace also lists the root', async () => {
    createWorkspace(['a']);
    write('package.json', {
      name: 'root',
      private: true,
      workspaces: ['.', 'packages/*'],
      devDependencies: { tsdown: '0.23.0' },
    });
    write('.oxlintrc.json', { jsPlugins: ['tsdown'] });
    write('packages/a/.oxlintrc.json', { jsPlugins: ['tsdown'] });

    const report = migrateWorkspace(['root', 'a']);

    const { lint } = await loadConfig(path.join(project, 'packages/a'));
    expect(lint!.jsPlugins).not.toContain('tsdown');
    expect(report.warnings).toContainEqual(expect.stringContaining('lint config: tsdown'));
  });

  it('tracks added, removed and still shared dependencies between workspace rewrites', async () => {
    createWorkspace();
    write('packages/a/package.json', {
      name: 'a',
      devDependencies: { tsdown: '0.23.0', oxfmt: '0.30.0', 'vitest-browser-svelte': '1.0.0' },
    });
    write('packages/b/package.json', { name: 'b', optionalDependencies: { oxfmt: '0.30.0' } });
    write('packages/a/.oxlintrc.json', { jsPlugins: ['tsdown'] });
    // Use tool names as plugin specifiers to observe the dependency changes made in a.
    write('packages/b/.oxlintrc.json', { jsPlugins: ['tsdown', 'oxfmt', 'vitest'] });

    migrateWorkspace();

    const { lint } = await loadConfig(path.join(project, 'packages/b'));
    expect(lint!.jsPlugins).not.toContain('tsdown');
    expect(lint!.jsPlugins).toContain('oxfmt');
    expect(lint!.jsPlugins).toContain('vitest');
  });

  it.each([
    ['an unsupported rule', { rules: { camelcase: 'error' } }, 'camelcase'],
    [
      'a missing plugin beside an extended package config',
      { extends: ['./packages/b/.oxlintrc.json'], jsPlugins: ['eslint-plugin-vp-missing'] },
      'eslint-plugin-vp-missing',
    ],
  ])('reports %s of the workspace root once', (_name, rootConfig, removed) => {
    createWorkspace();
    write('.oxlintrc.json', rootConfig);
    write('packages/b/.oxlintrc.json', { rules: { 'no-console': 'error' } });
    const warn = vi.spyOn(promptLog, 'warn').mockImplementation(() => undefined);
    const success = vi.spyOn(promptLog, 'success').mockImplementation(() => undefined);
    try {
      const report = migrateWorkspace();

      expect(report.warnings).toEqual([expect.stringContaining(` ${removed}.`)]);
      expect(report.mergedConfigCount).toBe(2);
      expect(warn).not.toHaveBeenCalled();
      expect(success).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      success.mockRestore();
    }
  });

  it('keeps the converted ESLint rules when the workspace root already has a lint block', () => {
    createWorkspace();
    write('vite.config.mjs', 'export default { lint: { rules: { "no-alert": "error" } } };');
    const source = write('.oxlintrc.json', { rules: { 'no-console': 'error' } });
    const report = createMigrationReport();
    report.eslintMigrated = true;

    migrateWorkspace(['a', 'b'], report);

    expect(fs.existsSync(source)).toBe(true);
    expect(report.warnings).toEqual([
      expect.stringContaining('already has a lint config. Merge it manually.'),
    ]);
  });

  it('resolves nested JSONC paths relative to each declaring file and retains inheritance order', async () => {
    const base = write(
      'shared/base.jsonc',
      `{
      // Inherited options must not be replaced by migration defaults.
      "$schema": "./schema.json",
      "options": { "typeAware": false, "typeCheck": false },
      "rules": { "no-debugger": "error" },
    }`,
    );
    write('shared/nested/first.json', {
      extends: ['../base.jsonc'],
      rules: { 'no-console': 'warn' },
      overrides: [{ files: ['**/*.test.js'], rules: { 'no-debugger': 'off' } }],
    });
    write('second.json', { rules: { 'no-console': 'error' } });
    write('.oxlintrc.json', {
      extends: ['./shared/nested/first.json', './second.json'],
      rules: { 'no-alert': 'off' },
    });

    const report = createMigrationReport();
    mergeViteConfigFiles(project, true, report);
    const configPath = path.join(project, 'vite.config.mjs');
    const config = await loadConfig();
    expect(config.lint).toMatchObject({
      extends: [
        {
          extends: [
            { options: { typeAware: false, typeCheck: false }, rules: { 'no-debugger': 'error' } },
          ],
          rules: { 'no-console': 'warn' },
          overrides: [{ files: ['**/*.test.js'], rules: { 'no-debugger': 'off' } }],
        },
        { rules: { 'no-console': 'error' } },
      ],
      options: {},
      rules: { 'no-alert': 'off' },
    });
    expect(JSON.stringify(config)).not.toContain('$schema');
    expect(fs.existsSync(path.join(project, '.oxlintrc.json'))).toBe(false);
    expect(fs.readFileSync(base, 'utf8')).toContain('// Inherited options');
    expect(report.mergedConfigCount).toBe(1);
    expect(report.warnings).toEqual([]);

    const migrated = fs.readFileSync(configPath, 'utf8');
    mergeViteConfigFiles(project, true, report);
    injectLintTypeCheckDefaults(project, true, report);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(migrated);
    expect(report.mergedConfigCount).toBe(1);
  });

  it('keeps shared module edits live through nested imports', async () => {
    write('base.json', { rules: { 'no-debugger': 'warn' } });
    write('first.json', { extends: ['./base.json'] });
    write('second.json', { extends: ['./base.json'] });
    write('.oxlintrc.json', { extends: ['./first.json', './second.json'] });
    mergeViteConfigFiles(project, true);

    const modulePath = path.join(project, 'base.ts');
    expect(fs.readFileSync(path.join(project, 'first.ts'), 'utf8')).toContain('./base.js');
    expect(fs.readFileSync(path.join(project, 'second.ts'), 'utf8')).toContain('./base.js');
    fs.writeFileSync(modulePath, fs.readFileSync(modulePath, 'utf8').replace('"warn"', '"error"'));
    const config = await loadConfig();
    for (const branch of config.lint!.extends!) {
      expect(branch.extends![0].rules!['no-debugger']).toBe('error');
    }
  });

  it.each([false, true])(
    'sanitizes missing root plugins with a shared owner: %s',
    async (shared) => {
      write('base.json', {
        jsPlugins: ['./local-plugin.mjs'],
        rules: { 'base/custom': 'error' },
      });
      write('.oxlintrc.json', {
        extends: ['./base.json'],
        jsPlugins: ['eslint-plugin-vp-missing'],
        rules: { 'vp-missing/custom': 'error', 'base/custom': 'warn', camelcase: 'error' },
      });
      const report = createMigrationReport();
      if (shared) {
        createWorkspace(['a']);
        write('packages/a/.oxlintrc.json', { extends: ['../../.oxlintrc.json'] });
        const packagePath = path.join(project, 'packages/a');
        const packages = [{ name: 'a', path: 'packages/a' }];
        const prepared = prepareOxlintConfigs([project, packagePath]);
        mergeViteConfigFiles(project, true, report, packages, project, prepared);
        mergeViteConfigFiles(packagePath, true, report, packages, project, prepared);
      } else {
        mergeViteConfigFiles(project, true, report);
      }

      expect(report.warnings).toEqual([
        expect.stringContaining('eslint-plugin-vp-missing'),
        expect.stringContaining('vp-missing/custom.'),
        expect.stringContaining('camelcase.'),
      ]);
      const { lint } = await loadConfig();
      const migrated = shared ? lint!.extends![0] : lint!;
      expect(migrated.jsPlugins).not.toContain('eslint-plugin-vp-missing');
      expect(migrated.rules).not.toHaveProperty('vp-missing/custom');
      expect(migrated.rules).not.toHaveProperty('camelcase');
      expect(migrated.rules).toHaveProperty('base/custom', 'warn');
      expect(migrated.extends![0].rules).toHaveProperty('base/custom', 'error');
      const child = shared
        ? (await loadConfig(path.join(project, 'packages/a'))).lint?.extends?.[0]
        : undefined;
      expect(child).toEqual(shared ? migrated : undefined);
    },
  );

  it('keeps shared rules that need the JS plugin of a workspace package', async () => {
    createWorkspace(['a']);
    write('.oxlintrc.json', { rules: { 'custom/no-foo': 'error' } });
    write('packages/a/.oxlintrc.json', {
      extends: ['../../.oxlintrc.json'],
      jsPlugins: ['./custom.mjs'],
    });
    const report = createMigrationReport();
    const packagePath = path.join(project, 'packages/a');
    const packages = [{ name: 'a', path: 'packages/a' }];
    const prepared = prepareOxlintConfigs([project, packagePath]);

    mergeViteConfigFiles(project, true, report, packages, project, prepared);
    mergeViteConfigFiles(packagePath, true, report, packages, project, prepared);

    expect(report.warnings).toEqual([]);
    const { lint } = await loadConfig(packagePath);
    expect(lint!.extends![0].rules).toHaveProperty('custom/no-foo', 'error');
  });

  it.each([
    '{"jsPlugins":"./plugin.mjs"}',
    '{"jsPlugins":[null]}',
    '{"plugins":[null]}',
    '{"plugins":"react"}',
    '{"plugins":"react","extends":["./base.json"]}',
  ])('preserves the invalid config %s', (config) => {
    write('base.json', {});
    write('.oxlintrc.json', config);
    const report = createMigrationReport();

    mergeViteConfigFiles(project, true, report);

    expect(fs.readFileSync(path.join(project, '.oxlintrc.json'), 'utf8')).toBe(config);
    expect(report.warnings).toEqual([expect.stringContaining('The original config was preserved')]);
  });

  it('sanitizes a shared config once, before its first consumer uses it', async () => {
    createWorkspace(['a']);
    write('packages/a/.oxlintrc.json', { extends: ['../../.oxlintrc.json'] });
    write('.oxlintrc.json', {
      jsPlugins: ['eslint-plugin-vp-missing'],
      rules: { camelcase: 'error', 'no-console': 'error', 'vp-missing/custom': 'error' },
    });
    const packages = [{ name: 'a', path: 'packages/a' }];
    const consumer = path.join(project, 'packages/a');
    const prepared = prepareOxlintConfigs([project, consumer]);
    const consumerReport = createMigrationReport();
    const rootReport = createMigrationReport();

    mergeViteConfigFiles(consumer, true, consumerReport, packages, project, prepared);
    mergeViteConfigFiles(project, true, rootReport, packages, project, prepared);

    expect(consumerReport.warnings).toEqual([
      expect.stringContaining(' eslint-plugin-vp-missing.'),
      expect.stringContaining(' vp-missing/custom.'),
      expect.stringContaining(' camelcase.'),
    ]);
    expect(rootReport.warnings).toEqual([]);
    for (const directory of [consumer, project]) {
      const { lint } = await loadConfig(directory);
      expect(lint!.extends).toEqual([{ jsPlugins: [], rules: { 'no-console': 'error' } }]);
    }
  });

  it('does not report removed rules when the original config stays', () => {
    write('base.json', { rules: { camelcase: 'error' } });
    write('base.ts', '');
    write('.oxlintrc.json', { extends: ['./base.json'], rules: { 'id-denylist-x': 'error' } });
    const report = createMigrationReport();

    mergeViteConfigFiles(project, true, report);

    expect(report.warnings).toEqual([expect.stringContaining('already exists')]);
  });

  it.each([true, false])(
    'keeps a linked plugin that no package.json lists only for a workspace package: %s',
    async (isMember) => {
      createWorkspace(['a']);
      write('tools/lint/package.json', { name: 'eslint-plugin-linked' });
      write('tools/lint/index.js', '');
      fs.mkdirSync(path.join(project, 'node_modules'));
      fs.symlinkSync(
        path.join(project, 'tools/lint'),
        path.join(project, 'node_modules/eslint-plugin-linked'),
        'junction',
      );
      write('packages/a/.oxlintrc.json', {
        jsPlugins: ['eslint-plugin-linked'],
        rules: { 'linked/no-foo': 'error' },
      });
      const packages = [{ name: 'a', path: 'packages/a' }];
      if (isMember) {
        packages.push({ name: 'eslint-plugin-linked', path: 'tools/lint' });
      }
      const packagePath = path.join(project, 'packages/a');
      const report = createMigrationReport();

      mergeViteConfigFiles(packagePath, true, report, packages, project);

      const { lint } = await loadConfig(packagePath);
      expect(lint!.jsPlugins!.includes('eslint-plugin-linked')).toBe(isMember);
      expect(Object.hasOwn(lint!.rules!, 'linked/no-foo')).toBe(isMember);
      expect(report.warnings).toHaveLength(isMember ? 0 : 2);
    },
  );

  it.each(['base.ts', 'base.js'])('preserves configs when %s already exists', (filename) => {
    write('base.json', { rules: { 'no-debugger': 'warn' } });
    const original = 'export default { rules: { "no-debugger": "off" } };';
    write(filename, original);
    write('.oxlintrc.json', { extends: ['./base.json'] });
    const report = createMigrationReport();
    mergeViteConfigFiles(project, true, report);
    expect(fs.readFileSync(path.join(project, filename), 'utf8')).toBe(original);
    expect(fs.existsSync(path.join(project, '.oxlintrc.json'))).toBe(true);
    expect(fs.readFileSync(path.join(project, 'vite.config.mjs'), 'utf8')).toBe(
      'export default {};\n// vp migrate: pending .oxlintrc.json.\n',
    );
    expect(report.warnings[0]).toContain('already exists');
  });

  it('does not create partial modules when two JSON sources map to the same TS file', () => {
    write('base.json', { rules: { 'no-debugger': 'warn' } });
    write('base.jsonc', { rules: { 'no-console': 'warn' } });
    write('.oxlintrc.json', { extends: ['./base.json', './base.jsonc'] });
    const report = createMigrationReport();
    mergeViteConfigFiles(project, true, report);
    expect(report.warnings[0]).toContain('Multiple Oxlint configs');
    expect(fs.existsSync(path.join(project, 'base.ts'))).toBe(false);
    expect(fs.existsSync(path.join(project, '.oxlintrc.json'))).toBe(true);
  });

  it('avoids import binding conflicts and preserves existing config content', async () => {
    write(
      'vite.config.mjs',
      'const oxlintConfig1 = "original"; export default { custom: oxlintConfig1 };',
    );
    write('base.json', { rules: { 'no-debugger': 'warn' } });
    write('.oxlintrc.json', { extends: ['./base.json'] });
    mergeViteConfigFiles(project, true);
    expect(fs.readFileSync(path.join(project, 'vite.config.mjs'), 'utf8')).toContain(
      'import oxlintConfig2',
    );
    expect(await loadConfig()).toHaveProperty('custom', 'original');
  });

  it('allows a shared ancestor to occur in separate branches', () => {
    write('base.json', { rules: { 'no-debugger': 'error' } });
    write('a.json', { extends: ['./base.json'] });
    write('b.json', { extends: ['./base.json'] });
    const root = write('.oxlintrc.json', { extends: ['./a.json', './b.json'] });
    expect(resolveOxlintConfigExtends(root).config.extends).toEqual([
      { extends: [{ rules: { 'no-debugger': 'error' } }] },
      { extends: [{ rules: { 'no-debugger': 'error' } }] },
    ]);
  });

  it('encodes URL characters in relative plugin paths', async () => {
    write('base.json', { jsPlugins: ['./plugin #1%.mjs'] });
    write('.oxlintrc.json', { extends: ['./base.json'] });
    mergeViteConfigFiles(project, true);
    expect((await loadConfig()).lint!.extends![0].jsPlugins).toEqual([
      path.join(project, 'plugin #1%.mjs'),
    ]);
  });

  it.each(['#', '%'])('loads shared config imports with %s in their paths', async (character) => {
    write(`shared${character}/base${character}.json`, {
      rules: { 'no-debugger': 'error' },
    });
    write(`shared${character}/nested/first${character}.json`, {
      extends: [`../base${character}.json`],
    });
    write('.oxlintrc.json', {
      extends: [`./shared${character}/nested/first${character}.json`],
    });

    const report = createMigrationReport();
    mergeViteConfigFiles(project, true, report);

    expect(report.warnings).toEqual([]);
    const config = await loadConfig();
    expect(config.lint!.extends![0].extends![0].rules!['no-debugger']).toBe('error');
  });

  it.skipIf(process.platform === 'win32').each(['?', '\\'])(
    'preserves JSON when an import resolver cannot handle a shared config path containing %s',
    (character) => {
      write(`shared${character}/base.json`, { rules: { 'no-debugger': 'error' } });
      write('first.json', { extends: [`./shared${character}/base.json`] });
      write('.oxlintrc.json', { extends: ['./first.json'] });
      const report = createMigrationReport();

      mergeViteConfigFiles(project, true, report);

      expect(report.warnings[0]).toContain(`relative path contains ${JSON.stringify(character)}`);
      expect(fs.existsSync(path.join(project, '.oxlintrc.json'))).toBe(true);
      expect(fs.existsSync(path.join(project, 'first.ts'))).toBe(false);
      expect(fs.existsSync(path.join(project, `shared${character}/base.ts`))).toBe(false);
      expect(fs.readFileSync(path.join(project, 'vite.config.mjs'), 'utf8')).toBe(
        'export default {};\n// vp migrate: pending .oxlintrc.json.\n',
      );
    },
  );

  it('preserves external shared configs without writing outside the project', () => {
    write('external/base.json', { rules: { 'no-debugger': 'warn' } });
    write('app/vite.config.mjs', 'export default {};');
    write('app/.oxlintrc.json', { extends: ['../external/base.json'] });
    const report = createMigrationReport();
    mergeViteConfigFiles(path.join(project, 'app'), true, report);
    expect(report.warnings[0]).toContain('outside the project');
    expect(fs.existsSync(path.join(project, 'external/base.ts'))).toBe(false);
    expect(fs.existsSync(path.join(project, 'app/.oxlintrc.json'))).toBe(true);
  });

  it('removes newly created modules if writing a module fails', () => {
    write('base.json', { rules: { 'no-debugger': 'warn' } });
    write('.oxlintrc.json', { extends: ['./base.json'] });
    const report = createMigrationReport();
    const writeFile = fs.writeFileSync;
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      if (typeof file === 'number') {
        throw new Error('module write failed');
      }
      return writeFile(file, data, options);
    });
    try {
      mergeViteConfigFiles(project, true, report);
    } finally {
      spy.mockRestore();
    }
    expect(report.warnings[0]).toContain('module write failed');
    expect(fs.existsSync(path.join(project, 'base.ts'))).toBe(false);
    expect(fs.existsSync(path.join(project, '.oxlintrc.json'))).toBe(true);
    expect(fs.readFileSync(path.join(project, 'vite.config.mjs'), 'utf8')).toBe(
      'export default {};\n// vp migrate: pending .oxlintrc.json.\n',
    );
  });

  it.each([false, true])(
    'shares live modules with their owning workspace (extends root: %s)',
    async (extendsRoot) => {
      createWorkspace();
      write('packages/a/.oxlintrc.json', { rules: { 'no-debugger': 'error' } });
      write('packages/b/.oxlintrc.json', {
        extends: [extendsRoot ? '../../.oxlintrc.json' : '../a/.oxlintrc.json'],
      });
      write('.oxlintrc.json', {
        extends: [extendsRoot ? './packages/a/.oxlintrc.json' : './packages/b/.oxlintrc.json'],
      });
      const report = migrateWorkspace();
      const modulePath = path.join(project, 'packages/a/.oxlintrc.ts');
      for (const severity of ['error', 'warn']) {
        if (severity === 'warn') {
          fs.writeFileSync(
            modulePath,
            fs.readFileSync(modulePath, 'utf8').replace('"error"', '"warn"'),
          );
        }
        const root = await loadConfig();
        const sibling = await loadConfig(path.join(project, 'packages/b'));
        const owner = await loadConfig(path.join(project, 'packages/a'));
        expect(root.lint!.extends![0].extends![0].rules!['no-debugger']).toBe(severity);
        expect(sibling.lint!.extends![0].extends![0].rules!['no-debugger']).toBe(severity);
        expect(owner.lint!.extends![0].rules!['no-debugger']).toBe(severity);
        expect(owner.lint!.rules!['no-debugger']).toBeUndefined();
        expect(owner.lint!.options).toEqual({ typeAware: true, typeCheck: true });
        expect(owner.lint!.extends![0].options).toBeUndefined();
      }
      for (const dir of ['', 'packages/a', 'packages/b']) {
        expect(fs.existsSync(path.join(project, dir, '.oxlintrc.json'))).toBe(false);
      }
      expect(report.warnings).toEqual([]);
    },
  );

  it('keeps ignore patterns live at each shared owner without applying them to dependents', async () => {
    createWorkspace();
    write(
      'vite.config.mjs',
      'const oxlintConfig1 = "original"; export default { custom: oxlintConfig1 };',
    );
    write('.oxlintrc.json', {
      ignorePatterns: ['generated/**'],
      rules: { 'no-debugger': 'error' },
    });
    write('packages/a/.oxlintrc.json', {
      extends: ['../../.oxlintrc.json'],
      ignorePatterns: ['local/**'],
    });
    write('packages/b/.oxlintrc.json', { extends: ['../a/.oxlintrc.json'] });

    const report = migrateWorkspace();

    expect(report.warnings).toEqual([]);
    expect(fs.readFileSync(path.join(project, 'vite.config.mjs'), 'utf8')).toContain(
      'oxlintConfig2.ignorePatterns',
    );
    for (const updated of [false, true]) {
      if (updated) {
        const rootModule = path.join(project, '.oxlintrc.ts');
        fs.writeFileSync(
          rootModule,
          fs.readFileSync(rootModule, 'utf8').replace('generated/**', 'built/**'),
        );
        const packageModule = path.join(project, 'packages/a/.oxlintrc.ts');
        fs.writeFileSync(
          packageModule,
          fs.readFileSync(packageModule, 'utf8').replace('local/**', 'vendor/**'),
        );
      }
      const owner = await loadConfig();
      const intermediate = await loadConfig(path.join(project, 'packages/a'));
      const dependent = await loadConfig(path.join(project, 'packages/b'));
      expect(owner.lint!.ignorePatterns).toEqual([updated ? 'built/**' : 'generated/**']);
      expect(intermediate.lint!.ignorePatterns).toEqual([updated ? 'vendor/**' : 'local/**']);
      expect(dependent.lint!.ignorePatterns).toBeUndefined();
    }
  });

  it.each([false, true])(
    'migrates both symlinked workspace configs (shared target extends root: %s)',
    async (extendsRoot) => {
      createWorkspace();
      const root = write('.oxlintrc.json', { rules: { 'no-console': 'off' } });
      const shared = write('shared/lint.json', {
        ...(extendsRoot ? { extends: [root] } : undefined),
        rules: { 'no-console': 'error' },
        options: { typeAware: false, typeCheck: false },
      });
      const original = fs.readFileSync(shared, 'utf8');
      for (const name of ['a', 'b']) {
        fs.symlinkSync(
          '../../shared/lint.json',
          path.join(project, `packages/${name}/.oxlintrc.json`),
        );
      }

      const report = migrateWorkspace();

      expect(report.warnings).toEqual([]);
      for (const name of ['a', 'b']) {
        const directory = path.join(project, `packages/${name}`);
        const { lint } = await loadConfig(directory);
        expect(lint!.rules!['no-console']).toBe('error');
        expect(lint!.options).toEqual({ typeAware: false, typeCheck: false });
        expect(fs.existsSync(path.join(directory, '.oxlintrc.json'))).toBe(false);
        expect(lint?.extends?.[0]?.rules?.['no-console']).toBe(extendsRoot ? 'off' : undefined);
      }
      expect(fs.readFileSync(shared, 'utf8')).toBe(original);
      // Removing the links leaves their target on disk, so its dependencies must remain too.
      expect(fs.existsSync(root)).toBe(extendsRoot);
      expect(resolveOxlintConfigExtends(shared).config.extends?.[0]?.rules?.['no-console']).toBe(
        extendsRoot ? 'off' : undefined,
      );
    },
  );

  it('preserves a failed symlinked consumer after its sibling completes migration', async () => {
    createWorkspace();
    const root = write('.oxlintrc.json', { rules: { 'no-console': 'off' } });
    write('shared/lint.json', {
      extends: [root],
      rules: { 'no-console': 'error' },
    });
    for (const name of ['a', 'b']) {
      fs.symlinkSync(
        '../../shared/lint.json',
        path.join(project, `packages/${name}/.oxlintrc.json`),
      );
    }
    const original = "export { default } from './another-config.mjs';";
    const viteConfig = write('packages/b/vite.config.mjs', original);

    const report = migrateWorkspace();

    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toContain('ESM default export');
    expect((await loadConfig(path.join(project, 'packages/a'))).lint!.rules!['no-console']).toBe(
      'error',
    );
    expect(fs.existsSync(path.join(project, 'packages/a/.oxlintrc.json'))).toBe(false);
    expect(fs.readFileSync(viteConfig, 'utf8')).toBe(
      `${original}\n// vp migrate: pending .oxlintrc.json.\n`,
    );
    const preserved = path.join(project, 'packages/b/.oxlintrc.json');
    expect(fs.lstatSync(preserved).isSymbolicLink()).toBe(true);
    expect(resolveOxlintConfigExtends(preserved).config.extends![0].rules!['no-console']).toBe(
      'off',
    );

    fs.writeFileSync(
      viteConfig,
      fs.readFileSync(viteConfig, 'utf8').replace(original, 'export default {};'),
    );
    const retryReport = createMigrationReport();
    expect(
      retryPreservedOxlintConfigs(
        project,
        true,
        retryReport,
        ['a', 'b'].map((name) => ({ name, path: `packages/${name}` })),
      ),
    ).toBe(true);
    expect(retryReport.warnings).toEqual([]);
    expect(fs.existsSync(preserved)).toBe(false);
    expect(fs.existsSync(path.join(project, 'shared/lint.json'))).toBe(true);
  });

  it.each(['extends', 'symlink'])(
    'retains an alias referenced through a preserved %s',
    (reference) => {
      createWorkspace();
      write('shared/lint.json', { rules: { 'no-console': 'error' } });
      const alias = path.join(project, 'packages/a/.oxlintrc.json');
      const consumer = path.join(project, 'packages/b/.oxlintrc.json');
      fs.symlinkSync('../../shared/lint.json', alias);
      if (reference === 'symlink') {
        fs.symlinkSync('../a/.oxlintrc.json', consumer);
      } else {
        write('packages/b/.oxlintrc.json', { extends: ['../a/.oxlintrc.json'] });
      }
      write('packages/b/vite.config.mjs', "export { default } from './another-config.mjs';");

      expect(migrateWorkspace().warnings).toHaveLength(1);

      expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
      const fallback = resolveOxlintConfigExtends(consumer).config;
      const lint = reference === 'symlink' ? fallback : fallback.extends![0];
      expect(lint.rules!['no-console']).toBe('error');
    },
  );

  it('keeps relative plugins in symlinked roots anchored to their workspace', async () => {
    createWorkspace(['a']);
    write('shared/lint.json', { jsPlugins: ['./plugin.mjs'] });
    fs.symlinkSync('../../shared/lint.json', path.join(project, 'packages/a/.oxlintrc.json'));

    expect(migrateWorkspace(['a']).warnings).toEqual([]);

    const { lint } = await loadConfig(path.join(project, 'packages/a'));
    expect(lint!.jsPlugins).toContain('./plugin.mjs');
  });

  it('resolves each symlinked root inheritance graph from its own directory', async () => {
    createWorkspace();
    write('shared/lint.json', { extends: ['./base.json'] });
    write('shared/base.json', { rules: { 'no-console': 'off' } });
    for (const [name, severity] of [
      ['a', 'error'],
      ['b', 'warn'],
    ]) {
      write(`packages/${name}/base.json`, { rules: { 'no-console': severity } });
      fs.symlinkSync(
        '../../shared/lint.json',
        path.join(project, `packages/${name}/.oxlintrc.json`),
      );
    }

    expect(migrateWorkspace().warnings).toEqual([]);

    expect(
      (await loadConfig(path.join(project, 'packages/a'))).lint!.extends![0].rules!['no-console'],
    ).toBe('error');
    expect(
      (await loadConfig(path.join(project, 'packages/b'))).lint!.extends![0].rules!['no-console'],
    ).toBe('warn');
  });

  it('resolves nested symlink dependencies and plugins from their declared directory', async () => {
    write('shared/lint.json', { extends: ['./base.json'], jsPlugins: ['./plugin.mjs'] });
    write('shared/base.json', { rules: { 'no-console': 'off' } });
    write('base.json', { rules: { 'no-console': 'error' } });
    fs.symlinkSync('./shared/lint.json', path.join(project, 'alias.json'));
    write('.oxlintrc.json', { extends: ['./alias.json'] });

    const report = createMigrationReport();
    mergeViteConfigFiles(project, true, report);

    expect(report.warnings).toEqual([]);
    const { lint } = await loadConfig();
    expect(lint!.extends![0].extends![0].rules!['no-console']).toBe('error');
    expect(lint!.extends![0].jsPlugins).toEqual([path.join(project, 'plugin.mjs')]);
  });

  it('resolves parent dependencies through directory links with native filesystem semantics', async () => {
    write('configs/nested/base.json', { extends: ['../common.json'] });
    write('configs/common.json', { rules: { 'no-console': 'error' } });
    write('common.json', { rules: { 'no-console': 'off' } });
    fs.symlinkSync(
      path.join(project, 'configs/nested'),
      path.join(project, 'aliases'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    write('.oxlintrc.json', { extends: ['./aliases/base.json'] });

    const report = createMigrationReport();
    mergeViteConfigFiles(project, true, report);

    expect(report.warnings).toEqual([]);
    const { lint } = await loadConfig();
    expect(lint!.extends![0].extends![0].rules!['no-console']).toBe(
      process.platform === 'win32' ? 'off' : 'error',
    );
  });

  it('does not reuse a shared module resolved from a different symlink context', async () => {
    createWorkspace();
    write('shared/lint.json', { extends: ['./base.json'] });
    write('shared/base.json', { rules: { 'no-console': 'off' } });
    for (const [name, severity] of [
      ['a', 'error'],
      ['b', 'warn'],
    ]) {
      write(`packages/${name}/base.json`, { rules: { 'no-console': severity } });
      fs.symlinkSync('../../shared/lint.json', path.join(project, `packages/${name}/alias.json`));
      write(`packages/${name}/.oxlintrc.json`, { extends: ['./alias.json'] });
    }

    const report = migrateWorkspace();

    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toContain('already exists');
    expect(
      (await loadConfig(path.join(project, 'packages/a'))).lint!.extends![0].extends![0].rules![
        'no-console'
      ],
    ).toBe('error');
    expect(
      resolveOxlintConfigExtends(path.join(project, 'packages/b/.oxlintrc.json')).config.extends![0]
        .extends![0].rules!['no-console'],
    ).toBe('warn');
  });

  it('shares module edits with an owner reached through a symlink alias', async () => {
    createWorkspace(['a']);
    write('.oxlintrc.json', { rules: { 'no-console': 'warn' } });
    fs.symlinkSync('../../.oxlintrc.json', path.join(project, 'packages/a/alias.json'));
    write('packages/a/.oxlintrc.json', { extends: ['./alias.json'] });

    expect(migrateWorkspace(['a']).warnings).toEqual([]);

    expect(fs.existsSync(path.join(project, '.oxlintrc.json'))).toBe(true);
    expect(fs.realpathSync(path.join(project, 'packages/a/alias.json'))).toBe(
      path.join(project, '.oxlintrc.json'),
    );
    const modulePath = path.join(project, '.oxlintrc.ts');
    fs.writeFileSync(modulePath, fs.readFileSync(modulePath, 'utf8').replace('"warn"', '"error"'));
    expect((await loadConfig()).lint!.extends![0].rules!['no-console']).toBe('error');
    expect(
      (await loadConfig(path.join(project, 'packages/a'))).lint!.extends![0].rules!['no-console'],
    ).toBe('error');
  });

  it.skipIf(process.platform === 'win32')(
    'preserves literal backslashes in plugin filenames',
    async () => {
      write('base.json', { jsPlugins: [String.raw`./plugin\name.mjs`] });
      write('.oxlintrc.json', { extends: ['./base.json'] });

      mergeViteConfigFiles(project, true);

      expect((await loadConfig()).lint!.extends![0].jsPlugins).toEqual([
        path.join(project, String.raw`plugin\name.mjs`),
      ]);
    },
  );

  it('retains transitive JSON dependencies of a workspace whose module output conflicts', async () => {
    createWorkspace(['a', 'b', 'c']);
    const root = write('.oxlintrc.json', { rules: { 'no-debugger': 'error' } });
    const shared = write('packages/a/.oxlintrc.json', { extends: ['../../.oxlintrc.json'] });
    const consumer = write('packages/b/.oxlintrc.json', {
      extends: ['../a/.oxlintrc.json', './extra.json'],
    });
    write('packages/b/extra.json', {});
    write('packages/b/extra.ts', 'export default {};');
    write('packages/c/.oxlintrc.json', { rules: { 'no-console': 'warn' } });
    const original = [root, shared, consumer].map((file) => fs.readFileSync(file, 'utf8'));

    const report = migrateWorkspace(['a', 'b', 'c']);

    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toContain('already exists');
    expect([root, shared, consumer].map((file) => fs.readFileSync(file, 'utf8'))).toEqual(original);
    const fallback = resolveOxlintConfigExtends(consumer);
    expect(fallback.config.extends![0].extends![0].rules!['no-debugger']).toBe('error');
    expect((await loadConfig()).lint!.extends![0].rules!['no-debugger']).toBe('error');
    expect((await loadConfig(path.join(project, 'packages/a'))).lint).toBeDefined();
    expect((await loadConfig(path.join(project, 'packages/b'))).lint).toBeUndefined();
    expect(fs.existsSync(path.join(project, 'packages/c/.oxlintrc.json'))).toBe(false);
    expect(fs.readFileSync(path.join(project, 'packages/b/extra.ts'), 'utf8')).toBe(
      'export default {};',
    );
  });

  it('reuses edited modules on a retry after another workspace could not be merged', async () => {
    createWorkspace();
    write('.oxlintrc.json', { rules: { 'no-debugger': 'warn' } });
    write('packages/a/.oxlintrc.json', { extends: ['../../.oxlintrc.json'] });
    write('packages/b/.oxlintrc.json', { extends: ['../a/.oxlintrc.json'] });
    const original = "export { default } from './other.mjs';";
    const viteConfig = write('packages/b/vite.config.mjs', original);
    expect(migrateWorkspace().warnings).toHaveLength(1);

    const modulePath = path.join(project, '.oxlintrc.ts');
    const edited = fs.readFileSync(modulePath, 'utf8').replace('"warn"', '"error"');
    fs.writeFileSync(modulePath, edited);
    fs.writeFileSync(
      viteConfig,
      fs.readFileSync(viteConfig, 'utf8').replace(original, 'export default {};'),
    );

    const report = createMigrationReport();
    expect(
      retryPreservedOxlintConfigs(
        project,
        true,
        report,
        ['a', 'b'].map((name) => ({ name, path: `packages/${name}` })),
      ),
    ).toBe(true);

    expect(report.warnings).toEqual([]);
    expect(fs.existsSync(path.join(project, 'packages/b/.oxlintrc.json'))).toBe(false);
    expect(fs.existsSync(path.join(project, '.oxlintrc.json'))).toBe(false);
    expect(fs.existsSync(path.join(project, 'packages/a/.oxlintrc.json'))).toBe(false);
    expect(fs.readFileSync(modulePath, 'utf8')).toBe(edited);
    const { lint } = await loadConfig(path.join(project, 'packages/b'));
    expect(lint!.extends![0].extends![0].rules!['no-debugger']).toBe('error');
  });

  it.each(['lint block', 'JSON config'])(
    'retains an owner whose %s changed after migration',
    (changed) => {
      createWorkspace(['a']);
      write('.oxlintrc.json', { rules: { 'no-debugger': 'warn' } });
      write('packages/a/.oxlintrc.json', { extends: ['../../.oxlintrc.json'] });
      write('packages/a/vite.config.mjs', "export { default } from './another.mjs';");
      expect(migrateWorkspace(['a']).warnings).toHaveLength(1);
      fs.unlinkSync(path.join(project, 'packages/a/.oxlintrc.json'));
      if (changed === 'lint block') {
        write('vite.config.mjs', 'export default { lint: { rules: { "no-debugger": "off" } } };');
      } else {
        write('.oxlintrc.json', { rules: { 'no-debugger': 'error' } });
      }

      expect(retryPreservedOxlintConfigs(project, true)).toBe(false);

      expect(fs.existsSync(path.join(project, '.oxlintrc.json'))).toBe(true);
    },
  );

  it('does not retry unrelated JSON configs in an existing Vite+ project', () => {
    write('base.json', { rules: { 'no-debugger': 'error' } });
    write('.oxlintrc.json', { extends: ['./base.json'] });
    const report = createMigrationReport();

    expect(retryPreservedOxlintConfigs(project, true, report)).toBe(false);
    expect(report.warnings).toEqual([]);
    expect(fs.existsSync(path.join(project, '.oxlintrc.json'))).toBe(true);
    expect(fs.existsSync(path.join(project, 'base.ts'))).toBe(false);
    expect(fs.readFileSync(path.join(project, 'vite.config.mjs'), 'utf8')).toBe(
      'export default {};',
    );
  });

  it('does not retry a new workspace config that references a previously generated module', () => {
    write('base.json', { rules: { 'no-debugger': 'error' } });
    write('.oxlintrc.json', { extends: ['./base.json'] });
    mergeViteConfigFiles(project, true);
    createWorkspace(['a']);
    const source = write('packages/a/.oxlintrc.json', { extends: ['../../base.json'] });
    const original = fs.readFileSync(source, 'utf8');
    const report = createMigrationReport();

    expect(
      retryPreservedOxlintConfigs(project, true, report, [{ name: 'a', path: 'packages/a' }]),
    ).toBe(false);

    expect(report.warnings).toEqual([]);
    expect(fs.readFileSync(source, 'utf8')).toBe(original);
    expect(fs.readFileSync(path.join(project, 'packages/a/vite.config.mjs'), 'utf8')).toBe(
      'export default {};',
    );
    expect(fs.existsSync(path.join(project, 'base.ts'))).toBe(true);
  });

  it('resumes completed workspace merges after an unreadable graph is repaired', async () => {
    createWorkspace();
    write('packages/a/.oxlintrc.json', { rules: { 'no-debugger': 'error' } });
    write('packages/b/.oxlintrc.json', { extends: ['./missing.json'] });
    expect(migrateWorkspace().warnings).toHaveLength(1);
    expect(fs.existsSync(path.join(project, 'packages/a/.oxlintrc.json'))).toBe(true);
    expect(fs.existsSync(path.join(project, 'packages/a/.oxlintrc.ts'))).toBe(true);
    write('packages/b/missing.json', { rules: { 'no-console': 'warn' } });

    const report = createMigrationReport();
    expect(
      retryPreservedOxlintConfigs(
        project,
        true,
        report,
        ['b', 'a'].map((name) => ({ name, path: `packages/${name}` })),
      ),
    ).toBe(true);

    expect(report.warnings).toEqual([]);
    for (const name of ['a', 'b']) {
      expect(fs.existsSync(path.join(project, `packages/${name}/.oxlintrc.json`))).toBe(false);
    }
    expect(
      (await loadConfig(path.join(project, 'packages/a'))).lint!.extends![0].rules!['no-debugger'],
    ).toBe('error');
    expect(
      (await loadConfig(path.join(project, 'packages/b'))).lint!.extends![0].rules!['no-console'],
    ).toBe('warn');
  });

  it.each(['missing source', 'output conflict'])(
    'retries an isolated config after repairing a %s',
    async (failure) => {
      write('.oxlintrc.json', { extends: ['./base.json'] });
      if (failure === 'output conflict') {
        write('base.json', { rules: { 'no-debugger': 'error' } });
        write('base.ts', 'export default {};');
      }
      const firstReport = createMigrationReport();
      mergeViteConfigFiles(project, true, firstReport);
      expect(firstReport.warnings).toHaveLength(1);
      const pendingReport = createMigrationReport();
      const pending =
        failure === 'missing source'
          ? retryPreservedOxlintConfigs(project, true, pendingReport)
          : undefined;
      expect(pending).toBe(failure === 'missing source' ? false : undefined);
      expect(pendingReport.warnings).toHaveLength(failure === 'missing source' ? 1 : 0);
      if (failure === 'missing source') {
        write('base.json', { rules: { 'no-debugger': 'error' } });
      } else {
        fs.unlinkSync(path.join(project, 'base.ts'));
      }

      const report = createMigrationReport();
      expect(retryPreservedOxlintConfigs(project, true, report)).toBe(true);

      expect(report.warnings).toEqual([]);
      expect(fs.existsSync(path.join(project, '.oxlintrc.json'))).toBe(false);
      expect(fs.readFileSync(path.join(project, 'vite.config.mjs'), 'utf8')).not.toContain(
        'vp migrate: pending',
      );
      expect((await loadConfig()).lint!.extends![0].rules!['no-debugger']).toBe('error');
    },
  );

  it('keeps newly discovered shared owners live after repairing an unreadable graph', async () => {
    createWorkspace(['a']);
    write('.oxlintrc.json', { rules: { 'no-debugger': 'warn' } });
    write('packages/a/.oxlintrc.json', { extends: ['./missing.json'] });
    expect(migrateWorkspace(['a']).warnings).toHaveLength(1);
    write('packages/a/missing.json', { extends: ['../../.oxlintrc.json'] });

    const report = createMigrationReport();
    expect(
      retryPreservedOxlintConfigs(project, true, report, [{ name: 'a', path: 'packages/a' }]),
    ).toBe(true);
    expect(report.warnings).toEqual([]);
    const modulePath = path.join(project, '.oxlintrc.ts');
    fs.writeFileSync(modulePath, fs.readFileSync(modulePath, 'utf8').replace('"warn"', '"error"'));
    expect((await loadConfig()).lint!.extends![0].rules!['no-debugger']).toBe('error');
    expect(
      (await loadConfig(path.join(project, 'packages/a'))).lint!.extends![0].extends![0].rules![
        'no-debugger'
      ],
    ).toBe('error');
  });

  it('does not reuse a generated module for a different JSON source', () => {
    write('base.json', { rules: { 'no-debugger': 'warn' } });
    write('.oxlintrc.json', { extends: ['./base.json'] });
    mergeViteConfigFiles(project, true);
    const original = fs.readFileSync(path.join(project, 'base.ts'), 'utf8');
    write('base.jsonc', { rules: { 'no-debugger': 'error' } });
    write('vite.config.mjs', 'export default {};');
    write('.oxlintrc.json', { extends: ['./base.jsonc'] });

    const report = createMigrationReport();
    mergeViteConfigFiles(project, true, report);

    expect(report.warnings[0]).toContain('already exists');
    expect(fs.readFileSync(path.join(project, 'base.ts'), 'utf8')).toBe(original);
    expect(fs.existsSync(path.join(project, '.oxlintrc.json'))).toBe(true);
  });

  it('keeps owner env, globals, and settings live without applying them to dependents', async () => {
    createWorkspace(['a']);
    write('.oxlintrc.json', {
      env: { browser: true },
      globals: { fixtureGlobal: 'readonly' },
      settings: { fixture: { enabled: true } },
    });
    write('packages/a/.oxlintrc.json', { extends: ['../../.oxlintrc.json'] });
    expect(migrateWorkspace(['a']).warnings).toEqual([]);

    for (const enabled of [true, false]) {
      if (!enabled) {
        const modulePath = path.join(project, '.oxlintrc.ts');
        fs.writeFileSync(
          modulePath,
          fs
            .readFileSync(modulePath, 'utf8')
            .replace('"browser": true', '"browser": false')
            .replace('"readonly"', '"off"')
            .replace('"enabled": true', '"enabled": false'),
        );
      }
      const owner = await loadConfig();
      const dependent = await loadConfig(path.join(project, 'packages/a'));
      expect(owner.lint!.env).toEqual({ browser: enabled });
      expect(owner.lint!.globals).toEqual({ fixtureGlobal: enabled ? 'readonly' : 'off' });
      expect(owner.lint!.settings).toEqual({ fixture: { enabled } });
      expect(dependent.lint!.env).toBeUndefined();
      expect(dependent.lint!.globals).toBeUndefined();
      expect(dependent.lint!.settings).toBeUndefined();
    }
  });

  it('retains dependencies of shared JSON files even when all workspace consumers migrate', () => {
    createWorkspace(['a']);
    write('.oxlintrc.json', { rules: { 'no-debugger': 'error' } });
    const shared = write('shared.json', { extends: ['./.oxlintrc.json'] });
    write('packages/a/.oxlintrc.json', { extends: ['../../shared.json'] });

    const report = migrateWorkspace(['a']);

    expect(report.warnings).toEqual([]);
    expect(resolveOxlintConfigExtends(shared).config.extends![0].rules!['no-debugger']).toBe(
      'error',
    );
    expect(fs.existsSync(path.join(project, 'packages/a/.oxlintrc.json'))).toBe(false);
  });

  it('preserves JSON candidates when a failed graph leaves its dependencies unknown', () => {
    createWorkspace(['a']);
    const root = write('.oxlintrc.json', { rules: { 'no-debugger': 'error' } });
    write('packages/a/.oxlintrc.json', { extends: ['./missing.json', '../../.oxlintrc.json'] });

    const report = migrateWorkspace(['a']);

    expect(report.warnings).toHaveLength(1);
    expect(fs.existsSync(root)).toBe(true);
  });

  it('retains a bare plugin when it resolves to the same package from both directories', () => {
    write('node_modules/eslint-plugin-test/package.json', {
      name: 'eslint-plugin-test',
      main: 'index.js',
    });
    write('node_modules/eslint-plugin-test/index.js', 'module.exports = {};');
    write('shared/base.json', {
      jsPlugins: ['eslint-plugin-test'],
      rules: { 'test/custom': 'error' },
    });
    const configPath = write('.oxlintrc.json', { extends: ['./shared/base.json'] });

    expect(resolveOxlintConfigExtends(configPath).config.extends?.[0]).toEqual({
      jsPlugins: ['eslint-plugin-test'],
      rules: { 'test/custom': 'error' },
    });
  });

  it('preserves configs whose inherited package-local plugin would resolve differently', () => {
    write('shared/node_modules/eslint-plugin-test/package.json', {
      name: 'eslint-plugin-test',
      main: 'index.js',
    });
    write('shared/node_modules/eslint-plugin-test/index.js', 'module.exports = {};');
    write('shared/base.json', { jsPlugins: ['eslint-plugin-test'] });
    const source = write('.oxlintrc.json', { extends: ['./shared/base.json'] });
    const original = fs.readFileSync(source, 'utf8');
    const report = createMigrationReport();

    mergeViteConfigFiles(project, true, report);

    expect(fs.readFileSync(source, 'utf8')).toBe(original);
    expect(report.mergedConfigCount).toBe(0);
    expect(report.warnings[0]).toContain('resolves differently');
  });

  it('retains an inherited root plugin that resolves on disk without a direct dependency', async () => {
    write('base.json', { rules: { 'no-debugger': 'error' } });
    write('node_modules/eslint-plugin-test/package.json', {
      name: 'eslint-plugin-test',
      main: 'index.js',
    });
    write('node_modules/eslint-plugin-test/index.js', 'module.exports = {};');
    write('.oxlintrc.json', {
      extends: ['./base.json'],
      jsPlugins: ['eslint-plugin-test'],
      rules: { 'test/custom': 'error' },
    });
    const report = createMigrationReport();

    mergeViteConfigFiles(project, true, report);

    expect(report.warnings).toEqual([]);
    const { lint } = await loadConfig();
    expect(lint!.jsPlugins).toContain('eslint-plugin-test');
    expect(lint!.rules).toHaveProperty('test/custom', 'error');
  });

  it.each(['base.json', 'config/base.json', 'packages/member/.oxlintrc.json'])(
    'keeps the plugins of the base config %s before the dependencies are installed',
    (basePath) => {
      write('package.json', {
        name: 'root',
        type: 'module',
        imports: { '#lint': 'eslint-plugin-listed' },
        devDependencies: { 'eslint-plugin-listed': '^1.0.0' },
      });
      const jsPlugins = ['#lint', 'eslint-plugin-member', 'eslint-plugin-hoisted'];
      const rules = { 'listed/a': 'error', 'member/b': 'error', 'hoisted/c': 'error' };
      const base = write(basePath, { jsPlugins, rules });
      write('.oxlintrc.json', { extends: [`./${basePath}`] });
      const report = createMigrationReport();

      mergeViteConfigFiles(
        project,
        true,
        report,
        [{ name: 'eslint-plugin-member', path: 'packages/member' }],
        project,
        prepareOxlintConfigs([project, path.join(project, 'packages/member')]),
      );

      expect(report.warnings).toEqual([]);
      const module = fs.readFileSync(base.replace(/json$/, 'ts'), 'utf8');
      for (const name of [...jsPlugins, ...Object.keys(rules)]) {
        expect(module).toContain(name);
      }
    },
  );

  // `@oxlint/migrate` guesses the package name of a plugin that ESLint imports by path.
  it.each([
    ['npm', 'package.json', true],
    ['pnpm', 'pnpm-workspace.yaml', false],
    ['Bun with hoisted installs', 'bun.lock', true],
    ['Bun with isolated installs', 'node_modules/.bun/installed/package.json', false],
    ['Bun before the first install', 'bun.lock', false],
  ])(
    'keeps an unlisted workspace plugin in a shared root config if %s links it',
    async (name, file, isLinked) => {
      createWorkspace(['a', 'eslint-plugin-acme']);
      if (file !== 'package.json') {
        write(file, '');
      }
      if (name === 'Bun with hoisted installs') {
        fs.mkdirSync(path.join(project, 'node_modules'));
      }
      write('.oxlintrc.json', {
        jsPlugins: ['eslint-plugin-acme'],
        rules: { 'acme/no-foo': 'error' },
      });
      write('packages/a/.oxlintrc.json', { extends: ['../../.oxlintrc.json'] });

      migrateWorkspace(['root', 'a', 'eslint-plugin-acme']);

      for (const directory of [project, path.join(project, 'packages/a')]) {
        const { lint } = await loadConfig(directory);
        expect(lint!.extends).toEqual([
          isLinked
            ? { jsPlugins: ['eslint-plugin-acme'], rules: { 'acme/no-foo': 'error' } }
            : { jsPlugins: [], rules: {} },
        ]);
      }
    },
  );

  it.each([true, false])(
    'preserves a config if a base config uses the import map of another package: %s',
    (isInstalled) => {
      write('package.json', { name: 'root', type: 'module' });
      write('shared/package.json', { name: 'shared', imports: { '#lint': 'eslint-plugin-test' } });
      write('shared/base.json', { jsPlugins: ['#lint'], rules: { 'test/custom': 'error' } });
      if (isInstalled) {
        write('shared/node_modules/eslint-plugin-test/index.js', '');
      }
      const source = write('.oxlintrc.json', { extends: ['./shared/base.json'] });
      const report = createMigrationReport();

      mergeViteConfigFiles(project, true, report);

      expect(fs.existsSync(source)).toBe(true);
      expect(report.warnings).toEqual([expect.stringContaining('resolves differently')]);
    },
  );

  it('does not override an inherited opt-out of the default import rule', async () => {
    write('base.json', { rules: { 'vite-plus/prefer-vite-plus-imports': 'off' } });
    write('.oxlintrc.json', { extends: ['./base.json'] });

    mergeViteConfigFiles(project, true);

    const config = await loadConfig();
    expect(config.lint!.rules!['vite-plus/prefer-vite-plus-imports']).toBeUndefined();
    expect(config.lint!.extends![0].rules!['vite-plus/prefer-vite-plus-imports']).toBe('off');
  });

  it('keeps inherited JS plugins and overrides in their modules with portable absolute paths', async () => {
    write('shared/base.json', {
      jsPlugins: [{ name: 'custom', specifier: './plugin.mjs' }],
      overrides: [{ files: ['**/*.js'], jsPlugins: ['../override.mjs'] }],
    });
    write('.oxlintrc.json', {
      extends: ['./shared/base.json'],
      rules: { 'custom/custom-rule': 'error' },
    });

    mergeViteConfigFiles(project, true);

    const configPath = path.join(project, 'vite.config.mjs');
    expect(fs.readFileSync(configPath, 'utf8')).not.toContain(project);
    const config = await loadConfig();
    expect(config.lint!.extends![0].jsPlugins).toEqual([
      {
        name: 'custom',
        specifier: path.join(project, 'shared/plugin.mjs'),
      },
    ]);
    expect(config.lint!.extends![0].overrides![0].jsPlugins).toEqual([
      path.join(project, 'override.mjs'),
    ]);
    expect(config.lint!.jsPlugins).toEqual([
      { name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' },
    ]);
    const module = fs.readFileSync(path.join(project, 'shared/base.ts'), 'utf8');
    expect(module).toContain('import.meta.url');
    expect(module).not.toContain(project);
    expect(config.lint!.rules!['custom/custom-rule']).toBe('error');
  });

  it.each([
    ['missing file', { extends: ['./missing.json'] }],
    ['cycle', { extends: ['./.oxlintrc.json'] }],
    ['invalid extends', { extends: './base.json' }],
    ['object extends in JSON', { extends: [{}] }],
    ['invalid JSON', '{ "extends": ["./base.json"], broken }'],
    ['non-object JSON', '[]'],
  ])('preserves the source and avoids default lint config on %s', (_name, content) => {
    const source = write('.oxlintrc.json', content);
    const original = fs.readFileSync(source, 'utf8');
    const report = createMigrationReport();

    mergeViteConfigFiles(project, true, report);
    injectLintTypeCheckDefaults(project, true, report);

    expect(fs.readFileSync(source, 'utf8')).toBe(original);
    expect(fs.readFileSync(path.join(project, 'vite.config.mjs'), 'utf8')).toBe(
      'export default {};\n// vp migrate: pending .oxlintrc.json.\n',
    );
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toContain(
      `vp lint -c ${path.relative(process.cwd(), source).replaceAll('\\', '/')}`,
    );
    expect(report.mergedConfigCount).toBe(0);
  });

  it('preserves the source when the Vite config cannot be merged', () => {
    write('base.json', { rules: { 'no-debugger': 'error' } });
    const source = write('.oxlintrc.json', { extends: ['./base.json'] });
    const original = fs.readFileSync(source, 'utf8');
    write('vite.config.mjs', "export { default } from './another-config.mjs';");
    const report = createMigrationReport();

    mergeViteConfigFiles(project, true, report);

    expect(fs.readFileSync(source, 'utf8')).toBe(original);
    expect(report.mergedConfigCount).toBe(0);
    expect(report.warnings[0]).toContain('ESM default export');
    expect(fs.existsSync(path.join(project, 'base.ts'))).toBe(false);
    expect(fs.readdirSync(project).some((file) => file.startsWith('.vite-plus-lint-'))).toBe(false);
  });

  it('retries a preserved inheritance tree after removing a conflicting lint block', async () => {
    write('base.json', { rules: { 'no-debugger': 'error' } });
    const source = write('.oxlintrc.json', { extends: ['./base.json'] });
    const original = fs.readFileSync(source, 'utf8');
    const viteConfig = 'export default { lint: { rules: { "no-console": "warn" } } };';
    write('vite.config.mjs', viteConfig);
    const report = createMigrationReport();

    mergeViteConfigFiles(project, true, report);

    expect(fs.readFileSync(source, 'utf8')).toBe(original);
    const configPath = path.join(project, 'vite.config.mjs');
    expect(fs.readFileSync(configPath, 'utf8')).toBe(
      `${viteConfig}\n// vp migrate: pending .oxlintrc.json.\n`,
    );
    expect(report.warnings[0]).toContain('already has a lint config');

    fs.writeFileSync(
      configPath,
      fs.readFileSync(configPath, 'utf8').replace(viteConfig, 'export default {};'),
    );
    const retryReport = createMigrationReport();
    expect(retryPreservedOxlintConfigs(project, true, retryReport)).toBe(true);
    expect(retryReport.warnings).toEqual([]);
    expect(fs.existsSync(source)).toBe(false);
    expect((await loadConfig()).lint!.extends![0].rules!['no-debugger']).toBe('error');
  });

  it.each([
    '// @ts-check',
    '// @ts-nocheck',
    '/// <reference types="node" />',
    '/** @jsxImportSource react */',
  ])(
    'keeps %s before generated imports and statement directives on their original statement',
    (pragma) => {
      write('base.json', { rules: { 'no-debugger': 'error' } });
      write('.oxlintrc.json', { extends: ['./base.json'] });
      const header = `#!/usr/bin/env node\n${pragma}\n`;
      write('vite.config.mjs', `${header}// @ts-expect-error\nexport default {};`);

      mergeViteConfigFiles(project, true);

      const source = fs.readFileSync(path.join(project, 'vite.config.mjs'), 'utf8');
      expect(source).toContain(`${header}import oxlintConfig1`);
      expect(source).toContain('// @ts-expect-error\nexport default');
    },
  );

  it('keeps shebangs and directive prologues before imports without moving triple-slash statement directives', () => {
    write('base.json', { rules: { 'no-debugger': 'error' } });
    write('.oxlintrc.json', { extends: ['./base.json'] });
    write(
      'vite.config.mjs',
      '#!/usr/bin/env node\n"";\n"use client";\n/// @ts-expect-error\nexport default {};',
    );

    mergeViteConfigFiles(project, true);

    const source = fs.readFileSync(path.join(project, 'vite.config.mjs'), 'utf8');
    expect(source).toMatch(/^#!\/usr\/bin\/env node\n["']{2};\n["']use client["'];\nimport /);
    expect(source).toContain('/// @ts-expect-error\nexport default');
  });

  it('creates no shared modules when the config merger does not support the export shape', () => {
    write('base.json', { rules: { 'no-debugger': 'warn' } });
    write('.oxlintrc.json', { extends: ['./base.json'] });
    write('vite.config.mjs', 'const makeConfig = () => ({}); export default makeConfig();');
    const report = createMigrationReport();
    mergeViteConfigFiles(project, true, report);
    expect(report.warnings[0]).toContain('Failed to merge');
    expect(fs.existsSync(path.join(project, 'base.ts'))).toBe(false);
    expect(fs.existsSync(path.join(project, '.oxlintrc.json'))).toBe(true);
  });
});

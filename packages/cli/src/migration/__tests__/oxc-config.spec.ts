import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WorkspaceInfo } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import { readJsonFile } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import {
  collectRetainedImportDependencies,
  connectOxcConfigs,
  createEsmViteConfig,
  DISABLED_IMPORT_RULE_CONFIG,
  finalizeCoreMigrationForExistingVitePlus,
  findOxcConfigConflicts,
  hasStandaloneOxcConfigs,
  ignoreTanStackRouteTrees,
  addVitePlusTypes,
  injectFmtDefaults,
  injectLintTypeCheckDefaults,
  migrateEslintToOxlint,
  rewriteAllImports,
  rewriteMonorepo,
  rewriteStandaloneProject,
  warnKeptOxcModules,
} from '../migrator.ts';
import { createMigrationReport } from '../report.ts';

const require = createRequire(import.meta.url);

const VITE_CONFIG = `import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({});\n`;

describe('oxlint.config.ts and oxfmt.config.ts', () => {
  let root: string;

  const write = (filename: string, content: string | object) => {
    const file = path.join(root, filename);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  };
  const read = (filename: string) => fs.readFileSync(path.join(root, filename), 'utf8');
  const exists = (filename: string) => fs.existsSync(path.join(root, filename));
  const writePackage = (name: string, files: Record<string, string>) => {
    write(`node_modules/${name}/package.json`, { name, version: '1.0.0' });
    for (const [file, content] of Object.entries(files)) {
      write(`node_modules/${name}/${file}.d.ts`, content);
    }
  };
  const writePreset = () => {
    write('node_modules/preset/package.json', {
      name: 'preset',
      exports: { '.': { types: './index.d.mts', import: './index.mjs' } },
    });
    write('node_modules/preset/index.mjs', 'export default {};\n');
    write('node_modules/preset/index.d.mts', 'declare const c: {};\nexport default c;\n');
    write('rules.ts', `import preset from 'preset';\nexport default preset;\n`);
    write('oxlint.config.ts', `import rules from './rules.js';\nexport default rules;\n`);
    write('oxfmt.config.ts', 'export default {};\n');
    write('base.mjs', `import preset from 'preset';\nexport default preset;\n`);
  };
  const manifest = (dir = '.') => readJsonFile(path.join(root, dir, 'package.json'));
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
  const migrate = (packages: Array<string> = []) => {
    const report = createMigrationReport();
    if (packages.length) {
      rewriteMonorepo(workspace(packages), false, true, report);
    } else {
      rewriteStandaloneProject(root, workspace(), false, true, report);
    }
    return report;
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-oxc-config-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('connects both configs to a new vite.config.ts and drops the standalone tools', () => {
    write('package.json', {
      name: 'app',
      scripts: {
        lint: 'oxlint -c oxlint.config.ts src',
        format: 'oxfmt --config=./oxfmt.config.ts',
      },
      'lint-staged': { '*.ts': ['oxlint --fix -c oxlint.config.ts', 'oxfmt -c "oxfmt.config.ts"'] },
      devDependencies: { oxlint: '^1.0.0', oxfmt: '^0.80.0' },
    });
    write(
      'oxlint.config.ts',
      `import { defineConfig } from 'oxlint';\n\n// Team rules\nexport default defineConfig({\n  rules: { 'no-console': 'error' }, // keep\n});\n`,
    );
    write(
      'oxfmt.config.ts',
      `import { defineConfig } from 'oxfmt';\n\nexport default defineConfig({ singleQuote: true });\n`,
    );

    const report = migrate();

    expect(read('vite.config.ts')).toMatchInlineSnapshot(`
      "import oxfmtConfig from './oxfmt.config.js';
      import type { OxlintConfig } from 'vite-plus/lint';
      import oxlintConfig from './oxlint.config.js';
      import { defineConfig } from 'vite-plus';

      const lintConfig: OxlintConfig = oxlintConfig;

      export default defineConfig({
        staged: {
          "*.ts": [
            "vp lint --fix -c vite.config.ts",
            "vp fmt -c \\"vite.config.ts\\""
          ]
        },
        fmt: oxfmtConfig,
        lint: {
          ...lintConfig,
          options: { typeAware: true, typeCheck: lintConfig.options?.typeAware !== false, ...lintConfig.options },
          jsPlugins: [...(lintConfig.jsPlugins ?? []), { name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' }],
          rules: { 'vite-plus/prefer-vite-plus-imports': 'error', 'vite-plus/vitest-matcher-types': 'error', ...lintConfig.rules },
        },
      });
      "
    `);
    expect(read('oxlint.config.ts')).toMatchInlineSnapshot(`
      "import type { OxlintConfig } from 'vite-plus/lint';

      // Team rules
      export default {
        rules: { 'no-console': 'error' }, // keep
      } satisfies OxlintConfig;
      "
    `);
    expect(read('oxfmt.config.ts')).toMatchInlineSnapshot(`
      "import type { OxfmtConfig } from 'vite-plus/fmt';

      export default { singleQuote: true } satisfies OxfmtConfig;
      "
    `);
    expect(manifest()).toMatchObject({
      scripts: {
        lint: 'vp lint -c vite.config.ts src',
        format: 'vp fmt --config=./vite.config.ts',
      },
      devDependencies: { 'vite-plus': expect.any(String) },
    });
    expect(manifest().devDependencies).not.toHaveProperty('oxlint');
    expect(manifest().devDependencies).not.toHaveProperty('oxfmt');
    expect(report.warnings).toEqual([]);
    expect(report.manualSteps).toEqual([]);
  });

  it('connects the config of each workspace package', () => {
    write('package.json', {
      name: 'root',
      private: true,
      scripts: { 'lint:app': 'oxlint -c packages/app/oxlint.config.ts packages/app' },
      devDependencies: { oxlint: '^1.0.0' },
    });
    write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
    write('oxlint.config.ts', `export default { rules: { eqeqeq: 'error' } };\n`);
    write('packages/app/package.json', {
      name: 'app',
      scripts: { lint: 'oxlint -c ../../oxlint.config.ts' },
      devDependencies: { oxlint: '^1.0.0' },
    });
    write(
      'packages/app/oxlint.config.ts',
      `import { defineConfig } from 'oxlint';\nimport base from '../../oxlint.config.ts';\n\nexport default defineConfig({ extends: [base] });\n`,
    );

    migrate(['packages/app']);

    expect(read('vite.config.ts')).toContain(`import oxlintConfig from './oxlint.config.js';`);
    expect(read('packages/app/vite.config.ts')).toContain(
      `import oxlintConfig from './oxlint.config.js';`,
    );
    expect(read('packages/app/oxlint.config.ts')).toContain(
      `export default { extends: [base] } satisfies OxlintConfig;`,
    );
    expect(manifest().scripts).toEqual({
      'lint:app': 'vp lint -c packages/app/vite.config.ts packages/app',
    });
    expect(manifest('packages/app').scripts).toEqual({ lint: 'vp lint -c ../../vite.config.ts' });
    expect(manifest().devDependencies).not.toHaveProperty('oxlint');
    expect(manifest('packages/app').devDependencies).not.toHaveProperty('oxlint');
  });

  describe('the config file', () => {
    const TYPED = 'const lintConfig: OxlintConfig = oxlintConfig;';
    const UNTYPED = 'const lintConfig = oxlintConfig as unknown as OxlintConfig;';

    it.each([
      [
        'the default export and its comment',
        `import { defineConfig } from 'oxlint';\n\n// oxlint-disable-next-line import/no-default-export\nexport default defineConfig({\n  rules: {}, // keep\n});\n`,
        `import type { OxlintConfig } from 'vite-plus/lint';\n\n// oxlint-disable-next-line import/no-default-export\nexport default {\n  rules: {}, // keep\n} satisfies OxlintConfig;\n`,
        TYPED,
      ],
      [
        'a variable',
        `import { defineConfig } from 'oxlint';\nconst config = defineConfig({ rules: {} },);\nexport default config;\n`,
        `import type { OxlintConfig } from 'vite-plus/lint';\nconst config = { rules: {} } satisfies OxlintConfig;\nexport default config;\n`,
        TYPED,
      ],
      [
        'a variable with a type',
        `import { defineConfig, type OxlintConfig } from 'oxlint';\nconst config: OxlintConfig = defineConfig({ rules: {} });\nexport { config as default };\n`,
        `import type { OxlintConfig } from 'vite-plus/lint';\nconst config: OxlintConfig = { rules: {} };\nexport { config as default };\n`,
        TYPED,
      ],
      [
        'a renamed helper',
        `import { defineConfig as define, type OxlintConfig } from "oxlint";\nconst rules: OxlintConfig['rules'] = {};\nexport default define({ rules })\n`,
        `import type { OxlintConfig } from "vite-plus/lint";\nconst rules: OxlintConfig['rules'] = {};\nexport default { rules } satisfies OxlintConfig\n`,
        TYPED,
      ],
      [
        'a type import on its own line',
        `import { defineConfig } from 'oxlint';\nimport type { OxlintConfig as Config } from 'oxlint';\nexport default defineConfig({} as Config);\n`,
        `import type { OxlintConfig as Config } from 'vite-plus/lint';\nexport default {} as Config;\n`,
        TYPED,
      ],
      [
        'comments in the import',
        `import {\n  defineConfig,\n  // The local copy misses a field.\n  type OxlintOverride,\n} from 'oxlint';\nconst tests: OxlintOverride = { files: [] };\nexport default defineConfig({ overrides: [tests] });\n`,
        `import type {\n  OxlintConfig,\n  // The local copy misses a field.\n  OxlintOverride,\n} from 'vite-plus/lint';\nconst tests: OxlintOverride = { files: [] };\nexport default { overrides: [tests] } satisfies OxlintConfig;\n`,
        TYPED,
      ],
      [
        'configs that spread a base',
        `import { defineConfig } from 'oxlint';\nexport const base = defineConfig({ overrides: [] });\nconst create = () => defineConfig({});\nexport default defineConfig({ extends: [create(), defineConfig({})], overrides: [...base.overrides] });\n`,
        `import type { OxlintConfig } from 'vite-plus/lint';\nexport const base = { overrides: [] } satisfies OxlintConfig;\nconst create = () => ({} satisfies OxlintConfig);\nexport default { extends: [create(), {} satisfies OxlintConfig], overrides: [...base.overrides] } satisfies OxlintConfig;\n`,
        TYPED,
      ],
      [
        'the schema of a JSON config',
        `import { defineConfig } from 'oxlint';\nexport default defineConfig({ $schema: './node_modules/oxlint/configuration_schema.json', rules: {} });\n`,
        `import type { OxlintConfig } from 'vite-plus/lint';\nexport default {  rules: {} } satisfies OxlintConfig;\n`,
        TYPED,
      ],
    ])('no longer needs oxlint for %s', (_name, source, expected, binding) => {
      write('vite.config.ts', VITE_CONFIG);
      write('oxlint.config.ts', source);

      expect(connectOxcConfigs([root], true)).toBe(true);

      expect(read('oxlint.config.ts')).toBe(expected);
      expect(read('vite.config.ts')).toContain(binding);
    });

    it.each([
      ['a plain object', `export default { rules: {} };\n`, UNTYPED],
      [
        'a readonly object',
        `const config = { rules: {} } as const;\nexport default config;\n`,
        UNTYPED,
      ],
      [
        'the helper of another package',
        `import { defineConfig } from '@acme/oxlint';\nexport default defineConfig({ rules: {} });\n`,
        UNTYPED,
      ],
      ['a preset', `export { default } from '@acme/oxlint-config';\n`, UNTYPED],
      [
        'a type from another file',
        `import type { LintConfig } from './types.ts';\nconst config: LintConfig = {};\nexport default config;\n`,
        TYPED,
      ],
      [
        'a helper call that migration cannot replace',
        `import { defineConfig } from 'oxlint';\nexport default defineConfig(/* team */ { rules: {} });\n`,
        TYPED,
      ],
    ])('stays the same for %s', (_name, source, binding) => {
      write('vite.config.ts', VITE_CONFIG);
      write('oxlint.config.ts', source);

      expect(connectOxcConfigs([root], true)).toBe(true);

      expect(read('oxlint.config.ts')).toBe(source);
      expect(read('vite.config.ts')).toContain(binding);
    });

    it('can be an Oxfmt module config next to a JavaScript Vite config', () => {
      write('vite.config.js', VITE_CONFIG);
      write(
        'oxfmt.config.mts',
        `import { defineConfig, format } from 'oxfmt';\nexport default defineConfig({ semi: !format });\n`,
      );

      expect(connectOxcConfigs([root], true)).toBe(true);

      expect(read('oxfmt.config.mts')).toBe(
        `import type { OxfmtConfig } from 'vite-plus/fmt';\nimport { format } from 'oxfmt';\nexport default { semi: !format } satisfies OxfmtConfig;\n`,
      );
      expect(read('vite.config.js')).toContain(`import oxfmtConfig from './oxfmt.config.mjs';`);
      expect(read('vite.config.js')).toContain('fmt: oxfmtConfig');
    });
  });

  it('gives untyped configs a type in a JavaScript Vite config', () => {
    write('vite.config.mjs', VITE_CONFIG);
    write('oxlint.config.ts', 'export default {};\n');
    write('oxfmt.config.ts', `export default { trailingComma: 'all' };\n`);

    connectOxcConfigs([root], true);

    const config = read('vite.config.mjs');
    expect(config).toContain(
      `const lintConfig = /** @type {import('vite-plus/lint').OxlintConfig} */ (oxlintConfig);`,
    );
    expect(config).toContain(
      `const fmtConfig = /** @type {import('vite-plus/fmt').OxfmtConfig} */ (oxfmtConfig);`,
    );
    expect(config).toContain('fmt: fmtConfig');
  });

  describe('that needs ES modules', () => {
    it('creates an ES module Vite config in a CommonJS package', () => {
      write('package.json', { name: 'app' });
      writePreset();

      connectOxcConfigs([root], true);

      expect(exists('vite.config.ts')).toBe(false);
      expect(read('vite.config.mts')).toContain(`import oxlintConfig from './oxlint.config.js';`);
      expect(read('vite.config.mts')).toContain('fmt: fmtConfig');
    });

    it('keeps an ES module Vite config for a Prettier migration', () => {
      write('package.json', { name: 'app' });
      writePreset();

      createEsmViteConfig(root, true);

      expect(read('vite.config.mts')).toBe(VITE_CONFIG);
    });

    it.each([
      ['an ES module package', `import rules from './rules.js';\nexport default rules;\n`],
      ['a local JavaScript file', `import base from './base.mjs';\nexport default base;\n`],
      ['import.meta.resolve', `export default { a: import.meta.resolve('preset') };\n`],
      ['a subpath import', `import base from '#base';\nexport default base;\n`],
      ['top-level await', `export default { a: await Promise.resolve(1) };\n`],
      ['top-level for await', `for await (const a of []) {}\nexport default {};\n`],
    ])('stays unconnected with a CommonJS Vite config: %s', (_, source) => {
      write('package.json', { name: 'app', imports: { '#base': './base.mjs' } });
      write('vite.config.ts', VITE_CONFIG);
      writePreset();
      write('oxlint.config.ts', source);
      const report = createMigrationReport();

      connectOxcConfigs([root], true, report);

      expect(read('oxlint.config.ts')).toBe(source);
      expect(read('vite.config.ts')).not.toContain('oxlint');
      expect(read('vite.config.ts')).toContain('fmt: fmtConfig');
      expect(report.warnings).toEqual([
        expect.stringMatching(/oxlint\.config\.ts.*ES module.*vite\.config\.mts/),
      ]);
    });

    // Vite gives an .mts file the namespace of the module in place of its default export.
    it.each([
      `import preset from 'preset';\nexport default preset;\n`,
      `import * as preset from 'preset';\nexport default preset.default;\n`,
      `export { default } from 'preset';\n`,
    ])('stays unconnected as an .mts file that needs the default of a package: %s', (source) => {
      write('package.json', { name: 'app' });
      write('vite.config.ts', VITE_CONFIG);
      write('node_modules/preset/package.json', { name: 'preset', main: 'index.js' });
      write('node_modules/preset/index.js', 'export default {};\n');
      write('oxlint.config.mts', source);
      write('oxfmt.config.mts', `import { a } from 'preset';\nexport default a;\n`);
      const report = createMigrationReport();

      connectOxcConfigs([root], true, report);

      expect(read('vite.config.ts')).not.toContain('oxlint');
      expect(read('vite.config.ts')).toContain('fmt: fmtConfig');
      expect(report.warnings).toEqual([expect.stringMatching(/oxlint\.config\.mts.*ES module/)]);
    });

    it.each([
      ['a module package', { type: 'module' }, 'vite.config.ts', ''],
      ['an .mts Vite config', {}, 'vite.config.mts', ''],
      ['an await in a function', {}, 'vite.config.ts', 'export const a = async () => await 1;\n'],
      ['a type import', {}, 'vite.config.ts', `import { type A } from 'preset';\n`],
      ['a type export', {}, 'vite.config.ts', `export { type A } from 'preset';\n`],
      ['a local type import', {}, 'vite.config.ts', `import type { A } from './rules.ts';\n`],
      ['a comment', {}, 'vite.config.ts', '// No import.meta.resolve\n'],
    ])('is connected with %s', (_, pkg, viteConfig, source) => {
      write('package.json', { name: 'app', ...pkg });
      write(viteConfig, VITE_CONFIG);
      writePreset();
      if (source) {
        write('oxlint.config.ts', `${source}export default {};\n`);
      }

      expect(connectOxcConfigs([root], true)).toBe(true);

      expect(read(viteConfig)).toContain('...lintConfig');
    });
  });

  it('turns on type checks only with type-aware rules', () => {
    write('vite.config.ts', VITE_CONFIG);
    write('oxlint.config.ts', 'export default { options: { typeAware: !!process.env.CI } };\n');

    connectOxcConfigs([root], true);

    expect(read('vite.config.ts')).toContain(
      'options: { typeAware: true, typeCheck: lintConfig.options?.typeAware !== false, ...lintConfig.options }',
    );
  });

  it('adds the config after a shared config that could replace it', () => {
    write(
      'vite.config.ts',
      `import { defineConfig } from 'vite-plus';\nimport base from '../vite.config.ts';\n\nexport default defineConfig({ ...base, base: '/a' });\n`,
    );
    write('oxfmt.config.ts', 'export default { semi: false };\n');

    connectOxcConfigs([root], true);

    expect(read('vite.config.ts')).toMatch(/\{\s*\.\.\.base,\s*fmt: fmtConfig,\s*base: '\/a'\s*\}/);
  });

  it('lists the config in the composite project of the Vite config', () => {
    write('package.json', { name: 'app' });
    write('vite.config.ts', VITE_CONFIG);
    write('oxlint.config.ts', `import rules from './lint/rules.ts';\nexport default { rules };\n`);
    write(
      'lint/rules.ts',
      `import type {} from './types.js';\nimport './a.json';\nimport './b.mjs';\nexport default {};\n`,
    );
    write('lint/a.json', {});
    write('lint/b.mjs', '');
    write('lint/types.ts', 'export type A = 1;\n');
    write('oxfmt.config.ts', 'export default {};\n');
    write('tsconfig.json', { include: ['src'], references: [{ path: './tsconfig.node.json' }] });
    write(
      'tsconfig.node.json',
      `{\n  // Vite\n  "compilerOptions": { "composite": true, "noEmit": true, "allowImportingTsExtensions": true },\n  "include": ["vite.config.*"]\n}\n`,
    );
    write('tsconfig.app.json', {
      compilerOptions: { composite: true },
      include: ['*.config.ts', './lint/'],
    });
    write('tsconfig.test.json', {
      compilerOptions: { allowImportingTsExtensions: true },
      include: ['vite.config.ts'],
    });
    const unchanged = ['tsconfig.json', 'tsconfig.app.json', 'tsconfig.test.json'].map(read);

    connectOxcConfigs([root], true);

    expect(read('tsconfig.node.json')).toMatch(
      /\/\/ Vite[\s\S]*"include": \[\s*"vite\.config\.\*",\s*"oxlint\.config\.ts",\s*"lint\/rules\.ts",\s*"lint\/types\.ts",\s*"lint\/a\.json",\s*"oxfmt\.config\.ts"\s*\]/,
    );
    expect(['tsconfig.json', 'tsconfig.app.json', 'tsconfig.test.json'].map(read)).toEqual(
      unchanged,
    );
  });

  describe('in a TypeScript project that lists only the Vite config', () => {
    const tsc = path.join(
      path.dirname(createRequire(import.meta.url).resolve('typescript/package.json')),
      'bin/tsc',
    );
    /** The error codes that `tsc` reports. */
    const compile = (project: string) => {
      const { status, stdout } = spawnSync(
        process.execPath,
        [tsc, '-p', path.join(root, project)],
        {
          encoding: 'utf8',
        },
      );
      const codes = stdout.match(/\bTS\d+/g) ?? [];
      return status === 0 ? codes : [`exit ${status}`, ...codes];
    };
    const NODE_PROJECT = 'packages/app/tsconfig.node.json';
    const writeProject = (
      options: object,
      { file = NODE_PROJECT, include = ['vite.config.ts'] } = {},
    ) =>
      write(file, {
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          target: 'ES2022',
          types: [],
          ...options,
        },
        include,
      });
    const DECLARATIONS = {
      composite: true,
      emitDeclarationOnly: true,
      allowImportingTsExtensions: true,
      outDir: 'build',
    };

    beforeEach(() => {
      writePackage('vite-plus', {
        index: 'export declare function defineConfig(config: object): object;\n',
        lint: 'export interface OxlintConfig {\n  extends?: Array<object>;\n  rules?: object;\n  jsPlugins?: Array<unknown>;\n  options?: { typeAware?: boolean };\n}\n',
      });
      writePackage('oxlint', {
        index: 'export declare function defineConfig<T extends object>(config: T): T;\n',
      });
      write('package.json', {
        name: 'root',
        private: true,
        type: 'module',
        devDependencies: { oxlint: '^1.0.0' },
      });
      write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
      write(
        'oxlint.config.ts',
        `import { defineConfig } from 'oxlint';\n\nexport default defineConfig({ rules: { 'no-console': 'error' } });\n`,
      );
      write('packages/app/package.json', {
        name: 'app',
        type: 'module',
        devDependencies: { oxlint: '^1.0.0' },
      });
      write('packages/app/vite.config.ts', VITE_CONFIG);
      write(
        'packages/app/oxlint.config.ts',
        `import { defineConfig } from 'oxlint';\nimport base from '../../oxlint.config.ts';\n\nexport default defineConfig({ extends: [base] });\n`,
      );
      write('packages/app/tsconfig.json', { files: [], references: [{ path: NODE_PROJECT }] });
    });

    it.each<[string, () => void, string]>([
      [
        'is outside the default root directory of its output',
        () => writeProject(DECLARATIONS),
        'TS6059: oxlint.config.ts is outside its root directory',
      ],
      [
        'is outside its root directory',
        () => writeProject({ ...DECLARATIONS, composite: false, declaration: true, rootDir: '.' }),
        'TS6059: oxlint.config.ts is outside its root directory',
      ],
      [
        'has a .ts extension',
        () => writeProject({ composite: true, noEmit: true }),
        "TS5097: it does not allow the import of '../../oxlint.config.ts'",
      ],
      [
        'has a .ts extension, and a base sets the options',
        () => {
          writeProject({ noEmit: true }, { file: 'tsconfig.base.json' });
          write(NODE_PROJECT, { extends: '../../tsconfig.base.json', files: ['vite.config.ts'] });
        },
        "TS5097: it does not allow the import of '../../oxlint.config.ts'",
      ],
      [
        'is not in the list of a base',
        () => {
          writeProject(
            { composite: true, noEmit: true, allowImportingTsExtensions: true },
            { file: 'tsconfig.base.json', include: ['${configDir}/vite.config.ts'] },
          );
          write(NODE_PROJECT, { extends: '../../tsconfig.base.json' });
        },
        'TS6307: migration cannot add packages/app/oxlint.config.ts to its files',
      ],
    ])('keeps a config when a file that it imports %s', (_name, setup, reason) => {
      setup();
      const unchanged = ['oxlint.config.ts', 'vite.config.ts', 'tsconfig.node.json'].map((file) =>
        read(`packages/app/${file}`),
      );
      expect(compile(NODE_PROJECT)).toEqual([]);

      const { warnings } = migrate(['packages/app']);

      expect(compile(NODE_PROJECT)).toEqual([]);
      expect(
        ['oxlint.config.ts', 'vite.config.ts', 'tsconfig.node.json'].map((file) =>
          read(`packages/app/${file}`),
        ),
      ).toEqual(unchanged);
      expect(manifest('packages/app').devDependencies).toHaveProperty('oxlint');
      expect(warnings).toEqual([expect.stringContaining('`vp lint` does not read')]);
      const [, message] = warnings[0].split(' would report ');
      expect(message.replace(`${displayRelative(fs.realpathSync(root))}/`, '')).toContain(reason);
    });

    it.each<[string, () => void]>([
      [
        'allows the import',
        () => writeProject({ composite: true, noEmit: true, allowImportingTsExtensions: true }),
      ],
      ['has a root directory above it', () => writeProject({ ...DECLARATIONS, rootDir: '../..' })],
      [
        'rewrites the extension',
        () => writeProject({ noEmit: true, rewriteRelativeImportExtensions: true }),
      ],
      [
        'lists the config of the package in the workspace root',
        () => {
          writeProject({ noEmit: true, allowImportingTsExtensions: true });
          writeProject(
            { composite: true, noEmit: true, allowImportingTsExtensions: true },
            { file: 'tsconfig.node.json', include: ['packages/*/vite.config.ts'] },
          );
        },
      ],
    ])('connects the config when the project %s', (_name, setup) => {
      setup();
      const projects = [NODE_PROJECT, 'tsconfig.node.json'].filter(exists);
      expect(projects.map(compile)).toEqual(projects.map(() => []));

      const { warnings } = migrate(['packages/app']);

      expect(projects.map(compile)).toEqual(projects.map(() => []));
      expect(read('packages/app/vite.config.ts')).toContain('./oxlint.config.js');
      expect(warnings).toEqual([]);
    });
  });

  it.each([
    ['', []],
    ['packages/web/', ['packages/web']],
  ])('ignores the TanStack route tree next to %soxfmt.config.ts', (dir, packages) => {
    write('package.json', { name: 'root' });
    write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
    write(`${dir}package.json`, {
      name: 'web',
      devDependencies: { '@tanstack/router-plugin': '^1.0.0', oxfmt: '^0.80.0' },
    });
    write(
      `${dir}oxfmt.config.ts`,
      `import { defineConfig } from 'oxfmt';\nexport default defineConfig({ ignorePatterns: ['dist'] });\n`,
    );

    migrate(packages);

    const config = read(`${dir}vite.config.ts`);
    expect(config).toContain(
      'fmt: { ...oxfmtConfig, ignorePatterns: ["src/routeTree.gen.ts", ...((oxfmtConfig as { ignorePatterns?: Array<string> }).ignorePatterns ?? [])] }',
    );

    // `vp migrate --full` adds the same path.
    const dependencies = new Map([[path.join(root, dir), new Set(['@tanstack/router-plugin'])]]);
    ignoreTanStackRouteTrees({ ...workspace(), rootDir: path.join(root, dir) }, dependencies, true);
    const [line] = config.match(/fmt: .*/) ?? [];
    expect(read(`${dir}vite.config.ts`)).toContain(line);
  });

  it('ignores the TanStack route tree of a workspace package', () => {
    write('package.json', { name: 'root', private: true });
    write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
    write('packages/web/package.json', {
      name: 'web',
      dependencies: { '@tanstack/react-start': '^1.0.0' },
    });
    write('oxlint.config.ts', 'export default {};\n');
    write(
      'oxfmt.config.ts',
      `import { defineConfig } from 'oxfmt';\nexport default defineConfig({});\n`,
    );

    migrate(['packages/web']);

    const config = read('vite.config.ts');
    const route = '"packages/web/src/routeTree.gen.ts"';
    expect(config).toContain(
      `fmt: { ...oxfmtConfig, ignorePatterns: [${route}, ...((oxfmtConfig as { ignorePatterns?: Array<string> }).ignorePatterns ?? [])] }`,
    );
    expect(config).toContain(
      `...lintConfig, ignorePatterns: [${route}, ...(lintConfig.ignorePatterns ?? [])]`,
    );

    // Later migrations and new apps keep one entry for each route.
    const dependencies = new Map([
      [path.join(root, 'packages/web'), new Set(['@tanstack/react-start'])],
    ]);
    ignoreTanStackRouteTrees(workspace(['packages/web']), dependencies, true);
    expect(read('vite.config.ts')).toBe(config);
  });

  it('updates commands that pass the config from another directory or in vite.config.ts', () => {
    write('package.json', {
      name: 'app',
      scripts: {
        cd: 'cd packages/lib && oxlint -c ../../oxlint.config.ts',
        glob: 'oxlint --ignore-pattern "src/(a|b)/**" -c \'oxlint.config.ts\'',
        env: 'oxlint -c $CONFIG_DIR/oxlint.config.ts',
        other: 'oxlint -c oxlint.deno.config.ts',
      },
    });
    write(
      'vite.config.ts',
      `import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({\n  staged: { '*.ts': 'vp lint --fix -c oxlint.config.ts' },\n  run: { tasks: { lint: { command: 'vp lint -c oxlint.config.ts' } } },\n});\n`,
    );
    write('oxlint.config.ts', 'export default {};\n');

    const report = migrate();

    expect(manifest().scripts).toEqual({
      cd: 'cd packages/lib && vp lint -c ../../vite.config.ts',
      glob: 'vp lint --ignore-pattern "src/(a|b)/**" -c \'vite.config.ts\'',
      env: 'vp lint -c $CONFIG_DIR/oxlint.config.ts',
      other: 'vp lint -c oxlint.deno.config.ts',
    });
    expect(read('vite.config.ts')).not.toContain('-c oxlint.config.ts');
    expect(read('vite.config.ts').match(/-c vite\.config\.ts/g)).toHaveLength(2);
    expect(report.warnings).toEqual([expect.stringMatching(/env.*oxlint\.config\.ts/)]);
  });

  it('names the files with a command that passes another Oxc config', () => {
    write('package.json', {
      name: 'app',
      peerDependencies: { oxlint: '^1.0.0' },
      scripts: { check: 'oxfmt --check && oxlint -c oxlint.config.ts' },
      'lint-staged': { '*.ts': 'vp lint --fix -c configs/oxlint.config.ts' },
    });
    write('configs/oxlint.config.ts', 'export default {};\n');

    const report = migrate();

    expect(manifest().scripts).toEqual({ check: 'vp fmt --check && oxlint -c oxlint.config.ts' });
    expect(read('vite.config.ts')).toContain('vp lint --fix -c configs/oxlint.config.ts');
    expect(report.warnings).toEqual([
      expect.stringMatching(/vite\.config\.ts.*oxlint\.config\.ts/),
    ]);
  });

  it('knows the type of a config that uses a namespace import', () => {
    write('vite.config.ts', VITE_CONFIG);
    write(
      'oxfmt.config.ts',
      `import * as oxfmt from 'oxfmt';\nexport default oxfmt.defineConfig({});\n`,
    );

    connectOxcConfigs([root], true);

    expect(read('vite.config.ts')).toContain('fmt: oxfmtConfig');
  });

  it('casts a config that TypeScript can read as CommonJS', () => {
    write('package.json', { name: 'app' });
    write('vite.config.mts', VITE_CONFIG);
    write('oxfmt.config.ts', 'export default {} satisfies object;\n');

    connectOxcConfigs([root], true);

    expect(read('vite.config.mts')).toContain(
      'const fmtConfig = oxfmtConfig as unknown as OxfmtConfig;',
    );
  });

  it('picks a free name for the import', () => {
    write(
      'vite.config.ts',
      `import { defineConfig } from 'vite-plus';\n\nconst oxfmtConfig = 1;\n\nexport default defineConfig({ define: { oxfmtConfig } });\n`,
    );
    write('oxfmt.config.ts', 'export default { semi: false };\n');

    connectOxcConfigs([root], true);

    expect(read('vite.config.ts')).toContain(`import _oxfmtConfig from './oxfmt.config.js';`);
    expect(read('vite.config.ts')).toContain('= _oxfmtConfig as unknown as OxfmtConfig;');
  });

  it.each([
    [
      'vite.config.ts already has the settings',
      `import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({ lint: { rules: { eqeqeq: 'error' } } });\n`,
      `import { defineConfig } from 'oxlint';\n\nexport default defineConfig({ rules: {} });\n`,
    ],
    [
      'migration cannot edit vite.config.ts',
      `import { createConfig } from './create-config.ts';\n\nexport default createConfig();\n`,
      `import { defineConfig } from 'oxlint';\n\nexport default defineConfig({ rules: {} });\n`,
    ],
    [
      'the config has no default export',
      VITE_CONFIG,
      `import { defineConfig } from 'oxlint';\n\nexport const strict = defineConfig({});\n`,
    ],
    [
      'vite.config.ts already has settings',
      `import { defineConfig } from 'vite-plus';\n\nexport default defineConfig(() => {\n  const config = { lint: { rules: { eqeqeq: 'error' as const } } };\n  return config;\n});\n`,
      `import { defineConfig } from 'oxlint';\n\nexport default defineConfig({ rules: {} });\n`,
    ],
  ])('leaves the config and its tool alone when %s', (_name, viteConfig, source) => {
    // Oxlint finds the config without `-c`.
    write('package.json', {
      name: 'app',
      scripts: { lint: 'oxlint src' },
      devDependencies: { oxlint: '^1.0.0' },
    });
    write('vite.config.ts', viteConfig);
    write('oxlint.config.ts', source);

    const report = migrate();

    expect(read('oxlint.config.ts')).toBe(source);
    expect(read('vite.config.ts')).not.toContain('oxlint.config');
    expect(read('vite.config.ts')).not.toContain('typeAware');
    expect(manifest().devDependencies).toHaveProperty('oxlint');
    expect(manifest().scripts).toEqual({ lint: 'oxlint src' });
    expect(report.warnings).toContainEqual(
      expect.stringMatching(/oxlint\.config\.ts.* each `oxlint` command and the dependency stay/),
    );
  });

  it.each([
    [
      'oxlint',
      'lint',
      "{ rules: { 'no-debugger': 'error' as const } }",
      "{ rules: { 'no-console': 'error' } }",
      ['input.ts'],
      'no-console',
    ],
    ['oxfmt', 'fmt', '{ semi: true }', '{ semi: false }', ['--check', 'input.ts'], 'input.ts'],
  ])(
    'keeps a script that selects %s.config.ts next to other settings',
    (tool, key, block, source, args, output) => {
      const viteConfig = `import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({ ${key}: ${block} });\n`;
      const configArgs = ['-c', `${tool}.config.ts`, ...args];
      const pkg = {
        name: 'app',
        type: 'module',
        scripts: { selected: [tool, ...configArgs].join(' '), plain: [tool, ...args].join(' ') },
        devDependencies: { [tool]: '^1.0.0', 'vite-plus': 'latest' },
      };
      write('package.json', pkg);
      write('vite.config.ts', viteConfig);
      write(`${tool}.config.ts`, `export default ${source};\n`);
      write('input.ts', 'console.log(1);\n');
      const migrateAgain = () => {
        connectOxcConfigs([root], true);
        const retained = collectRetainedImportDependencies(workspace(), undefined);
        finalizeCoreMigrationForExistingVitePlus(workspace(), true);
        return retained.bundled.get(root);
      };

      expect(migrateAgain()).toContain(tool);
      expect(manifest()).toMatchObject(pkg);
      expect(read('vite.config.ts')).toBe(viteConfig);

      // The kept script still applies the settings of the module.
      const packagePath = require.resolve(`${tool}/package.json`);
      const { VP_VERSION: _, ...env } = process.env;
      const { status, stdout } = spawnSync(
        process.execPath,
        [path.join(path.dirname(packagePath), 'bin', tool), ...configArgs],
        { cwd: root, encoding: 'utf8', env },
      );
      expect(stdout).toContain(output);
      expect(status).toBe(1);

      // The commands change after the user imports the file in the Vite config.
      write(
        'vite.config.ts',
        `import config from './${tool}.config.js';\n${viteConfig.replace(block, 'config')}`,
      );
      expect(migrateAgain()).toBeUndefined();
      expect(manifest().scripts).toEqual({
        selected: ['vp', key, '-c', 'vite.config.ts', ...args].join(' '),
        plain: ['vp', key, ...args].join(' '),
      });
    },
  );

  it('keeps a tool in the whole workspace if a lint-staged rule selects another config module', () => {
    const rules = { '*.ts': 'oxlint --fix -c configs/strict.ts' };
    write('package.json', {
      name: 'root',
      devDependencies: { oxlint: '^1.0.0', oxfmt: '^0.80.0' },
    });
    write('.lintstagedrc.json', rules);
    write('configs/strict.ts', 'export default {};\n');
    write('packages/a/package.json', { name: 'a', scripts: { lint: 'oxlint', fmt: 'oxfmt' } });

    const report = migrate(['packages/a']);

    expect(read('vite.config.ts')).toContain(`"${rules['*.ts']}"`);
    expect(manifest('packages/a').scripts).toEqual({ lint: 'oxlint', fmt: 'vp fmt' });
    expect(manifest().devDependencies).toHaveProperty('oxlint', '^1.0.0');
    expect(manifest().devDependencies).not.toHaveProperty('oxfmt');
    expect(report.warnings).toEqual([
      expect.stringMatching(/^Kept oxlint because a command selects .*configs\/strict\.ts\. /),
    ]);

    // The rule is now only in the Vite config, and a later run still keeps its tool.
    expect(exists('.lintstagedrc.json')).toBe(false);
    write('packages/a/package.json', { name: 'a' });
    const { bundled } = collectRetainedImportDependencies(workspace(['packages/a']), undefined);
    expect(bundled.get(root)).toContain('oxlint');
  });

  it.each([
    [
      'an imported type',
      'vite.config.ts',
      `import type { Config } from './types.js';\nconst config: Config = {};\nexport default config;\n`,
      false,
    ],
    [
      'the type of a value',
      'vite.config.ts',
      `const base = { server: {} };\nconst config: typeof base = { server: {} };\nexport default config;\n`,
      false,
    ],
    [
      'an upstream type',
      'vite.config.ts',
      `import type { UserConfig } from 'vite';\nconst config: UserConfig = {};\nexport default config;\n`,
      true,
    ],
    [
      'an upstream function',
      'vite.config.ts',
      `import { defineConfig } from 'vite';\nexport default defineConfig({});\n`,
      true,
    ],
    [
      'an upstream JSDoc type',
      'vite.config.cjs',
      `'use strict';\n/** @type {import('vite').UserConfig} */\nmodule.exports = {};\n`,
      true,
    ],
  ])('writes a config with %s that TypeScript accepts', (_, file, source, hasDefaults) => {
    write('package.json', { name: 'app', type: 'module' });
    write(file, source);
    write(
      'types.ts',
      `import type { UserConfig } from 'vite';\nexport type Config = Pick<UserConfig, 'server'>;\n`,
    );
    write('tsconfig.json', {
      compilerOptions: {
        module: 'nodenext',
        target: 'esnext',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
        checkJs: true,
      },
      files: [file],
    });

    injectLintTypeCheckDefaults(root, true);
    injectFmtDefaults(root, true);
    // The lint config can keep the upstream import in this file.
    rewriteAllImports(root, true, undefined, {
      importRuleConfig: DISABLED_IMPORT_RULE_CONFIG,
      projectPaths: [root],
    });
    addVitePlusTypes([root]);

    const config = read(file);
    expect(config.includes('fmt:')).toBe(hasDefaults);
    expect(config).toContain(source.split('\n')[0]);
    const cli = path.resolve(import.meta.dirname, '../../..');
    fs.mkdirSync(path.join(root, 'node_modules'));
    for (const [name, target] of [
      ['vite-plus', cli],
      ['vite', path.join(cli, '../core')],
    ]) {
      fs.symlinkSync(target, path.join(root, 'node_modules', name), 'junction');
    }
    const tsc = path.join(path.dirname(require.resolve('typescript/package.json')), 'bin/tsc');
    const { stdout } = spawnSync(process.execPath, [tsc, '-p', root], { encoding: 'utf8' });
    expect(stdout).toBe('');
  });

  it.each([
    [
      'no settings',
      `import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({});\n`,
    ],
    [
      'other settings',
      `import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({ lint: { rules: {} } });\n`,
    ],
    ['no file', undefined],
  ])('keeps the tool of a package in an upgrade when its Vite config has %s', (_, viteConfig) => {
    const source = `import { defineConfig } from 'oxlint';\n\nexport default defineConfig({ rules: {} });\n`;
    const scripts = { lint: 'oxlint src' };
    write('package.json', { name: 'root', scripts, devDependencies: { oxlint: '^1.0.0' } });
    write('packages/web/package.json', { name: 'web', scripts });
    write('packages/web/oxlint.config.ts', source);
    if (viteConfig) {
      write('packages/web/vite.config.ts', viteConfig);
    }
    const report = createMigrationReport();

    finalizeCoreMigrationForExistingVitePlus(workspace(['packages/web']), true, report);
    warnKeptOxcModules(workspace(['packages/web']), report, [root]);

    // `cd packages/web && oxlint` finds the config without `-c`.
    expect(manifest().scripts).toEqual(scripts);
    expect(manifest('packages/web').scripts).toEqual(scripts);
    expect(read('packages/web/oxlint.config.ts')).toBe(source);
    expect(report.warnings).toEqual([
      expect.stringMatching(/packages\/web\/oxlint\.config\.ts.* each `oxlint` command/),
    ]);
  });

  it.each([
    [
      'a named function',
      `export default function config() {\n  return { server: {} };\n}\n`,
      'vp lint src',
      [],
    ],
    [
      'a function declaration',
      `function config() {\n  return { server: {} };\n}\n\nexport default defineConfig(config);\n`,
      'vp lint src',
      [],
    ],
    [
      'another function',
      `export default createConfig({ server: {} });\n`,
      'oxlint src',
      ['Kept oxlint'],
    ],
  ])(
    'finishes after a manual import in the config of %s, or warns',
    (_, code, script, warnings) => {
      const head = `import { createConfig, defineConfig } from './shared.ts';\n`;
      write('package.json', {
        name: 'app',
        scripts: { lint: 'oxlint src' },
        devDependencies: { oxlint: '^1.0.0' },
      });
      write('vite.config.ts', head + code);
      write('oxlint.config.ts', 'export default { rules: {} };\n');
      expect(migrate().warnings.join('\n')).toContain('Import it there as the lint config.');

      write(
        'vite.config.ts',
        `import oxlintConfig from './oxlint.config.ts';\n${head}${code.replace('server: {}', 'lint: oxlintConfig')}`,
      );
      const report = createMigrationReport();
      finalizeCoreMigrationForExistingVitePlus(workspace(), true, report);
      warnKeptOxcModules(workspace(), report);

      expect(manifest().scripts).toEqual({ lint: script });
      expect(report.warnings.map((warning) => warning.split(' because ')[0])).toEqual(warnings);
    },
  );

  it('keeps the tool in the workspace when the root declares it as a runtime dependency', () => {
    write('package.json', { name: 'root', dependencies: { oxlint: '^1.0.0' } });
    write('packages/web/package.json', { name: 'web', scripts: { lint: 'oxlint src' } });
    write('oxlint.config.ts', 'export default { rules: {} };\n');
    write('vite.config.ts', 'export default {};\n');

    migrate(['packages/web']);

    expect(manifest('packages/web').scripts).toEqual({ lint: 'oxlint src' });
    expect(read('vite.config.ts')).not.toContain('oxlint.config');
  });

  it('connects the config to the outer defineConfig and keeps the ones inside it', () => {
    const test = `test: { projects: [defineConfig({ test: { name: 'a' } }), defineConfig({ test: { name: 'b' } })] }`;
    write('package.json', { name: 'app', devDependencies: { oxfmt: '^0.80.0' } });
    write(
      'vite.config.ts',
      `import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({ ${test} });\n`,
    );
    write(
      'oxfmt.config.ts',
      `import { defineConfig } from 'oxfmt';\n\nexport default defineConfig({ semi: false });\n`,
    );

    migrate();

    const config = read('vite.config.ts');
    expect(config).toContain(test);
    expect(config.match(/fmt: oxfmtConfig/g)).toHaveLength(1);
    expect(manifest().devDependencies).not.toHaveProperty('oxfmt');
  });

  it.each([
    [
      'a spread',
      'defineConfig(() => ({ ...shared }))',
      /\{\s*\.\.\.shared,\s*fmt: fmtConfig,\s*\}/,
    ],
    [
      'a function',
      'withPreset(defineConfig({}))',
      /withPreset\(defineConfig\(\{\s*fmt: fmtConfig,\s*\}\)\)/,
    ],
  ])('imports the config next to %s and warns', (_, exported, expected) => {
    write(
      'vite.config.ts',
      `import { shared, withPreset } from '@repo/preset';\nimport { defineConfig } from 'vite-plus';\n\nexport default ${exported};\n`,
    );
    write('oxfmt.config.ts', 'export default { semi: false };\n');
    const report = createMigrationReport();

    expect(connectOxcConfigs([root], true, report)).toBe(true);

    expect(read('vite.config.ts')).toMatch(expected);
    expect(report.warnings).toEqual([
      'Other code in vite.config.ts, such as a spread, can also set `fmt`. Check that `vp fmt` uses the settings of oxfmt.config.ts.',
    ]);
  });

  it('leaves the configs of a package that runs the tools itself', () => {
    const source = `import { defineConfig } from 'oxlint';\n\nexport default defineConfig({});\n`;
    write('package.json', { name: 'preset', dependencies: { oxlint: '^1.0.0' } });
    write('oxlint.config.ts', source);

    migrate();

    expect(read('oxlint.config.ts')).toBe(source);
    expect(manifest().dependencies).toEqual({ oxlint: '^1.0.0' });
  });

  it('keeps the rules that ESLint migration wrote next to the config', () => {
    write('package.json', { name: 'app', devDependencies: { oxlint: '^1.0.0' } });
    write('oxlint.config.ts', `export default { rules: { 'no-console': 'error' } };\n`);
    write('.oxlintrc.json', { rules: { eqeqeq: 'error' } });
    const report = createMigrationReport();
    report.eslintMigrated = true;

    rewriteStandaloneProject(root, workspace(), false, true, report);

    expect(read('vite.config.ts')).toContain('...lintConfig');
    expect(exists('.oxlintrc.json')).toBe(true);
    expect(report.warnings).toEqual([expect.stringContaining('.oxlintrc.json')]);
  });

  it('keeps ESLint when migration cannot edit vite.config.ts', async () => {
    write('package.json', {
      name: 'app',
      scripts: { lint: 'eslint .' },
      devDependencies: { eslint: '^9.0.0' },
    });
    const original = read('package.json');
    write('eslint.config.js', 'export default [];\n');
    write('vite.config.ts', "import config from './base.ts';\nexport default config;\n");
    const report = createMigrationReport();

    await expect(
      migrateEslintToOxlint(root, false, 'eslint.config.js', undefined, { silent: true, report }),
    ).resolves.toBe('skipped');

    expect(read('package.json')).toBe(original);
    expect(exists('eslint.config.js')).toBe(true);
    expect(exists('.oxlintrc.json')).toBe(false);
    expect(report.eslintMigrated).toBe(false);
    expect(report.warnings).toEqual([
      'Kept ESLint because vp migrate cannot add a lint config to vite.config.ts. Move the ESLint rules into it manually, then remove ESLint.',
    ]);
  });

  it('keeps an ESLint plugin that the config loads, but not ESLint', async () => {
    write('package.json', {
      name: 'app',
      devDependencies: {
        eslint: '^9.0.0',
        'eslint-plugin-a': '^1.0.0',
        'eslint-plugin-b': '^1.0.0',
      },
    });
    // Without an installed plugin, migration keeps ESLint as a possible peer.
    write('node_modules/eslint-plugin-a/package.json', {
      name: 'eslint-plugin-a',
      version: '1.0.0',
    });
    write(
      'oxlint.config.ts',
      `export default { plugins: ['eslint'], jsPlugins: ['eslint-plugin-a'] };\n`,
    );

    await migrateEslintToOxlint(root, false, undefined, undefined, { silent: true });

    expect(manifest().devDependencies).toEqual({ 'eslint-plugin-a': '^1.0.0' });
  });

  it('replaces the default blocks of an earlier migration', () => {
    write('package.json', { name: 'app', devDependencies: { 'vite-plus': '^1.0.0' } });
    write('vite.config.ts', VITE_CONFIG);
    injectLintTypeCheckDefaults(root, true);
    injectFmtDefaults(root, true, undefined, new Set(['@tanstack/react-start']));
    write('oxlint.config.ts', `export default { rules: { 'no-console': 'error' } };\n`);
    write('oxfmt.config.ts', 'export default { semi: false };\n');
    expect(hasStandaloneOxcConfigs(workspace())).toBe(true);

    expect(connectOxcConfigs([root], true)).toBe(true);

    expect(read('vite.config.ts')).toContain('...lintConfig');
    expect(read('vite.config.ts').match(/\blint:/g)).toHaveLength(1);
    expect(read('vite.config.ts').match(/\bfmt:/g)).toHaveLength(1);
    expect(read('vite.config.ts')).toContain(
      `ignorePatterns: ["src/routeTree.gen.ts", ...(fmtConfig.ignorePatterns ?? [])]`,
    );
    expect(hasStandaloneOxcConfigs(workspace(), { includeConflicts: true })).toBe(false);

    const connected = read('vite.config.ts');
    expect(connectOxcConfigs([root], true)).toBe(false);
    expect(read('vite.config.ts')).toBe(connected);
  });

  it('accepts a config that the user added to vite.config.ts', () => {
    write('package.json', { name: 'app', devDependencies: { 'vite-plus': '^1.0.0' } });
    write(
      'vite.config.ts',
      `import type { UserConfig } from 'vite-plus';\nimport oxlintConfig from './oxlint.config.ts';\n\nconst config: UserConfig = { lint: oxlintConfig };\nexport default config;\n`,
    );
    write('oxlint.config.ts', 'export default {};\n');

    expect(hasStandaloneOxcConfigs(workspace(), { includeConflicts: true })).toBe(false);
    expect(connectOxcConfigs([root], true, createMigrationReport())).toBe(false);
  });

  it('finds directories with two configs for one tool', () => {
    write('oxlint.config.ts', 'export default {};\n');
    write('.oxlintrc.json', {});
    write('packages/app/.oxfmtrc.json', {});
    write('packages/app/.oxfmtrc.jsonc', '{}');
    write('packages/lib/oxlint.config.ts', 'export default {};\n');
    write('packages/lib/.oxfmtrc.json', {});
    write('packages/tool/package.json', { name: 'tool', dependencies: { oxlint: '^1.0.0' } });
    write('packages/tool/oxlint.config.ts', 'export default {};\n');
    write('packages/tool/oxlint.config.mts', 'export default {};\n');
    const projects = ['.', 'packages/app', 'packages/lib', 'packages/tool'];

    expect(findOxcConfigConflicts(projects.map((dir) => path.join(root, dir)))).toEqual([
      { projectPath: root, files: ['.oxlintrc.json', 'oxlint.config.ts'] },
      { projectPath: path.join(root, 'packages/app'), files: ['.oxfmtrc.json', '.oxfmtrc.jsonc'] },
    ]);

    // A connected config no longer competes with a JSON config that waits for a manual merge.
    connectOxcConfigs([root], true);
    expect(findOxcConfigConflicts([root])).toEqual([]);
  });
});

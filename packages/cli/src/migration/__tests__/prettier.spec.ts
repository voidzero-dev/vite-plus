import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  log: {
    info: vi.fn<typeof promptLog.info>(),
    success: vi.fn<typeof promptLog.success>(),
    warn: vi.fn<typeof promptLog.warn>(),
  },
}));
vi.mock(import('../../utils/command.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  runCommandSilently: vi.fn<typeof runCommandSilently>(),
}));

import { readLiteralConfig } from '../../../binding/index.js';
import { runCommandSilently } from '../../utils/command.ts';
import { readJsonFile } from '../../utils/json.ts';
import { PRETTIER_PACKAGE_JSON_CONFIG } from '../detector.ts';
import { migrateEslintToOxlint } from '../migrator/eslint.ts';
import { detectPrettierProject, migratePrettierToOxfmt } from '../migrator/prettier.ts';
import { createMigrationReport } from '../report.ts';

const mockRunCommandSilently = vi.mocked(runCommandSilently);

const newlyFormattedNote = (globs: string) =>
  `  - Oxfmt also formats ${globs} by default, add them to "ignorePatterns" to skip`;

describe('Prettier migration', () => {
  let projectPath: string;
  const packageJson = {
    name: 'fixture',
    scripts: { format: 'prettier --write .' },
    devDependencies: { prettier: '^3.0.0', 'prettier-plugin-tailwindcss': '^0.7.0' },
    'lint-staged': { '*.ts': 'prettier --write' },
  };

  beforeEach(() => {
    vi.stubEnv('VP_CLI_BIN', undefined);
    vi.mocked(promptLog.success).mockClear();
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-prettier-'));
    fs.writeFileSync(path.join(projectPath, 'package.json'), JSON.stringify(packageJson));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(projectPath, { recursive: true, force: true });
    mockRunCommandSilently.mockReset();
  });

  it('detects .prettierrc.json5 as the Prettier config', () => {
    fs.writeFileSync(path.join(projectPath, '.prettierrc.json5'), '{ semi: false }\n');

    expect(detectPrettierProject(projectPath)).toEqual({
      hasDependency: true,
      configFile: '.prettierrc.json5',
    });
  });

  it('does not detect .prettierrc.jsonc, which Prettier does not load', () => {
    fs.writeFileSync(path.join(projectPath, '.prettierrc.jsonc'), '{ "semi": false }\n');

    expect(detectPrettierProject(projectPath).configFile).toBeUndefined();
  });

  it.each([
    ['.prettierrc.yml', 'semi: false\n', 'YAML, JSON5 and TOML formats are not supported.'],
    ['.prettierrc.yaml', 'semi: false\n', 'YAML, JSON5 and TOML formats are not supported.'],
    ['.prettierrc.toml', 'semi = false\n', 'YAML, JSON5 and TOML formats are not supported.'],
    ['.prettierrc.json5', '{ semi: false }\n', 'YAML, JSON5 and TOML formats are not supported.'],
    ['.prettierrc', 'semi: false\n', 'Only JSON format is supported for `.prettierrc`.'],
  ])('keeps Prettier when Oxfmt cannot load %s', async (configFile, config, diagnostic) => {
    fs.writeFileSync(path.join(projectPath, configFile), config);
    mockRunCommandSilently.mockResolvedValue({
      exitCode: 1,
      stdout: Buffer.alloc(0),
      stderr: Buffer.from(`Failed to load Prettier config at: ${configFile}\n${diagnostic}`),
    });
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(projectPath, false, configFile, undefined, { silent: true, report }),
    ).resolves.toBe('skipped');

    expect(mockRunCommandSilently).toHaveBeenCalledWith(
      expect.objectContaining({
        args: [expect.any(String), 'fmt', '--migrate=prettier'],
        cwd: projectPath,
      }),
    );
    expect(fs.readFileSync(path.join(projectPath, configFile), 'utf8')).toBe(config);
    expect(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8')).toBe(
      JSON.stringify(packageJson),
    );
    expect(fs.existsSync(path.join(projectPath, '.oxfmtrc.json'))).toBe(false);
    expect(report.prettierMigrated).toBe(false);
    expect(report.removedConfigCount).toBe(0);
  });

  function writeProjectFile(file: string, content: string | object) {
    const filePath = path.join(projectPath, file);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, typeof content === 'string' ? content : JSON.stringify(content));
  }

  function readDevDependencies(dir = '.') {
    const pkg = readJsonFile(path.join(projectPath, dir, 'package.json'));
    return Object.keys(pkg.devDependencies ?? {});
  }

  it.each([
    ['scripts/format.ts', "import { format } from 'prettier';"],
    ['scripts/format.ts', "import type { Options } from 'prettier';"],
    ['scripts/format.mjs', "const prettier = await import(/* @vite-ignore */ 'prettier');"],
    ['scripts/format.cjs', "const { format } = require('prettier');"],
    ['src/Code.vue', "<script>\nimport { format } from 'prettier/standalone';\n</script>"],
  ])('keeps the prettier dependency for %s with %s', async (file, source) => {
    writeProjectFile(file, source);
    const report = createMigrationReport();

    await migratePrettierToOxfmt(projectPath, false, undefined, undefined, {
      silent: true,
      report,
    });

    expect(readDevDependencies()).toEqual(['prettier']);
    expect(report.warnings).toEqual([
      expect.stringMatching(
        new RegExp(`^Kept devDependencies in .*package\\.json .*: prettier \\(.*${file}\\)\\.`),
      ),
    ]);
  });

  it('removes prettier when only its config or ignored files import it', async () => {
    writeProjectFile('prettier.config.mjs', "/** @type {import('prettier').Config} */");
    writeProjectFile('.gitignore', 'dist\n');
    writeProjectFile('dist/format.js', "import 'prettier';");
    writeProjectFile('src/index.ts', "import './prettier';\nimport 'prettier-linter-helpers';");
    const report = createMigrationReport();

    await migratePrettierToOxfmt(projectPath, false, undefined, undefined, {
      silent: true,
      report,
    });

    expect(readDevDependencies()).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('removes the packages that only support Prettier', async () => {
    const removed = [
      '@acme/prettier-config',
      '@acme/prettier-config-base',
      '@mdsvex/prettier-plugin',
      '@prettier/plugin-xml',
      '@prettier/sync',
      '@trivago/prettier-plugin-sort-imports',
      '@types/prettier',
      'prettier',
      'prettier-config-standard',
      'prettier-plugin-tailwindcss',
    ];
    const kept = [
      '@prettierx/core',
      '@types/node',
      'eslint-config-prettier',
      'prettier-eslint',
      'prettierx',
      'pretty-quick',
      'stylelint-prettier',
    ];
    const dependencies = { '@acme/prettier-plugin-runtime': '^1.0.0' };
    writeProjectFile('package.json', {
      devDependencies: Object.fromEntries([...removed, ...kept].map((name) => [name, '^1.0.0'])),
      dependencies,
    });
    const report = createMigrationReport();

    await migratePrettierToOxfmt(projectPath, false, undefined, undefined, {
      silent: true,
      report,
    });

    expect(readDevDependencies()).toEqual(kept);
    expect(readJsonFile(path.join(projectPath, 'package.json')).dependencies).toEqual(dependencies);
    expect(report.warnings).toEqual([]);
  });

  const formats = "import { format } from 'prettier';\n";
  it.each<[string, Record<string, string>, Array<string>?]>([
    [
      'its own code',
      { 'generate.mjs': `${formats}format('', { plugins: ['@acme/prettier-plugin-used'] });` },
    ],
    ['a subpath', { 'generate.mjs': `${formats}add('@acme/prettier-plugin-used/entry');` }],
    [
      'another module',
      {
        'generate.mjs': formats,
        'options.mjs': "export const plugins = ['@acme/prettier-plugin-used'];",
      },
    ],
    [
      'a JSON file',
      { 'generate.mjs': formats, 'options.json': '{ "plugins": ["@acme/prettier-plugin-used"] }' },
    ],
    [
      'an array in another module',
      {
        'generate.mjs': `${formats}import list from './list.js';`,
        'list.ts': "export { default } from '../../shared/list';",
        '../../shared/list.mjs': "export default ['@acme/prettier-plugin-used'];",
      },
    ],
    [
      'an array in a JSON file',
      {
        'generate.mjs': `${formats}// Don't cache.\nreadFileSync(new URL('list.json', url));`,
        'list.json': '["@acme/prettier-plugin-used"]',
      },
    ],
    [
      'a shared config',
      { 'generate.mjs': `${formats}import config from '@acme/prettier-config';` },
      ['@acme/prettier-config', '@acme/prettier-plugin-unused', '@acme/prettier-plugin-used'],
    ],
    [
      'node_modules',
      {
        'generate.mjs': formats,
        'node_modules/prettier/package.json': '{ "name": "prettier", "version": "2.8.8" }',
      },
      ['@acme/prettier-config', '@acme/prettier-plugin-unused', '@acme/prettier-plugin-used'],
    ],
    [
      'a caller of the script',
      {
        'generate.mjs': formats,
        'cli.mjs': "import run from './generate.mjs';\nrun(['@acme/prettier-plugin-used']);",
      },
    ],
  ])('keeps a plugin that a script passes to Prettier from %s', async (_, files, all) => {
    const kept = all ?? ['@acme/prettier-plugin-used'];
    const devDependencies = {
      '@acme/prettier-config': '^1.0.0',
      '@acme/prettier-plugin-unused': '^1.0.0',
      '@acme/prettier-plugin-used': '^1.0.0',
      prettier: '^3.0.0',
    };
    writeProjectFile('package.json', { devDependencies });
    writeProjectFile('packages/app/package.json', { devDependencies });
    writeProjectFile('packages/unused/package.json', { devDependencies });
    for (const [file, content] of Object.entries(files)) {
      writeProjectFile(`packages/app/${file}`, content);
    }
    writeProjectFile('src/names.ts', "export const names = ['@acme/prettier-plugin-unused'];");
    writeProjectFile('package-lock.json', { plugins: {}, packages: devDependencies });
    for (const file of ['pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
      writeProjectFile(file, "plugins: {}\ncatalog:\n  '@acme/prettier-plugin-unused': ^1.0.0\n");
    }
    const packages = ['app', 'unused'].map((name) => ({ name, path: `packages/${name}` }));

    await migratePrettierToOxfmt(projectPath, false, undefined, packages, {
      silent: true,
      report: createMigrationReport(),
    });

    expect(readDevDependencies()).toEqual(kept);
    expect(readDevDependencies('packages/app')).toEqual([...kept, 'prettier']);
    expect(readDevDependencies('packages/unused')).toEqual([]);
  });

  it.each([
    ['package.json', { prettier: '@acme/prettier-config' }],
    ['.prettierrc', '@acme/prettier-config'],
    ['.prettierrc.yaml', "'@acme/prettier-config' # project config\n"],
    ['.prettierrc.json5', "// project config\n'@acme/prettier-config'\n"],
    ['.prettierrc.json', '"@acme/prettier-config"'],
    ['prettier.config.mjs', "import base from './base.mjs';\nexport default base;"],
    ['.prettierrc', '# project config\nplugins:\n  - prettier-plugin-example\n'],
    ['.prettierrc.toml', 'plugins = ["prettier-plugin-example"]\n'],
    ['.prettierrc.json5', "{ plugins: ['prettier-plugin-example'], }"],
    ['package.json', { prettier: { plugins: ['prettier-plugin-example'] } }],
  ])('keeps the packages that a workspace %s can load for code', async (file, config) => {
    const devDependencies = {
      '@acme/prettier-config': '^1.0.0',
      prettier: '^3.0.0',
      'prettier-plugin-example': '^1.0.0',
    };
    writeProjectFile('.prettierrc.json', {});
    writeProjectFile('packages/app/package.json', { devDependencies });
    writeProjectFile(
      `packages/app/${file}`,
      typeof config === 'string' ? config : { ...config, devDependencies },
    );
    writeProjectFile('packages/app/generate.mjs', "import { resolveConfig } from 'prettier';");
    const isPluginList = JSON.stringify(config).includes('prettier-plugin-example');

    await migratePrettierToOxfmt(
      projectPath,
      false,
      undefined,
      [{ name: 'app', path: 'packages/app' }],
      { silent: true, report: createMigrationReport() },
    );

    expect(readDevDependencies('packages/app')).toEqual(
      Object.keys(devDependencies).filter((name) => !isPluginList || !name.startsWith('@acme/')),
    );
  });

  it('removes the packages of a workspace config that no code reads', async () => {
    const devDependencies = { '@acme/prettier-plugin': '^1.0.0', prettier: '^3.0.0' };
    writeProjectFile('package.json', {});
    writeProjectFile('packages/app/package.json', { devDependencies });
    writeProjectFile('packages/app/.prettierrc', { plugins: ['@acme/prettier-plugin'] });
    writeProjectFile('packages/app/generate.mjs', "import { format } from 'prettier';");

    await migratePrettierToOxfmt(
      projectPath,
      false,
      undefined,
      [{ name: 'app', path: 'packages/app' }],
      { silent: true, report: createMigrationReport() },
    );

    expect(readDevDependencies('packages/app')).toEqual(['prettier']);
  });

  it('ignores invalid scripts and commands', async () => {
    const manifest = { scripts: { build: 1 }, devDependencies: { prettier: '^3.0.0' } };
    writeProjectFile('package.json', { ...manifest, name: 1, bin: null });
    writeProjectFile('packages/app/package.json', { ...manifest, bin: { app: false } });
    writeProjectFile('packages/docs/package.json', { ...manifest, scripts: null });
    writeProjectFile('generate.mjs', "import { format } from 'prettier';");
    const packages = ['app', 'docs'].map((name) => ({ name, path: `packages/${name}` }));

    await migratePrettierToOxfmt(projectPath, false, undefined, packages, {
      silent: true,
      report: createMigrationReport(),
    });

    expect(readDevDependencies()).toEqual(['prettier']);
    expect(readDevDependencies('packages/app')).toEqual([]);
  });

  describe('with a shared config in package.json', () => {
    const shared = '@acme/prettier-config';

    function installSharedConfig(dir: string) {
      const target = `${dir}/node_modules/${shared}`;
      writeProjectFile(`${target}/package.json`, { name: shared, main: 'index.json' });
      writeProjectFile(`${target}/index.json`, {});
      writeProjectFile(`${target}/react.json`, {});
    }

    async function migrateSharedConfig(rootConfig: string, config = rootConfig) {
      const devDependencies = { [shared]: '^1.0.0', prettier: '^3.0.0' };
      writeProjectFile('package.json', { prettier: rootConfig, devDependencies });
      writeProjectFile('packages/app/package.json', { prettier: config, devDependencies });
      mockRunCommandSilently.mockResolvedValue({
        exitCode: 0,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
      });
      const report = createMigrationReport();
      await migratePrettierToOxfmt(
        projectPath,
        false,
        PRETTIER_PACKAGE_JSON_CONFIG,
        [{ name: 'app', path: 'packages/app' }],
        { silent: true, report },
      );
      expect(readJsonFile(path.join(projectPath, 'package.json')).prettier).toBeUndefined();
      return {
        config: readJsonFile(path.join(projectPath, 'packages/app/package.json')).prettier,
        devDependencies: readDevDependencies('packages/app'),
        warnings: report.warnings,
      };
    }

    it('removes the copy of a workspace package', async () => {
      installSharedConfig('.');

      expect(await migrateSharedConfig(shared)).toEqual({
        config: undefined,
        devDependencies: [],
        warnings: [],
      });
    });

    const reader = "import { format, resolveConfig } from 'prettier';";
    it.each([
      [
        'a script of the package',
        {
          'packages/app/scripts/generate.mjs': `${reader}
            import { version } from '../package.json';
            glob('./*.ts').map((name) => write(\`../src/\${name}\`, '/* Generated */'));`,
        },
        ['app'],
      ],
      [
        "Prettier's own command",
        { 'packages/app/generate.mjs': "fork(require.resolve('prettier/bin/prettier.cjs'));" },
        ['app'],
      ],
      [
        'a module that gets Prettier from a script',
        {
          'packages/app/generate.mjs': "import 'prettier';\nimport './load.mjs';",
          'packages/app/load.mjs': 'export default (prettier) => prettier.getFileInfo(file);',
        },
        ['app'],
      ],
      [
        'a script that imports the reader',
        {
          'packages/tools/format.ts': reader,
          'packages/app/generate.mjs': "import '../tools/format.js';",
        },
        ['app', 'tools'],
      ],
      [
        'a script that imports the reader through an alias',
        {
          'packages/tools/format.ts': reader,
          'packages/app/generate.ts': "import '~tools/format';",
          'packages/app/tsconfig.json':
            '{ "compilerOptions": { "paths": { "~tools/*": ["../tools/*"] } } }',
        },
        ['app', 'tools'],
      ],
      [
        'a script that imports a package before its build',
        {
          'packages/tools/src/format.ts': reader,
          'packages/app/generate.mjs': "import '@acme/generate-code/format';",
        },
        ['app', 'tools'],
      ],
      [
        'a script that names the reader from its package',
        {
          'packages/tools/format.ts': reader,
          'packages/app/scripts/generate.mjs': "fork('../tools/format.ts');",
        },
        ['app', 'tools'],
      ],
      [
        'a script that runs the reader by its path',
        { 'packages/tools/run.mjs': reader },
        ['app', 'tools'],
      ],
      [
        'a script that runs the reader by its command',
        { 'packages/tools/cli.mjs': reader },
        ['docs', 'tools'],
      ],
      [
        'a script that formats files of the package',
        { 'packages/tools/client.mjs': `${reader}\nconst out = '../app/src/client.ts';` },
        ['app', 'tools'],
      ],
      [
        'a script that formats files of all packages',
        { 'packages/tools/all.mjs': `${reader}\nconst files = glob('packages/*/src/api.ts');` },
        ['app', 'docs', 'tools'],
      ],
      ['a script of the root', { 'scripts/all.mjs': reader }, ['app', 'docs', 'tools']],
      [
        'a script that the root runs',
        { 'packages/tools/release.ts': reader },
        ['app', 'docs', 'tools'],
      ],
      [
        'no script',
        {
          'scripts/all.mjs': "import { format } from 'prettier';",
          'packages/app/generate.mjs': "import 'prettier';\nimport './package.json';",
          'packages/app/dev.mjs': "import { resolveConfig } from 'vite';",
        },
        [],
      ],
    ])('keeps a copy that is read by %s', async (_, files, expected) => {
      installSharedConfig('.');
      const devDependencies = { [shared]: '^1.0.0', prettier: '^3.0.0' };
      const manifest = { prettier: shared, devDependencies };
      writeProjectFile('package.json', {
        ...manifest,
        scripts: { release: 'tsx packages/tools/release' },
      });
      writeProjectFile('packages/app/package.json', {
        ...manifest,
        scripts: { generate: 'FORCE=1 node "../tools/run.mjs" --all' },
      });
      writeProjectFile('packages/docs/package.json', {
        ...manifest,
        scripts: { generate: 'generate-code && echo done' },
      });
      writeProjectFile('packages/tools/package.json', {
        ...manifest,
        name: '@acme/generate-code',
        bin: './cli.mjs',
      });
      writeProjectFile('packages/tools/cli.mjs', '');
      for (const [file, content] of Object.entries(files)) {
        writeProjectFile(file, content);
      }
      mockRunCommandSilently.mockResolvedValue({
        exitCode: 0,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
      });
      const packages = ['app', 'docs', 'tools'].map((name) => ({ name, path: `packages/${name}` }));

      await migratePrettierToOxfmt(projectPath, false, PRETTIER_PACKAGE_JSON_CONFIG, packages, {
        silent: true,
        report: createMigrationReport(),
      });

      const kept = packages.filter((pkg) => {
        const { prettier } = readJsonFile(path.join(projectPath, pkg.path, 'package.json'));
        expect(readDevDependencies(pkg.path).includes(shared)).toBe(prettier === shared);
        return prettier === shared;
      });
      expect(kept.map(({ name }) => name)).toEqual(expected);
    });

    it('keeps another config of a workspace package', async () => {
      installSharedConfig('.');

      expect(await migrateSharedConfig(shared, `${shared}/react`)).toEqual({
        config: `${shared}/react`,
        devDependencies: [shared],
        warnings: [
          expect.stringContaining(
            `Kept the Prettier config ${shared}/react of packages/app/package.json.`,
          ),
        ],
      });
    });

    it('keeps another version of the root config', async () => {
      installSharedConfig('.');
      installSharedConfig('packages/app');

      expect(await migrateSharedConfig(shared)).toEqual({
        config: shared,
        devDependencies: [shared],
        warnings: [
          expect.stringContaining(
            `Kept the Prettier config ${shared} of packages/app/package.json.`,
          ),
        ],
      });
    });

    it('keeps the path of the root config when it loads another file', async () => {
      writeProjectFile('options.json', { semi: false });
      writeProjectFile('packages/app/options.json', { singleQuote: true });

      expect(await migrateSharedConfig('./options.json')).toEqual({
        config: './options.json',
        devDependencies: [],
        warnings: [
          expect.stringContaining(
            `Kept the Prettier config ./options.json of packages/app/package.json.`,
          ),
        ],
      });
    });
  });

  it('keeps shared config references while Prettier stays', async () => {
    writeProjectFile('node_modules/@acme/prettier-config/index.js', '');
    const manifest = {
      prettier: '@acme/prettier-config',
      scripts: { schema: 'prettier schema.json > dist/schema.json' },
      devDependencies: { '@acme/prettier-config': 'workspace:*', prettier: '^3.0.0' },
    };
    writeProjectFile('package.json', manifest);
    writeProjectFile('packages/app/package.json', manifest);

    mockRunCommandSilently.mockResolvedValue({
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    });
    await migratePrettierToOxfmt(
      projectPath,
      false,
      PRETTIER_PACKAGE_JSON_CONFIG,
      [{ name: 'app', path: 'packages/app' }],
      { silent: true, report: createMigrationReport() },
    );

    expect(readJsonFile(path.join(projectPath, 'packages/app/package.json'))).toEqual(manifest);
  });

  it('keeps only the workspace dependency that supplies an import', async () => {
    const devDependencies = { prettier: '^3.0.0' };
    writeProjectFile('packages/app/package.json', { name: 'app' });
    writeProjectFile('packages/app/format.js', "import 'prettier';");
    writeProjectFile('packages/own/package.json', { name: 'own', devDependencies });
    writeProjectFile('packages/own/format.js', "import 'prettier';");
    writeProjectFile('packages/unused/package.json', { name: 'unused', devDependencies });
    const example = { 'prettier-plugin-example': '^1.0.0' };
    writeProjectFile('package.json', { devDependencies: { ...devDependencies, ...example } });
    writeProjectFile('examples/own/package.json', { name: 'example', devDependencies: example });
    writeProjectFile('examples/own/format.js', "import 'prettier-plugin-example';");
    const packages = ['app', 'own', 'unused'].map((name) => ({ name, path: `packages/${name}` }));
    const report = createMigrationReport();

    await migratePrettierToOxfmt(projectPath, false, undefined, packages, {
      silent: true,
      report,
    });

    expect(readDevDependencies()).toEqual(['prettier']);
    expect(readDevDependencies('packages/own')).toEqual(['prettier']);
    expect(readDevDependencies('packages/unused')).toEqual([]);
    expect(report.warnings).toHaveLength(2);
  });

  it('keeps a hoisted dependency that only another workspace package declares', async () => {
    writeProjectFile('package.json', { name: 'root' });
    writeProjectFile('scripts/format.js', "import 'prettier';");
    writeProjectFile('packages/app/package.json', {
      name: 'app',
      devDependencies: { prettier: '^3.0.0' },
    });

    await migratePrettierToOxfmt(
      projectPath,
      false,
      undefined,
      [{ name: 'app', path: 'packages/app' }],
      { silent: true, report: createMigrationReport() },
    );

    expect(readDevDependencies('packages/app')).toEqual(['prettier']);
  });

  it('keeps Prettier when an Oxfmt config already exists', async () => {
    const config = '{ semi: false }\n';
    const oxfmtConfig = '{}\n';
    fs.writeFileSync(path.join(projectPath, '.prettierrc.json5'), config);
    fs.writeFileSync(path.join(projectPath, '.oxfmtrc.json'), oxfmtConfig);
    mockRunCommandSilently.mockResolvedValue({
      exitCode: 1,
      stdout: Buffer.alloc(0),
      stderr: Buffer.from('Oxfmt config file already exists.\nRemove it and re-run.'),
    });
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json5', undefined, {
        silent: true,
        report,
      }),
    ).resolves.toBe('skipped');

    expect(fs.readFileSync(path.join(projectPath, '.prettierrc.json5'), 'utf8')).toBe(config);
    expect(fs.readFileSync(path.join(projectPath, '.oxfmtrc.json'), 'utf8')).toBe(oxfmtConfig);
    expect(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8')).toBe(
      JSON.stringify(packageJson),
    );
    expect(report.prettierMigrated).toBe(false);
    expect(report.removedConfigCount).toBe(0);
  });

  it('keeps Prettier when its options cannot be added to the Vite config', async () => {
    const config = '{"semi":false}';
    fs.writeFileSync(path.join(projectPath, '.prettierrc.json'), config);
    mockRunCommandSilently.mockImplementation(() => {
      fs.writeFileSync(path.join(projectPath, '.oxfmtrc.json'), config);
      return Promise.resolve({
        exitCode: 1,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from('Error: Failed to merge .oxfmtrc.json into vite.config.ts'),
      });
    });
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
        silent: true,
        report,
      }),
    ).resolves.toBe('skipped');

    expect(fs.readFileSync(path.join(projectPath, '.prettierrc.json'), 'utf8')).toBe(config);
    expect(fs.readFileSync(path.join(projectPath, '.oxfmtrc.json'), 'utf8')).toBe(config);
    expect(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8')).toBe(
      JSON.stringify(packageJson),
    );
    expect(report.prettierMigrated).toBe(false);
  });

  it('still fails on other Oxfmt errors and keeps Prettier', async () => {
    const config = '{ invalid json }';
    fs.writeFileSync(path.join(projectPath, '.prettierrc.json'), config);
    mockRunCommandSilently.mockResolvedValue({
      exitCode: 1,
      stdout: Buffer.alloc(0),
      stderr: Buffer.from('Failed to load Prettier config at: .prettierrc.json\nInvalid JSON'),
    });

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, { silent: true }),
    ).resolves.toBe('failed');

    expect(fs.readFileSync(path.join(projectPath, '.prettierrc.json'), 'utf8')).toBe(config);
    expect(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8')).toBe(
      JSON.stringify(packageJson),
    );
  });

  it('still fails when Oxfmt cannot start', async () => {
    mockRunCommandSilently.mockRejectedValue(new Error('spawn ENOENT'));

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, { silent: true }),
    ).resolves.toBe('failed');
  });

  it('removes Prettier only after Oxfmt succeeds', async () => {
    fs.writeFileSync(path.join(projectPath, '.prettierrc.json'), '{"semi":false}');
    fs.writeFileSync(path.join(projectPath, 'prettier.config.js'), 'export default {};');
    mockRunCommandSilently.mockResolvedValue({
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    });
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
        silent: true,
        report,
      }),
    ).resolves.toBe('migrated');

    expect(fs.existsSync(path.join(projectPath, '.prettierrc.json'))).toBe(false);
    expect(fs.existsSync(path.join(projectPath, 'prettier.config.js'))).toBe(false);
    expect(report.removedConfigCount).toBe(2);
    expect(promptLog.success).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8'))).toEqual({
      name: 'fixture',
      scripts: { format: 'vp fmt .' },
      devDependencies: {},
      'lint-staged': { '*.ts': 'vp fmt --no-error-on-unmatched-pattern' },
    });
    expect(report.prettierMigrated).toBe(true);
  });

  it.each([
    ['rewrites the rules', 'prettier --write', 'vp fmt --no-error-on-unmatched-pattern', []],
    [
      'keeps Prettier for the rules',
      'prettier --write --check-ignore-pragma',
      'prettier --write --check-ignore-pragma',
      [
        'Kept prettier and its config for packages/app/.lintstagedrc.json "*.ts", because vp fmt has no --check-ignore-pragma and would format files marked @noformat or @noprettier.',
      ],
    ],
  ])('%s in a lint-staged file of a workspace package', async (_, command, expected, warnings) => {
    writeProjectFile('.prettierrc.json', { semi: false });
    writeProjectFile('packages/app/package.json', { name: 'app' });
    writeProjectFile('packages/app/.lintstagedrc.json', { '*.ts': command });
    mockRunCommandSilently.mockResolvedValue({
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    });
    const report = createMigrationReport();

    await migratePrettierToOxfmt(
      projectPath,
      false,
      '.prettierrc.json',
      [{ name: 'app', path: 'packages/app' }],
      { silent: true, report },
    );

    expect(readJsonFile(path.join(projectPath, 'packages/app/.lintstagedrc.json'))).toEqual({
      '*.ts': expected,
    });
    expect(readDevDependencies().includes('prettier')).toBe(expected === command);
    expect(report.warnings).toEqual(warnings);
  });

  async function migrateCommand(command: string, fmt: object, pattern = '*.ts') {
    const rootPackage = { name: 'fixture', devDependencies: { prettier: '^3.0.0' } };
    writeProjectFile('package.json', rootPackage);
    writeProjectFile('.prettierrc.json', fmt);
    writeProjectFile('packages/app/package.json', {
      name: 'app',
      scripts: { format: command },
      'lint-staged': { [pattern]: ['eslint', command] },
    });
    writeProjectFile('packages/app/.lintstagedrc.json', { [pattern]: command });
    mockRunCommandSilently.mockImplementation(async () => {
      writeProjectFile('vite.config.ts', `export default ${JSON.stringify({ fmt })};`);
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    });
    const report = createMigrationReport();
    await migratePrettierToOxfmt(
      projectPath,
      false,
      '.prettierrc.json',
      [{ name: 'app', path: 'packages/app' }],
      { silent: true, report },
    );
    const { scripts, 'lint-staged': staged } = readJsonFile(
      path.join(projectPath, 'packages/app/package.json'),
    );
    const rules = readJsonFile(path.join(projectPath, 'packages/app/.lintstagedrc.json'));
    return { commands: [scripts, staged, rules], report };
  }

  it.each([
    ['pnpm exec prettier --write .', 'pnpm exec prettier --write .'],
    ['npx prettier --check .', 'npx prettier --check .'],
    [
      'prettier --check src && npx prettier --check .',
      'vp fmt --check src && npx prettier --check .',
    ],
  ])('keeps prettier and its config for %j', async (command, script) => {
    const { commands, report } = await migrateCommand(command, {});

    expect(commands[0]).toEqual({ format: script });
    expect(readDevDependencies()).toEqual(['prettier']);
    expect(fs.existsSync(path.join(projectPath, '.prettierrc.json'))).toBe(true);
    expect(report.warnings).toEqual(
      [
        'packages/app/package.json scripts "format"',
        'packages/app/package.json lint-staged "*.ts"',
        'packages/app/.lintstagedrc.json "*.ts"',
      ].map(
        (name) =>
          `Kept prettier and its config for ${name}, because vp fmt does not automatically replace prettier in this command.`,
      ),
    );
  });

  it('removes prettier when a command runs a script with that name', async () => {
    writeProjectFile('package.json', {
      scripts: { format: 'pnpm prettier', prettier: 'prettier --write .' },
      devDependencies: { prettier: '^3.0.0' },
    });

    await migratePrettierToOxfmt(projectPath, false, undefined, undefined, { silent: true });

    expect(readDevDependencies()).toEqual([]);
  });

  describe('with format options in a command', () => {
    it.each([
      ['--no-semi', { semi: false }],
      ['--single-quote=false --tab-width 4', { tabWidth: 4 }],
      ['--no-semi', { semi: false, overrides: [{ files: ['*.md'], options: { tabWidth: 4 } }] }],
      ['--config ../../.prettierrc.json', { semi: false }],
    ])('rewrites a command with %s for the settings %o', async (options, fmt) => {
      const { commands, report } = await migrateCommand(`prettier --write ${options} src`, fmt);

      expect(commands).toEqual([
        { format: 'vp fmt src' },
        { '*.ts': ['eslint', 'vp fmt --no-error-on-unmatched-pattern src'] },
        { '*.ts': 'vp fmt --no-error-on-unmatched-pattern src' },
      ]);
      expect(readDevDependencies()).toEqual([]);
      expect(report.warnings).toEqual([]);
    });

    it.each([
      ['--no-semi', { semi: true }, 'has no --no-semi, and the fmt settings differ from it'],
      ['--no-semi', {}, 'has no --no-semi, and the fmt settings differ from it'],
      [
        '--log-level warn --tab-width=2',
        { tabWidth: 4 },
        'has no --tab-width, and the fmt settings differ from it',
      ],
      [
        '--no-semi',
        { semi: false, overrides: [{ files: ['*.ts'], options: { semi: true } }] },
        'has no --no-semi, and the fmt settings differ from it',
      ],
      ['--config other.json', {}, 'does not read other.json'],
      ['--no-config', {}, 'has no --no-config'],
    ])('keeps a command with %s for the settings %o', async (options, fmt, reason) => {
      const command = `prettier --write ${options} src`;
      const { commands, report } = await migrateCommand(command, fmt);

      expect(commands).toEqual([
        { format: command },
        { '*.ts': ['eslint', command] },
        { '*.ts': command },
      ]);
      expect(readDevDependencies()).toEqual(['prettier']);
      expect(fs.existsSync(path.join(projectPath, '.prettierrc.json'))).toBe(true);
      expect(report.warnings).toEqual(
        [
          'packages/app/package.json scripts "format"',
          'packages/app/package.json lint-staged "*.ts"',
          'packages/app/.lintstagedrc.json "*.ts"',
        ].map((name) => `Kept prettier and its config for ${name}, because vp fmt ${reason}.`),
      );
    });

    it.each([
      ['--ignore-unknown', 'vp fmt --no-error-on-unmatched-pattern'],
      ['--check -u', 'vp fmt --check --no-error-on-unmatched-pattern'],
    ])('lets a command with %s skip unknown files', async (options, expected) => {
      const { commands, report } = await migrateCommand(`prettier ${options}`, {}, '*');

      expect(commands).toEqual([
        { format: expected },
        { '*': ['eslint', expected] },
        { '*': expected },
      ]);
      expect(report.warnings).toEqual([]);
    });

    it.each([
      ['json', 'tsconfig*.json', 'data.json "config/**/*.config.json" "!dist/**"'],
      ['typescript', '*.{ts,tsx}', '--log-level warn "src/**/*.{ts,mts}"'],
      ['babel', '!(*.min).js', "'src/**/*.js'"],
    ])('rewrites a command with --parser %s for %s and %s', async (parser, pattern, files) => {
      const command = `prettier --write --parser ${parser} ${files}`;
      const { commands, report } = await migrateCommand(command, {}, pattern);

      const expectedFiles = files.replace('--log-level warn ', '');
      const staged = `vp fmt --no-error-on-unmatched-pattern ${expectedFiles}`;
      expect(commands).toEqual([
        { format: `vp fmt ${expectedFiles}` },
        { [pattern]: ['eslint', staged] },
        { [pattern]: staged },
      ]);
      expect(readDevDependencies()).toEqual([]);
      expect(report.warnings).toEqual([]);
    });

    it.each([
      ['json', '.firebaserc', '.firebaserc'],
      // Oxfmt formats package.json with another parser.
      ['json', '*.json', '"**/*.json"'],
      ['typescript', '*.{ts,js}', '"src/**/*.{ts,js}"'],
      ['typescript', '*.ts', 'src'],
      ['flow', '*.js', '"src/**/*.js"'],
    ])('keeps a command with --parser %s for %s and %s', async (parser, pattern, files) => {
      const command = `prettier --write --parser=${parser} ${files}`;
      const { commands, report } = await migrateCommand(command, {}, pattern);
      expect(commands).toEqual([
        { format: command },
        { [pattern]: ['eslint', command] },
        { [pattern]: command },
      ]);
      expect(readDevDependencies()).toEqual(['prettier']);
      expect(report.warnings).toEqual(
        [
          'packages/app/package.json scripts "format"',
          `packages/app/package.json lint-staged "${pattern}"`,
          `packages/app/.lintstagedrc.json "${pattern}"`,
        ].map(
          (name) =>
            `Kept prettier and its config for ${name}, because vp fmt has no --parser, and may not use the ${parser} parser for these files.`,
        ),
      );
    });

    it.each([
      ['*.wxs', '*.wxs'],
      ['src/**/*.{js, wxml, wxs}', '*.wxml, *.wxs'],
      ['*.@(ts|wxs)', '*.wxs'],
      ['*.@([jt]s?(x)|wx[ms])', '*.wxm, *.wxs'],
      ['resources/**/*.blade.php', '*.blade.php'],
      ['.firebaserc', '.firebaserc'],
    ])('keeps a rule for %s, because Oxfmt does not support %s', async (pattern, types) => {
      const { commands, report } = await migrateCommand('prettier --write src', {}, pattern);

      expect(commands).toEqual([
        { format: 'vp fmt src' },
        { [pattern]: ['eslint', 'prettier --write src'] },
        { [pattern]: 'prettier --write src' },
      ]);
      expect(readDevDependencies()).toEqual(['prettier']);
      expect(fs.existsSync(path.join(projectPath, '.prettierrc.json'))).toBe(true);
      expect(report.warnings).toEqual(
        ['package.json lint-staged', '.lintstagedrc.json'].map(
          (name) =>
            `Kept prettier and its config for packages/app/${name} "${pattern}", because vp fmt does not support ${types} files.`,
        ),
      );
    });

    it.each(['*', '*.*', 'src/**', '!*.wxs', '!(*.wxs)', '*.?([cm])[jt]s?(x)', '*.component.html'])(
      'rewrites a rule for %s, which names no unsupported type',
      async (pattern) => {
        const { commands, report } = await migrateCommand('prettier --write', {}, pattern);

        const expected = 'vp fmt --no-error-on-unmatched-pattern';
        expect(commands.slice(1)).toEqual([
          { [pattern]: ['eslint', expected] },
          { [pattern]: expected },
        ]);
        expect(report.warnings).toEqual([
          expect.stringContaining('packages/app/package.json scripts "format"'),
        ]);
      },
    );

    it('keeps a script with --parser and no files', async () => {
      const { commands } = await migrateCommand('prettier --write --parser typescript', {});
      expect(commands).toEqual([
        { format: 'prettier --write --parser typescript' },
        { '*.ts': ['eslint', 'vp fmt --no-error-on-unmatched-pattern'] },
        { '*.ts': 'vp fmt --no-error-on-unmatched-pattern' },
      ]);
    });

    it('keeps a script that writes and can get no files', async () => {
      const { commands, report } = await migrateCommand('prettier --write --list-different', {});

      // lint-staged always adds the files.
      expect(commands).toEqual([
        { format: 'prettier --write --list-different' },
        { '*.ts': ['eslint', 'vp fmt --no-error-on-unmatched-pattern'] },
        { '*.ts': 'vp fmt --no-error-on-unmatched-pattern' },
      ]);
      expect(readDevDependencies()).toEqual(['prettier']);
      expect(report.warnings).toEqual([
        'Kept prettier and its config for packages/app/package.json scripts "format", because vp fmt would format the whole project if it gets no files.',
      ]);
    });

    it('keeps a lint-staged file of a package with its own Prettier config', async () => {
      writeProjectFile('packages/app/.prettierrc', { semi: false });
      const { commands, report } = await migrateCommand('prettier --write src', { semi: true });

      expect(commands).toEqual([
        { format: 'vp fmt src' },
        { '*.ts': ['eslint', 'vp fmt --no-error-on-unmatched-pattern src'] },
        { '*.ts': 'prettier --write src' },
      ]);
      expect(readDevDependencies()).toEqual(['prettier']);
      expect(report.warnings).toEqual([
        'Kept prettier and its config for packages/app/.lintstagedrc.json "*.ts", because vp fmt does not read packages/app/.prettierrc.',
      ]);
    });
  });

  it.each([
    ['.lintstagedrc.json', '{ "*.ts": "prettier --write" } // invalid'],
    ['.lintstagedrc.json', '["prettier --write"]'],
    ['.lintstagedrc', "'*.md': markdownlint --fix\n"],
    ['lint-staged.config.js', "export default { '*.md': 'markdownlint --fix' };"],
  ])('leaves %s of a workspace package alone: %s', async (file, content) => {
    writeProjectFile('.prettierrc.json', { semi: false });
    writeProjectFile('packages/app/package.json', { name: 'app' });
    writeProjectFile(`packages/app/${file}`, content);
    mockRunCommandSilently.mockResolvedValue({
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    });
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(
        projectPath,
        false,
        '.prettierrc.json',
        [{ name: 'app', path: 'packages/app' }],
        { silent: true, report },
      ),
    ).resolves.toBe('migrated');

    expect(fs.readFileSync(path.join(projectPath, 'packages/app', file), 'utf8')).toBe(content);
    expect(report.warnings).toEqual([]);
  });

  it('keeps Prettier and its config for commands that check ignore pragmas', async () => {
    fs.writeFileSync(path.join(projectPath, '.prettierrc.json'), '{"semi":false}');
    writeProjectFile('package.json', {
      ...packageJson,
      scripts: {
        format: 'prettier --write --check-ignore-pragma src/',
        'format:check': 'prettier --check .',
      },
    });
    mockRunCommandSilently.mockResolvedValue({
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    });
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
        silent: true,
        report,
      }),
    ).resolves.toBe('migrated');

    expect(fs.existsSync(path.join(projectPath, '.prettierrc.json'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8'))).toEqual({
      ...packageJson,
      scripts: {
        format: 'prettier --write --check-ignore-pragma src/',
        'format:check': 'vp fmt --check .',
      },
      'lint-staged': { '*.ts': 'vp fmt --no-error-on-unmatched-pattern' },
    });
    expect(report.warnings).toEqual([
      'Kept prettier and its config for package.json scripts "format", because vp fmt has no --check-ignore-pragma and would format files marked @noformat or @noprettier.',
    ]);
  });

  describe('with eslint-plugin-prettier', () => {
    const prettierPlugin = { 'eslint-plugin-prettier': '^5.0.0', prettier: '^3.0.0' };
    const stillInstalled =
      "eslint-plugin-prettier is still installed. If a lint config turns on its prettier/prettier rule, turn it off, because the rule no longer finds the project's Prettier config.";

    beforeEach(() => {
      fs.writeFileSync(path.join(projectPath, '.prettierrc.json'), '{"semi":false}');
      fs.writeFileSync(
        path.join(projectPath, 'package.json'),
        JSON.stringify({
          name: 'fixture',
          devDependencies: prettierPlugin,
        }),
      );
      mockRunCommandSilently.mockResolvedValue({
        exitCode: 0,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
      });
    });

    it('removes the ESLint packages that only the removed plugin needs', async () => {
      const packageJsonPath = path.join(projectPath, 'package.json');
      fs.writeFileSync(
        packageJsonPath,
        JSON.stringify({
          devDependencies: {
            ...prettierPlugin,
            '@typescript-eslint/parser': '^8.0.0',
            eslint: '^9.0.0',
            'eslint-plugin-security': '^3.0.0',
          },
        }),
      );
      fs.writeFileSync(
        path.join(projectPath, '.oxlintrc.json'),
        JSON.stringify({ jsPlugins: ['eslint-plugin-prettier', 'eslint-plugin-security'] }),
      );
      const report = createMigrationReport();
      report.eslintMigrated = true;
      const parser = { dir: projectPath, name: '@typescript-eslint/parser' };
      report.eslintPeers = [
        {
          dir: projectPath,
          name: 'eslint',
          plugins: ['eslint-plugin-prettier', 'eslint-plugin-security'],
        },
        { ...parser, plugins: ['eslint-plugin-prettier'] },
      ];

      await migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
        silent: true,
        report,
      });

      expect(JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))).toEqual({
        devDependencies: { eslint: '^9.0.0', 'eslint-plugin-security': '^3.0.0' },
      });
      expect(report.eslintPeers).toEqual([
        { dir: projectPath, name: 'eslint', plugins: ['eslint-plugin-security'] },
      ]);
    });

    it('does not warn about the plugin when a command keeps the Prettier config', async () => {
      writeProjectFile('package.json', {
        scripts: { format: 'pnpm exec prettier --write .' },
        devDependencies: prettierPlugin,
      });
      const report = createMigrationReport();

      await migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
        silent: true,
        report,
      });

      expect(fs.existsSync(path.join(projectPath, '.prettierrc.json'))).toBe(true);
      expect(report.warnings).not.toContain(stillInstalled);
    });

    it('removes the plugin and its rule from the generated lint config', async () => {
      const namedPlugin = { name: 'prettier', specifier: 'eslint-plugin-prettier' };
      fs.writeFileSync(
        path.join(projectPath, 'vite.config.mjs'),
        'export default { plugins: [] };',
      );
      fs.writeFileSync(
        path.join(projectPath, '.oxlintrc.json'),
        JSON.stringify({
          jsPlugins: [namedPlugin, 'eslint-plugin-prettier', 'eslint-plugin-security'],
          rules: { 'prettier/prettier': 'error', 'no-var': 'error' },
          overrides: [
            {
              files: ['*.ts'],
              jsPlugins: [namedPlugin],
              rules: {
                'prettier/prettier': ['warn', { quoteProps: 'consistent' }],
                eqeqeq: 'warn',
              },
            },
            { files: ['*.js'], rules: { 'prettier/prettier': [0, { semi: false }] } },
          ],
        }),
      );
      // The ESLint migration keeps an `eslint` in `dependencies`.
      fs.writeFileSync(
        path.join(projectPath, 'package.json'),
        JSON.stringify({ dependencies: { eslint: '^9.0.0' }, devDependencies: prettierPlugin }),
      );
      const report = createMigrationReport();
      report.eslintMigrated = true;

      await expect(
        migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
          silent: true,
          report,
        }),
      ).resolves.toBe('migrated');

      expect(JSON.parse(fs.readFileSync(path.join(projectPath, '.oxlintrc.json'), 'utf8'))).toEqual(
        {
          jsPlugins: ['eslint-plugin-security'],
          rules: { 'no-var': 'error' },
          overrides: [
            { files: ['*.ts'], rules: { eqeqeq: 'warn' } },
            { files: ['*.js'], rules: {} },
          ],
        },
      );
      expect(JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8'))).toEqual({
        dependencies: { eslint: '^9.0.0' },
        devDependencies: {},
      });
      expect(report.warnings).toEqual([
        'Move prettier/prettier options for files ["*.ts"] to fmt.overrides: {"quoteProps":"consistent"}',
      ]);
    });

    it.each([
      [
        'vite.config.ts',
        `export default { lint: { jsPlugins: ['eslint-plugin-prettier'] } };\n`,
        true,
      ],
      ['packages/app/.oxlintrc.json', '{"extends":["../../.oxlintrc.json"]}', true],
      [
        'packages/vite.config.mjs',
        'export default { lint: { jsPlugins: ["eslint-plugin-prettier"] } };',
        true,
      ],
      [
        'packages/vite.config.mjs',
        'import shared from "./shared.mjs"; export default { ...shared };',
        false,
      ],
      ['packages/.oxlintrc.json', '{"jsPlugins":["eslint-plugin-prettier"]}', true],
      ['packages/app/vite.config.mjs', 'export { default } from "./shared.mjs";', true],
      [
        'vite.config.mjs',
        'import shared from "./shared.mjs"; export default { [process.env.TOOL]: shared };',
        true,
      ],
    ])('keeps the plugin when %s may provide lint settings', async (file, content, named) => {
      fs.mkdirSync(path.join(projectPath, 'packages/app'), { recursive: true });
      fs.writeFileSync(
        path.join(projectPath, 'package.json'),
        JSON.stringify({ workspaces: ['packages/*'], devDependencies: prettierPlugin }),
      );
      fs.writeFileSync(
        path.join(projectPath, 'packages/app/package.json'),
        JSON.stringify(named ? { name: 'app' } : { private: true }),
      );
      fs.writeFileSync(path.join(projectPath, file), content);
      const oxlintConfigPath = path.join(projectPath, '.oxlintrc.json');
      fs.writeFileSync(
        oxlintConfigPath,
        '{"jsPlugins":["eslint-plugin-prettier"],"rules":{"prettier/prettier":"error"}}',
      );
      const report = createMigrationReport();
      report.eslintMigrated = true;

      await expect(
        migratePrettierToOxfmt(
          projectPath,
          false,
          '.prettierrc.json',
          named ? [{ name: 'app', path: 'packages/app' }] : [],
          {
            silent: true,
            report,
          },
        ),
      ).resolves.toBe('migrated');

      expect(
        JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8')),
      ).toMatchObject({
        devDependencies: { 'eslint-plugin-prettier': '^5.0.0' },
      });
      expect(JSON.parse(fs.readFileSync(oxlintConfigPath, 'utf8'))).toEqual({
        jsPlugins: ['eslint-plugin-prettier'],
        rules: {},
      });
      expect(fs.readFileSync(path.join(projectPath, file), 'utf8')).toBe(content);
      expect(report.warnings).toEqual([stillInstalled]);
    });

    it.each([
      ['*.json', 'eslint --fix', 'does not support *.json files'],
      ['*.ts', 'npx eslint --fix', 'does not automatically replace eslint in this command'],
    ])('keeps Prettier for the ESLint of the rule %j: %j', async (pattern, command, reason) => {
      const pkg = {
        devDependencies: { ...prettierPlugin, eslint: '^9.0.0' },
        'lint-staged': { [pattern]: command },
      };
      writeProjectFile('package.json', pkg);
      writeProjectFile('.oxlintrc.json', {
        jsPlugins: ['eslint-plugin-prettier'],
        rules: { 'prettier/prettier': 'error' },
      });
      const report = createMigrationReport();
      const options = { silent: true, report };

      await migrateEslintToOxlint(projectPath, false, undefined, undefined, options);
      await migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, options);

      expect(readJsonFile(path.join(projectPath, 'package.json'))).toEqual(pkg);
      expect(readJsonFile(path.join(projectPath, '.oxlintrc.json'))).toEqual({ rules: {} });
      expect(fs.existsSync(path.join(projectPath, '.prettierrc.json'))).toBe(true);
      expect(report.warnings).toEqual([
        `Kept eslint and its config for package.json lint-staged "${pattern}", because vp lint ${reason}.`,
        expect.stringContaining('Kept prettier and its config because ESLint still uses them'),
      ]);
    });

    it('keeps the plugin when an override uses it under another name', async () => {
      const specifier = 'eslint-plugin-prettier';
      const override = {
        files: ['*.ts'],
        jsPlugins: [{ name: 'format', specifier }],
        rules: { 'format/prettier': 'error' },
      };
      const configPath = path.join(projectPath, '.oxlintrc.json');
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          jsPlugins: [{ name: 'prettier', specifier }],
          rules: { 'prettier/prettier': 'error' },
          overrides: [override],
        }),
      );
      const report = createMigrationReport();
      const options = { silent: true, report };

      await expect(
        migrateEslintToOxlint(projectPath, false, undefined, undefined, options),
      ).resolves.toBe(true);
      await expect(
        migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, options),
      ).resolves.toBe('migrated');

      expect(
        JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8')),
      ).toMatchObject({ devDependencies: { 'eslint-plugin-prettier': '^5.0.0' } });
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toEqual({
        rules: {},
        overrides: [override],
      });
      expect(report.warnings).toEqual([stillInstalled]);
    });

    it.each([
      {
        file: 'one.ts',
        directive:
          '// eslint-disable-next-line no-console, prettier/prettier -- keep the existing style',
        removed: true,
        warns: true,
      },
      {
        file: 'packages/app/two.js',
        directive: '/* oxlint-disable prettier/prettier, no-console -- generated style */',
        removed: true,
        warns: true,
      },
      {
        file: 'other.ts',
        directive: '// eslint-disable-next-line no-console -- not prettier/prettier',
        removed: true,
        warns: false,
      },
      {
        file: 'one.ts',
        directive: '// eslint-disable-next-line prettier/prettier',
        removed: false,
        warns: false,
      },
    ])(
      'warns about disable directives only when it removes the rule: $directive (removed: $removed)',
      async ({ file, directive, removed, warns }) => {
        const content = `${directive}\nconsole.log(1);\n`;
        fs.mkdirSync(path.join(projectPath, 'packages/app'), { recursive: true });
        fs.writeFileSync(path.join(projectPath, 'packages/app/package.json'), '{"name":"app"}');
        fs.writeFileSync(path.join(projectPath, file), content);
        fs.writeFileSync(
          path.join(projectPath, '.oxlintrc.json'),
          JSON.stringify({
            jsPlugins: ['eslint-plugin-prettier'],
            rules: removed ? { 'prettier/prettier': 'error' } : {},
          }),
        );
        const report = createMigrationReport();
        report.eslintMigrated = true;

        await expect(
          migratePrettierToOxfmt(
            projectPath,
            false,
            '.prettierrc.json',
            [{ name: 'app', path: 'packages/app' }],
            { silent: true, report },
          ),
        ).resolves.toBe('migrated');

        expect(fs.readFileSync(path.join(projectPath, file), 'utf8')).toBe(content);
        expect(report.warnings).toEqual(
          warns
            ? [
                `Migration removed the prettier/prettier lint rule, but source comments still disable it, for example in ${file}. Remove the rule from those comments, unless another lint config uses it.`,
              ]
            : [],
        );
      },
    );

    it('reports formatting and plugin options with the scope of each rule', async () => {
      fs.writeFileSync(
        path.join(projectPath, '.oxlintrc.json'),
        JSON.stringify({
          jsPlugins: ['eslint-plugin-prettier'],
          rules: { 'prettier/prettier': ['error', { trailingComma: 'none' }] },
          overrides: [
            {
              files: ['src/**/*.ts'],
              excludeFiles: ['**/*.test.ts'],
              rules: { 'prettier/prettier': ['error', { semi: true }, { usePrettierrc: false }] },
            },
            { files: ['src/**/*.js'], rules: { 'prettier/prettier': ['warn', { semi: false }] } },
            {
              files: ['scripts/*.js'],
              rules: { 'prettier/prettier': ['error', {}, { usePrettierrc: false }] },
            },
          ],
        }),
      );
      const report = createMigrationReport();
      report.eslintMigrated = true;

      await expect(
        migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
          silent: true,
          report,
        }),
      ).resolves.toBe('migrated');

      expect(report.warnings).toEqual([
        'Oxfmt did not migrate the options of the prettier/prettier lint rule. Move the ones you need to the fmt config: {"trailingComma":"none"}',
        'Move prettier/prettier options for files ["src/**/*.ts"], excludeFiles ["**/*.test.ts"] to fmt.overrides: {"semi":true}',
        'Check whether you still need these prettier/prettier plugin options for files ["src/**/*.ts"], excludeFiles ["**/*.test.ts"], which fmt does not have: {"usePrettierrc":false}',
        'Move prettier/prettier options for files ["src/**/*.js"] to fmt.overrides: {"semi":false}',
        'Check whether you still need these prettier/prettier plugin options for files ["scripts/*.js"], which fmt does not have: {"usePrettierrc":false}',
      ]);
    });

    const eslintManifest = JSON.stringify({
      devDependencies: { ...prettierPlugin, eslint: '^9.0.0' },
    });
    it.each([
      ['package.json', eslintManifest],
      ['packages/app/package.json', eslintManifest],
      ['eslint.config.js', ''],
      ['packages/app/eslint.config.js', ''],
    ])('keeps prettier and its config for the ESLint in %s', async (file, content) => {
      fs.mkdirSync(path.join(projectPath, 'packages/app'), { recursive: true });
      fs.writeFileSync(path.join(projectPath, file), content);
      const report = createMigrationReport();

      await expect(
        migratePrettierToOxfmt(
          projectPath,
          false,
          '.prettierrc.json',
          [{ name: 'app', path: 'packages/app' }],
          { silent: true, report },
        ),
      ).resolves.toBe('migrated');

      expect(fs.existsSync(path.join(projectPath, '.prettierrc.json'))).toBe(true);
      expect(
        JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8')),
      ).toMatchObject({ devDependencies: prettierPlugin });
      expect(report.warnings).toEqual([
        'Kept prettier and its config because ESLint still uses them through eslint-plugin-prettier. Oxfmt formats the code now, so turn off the prettier/prettier rule in the ESLint config, then remove them.',
      ]);
    });

    it.each([
      ['of the project', '{ "jsPlugins": ["eslint-plugin-prettier"] }', false],
      [
        'with extends',
        '{ "extends": ["./x.json"], "jsPlugins": ["eslint-plugin-prettier"] }',
        true,
      ],
    ])('leaves a lint config alone: %s', async (_, config, eslintMigrated) => {
      const oxlintConfigPath = path.join(projectPath, '.oxlintrc.json');
      fs.writeFileSync(oxlintConfigPath, config);
      const report = createMigrationReport();
      report.eslintMigrated = eslintMigrated;

      await expect(
        migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
          silent: true,
          report,
        }),
      ).resolves.toBe('migrated');

      expect(fs.readFileSync(oxlintConfigPath, 'utf8')).toBe(config);
      expect(
        JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8')),
      ).toMatchObject({ devDependencies: { 'eslint-plugin-prettier': '^5.0.0' } });
      expect(report.warnings).toEqual([stillInstalled]);
    });

    it('names the plugin and its rule when fmt already has settings', async () => {
      fs.writeFileSync(
        path.join(projectPath, 'vite.config.ts'),
        'export default { fmt: { semi: false } };\n',
      );
      const report = createMigrationReport();

      await expect(
        migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
          silent: true,
          report,
        }),
      ).resolves.toBe('skipped');

      expect(report.warnings).toEqual([
        'Kept Prettier because vite.config.ts already has a fmt config. Move the Prettier options into it manually, then remove Prettier, the prettier/prettier lint rule, and eslint-plugin-prettier, also from jsPlugins.',
      ]);
    });
  });

  const printWidthNote =
    '  - "printWidth" is not set in Prettier config, defaulting to 80 (Oxfmt default: 100)';
  const staticEvaluationNote =
    '  - `prettier.config.mjs` was evaluated and migrated as static values, any logic in it is not preserved,';
  const portHint = '    port it to `oxfmt.config.ts` manually if needed';
  const changedPortHint = '    port it to `oxfmt.config.ts` if you need dynamic options';
  const pluginNameNote =
    '  - plugins: "prettier-plugin-organize-imports" is not supported, skipping...';
  const pluginModuleNote = '  - plugins: custom plugin module is not supported, skipping...';
  const multilinePluginPath = [
    './plugins/"printWidth" is not set',
    '    - `preset` was evaluated and migrated as static values,',
    `  ${portHint}`,
    '    helpers.mjs',
  ].join('\n');
  const multilinePluginNote =
    `  - plugins: "${multilinePluginPath}" is not supported, skipping...`.split('\n');
  const optionName = 'printWidth" is not set';
  const optionNote = `  - "${optionName}" is not supported, skipping...`;
  const staticEvaluationSummary = [
    `  ${staticEvaluationNote}`,
    '      port it to the `fmt` block in `vite.config.*` manually if needed',
  ];

  it.each([
    {
      name: 'a plain-object JS config',
      configFile: 'prettier.config.mjs',
      config: 'export default { semi: false, singleQuote: true };',
      notes: [printWidthNote, staticEvaluationNote, portHint],
      warning: ['Review the migrated Prettier configuration:', ...staticEvaluationSummary],
    },
    {
      name: 'an unsupported plugin in a JSON config',
      configFile: '.prettierrc.json',
      config: '{"plugins":["prettier-plugin-organize-imports"]}',
      notes: [pluginNameNote, printWidthNote],
      warning: ['Oxfmt did not migrate some Prettier settings:', `  ${pluginNameNote}`],
    },
    {
      name: 'an unsupported plugin object in a JS config',
      configFile: 'prettier.config.mjs',
      config: 'export default { plugins: [{ parsers: {} }] };',
      notes: [pluginModuleNote, printWidthNote, staticEvaluationNote, portHint],
      warning: [
        'Oxfmt did not migrate some Prettier settings:',
        `  ${pluginModuleNote}`,
        ...staticEvaluationSummary,
      ],
    },
    {
      name: 'unsupported settings containing text from other notes',
      configFile: 'prettier.config.mjs',
      config: `export default ${JSON.stringify({ [optionName]: true, plugins: [multilinePluginPath] })};`,
      notes: [...multilinePluginNote, optionNote, printWidthNote, staticEvaluationNote, portHint],
      warning: [
        'Oxfmt did not migrate some Prettier settings:',
        ...multilinePluginNote.map((line) => `  ${line}`),
        `  ${optionNote}`,
        ...staticEvaluationSummary,
      ],
    },
    {
      name: 'a JS config when the port hint wording differs',
      configFile: 'prettier.config.mjs',
      config: 'export default { semi: false };',
      notes: [printWidthNote, staticEvaluationNote, changedPortHint],
      warning: [
        'Review the migrated Prettier configuration:',
        `  ${staticEvaluationNote}`,
        `  ${changedPortHint}`,
      ],
    },
  ])('reports review notes for $name', async ({ configFile, config, notes, warning }) => {
    fs.writeFileSync(path.join(projectPath, configFile), config);
    mockRunCommandSilently.mockResolvedValue({
      exitCode: 0,
      stdout: Buffer.from("Added 'fmt' to 'vite.config.ts'.\n"),
      stderr: Buffer.from(
        [
          '',
          'Please review:',
          ...notes,
          'Shared formatting preset loaded',
          '  Preset details',
          '',
        ].join('\n'),
      ),
    });
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(projectPath, false, configFile, undefined, {
        silent: true,
        report,
      }),
    ).resolves.toBe('migrated');

    expect(report.warnings).toEqual([warning.join('\n')]);
  });

  it('adds no warning when Oxfmt only notes the printWidth default', async () => {
    fs.writeFileSync(path.join(projectPath, '.prettierrc.json'), '{"semi":false}');
    mockRunCommandSilently.mockResolvedValue({
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.from(`\nPlease review:\n${printWidthNote}\n`),
    });
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
        silent: true,
        report,
      }),
    ).resolves.toBe('migrated');

    expect(report.warnings).toEqual([]);
  });

  it.each([
    { name: 'no such files', files: {} },
    {
      name: 'a directory in .gitignore',
      files: { '.gitignore': 'generated\n', 'generated/a.toml': '' },
    },
    {
      name: 'a file in .gitignore',
      files: { '.gitignore': 'local.toml\n', 'local.toml': '' },
    },
    {
      name: 'a pattern in .prettierignore',
      files: { '.prettierignore': '**/*.toml\n', 'config.toml': '' },
    },
    {
      name: 'some files in ignore files',
      files: {
        '.gitignore': 'local.toml\n',
        '.prettierignore': '**/*.astro\n',
        'local.toml': '',
        'config.toml': '',
        'src/Page.astro': '',
      },
      globs: '"**/*.toml"',
    },
    {
      name: 'files in the root and in a package',
      files: {
        'netlify.toml': '',
        'packages/app/package.json': '{}',
        'packages/app/src/App.svelte': '',
      },
      globs: '"**/*.svelte", "**/*.toml"',
    },
    {
      name: 'a file with a syntax error',
      files: { 'config.toml': 'a = = 1' },
      globs: '"**/*.toml"',
    },
  ])('lists the file types that Prettier skipped for $name', async ({ files, globs }) => {
    writeProjectFile('.prettierrc.json', { semi: false });
    for (const [file, content] of Object.entries(files)) {
      writeProjectFile(file, content);
    }
    const actual = await vi.importActual<{ runCommandSilently: typeof runCommandSilently }>(
      '../../utils/command.ts',
    );
    mockRunCommandSilently.mockImplementation(async (command) =>
      command.args.includes('--check')
        ? await actual.runCommandSilently(command)
        : {
            exitCode: 0,
            stdout: Buffer.alloc(0),
            stderr: Buffer.from(
              `\nPlease review:\n${printWidthNote}\n${newlyFormattedNote('"**/*.svelte", "**/*.astro", "**/*.toml"')}\n`,
            ),
          },
    );
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
        silent: true,
        report,
      }),
    ).resolves.toBe('migrated');

    const warnings = report.warnings.filter(
      (warning) => !warning.includes('.prettierignore found'),
    );
    expect(warnings).toEqual(
      globs ? [`Review the migrated Prettier configuration:\n  ${newlyFormattedNote(globs)}`] : [],
    );
  });

  // `vp fmt --migrate` converts nothing while the config declares `fmt`, and the
  // first `vp migrate` injects formatter defaults even when Prettier stays.
  it.each([
    [0, 'migrated', '{}'],
    [1, 'failed', '{}'],
    [0, 'migrated', "{ ignorePatterns: ['src/routeTree.gen.ts'] }"],
    [1, 'failed', "{ ignorePatterns: ['src/routeTree.gen.ts'] }"],
    // `vp dotenv init` adds the file to which varlock writes the types of `ENV`.
    [0, 'migrated', "{ ignorePatterns: ['src/routeTree.gen.ts', 'env.d.ts'] }"],
  ] as const)(
    'clears injected fmt defaults for the conversion (exit %s, %s, %s)',
    async (exitCode, outcome, fmt) => {
      fs.writeFileSync(path.join(projectPath, '.prettierrc.json'), '{"semi":false}');
      fs.writeFileSync(
        path.join(projectPath, '.env.schema'),
        '# @generateTsTypes(path=env.d.ts)\n# ---\n',
      );
      const viteConfigPath = path.join(projectPath, 'vite.config.ts');
      const viteConfig = `import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: ${fmt},
  lint: { rules: {} },
});
`;
      fs.writeFileSync(viteConfigPath, viteConfig);
      let configDuringConversion = '';
      mockRunCommandSilently.mockImplementation(async () => {
        configDuringConversion = fs.readFileSync(viteConfigPath, 'utf8');
        return { exitCode, stdout: Buffer.alloc(0), stderr: Buffer.from('Invalid JSON') };
      });

      await expect(
        migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, { silent: true }),
      ).resolves.toBe(outcome);

      expect(configDuringConversion).not.toContain('fmt');
      expect(configDuringConversion).toContain('lint: { rules: {} }');
      // A failed conversion leaves the project as it was.
      expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(
        exitCode === 0 ? configDuringConversion : viteConfig,
      );
      expect(fs.existsSync(path.join(projectPath, '.prettierrc.json'))).toBe(exitCode !== 0);
    },
  );

  const standaloneRoutes = ['src/routeTree.gen.ts'];
  it.each([
    { fmt: '{ semi: false }', routes: standaloneRoutes },
    {
      fmt: '{ semi: false }',
      routes: ['apps/web/src/routeTree.gen.ts', 'apps/admin/src/routeTree.gen.ts'],
    },
    {
      fmt: '{ semi: false, ignorePatterns: ["目录/**"] }',
      routes: standaloneRoutes,
      expected: ['目录/**', ...standaloneRoutes],
    },
    {
      fmt: '{ semi: false, ignorePatterns: ["fixtures/**", "src/routeTree.gen.ts"] }',
      routes: standaloneRoutes,
      expected: ['fixtures/**', ...standaloneRoutes],
    },
    {
      fmt: '{ semi: false, ignorePatterns: ["*", "!*.ts"] }',
      routes: ['apps/web/env.d.ts'],
      expected: ['*', '!*.ts', 'apps/web/env.d.ts'],
    },
  ])('merges Prettier output $fmt with $routes', async ({ fmt, routes, expected = routes }) => {
    fs.writeFileSync(path.join(projectPath, '.prettierrc.json'), '{"semi":false}');
    const app = path.join(projectPath, 'apps/web');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, '.env.schema'), '# @generateTsTypes(path=env.d.ts)\n# ---\n');
    const viteConfigPath = path.join(projectPath, 'vite.config.ts');
    fs.writeFileSync(
      viteConfigPath,
      `export default { fmt: { ignorePatterns: ${JSON.stringify(routes)} }, lint: {} };\n`,
    );
    mockRunCommandSilently.mockImplementation(async () => {
      const config = fs.readFileSync(viteConfigPath, 'utf8');
      fs.writeFileSync(
        viteConfigPath,
        config.replace('export default {', `export default { fmt: ${fmt},`),
      );
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    });

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, { silent: true }),
    ).resolves.toBe('migrated');

    const config: unknown = JSON.parse(
      readLiteralConfig(viteConfigPath, ['fmt', 'lint']) ?? 'null',
    );
    expect(config).toEqual({ fmt: { semi: false, ignorePatterns: expected }, lint: {} });
  });

  it.each([
    ['has user settings', 'fmt: { singleQuote: true },'],
    ['has a custom route glob', 'fmt: { ignorePatterns: ["**/src/routeTree.gen.ts"] },'],
    ['has a custom types glob', 'fmt: { ignorePatterns: ["**/*.d.ts"] },'],
    ['has a types file of another tool', 'fmt: { ignorePatterns: ["env.d.ts"] },'],
    // Vite+ prepends its empty block. One after a spread overrides the spread.
    ['follows a spread', '...{ fmt: { semi: true } },\n  fmt: {},'],
    [
      'is in a returned variable',
      'const config = { fmt: { singleQuote: true } };\n  return config;',
      '() => ',
    ],
  ])('keeps Prettier when the fmt block %s', async (_name, properties, callback = '') => {
    fs.writeFileSync(path.join(projectPath, '.prettierrc.json'), '{"semi":false}');
    const viteConfigPath = path.join(projectPath, 'vite.config.ts');
    const viteConfig = `import { defineConfig } from 'vite-plus';

export default defineConfig(${callback}{
  ${properties}
});
`;
    fs.writeFileSync(viteConfigPath, viteConfig);
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
        silent: true,
        report,
      }),
    ).resolves.toBe('skipped');

    // The conversion would be skipped, so removing Prettier would lose its options.
    expect(mockRunCommandSilently).not.toHaveBeenCalled();
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(viteConfig);
    expect(fs.readFileSync(path.join(projectPath, '.prettierrc.json'), 'utf8')).toBe(
      '{"semi":false}',
    );
    expect(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8')).toBe(
      JSON.stringify(packageJson),
    );
    expect(report.prettierMigrated).toBe(false);
    expect(report.warnings).toEqual([
      'Kept Prettier because vite.config.ts already has a fmt config. Move the Prettier options into it manually, then remove Prettier.',
    ]);
  });

  it('asks for a check of the options that follow a spread', async () => {
    fs.writeFileSync(path.join(projectPath, '.prettierrc.json'), '{"semi":false}');
    const viteConfigPath = path.join(projectPath, 'vite.config.ts');
    fs.writeFileSync(viteConfigPath, 'export default { ...shared };\n');
    mockRunCommandSilently.mockImplementation(async () => {
      fs.writeFileSync(viteConfigPath, 'export default { ...shared, fmt: { semi: false } };\n');
      fs.writeFileSync(path.join(projectPath, '.oxfmtrc.json'), '{"semi":false}');
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    });
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
        silent: true,
        report,
      }),
    ).resolves.toBe('migrated');
    expect(report.warnings).toEqual([
      expect.stringMatching(
        /^A spread in \S*vite\.config\.ts can also set `fmt`\. .* then delete \S*\.oxfmtrc\.json if nothing else uses it\.$/,
      ),
    ]);
  });

  it('reports a commit hook that skips formatting', async () => {
    fs.writeFileSync(path.join(projectPath, '.prettierrc.json'), '{"semi":false}');
    fs.writeFileSync(
      path.join(projectPath, 'vite.config.ts'),
      `export default { staged: { '*': 'vp check --fix --no-fmt' } };\n`,
    );
    mockRunCommandSilently.mockResolvedValue({
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    });
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
        silent: true,
        report,
      }),
    ).resolves.toBe('migrated');
    expect(report.warnings).toEqual([
      'vite.config.ts still runs vp check --fix --no-fmt. Remove --no-fmt to format staged files with Oxfmt.',
    ]);
  });
});

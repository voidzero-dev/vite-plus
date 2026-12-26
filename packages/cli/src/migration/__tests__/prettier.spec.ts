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
import { migrateEslintToOxlint } from '../migrator/eslint.ts';
import { installGitHooks } from '../migrator/git-hooks.ts';
import { detectPrettierProject, migratePrettierToOxfmt } from '../migrator/prettier.ts';
import { injectFmtDefaults } from '../migrator/vite-config.ts';
import { createMigrationReport } from '../report.ts';

const mockRunCommandSilently = vi.mocked(runCommandSilently);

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

  it.each([
    ['sets fmt', '({ ...shared })', 'already has a fmt config'],
    ['sets fmt after a default block', '({ fmt: {}, ...shared })', 'already has a fmt config'],
    ['sets fmt in another file', '({ ...imported })', 'already has a fmt config'],
    ['can set fmt', '({ ...preset })', undefined],
    ['can set fmt after a default block', '({ fmt: {}, ...preset })', undefined],
  ])('keeps Prettier when a spread %s', async (_, config, reason) => {
    const viteConfig = `import { defineConfig } from 'vite-plus';
import preset from '@repo/preset';
import imported from './vite.shared.ts';

const shared = { fmt: { printWidth: 120 } };
export default defineConfig(() => ${config});
`;
    writeProjectFile('vite.config.ts', viteConfig);
    writeProjectFile('vite.shared.ts', 'export default { fmt: { printWidth: 120 } };\n');
    writeProjectFile('.prettierrc.json', { semi: false });
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
        silent: true,
        report,
      }),
    ).resolves.toBe('skipped');

    expect(mockRunCommandSilently).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(projectPath, 'vite.config.ts'), 'utf8')).toBe(viteConfig);
    expect(fs.existsSync(path.join(projectPath, '.prettierrc.json'))).toBe(true);
    expect(report.warnings).toEqual([
      `Kept Prettier because ${reason ? `vite.config.ts ${reason}` : 'another object in vite.config.ts can replace the fmt config'}. Move the Prettier options into it manually, then remove Prettier.`,
    ]);
  });

  it('keeps Prettier when a merge cannot edit the root config', async () => {
    const viteConfig = `const unit = defineConfig({ fmt: {}, test: { name: 'unit' } });
const config = { test: { projects: [unit] } };
export default defineConfig(config);
`;
    writeProjectFile('vite.config.ts', viteConfig);
    writeProjectFile('.prettierrc.json', { semi: false });
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
        silent: true,
        report,
      }),
    ).resolves.toBe('skipped');

    expect(mockRunCommandSilently).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(projectPath, 'vite.config.ts'), 'utf8')).toBe(viteConfig);
    expect(report.warnings).toEqual([
      'Kept Prettier because vp migrate cannot add a fmt config to vite.config.ts. Move the Prettier options into it manually, then remove Prettier.',
    ]);
  });

  it.each([
    ['a preset can set fmt', 'process.env.CI ? { fmt: {} } : {}', '{ ...preset }', true],
    ['the preset sets fmt', '{ fmt: {} }', '{ ...preset }', false],
    [
      'the config enables lint',
      'process.env.CI ? { fmt: {} } : {}',
      '{ ...preset, check: { lint: true } }',
      true,
    ],
    [
      'the config enables Oxfmt',
      'process.env.CI ? { fmt: {} } : {}',
      '{ ...preset, check: { fmt: true } }',
      false,
    ],
    [
      'the function has two results',
      'process.env.CI ? { fmt: {} } : {}',
      "defineConfig((env) => { if (env.command === 'serve') return { ...preset }; return { ...preset }; })",
      true,
    ],
    [
      'both results leave lint on',
      'process.env.CI ? { fmt: {} } : {}',
      "defineConfig((env) => { if (env.command === 'serve') return { ...preset, check: { fmt: false } }; return { ...preset, check: { lint: true } }; })",
      true,
    ],
    [
      'only one result has check settings',
      'process.env.CI ? { fmt: {} } : {}',
      "defineConfig((env) => { if (env.command === 'serve') return { ...preset, check: { lint: true } }; return { ...preset }; })",
      true,
    ],
    [
      'a type assertion around check settings',
      'process.env.CI ? { fmt: {} } : {}',
      '{ ...preset, check: { lint: true } satisfies object }',
      true,
    ],
    [
      'a task with the name check',
      'process.env.CI ? { fmt: {} } : {}',
      "{ ...preset, run: { tasks: { check: 'vp lint' } } }",
      true,
    ],
    [
      'a type assertion around the format step',
      'process.env.CI ? { fmt: {} } : {}',
      '{ ...preset, check: { fmt: true } as const }',
      false,
    ],
    [
      'a variable turns on the format step',
      'process.env.CI ? { fmt: {} } : {}, check = { fmt: true }',
      '{ ...preset, check }',
      false,
    ],
    [
      'a spread turns on the format step',
      'process.env.CI ? { fmt: {} } : {}, shared = { check: { fmt: true } }',
      '{ ...shared, ...preset }',
      false,
    ],
  ])('sets --no-fmt in the hook after it keeps Prettier: %s', async (_, preset, config, noFmt) => {
    writeProjectFile('package.json', { devDependencies: { prettier: '^3.0.0' } });
    writeProjectFile(
      'vite.config.ts',
      `import { defineConfig } from 'vite-plus';\nconst preset = ${preset};\nexport default ${config};\n`,
    );
    writeProjectFile('.prettierrc.json', { semi: false });
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
        silent: true,
        report,
      }),
    ).resolves.toBe('skipped');
    const viteConfigPath = path.join(projectPath, 'vite.config.ts');
    const viteConfig = fs.readFileSync(viteConfigPath, 'utf8');
    // The first migration also adds a default `fmt` block. A later one does not.
    for (const isFirstMigration of [false, true]) {
      fs.rmSync(path.join(projectPath, '.vite-hooks'), { recursive: true, force: true });
      fs.writeFileSync(viteConfigPath, viteConfig);
      if (isFirstMigration) {
        injectFmtDefaults(projectPath, true);
      }

      expect(installGitHooks(projectPath, true, report)).toBe(true);

      expect(fs.readFileSync(viteConfigPath, 'utf8')).toContain(
        `"*": "vp check --fix${noFmt ? ' --no-fmt' : ''}"`,
      );
    }
  });

  it('keeps --no-fmt if only a workspace package has Prettier', async () => {
    const packages = [{ name: 'app', path: 'packages/app' }];
    writeProjectFile('package.json', {});
    writeProjectFile('packages/app/package.json', { devDependencies: { prettier: '^3.0.0' } });
    writeProjectFile('.prettierrc.json', { semi: false });
    writeProjectFile(
      'vite.config.ts',
      'export default { ...(process.env.CI ? { fmt: { semi: false } } : {}) };\n',
    );
    const report = createMigrationReport();

    await expect(
      migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', packages, {
        silent: true,
        report,
      }),
    ).resolves.toBe('skipped');
    expect(installGitHooks(projectPath, true, report, undefined, packages)).toBe(true);

    expect(fs.readFileSync(path.join(projectPath, 'vite.config.ts'), 'utf8')).toContain(
      '"*": "vp check --fix --no-fmt"',
    );
  });

  it.each([
    [
      "import preset from '@repo/preset';",
      '...preset',
      'another object in vite.config.ts can turn',
    ],
    [
      'const preset = process.env.CI ? { check: { lint: false } } : {};',
      '...preset',
      'another object in vite.config.ts can turn',
    ],
    [
      'const preset = { check: { lint: false } };',
      '...preset',
      'another object in vite.config.ts can turn',
    ],
    ['', 'check: { lint: false }', 'the check config in vite.config.ts turns'],
    ['', 'check: { lint: !process.env.CI }', 'the check config in vite.config.ts can turn'],
    ['', 'check: { ...shared }', 'the check config in vite.config.ts can turn'],
    ['', '', 'another object in vite.config.ts can turn', 'mergeConfig(base, CONFIG)'],
    ['', 'check: {},', 'another object in vite.config.ts can turn', 'mergeConfig(base, CONFIG)'],
  ])('adds no hook after it keeps Prettier if lint can be off: %s %s', async (...parameters) => {
    const [declaration, property, reason, wrapper = 'CONFIG'] = parameters;
    const pkg = { devDependencies: { prettier: '^3.0.0' } };
    writeProjectFile('package.json', pkg);
    const config = wrapper.replace('CONFIG', `{ ...shared, ${property} }`);
    const viteConfig = `import { mergeConfig } from 'vite-plus';\nimport base from './base.ts';\n${declaration}\nconst shared = process.env.CI ? { fmt: {} } : {};\nexport default ${config};\n`;
    writeProjectFile('vite.config.ts', viteConfig);
    writeProjectFile('.prettierrc.json', { semi: false });
    const report = createMigrationReport();
    await migratePrettierToOxfmt(projectPath, false, '.prettierrc.json', undefined, {
      silent: true,
      report,
    });
    expect(report.prettierKept).toBe(true);
    report.warnings.length = 0;

    expect(installGitHooks(projectPath, true, report)).toBe(false);

    expect(fs.readFileSync(path.join(projectPath, 'vite.config.ts'), 'utf8')).toBe(viteConfig);
    expect(readJsonFile(path.join(projectPath, 'package.json'))).toEqual(pkg);
    expect(fs.existsSync(path.join(projectPath, '.vite-hooks'))).toBe(false);
    expect(report.warnings).toEqual([
      `Skipped the pre-commit hook because ${reason} off lint, and \`vp check --fix --no-fmt\` fails without lint. Add a staged config to vite.config.ts, then run \`vp migrate --full\` again.`,
    ]);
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
      'lint-staged': { '*.ts': 'vp fmt' },
    });
    expect(report.prettierMigrated).toBe(true);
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
      'lint-staged': { '*.ts': 'vp fmt' },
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
        'packages/vite.config.mjs',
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

  // `vp fmt --migrate` converts nothing while the config declares `fmt`, and the
  // first `vp migrate` injects formatter defaults even when Prettier stays.
  it.each([
    [0, 'migrated', '{}'],
    [1, 'failed', '{}'],
    [0, 'migrated', "{ ignorePatterns: ['src/routeTree.gen.ts'] }"],
    [1, 'failed', "{ ignorePatterns: ['src/routeTree.gen.ts'] }"],
  ] as const)(
    'clears injected fmt defaults for the conversion (exit %s, %s, %s)',
    async (exitCode, outcome, fmt) => {
      fs.writeFileSync(path.join(projectPath, '.prettierrc.json'), '{"semi":false}');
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
  ])('merges Prettier output $fmt with $routes', async ({ fmt, routes, expected = routes }) => {
    fs.writeFileSync(path.join(projectPath, '.prettierrc.json'), '{"semi":false}');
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
    // Vite+ prepends its empty block. One after a spread overrides the spread,
    // and the converted options would land before it and lose to it.
    ['follows a spread', '...{ fmt: { semi: true } },\n  fmt: {},'],
  ])('keeps Prettier when the fmt block %s', async (_name, properties) => {
    fs.writeFileSync(path.join(projectPath, '.prettierrc.json'), '{"semi":false}');
    const viteConfigPath = path.join(projectPath, 'vite.config.ts');
    const viteConfig = `import { defineConfig } from 'vite-plus';

export default defineConfig({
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

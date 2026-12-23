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
import { detectPrettierProject, migratePrettierToOxfmt } from '../migrator/prettier.ts';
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
});

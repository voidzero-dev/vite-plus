import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WorkspaceInfo } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import { readJsonFile } from '../../utils/json.ts';
import { readYamlFile } from '../../utils/yaml.ts';
import {
  collectRetainedImportDependencies,
  detectVitePlusBootstrapPending,
  ensureVitePlusBootstrap,
  rewriteMonorepo,
  rewriteMonorepoProject,
  rewriteStandaloneProject,
} from '../migrator.ts';
import { createMigrationReport } from '../report.ts';

describe('oxlint and oxfmt imports that migration keeps', () => {
  let root: string;

  const write = (filename: string, content: string | object) => {
    const file = path.join(root, filename);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  };
  const writeHook = (file: string, content: string, mode = 0o755) => {
    write(file, content);
    fs.chmodSync(path.join(root, file), mode);
  };
  const git = (...args: Array<string>) => execFileSync('git', args, { cwd: root });
  const read = (filename: string) => fs.readFileSync(path.join(root, filename), 'utf8');
  const devDependencies = (dir = '.') =>
    readJsonFile(path.join(root, dir, 'package.json')).devDependencies;
  const tools = () =>
    ['oxfmt', 'oxlint'].filter((name) => read('package.json').includes(`"${name}":`));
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

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-retained-oxc-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['oxlint', 'oxlint.config.ts', "import { defineConfig } from 'oxlint';"],
    ['oxlint', 'types.ts', "import type { OxlintConfig } from 'oxlint';"],
    ['oxlint', 'plugin.ts', "import { defineConfig, defineRule } from 'oxlint';"],
    ['oxlint', 'plugin.cjs', "const { RuleTester } = require('oxlint/plugins-dev');"],
    ['oxlint', 'run.mjs', "import.meta.resolve('oxlint/package.json');"],
    ['oxlint', 'oxlint.config.mjs', "/** @type {import('oxlint').OxlintConfig} */"],
    ['oxfmt', 'oxfmt.config.ts', "import { defineConfig } from 'oxfmt';"],
    ['oxfmt', 'format.mjs', "const { format } = await import('oxfmt');"],
    // The import rewrite skips these files, so every reference in them stays.
    ['oxlint', '.oxlint/index.mts', "import { defineConfig } from 'oxlint';"],
    ['oxlint', '.oxlint/rule.test.mts', "import { RuleTester } from 'oxlint/plugins-dev';"],
    ['oxfmt', 'src/Code.vue', "<script setup>import { format } from 'oxfmt';</script>"],
  ])('keeps the %s devDependency that %s uses: %s', (tool, filename, source) => {
    write('package.json', { devDependencies: { oxlint: '^1.0.0', oxfmt: '^0.84.0' } });
    write(filename, source);

    rewriteStandaloneProject(root, workspace(), true, true);

    expect(read(filename)).toBe(source);
    const unused = tool === 'oxlint' ? 'oxfmt' : 'oxlint';
    expect(devDependencies()).toHaveProperty(tool);
    expect(devDependencies()).not.toHaveProperty(unused);
    expect(devDependencies()).toHaveProperty('vite-plus');
  });

  it.each([
    ['oxlint', "import { defineRule } from 'oxlint';", 'vite-plus/lint/plugins'],
    ['oxfmt', "import { format } from 'oxfmt';", 'vite-plus/fmt'],
  ])('removes the %s devDependency after `%s` moves to %s', (tool, source, target) => {
    write('package.json', { devDependencies: { [tool]: '*' } });
    write('index.ts', source);

    rewriteStandaloneProject(root, workspace(), true, true);

    expect(read('index.ts')).toContain(`from '${target}'`);
    expect(devDependencies()).not.toHaveProperty(tool);
  });

  it('keeps the tool and its catalog entry only where the nearest package declares it', () => {
    write('pnpm-workspace.yaml', 'packages: [packages/*]\ncatalog: { oxlint: ^1.0.0 }\n');
    for (const dir of ['.', 'packages/app', 'packages/config', 'packages/lib']) {
      const declares = dir !== 'packages/app';
      write(path.join(dir, 'package.json'), {
        name: path.basename(dir),
        devDependencies: declares ? { oxlint: 'catalog:' } : {},
      });
    }
    write('packages/app/index.ts', "import { defineConfig } from 'oxlint';");
    write('packages/config/index.ts', "import { defineConfig } from 'oxlint';");

    rewriteMonorepo(workspace(['packages/app', 'packages/config', 'packages/lib']), true, true);

    expect(devDependencies()).toHaveProperty('oxlint', 'catalog:');
    expect(devDependencies('packages/config')).toMatchObject({
      oxlint: 'catalog:',
      'vite-plus': 'catalog:',
    });
    expect(devDependencies('packages/lib')).not.toHaveProperty('oxlint');
    expect(readYamlFile(path.join(root, 'pnpm-workspace.yaml'))).toHaveProperty('catalog.oxlint');
  });

  it('drops the root tool when a package outside the workspace supplies its own', () => {
    write('package.json', { devDependencies: { oxlint: '^1.0.0', oxfmt: '^0.84.0' } });
    write('fixtures/own/package.json', { devDependencies: { oxlint: '^1.0.0' } });
    write(
      'fixtures/own/index.ts',
      "import { defineConfig } from 'oxlint';\nimport { defineConfig as fmt } from 'oxfmt';",
    );

    rewriteStandaloneProject(root, workspace(), true, true);

    expect(devDependencies()).not.toHaveProperty('oxlint');
    expect(devDependencies()).toHaveProperty('oxfmt', '^0.84.0');
    expect(devDependencies('fixtures/own')).toEqual({ oxlint: '^1.0.0' });
  });

  it.each([
    ['keeps', null],
    ['removes', undefined],
  ])('%s the tool of a plugin API import when the lint rule is %s', (action, ruleConfig) => {
    write('package.json', { devDependencies: { oxlint: '^1.0.0' } });
    write('plugin.ts', "import { defineRule } from 'oxlint';");

    const { bundled } = collectRetainedImportDependencies({ rootDir: root }, ruleConfig);

    expect(bundled).toEqual(new Map(action === 'keeps' ? [[root, new Set(['oxlint'])]] : []));
  });

  // Windows has no such mode, and root can read every directory.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    ['keeps the tool and warns', '', { oxlint: '^1.0.0' }, 1],
    ['removes the tool when .gitignore excludes the directory', '.cache/\n', {}, 0],
  ])('with an unreadable hidden directory, %s', (_name, ignored, kept, warnings) => {
    write('package.json', { devDependencies: { oxlint: '^1.0.0' } });
    write('.gitignore', ignored);
    write('plugin.ts', "import { defineRule } from 'oxlint';");
    write('.cache/data.json', '{}');
    const cache = path.join(root, '.cache');
    const report = createMigrationReport();
    fs.chmodSync(cache, 0o000);
    try {
      rewriteStandaloneProject(root, workspace(), true, true, report);
    } finally {
      fs.chmodSync(cache, 0o755);
    }

    expect(read('plugin.ts')).toContain("from 'vite-plus/lint/plugins'");
    expect(devDependencies()).toEqual({ ...kept, 'vite-plus': expect.any(String) });
    expect(report.warnings).toHaveLength(warnings);
    expect(report.warnings.every((warning) => warning.includes('.cache'))).toBe(true);
  });

  it('keeps the tool in a package that joins an existing workspace', () => {
    write('package.json', { devDependencies: { oxlint: '^1.0.0' } });
    write('oxlint.config.ts', "import { defineConfig } from 'oxlint';");

    rewriteMonorepoProject(root, PackageManager.pnpm, { skipStagedMigration: true, silent: true });

    expect(devDependencies()).toEqual({ oxlint: '^1.0.0', 'vite-plus': 'catalog:' });
  });

  it('keeps the tools in an existing Vite+ project and has nothing to change afterwards', () => {
    write('package.json', {
      devDependencies: { oxfmt: '^0.84.0', oxlint: '^1.0.0', 'vite-plus': 'latest' },
    });
    write('oxlint.config.ts', "import { defineConfig } from 'oxlint';");
    const pending = () =>
      detectVitePlusBootstrapPending(
        root,
        PackageManager.pnpm,
        [],
        '12.11.2',
        collectRetainedImportDependencies({ rootDir: root }, undefined),
      );
    expect(pending()).toBe(true);

    ensureVitePlusBootstrap(
      workspace(),
      undefined,
      collectRetainedImportDependencies({ rootDir: root }, undefined),
    );

    expect(devDependencies()).toHaveProperty('oxlint', '^1.0.0');
    expect(devDependencies()).not.toHaveProperty('oxfmt');
    expect(pending()).toBe(false);
  });

  describe('that a kept lint-staged command runs', () => {
    const DEV_DEPENDENCIES = { 'lint-staged': '^17', oxfmt: '^0.84.0', oxlint: '^1.0.0' };

    it.each<[string, object, Record<string, string>, Array<string>]>([
      [
        'package.json',
        { 'lint-staged': { '*.ts': 'oxlint --fix -c oxlint.config.ts' } },
        {
          'oxlint.config.ts':
            "import { defineConfig } from 'oxlint';\nexport default defineConfig({});",
        },
        ['oxlint'],
      ],
      [
        '.lintstagedrc.json',
        {},
        { '.lintstagedrc.json': '{ "*.ts": ["oxlint --fix", "pnpm exec oxfmt"] }' },
        ['oxfmt', 'oxlint'],
      ],
      [
        'lint-staged.config.mjs',
        {},
        { 'lint-staged.config.mjs': "export default { '*.ts': (files) => `oxfmt ${files}` };" },
        ['oxfmt'],
      ],
      ['no command', { 'lint-staged': { '*.ts': 'pnpm run oxlint' } }, {}, []],
    ])('keeps the tools in %s', (_name, pkg, files, expected) => {
      write('package.json', { devDependencies: DEV_DEPENDENCIES, ...pkg });
      write('pnpm-workspace.yaml', 'catalog: { oxlint: ^1.0.0 }\n');
      for (const [file, content] of Object.entries(files)) {
        write(file, content);
      }

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(expected);

      // An upgrade keeps them too.
      const retained = collectRetainedImportDependencies({ rootDir: root }, undefined);
      ensureVitePlusBootstrap(workspace(), undefined, retained);
      expect(tools()).toEqual(expected);
    });

    it('keeps the tool and its catalog entry where a workspace package gets it', () => {
      write('pnpm-workspace.yaml', 'packages: [packages/*]\ncatalog: { oxlint: ^1.0.0 }\n');
      write('package.json', { devDependencies: { oxlint: 'catalog:' } });
      write('packages/app/package.json', { name: 'app', 'lint-staged': { '*': 'oxlint' } });
      write('packages/lib/package.json', { name: 'lib', devDependencies: { oxlint: 'catalog:' } });

      rewriteMonorepo(workspace(['packages/app', 'packages/lib']), true, true);

      expect(devDependencies()).toHaveProperty('oxlint', 'catalog:');
      expect(devDependencies('packages/lib')).not.toHaveProperty('oxlint');
      expect(readYamlFile(path.join(root, 'pnpm-workspace.yaml'))).toHaveProperty('catalog.oxlint');
    });

    it('removes the tool when migration moves the commands to vite.config.ts', () => {
      write('package.json', {
        devDependencies: DEV_DEPENDENCIES,
        'lint-staged': { '*.ts': 'oxlint --fix' },
      });

      rewriteStandaloneProject(root, workspace(), false, true);

      expect(read('vite.config.ts')).toContain('vp lint --fix');
      expect(devDependencies()).not.toHaveProperty('oxlint');
    });
  });

  describe('that a kept Git hook runs', () => {
    beforeEach(() => {
      git('init', '-q');
      write('package.json', { devDependencies: { oxfmt: '^0.84.0', oxlint: '^1.0.0' } });
    });

    it.each([
      ['a path', './node_modules/.bin/oxfmt --check index.js', ['oxfmt']],
      [
        'a path from the root',
        '"$(git rev-parse --show-toplevel)"/node_modules/.bin/oxlint',
        ['oxlint'],
      ],
      ['npx', 'npx --no-install oxfmt --check . && npx oxlint', ['oxfmt', 'oxlint']],
      ['a name', 'export PATH="$PWD/node_modules/.bin:$PATH"\noxlint .', ['oxlint']],
      ['no tool', 'npm test\necho oxfmt', []],
    ])('keeps the tools that it runs by %s', (_name, command, expected) => {
      writeHook('.git/hooks/pre-commit', `#!/bin/sh\n${command}\n`);

      rewriteStandaloneProject(root, workspace(), true, true);
      expect(tools()).toEqual(expected);

      // An upgrade keeps them too.
      const retained = collectRetainedImportDependencies({ rootDir: root }, undefined);
      ensureVitePlusBootstrap(workspace(), undefined, retained);
      expect(tools()).toEqual(expected);
    });

    const run = './node_modules/.bin/oxfmt --check {staged_files}';
    it.each([
      ['lefthook.yml', `pre-commit:\n  jobs:\n    - run: ${run}\n`],
      ['.lefthook.toml', `[pre-commit.commands.fmt]\nrun = "${run}"\n`],
      ['lefthook-local.toml', `[[pre-commit.jobs]]\nrun = '''\nset -e\n${run}\n'''\n`],
      ['lefthook.json', { 'pre-commit': { commands: { fmt: { run } } } }],
      [
        '.config/lefthook.jsonc',
        `{\n  // Format\n  "pre-commit": { "jobs": [{ "run": "${run}" }], },\n}`,
      ],
      [
        '.pre-commit-config.yaml',
        'repos:\n  - repo: local\n    hooks:\n      - { id: fmt, language: system, entry: npx oxfmt }\n',
      ],
      [
        'prek.toml',
        '[[repos]]\nrepo = "local"\nhooks = [\n  { id = "fmt", language = "system", entry = "npx --no-install oxfmt --check" },\n]\n',
      ],
    ])('keeps the tool in the hook tool config %s', (file, config) => {
      write(file, config);

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(['oxfmt']);
    });

    it.each([
      ['simple-git-hooks', { 'pre-commit': 'npx oxfmt --check .' }],
      ['gitHooks', { 'pre-commit': 'oxfmt --check .' }],
      ['husky', { hooks: { 'pre-commit': 'oxfmt --check .' } }],
    ])('keeps the tool in the package.json field %s', (field, hooks) => {
      write('package.json', { devDependencies: { oxfmt: '^0.84.0' }, [field]: hooks });

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(['oxfmt']);
    });

    it('keeps the tool in a Lefthook config from a package', () => {
      write('lefthook.yml', 'extends: [node_modules/@acme/hooks/lefthook.yml]\n');
      write(
        'node_modules/@acme/hooks/lefthook.yml',
        'pre-commit: { jobs: [{ run: npx oxfmt --check . }] }\n',
      );

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(['oxfmt']);
    });

    it('keeps the tool in a script that pre-commit runs', () => {
      write('format.sh', 'npx oxfmt --check .\n');
      write(
        '.pre-commit-config.yaml',
        'repos: [{ repo: local, hooks: [{ id: fmt, language: script, entry: format.sh }] }]\n',
      );

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(['oxfmt']);
    });

    it('keeps the tool in a config that Lefthook extends', () => {
      write('lefthook.yml', 'extends: [config/*.yml]\n');
      write(
        'config/hooks.yml',
        'pre-commit: { jobs: [{ root: packages/app, run: npx oxfmt --check . }] }\n',
      );
      write('packages/app/package.json', { name: 'app', devDependencies: { oxfmt: '^0.84.0' } });

      rewriteMonorepo(workspace(['packages/app']), true, true);

      expect(devDependencies('packages/app')).toHaveProperty('oxfmt');
      expect(tools()).toEqual([]);
    });

    it('keeps the tool in a Lefthook script', () => {
      write('lefthook.toml', '[pre-commit.scripts."format"]\nrunner = "sh"\n');
      write('.lefthook/pre-commit/format', 'npx oxfmt --check .\n');

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(['oxfmt']);
    });

    it.each([
      [
        'env',
        'env: { PATH: "./node_modules/.bin:$PATH" }\n      run: oxfmt --check {staged_files}',
      ],
      ['run', 'run: PATH="./node_modules/.bin:$PATH" oxfmt --check {staged_files}'],
      ['the shell of the user', 'run: oxfmt --check {staged_files}'],
      ['a variable', 'run: |\n        BIN=./node_modules/.bin\n        "$BIN/oxfmt" --check .'],
    ])('keeps the tool that Lefthook finds on the PATH from %s', (_name, command) => {
      write('lefthook.yml', `pre-commit:\n  commands:\n    fmt:\n      ${command}\n`);

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(['oxfmt']);
    });

    it.each([
      ['sh', 'sh scripts/check.sh'],
      ['bash with options', 'bash -eu -o pipefail ./scripts/check.sh "$@"'],
      ['source', '. ./scripts/check.sh'],
      ['its path', './scripts/check.sh'],
      ['exec', 'exec scripts/check.sh'],
      ['a path from the root', '"$(git rev-parse --show-toplevel)/scripts/check.sh"'],
      ['a path from the hook', 'sh "$(dirname -- "$0")/../../scripts/check.sh"'],
      [
        'a variable for the root',
        'ROOT=$(git rev-parse --show-toplevel)\n"$ROOT/scripts/check.sh"',
      ],
      [
        'a variable for the hook',
        'DIR="$(cd "$(dirname "$0")" && pwd)"\n. "${DIR}/../../scripts/check.sh"',
      ],
      ['another script', 'sh scripts/start.sh'],
      ['a script in JavaScript', 'node scripts/start.mjs'],
      ['a package.json script', 'npm run check'],
      ['a package.json script for the package manager', 'pnpm --silent check'],
      ['npm run-script', 'npm run-script check'],
      ['node --run', 'node --run check'],
      ['run-s', 'npx run-s "check:*"'],
      ['concurrently', 'npx concurrently npm:check'],
      ['a path from the working directory', 'sh "$(pwd)/scripts/check.sh"'],
      ['lint-staged', 'npx lint-staged'],
    ])('keeps the tool in a local script that the hook runs by %s', (_name, command) => {
      write('package.json', {
        devDependencies: { oxfmt: '^0.84.0', oxlint: '^1.0.0' },
        scripts: { check: 'npm run check:format', 'check:format': 'oxlint && sh scripts/check.sh' },
        'lint-staged': command.endsWith('lint-staged')
          ? { '*.js': 'sh scripts/check.sh' }
          : undefined,
      });
      write('scripts/check.sh', '#!/bin/sh\n./node_modules/.bin/oxfmt --check .\n');
      // Both files start each other.
      write('scripts/start.sh', 'sh scripts/start.sh\nnode ./scripts/start.mjs\n');
      write(
        'scripts/start.mjs',
        "import { execSync } from 'node:child_process';\nexecSync('sh scripts/start.sh && sh scripts/check.sh');\n",
      );
      writeHook('.git/hooks/pre-commit', `#!/bin/sh\n${command}\n`);

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(['oxfmt']);
    });

    it.each([
      ['npx lint-staged --config checks.json', 'checks.json'],
      ['npx lint-staged -c=config/checks.yml', 'config/checks.yml'],
      ['node node_modules/lint-staged/bin/lint-staged.js -c checks.mjs', 'checks.mjs'],
      ['npm run staged', 'packages/app/checks'],
      ['npm run lint-staged -- --config checks.json', 'checks.json'],
      ['pnpm lint-staged --config checks.json', 'checks.json'],
      ['npx nano-staged --config checks.json', 'checks.json'],
    ])('keeps the tool in the config that %s selects', (command, file) => {
      write('package.json', {
        devDependencies: { oxfmt: '^0.84.0' },
        scripts: {
          staged: 'cd packages/app && lint-staged --config=checks',
          'lint-staged': 'lint-staged',
        },
      });
      const rules = '{ "*.js": "oxfmt --check" }';
      write(file, file.endsWith('.mjs') ? `export default ${rules};` : rules);
      writeHook('.git/hooks/pre-commit', `#!/bin/sh\n${command}\n`);

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(['oxfmt']);
    });

    it.each([
      ['src/.lintstagedrc.json', '{ "*.js": "oxfmt --check" }'],
      ['src/lint-staged.config.mjs', "export default { '*.js': () => 'oxfmt --check' };"],
      ['src/package.yaml', 'lint-staged: { "*.js": oxfmt --check }\n'],
      ['src/.lintstagedrc', '"*.js": [oxfmt --check]\n'],
      ['.nano-staged.json', '{ "*.js": "oxfmt --check" }'],
      ['.huskyrc', '{ "hooks": { "pre-commit": "oxfmt --check ." } }'],
    ])('keeps the tool in %s', (file, content) => {
      write(file, content);
      writeHook('.git/hooks/pre-commit', '#!/bin/sh\nnpx lint-staged\n');

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(['oxfmt']);
    });

    it.each([
      ['a single config', undefined, ['.', 'packages/app']],
      ['a config in each package', { '*.js': 'oxfmt' }, ['packages/app', 'packages/lib']],
    ])('keeps the tool where lint-staged runs it with %s', (_name, rules, expected) => {
      const pkg = { devDependencies: { oxfmt: '^0.84.0' } };
      write('package.json', { name: 'root', ...pkg });
      write('packages/app/package.json', {
        name: 'app',
        'lint-staged': { '*.js': 'oxfmt' },
        ...pkg,
      });
      write('packages/lib/package.json', { name: 'lib', 'lint-staged': rules, ...pkg });
      writeHook('.git/hooks/pre-commit', '#!/bin/sh\nnpx lint-staged\n');

      rewriteMonorepo(workspace(['packages/app', 'packages/lib']), true, true);

      const declaring = ['.', 'packages/app', 'packages/lib'].filter((dir) =>
        read(`${dir}/package.json`).includes('"oxfmt":'),
      );
      expect(declaring).toEqual(expected);
    });

    it.each([
      ['the tool of the workspace', undefined, 'npx lint-staged', ['oxfmt']],
      ['its own tool', { oxfmt: '^0.84.0' }, 'npx lint-staged', []],
      ['a config that nothing reads', undefined, 'npm test', []],
      ['a config that lint-staged ignores', undefined, 'npx lint-staged -c checks.json', []],
    ])(
      'checks a project outside the workspace packages with %s',
      (_name, devDependencies, command, expected) => {
        for (const dir of ['client', 'server']) {
          write(`${dir}/package.json`, { name: dir, devDependencies });
          write(`${dir}/.lintstagedrc.json`, { '*.js': 'oxfmt --check' });
        }
        writeHook('.git/hooks/pre-commit', `#!/bin/sh\n${command}\n`);

        rewriteStandaloneProject(root, workspace(), true, true);

        expect(tools()).toEqual(expected);
      },
    );

    it('keeps the tool in a lint-staged config above the project', () => {
      write('.lintstagedrc.json', { '*.js': 'oxfmt --check' });
      write('app/package.json', { name: 'app', devDependencies: { oxfmt: '^0.84.0' } });
      writeHook('.git/hooks/pre-commit', '#!/bin/sh\ncd app && npx lint-staged\n');
      const rootDir = path.join(root, 'app');

      rewriteStandaloneProject(rootDir, { ...workspace(), rootDir }, true, true);

      expect(devDependencies('app')).toHaveProperty('oxfmt');
    });

    it('keeps the tool in a lint-staged config if Git cannot list the files', () => {
      write('package.json', {
        devDependencies: { oxfmt: '^0.84.0' },
        'lint-staged': { '*.js': 'oxfmt --check' },
      });
      writeHook('.git/hooks/pre-commit', '#!/bin/sh\nnpx lint-staged\n');
      write('.git/index', 'invalid');

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(['oxfmt']);
    });

    it('reads a package.json script for each set of arguments', () => {
      write('package.json', {
        devDependencies: { oxfmt: '^0.84.0' },
        scripts: { 'with-env': 'dotenv -e .env --', again: 'npm run again -- again' },
      });
      writeHook(
        '.git/hooks/pre-commit',
        '#!/bin/sh\nnpm run again\npnpm with-env node check.js\npnpm with-env oxfmt --check .\n',
      );

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(['oxfmt']);
    });

    it.each(['precheck', 'check', 'postcheck'])(
      'keeps the tool in the package.json script %s that runs with the script of the hook',
      (name) => {
        write('package.json', {
          devDependencies: { oxfmt: '^0.84.0' },
          scripts: {
            check: 'node --check index.js',
            [name]: 'sh check.sh',
            preprecheck: 'npx oxlint',
          },
        });
        write('check.sh', 'npm run check\npnpm exec oxfmt --check index.js\n');
        writeHook('.git/hooks/pre-commit', '#!/bin/sh\npnpm run check\n');

        rewriteStandaloneProject(root, workspace(), true, true);

        expect(tools()).toEqual(['oxfmt']);
      },
    );

    it('keeps the tool in a script from the `source_dir` of Lefthook', () => {
      write('lefthook.yml', 'extends: config/hooks.yml\n');
      write(
        'config/hooks.yml',
        'source_dir: .hooks\npre-commit: { scripts: { fmt.sh: { runner: bash } } }\n',
      );
      write('.hooks/pre-commit/fmt.sh', 'npx oxfmt --check .\n');

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(['oxfmt']);
    });

    it.each([
      ['npx --no-install oxfmt --check .', ['oxfmt']],
      // Migration changes this script to `vp fmt`.
      ['oxfmt --check .', []],
    ])('checks a package.json script that the hook runs: %s', (check, expected) => {
      write('package.json', { devDependencies: { oxfmt: '^0.84.0' }, scripts: { check } });
      writeHook('.git/hooks/pre-commit', '#!/bin/sh\nnpm run check\n');

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(expected);
    });

    it.each(["'sh scripts/check.sh'", "() => './scripts/check.sh'", "() => 'pnpm run check'"])(
      'keeps the tool that a lint-staged config in JavaScript runs through %s',
      (command) => {
        write('package.json', {
          devDependencies: { oxfmt: '^0.84.0' },
          scripts: { check: './scripts/check.sh' },
        });
        write('scripts/check.sh', './node_modules/.bin/oxfmt --check "$@"\n');
        write('lint-staged.config.mjs', `export default { '*.js': ${command} };`);

        rewriteStandaloneProject(root, workspace(), true, true);

        expect(tools()).toEqual(['oxfmt']);
      },
    );

    it.each([
      ['lint-staged.config.mjs', "import rules from './rules.mjs';\nexport default rules;"],
      ['lint-staged.config.mjs', "export { default } from './rules.mjs';"],
      ['scripts/check.mjs', "import '../node_modules/oxfmt/bin/oxfmt.js';"],
      ['scripts/check.mjs', "await import('../node_modules/oxfmt/dist/cli.js');"],
    ])('keeps the tool that %s imports: %s', (file, code) => {
      write('package.json', { devDependencies: { oxfmt: '^0.84.0' } });
      write('rules.mjs', "export default { '*.js': 'oxfmt --check' };");
      write(file, code);
      writeHook('.git/hooks/pre-commit', '#!/bin/sh\nnpx lint-staged\nnode scripts/check.mjs\n');

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(['oxfmt']);
    });

    it.each([
      ["execSync('npm run check');", ['oxfmt']],
      ["spawnSync('oxfmt', ['--check', '.']);", ['oxfmt']],
      ["execSync('oxfmt --check .');", ['oxfmt']],
      [
        "for (const { args } of [{ name: 'oxfmt', args: ['run', 'fmt'] }]) spawnSync('npm', args);",
        [],
      ],
    ])('reads the commands in a script that the hook runs: %s', (code, expected) => {
      write('package.json', {
        devDependencies: { oxfmt: '^0.84.0' },
        scripts: { check: 'sh check.sh', fmt: 'oxfmt' },
      });
      write('check.sh', 'npx oxfmt --check .\n');
      write('scripts/check.mjs', code);
      writeHook('.git/hooks/pre-commit', '#!/bin/sh\nnode scripts/check.mjs\n');

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(expected);
    });

    it.each([
      ['a program', 'bin/lefthook', '\0\nnpx oxfmt\n'],
      ['a large file', 'bin/yarn', `npx oxfmt\n${'#\n'.repeat(250_000)}`],
      ['a document', 'docs/format.md', 'npx oxfmt\n'],
    ])('does not read %s as a script', (_name, file, content) => {
      write(file, content);
      writeHook('.git/hooks/pre-commit', `#!/bin/sh\n./${file} run\nenv ./${file}\n`);

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual([]);
    });

    it('keeps the type-aware backend of Oxlint', () => {
      write('package.json', {
        devDependencies: { oxlint: '^1.0.0', 'oxlint-tsgolint': '^7.0.0', oxfmt: '^0.84.0' },
      });
      writeHook('.git/hooks/pre-commit', '#!/bin/sh\nnpx oxlint --type-aware\n');

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(devDependencies()).toMatchObject({ oxlint: '^1.0.0', 'oxlint-tsgolint': '^7.0.0' });
      expect(devDependencies()).not.toHaveProperty('oxfmt');
    });

    it.each([
      'format -w app',
      'format --workspace=app',
      'format --workspaces',
      'format --prefix packages/app',
    ])('keeps the tool of a package that the hook runs by npm run %s', (command) => {
      write('package.json', { name: 'root' });
      const pkg = { scripts: { format: 'npx oxfmt' }, devDependencies: { oxfmt: '^0.84.0' } };
      write('packages/app/package.json', { name: 'app', ...pkg });
      write('packages/other/package.json', { name: 'other', ...pkg, scripts: {} });
      writeHook('.git/hooks/pre-commit', `#!/bin/sh\nnpm run ${command} -- -w other\n`);

      rewriteMonorepo(workspace(['packages/app', 'packages/other']), true, true);

      expect(devDependencies('packages/app')).toHaveProperty('oxfmt');
      expect(devDependencies('packages/other')).not.toHaveProperty('oxfmt');
    });

    // `packages/app` and `packages/web` have the script and the config, and the root has neither.
    it.each([
      ['pnpm --filter app exec lint-staged --config checks.json', ['app']],
      ['pnpm --filter app -C packages exec lint-staged --config checks.json', ['app']],
      ['pnpm --filter app --filter web exec lint-staged --config checks.json', ['app', 'web']],
      ['pnpm -r --filter=./packages/web exec sh check.sh', ['web']],
      ['pnpm -r exec ./check.sh', ['app', 'web']],
      ['yarn workspace app lint-staged --config checks.json', ['app']],
      ['npm exec --workspace web -- lint-staged --config checks.json', ['web']],
      ["npx -c 'lint-staged --config checks.json' -w app", ['app']],
      // npm runs this in the root, with the program of the package.
      ['npx --prefix packages/app lint-staged --config packages/web/checks.json', ['app']],
      ['npx --prefix packages/app lint-staged --config checks.json', []],
      // `--cwd` moves the commands, but not the path of the config.
      ['npx lint-staged --cwd packages/app --config packages/web/checks.json', ['app']],
      ['npx lint-staged -c packages/app/script.json --cwd=packages/app', ['app']],
      ['npm exec lint-staged -- --cwd packages/app --config packages/web/checks.json', ['app']],
      ['npx lint-staged --cwd packages/app --config checks.json', []],
      ['cd packages && npx lint-staged --cwd web --config app/checks.json', ['web']],
    ])('keeps the tool in the packages where the hook runs %s', (command, expected) => {
      const packages = ['app', 'lib', 'web'];
      write('package.json', { name: 'root', private: true });
      for (const name of packages) {
        write(`packages/${name}/package.json`, { name, devDependencies: { oxfmt: '^0.84.0' } });
      }
      for (const name of ['app', 'web']) {
        write(`packages/${name}/checks.json`, { '*.js': 'oxfmt --check' });
        write(`packages/${name}/script.json`, { '*.js': 'sh check.sh' });
        write(`packages/${name}/check.sh`, 'npx oxfmt --check .\n');
      }
      writeHook('.git/hooks/pre-commit', `#!/bin/sh\n${command}\n`);

      rewriteMonorepo(workspace(packages.map((name) => `packages/${name}`)), true, true);

      const declaring = packages.filter((name) =>
        read(`packages/${name}/package.json`).includes('"oxfmt":'),
      );
      expect(declaring).toEqual(expected);
    });

    // Below `tools`, two directories have a config. The commands in the other one are never used.
    it.each([
      ['cd tools && npx lint-staged', ['tools/a', 'tools/b']],
      ['npx lint-staged --cwd tools', ['tools']],
      ['npx lint-staged --cwd tools/a', ['tools/a']],
      ['npx lint-staged --cwd tools/c', ['tools/c']],
    ])('runs the lint-staged configs that %s finds in %j', (command, expected) => {
      const packages = ['tools', 'tools/a', 'tools/b', 'tools/c'];
      write('package.json', { name: 'root', private: true });
      for (const dir of packages) {
        write(`${dir}/package.json`, { name: dir, devDependencies: { oxfmt: '^0.84.0' } });
      }
      const config = { '*.js': 'sh check.sh' };
      for (const file of ['tools/a/lib/.lintstagedrc', 'tools/b/lib/.lintstagedrc']) {
        write(file, config);
      }
      if (command.endsWith('tools/c')) {
        write('.lintstagedrc', config);
      }
      for (const dir of [...packages, 'tools/a/lib', 'tools/b/lib']) {
        write(`${dir}/check.sh`, 'npx oxfmt --check .\n');
      }
      writeHook('.git/hooks/pre-commit', `#!/bin/sh\n${command}\n`);

      rewriteMonorepo(workspace(packages), true, true);

      expect(packages.filter((dir) => read(`${dir}/package.json`).includes('"oxfmt":'))).toEqual(
        expected,
      );
    });

    it('ignores a local script that the hook only names', () => {
      write('scripts/check.sh', 'npx oxfmt --check .\n');
      writeHook(
        '.git/hooks/pre-commit',
        '#!/bin/sh\ngit add scripts/check.sh\ncat scripts/check.sh\n',
      );

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual([]);
    });

    it('ignores a hook tool config that is not valid', () => {
      write('lefthook.toml', '[pre-commit\nrun = "npx oxfmt"\n');

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual([]);
    });

    it('keeps Vitest where the project declares it', () => {
      writeHook('.git/hooks/pre-push', '#!/bin/sh\nnpx vitest run\n');

      expect(collectRetainedImportDependencies({ rootDir: root }, undefined).vitest).toEqual(
        new Set(),
      );

      write('package.json', { devDependencies: { vitest: '^5.0.0' } });
      rewriteStandaloneProject(root, workspace(), true, true);
      expect(devDependencies()).toHaveProperty('vitest');

      // An upgrade keeps it too.
      const retained = collectRetainedImportDependencies({ rootDir: root }, undefined);
      expect(retained.vitest).toEqual(new Set([root]));
      ensureVitePlusBootstrap(workspace(), undefined, retained);
      expect(devDependencies()).toHaveProperty('vitest');
    });

    it.each([
      ['package.json', { '*.js': 'vitest related --run' }],
      ['.lintstagedrc.json', { '*.js': ['vitest related --run'] }],
    ])('keeps Vitest that a lint-staged rule in %s runs', (file, rules) => {
      const pkg = { devDependencies: { vitest: '^5.0.0', 'lint-staged': '^17' } };
      write('package.json', { ...pkg, 'lint-staged': rules });
      if (file !== 'package.json') {
        write('package.json', pkg);
        write(file, rules);
      }
      writeHook('.git/hooks/pre-commit', '#!/bin/sh\n./node_modules/.bin/lint-staged\n');

      rewriteStandaloneProject(root, workspace(), true, true);
      expect(devDependencies()).toHaveProperty('vitest');

      // An upgrade keeps it too.
      const retained = collectRetainedImportDependencies({ rootDir: root }, undefined);
      expect(retained.vitest).toEqual(new Set([root]));
    });

    it('reads the directory in core.hooksPath instead of .git/hooks', () => {
      git('config', 'core.hooksPath', '.githooks');
      writeHook('.githooks/pre-push', '#!/bin/sh\nnpx oxlint\n');
      writeHook('.git/hooks/pre-commit', '#!/bin/sh\nnpx oxfmt\n');

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(['oxlint']);
    });

    it.each([
      ['.husky/_', '.husky'],
      ['.config/husky/_', '.config/husky'],
      ['.vite-hooks/_', '.vite-hooks'],
      // Git does not use the hooks before the first install in a clone.
      [undefined, '.husky'],
    ])('reads the hooks next to the launchers (core.hooksPath: %s)', (hooksPath, directory) => {
      if (hooksPath) {
        git('config', 'core.hooksPath', hooksPath);
        writeHook(`${hooksPath}/pre-commit`, '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n');
      }
      // The launcher runs the hook with `sh`, so it needs no execute bit.
      writeHook(`${directory}/pre-commit`, 'npx oxfmt --check .\n', 0o644);

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual(['oxfmt']);
    });

    it.each(['prepare', 'postinstall'])(
      'reads the hooks in the directory of `vp config` in the %s script before the first install',
      (name) => {
        const pkg = JSON.parse(read('package.json'));
        const scripts = { [name]: 'vp config --hooks-dir .config/hooks' };
        write('package.json', { ...pkg, scripts });
        writeHook('.config/hooks/pre-commit', 'oxlint .\n', 0o644);

        rewriteStandaloneProject(root, workspace(), true, true);

        expect(tools()).toEqual(['oxlint']);
      },
    );

    it('keeps the tool in the workspace package that it runs in', () => {
      write('packages/app/package.json', { name: 'app', devDependencies: { oxfmt: '^0.84.0' } });
      writeHook('.git/hooks/pre-commit', '#!/bin/sh\ncd packages/app\nnpx oxfmt --check .\n');

      rewriteMonorepo(workspace(['packages/app']), true, true);

      expect(devDependencies('packages/app')).toHaveProperty('oxfmt');
      expect(tools()).toEqual([]);
    });

    const command = 'npx --no-install oxfmt --check index.js';
    it.each([
      ['root', `root: packages/app/\n      run: ${command}`],
      ['cd', `run: cd packages/app && ${command}`],
      ['root of a group', `root: packages/app\n      group: { jobs: [{ run: ${command} }] }`],
      [
        'an inner root',
        `root: docs\n      group: { jobs: [{ root: packages/app, run: ${command} }] }`,
      ],
    ])('keeps the tool in the package that Lefthook selects with %s', (_name, job) => {
      write('packages/app/package.json', { name: 'app', devDependencies: { oxfmt: '^0.84.0' } });
      write('lefthook.yml', `pre-commit:\n  jobs:\n    - name: fmt\n      ${job}\n`);

      rewriteMonorepo(workspace(['packages/app']), true, true);

      expect(devDependencies('packages/app')).toHaveProperty('oxfmt');
      expect(tools()).toEqual([]);
    });

    it.each([
      ['in the root', 'npx --no-install oxfmt --check .'],
      ['on the PATH', 'PATH="packages/app/node_modules/.bin:$PATH" oxfmt --check .'],
    ])('keeps the tool of a package that the hook finds %s', (_name, hook) => {
      write('packages/app/package.json', { name: 'app', devDependencies: { oxfmt: '^0.84.0' } });
      write('package.json', { name: 'root' });
      writeHook('.git/hooks/pre-commit', `#!/bin/sh\n${hook}\n`);

      rewriteMonorepo(workspace(['packages/app']), true, true);

      expect(devDependencies('packages/app')).toHaveProperty('oxfmt');
    });

    it('reads the hook tool config of the repository for a project in a subdirectory', () => {
      const project = path.join(root, 'app');
      write('app/package.json', { devDependencies: { oxfmt: '^0.84.0' } });
      write('lefthook.toml', `[[pre-commit.jobs]]\nroot = "app/"\nrun = "${command}"\n`);

      const { bundled } = collectRetainedImportDependencies({ rootDir: project }, undefined);

      expect(bundled).toEqual(new Map([[project, new Set(['oxfmt'])]]));
    });

    it.each([
      'cd "$(git rev-parse --show-toplevel)/app" && npx oxfmt --check .',
      'ROOT=$(git rev-parse --show-toplevel)\ncd "$ROOT/app"\nnpx oxfmt --check .',
      'ROOT=$(git rev-parse --show-toplevel)\n"$ROOT/app/node_modules/.bin/oxfmt" --check .',
      'cd "$(git rev-parse --show-toplevel)" && sh scripts/check.sh',
    ])('reads a hook of the repository for a project in a subdirectory: %j', (hook) => {
      const project = path.join(root, 'app');
      fs.rmSync(path.join(root, 'package.json'));
      write('app/package.json', { devDependencies: { oxfmt: '^0.84.0' } });
      write('scripts/check.sh', 'cd app\nnpx oxfmt --check .\n');
      writeHook('.git/hooks/pre-commit', `#!/bin/sh\n${hook}\n`);

      const { bundled } = collectRetainedImportDependencies({ rootDir: project }, undefined);

      expect(bundled).toEqual(new Map([[project, new Set(['oxfmt'])]]));
    });

    it.skipIf(process.platform === 'win32')('ignores a hook that is not executable', () => {
      writeHook('.git/hooks/pre-commit', '#!/bin/sh\nnpx oxfmt\n', 0o644);

      rewriteStandaloneProject(root, workspace(), true, true);

      expect(tools()).toEqual([]);
    });

    it('removes the tool when Vite+ hooks replace the hook', () => {
      writeHook('.git/hooks/pre-commit', '#!/bin/sh\nnpx oxfmt\n');

      rewriteStandaloneProject(root, workspace(), false, true);

      expect(tools()).toEqual([]);
    });
  });
});

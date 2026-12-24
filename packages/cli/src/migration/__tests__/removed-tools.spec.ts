import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { JsonObject } from '../../utils/json.ts';
import { warnRemovedToolUses } from '../migrator/removed-tools.ts';
import { collectProjectDependencyNames } from '../migrator/source-scan.ts';
import { createMigrationReport } from '../report.ts';

describe('warnRemovedToolUses', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-removed-tools-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function write(file: string, content: string | JsonObject) {
    const target = path.join(rootDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  }

  /** Write `files`, apply the manifests in `migrated`, and return the files each tool lists. */
  function warnings(
    files: Record<string, string | JsonObject>,
    migrated: Record<string, JsonObject> = { 'package.json': {} },
    packages: Array<string> = [],
  ) {
    for (const [file, content] of Object.entries(files)) {
      write(file, content);
    }
    const workspace = packages.map((dir) => ({ path: dir }));
    const before = collectProjectDependencyNames(rootDir, workspace);
    for (const [file, content] of Object.entries(migrated)) {
      write(file, content);
    }
    const report = createMigrationReport();
    warnRemovedToolUses(before, report);
    return report.warnings.map((warning) =>
      warning.replaceAll(`${path.relative(process.cwd(), rootDir).replaceAll('\\', '/')}/`, ''),
    );
  }

  const tools = {
    devDependencies: Object.fromEntries(
      ['oxlint', 'eslint', 'oxfmt', 'prettier', 'tsdown', 'tsup'].map((name) => [name, '*']),
    ),
  };

  it.each([
    ['scripts/a.mjs', "execFileSync(path.join(root, 'node_modules/.bin/oxfmt'), [file]);"],
    ['scripts/a.mjs', "const bin = path.join(root, 'node_modules', '.bin', 'oxfmt');"],
    ['bench/run.ts', "spawnSync('node', ['node_modules/oxfmt/bin/oxfmt', file]);"],
    ['scripts/a.mjs', "const pkg = require.resolve('oxfmt/package.json');"],
    ['scripts/a.mjs', "spawn.sync('pnpm', ['exec', 'oxfmt', '--write', file]);"],
    ['scripts/a.mjs', 'execSync(`pnpm oxfmt ${file}`);'],
    ['bump.config.ts', "export default { execute: ['npx oxfmt --write package.json'] };"],
    ['scripts/format', '#!/bin/sh\ngit ls-files | xargs ./node_modules/.bin/oxfmt\n'],
    ['.githooks/pre-commit', '#!/bin/sh\nnpx --no-install oxfmt --check\n'],
    ['.github/workflows/ci.yml', 'steps:\n  - run: pnpm --filter app exec oxfmt --check .\n'],
    ['.github/workflows/ci.yml', 'steps:\n  - run: |\n      pnpm build\n      yarn oxfmt src\n'],
    ['Dockerfile', 'RUN pnpm install \\\n  && npm exec oxfmt .\n'],
    ['Dockerfile', 'RUN npx oxfmt .\n'],
    ['Makefile', 'fmt:\n\t@pnpm exec oxfmt .\n'],
    ['package.json', { ...tools, scripts: { fmt: 'node node_modules/oxfmt/bin/oxfmt .' } }],
    ['package.json', { ...tools, scripts: { fmt: 'pnpm --workspace-root exec oxfmt .' } }],
  ])('reports a use in %s: %s', (file, content) => {
    const { scripts = {} } = typeof content === 'string' ? {} : content;
    expect(
      warnings({ 'package.json': tools, [file]: content }, { 'package.json': { scripts } }),
    ).toEqual([
      `Migration removed oxfmt, but these files still use it: ${file}. Use \`vp fmt\` in them instead, or install oxfmt again.`,
    ]);
  });

  it.each([
    ['a.ts', '// Run npx eslint .\n/* npx eslint . */\n/* eslint-disable no-console */\n'],
    ['a.ts', "const names = ['npm', 'pnpm', 'yarn', 'eslint', 'prettier'];"],
    ['a.ts', "const help = 'Run `npx eslint --fix` to fix this';"],
    ['a.ts', "import config from './eslint.config.js'; read('node_modules/.bin/eslint-lsp');"],
    ['a.ts', "execFileSync('npm', ['install', '-D', 'eslint', 'prettier-plugin-x']);"],
    ['a.ts', "path.resolve('eslint'); require.resolve('eslint-plugin-x');"],
    ['tests/shell.ts', "expect(parse('npx eslint .')).toBe(true);"],
    ['shell.spec.ts', "expect(parse('npx eslint .')).toBe(true);"],
    ['.github/workflows/ci.yml', 'steps:\n  - name: npx eslint\n'],
    ['.github/workflows/ci.yml', 'steps:\n  # npx eslint .\n  - run: npm i -D eslint prettier\n'],
    ['.github/workflows/ci.yml', 'steps:\n  - run: echo "Lint; npx prettier --write ."\n'],
    ['.github/workflows/ci.yml', 'paths:\n  - eslint.config.js\n  - tsdown.config.ts\n'],
    ['src/a.ts', "existsSync(path.join(process.cwd(), 'node_modules/.bin/eslint'));"],
    ['a.test.ts', "mock({ 'node_modules/.bin/eslint': '' });"],
    [
      '.github/workflows/e2e.yml',
      'steps:\n  - run: |\n      yarn add -D eslint\n      yarn eslint .\n',
    ],
    ['a.ts', "run('npm', ['install', 'eslint@9']); run('node', ['node_modules/eslint/bin/a.js']);"],
    ['.github/workflows/ci.yml', 'steps:\n  - run: yarn prettier:check\n'],
    ['scripts/a.sh', 'pnpm -w add eslint\nnpx oxlint-tsgolint\nturbo run eslint\n'],
    ['.oxlintrc.json', { $schema: './node_modules/oxlint/configuration_schema.json' }],
    ['samples/stats.json', { name: './node_modules/eslint/bin/eslint.js' }],
    ['README.md', '```sh\nnpx eslint .\n```\n'],
    ['node_modules/x/a.sh', 'npx eslint .\n'],
  ])('ignores %s: %s', (file, content) => {
    expect(warnings({ 'package.json': tools, [file]: content })).toEqual([]);
  });

  it('reports a CI workflow that runs Vitest', () => {
    const pkg = { devDependencies: { vitest: '*' } };
    const run = 'steps:\n  - run: pnpm exec vitest run --coverage\n';
    expect(warnings({ 'package.json': pkg, '.github/workflows/ci.yml': run })).toEqual([
      'Migration removed vitest, but these files still use it: .github/workflows/ci.yml. Use `vp test` in them instead, or install vitest again.',
    ]);
  });

  it('ignores a CI step that runs in a project outside the workspace', () => {
    const files = {
      'package.json': { devDependencies: { vitest: '*' } },
      'app/package.json': { devDependencies: { vitest: '*' } },
      'packages/a/package.json': {},
    };
    const warn = (dir: string) => {
      const ci = `steps:\n  - run: npm ci\n  - run: npx vitest run\n    working-directory: ${dir}\n  - run: npm run build\n`;
      return warnings({ ...files, '.github/workflows/ci.yml': ci }, undefined, ['packages/a']);
    };
    expect(warn('app')).toEqual([]);
    expect(warn('./app/')).toEqual([]);
    expect(warn('packages/a')).toHaveLength(1);
    expect(warn('scripts')).toHaveLength(1);
  });

  it('reports the last CI step of a job before a job in another project', () => {
    const ci =
      'jobs:\n  test:\n    steps:\n      - run: npx vitest run\n  app:\n    defaults:\n      run:\n        working-directory: app\n';
    const pkg = { devDependencies: { vitest: '*' } };
    expect(
      warnings({ 'package.json': pkg, 'app/package.json': {}, '.github/workflows/ci.yml': ci }),
    ).toHaveLength(1);
  });

  it('ignores git-ignored directories', () => {
    expect(
      warnings({
        'package.json': tools,
        '.gitignore': 'generated\n',
        'generated/a.sh': 'npx tsup\n',
      }),
    ).toEqual([]);
  });

  it('names three files and counts the others', () => {
    const files = Object.fromEntries(
      ['e', 'd', 'c', 'b', 'a'].map((name) => [`scripts/${name}.sh`, 'npx prettier .\n']),
    );
    expect(warnings({ 'package.json': tools, ...files })).toEqual([
      'Migration removed prettier, but these files still use it: scripts/a.sh, scripts/b.sh, scripts/c.sh and 2 more. Use `vp fmt` in them instead, or install prettier again.',
    ]);
  });

  it('reads `pnpm <name>` as the package.json script of that name', () => {
    const files = {
      'package.json': tools,
      'a.sh': 'pnpm prettier && yarn prettier\n',
      'b.sh': 'pnpm exec prettier .\n',
    };
    expect(warnings(files, { 'package.json': { scripts: { prettier: 'vp fmt' } } })).toEqual([
      'Migration removed prettier, but these files still use it: b.sh. Use `vp fmt` in them instead, or install prettier again.',
    ]);
  });

  it('reports a lint-staged command that the migration left in package.json', () => {
    const pkg = { scripts: {}, 'lint-staged': { '*.ts': ['oxfmt --write', 'vp lint --fix'] } };
    expect(warnings({ 'package.json': tools }, { 'package.json': pkg })).toEqual([
      'Migration removed oxfmt, but these files still use it: package.json. Use `vp fmt` in them instead, or install oxfmt again.',
    ]);
  });

  it('reads a lint-staged task that runs a package.json script as that script', () => {
    const pkg = {
      scripts: { eslint: 'vp lint src', oxlint: 'vp lint' },
      'lint-staged': {
        '*.ts': ['npm run eslint --', 'pnpm oxlint --fix'],
        '*.css': 'npx prettier',
      },
    };
    expect(warnings({ 'package.json': tools }, { 'package.json': pkg })).toEqual([
      'Migration removed prettier, but these files still use it: package.json. Use `vp fmt` in them instead, or install prettier again.',
    ]);
  });

  it('ignores the directories above the project', () => {
    rootDir = path.join(rootDir, 'src', 'tests', 'app');
    expect(warnings({ 'package.json': tools, 'a.sh': 'npx oxfmt .\n' })).toHaveLength(1);
  });

  it('ignores a tool that the project never had', () => {
    expect(warnings({ 'package.json': {}, 'a.sh': 'npx eslint .\n' })).toEqual([]);
  });

  it('ignores a tool that a workspace package still installs', () => {
    const files = {
      'package.json': tools,
      'a.sh': 'npx oxlint .\nnpx oxfmt .\n',
      'packages/plugin/package.json': { dependencies: { oxlint: '*' } },
    };
    expect(warnings(files, { 'package.json': {} }, ['packages/plugin'])).toEqual([
      'Migration removed oxfmt, but these files still use it: a.sh. Use `vp fmt` in them instead, or install oxfmt again.',
    ]);
  });

  it('checks workspace packages but not packages outside the workspace', () => {
    const files = {
      'package.json': tools,
      'packages/app/package.json': {},
      'packages/app/a.sh': 'npx eslint .\n',
      '.github/scripts/board/package.json': { devDependencies: { eslint: '*' } },
      '.github/scripts/board/a.sh': 'npx eslint .\n',
    };
    expect(warnings(files, { 'package.json': {} }, ['packages/app'])).toEqual([
      'Migration removed eslint, but these files still use it: packages/app/a.sh. Use `vp lint` in them instead, or install eslint again.',
    ]);
  });
});

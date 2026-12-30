import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { JsonObject } from '../../utils/json.ts';
import { warnRemovedToolUses } from '../migrator/removed-tools.ts';
import { collectProjectDependencyNames } from '../migrator/source-scan.ts';
import { createMigrationReport } from '../report.ts';

/** The default working directory of a workflow or job. */
const defaults = (indent: string, dir: string) =>
  `${indent}defaults:\n${indent}  run:\n${indent}    working-directory: ${dir}\n`;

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
    ['scripts/a.sh', 'cross-env NODE_ENV=test npx oxfmt .\n'],
    ['scripts/a.sh', 'NODE_ENV=test pnpm exec oxfmt . > out.txt 2>&1 || true\n'],
    ['scripts/a.sh', 'if ! dotenv -e .env -- npx oxfmt --check "$DIR"; then exit 1; fi\n'],
    ['scripts/a.sh', 'bash -c "pnpm build && npx oxfmt ."\n'],
    ['scripts/a.sh', 'cd scripts && npm ci\ncd - && yarn run oxfmt .\n'],
    ['scripts/a.mjs', "execSync('pnpm build && env -u CI pnpm exec oxfmt .');"],
    ['.gitlab-ci.yml', 'lint:\n  script:\n    - npm ci\n    - npm ci && npx oxfmt --check .\n'],
    ['lefthook.yml', 'pre-commit:\n  commands:\n    fmt:\n      run: npx oxfmt {staged_files}\n'],
    ['scripts/a.sh', 'pnpm -w exec cross-env CI=1 oxfmt .\n'],
    ['scripts/a.sh', 'node run.mjs sh -c "npx oxfmt ."\nBIN=$(npm root)/.bin\n'],
    ['scripts/a.sh', 'npx concurrently "pnpm oxfmt ." "vp lint"\n'],
    ['scripts/a.sh', 'cross-env-shell CI=1 "npx oxfmt ."\n'],
    ['scripts/a.sh', 'pnpm --filter app oxfmt .\nyarn workspace app oxfmt .\n'],
    ['scripts/a.sh', 'sh -c "npx oxfmt $FILES" && eval "npx oxfmt $FILES"\n'],
    ['scripts/a.sh', 'npm exec -w app -- oxfmt .\n'],
    ['scripts/a.sh', 'find . -exec npx oxfmt {} \\;\n'],
    ['scripts/a.sh', 'export BIN=./node_modules/.bin/oxfmt\n'],
    ['scripts/a.sh', 'cd scripts && ../node_modules/.bin/oxfmt .\n'],
    ['Dockerfile', 'RUN /app/node_modules/.bin/oxfmt .\n'],
    ['scripts/a.mjs', "spawnSync('pnpm', ['oxfmt', '--write', file]);"],
    ['scripts/a.mjs', "Bun.spawn(['bun', 'x', 'oxfmt', `--stdin-filepath=${file}`]);"],
    ['scripts/a.mjs', "Bun.spawn(['npx', 'oxfmt']);"],
    ['scripts/a.mjs', "Bun.spawn(['pnpm', 'oxfmt']);"],
    ['scripts/a.mjs', "console.log(execSync('npx oxfmt --check .').toString());"],
    ['scripts/a.mjs', "console.log(spawnSync('node_modules/.bin/oxfmt', ['.']).stdout);"],
    ['scripts/a.mjs', "withError(() => { const command = 'npx oxfmt .'; run(command); });"],
    ['scripts/a.mjs', 'await Bun.$`\n  npx oxfmt .\n`;'],
    ['scripts/a.mjs', "f(['pnpm', '--dir', '.', 'exec', ...flags, 'oxfmt']);"],
    ['scripts/a.mjs', "run({ args: ['--filter', 'app', 'exec', 'oxfmt'] });"],
    ['scripts/a.mjs', "spawn(npm, ['exec', 'oxfmt'], { cwd: root });"],
    ['scripts/a.mjs', "spawn('npx.cmd', ['oxfmt']); f([]);"],
    ['scripts/a.mjs', "new URL('../node_modules/.bin/oxfmt', import.meta.url);"],
    ['scripts/a.mjs', "path.join(__dirname, '../node_modules/.bin/oxfmt');"],
    ['scripts/a.mjs', "createRequire(import.meta.url).resolve('oxfmt');"],
    ['scripts/a.mjs', 'execSync(`\n  pnpm build\n  npx oxfmt .\n`);'],
    ['scripts/a.mjs', 'await $`\n  pnpm build\n  npx oxfmt ${file}\n`;'],
    ['bin/cli', "#!/usr/bin/env node\nexecSync('npx oxfmt .');\n"],
    ['Makefile', 'fmt:\n\t@pnpm exec oxfmt .\n'],
    ['Makefile', 'fmt:\n\tcd docs && npm ci\n\tnpx oxfmt .\n'],
    ['Dockerfile', 'CMD ["npx", "oxfmt", "."]\n'],
    ['docker-compose.yml', 'services:\n  fmt:\n    command: [npx, oxfmt, .]\n'],
    ['docker-compose.yml', 'services:\n  fmt:\n    entrypoint: ["sh", "-c", "npx oxfmt ."]\n'],
    ['.gitlab-ci.yml', 'fmt:\n  script:\n    - yarn\n    - yarn oxfmt .\n'],
    ['.github/actions/test/action.yml', 'runs:\n  steps:\n    - run: npx oxfmt .\n'],
    ['bin/cli', "#!/usr/bin/env tsx\nconst cmd: string = 'npx oxfmt .';\n"],
    [
      'scripts/a.cjs',
      "#!/usr/bin/env node\nif (process.env.CI) return;\nexecSync('npx oxfmt .');\n",
    ],
    ['.lintstagedrc.yml', "'*.ts':\n  - vp lint --fix\n  - npx oxfmt --write\n"],
    ['.lintstagedrc', "'*.ts': oxfmt --write\n"],
    ['.lintstagedrc.json', '{\n\t"*.ts": ["vp lint --fix", "oxfmt --write"]\n}\n'],
    ['lint-staged.config.mjs', "export default { '*.ts': ['vp lint --fix', 'oxfmt --write'] };"],
    ['package.json', { ...tools, scripts: { fmt: 'node node_modules/oxfmt/bin/oxfmt .' } }],
    ['package.json', { ...tools, scripts: { fmt: 'pnpm --workspace-root exec oxfmt .' } }],
    ['package.json', { ...tools, scripts: { fmt: 'cross-env NODE_ENV=test npx oxfmt .' } }],
    ['package.json', { ...tools, scripts: { fmt: 'pnpm build && pnpm exec oxfmt .' } }],
    ['package.json', { ...tools, scripts: { fmt: 'concurrently "npx oxfmt ." "vp lint"' } }],
    ['package.json', { ...tools, scripts: { fmt: 'NODE_ENV=test npm exec -- oxfmt .' } }],
    ['package.json', { ...tools, scripts: { fmt: 'git ls-files | xargs oxfmt --write' } }],
    ['package.json', { ...tools, scripts: { fmt: 'concurrently "oxfmt ." "vp lint"' } }],
    ['package.json', { ...tools, scripts: { fmt: 'onchange "**/*.ts" -- oxfmt --write' } }],
  ])('reports a use in %s: %s', (file, content) => {
    const { scripts = {} } = typeof content === 'string' ? {} : content;
    expect(
      warnings({ 'package.json': tools, [file]: content }, { 'package.json': { scripts } }),
    ).toEqual([
      `Migration removed oxfmt, but these files still use it: ${file}. Use \`vp fmt\` in them instead, or install oxfmt again.`,
    ]);
  });

  it.each([
    'NODE_ENV=test npm exec -- oxfmt .',
    'cross-env NODE_ENV=test pnpm exec oxfmt -- --check',
    'env -u CI pnpm exec oxfmt .',
    'timeout 60 npx oxfmt -- --check',
    'pnpm exec timeout 30 oxfmt .',
    'npx --package=foo oxfmt .',
    'npx -p foo oxfmt .',
    'npx -c "oxfmt ."',
    'npm exec -w app -- oxfmt .',
    'npx lerna exec -- oxfmt .',
    'yarn workspaces foreach -A run oxfmt',
    'docker-compose run --rm web npx oxfmt .',
    'xargs -n 1 npx oxfmt',
    'bash -c "npx oxfmt $DIR"',
    String.raw`/bin/sh -c "npx oxfmt \"$DIR\""`,
    'npx concurrently "npx oxfmt $DIR" "vp lint"',
    'npx oxfmt add install',
    'pnpm -r --workspace-concurrency 4 exec oxfmt .',
    'pnpm $FILTER exec oxfmt .',
    'cmd=(npx oxfmt .)',
    'node node_modules/oxfmt/bin/oxfmt . -- a.ts',
    './node_modules/.bin/oxfmt --write -- a.ts',
    'env CI=1 ./node_modules/.bin/oxfmt . time',
    'npx oxfmt echo',
    'pnpm exec -c "oxfmt ."',
    'yarn workspaces foreach --include ui exec oxfmt .',
    'OXFMT_BIN=node_modules/.bin/oxfmt node a.mjs',
    '/root/.nvm/versions/node/v22.0.0/bin/npx oxfmt .',
    'npm install --prefix "$RUNNER_TEMP" oxfmt && npx oxfmt .',
    'node scripts/env.mjs .env -- npx oxfmt .',
    'BIN="$PWD/node_modules/.bin/oxfmt"',
    'if [ -x node_modules/.bin/oxfmt ]; then true; fi',
    '"$(cd "$(dirname "$0")/.." && pwd)/node_modules/.bin/oxfmt" .',
    '$(npm root)/.bin/oxfmt.cmd .',
  ])('reports the shell command %s', (command) => {
    expect(warnings({ 'package.json': tools, 'a.sh': `${command}\n` })).toHaveLength(1);
  });

  it.each([
    'npx run-p eslint prettier',
    'npm run eslint && pnpm run eslint && pnpm test eslint',
    'git commit -m "npx eslint ."',
    'echo sh -c "npx eslint ."',
    'time echo npx eslint .',
    'pnpm exec tsx scripts/check.ts -- eslint',
    'git grep "npx eslint ."',
    'pnpm run x eslint',
    '/tmp/other/node_modules/.bin/eslint .',
    'node /usr/local/lib/node_modules/eslint/bin/eslint.js .',
    'npx eslint . && pnpm --dir=. add -D eslint',
    'vp lint # before: node_modules/.bin/eslint',
    'cat <<EOF\nnode_modules/.bin/eslint\nEOF',
    'rm -rf node_modules/.bin/eslint node_modules/eslint/bin/eslint.js',
    'cp node_modules/eslint/LICENSE licenses',
  ])('ignores the shell command %s', (command) => {
    expect(warnings({ 'package.json': tools, 'a.sh': `${command}\n` })).toEqual([]);
  });

  it.each([
    ['a.ts', '// Run npx eslint .\n/* npx eslint . */\n/* eslint-disable no-console */\n'],
    ['a.ts', "const names = ['npm', 'pnpm', 'yarn', 'eslint', 'prettier'];"],
    ['a.ts', "const names = ['yarn', 'eslint', 'prettier'];"],
    ['a.ts', "throw new Error('npx eslint failed');"],
    ['a.ts', "throw new Error(path.join(root, 'node_modules/.bin/eslint'));"],
    ['a.ts', "console.log(red('npx eslint .')); process.stderr.write('npx eslint failed');"],
    ['a.ts', 'console.log(files.map((file) => `npx eslint --fix ${file}`).join("\\n"));'],
    ['.eslintignore', 'node_modules/.bin/eslint\n'],
    ['docker-compose.yml', 'services:\n  a:\n    command: ["echo", "npx eslint ."]\n'],
    ['.cursorrules', 'npx eslint .\n'],
    ['a.ts', "const help = 'Run `npx eslint --fix` to fix this';"],
    ['a.ts', "import config from './eslint.config.js'; read('node_modules/.bin/eslint-lsp');"],
    ['a.ts', "execFileSync('npm', ['install', '-D', 'eslint', 'prettier-plugin-x']);"],
    ['a.ts', "path.resolve('eslint'); require.resolve('eslint-plugin-x');"],
    ['tests/shell.ts', "expect(parse('npx eslint .')).toBe(true);"],
    ['shell.spec.ts', "expect(parse('npx eslint .')).toBe(true);"],
    ['.github/workflows/ci.yml', 'steps:\n  - name: npx eslint\n'],
    ['.github/workflows/ci.yml', 'steps:\n  # npx eslint .\n  - run: npm i -D eslint prettier\n'],
    ['.github/workflows/ci.yml', 'steps:\n  - run: echo "Lint; npx prettier --write ."\n'],
    ['a.ts', 'const prompt = `Run \\`npx eslint\\``;'],
    ['a.ts', "log('Run npx eslint --fix to fix this'); log('`npx eslint` failed');"],
    ['a.ts', "const globs = ['**/node_modules/eslint/**', 'node_modules/prettier'];"],
    [
      'a.ts',
      "const globs = ['**/node_modules/eslint/lib/**']; f('node_modules/eslint/index.d.ts');",
    ],
    ['a.ts', `log("Run 'npx eslint .' to fix"); log('Run "npx eslint ." to fix');`],
    ['a.ts', 'log("Error: `npx eslint .` failed"); console.log("npx eslint .");'],
    ['a.ts', 'const help = `\n  Usage:\n  npx eslint .\n`;'],
    ['a.ts', "import x from 'eslint'; f('eslint', [], ['git', 'eslint']);"],
    ['broken.ts', "const = 'npx eslint .'"],
    ['bin/cli', '#!/usr/bin/env python\nnpx eslint\n'],
    ['bin/cli', 'npx eslint .\n\0'],
    ['Dockerfile', 'RUN echo npx eslint .\nCMD ["echo", "npx", "eslint"]\n'],
    ['.github/workflows/ci.yml', 'steps:\n  - with:\n      path: node_modules/.bin/eslint\n'],
    ['.github/workflows/ci.yml', 'steps:\n  - run: |\n      # npx eslint .\n      vp lint\n'],
    ['.dockerignore', 'node_modules/eslint/\nnode_modules/prettier/\ndist\n'],
    ['pnpm-lock.yaml', 'packages:\n  eslint@9:\n    run: npx eslint\n'],
    ['.github/workflows/ci.yml', 'paths:\n  - eslint.config.js\n  - tsdown.config.ts\n'],
    ['src/a.ts', "existsSync(path.join(process.cwd(), 'node_modules/.bin/eslint'));"],
    ['a.test.ts', "mock({ 'node_modules/.bin/eslint': '' });"],
    [
      '.github/workflows/e2e.yml',
      'steps:\n  - run: |\n      yarn add -D eslint\n      yarn eslint .\n',
    ],
    ['a.ts', "run('npm', ['install', 'eslint@9']); run('node', ['node_modules/eslint/bin/a.js']);"],
    ['.github/workflows/ci.yml', 'steps:\n  - run: yarn prettier:check\n'],
    ['broken.yml', 'eslint: [*unknown\na: &a\n  b: *a\n{{ if .x }}\n'],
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

  it('reports a script that runs the Vitest entry file', () => {
    const pkg = { devDependencies: { vitest: '*' } };
    const files = {
      'a.sh': 'node node_modules/vitest/vitest.mjs run\n',
      'b.mjs': "spawn('node', [path.join(root, 'node_modules', 'vitest', 'vitest.mjs')]);",
    };
    expect(warnings({ 'package.json': pkg, ...files })).toEqual([
      'Migration removed vitest, but these files still use it: a.sh, b.mjs. Use `vp test` in them instead, or install vitest again.',
    ]);
  });

  describe('with a project outside the workspace', () => {
    const files = {
      'package.json': { devDependencies: { vitest: '*' } },
      'app/package.json': { devDependencies: { vitest: '*' } },
      'app/web/index.ts': '',
      'packages/a/package.json': {},
      'scripts/check.mjs': '',
    };
    const count = (ci: string) =>
      warnings({ ...files, '.github/workflows/ci.yml': ci }, undefined, ['packages/a']).length;

    it.each([
      ['app', 0],
      ['./app/', 0],
      ['app/web', 0],
      ['/tmp/app', 0],
      ['packages/a', 1],
      ['scripts', 1],
      ['${{ matrix.dir }}', 1],
      ['${{ github.workspace }}/app', 0],
      ['${{ github.workspace }}/packages/a', 1],
      ['${{ runner.temp }}/project', 0],
      ['second-checkout', 0],
      ['~/repo', 1],
      ['/home/circleci/project', 1],
      ['$(Build.SourcesDirectory)/app', 0],
      ['app/${{ matrix.dir }}', 0],
    ])('reads the working directory %s of a step', (dir, expected) => {
      expect(
        count(
          `steps:\n  - run: npm ci\n  - run: npx vitest run\n    working-directory: ${dir}\n  - run: npm run build\n`,
        ),
      ).toBe(expected);
    });

    const step = '      - run: npx vitest run\n';

    it.each([
      ['the job', `jobs:\n  test:\n${defaults('    ', 'app')}    steps:\n${step}`, 0],
      [
        'the job, after its steps',
        `jobs:\n  test:\n    steps:\n${step}${defaults('    ', 'app')}`,
        0,
      ],
      ['the workflow', `${defaults('', 'app')}jobs:\n  test:\n    steps:\n${step}`, 0],
      [
        'a job over the workflow',
        `${defaults('', 'app')}jobs:\n  test:\n${defaults('    ', '.')}    steps:\n${step}`,
        1,
      ],
      [
        'a step over the job',
        `jobs:\n  test:\n${defaults('    ', 'app')}    steps:\n${step}        working-directory: packages/a\n`,
        1,
      ],
      ['another job', `jobs:\n  test:\n    steps:\n${step}  app:\n${defaults('    ', 'app')}`, 1],
    ])('reads the default directory of %s', (_, ci, expected) => {
      expect(count(ci)).toBe(expected);
    });

    it.each([
      ['working_directory: app', 0],
      ['workingDirectory: app', 0],
      ['name: app', 1],
    ])('reads the directory in `%s` of other CI services', (line, expected) => {
      expect(count(`steps:\n  - script: npx vitest run\n    ${line}\n`)).toBe(expected);
    });

    it.each([
      ["execSync('cd app && node_modules/.bin/vitest run');", 0],
      ["execSync('npx vitest run', { cwd: 'app' });", 0],
      ["spawn('npx', ['vitest'], { cwd: 'packages/a' });", 1],
      ["spawn('pnpm', ['-C', 'app', 'exec', 'vitest']);", 0],
      ["path.join('app', 'node_modules/.bin/vitest');", 0],
    ])('reads the directory in the code %s', (code, expected) => {
      expect(warnings({ ...files, 'a.mjs': code }, undefined, ['packages/a'])).toHaveLength(
        expected,
      );
    });

    it.each([
      ['cd app && npx vitest run', 0],
      ['npm ci\ncd app\nnpx vitest run', 0],
      ['cd app\nnpm ci\ncd ..\nnpx vitest run', 1],
      ['(cd app && npm ci)\nnpx vitest run', 1],
      ['cd packages/a && npx vitest run', 1],
      ['npx vitest run\ncd app && npm ci', 1],
      ['cd app && node_modules/.bin/vitest run', 0],
      ['cd app && ../node_modules/.bin/vitest run', 1],
      ['app/node_modules/.bin/vitest run', 0],
      ['cd "$GITHUB_WORKSPACE/app" && npx vitest run', 0],
      ['cd -- app && npx vitest run', 0],
      ['cd "$(mktemp -d)" && npx vitest run', 0],
      ['cd "$DIR" && npx vitest run', 1],
      ['pnpm -C app vitest run', 0],
      ['pnpm --dir=app exec vitest run', 0],
      ['npm --prefix packages/a exec vitest run', 1],
      ['cd app && yarn --cwd ../packages/a vitest run', 1],
      ['npx vitest run --dir app', 1],
      ['pnpm --dir app exec sh -c "npx vitest run"', 0],
      ['sh -c "cd app && npx vitest run"', 0],
      ['sh -c "cd app && npm ci"\nnpx vitest run', 1],
      ['cd app && BIN=./node_modules/.bin/vitest', 0],
      ['run_app() {\n  cd app\n  npm test\n}\nnpx vitest run', 1],
      ['diff <(cd app; ls) <(ls)\nnpx vitest run', 1],
      ['pushd app\npushd web\npopd\nnpx vitest run', 0],
      ['pushd app\npushd web\npopd\npopd\nnpx vitest run', 1],
      ['cd app\ncd -\nnpx vitest run', 1],
      ['cd\nnpx vitest run', 0],
      ['cd ~/project && npx vitest run', 1],
      ['cd "packages/$NAME"\nnpm test\ncd ../..\nnpx vitest run', 1],
      ['cd "$DIR"\ncd app\nnpx vitest run', 0],
      ['cd "/tmp/$DIR"\ncd ..\nnpx vitest run', 0],
      ['if [ -n "$X" ]; then cd app; npm test; fi\nnpx vitest run', 1],
      ['if [ -n "$X" ]; then cd app; else npx vitest run; fi', 1],
      ['for dir in app; do cd "$dir"; npm test; cd ..; done\nnpx vitest run', 1],
      ['for i in 1 2; do cd app; npx vitest run; done', 0],
      ['cd app & npx vitest run', 1],
      ['cd app | npx vitest run', 1],
    ])('follows `cd` in %j', (script, expected) => {
      const run = JSON.stringify(script);
      expect(count(`steps:\n  - run: ${run}\n`)).toBe(expected);
      expect(count(`test:\n  script: [${run}]\n`)).toBe(expected);
      expect(warnings({ ...files, 'a.sh': `${script}\n` }, undefined, ['packages/a'])).toHaveLength(
        expected,
      );
    });
  });

  it('reads a file with thousands of chained commands', () => {
    const chain = 'a && '.repeat(20_000);
    const files = { 'a.sh': `${chain}npx oxfmt .\n`, 'b.js': `${chain}execSync('npx eslint');` };
    expect(warnings({ 'package.json': tools, ...files })).toHaveLength(2);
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

  it.each([
    ['pnpm oxfmt .', 1],
    ['yarn --silent run oxfmt .', 1],
    ['cd packages/lib && pnpm oxfmt .', 0],
    ['cd packages/lib && pnpm -w oxfmt .', 1],
    ['pnpm -C packages/lib oxfmt .', 0],
    ['pnpm --filter ui oxfmt', 1],
    ['pnpm --filter=./packages/ui oxfmt', 1],
    ['pnpm --filter lib oxfmt', 0],
    ['pnpm --filter "@scope/lib" oxfmt', 0],
    ['pnpm --filter "./packages/**" oxfmt', 0],
    ['pnpm -r oxfmt', 0],
    ['cd "$DIR" && pnpm oxfmt', 0],
    ['cd "$DIR" && pnpm -w oxfmt', 1],
    ['pnpm -C "packages/$NAME" oxfmt', 0],
    ['cd packages/lib && pnpm oxfmt -w .', 0],
    ['yarn workspace ui oxfmt', 1],
    ['yarn workspace @scope/lib oxfmt', 0],
  ])('looks up a script in the package where the command runs: %s', (command, expected) => {
    const files = {
      'package.json': tools,
      'packages/lib/package.json': {},
      'packages/ui/package.json': {},
      'a.sh': `${command}\n`,
    };
    const migrated = {
      'package.json': {},
      'packages/lib/package.json': { name: '@scope/lib', scripts: { oxfmt: 'vp fmt' } },
      'packages/ui/package.json': { name: 'ui' },
    };
    expect(warnings(files, migrated, ['packages/lib', 'packages/ui'])).toHaveLength(expected);
  });

  it('looks up a script in the package of a file or a CI step', () => {
    const files = {
      'package.json': tools,
      'packages/lib/package.json': {},
      'packages/lib/a.sh': 'pnpm oxfmt .\n',
      '.github/workflows/ci.yml':
        'steps:\n  - run: pnpm oxfmt .\n    working-directory: packages/lib\n',
    };
    const migrated = {
      'package.json': {},
      'packages/lib/package.json': { scripts: { oxfmt: 'vp fmt' } },
    };
    expect(warnings(files, migrated, ['packages/lib'])).toEqual([]);
  });

  it('reports a lint-staged command that the migration left in package.json', () => {
    const pkg = { scripts: {}, 'lint-staged': { '*.ts': ['oxfmt --write', 'vp lint --fix'] } };
    expect(warnings({ 'package.json': tools }, { 'package.json': pkg })).toEqual([
      'Migration removed oxfmt, but these files still use it: package.json. Use `vp fmt` in them instead, or install oxfmt again.',
    ]);
  });

  it.each([
    ['cross-env CI=1 oxfmt --write', 1],
    ['node_modules/.bin/oxfmt --write', 1],
    ['echo oxfmt', 0],
    ["echo 'npx oxfmt .'", 0],
    ['cd docs && npx oxfmt', 0],
  ])('reads the lint-staged command %s', (command, expected) => {
    const pkg = { 'lint-staged': { '*.ts': command } };
    expect(warnings({ 'package.json': tools }, { 'package.json': pkg })).toHaveLength(expected);
  });

  it.each([
    [1, "find . -name '*.js' -exec oxfmt {} +"],
    [1, 'git ls-files | xargs -t oxfmt'],
    [0, 'find . -name oxfmt'],
    [0, 'command -v oxfmt'],
    [1, 'command oxfmt'],
    [1, 'tsc-watch --onSuccess "cross-env CI=1 ./node_modules/.bin/oxfmt src"'],
    [0, 'docker build -t oxfmt . && docker compose up oxfmt'],
  ])('gives %i warnings for the script %s', (count, command) => {
    const pkg = { scripts: { command } };
    expect(warnings({ 'package.json': tools }, { 'package.json': pkg })).toHaveLength(count);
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

  // `vp run` appends the arguments to the command of the task.
  it.each([
    [1, 'env -u DEBUG', 'vp run with-env -- oxlint --version'],
    [1, 'dotenv -e .env --', 'vp run --cache app#with-env oxlint'],
    [1, 'env -u DEBUG', 'vp run --concurrency-limit 2 --log grouped with-env -- oxlint'],
    [1, 'cross-env CI=1', 'pnpm run with-env oxlint'],
    [0, 'vp build', 'vp run with-env -- oxlint'],
    [0, 'cross-env CI=1 vp build', 'vp run with-env -- oxlint'],
    [0, 'vp build', 'vp run missing -- oxlint'],
  ])('gives %i warnings for the script `%s` with `%s`', (count, withEnv, check) => {
    const pkg = { name: 'app', scripts: { 'with-env': withEnv, check } };
    expect(warnings({ 'package.json': tools }, { 'package.json': pkg })).toHaveLength(count);
  });

  it.each([
    [1, `'env -u DEBUG'`, 'vp run lib#with-env -- oxlint'],
    [1, `{ command: 'env -u DEBUG', cwd: '../..' }`, 'vp run lib#with-env -- oxlint'],
    [1, `{ command: 'env -u DEBUG', cwd: process.cwd() }`, 'vp run lib#with-env -- oxlint'],
    [0, `'env -u DEBUG'`, 'vp run with-env -- oxlint'],
    [0, `'env -u DEBUG vp build'`, 'vp run lib#with-env -- oxlint'],
    [0, `'env -u DEBUG'`, 'npm run -w lib with-env -- oxlint'],
    // A task that starts itself
    [1, `['vp run with-env -- vp build', 'env -u DEBUG']`, 'vp run lib#with-env -- oxlint'],
  ])('gives %i warnings for the task %s with `%s`', (count, task, check) => {
    const files = {
      'package.json': tools,
      'packages/lib/package.json': {},
      'packages/lib/vite.config.ts': `export default { run: { tasks: { 'with-env': ${task} } } };\n`,
    };
    const migrated = {
      'package.json': { scripts: { check } },
      'packages/lib/package.json': { name: 'lib' },
    };
    expect(warnings(files, migrated, ['packages/lib'])).toHaveLength(count);
  });

  it('ignores the directories above the project', () => {
    rootDir = path.join(rootDir, 'src', 'tests', 'app');
    expect(warnings({ 'package.json': tools, 'a.sh': 'npx oxfmt .\n' })).toHaveLength(1);
  });

  it('reports a use in a Git hook that stays active', () => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    write('.git/hooks/pre-commit', '#!/bin/sh\nnpx eslint --cache .\n');
    fs.chmodSync(path.join(rootDir, '.git/hooks/pre-commit'), 0o755);

    expect(warnings({ 'package.json': tools })).toEqual([
      'Migration removed eslint, but these files still use it: .git/hooks/pre-commit. Use `vp lint` in them instead, or install eslint again.',
    ]);

    // Git no longer runs the hook.
    execFileSync('git', ['config', 'core.hooksPath', '.vite-hooks/_'], { cwd: rootDir });
    expect(warnings({ 'package.json': tools })).toEqual([]);
  });

  it.each([
    ['lefthook.toml', '[pre-commit.commands.lint]\nrun = "npx eslint {staged_files}"\n'],
    ['lefthook.json', { 'pre-commit': { jobs: [{ run: 'npx eslint .' }] } }],
    [
      'lefthook.yml',
      'pre-commit:\n  commands:\n    lint:\n      env: { PATH: "./node_modules/.bin:$PATH" }\n      run: eslint .\n',
    ],
    ['.lefthook.yml', 'pre-commit: { jobs: [{ run: PATH="node_modules/.bin:$PATH" eslint . }] }\n'],
    [
      '.pre-commit-config.yaml',
      'repos:\n  - repo: local\n    hooks:\n      - { id: lint, language: system, entry: eslint, args: [--fix] }\n',
    ],
    [
      'prek.toml',
      '[[repos]]\nrepo = "local"\n[[repos.hooks]]\nid = "lint"\nentry = "npx eslint"\n',
    ],
  ])('reports a use in the hook tool config %s', (file, config) => {
    expect(warnings({ 'package.json': tools, [file]: config })).toEqual([
      `Migration removed eslint, but these files still use it: ${file}. Use \`vp lint\` in them instead, or install eslint again.`,
    ]);
  });

  it('names only the file with the command', () => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    const files = {
      'package.json': tools,
      'lefthook.yml': 'pre-commit: { jobs: [{ run: sh scripts/check.sh }] }\n',
      'scripts/check.sh': 'npx eslint .\n',
    };
    expect(warnings(files)).toEqual([
      expect.stringContaining(
        'Migration removed eslint, but these files still use it: scripts/check.sh. ',
      ),
    ]);
  });

  it.each([
    ['npx lint-staged -c config/checks.json', 'config/checks.json'],
    ['npx lint-staged', 'src/.lintstagedrc'],
  ])('reports a use in the config that %s reads', (command, file) => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    const files = {
      'package.json': tools,
      'lefthook.yml': `pre-commit: { jobs: [{ run: ${command} }] }\n`,
      [file]: '{ "*.js": "eslint --fix" }',
    };
    expect(warnings(files)).toEqual([
      expect.stringContaining(`Migration removed eslint, but these files still use it: ${file}. `),
    ]);
  });

  it('reports no data in the tests that a hook starts', () => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    const files = {
      'package.json': tools,
      'lefthook.yml': 'pre-push: { jobs: [{ run: node --test test/cli.test.js }] }\n',
      'test/cli.test.js': "assert.equal(advice('js'), 'npx eslint --fix .');\n",
      'test/fixtures/.lintstagedrc.json': '{ "*.js": "eslint --fix" }',
      'template/package.json': '{ "lint-staged": { "*.js": "eslint --fix" } }',
    };
    expect(warnings(files)).toEqual([]);
  });

  it('reports a use in a hook field of package.json', () => {
    const pkg = { 'simple-git-hooks': { 'pre-commit': 'npx eslint .' } };
    expect(warnings({ 'package.json': tools }, { 'package.json': pkg })).toEqual([
      expect.stringContaining(
        'Migration removed eslint, but these files still use it: package.json. ',
      ),
    ]);
  });

  it('ignores a tool that pre-commit installs itself', () => {
    const config =
      'repos:\n  - repo: https://github.com/pre-commit/mirrors-eslint\n    hooks:\n      - id: eslint\n  - repo: local\n    hooks:\n      - { id: lint, language: node, entry: eslint, additional_dependencies: [eslint] }\n';
    expect(warnings({ 'package.json': tools, '.pre-commit-config.yaml': config })).toEqual([]);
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

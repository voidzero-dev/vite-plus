import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JsonObject } from '../../utils/json.ts';
import { readJsonFile } from '../../utils/json.ts';

vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  log: {
    info: vi.fn<typeof promptLog.info>(),
    success: vi.fn<typeof promptLog.success>(),
    warn: vi.fn<typeof promptLog.warn>(),
  },
}));

import { detectTsxProject, migrateTsxToVpx, rewriteTsxCommand } from '../migrator/tsx.ts';
import { createMigrationReport } from '../report.ts';

/** The start of the reason for a name that Node.js does not find in a CommonJS module. */
function missingName(file: string, name: string, request: string, verb = 'imports'): string {
  return `\`${file}\` ${verb} \`${name}\` from \`${request}\`, a CommonJS module in which Node.js does not find that name, and \`vpx\` runs the importing file as an ES module; `;
}

describe('rewriteTsxCommand', () => {
  it.each([
    ['tsx ./src/seed.ts --flag', 'vpx ./src/seed.ts --flag'],
    ['tsx src/seed.ts', 'vpx src/seed.ts'],
    ['tsx watch src/server.ts', 'vpx --watch src/server.ts'],
    [
      'tsx watch --clear-screen=false --include "config/*.json" --exclude src/gen.ts --tsconfig tsconfig.app.json src/server.ts --port 3000',
      'vpx --watch --clear-screen=false --include "config/*.json" --exclude src/gen.ts --tsconfig tsconfig.app.json src/server.ts --port 3000',
    ],
    ['tsx watch --no-cache src/server.ts', 'vpx --watch src/server.ts'],
    ['tsx --no-cache ./a.ts', 'vpx ./a.ts'],
    ['tsx --no_cache ./a.ts', 'vpx ./a.ts'],
    ['tsx --watch ./a.ts', 'vpx --watch ./a.ts'],
    ['tsx --env-file=.env --inspect ./a.ts', 'vpx --env-file=.env --inspect ./a.ts'],
    ['tsx --env-file .env ./a.ts arg', 'vpx --env-file .env ./a.ts arg'],
    ['tsx --test ./a.test.ts', 'vpx --test ./a.test.ts'],
    // tsx loading itself again is redundant, and would compete with vpx.
    ['tsx --import tsx ./a.ts', 'vpx ./a.ts'],
    ['tsx -r tsx/cjs --import ./setup.ts ./a.cts', 'vpx --import ./setup.ts ./a.cts'],
    ["tsx 'my script.ts'", "vpx 'my script.ts'"],
    ['npx tsx ./a.ts', 'vpx ./a.ts'],
    ['npx --yes tsx ./a.ts', 'vpx ./a.ts'],
    ['npx -y tsx ./a.ts', 'vpx ./a.ts'],
    ['pnpm exec tsx ./a.ts', 'vpx ./a.ts'],
    ['pnpm dlx tsx ./a.ts', 'vpx ./a.ts'],
    ['pnpm tsx ./a.ts', 'vpx ./a.ts'],
    ['yarn tsx watch ./a.ts', 'vpx --watch ./a.ts'],
    ['bunx tsx ./a.ts', 'vpx ./a.ts'],
    ['NODE_ENV=test tsx ./a.ts', 'NODE_ENV=test vpx ./a.ts'],
    ['cross-env NODE_ENV=production tsx ./a.ts', 'cross-env NODE_ENV=production vpx ./a.ts'],
    ['tsx ./a.ts && tsx watch ./b.ts; vp build', 'vpx ./a.ts && vpx --watch ./b.ts; vp build'],
    ['node --import tsx ./a.ts', 'node --import vite-plus/register ./a.ts'],
    ['node --import=tsx --inspect ./a.ts', 'node --import=vite-plus/register --inspect ./a.ts'],
    ['node --loader tsx/esm --watch ./a.ts', 'vpx --watch ./a.ts'],
    ['node -r tsx/cjs ./a.cts', 'vpx ./a.cts'],
    [
      'node --import tsx --import ./setup.ts ./a.ts',
      'node --import vite-plus/register --import ./setup.ts ./a.ts',
    ],
    ['node --import tsx', 'node --import vite-plus/register'],
    ['node --import tsx -e 1', 'node --import vite-plus/register -e 1'],
    ['node --import tsx --print 1', 'node --import vite-plus/register --print 1'],
    ['node --import tsx --check ./a.ts', 'node --import vite-plus/register --check ./a.ts'],
    ['node --import tsx --test', 'node --import vite-plus/register --test'],
    [
      'node --import tsx --watch --test ./a.test.ts',
      'node --import vite-plus/register --watch --test ./a.test.ts',
    ],
    [
      'node --import tsx --watch-path src ./a.ts',
      'node --import vite-plus/register --watch-path src ./a.ts',
    ],
    ['node --import tsx src/index', 'node --import vite-plus/register src/index'],
    [
      'node --import "tsx" --import=\'tsx\' -- ./a.ts',
      'node --import "vite-plus/register" --import=vite-plus/register -- ./a.ts',
    ],
    [
      'pnpm exec node --inspect --import=tsx ./a.ts',
      'pnpm exec node --inspect --import=vite-plus/register ./a.ts',
    ],
    [
      'TSX_TSCONFIG_PATH=cli.json node --import tsx ./a.ts',
      'TSX_TSCONFIG_PATH=cli.json node --import vite-plus/register ./a.ts',
    ],
    ['TSX_TSCONFIG_PATH=cli.json tsx ./a.ts', 'TSX_TSCONFIG_PATH=cli.json vpx ./a.ts'],
    [
      'TSX_TSCONFIG_PATH=cli.json tsx --tsconfig other.json ./a.ts',
      'TSX_TSCONFIG_PATH=cli.json vpx --tsconfig other.json ./a.ts',
    ],
    [
      'cross-env-shell TSX_TSCONFIG_PATH=cli.json "tsx ./a.ts"',
      'cross-env-shell TSX_TSCONFIG_PATH=cli.json "vpx ./a.ts"',
    ],
    [
      'TSX_TSCONFIG_PATH=cli.json concurrently "tsx ./a.ts"',
      'TSX_TSCONFIG_PATH=cli.json concurrently "vpx ./a.ts"',
    ],
    [
      "NODE_OPTIONS='--import tsx' node ./a.ts",
      "NODE_OPTIONS='--import vite-plus/register' node ./a.ts",
    ],
    ['NODE_OPTIONS=--import=tsx mocha', 'NODE_OPTIONS=--import=vite-plus/register mocha'],
    [
      'cross-env NODE_OPTIONS="--trace-warnings --import=tsx" mocha --reporter spec',
      'cross-env NODE_OPTIONS="--trace-warnings --import=vite-plus/register" mocha --reporter spec',
    ],
    [
      'cross-env NODE_OPTIONS="--import "tsx mocha',
      'cross-env NODE_OPTIONS="--import vite-plus/register" mocha',
    ],
    [
      'cross-env NODE_OPTIONS=--import" tsx" mocha',
      'cross-env NODE_OPTIONS="--import vite-plus/register" mocha',
    ],
    [
      'cross-env node_options=--import=tsx node ./a.ts',
      'cross-env node_options=--import=vite-plus/register node ./a.ts',
    ],
    [
      'TSX_TSCONFIG_PATH=cli.json NODE_OPTIONS=--import=tsx node ./a.ts',
      'TSX_TSCONFIG_PATH=cli.json NODE_OPTIONS=--import=vite-plus/register node ./a.ts',
    ],
    [
      'NODE_OPTIONS=--import=tsx node --import tsx ./a.ts',
      'NODE_OPTIONS=--import=vite-plus/register node --import vite-plus/register ./a.ts',
    ],
    [
      'NODE_OPTIONS=--import=tsx concurrently "node ./a.ts" "node --test"',
      'NODE_OPTIONS=--import=vite-plus/register concurrently "node ./a.ts" "node --test"',
    ],
    [
      'TSX_TSCONFIG_PATH=cli.json concurrently "node --import tsx ./a.ts"',
      'TSX_TSCONFIG_PATH=cli.json concurrently "node --import vite-plus/register ./a.ts"',
    ],
    [
      'cross-env-shell NODE_OPTIONS=--import=tsx "node --import tsx ./a.ts"',
      'cross-env-shell NODE_OPTIONS=--import=vite-plus/register "node --import vite-plus/register ./a.ts"',
    ],
    [
      'concurrently "tsx watch src/api.ts" "vp dev"',
      'concurrently "vpx --watch src/api.ts" "vp dev"',
    ],
    [
      'concurrently --names "api,web" "tsx watch src/api.ts" "vp dev"',
      'concurrently --names "api,web" "vpx --watch src/api.ts" "vp dev"',
    ],
    ["nodemon --exec 'tsx src/a.ts'", "nodemon --exec 'vpx src/a.ts'"],
    ["sh -c 'tsx src/a.ts && vp build'", "sh -c 'vpx src/a.ts && vp build'"],
    ["bash -lc 'tsx src/a.ts'", "bash -lc 'vpx src/a.ts'"],
    ["nodemon --watch src --exec 'tsx src/a.ts'", "nodemon --watch src --exec 'vpx src/a.ts'"],
    ['cross-env-shell "tsx src/a.ts"', 'cross-env-shell "vpx src/a.ts"'],
  ])('rewrites %s', (command, expected) => {
    const result = rewriteTsxCommand(command);
    expect(result.command).toBe(expected);
    expect(result.kept).toEqual([]);
    // Running the migration again changes nothing.
    expect(rewriteTsxCommand(expected)).toEqual({ command: expected, kept: [] });
  });

  it.each([
    ['vpx ./a.ts'],
    ['vp build'],
    ['oxlint src/app.tsx'],
    ['node ./a.js'],
    ['tsx-foo ./a.ts'],
  ])('leaves %s alone', (command) => {
    expect(rewriteTsxCommand(command)).toEqual({ command, kept: [] });
  });

  it.each([
    ["tsx -e 'console.log(1)'", '--eval or --print'],
    ['tsx --print 1', '--eval or --print'],
    ['tsx -c ./a.js', '-c or --check'],
    ['tsx', 'REPL'],
    ['tsx watch', 'REPL'],
    ['tsx --test', 'list the test files'],
    ['tsx src/index', '`src/index` has no file extension'],
    ['tsx --watch-path=src ./a.ts', '--watch-path'],
    ['tsx --watch_path=src ./a.ts', '--watch-path'],
    ['tsx ./a.ts | tee log', 'shell syntax'],
    ['tsx $ENTRY', 'shell syntax'],
    ['tsx %ENTRY%.ts', 'shell syntax'],
    [String.raw`.\node_modules\.bin\tsx.cmd scripts/a.ts`, 'shell syntax'],
    // A quoted argument of a program that does not run commands is data.
    ['echo "tsx scripts/build.ts"', 'does not rewrite this use of tsx'],
    // Only the value of `-c` is a command; the next argument is the shell's `$0`.
    [`sh -c 'echo "$0"' 'tsx a.ts'`, 'does not rewrite this use of tsx'],
    ['NODE_OPTIONS=--import=tsx tsx ./a.ts', 'NODE_OPTIONS'],
    // Windows reads environment variable names in any case.
    ['cross-env node_options=--import=tsx tsx ./a.ts', 'NODE_OPTIONS'],
    // Windows also finds the tsx bin as `TSX`.
    ['TSX ./a.ts', 'does not rewrite this use of tsx'],
    ['export TSX_TSCONFIG_PATH=cli.json && tsx ./a.ts', 'shell syntax'],
    ['tsx watch --test ./a.test.ts', '`vpx --watch` does not run `--test`'],
    ['tsx --watch --test ./a.test.ts', '`vpx --watch` does not run `--test`'],
    [
      'NODE_OPTIONS=--import=tsx concurrently "tsx ./a.ts" "node --import tsx ./b.ts"',
      'NODE_OPTIONS',
    ],
    ['NODE_OPTIONS=--loader=tsx/esm node --import tsx ./a.ts', 'NODE_OPTIONS'],
    ['NODE_OPTIONS="--import=tsx --require=tsx/cjs" node ./a.ts', 'NODE_OPTIONS'],
    ['NODE_OPTIONS="--import=tsx" node -r tsx/cjs ./a.cts', 'NODE_OPTIONS'],
    ['NODE_OPTIONS="--import=\'tsx\'" node --import tsx ./a.ts', 'NODE_OPTIONS'],
    ['NODE_OPTIONS=--import=tsx runner --require tsx/cjs', 'does not rewrite this use of tsx'],
    ['NODE_OPTIONS="$NODE_OPTIONS --import tsx" node ./a.ts', 'shell syntax'],
    ['node ./a.ts --import tsx', 'does not rewrite this use of tsx'],
    ['node --eval "--import tsx"', 'does not rewrite this use of tsx'],
    ['node --title "--import tsx" ./a.ts', 'does not rewrite this use of tsx'],
    ['echo "NODE_OPTIONS=--import=tsx"', 'does not rewrite this use of tsx'],
  ])('keeps %s', (command, reason) => {
    const result = rewriteTsxCommand(command);
    expect(result.command).toBe(command);
    expect(result.kept).toEqual([expect.stringContaining(reason)]);
  });

  it('rewrites the parts of a command list that vpx can run', () => {
    const result = rewriteTsxCommand("tsx ./a.ts && tsx -e 'run()'");
    expect(result.command).toBe("vpx ./a.ts && tsx -e 'run()'");
    expect(result.kept).toEqual([expect.stringContaining('--eval')]);
  });

  it.skipIf(process.platform === 'win32').each([
    ['NODE_OPTIONS="--import "tsx', '--import vite-plus/register'],
    ["NODE_OPTIONS=--import' tsx'", '--import vite-plus/register'],
    [`NODE_OPTIONS='--import "tsx"'`, '--import "vite-plus/register"'],
  ])('preserves shell assignment semantics for %s', (assignment, expected) => {
    const command = `${assignment} sh -c 'printenv NODE_OPTIONS'`;
    const result = rewriteTsxCommand(command);
    expect(result.kept).toEqual([]);
    expect(execFileSync('sh', ['-c', result.command], { encoding: 'utf8' }).trim()).toBe(expected);
    expect(rewriteTsxCommand(result.command).command).toBe(result.command);
  });

  it.skipIf(process.platform === 'win32')(
    'does not split NODE_OPTIONS data at an unquoted tab',
    () => {
      const command = `NODE_OPTIONS='--title=a\t--import=tsx' node --eval 'process.stdout.write(process.title)'`;
      const result = rewriteTsxCommand(command);
      expect(result.command).toBe(command);
      expect(execFileSync('sh', ['-c', result.command], { encoding: 'utf8' })).toBe(
        'a\t--import=tsx',
      );
    },
  );

  it.each([
    [
      'node --import tsx ./a.ts --import tsx',
      'node --import vite-plus/register ./a.ts --import tsx',
    ],
    [
      'node --import tsx -- ./a.ts --import tsx',
      'node --import vite-plus/register -- ./a.ts --import tsx',
    ],
    [
      'node --title "--import tsx" --import tsx ./a.ts',
      'node --title "--import tsx" --import vite-plus/register ./a.ts',
    ],
    [
      'node --import tsx --eval "--import tsx"',
      'node --import vite-plus/register --eval "--import tsx"',
    ],
    [
      'NODE_OPTIONS=\'--import tsx --title "--import tsx"\' node ./a.ts',
      'NODE_OPTIONS=\'--import vite-plus/register --title "--import tsx"\' node ./a.ts',
    ],
  ])('only replaces preload modules in %s', (command, expected) => {
    expect(rewriteTsxCommand(command).command).toBe(expected);
    expect(rewriteTsxCommand(expected).command).toBe(expected);
  });

  describe('with the scripts it runs', () => {
    let dir: string;
    const write = (file: string, source: string) => {
      const target = path.join(dir, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, source);
    };
    const tsconfig = (name: string, config: JsonObject) => {
      const file = path.join(dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(config));
    };

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-tsx-scripts-'));
      fs.writeFileSync(path.join(dir, 'package.json'), '{}\n');
      fs.writeFileSync(path.join(dir, 'esm.cts'), 'export const a = 1;\n');
      fs.writeFileSync(path.join(dir, 'cjs.cts'), 'exports.a = 1;\n');
      fs.writeFileSync(
        path.join(dir, 'dirname.ts'),
        "import fs from 'node:fs';\nfs.readdirSync(__dirname);\n",
      );
      fs.writeFileSync(
        path.join(dir, 'plain.ts'),
        "import fs from 'node:fs';\nfs.readdirSync('.');\n",
      );
      fs.writeFileSync(
        path.join(dir, 'exports.ts'),
        "import fs from 'node:fs';\nmodule.exports = fs.readdirSync('.');\n",
      );
      // ES module idioms that only look like CommonJS globals.
      fs.writeFileSync(
        path.join(dir, 'esm-idioms.ts'),
        [
          "import path from 'node:path';",
          "import { createRequire } from 'node:module';",
          "import { fileURLToPath } from 'node:url';",
          'const __dirname = path.dirname(fileURLToPath(import.meta.url));',
          'const require = createRequire(import.meta.url);',
          "const pkg = require(path.join(__dirname, 'package.json'));",
          'console.log(pkg.exports.x);',
          '',
        ].join('\n'),
      );
      // `cd tools` stops the checks; this script would keep tsx otherwise.
      fs.mkdirSync(path.join(dir, 'tools'));
      fs.writeFileSync(
        path.join(dir, 'tools/only.ts'),
        "import fs from 'node:fs';\nfs.readdirSync(__dirname);\n",
      );
      fs.writeFileSync(path.join(dir, 'tools/plain.ts'), 'export {};\n');
      // `vpx` resolves `require('./helper.js')` to `helper.ts`, as tsx does.
      fs.writeFileSync(path.join(dir, 'helper.ts'), 'exports.x = 1;\n');
      fs.writeFileSync(path.join(dir, 'require-js.cts'), "const { x } = require('./helper.js');\n");
      fs.writeFileSync(path.join(dir, 'require-bare.cts'), "const { x } = require('./helper');\n");
      // Compact ES module syntax, and CommonJS that only looks like it.
      fs.writeFileSync(path.join(dir, 'compact.ts'), 'export{};console.log(__dirname);\n');
      fs.writeFileSync(
        path.join(dir, 'import-equals.cts'),
        "import fs = require('node:fs');\nexport = fs.readdirSync(__dirname);\n",
      );
      fs.writeFileSync(path.join(dir, 'importer.ts'), 'importer.run(__dirname);\n');
      fs.writeFileSync(
        path.join(dir, 'commented.ts'),
        "import fs from 'node:fs';\n// const require = createRequire(import.meta.url);\nrequire('./x');\n",
      );
      // A CommonJS global named only in a comment is not a use.
      fs.writeFileSync(
        path.join(dir, 'comment-only.ts'),
        "import fs from 'node:fs';\n// no require() or __dirname here\nfs.readdirSync('.');\n",
      );
      // A `//` in a string does not start a comment that hides the rest of the line.
      fs.writeFileSync(
        path.join(dir, 'string-url.ts'),
        "import fs from 'node:fs'; const url = 'http://x'; fs.readdirSync(__dirname);\n",
      );
      fs.writeFileSync(
        path.join(dir, 'export-assign.ts'),
        "import fs from 'node:fs';\nexport = fs;\n",
      );
      fs.writeFileSync(
        path.join(dir, 'bracket.ts'),
        "import fs from 'node:fs';\nexports['result'] = fs.statSync('.');\n",
      );
      // The declaration covers only the function, not the module-level `require`.
      fs.writeFileSync(
        path.join(dir, 'inner.ts'),
        [
          "import { createRequire } from 'node:module';",
          'function load() {',
          '  const require = createRequire(import.meta.url);',
          "  return require('./x');",
          '}',
          "require('./setup');",
          '',
        ].join('\n'),
      );
      fs.mkdirSync(path.join(dir, 'tests'));
      fs.writeFileSync(path.join(dir, 'tests/ok.test.ts'), 'export {};\n');
      fs.writeFileSync(
        path.join(dir, 'banner.ts'),
        "/* banner */ import fs from 'node:fs'; fs.readdirSync(__dirname);\n",
      );
      fs.writeFileSync(
        path.join(dir, 'cli-guard.ts'),
        "import fs from 'node:fs';\nif (require.main === module) fs.readdirSync('.');\n",
      );
      fs.writeFileSync(path.join(dir, 'builtin.cts'), "const fs = require('node:fs');\n");
      fs.writeFileSync(
        path.join(dir, 'module-filename.ts'),
        "import fs from 'node:fs';\nconsole.log(module.filename);\n",
      );
      fs.writeFileSync(
        path.join(dir, 'node-module.ts'),
        "import module from 'node:module';\nconst require = module.createRequire(import.meta.url);\nrequire('node:fs');\n",
      );
      fs.writeFileSync(
        path.join(dir, 'template-require.cts'),
        'const { x } = require(`./helper.js`);\n',
      );
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it.each([
      ['tsx esm.cts', '`esm.cts` uses import or export'],
      ['node --import tsx ./esm.cts', '`./esm.cts` uses import or export'],
      ['node --import tsx --import ./esm.cts ./plain.ts', '`./esm.cts` uses import or export'],
      ['NODE_OPTIONS=--import=tsx node ./esm.cts', '`./esm.cts` uses import or export'],
      [
        'NODE_OPTIONS="--import tsx --import ./esm.cts" node ./plain.ts',
        '`./esm.cts` uses import or export',
      ],
      ['NODE_OPTIONS="--import tsx --import ./esm.cts" mocha', '`./esm.cts` uses import or export'],
      [
        'NODE_OPTIONS=--import=tsx concurrently "node ./esm.cts" "node --import tsx ./plain.ts"',
        '`./esm.cts` uses import or export',
      ],
      [
        'node --import tsx --test plain.ts dirname.ts',
        '`dirname.ts` mixes import or export with CommonJS globals',
      ],
      ['node --import tsx generated.ts', '`generated.ts` does not exist yet'],
      ['tsx watch dirname.ts', '`dirname.ts` mixes import or export with CommonJS globals'],
      [
        'tsx --test plain.ts dirname.ts',
        '`dirname.ts` mixes import or export with CommonJS globals',
      ],
      [
        'concurrently "tsx dirname.ts"',
        '`dirname.ts` mixes import or export with CommonJS globals',
      ],
      ['tsx exports.ts', '`exports.ts` mixes import or export with CommonJS globals'],
      ['tsx compact.ts', '`compact.ts` mixes import or export with CommonJS globals'],
      ['tsx commented.ts', '`commented.ts` mixes import or export with CommonJS globals'],
      ['tsx bracket.ts', '`bracket.ts` mixes import or export with CommonJS globals'],
      ['tsx string-url.ts', '`string-url.ts` mixes import or export with CommonJS globals'],
      ['tsx export-assign.ts', '`export-assign.ts` mixes import or export with CommonJS globals'],
      ['tsx banner.ts', '`banner.ts` mixes import or export with CommonJS globals'],
      ['tsx cli-guard.ts', '`cli-guard.ts` mixes import or export with CommonJS globals'],
      [
        'tsx module-filename.ts',
        '`module-filename.ts` mixes import or export with CommonJS globals',
      ],
      [
        'node --require tsx/cjs --require ./esm.cts ./builtin.cts',
        '`./esm.cts` uses import or export',
      ],
      ['generate && tsx generated.ts', '`generated.ts` does not exist yet'],
      ['tsx inner.ts', '`inner.ts` mixes import or export with CommonJS globals'],
    ])('keeps %s', (command, reason) => {
      expect(rewriteTsxCommand(command, dir)).toEqual({
        command,
        kept: [expect.stringContaining(reason)],
      });
    });

    it('checks a preload given as an absolute path', () => {
      // A root-level path is absolute on Windows too, unlike a temporary directory with
      // an 8.3 name such as `RUNNER~1`, which reads as shell syntax.
      const command = 'tsx --require /vp-missing-preload/setup.cts ./builtin.cts';
      expect(rewriteTsxCommand(command, dir)).toEqual({
        command,
        kept: [expect.stringContaining('`/vp-missing-preload/setup.cts` does not exist yet')],
      });
    });

    it.each([
      ['tsx cjs.cts', 'vpx cjs.cts'],
      ['tsx plain.ts', 'vpx plain.ts'],
      ['tsx esm-idioms.ts', 'vpx esm-idioms.ts'],
      ['tsx comment-only.ts', 'vpx comment-only.ts'],
      ['tsx require-bare.cts', 'vpx require-bare.cts'],
      ['tsx require-js.cts', 'vpx require-js.cts'],
      ['tsx template-require.cts', 'vpx template-require.cts'],
      ['tsx builtin.cts', 'vpx builtin.cts'],
      ['tsx node-module.ts', 'vpx node-module.ts'],
      ['tsx import-equals.cts', 'vpx import-equals.cts'],
      ['tsx importer.ts', 'vpx importer.ts'],
      ['tsx --test plain.ts', 'vpx --test plain.ts'],
      [
        'node --import tsx --eval 1 generated.ts',
        'node --import vite-plus/register --eval 1 generated.ts',
      ],
      [
        'NODE_OPTIONS=--import=tsx node --eval 1 generated.ts',
        'NODE_OPTIONS=--import=vite-plus/register node --eval 1 generated.ts',
      ],
      [
        'node --import tsx --test tests/*.test.ts',
        'node --import vite-plus/register --test tests/*.test.ts',
      ],
      // A glob, and a script after a shell state change, are not checked.
      ['tsx --test tests/*.test.ts', 'vpx --test tests/*.test.ts'],
      ['cd tools && tsx only.ts', 'cd tools && vpx only.ts'],
    ])('rewrites %s', (command, expected) => {
      expect(rewriteTsxCommand(command, dir)).toEqual({ command: expected, kept: [] });
    });

    it('rewrites a script with __dirname in an ES module package', () => {
      fs.writeFileSync(path.join(dir, 'package.json'), '{ "type": "module" }\n');
      // `"type": "module"` already ran it as an ES module under tsx.
      expect(rewriteTsxCommand('tsx dirname.ts', dir).command).toBe('vpx dirname.ts');
    });

    describe('with an ES module that uses `module` or `exports`', () => {
      const wrapped = [
        'module.exports = 1;',
        "exports['a'] = 1;",
        '(module.exports as any).a = 1;',
        'export = 1;',
        "if (typeof module !== 'undefined') console.log(module.filename);",
        "import fs from 'node:fs';\nmodule.exports = fs;",
        "import { type Stats } from 'node:fs';\nmodule.exports = {} as Stats;",
        'namespace N { export const a = 1; }\nmodule.exports = N;',
      ];

      // tsx compiles such a file to CommonJS, also where Node.js loads it as an ES module.
      it.each(wrapped)('keeps %j', (source) => {
        for (const [type, files] of [
          ['module', ['main.ts', 'main.tsx', 'main.mts']],
          ['commonjs', ['main.mts']],
          [undefined, ['main.mts']],
        ] as const) {
          write('package.json', JSON.stringify({ type }));
          for (const file of files) {
            write(file, source);
            for (const command of [
              `tsx ${file}`,
              `tsx watch ${file}`,
              `node --import tsx ./${file}`,
              `tsx --import ./${file} plain.ts`,
            ]) {
              expect(rewriteTsxCommand(command, dir)).toEqual({
                command,
                kept: [expect.stringContaining('uses module, exports, or `export =`')],
              });
            }
          }
        }
      });

      it('keeps a .jsx script', () => {
        write('package.json', '{ "type": "module" }');
        write('main.jsx', 'module.exports = 1;');
        expect(rewriteTsxCommand('tsx main.jsx', dir).kept).toHaveLength(1);
      });

      // Both run these as ES modules.
      it.each([
        ['main.ts', 'export const a = 1;\nif (require.main === module) console.log(a);'],
        ['main.ts', 'export {};\nmodule.exports = 1;'],
        ['main.ts', 'export interface A { a: 1 }\nmodule.exports = 1;'],
        ['main.ts', "export type { Stats } from 'node:fs';\nmodule.exports = 1;"],
        ['main.ts', "import.meta.url;\nif (typeof module !== 'undefined') module.exports = 1;"],
        ['main.mts', 'export const a = 1;\nif (require.main === module) console.log(a);'],
        ['main.js', 'module.exports = 1;'],
        ['main.mjs', 'module.exports = 1;'],
        // Not the globals.
        ['main.ts', "import module from 'node:module';\nmodule.builtinModules;"],
        ['main.ts', 'const { exports } = { exports: 1 };\nconsole.log(exports);'],
        ['main.ts', 'class Registry { [module: string]: unknown }\nnew Registry();'],
        ['main.ts', 'namespace N { export const module = 1; }\nimport m = N.module;\nm;'],
        ['main.ts', '// module.exports = 1;'],
        // Not defined under tsx either.
        ['main.ts', "require('node:fs');"],
        ['main.ts', "import fs = require('node:fs');\nfs.existsSync('.');"],
        // CommonJS in both.
        ['main.cts', 'module.exports = 1;'],
      ])('rewrites %s with %j', (file, source) => {
        write('package.json', '{ "type": "module" }');
        write(file, source);
        expect(rewriteTsxCommand(`tsx ${file}`, dir)).toEqual({
          command: `vpx ${file}`,
          kept: [],
        });
      });

      it('suggests .cts only where vpx can run the renamed file', () => {
        write('package.json', '{ "type": "module" }');
        for (const [file, source, suggested] of [
          ['main.ts', 'module.exports = 1;', true],
          ['main.mts', 'module.exports = 1;', true],
          ['main.tsx', 'module.exports = 1;', false],
          ['main.ts', "import fs from 'node:fs';\nmodule.exports = fs;", false],
        ] as const) {
          write(file, source);
          expect(rewriteTsxCommand(`tsx ${file}`, dir).kept[0].includes('.cts')).toBe(suggested);
        }
      });
    });

    it('does not read the exports of a namespace as ES module syntax', () => {
      for (const file of ['namespace.cts', 'namespace.ts']) {
        write(
          file,
          [
            "import fs = require('node:fs');",
            'namespace A.B { export const a = 1; export namespace C { export const c = 1; } }',
            'namespace D { export import exists = fs.existsSync; }',
            'console.log(A.B.C.c, D.exists(__filename));',
          ].join('\n'),
        );
        expect(rewriteTsxCommand(`tsx ${file}`, dir).command).toBe(`vpx ${file}`);
      }
    });

    describe('with a tsconfig `module`', () => {
      const ES_MODULE = 'its tsconfig `module` makes `vpx` run it as an ES module';

      beforeEach(() => {
        for (const [file, source] of [
          ['globals.ts', "console.log(require('./helper.js').x);\n"],
          ['globals.tsx', 'console.log(__dirname);\n'],
          ['globals.cts', 'console.log(__dirname);\n'],
          ['globals.js', 'console.log(__dirname);\n'],
          ['equals.ts', "import fs = require('node:fs');\nfs.readdirSync('.');\n"],
          ['no-globals.ts', "console.log('ok');\n"],
          // A comment marker in a regular expression, a cast, and an ambient declaration.
          ['regexp.ts', "'x'.replace(/^file:\\/\\//, '') || __dirname;\n"],
          ['cast.ts', '(module as any).exports = 1;\n'],
          [
            'types.ts',
            "import type { Stats } from 'node:fs';\nexports.a = __dirname as Stats['a'];\n",
          ],
          ['types.tsx', 'export interface A {}\nconsole.log(__dirname);\n'],
          [
            'types.cts',
            "import type { Stats } from 'node:fs';\nexports.a = __dirname as Stats['a'];\n",
          ],
          ['only-types.ts', "import type { Stats } from 'node:fs';\nconsole.log({} as Stats);\n"],
          ['requires-types.cts', "require('./types');\n"],
          ['ambient.ts', "declare const require: any;\nrequire('node:fs');\n"],
          // Local names and types are not the CommonJS globals.
          [
            'local.ts',
            [
              "for (const module of ['a']) console.log(module.length);",
              "['a'].map((exports) => exports.length);",
              'function load() { const __dirname = "."; return __dirname; }',
              'const options = { require: 1, module: load.name };',
              'let r: typeof require | undefined;',
              'interface A { module: string }',
              '',
            ].join('\n'),
          ],
        ]) {
          fs.writeFileSync(path.join(dir, file), source);
        }
        tsconfig('es.json', { compilerOptions: { module: 'esnext' }, include: ['src'] });
        tsconfig('cjs.json', { compilerOptions: { module: 'commonjs' } });
      });

      it.each(['es6', 'ES2015', 'es2020', 'es2022', 'ESNext'])(
        'keeps CommonJS globals in TypeScript with %s',
        (module) => {
          tsconfig('tsconfig.json', { compilerOptions: { module } });
          for (const type of [undefined, 'commonjs']) {
            fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type }));
            for (const command of [
              'tsx globals.ts',
              'tsx watch globals.tsx',
              'tsx equals.ts',
              'tsx regexp.ts',
              'tsx cast.ts',
              'tsx ambient.ts',
              'tsx --test plain.ts globals.ts',
              'node --import tsx ./globals.ts',
              'node --import tsx --import ./globals.ts ./plain.ts',
              'NODE_OPTIONS="--import tsx --import ./globals.ts" node ./plain.ts',
            ]) {
              expect(rewriteTsxCommand(command, dir)).toEqual({
                command,
                kept: [expect.stringContaining(ES_MODULE)],
              });
            }
          }
        },
      );

      it.each([
        ['tsx globals.cts', 'vpx globals.cts'],
        ['tsx globals.js', 'vpx globals.js'],
        ['tsx no-globals.ts', 'vpx no-globals.ts'],
        ['tsx local.ts', 'vpx local.ts'],
        // `require()` loads the preload as CommonJS.
        ['tsx --require ./globals.ts plain.ts', 'vpx --require ./globals.ts plain.ts'],
        ['tsx -r=./globals.ts plain.ts', 'vpx -r=./globals.ts plain.ts'],
        ['tsx -r ./types.cts plain.ts', 'vpx -r ./types.cts plain.ts'],
        ['tsx -r ./only-types.ts plain.ts', 'vpx -r ./only-types.ts plain.ts'],
        [
          'tsx --tsconfig cjs.json -r ./types.ts plain.ts',
          'vpx --tsconfig cjs.json -r ./types.ts plain.ts',
        ],
        ['tsx --tsconfig cjs.json globals.ts', 'vpx --tsconfig cjs.json globals.ts'],
        ['TSX_TSCONFIG_PATH=cjs.json tsx globals.ts', 'TSX_TSCONFIG_PATH=cjs.json vpx globals.ts'],
        [
          'NODE_OPTIONS="--import ./globals.ts" tsx --tsconfig cjs.json plain.ts',
          'NODE_OPTIONS="--import ./globals.ts" vpx --tsconfig cjs.json plain.ts',
        ],
      ])('rewrites %s with esnext', (command, expected) => {
        tsconfig('tsconfig.json', { compilerOptions: { module: 'esnext' } });
        expect(rewriteTsxCommand(command, dir)).toEqual({ command: expected, kept: [] });
      });

      it.each([undefined, 'commonjs', 'node16', 'nodenext', 'preserve'])(
        'rewrites CommonJS globals with %s',
        (module) => {
          tsconfig('tsconfig.json', { compilerOptions: { module } });
          expect(rewriteTsxCommand('tsx globals.ts', dir).command).toBe('vpx globals.ts');
        },
      );

      it.each([
        'tsx --require ./types.ts plain.ts',
        'tsx -r ./types.tsx plain.ts',
        'node --import tsx --require ./types.ts plain.ts',
        'tsx requires-types.cts',
      ])('keeps a required file with types and CommonJS globals in %s', (command) => {
        for (const type of [undefined, 'commonjs']) {
          fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type }));
          tsconfig('tsconfig.json', { compilerOptions: { module: 'esnext' } });
          expect(rewriteTsxCommand(command, dir)).toEqual({
            command,
            kept: [expect.stringContaining(ES_MODULE)],
          });
          for (const module of [undefined, 'commonjs', 'nodenext']) {
            tsconfig('tsconfig.json', { compilerOptions: { module } });
            expect(rewriteTsxCommand(command, dir).kept).toEqual([]);
          }
        }
      });

      it('does not suggest .cts for a .tsx script', () => {
        tsconfig('tsconfig.json', { compilerOptions: { module: 'esnext' } });
        expect(rewriteTsxCommand('tsx globals.ts', dir).kept[0]).toContain('rename it to .cts');
        expect(rewriteTsxCommand('tsx globals.tsx', dir).kept[0]).not.toContain('.cts');
      });

      it('uses the tsconfig of the package behind a symbolic link', () => {
        tsconfig('packages/tool/tsconfig.json', { compilerOptions: { module: 'esnext' } });
        fs.writeFileSync(path.join(dir, 'packages/tool/cli.ts'), 'console.log(__dirname);\n');
        fs.mkdirSync(path.join(dir, 'node_modules'));
        fs.symlinkSync(
          path.join(dir, 'packages/tool'),
          path.join(dir, 'node_modules/tool'),
          'junction',
        );
        expect(rewriteTsxCommand('tsx node_modules/tool/cli.ts', dir).kept).toEqual([
          expect.stringContaining(ES_MODULE),
        ]);
      });

      it('uses the tsconfig that owns the script', () => {
        tsconfig('tsconfig.json', { compilerOptions: { module: 'esnext' }, include: ['src'] });
        expect(rewriteTsxCommand('tsx globals.ts', dir).command).toBe('vpx globals.ts');
        tsconfig('app/base.json', { compilerOptions: { module: 'esnext' } });
        fs.writeFileSync(path.join(dir, 'app/globals.ts'), 'console.log(__dirname);\n');
        tsconfig('app/tsconfig.json', { extends: './base.json' });
        expect(rewriteTsxCommand('tsx app/globals.ts', dir).kept).toEqual([
          expect.stringContaining(ES_MODULE),
        ]);
      });

      it.each([
        'tsx --tsconfig es.json globals.ts',
        'tsx --tsconfig=es.json globals.ts',
        'tsx --tsconfig=es.json --import ./globals.ts plain.ts',
        'TSX_TSCONFIG_PATH=es.json tsx globals.ts',
        'cross-env TSX_TSCONFIG_PATH=es.json tsx globals.ts',
        'TSX_TSCONFIG_PATH=es.json node --import tsx ./globals.ts',
        'TSX_TSCONFIG_PATH=cjs.json tsx --tsconfig es.json globals.ts',
        'NODE_OPTIONS="--import ./globals.ts" tsx watch --tsconfig es.json plain.ts',
        'tsx --tsconfig es.json --require ./types.ts plain.ts',
        'tsx --tsconfig es.json requires-types.cts',
      ])('applies the selected tsconfig to a script it does not include in %s', (command) => {
        expect(rewriteTsxCommand(command, dir)).toEqual({
          command,
          kept: [expect.stringContaining(ES_MODULE)],
        });
      });
    });

    describe('with the files a script requires', () => {
      beforeEach(() => {
        fs.mkdirSync(path.join(dir, 'lib'));
        for (const [file, source] of [
          ['esm.cts', 'export const answer = 42;\n'],
          ['cjs.cts', 'exports.answer = 42;\n'],
          ['compiled.cts', 'export const answer = 42;\n'],
          ['compiled.cjs', 'exports.answer = 42;\n'],
          ['esm.ts', 'export const answer = 42;\n'],
          ['mixed.ts', "import fs from 'node:fs';\nexport const a = fs.statSync(__dirname);\n"],
          ['view.tsx', "import fs from 'node:fs';\nexport const a = fs.statSync(__dirname);\n"],
          ['nested.ts', "exports.answer = require('./esm.cjs').answer;\n"],
          ['cycle.ts', "exports.a = 1;\nrequire('./cycle.js');\nrequire('../cycle.cjs');\n"],
          ['output.cjs', 'export const answer = 42;\n'],
          ['chain.cjs', "module.exports = require('./esm.cts');\n"],
          ['mixed-js.js', "import fs from 'node:fs';\nexport const a = fs.statSync(__dirname);\n"],
          ['types.cts', "import type { Stats } from 'node:fs';\nexport = {} as Stats;\n"],
          ['param.ts', 'export const f = (l: string[]) => l.map((module) => module.length);\n'],
          ['folder.tsx', "import fs from 'node:fs';\nexport const a = fs.statSync(__dirname);\n"],
          ['folder.ts/index.txt', ''],
          ['config.ts', 'export const root = __dirname;\n'],
          ['config.js', 'exports.root = __dirname;\n'],
          ['data.ts', 'export const root = __dirname;\n'],
          ['data.json', '{}\n'],
          ['index/index.ts', 'export const root = __dirname;\n'],
          ['main/package.json', '{ "main": "./dist/main.js" }\n'],
          ['main/dist/main.ts', 'export const root = __dirname;\n'],
          ['main/index.js', 'exports.root = __dirname;\n'],
          ['built/package.json', '{ "main": "./dist/main.js" }\n'],
          ['built/dist/main.ts', 'export const root = __dirname;\n'],
          ['built/dist/main.js', 'exports.root = __dirname;\n'],
          ['view-output.tsx', 'export const root = __dirname;\n'],
          ['view-output.js', 'exports.root = __dirname;\n'],
          ['jsx-first.tsx', 'export const root = __dirname;\n'],
          ['jsx-first.jsx', 'exports.root = __dirname;\n'],
          ['parent.ts', 'export const root = __dirname;\n'],
          ['parent/index.js', 'exports.root = __dirname;\n'],
          ['parent/child.js', "exports.root = require('..').root;\n"],
          ['node_modules/dep/index.ts', 'export const root = __dirname;\n'],
          ['iface.ts', 'export default interface A {}\nconsole.log(__dirname);\n'],
        ]) {
          fs.mkdirSync(path.dirname(path.join(dir, 'lib', file)), { recursive: true });
          fs.writeFileSync(path.join(dir, 'lib', file), source);
        }
      });

      it.each([
        ['./lib/esm.cjs', '`lib/esm.cts`, which `main.cts` requires, uses import or export'],
        ['./lib/esm.cts', '`lib/esm.cts`, which `main.cts` requires, uses import or export'],
        // The loader takes the source before the compiled output next to it.
        [
          './lib/compiled.cjs',
          '`lib/compiled.cts`, which `main.cts` requires, uses import or export',
        ],
        [
          './lib/mixed.js',
          '`lib/mixed.ts`, which `main.cts` requires, mixes import or export with CommonJS globals',
        ],
        [
          './lib/view.jsx',
          '`lib/view.tsx`, which `main.cts` requires, mixes import or export with CommonJS globals',
        ],
        ['./lib/nested.js', '`esm.cts`, which `nested.ts` requires, uses import or export'],
        ['./lib/chain.cjs', '`esm.cts`, which `chain.cjs` requires, uses import or export'],
        ['./lib/output.cjs', '`lib/output.cjs`, which `main.cts` requires, uses import or export'],
        [
          './lib/mixed-js.js',
          '`lib/mixed-js.js`, which `main.cts` requires, mixes import or export with CommonJS globals',
        ],
        // A directory is not the source of the required file.
        [
          './lib/folder.js',
          '`lib/folder.tsx`, which `main.cts` requires, mixes import or export with CommonJS globals',
        ],
        // Without an extension, TypeScript also comes first.
        ...[
          ['./lib/config', 'lib/config.ts'],
          ['./lib/config.js', 'lib/config.ts'],
          ['./lib/data', 'lib/data.ts'],
          ['./lib/view-output', 'lib/view-output.tsx'],
          ['./lib/folder', 'lib/folder.tsx'],
          ['./lib/index', 'lib/index/index.ts'],
          ['./lib/index/', 'lib/index/index.ts'],
          ['./lib/main', 'lib/main/dist/main.ts'],
          ['./lib/built', 'lib/built/dist/main.ts'],
        ].map(([request, file]) => [
          request,
          `\`${file}\`, which \`main.cts\` requires, mixes import or export with CommonJS globals`,
        ]),
      ])('keeps a script that requires %s', (request, reason) => {
        for (const type of [undefined, 'commonjs', 'module']) {
          fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type }));
          for (const source of [
            `console.log(require('${request}').answer);\n`,
            `import lib = require("${request}");\nconsole.log(lib);\n`,
            `const name = 'a/'.replace(/\\/*$/, '');\nmodule.require('${request}'); /** End. */\n`,
            `(module as any).require('${request}' as string);\n`,
          ]) {
            fs.writeFileSync(path.join(dir, 'main.cts'), source);
            for (const command of ['tsx main.cts', 'node --import tsx main.cts']) {
              expect(rewriteTsxCommand(command, dir)).toEqual({
                command,
                kept: [expect.stringContaining(reason)],
              });
            }
          }
        }
      });

      it.each([
        ['main.cts', "require('./lib/cjs.cjs');"],
        ['main.cts', "require('./lib/esm.js');"],
        ['main.cts', "require('./lib/missing.cjs');"],
        ['main.cts', "require('./lib/cycle.js');"],
        ['main.cts', "require('./lib/types.cjs');"],
        ['main.cts', "require('./lib/param.js');"],
        ['main.cts', "// require('./lib/esm.cjs');"],
        ['main.cts', "loader.require('./lib/esm.cjs');"],
        ['main.cts', "require('./lib/esm');"],
        ['main.cts', "require('./lib/missing');"],
        ['main.cts', "require('./lib/data.json');"],
        ['main.cts', "require('lib/config');"],
        ['main.cts', "require('./lib/node_modules/dep');"],
        ['main.cts', "require('./lib/config?x=1');"],
        ['main.cts', "require('./lib/config.ts?x=1');"],
        ['main.cts', "require('./lib/iface');"],
        // A JavaScript file gets the file that Node.js finds, such as the compiled output.
        ['main.js', "require('./lib/compiled.cjs');"],
        ['main.js', "require('./lib/config');"],
        ['main.js', "require('./lib/data');"],
        ['main.js', "require('./lib/main');"],
        ['main.js', "require('./lib/jsx-first');"],
        // Node.js takes `..` for the directory, not for `parent.ts` next to it.
        ['main.js', "require('./lib/parent/child');"],
        // Compiled JavaScript also gets the file that it, or a package.json `main`, names.
        ['main.js', "exports.__esModule = true;\nrequire('./lib/config.js');"],
        ['main.js', "exports.__esModule = true;\nrequire('./lib/built');"],
        ['main.cjs', "exports.__esModule = true;\nrequire('./lib/config');"],
        ['main.js', "const m = require('./lib/config');\nm.__esModule === true ? m.default : m;"],
      ])('rewrites %s with %s', (file, source) => {
        fs.writeFileSync(path.join(dir, 'cycle.cts'), "require('./lib/cycle.js');\n");
        fs.writeFileSync(path.join(dir, file), `${source}\n`);
        expect(rewriteTsxCommand(`tsx ${file}`, dir)).toEqual({
          command: `vpx ${file}`,
          kept: [],
        });
      });
    });

    describe('with the files a script imports', () => {
      beforeEach(() => {
        write(
          'root.ts',
          'export interface Options {}\nexport const root = __dirname;\nexport default root;\n',
        );
      });

      it.each([
        "export { root } from './root.js';",
        "export { type Options, root } from './root.js';",
        "export {} from './root';",
        "export * from './root';",
        "export * as all from './root';",
        "import { root } from './root.js';\nexport const result = root;",
        "import { type Options, root } from './root';\nexport const result = { root } as Options;",
        "import { root } from './root';\nexport { root };",
        "import root from './root';\nexport default root;",
        "import * as all from './root';\nconsole.log(all.root);",
        "import { root } from './root?v=1';\nconsole.log(root);",
        "import {} from './root';",
        "import './root';",
        "import('./root').then(console.log);",
        'import(`./root.js`).then(console.log);',
      ])('keeps a script that loads %s', (source) => {
        write('lib.ts', `${source}\n`);
        write('require.ts', "console.log(require('./lib.js'));\n");
        write('import.mts', "import './lib.js';\n");
        for (const command of [
          'tsx lib.ts',
          'tsx require.ts',
          'tsx import.mts',
          'tsx --require ./lib.ts plain.ts',
          'tsx --import ./lib plain.ts',
          'node --import tsx lib.ts',
        ]) {
          expect(rewriteTsxCommand(command, dir)).toEqual({
            command,
            kept: [
              expect.stringContaining(
                '`root.ts`, which `lib.ts` imports, mixes import or export with CommonJS globals',
              ),
            ],
          });
        }
      });

      const unusedImports = [
        "import { type Options } from './root';\nlet options: Options | undefined;",
        "import { Options } from './root';\nlet options: Options | undefined;",
        "import { root } from './root';\nlet name: typeof root | undefined;",
        "import { Options } from './root';\nexport type { Options };",
        "import root, * as all from './root';",
      ];

      it.each([
        ...unusedImports,
        "import type { Options } from './root';\nlet options: Options | undefined;",
        "export type { Options } from './root';",
        "export { type Options } from './root';",
        "export type * from './root';",
        "let options: import('./root').Options | undefined;",
        "import './missing';",
        "import 'node:fs';",
        "import 'missing';",
        "import './node_modules/dep/index.ts';",
        "import(['./root'][0]);",
      ])('rewrites a script that does not load a file with %s', (source) => {
        write('node_modules/dep/index.ts', 'export const root = __dirname;\n');
        write('main.ts', `${source}\n`);
        expect(rewriteTsxCommand('tsx main.ts', dir)).toEqual({
          command: 'vpx main.ts',
          kept: [],
        });
      });

      it.each(unusedImports.slice(0, 3))(
        'follows an import that the tsconfig keeps for %s',
        (source) => {
          const kept = [expect.stringContaining('`root.ts`, which `main.ts` imports, mixes')];
          write('main.ts', `${source}\n`);
          tsconfig('tsconfig.json', { compilerOptions: { verbatimModuleSyntax: true } });
          expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual(kept);
          tsconfig('tsconfig.json', {
            compilerOptions: { experimentalDecorators: true, emitDecoratorMetadata: true },
          });
          expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([]);
          write('main.ts', `${source}\n@service class Service {}\n`);
          expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual(kept);
        },
      );

      it.each([
        "import { root } from './root';\nclass Service { @root declare name: string; }",
        "class Service { @service(require('./root')) declare name: string; }",
      ])('follows the decorator of a `declare` field in %s', (source) => {
        write('main.ts', `${source}\n`);
        expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([
          expect.stringMatching(/^`root\.ts`, which `main\.ts` (?:imports|requires), mixes/),
        ]);
      });

      it.each([
        ['main.js', "import { root } from './root';"],
        ['main.tsx', "/** @jsx root */\nimport { root } from './root';\n<div />;"],
      ])('follows an import without a use by name in %s', (file, source) => {
        write(file, `${source}\n`);
        expect(rewriteTsxCommand(`tsx ${file}`, dir).kept).toEqual([
          expect.stringContaining(`\`root.ts\`, which \`${file}\` imports, mixes`),
        ]);
      });

      it.each([
        ['paths.mts', 'export const root = __dirname;\n', 'mixes import or export with'],
        ['paths.mjs', 'console.log(__dirname);\n', 'uses'],
        ['esm/paths.ts', 'export const root = __dirname;\n', 'mixes import or export with'],
        ['esm/paths.js', 'console.log(require.main);\n', 'uses'],
      ])('keeps a script that tsx compiles to CommonJS together with %s', (file, source, verb) => {
        write('esm/package.json', '{ "type": "module" }\n');
        write(file, source);
        write('main.ts', `import './${file}';\n`);
        expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([
          expect.stringContaining(
            `\`${file}\`, which \`main.ts\` imports, ${verb} CommonJS globals such as __dirname, require, or module.exports, and \`vpx\` runs it as an ES module`,
          ),
        ]);
        // tsx also runs the file as an ES module here.
        write('main.ts', `import('./${file}');\n`);
        write('main.mts', `import './${file}';\n`);
        write('esm/main.ts', `import '../${file}';\n`);
        for (const script of ['main.ts', 'main.mts', 'esm/main.ts']) {
          expect(rewriteTsxCommand(`tsx ${script}`, dir)).toEqual({
            command: `vpx ${script}`,
            kept: [],
          });
        }
      });
    });

    describe('with names that Node.js does not find', () => {
      const lodash = `;(function () {
  function lodash(value) { return value; }
  lodash.groupBy = function (list) { return list; };
  (module.exports = lodash)._ = lodash;
}.call(this));
`;

      beforeEach(() => {
        write('config.js', "module.exports = { port: 3000, host: 'x' };\n");
        write('types.ts', 'export interface Options {}\nexport const answer = 42;\n');
        write('node_modules/lodash/package.json', '{ "name": "lodash", "main": "lodash.js" }\n');
        write('node_modules/lodash/lodash.js', lodash);
      });

      it.each([
        [
          "import { host } from './config';\nconsole.log(host);",
          missingName('main.ts', 'host', './config') +
            'import the default export and read `host` from it',
        ],
        [
          "export { host } from './config';",
          `${missingName('main.ts', 'host', './config', 'exports')}import the default export and read \`host\` from it, or add \`type\` if it is a type`,
        ],
        [
          "import { groupBy } from 'lodash';\nconsole.log(groupBy([]));",
          missingName('main.ts', 'groupBy', 'lodash') +
            'import the default export and read `groupBy` from it',
        ],
        [
          "import * as _ from 'lodash';\nconsole.log(_.groupBy([]));",
          missingName('main.ts', 'groupBy', 'lodash', 'reads') +
            'import the default export instead of `* as _`',
        ],
        [
          "import * as _ from 'lodash';\nconst { groupBy } = _;\nconsole.log(groupBy([]));",
          missingName('main.ts', 'groupBy', 'lodash', 'reads') +
            'import the default export instead of `* as _`',
        ],
        [
          "export { Options } from './types';",
          '`main.ts` exports `Options` from `./types`, where it is only a type, and `vpx` runs the importing file as an ES module; add `type` to that export',
        ],
        [
          "import { answer, Options } from './types';\nexport { answer, Options };",
          '`main.ts` imports `Options` from `./types`, where it is only a type, and `vpx` runs the importing file as an ES module; add `type` to that import',
        ],
        [
          "import answer from './types';\nconsole.log(answer);",
          '`main.ts` imports `default` from `./types`, which does not export it, and `vpx` runs the importing file as an ES module; use a name that it exports',
        ],
      ])('keeps a script with %j', (source, reason) => {
        write('main.ts', `${source}\n`);
        for (const type of [{}, { type: 'commonjs' }]) {
          write('package.json', JSON.stringify(type));
          tsconfig('tsconfig.json', { compilerOptions: { module: 'commonjs' } });
          expect(rewriteTsxCommand('tsx main.ts', dir)).toEqual({
            command: 'tsx main.ts',
            kept: [reason],
          });
        }
      });

      it('checks the files that a script loads', () => {
        write('lib/index.ts', "export { Options, answer } from '../types';\n");
        write('main.ts', "import { answer } from './lib';\nconsole.log(answer);\n");
        write('main.mts', "import { answer } from './lib';\nconsole.log(answer);\n");
        write('dynamic.ts', "import('./lib').then(console.log);\n");
        write('require.ts', "console.log(require('./lib'));\n");
        for (const [script, verb] of [
          ['main.ts', 'imports'],
          ['main.mts', 'imports'],
          ['dynamic.ts', 'imports'],
          ['require.ts', 'requires'],
        ]) {
          expect(rewriteTsxCommand(`tsx ${script}`, dir).kept).toEqual([
            `\`lib/index.ts\`, which \`${script}\` ${verb}, exports \`Options\` from \`../types\`, where it is only a type, and \`vpx\` runs the importing file as an ES module; add \`type\` to that export`,
          ]);
        }
      });

      it.each([
        "import config from './config';\nconsole.log(config.host);",
        "import * as config from './config';\nconsole.log(config.default.host);",
        "import { default as config } from './config';\nconsole.log(config.host);",
        "import _ from 'lodash';\nconsole.log(_.groupBy([]));",
        "import * as _ from 'lodash';\nconsole.log(_);",
        "import { host } from './config';",
        "import { Options } from './types';\nlet options: Options | undefined;",
        "import type { Options } from './types';\nexport { type Options };",
        "export type { Options } from './types';",
        "export { type Options, answer } from './types';",
        "export * from './types';",
        "export * from './config';",
        "import * as types from './types';\nconsole.log('Options' in types, (types as any).Options);",
        "import('./config').then(({ host }) => console.log(host));",
        "import { host } from './missing';\nconsole.log(host);",
        "import { readFileSync } from 'fs';\nconsole.log(readFileSync);",
        "import { name } from './data.json';\nconsole.log(name);",
      ])('rewrites a script with %j', (source) => {
        write('data.json', '{ "name": "x" }\n');
        write('main.ts', `${source}\n`);
        expect(rewriteTsxCommand('tsx main.ts', dir)).toEqual({
          command: 'vpx main.ts',
          kept: [],
        });
      });

      it('reads JSX', () => {
        write('ui.js', 'module.exports = Object.assign({}, { Button: () => null });\n');
        write(
          'types.tsx',
          "import { Options } from './types';\nexport const a = <b x={{} as Options} />;\n",
        );
        write('named.tsx', "import { Button } from './ui';\nconsole.log(<Button />);\n");
        write('member.tsx', "import * as ui from './ui';\nconsole.log(<ui.Button />);\n");
        expect(rewriteTsxCommand('tsx types.tsx', dir).kept).toEqual([]);
        for (const [script, verb] of [
          ['named.tsx', 'imports'],
          ['member.tsx', 'reads'],
        ]) {
          expect(rewriteTsxCommand(`tsx ${script}`, dir).kept).toEqual([
            expect.stringContaining(missingName(script, 'Button', './ui', verb)),
          ]);
        }
      });

      it('leaves an ES module, for which tsx fails too', () => {
        write('main.mts', "import { host } from './config';\nconsole.log(host);\n");
        write('esm/package.json', '{ "type": "module" }\n');
        write('esm/main.ts', "export { Options } from '../types';\n");
        for (const script of ['main.mts', 'esm/main.ts']) {
          expect(rewriteTsxCommand(`tsx ${script}`, dir).kept).toEqual([]);
        }
      });

      it('checks each name that JavaScript imports or that the tsconfig keeps', () => {
        const source = "import { Options } from './types';\n";
        write('main.js', source);
        write('main.ts', source);
        const kept = [expect.stringContaining('`Options` from `./types`, where it is only a type')];
        expect(rewriteTsxCommand('tsx main.js', dir).kept).toEqual(kept);
        expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([]);
        tsconfig('tsconfig.json', { compilerOptions: { verbatimModuleSyntax: true } });
        expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual(kept);
      });

      it.each([
        ['class C {}\nexport { C as value };', true],
        ['export const { a: value } = { a: 1 };', true],
        ['export const { a: { value = 1 } = {}, ...rest } = {} as any;', true],
        ['export import value = NodeJS.a;', true],
        ['export const [value = 1] = [];', true],
        ['export enum value { A }', true],
        ['export const enum value { A }', true],
        ['export abstract class value {}', true],
        ['export namespace value { export const a = 1; }', true],
        ['export type value = 1;\nexport const value = 1;', true],
        ['type value = 1;\nconst { value } = { value: 1 };\nexport { value };', true],
        ['interface value {}\nclass value {}\nexport { value };', true],
        ['export function value(): void;\nexport function value(a?: 1) {}', true],
        ["export * as value from './config';", true],
        ["export { default as value } from './config';", true],
        ["export * from './star';", true],
        ["export * from './exports-value';", true],
        ["export * from 'missing';", true],
        ["module.exports = require('./dist/missing');", true],
        [
          "import { value } from './value';\nexport type value = typeof value;\nexport { value };",
          true,
        ],
        ["import * as value from './value';\ntype value = typeof value;\nexport { value };", true],
        [
          "import value from './config';\ninterface value {}\nexport default value;\nexport { value };",
          true,
        ],
        ['exports.value = 1;', true],
        ['const value = 1;\nmodule.exports = { value };', true],
        ["module.exports = require('./exports-value');", true],
        ["module.exports = require('./exports-cjs.cjs');", true],
        ["module.exports = { ...require('node:fs'), ...require('./exports-cjs.cjs') };", true],
        ["module.exports = { ...require('./exports-value'), other: 1 };", true],
        ['export type value = 1;', false],
        ['export interface value {}\nexport {};', false],
        ['type value = 1;\nexport { value };', false],
        ["import type { Options } from './types';\nexport { Options as value };", false],
        ['export declare const value: 1;', false],
        ['declare function value(): void;\nexport { value };', false],
        ['type value = 1;\nexport const other: value = 1;\nexport { value };', false],
        ['export namespace value.inner { export type A = 1; }', false],
        ["export type * as value from './value';", false],
        ['export namespace value { export type A = 1; }', false],
        ["export * from './config';", false],
        ["export * from './types';", false],
        ['export default 1;', false],
        ["module.exports = { other: 1, value: 'x' };", false],
        ['const value = 1;\nexport = { value };', false],
        ['(module.exports as any).value = 1;', false],
        // The loader registers `.ts` with Node.js, which then does not read such a re-export.
        ["module.exports = require('./value');", false],
        // Node.js finds no names in its own modules either.
        ["module.exports = require('node:fs/promises');", false],
        ["module.exports = require('fs');", false],
        ['console.log(1);', false],
      ])('finds the exports of %j', (source, exported) => {
        write('star.ts', "export * from './value';\nexport * from './star';\n");
        write('value.ts', 'export const value = 1;\n');
        write('exports-value.js', 'exports.value = 1;\n');
        write('exports-cjs.cjs', 'exports.value = 1;\n');
        write('lib.ts', `${source}\n`);
        write('main.ts', "import { value } from './lib';\nconsole.log(value);\n");
        const { kept } = rewriteTsxCommand('tsx main.ts', dir);
        expect(kept.map((reason) => reason.split(',')[0])).toEqual(
          exported ? [] : ['`main.ts` imports `value` from `./lib`'],
        );
      });

      it('keeps tsx when a .cjs file re-exports a module of Node.js', () => {
        write('main.ts', "import { readFile } from './lib.cjs';\nconsole.log(typeof readFile);\n");
        write('lib.cjs', "module.exports = require('./dist/io.cjs');\n");
        write('dist/io.cjs', "module.exports = require('node:fs/promises');\n");
        expect(rewriteTsxCommand('tsx main.ts', dir)).toEqual({
          command: 'tsx main.ts',
          kept: [expect.stringContaining(missingName('main.ts', 'readFile', './lib.cjs'))],
        });
        write('dist/io.cjs', "exports.readFile = require('node:fs/promises').readFile;\n");
        expect(rewriteTsxCommand('tsx main.ts', dir)).toEqual({ command: 'vpx main.ts', kept: [] });
      });

      describe('with a preload that registers a `.cjs` handler', () => {
        beforeEach(() => {
          write('main.ts', "import { value } from './lib.cjs';\nconsole.log(value);\n");
          write('lib.cjs', "module.exports = require('./impl.cjs');\n");
          write('impl.cjs', 'exports.value = 1;\n');
          write('babel.cjs', "require('@babel/register').default({ presets: [] });\n");
          write('hooks.js', "require('./babel.cjs');\n");
          write('worker.cjs', "require('@babel/register/experimental-worker');\n");
          write('setup.mjs', "import './babel.cjs';\n");
          write('plain.cjs', "require('dotenv').config();\n");
        });

        it.each([
          'tsx -r @babel/register main.ts',
          'tsx -r @babel/register/experimental-worker main.ts',
          'tsx -r @babel/register/experimental-worker.js main.ts',
          'tsx --require=@swc-node/register main.ts',
          'tsx -r esbuild-runner/register main.ts',
          'tsx --import @oxc-node/core/register main.ts',
          'tsx -r ./babel.cjs main.ts',
          'tsx -r ./hooks main.ts',
          'tsx -r ./worker.cjs main.ts',
          'tsx --import ./setup.mjs main.ts',
          'node --require @babel/register --import tsx main.ts',
          'node --require @babel/register/experimental-worker --import tsx main.ts',
          'NODE_OPTIONS="--require @babel/register" tsx main.ts',
          'NODE_OPTIONS="--require @babel/register" node --import tsx main.ts',
          'NODE_OPTIONS="--require @babel/register --import tsx" node main.ts',
        ])('keeps %s', (command) => {
          const kept = [expect.stringContaining(missingName('main.ts', 'value', './lib.cjs'))];
          expect(rewriteTsxCommand(command, dir)).toEqual({ command, kept });
          // The names of a `.js` file do not depend on the handler.
          write('impl.js', 'exports.value = 1;\n');
          write('lib.cjs', "module.exports = require('./impl.js');\n");
          expect(rewriteTsxCommand(command, dir).kept).toEqual([]);
        });

        it.each([
          ['tsx main.ts', 'vpx main.ts'],
          ['tsx -r @swc/register main.ts', 'vpx -r @swc/register main.ts'],
          [
            'tsx --import @swc-node/register/esm-register main.ts',
            'vpx --import @swc-node/register/esm-register main.ts',
          ],
          ['tsx -r ./plain.cjs main.ts', 'vpx -r ./plain.cjs main.ts'],
          [
            'node -r dotenv/config --import tsx main.ts',
            'node -r dotenv/config --import vite-plus/register main.ts',
          ],
        ])('rewrites %s, whose preloads register none', (command, rewritten) => {
          expect(rewriteTsxCommand(command, dir)).toEqual({ command: rewritten, kept: [] });
        });

        it('keeps the shebang of a script', () => {
          const main = "import { value } from '../lib.cjs';\nconsole.log(value);\n";
          write('package.json', '{ "devDependencies": { "tsx": "^4.0.0" } }\n');
          write('bin/kept.ts', `#!/usr/bin/env -S tsx -r ./babel.cjs\n${main}`);
          write('bin/plain.ts', `#!/usr/bin/env -S tsx -r ./plain.cjs\n${main}`);
          migrateTsxToVpx(dir);
          const line = (file: string) =>
            fs.readFileSync(path.join(dir, file), 'utf8').split('\n', 1)[0];
          expect(line('bin/kept.ts')).toBe('#!/usr/bin/env -S tsx -r ./babel.cjs');
          expect(line('bin/plain.ts')).toBe('#!/usr/bin/env -S vpx -r ./plain.cjs');
        });
      });

      it.each([
        ['{ "main": "./i.js" }', 'exports.value = 1;', true],
        ['{ "main": "./i.js" }', "module.exports = require('./value.js');", true],
        ['{ "main": "./i.js" }', "module.exports = require('./impl.cjs');", true],
        ['{ "main": "./i.js" }', "module.exports = require('./impl');", true],
        ['{ "main": "./i.js" }', 'export const value = 1;', true],
        ['{ "main": "./i.js", "type": "module" }', "export * from './value.js';", true],
        [
          '{ "exports": { "import": "./value.mjs", "require": "./i.js" } }',
          'module.exports = {};',
          true,
        ],
        ['{ "main": "./i.js" }', 'module.exports = { [name]: 1 };', false],
        // The loader finds `both.cjs` before `both.cts`, of which Node.js reads no names.
        ['{ "main": "./i.js" }', "module.exports = require('./both');", true],
        ['{ "main": "./i.js" }', 'export const other = 1;', false],
        ['{ "main": "./i.js", "type": "module" }', "export * from './other.js';", false],
        [
          '{ "exports": { "import": "./i.js", "require": "./value.js" } }',
          'exports.other = 1;',
          false,
        ],
      ])('finds the exports of a package with %s and %j', (manifest, source, exported) => {
        write('node_modules/pkg/package.json', manifest);
        write('node_modules/pkg/i.js', `${source}\n`);
        write('node_modules/pkg/value.js', 'exports.value = 1;\n');
        write('node_modules/pkg/value.mjs', 'export const value = 1;\n');
        write('node_modules/pkg/other.js', 'export const other = 1;\n');
        for (const file of ['impl.cjs', 'both.cjs', 'both.cts']) {
          write(`node_modules/pkg/${file}`, 'exports.value = 1;\n');
        }
        if (manifest.includes('module')) {
          write('node_modules/pkg/value.js', 'export const value = 1;\n');
        }
        write('main.ts', "export { value } from 'pkg';\n");
        const { kept } = rewriteTsxCommand('tsx main.ts', dir);
        expect(kept.map((reason) => reason.split(',')[0])).toEqual(
          exported ? [] : ['`main.ts` exports `value` from `pkg`'],
        );
      });
    });

    describe('with requests that package.json or a tsconfig maps', () => {
      const kept = [
        expect.stringMatching(
          /^`src\/config\.ts`, which `main\.\w+` (?:requires|imports), mixes import or export with CommonJS globals/,
        ),
      ];

      beforeEach(() => {
        write('src/config.ts', 'export const root = __dirname;\n');
        write('src/config.js', 'exports.root = __dirname;\n');
        write('src/plain.ts', 'export const root = 1;\n');
      });

      it.each([
        ['#config', { imports: { '#config': './src/config.js' } }, {}],
        ['#config', { imports: { '#*': './src/*.js' } }, {}],
        ['tool/config', { name: 'tool', exports: { './config': './src/config.js' } }, {}],
        ['@/config', {}, { paths: { '@/*': ['./src/*'] } }],
        ['@/config.js', {}, { paths: { '@/*': ['./missing/*', './src/*'] } }],
        ['#config', { imports: { '#config': './src/plain.ts' } }, { paths: { '#*': ['./src/*'] } }],
        ['src/config', {}, { baseUrl: '.' }],
      ])('checks the file that %s names with %j and %j', (request, manifest, compilerOptions) => {
        write('package.json', JSON.stringify(manifest));
        tsconfig('tsconfig.json', { compilerOptions });
        for (const [file, source] of [
          ['main.ts', `console.log(require('${request}').root);\n`],
          ['main.cts', `import config = require('${request}');\nconsole.log(config);\n`],
          ['main.ts', `import { root } from '${request}';\nconsole.log(root);\n`],
          ['main.mts', `export { root } from '${request}';\n`],
        ]) {
          write(file, source);
          expect(rewriteTsxCommand(`tsx ${file}`, dir)).toEqual({ command: `tsx ${file}`, kept });
        }
      });

      it('uses the conditions of the request', () => {
        const imports = { '#config': { require: './src/config.js', import: './src/plain.js' } };
        write('package.json', JSON.stringify({ imports }));
        write('main.ts', "console.log(require('#config').root);\n");
        expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual(kept);
        write('main.ts', "import { root } from '#config';\nconsole.log(root);\n");
        expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([]);
      });

      describe('in a file that can compile to CommonJS', () => {
        const exported = 'export const answer: number = 42;\n';
        const dual = {
          imports: { '#config': { import: './config.mts', require: './config.cts' } },
        };

        beforeEach(() => {
          write('main.ts', "console.log(require('./lib.js').result);\n");
          write('lib.ts', "import { answer } from '#config';\nexport const result = answer;\n");
          write('config.mts', exported);
          write('config.cts', exported);
          tsconfig('tsconfig.json', { compilerOptions: { module: 'nodenext' } });
          write('package.json', JSON.stringify({ ...dual, type: 'commonjs' }));
        });

        it.each(['commonjs', 'CommonJS', 'node16', 'node18', 'node20', 'nodenext'])(
          'checks both conditions of a static import with the `module` %s',
          (module) => {
            tsconfig('tsconfig.json', { compilerOptions: { module } });
            expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([
              expect.stringContaining('`config.cts`, which `lib.ts` imports, '),
            ]);
            write('config.cts', 'export = { answer: 42 };\n');
            expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([]);
            write('config.mts', 'export const answer = __filename;\n');
            expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([
              expect.stringContaining('`config.mts`, which `lib.ts` imports, '),
            ]);
          },
        );

        it('checks both conditions of JavaScript that the tsconfig includes', () => {
          write('main.ts', "import './lib.js';\n");
          write('lib.js', "export { answer } from '#config';\n");
          fs.rmSync(path.join(dir, 'lib.ts'));
          expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([]);
          tsconfig('tsconfig.json', { compilerOptions: { module: 'nodenext', allowJs: true } });
          expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([
            expect.stringContaining('`config.cts`, which `lib.js` imports, '),
          ]);
        });

        it('knows that the file for `require()` can compile to CommonJS too', () => {
          const imports = { '#config': { import: './config.mts', require: './src/config.ts' } };
          write('package.json', JSON.stringify({ type: 'commonjs', imports }));
          write('src/config.ts', "import '#config';\nexport const answer = __dirname;\n");
          expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([]);
          write('src/config.ts', "import './paths';\nexport const answer = __dirname;\n");
          write('src/paths.ts', 'export const root = __dirname;\n');
          expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([]);
          write('src/paths.ts', 'export const root = [__dirname, import.meta.url];\n');
          expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([
            expect.stringContaining('`paths.ts`, which `config.ts` imports, mixes'),
          ]);
          // On an older Node.js version, `import` loads the same file as an ES module.
          write('src/paths.ts', 'export const root = 1;\n');
          write('main.ts', "import './src/config.ts';\n");
          expect(rewriteTsxCommand('tsx main.ts', dir).kept).toHaveLength(1);
        });

        it.each([
          ['a dynamic import', "export const result = import('#config');\n"],
          [
            '`import.meta`',
            "import { answer } from '#config';\nexport const result = [answer, import.meta.url];\n",
          ],
        ])('checks only the `import` condition with %s', (_, source) => {
          write('lib.ts', source);
          expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([]);
        });

        it.each([
          ['commonjs', undefined],
          ['commonjs', 'esnext'],
          [undefined, 'nodenext'],
          ['module', 'nodenext'],
        ])(
          'checks only the `import` condition with the type %s and the `module` %s',
          (type, module) => {
            write('main.ts', "import './lib.js';\n");
            tsconfig('tsconfig.json', { compilerOptions: { module } });
            write('package.json', JSON.stringify({ ...dual, type }));
            expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([]);
          },
        );
      });

      it.each([
        'tsx --conditions=development main.ts',
        'tsx --conditions development main.ts',
        'tsx watch -C other -C development main.ts',
        'tsx --conditions=development --import ./main.ts src/plain.ts',
        'NODE_OPTIONS="--import ./main.ts" tsx -C development src/plain.ts',
        'node --conditions=development --import tsx main.ts',
        'NODE_OPTIONS=--conditions=development tsx main.ts',
        'cross-env NODE_OPTIONS="-C development" node --import tsx main.ts',
      ])('uses the conditions of the command in %s', (command) => {
        const imports = {
          '#config': { development: './src/config.ts', default: './src/plain.ts' },
        };
        write('package.json', JSON.stringify({ imports }));
        for (const source of [
          "import { root } from '#config';\nconsole.log(root);\n",
          "console.log(require('#config').root);\n",
        ]) {
          write('main.ts', source);
          expect(rewriteTsxCommand(command, dir)).toEqual({ command, kept });
        }
        const other = command.replaceAll('development', 'production');
        expect(rewriteTsxCommand(other, dir).kept).toEqual([]);
      });

      it.each(['#config?v=1', '@/config?v=1', '@/config.ts?v=1'])(
        'removes the query of an import of %s',
        (request) => {
          write('package.json', JSON.stringify({ imports: { '#config': './src/config.ts' } }));
          tsconfig('tsconfig.json', { compilerOptions: { paths: { '@/*': ['./src/*'] } } });
          for (const source of [
            `import { root } from '${request}';\nconsole.log(root);\n`,
            `await import('${request}');\n`,
          ]) {
            write('main.ts', source);
            expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual(kept);
          }
        },
      );

      it('takes the file that JavaScript names', () => {
        const imports = { '#config': './src/config.js' };
        write('package.json', JSON.stringify({ imports }));
        for (const source of [
          "console.log(require('#config').root);\n",
          "import { root } from '#config';\nconsole.log(root);\n",
        ]) {
          write('main.js', source);
          expect(rewriteTsxCommand('tsx main.js', dir).kept).toEqual([]);
        }
      });

      it('applies `paths` to JavaScript that the tsconfig does not include', () => {
        const compilerOptions = { paths: { '@/*': ['./src/*'] } };
        write('src/source.ts', 'export const root = __dirname;\n');
        write('main.js', "console.log(require('@/source').root);\n");
        for (const include of [undefined, ['src'], ['*.ts']]) {
          tsconfig('tsconfig.json', { compilerOptions, include });
          expect(rewriteTsxCommand('tsx main.js', dir).kept).toEqual([
            expect.stringContaining('`src/source.ts`, which `main.js` requires, mixes'),
          ]);
        }
      });

      it('applies `paths` from the selected tsconfig', () => {
        const compilerOptions = { paths: { '@/*': ['../src/*'] } };
        tsconfig('conf/app.json', { compilerOptions });
        write('main.ts', "console.log(require('@/config').root);\n");
        for (const command of [
          'tsx --tsconfig conf/app.json main.ts',
          'TSX_TSCONFIG_PATH=conf/app.json node --import tsx main.ts',
        ]) {
          expect(rewriteTsxCommand(command, dir)).toEqual({ command, kept });
        }
        expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([]);
      });

      it('finds packages with a tsconfig that cannot be read', () => {
        write('package.json', JSON.stringify({ imports: { '#config': './src/config.js' } }));
        write('main.ts', "console.log(require('#config').root);\n");
        for (const source of ['{', '{ "extends": "./missing.json" }']) {
          write('tsconfig.json', source);
          expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual(kept);
        }
      });

      // A link to a file needs a privilege on Windows.
      it.skipIf(process.platform === 'win32')(
        'finds packages with a tsconfig that is a loop',
        () => {
          write('package.json', JSON.stringify({ imports: { '#config': './src/config.js' } }));
          fs.symlinkSync('tsconfig.json', path.join(dir, 'tsconfig.json'), 'file');
          write('main.ts', "console.log(require('#config').root);\n");
          expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual(kept);
        },
      );

      it('checks a workspace package, but not an installed one', () => {
        const manifest = JSON.stringify({ name: 'tool', main: './index.js' });
        for (const root of ['packages/tool', 'node_modules/installed']) {
          write(`${root}/package.json`, manifest);
          write(`${root}/index.ts`, 'export const root = __dirname;\n');
          write(`${root}/index.js`, 'exports.root = __dirname;\n');
        }
        fs.symlinkSync(
          path.join(dir, 'packages/tool'),
          path.join(dir, 'node_modules/tool'),
          'junction',
        );
        write('main.ts', "console.log(require('tool').root);\n");
        expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([
          expect.stringContaining(
            '`packages/tool/index.ts`, which `main.ts` requires, mixes import or export',
          ),
        ]);
        write('main.ts', "console.log(require('installed').root);\n");
        expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([]);
      });
    });

    it.each([
      ['main.js', './helper'],
      ['main.js', './helper.js'],
      ['main.jsx', './compiled'],
      ['main.jsx', './compiled.js'],
      ['tools/main.ts', '..'],
      ['tools/main.ts', '../'],
    ])('checks the TypeScript file that %s gets for %s', (file, request) => {
      write('helper.ts', 'export const root = __dirname;\n');
      write('compiled.ts', 'export const root = __dirname;\n');
      write('compiled.js', 'exports.root = __dirname;\n');
      write('index.ts', 'export const root = __dirname;\n');
      write(file, `console.log(require('${request}').root);\n`);
      expect(rewriteTsxCommand(`tsx ${file}`, dir)).toEqual({
        command: `tsx ${file}`,
        kept: [expect.stringContaining('requires, mixes import or export with CommonJS globals')],
      });
    });

    it.each([
      'Object.defineProperty(exports, "__esModule", { value: true });',
      "Object.defineProperty(exports, '__esModule', { value: true });",
      'exports.__esModule = true;',
      'var a=Object.defineProperty;module.exports=(e=>a({},"__esModule",{value:!0}))({});',
    ])('checks the TypeScript file that compiled JavaScript with %s gets', (mark) => {
      write('server.ts', "import { root } from './paths';\nconsole.log(root);\n");
      write('server.js', `${mark}\nconsole.log(require('./paths').root);\n`);
      write('paths.ts', 'export const root = __dirname;\n');
      write('paths.js', `${mark}\nexports.root = __dirname;\n`);
      write('main.js', "require('./server');\n");
      for (const command of ['tsx main.js', 'tsx server.js']) {
        expect(rewriteTsxCommand(command, dir)).toEqual({
          command,
          kept: [expect.stringContaining('`paths.ts`, which `server.js` requires, mixes import')],
        });
      }
    });

    it.each([
      ['tsx --require ./setup plain.ts', './setup'],
      ['tsx -r ./tools plain.ts', './tools'],
      ['tsx -r ./tools/ plain.ts', './tools/'],
      ['tsx --import ./setup plain.ts', './setup'],
      ['tsx --import ./compiled plain.ts', './compiled'],
      ['node --import tsx --require ./setup plain.ts', './setup'],
      ['NODE_OPTIONS="--require ./setup" tsx plain.ts', './setup'],
    ])('checks the preload without an extension in %s', (command, name) => {
      write('setup.ts', 'export const root = __dirname;\n');
      write('tools/index.ts', 'export const root = __dirname;\n');
      write('compiled.ts', 'export const root = __dirname;\n');
      write('compiled.js', 'exports.root = 1;\n');
      expect(rewriteTsxCommand(command, dir)).toEqual({
        command,
        kept: [expect.stringContaining(`\`${name}\` mixes import or export with CommonJS globals`)],
      });
      write('setup.ts', 'exports.root = __dirname;\n');
      write('tools/index.ts', 'exports.root = __dirname;\n');
      write('compiled.ts', 'exports.root = 1;\n');
      expect(rewriteTsxCommand(command, dir).kept).toEqual([]);
    });

    it('rewrites a preload that Node.js finds before the source, or that does not exist', () => {
      write('compiled.ts', 'export const root = __dirname;\n');
      write('compiled.js', 'exports.root = 1;\n');
      for (const preload of ['./compiled', './missing']) {
        expect(rewriteTsxCommand(`tsx --require ${preload} plain.ts`, dir)).toEqual({
          command: `vpx --require ${preload} plain.ts`,
          kept: [],
        });
      }
    });

    // A link to a file needs a privilege on Windows.
    it.skipIf(process.platform === 'win32')('checks the target of a symbolic link', () => {
      write('helper.ts', 'export const root = __dirname;\n');
      fs.symlinkSync(path.join(dir, 'helper.ts'), path.join(dir, 'link'), 'file');
      write('main.js', "require('./link');\n");
      expect(rewriteTsxCommand('tsx main.js', dir).kept).toEqual([
        expect.stringContaining('`link`, which `main.js` requires, mixes import or export'),
      ]);
    });

    it('does not take a type import for a local variable', () => {
      fs.writeFileSync(path.join(dir, 'package.json'), '{ "type": "module" }\n');
      for (const source of [
        "import type module from 'node:module';\nmodule.exports = 1;\n",
        "import { type Module as module } from 'node:module';\nmodule.exports = 1;\n",
      ]) {
        write('main.ts', source);
        expect(rewriteTsxCommand('tsx main.ts', dir).kept).toHaveLength(1);
      }
      write('main.ts', "import module from 'node:module';\nmodule.builtinModules;\n");
      expect(rewriteTsxCommand('tsx main.ts', dir).kept).toEqual([]);
    });

    it('keeps a type import in a required CommonJS file that Node.js takes for an ES module', () => {
      const source = "import type { Stats } from 'node:fs';\nmodule.exports = {} as Stats;\n";
      write('types.mts', source);
      expect(rewriteTsxCommand('tsx --require ./types.mts plain.ts', dir).kept).toEqual([
        expect.stringContaining('`./types.mts` mixes import or export'),
      ]);
      write('main.cts', "require('./types.js');\n");
      write('types.ts', source);
      expect(rewriteTsxCommand('tsx main.cts', dir).command).toBe('vpx main.cts');
      fs.writeFileSync(path.join(dir, 'package.json'), '{ "type": "module" }\n');
      expect(rewriteTsxCommand('tsx main.cts', dir).kept).toEqual([
        expect.stringContaining('`types.ts`, which `main.cts` requires, mixes import or export'),
      ]);
    });

    it.each(['{{name}}', '', '[]', '\uFEFF{ "type": "module" }'])(
      'rewrites a script next to the package.json %j',
      (content) => {
        fs.writeFileSync(path.join(dir, 'tools/package.json'), content);
        expect(rewriteTsxCommand('tsx tools/plain.ts', dir).command).toBe('vpx tools/plain.ts');
        expect(rewriteTsxCommand('tsx tools/only.ts', dir).kept).toHaveLength(1);
      },
    );

    it('checks a script under the home directory', () => {
      vi.spyOn(os, 'homedir').mockReturnValue(dir);
      try {
        expect(rewriteTsxCommand('tsx ~/dirname.ts', path.join(dir, 'tools')).kept).toEqual([
          expect.stringContaining('mixes import or export with CommonJS globals'),
        ]);
      } finally {
        vi.restoreAllMocks();
      }
    });
  });
});

describe('migrateTsxToVpx', () => {
  let root: string;

  const write = (file: string, content: string | JsonObject) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
    );
  };
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  const readJson = (file: string) => readJsonFile(path.join(root, file));
  const writeHook = (content: string) => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    write('.git/hooks/commit-msg', content);
    fs.chmodSync(path.join(root, '.git/hooks/commit-msg'), 0o755);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-tsx-'));
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    // The scripts the commands below run; migration reads them before rewriting.
    for (const file of [
      'src/server.ts',
      'scripts/seed.ts',
      'scripts/check.ts',
      'scripts/docs.ts',
      'packages/a/gen.ts',
    ]) {
      write(file, 'export {};\n');
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('rewrites scripts, lint-staged tasks, and shebangs, then removes tsx', () => {
    write('package.json', {
      type: 'module',
      scripts: { dev: 'tsx watch src/server.ts', seed: 'npx tsx scripts/seed.ts' },
      'lint-staged': { '*.ts': ['tsx scripts/check.ts'] },
      // A file extension, not a use of tsx.
      jest: { moduleFileExtensions: ['ts', 'tsx'] },
      devDependencies: { tsx: '^4.20.0', vite: '^7.0.0' },
    });
    write('.lintstagedrc.json', { '*.md': 'tsx scripts/docs.ts' });
    write('scripts/release.ts', '#!/usr/bin/env tsx\nconsole.log("release");\n');
    write('src/server.ts', 'export {};\n');
    // File extensions are not uses of tsx.
    write('vite.config.ts', "export default { resolve: { extensions: ['ts', 'tsx'] } };\n");
    write('src/App.vue', '<script lang="tsx">\nexport default {};\n</script>\n');
    write('.eslintrc.json', { settings: { 'import/resolver': { node: { extensions: ['tsx'] } } } });
    // Caches and reports are not scanned.
    write('.next/cache/config.json', { command: 'tsx scripts/old.ts' });
    write('coverage/report.json', { command: 'tsx scripts/old.ts' });
    const report = createMigrationReport();

    expect(detectTsxProject(root)).toBe(true);
    expect(migrateTsxToVpx(root, undefined, report)).toEqual({
      changed: true,
      dependencyRemoved: true,
    });

    expect(readJson('package.json')).toEqual({
      type: 'module',
      scripts: { dev: 'vpx --watch src/server.ts', seed: 'vpx scripts/seed.ts' },
      'lint-staged': { '*.ts': ['vpx scripts/check.ts'] },
      jest: { moduleFileExtensions: ['ts', 'tsx'] },
      devDependencies: { vite: '^7.0.0' },
    });
    expect(readJson('.lintstagedrc.json')).toEqual({ '*.md': 'vpx scripts/docs.ts' });
    expect(read('scripts/release.ts')).toBe('#!/usr/bin/env vpx\nconsole.log("release");\n');
    expect(report.tsxMigrated).toBe(true);
    expect(report.warnings).toEqual([]);

    // A second run has nothing left to do.
    expect(detectTsxProject(root)).toBe(false);
    expect(migrateTsxToVpx(root, undefined, createMigrationReport())).toEqual({
      changed: false,
      dependencyRemoved: false,
    });
  });

  it.each([
    ['a script with a name that Node.js does not find', { seed: 'tsx seed.ts' }],
    ['an unsupported command', { calc: "tsx -e 'console.log(1)'" }],
  ])('detects and reports a project with only %s', (_, scripts) => {
    write('config.js', "module.exports = { port: 3000, host: 'x' };\n");
    write('seed.ts', "import { host } from './config';\nconsole.log(host);\n");
    write('package.json', { scripts, devDependencies: { tsx: '^4.20.0' } });
    const report = createMigrationReport();

    expect(detectTsxProject(root)).toBe(true);
    expect(detectTsxProject(root, undefined, { includeKeptUses: false })).toBe(false);
    expect(migrateTsxToVpx(root, undefined, report).changed).toBe(false);
    expect(readJson('package.json').scripts).toEqual(scripts);
    expect(report.tsxMigrated).toBe(false);
    expect(report.warnings).toEqual([
      expect.stringContaining('Kept tsx in package.json scripts'),
      expect.stringContaining('Kept the tsx devDependency in package.json'),
    ]);
  });

  it('detects and reports a project with only a kept lint-staged task or shebang', () => {
    write('config.js', "module.exports = { port: 3000, host: 'x' };\n");
    const source = "import { host } from './config';\nconsole.log(host);\n";
    write('seed.ts', source);
    write('package.json', { devDependencies: {} });
    expect(detectTsxProject(root)).toBe(false);

    write('.lintstagedrc.json', { '*.ts': 'tsx seed.ts' });
    expect(detectTsxProject(root)).toBe(true);
    expect(detectTsxProject(root, undefined, { includeKeptUses: false })).toBe(false);

    write('.lintstagedrc.json', {});
    write('seed.ts', `#!/usr/bin/env tsx\n${source}`);
    const report = createMigrationReport();
    expect(detectTsxProject(root)).toBe(true);
    expect(detectTsxProject(root, undefined, { includeKeptUses: false })).toBe(false);
    expect(migrateTsxToVpx(root, undefined, report).changed).toBe(false);
    expect(report.warnings).toEqual([
      expect.stringContaining('Kept tsx in the shebang of seed.ts: `./seed.ts` imports `host`'),
    ]);
  });

  it('reports a use that it cannot confirm only when tsx is installed', () => {
    write('src/api.ts', "import { tsImport } from 'tsx/esm/api';\n");
    write('package.json', { devDependencies: { tsx: '^4.20.0' } });
    expect(detectTsxProject(root)).toBe(false);

    for (const build of ['esbuild a.js --loader:.js=tsx', 'esbuild $FILE --loader:.js=tsx']) {
      write('package.json', { scripts: { build } });
      expect(detectTsxProject(root)).toBe(false);
    }

    const scripts = { seed: 'tsx seed.ts | cat' };
    write('package.json', { scripts, devDependencies: { tsx: '^4.20.0' } });
    expect(detectTsxProject(root)).toBe(true);
    expect(detectTsxProject(root, undefined, { includeKeptUses: false })).toBe(false);

    write('package.json', { devDependencies: { tsx: '^4.20.0' } });
    write('packages/a/package.json', { scripts });
    expect(detectTsxProject(root, [{ name: 'a', path: 'packages/a' }])).toBe(true);
  });

  it('does not take an esbuild loader value for tsx', () => {
    const packages = [
      { name: 'transform', path: 'packages/transform' },
      { name: 'tools', path: 'packages/tools' },
    ];
    write('package.json', { private: true });
    write('packages/tools/package.json', { devDependencies: { tsx: '^4.20.0' } });
    write('packages/tools/api.ts', "import { tsImport } from 'tsx/esm/api';\n");
    for (const build of [
      'esbuild a.js --loader:.js=tsx',
      'esbuild a.js --bundle --loader:.js=tsx --loader:.ts=tsx --outfile=b.js',
      'esbuild $FILE --loader:.js=tsx',
      'esbuild --loader=tsx < a.js',
      'tsup a.js --loader ".js=tsx"',
    ]) {
      expect(rewriteTsxCommand(build)).toEqual({ command: build, kept: [] });
      write('packages/transform/package.json', { scripts: { build } });
      expect(detectTsxProject(root, packages)).toBe(false);
    }
    write('packages/transform/package.json', { scripts: { seed: 'tsx seed.ts | cat' } });
    expect(detectTsxProject(root, packages)).toBe(true);
  });

  it('removes a tsx dependency that only an esbuild loader value names', () => {
    write('seed.ts', 'export {};\n');
    write('package.json', {
      scripts: {
        build: 'esbuild a.js --loader:.js=tsx',
        seed: 'tsx seed.ts && esbuild b.js --loader:.js=tsx',
      },
      devDependencies: { tsx: '^4.20.0' },
    });
    write('build.mjs', "await transform(code, { loader: 'tsx' });\n");
    const report = createMigrationReport();
    expect(migrateTsxToVpx(root, undefined, report).dependencyRemoved).toBe(true);
    expect(readJson('package.json').scripts).toEqual({
      build: 'esbuild a.js --loader:.js=tsx',
      seed: 'vpx seed.ts && esbuild b.js --loader:.js=tsx',
    });
    expect(report.warnings).toEqual([]);
  });

  it.each([
    'pnpm --filter app exec tsx seed.ts',
    'pnpm --filter=app exec tsx seed.ts',
    'pnpm -F app exec tsx seed.ts',
    'pnpm -C packages/app exec tsx seed.ts',
    'pnpm -r exec tsx seed.ts',
    'npm -w app exec tsx seed.ts',
    'npm --prefix packages/app exec tsx seed.ts',
    'yarn workspace app exec tsx seed.ts',
    'yarn workspaces foreach exec tsx seed.ts',
    'bun --cwd packages/app tsx seed.ts',
    'vp -C packages/app exec tsx seed.ts',
    "cd packages/app && tsx -e 'run()'",
    '(cd packages/app && tsx seed.ts)',
    'concurrently "pnpm --filter app exec tsx seed.ts" "vp dev"',
  ])('keeps the tsx dependency of the package in which %j runs', (seed) => {
    const packages = [{ name: 'app', path: 'packages/app' }];
    write('package.json', { private: true, scripts: { seed } });
    write('packages/app/package.json', { name: 'app', devDependencies: { tsx: '^4.20.0' } });
    write('packages/app/seed.ts', 'console.log(1);\n');
    const kept = `Kept the tsx devDependency in packages/app/package.json: \`${seed}\` in package.json can run tsx there.`;
    let report = createMigrationReport();

    expect(migrateTsxToVpx(root, packages, report)).toEqual({
      changed: false,
      dependencyRemoved: false,
    });
    expect(readJson('package.json').scripts).toEqual({ seed });
    expect(readJson('packages/app/package.json').devDependencies).toEqual({ tsx: '^4.20.0' });
    expect(report.warnings).toContain(kept);

    write('packages/app/package.json', {
      name: 'app',
      scripts: { gen: 'tsx seed.ts' },
      devDependencies: { tsx: '^4.20.0' },
    });
    report = createMigrationReport();
    expect(migrateTsxToVpx(root, packages, report)).toEqual({
      changed: true,
      dependencyRemoved: false,
    });
    expect(readJson('packages/app/package.json')).toMatchObject({
      scripts: { gen: 'vpx seed.ts' },
      devDependencies: { tsx: '^4.20.0' },
    });
    expect(report.warnings).toContain(kept);
  });

  it('removes the tsx dependency of a package when the kept commands run elsewhere', () => {
    write('package.json', {
      private: true,
      scripts: { calc: "vp -C . build && tsx -e 'run()'", seed: 'tsx seed.ts -w | cat' },
      devDependencies: { tsx: '^4.20.0' },
    });
    write('packages/app/gen.ts', 'export {};\n');
    write('packages/app/package.json', {
      scripts: { gen: 'tsx gen.ts' },
      devDependencies: { tsx: '^4.20.0' },
    });
    expect(migrateTsxToVpx(root, [{ name: 'app', path: 'packages/app' }])).toEqual({
      changed: true,
      dependencyRemoved: true,
    });
    expect(readJson('package.json').devDependencies).toEqual({ tsx: '^4.20.0' });
    expect(readJson('packages/app/package.json').devDependencies).toEqual({});
  });

  describe('with a Git hook', () => {
    it.each([
      ['a path', './node_modules/.bin/tsx scripts/check.ts "$1"'],
      ['npx', 'npx --no-install tsx scripts/check.ts "$1"'],
      ['exec', 'exec tsx scripts/check.ts "$1"'],
      ['a preload', 'node --import tsx scripts/check.ts "$1"'],
      ['NODE_OPTIONS', 'NODE_OPTIONS="--import tsx" node scripts/check.ts "$1"'],
      ['a script next to it', '. "$(dirname "$0")/common.sh"'],
      ['a preload in a script next to it', '. "$(dirname "$0")/preload.sh"'],
      ['a preload behind BASH_SOURCE', 'source "$(dirname "${BASH_SOURCE[0]}")/preload.sh"'],
      ['a preload behind cd', '. "$(cd "$(dirname "$0")" && pwd)/preload.sh"'],
      ['a preload behind cd ..', '. "$(cd "$(dirname "$0")/../.." && pwd)/.git/hooks/preload.sh"'],
      ['a preload behind an expansion', '. "${0%/*}/preload.sh"'],
      ['a preload behind --git-path', '. "$(git rev-parse --git-path hooks)/preload.sh"'],
      ['a preload in a lint-staged task', 'npx lint-staged --config .git/hooks/checks.json'],
    ])('keeps tsx while the hook runs it by %s', (_name, command) => {
      const seed = 'tsx scripts/seed.ts';
      const pkg = { scripts: { seed }, devDependencies: { tsx: '^4.20.0' } };
      write('package.json', pkg);
      writeHook(`#!/bin/sh\n${command}\n`);
      write('.git/hooks/common.sh', 'npx tsx scripts/check.ts "$1"\n');
      write('.git/hooks/preload.sh', 'node --import tsx scripts/check.ts "$1"\n');
      write('.git/hooks/checks.json', { '*.ts': 'node --import tsx scripts/check.ts' });
      const report = createMigrationReport();

      expect(migrateTsxToVpx(root, undefined, report)).toEqual({
        changed: true,
        dependencyRemoved: false,
      });
      expect(readJson('package.json')).toEqual({
        ...pkg,
        scripts: { seed: 'vpx scripts/seed.ts' },
      });
      expect(report.warnings).toEqual([
        expect.stringMatching(
          /^Kept the tsx devDependency in package\.json: \.git\/hooks\/(?:commit-msg|common\.sh|preload\.sh|checks\.json) still uses tsx\.$/,
        ),
      ]);

      // Vite+ hooks replace the hook, so nothing uses tsx after the migration.
      write('package.json', pkg);
      expect(migrateTsxToVpx(root, undefined, undefined, { keepsHooks: false })).toEqual({
        changed: true,
        dependencyRemoved: true,
      });
      expect(readJson('package.json').devDependencies).toEqual({});
    });

    it.each([
      ['npx tsx scripts/check.ts', ['.', 'packages/app', 'packages/lib'], ['.']],
      // npm links the tsx of each package in the root.
      [
        'npx tsx scripts/check.ts',
        ['packages/app', 'packages/lib'],
        ['packages/app', 'packages/lib'],
      ],
      [
        'pnpm --filter app exec tsx gen.ts',
        ['.', 'packages/app', 'packages/lib'],
        ['packages/app'],
      ],
      ['cd packages/app && sh ../../check.sh', ['packages/app', 'packages/lib'], ['packages/app']],
      ['npm run seed', ['.', 'packages/app', 'packages/lib'], []],
      // The hook does not load the script with the preload.
      ['echo .git/hooks/preload.sh', ['.', 'packages/app', 'packages/lib'], []],
    ])('keeps tsx in the packages where the hook runs %s', (command, declaring, expected) => {
      const dirs = ['.', 'packages/app', 'packages/lib'];
      for (const dir of dirs) {
        write(`${dir}/gen.ts`, 'export {};\n');
        write(`${dir}/package.json`, {
          name: path.basename(dir),
          scripts: { seed: 'tsx gen.ts' },
          devDependencies: declaring.includes(dir) ? { tsx: '^4.20.0' } : {},
        });
      }
      write('check.sh', 'npx tsx scripts/check.ts\n');
      write('.git/hooks/preload.sh', 'node --import tsx scripts/check.ts "$1"\n');
      if (!command.endsWith('check.sh')) {
        fs.rmSync(path.join(root, 'check.sh'));
      }
      writeHook(`#!/bin/sh\n${command}\n`);

      migrateTsxToVpx(root, [
        { name: 'app', path: 'packages/app' },
        { name: 'lib', path: 'packages/lib' },
      ]);

      expect(dirs.filter((dir) => read(`${dir}/package.json`).includes('"tsx":'))).toEqual(
        expected,
      );
    });
  });

  it('changes no dependency when it only reports kept scripts', () => {
    write('package.json', { private: true, scripts: { calc: "npx tsx -e 'run()'" } });
    write('packages/app/package.json', { devDependencies: { tsx: '^4.20.0' } });
    const report = createMigrationReport();
    expect(migrateTsxToVpx(root, [{ name: 'app', path: 'packages/app' }], report)).toEqual({
      changed: false,
      dependencyRemoved: false,
    });
    expect(readJson('packages/app/package.json').devDependencies).toEqual({ tsx: '^4.20.0' });
    expect(report.warnings).toEqual([expect.stringContaining('scripts "calc"')]);
  });

  it('leaves tsx shebangs in Git-ignored directories unchanged', () => {
    const tool = 'bower_components/some-lib/bin/tool.ts';
    const source = '#!/usr/bin/env tsx\nexport {};\n';
    write('.gitignore', 'bower_components/\n');
    write(tool, source);
    write('package.json', { devDependencies: { tsx: '^4.20.0' } });
    expect(detectTsxProject(root)).toBe(false);

    // Scripts still migrate, and the ignored file keeps tsx installed.
    write('package.json', {
      scripts: { seed: 'tsx scripts/seed.ts' },
      devDependencies: { tsx: '^4.20.0' },
    });
    const report = createMigrationReport();
    expect(migrateTsxToVpx(root, undefined, report).dependencyRemoved).toBe(false);
    expect(readJson('package.json')).toHaveProperty(['scripts', 'seed'], 'vpx scripts/seed.ts');
    expect(read(tool)).toBe(source);
    expect(report.warnings).toContainEqual(expect.stringContaining(`${tool} still uses tsx`));
  });

  it('migrates a project that only uses preloads and removes the unused dependency', () => {
    write('package.json', {
      type: 'module',
      scripts: {
        seed: 'node --import=tsx scripts/seed.ts',
        test: 'node --import tsx --test',
        mocha: 'cross-env NODE_OPTIONS="--import tsx" mocha',
      },
      devDependencies: { tsx: '^4.20.0' },
    });
    write('.lintstagedrc.json', { '*.ts': 'node --import tsx scripts/check.ts' });
    const report = createMigrationReport();

    expect(detectTsxProject(root)).toBe(true);
    expect(migrateTsxToVpx(root, undefined, report)).toEqual({
      changed: true,
      dependencyRemoved: true,
    });
    expect(readJson('package.json').scripts).toEqual({
      seed: 'node --import=vite-plus/register scripts/seed.ts',
      test: 'node --import vite-plus/register --test',
      mocha: 'cross-env NODE_OPTIONS="--import vite-plus/register" mocha',
    });
    expect(readJson('.lintstagedrc.json')).toEqual({
      '*.ts': 'node --import vite-plus/register scripts/check.ts',
    });
    expect(readJson('package.json').devDependencies).toEqual({});
    expect(report.warnings).toEqual([]);
    expect(detectTsxProject(root)).toBe(false);
    expect(migrateTsxToVpx(root)).toEqual({ changed: false, dependencyRemoved: false });
  });

  it('retains tsx for tool configuration that still needs a manual preload edit', () => {
    write('package.json', {
      scripts: { seed: 'node --import=tsx scripts/seed.ts' },
      ava: { nodeArguments: ['--import=tsx'] },
      devDependencies: { tsx: '^4.20.0' },
    });
    const report = createMigrationReport();

    expect(migrateTsxToVpx(root, undefined, report)).toEqual({
      changed: true,
      dependencyRemoved: false,
    });
    expect(readJson('package.json')).toHaveProperty(
      ['scripts', 'seed'],
      'node --import=vite-plus/register scripts/seed.ts',
    );
    expect(readJson('package.json').ava).toEqual({ nodeArguments: ['--import=tsx'] });
    expect(readJson('package.json').devDependencies).toEqual({ tsx: '^4.20.0' });
    expect(report.warnings).toContain(
      'Kept the tsx devDependency in package.json: `ava` in package.json still uses tsx.',
    );
  });

  it.each([
    'node --run generate',
    'node --run=generate',
    'npm run generate',
    'npm run-script generate',
    'npx npm run generate',
    'pnpm exec npm run generate',
    'pnpm run generate',
    'yarn generate',
    'bun run generate',
  ])('keeps an inherited preload when %s launches a retained tsx script', (launcher) => {
    const build = `NODE_OPTIONS=--import=tsx ${launcher}`;
    write('bad.cts', "import fs from 'node:fs'; console.log(typeof fs.readFileSync);\n");
    write('package.json', {
      type: 'module',
      scripts: { build, generate: 'tsx bad.cts' },
      devDependencies: { tsx: '^4.23.15' },
    });
    const report = createMigrationReport();

    expect(migrateTsxToVpx(root, undefined, report)).toEqual({
      changed: false,
      dependencyRemoved: false,
    });
    expect(readJson('package.json').scripts).toEqual({ build, generate: 'tsx bad.cts' });
    expect(report.warnings).toContainEqual(
      expect.stringContaining('script `generate` needs tsx: `bad.cts` uses import or export'),
    );
  });

  it.each(['node bad.cts', 'npm run nested', 'node --run nested'])(
    'checks child commands that inherit tsx without naming it: %s',
    (generate) => {
      const build = 'NODE_OPTIONS=--import=tsx node --run generate';
      write('bad.cts', "import fs from 'node:fs'; console.log(typeof fs.readFileSync);\n");
      write('package.json', {
        type: 'module',
        scripts: { build, generate, nested: 'node bad.cts' },
        devDependencies: { tsx: '^4.23.15' },
      });

      expect(migrateTsxToVpx(root).dependencyRemoved).toBe(false);
      expect(readJson('package.json')).toHaveProperty(['scripts', 'build'], build);
    },
  );

  it.each(['npm run generate', 'node --run generate'])(
    'migrates an inherited preload with compatible child scripts through %s',
    (launcher) => {
      write('package.json', {
        type: 'module',
        scripts: {
          build: `NODE_OPTIONS=--import=tsx ${launcher}`,
          generate: 'npm run nested && node scripts/seed.ts',
          nested: 'tsx scripts/check.ts',
        },
        devDependencies: { tsx: '^4.23.15' },
      });
      const report = createMigrationReport();

      expect(migrateTsxToVpx(root, undefined, report).dependencyRemoved).toBe(true);
      expect(readJson('package.json').scripts).toEqual({
        build: `NODE_OPTIONS=--import=vite-plus/register ${launcher}`,
        generate: 'npm run nested && node scripts/seed.ts',
        nested: 'vpx scripts/check.ts',
      });
      expect(report.warnings).toEqual([]);
    },
  );

  it.each(['pregenerate', 'postgenerate'])(
    'checks package-manager lifecycle script %s under the inherited preload',
    (hook) => {
      const build = 'NODE_OPTIONS=--import=tsx npm run generate';
      write('bad.cts', "import fs from 'node:fs'; console.log(typeof fs.readFileSync);\n");
      write('package.json', {
        type: 'module',
        scripts: { build, generate: 'node scripts/seed.ts', [hook]: 'node bad.cts' },
        devDependencies: { tsx: '^4.23.15' },
      });

      expect(migrateTsxToVpx(root).dependencyRemoved).toBe(false);
      expect(readJson('package.json')).toHaveProperty(['scripts', 'build'], build);
    },
  );

  it.each([
    'node --run missing',
    'npm --prefix tools run generate',
    'npm run generate --workspace=tools',
    'pnpm --filter tools run generate',
    'pnpm run generate --filter=tools',
    'npm run generate -- bad.cts',
    'node --run generate -- bad.cts',
    'node --run cycle',
  ])('keeps an inherited preload when the task cannot be resolved: %s', (launcher) => {
    const build = `NODE_OPTIONS=--import=tsx ${launcher}`;
    write('package.json', {
      scripts: { build, generate: 'node scripts/seed.ts', cycle: 'npm run cycle' },
      devDependencies: { tsx: '^4.23.15' },
    });
    const report = createMigrationReport();

    expect(migrateTsxToVpx(root, undefined, report).dependencyRemoved).toBe(false);
    expect(readJson('package.json')).toHaveProperty(['scripts', 'build'], build);
    expect(report.warnings).toContainEqual(
      expect.stringContaining('child command that vp migrate cannot check'),
    );
  });

  it.each([true, false])(
    'checks child scripts independently of record order (%s)',
    (childFirst) => {
      const build = 'NODE_OPTIONS=--import=tsx npm run generate';
      const generate = 'tsx bad.cts';
      write('bad.cts', "import fs from 'node:fs'; console.log(typeof fs.readFileSync);\n");
      write('package.json', {
        type: 'module',
        scripts: childFirst ? { generate, build } : { build, generate },
        devDependencies: { tsx: '^4.23.15' },
      });

      expect(migrateTsxToVpx(root).dependencyRemoved).toBe(false);
      expect(readJson('package.json').scripts).toEqual({ build, generate });
    },
  );

  it.each([
    'NODE_OPTIONS=--import=tsx env node bad.cts',
    'env NODE_OPTIONS=--import=tsx node bad.cts',
    'NODE_OPTIONS=--import=tsx env MODE=test node bad.cts',
    'NODE_OPTIONS=--import=tsx env -- node bad.cts',
    'NODE_OPTIONS=--import=tsx env -C tools node bad.cts',
    'NODE_OPTIONS=--import=tsx pnpm exec env node bad.cts',
    'NODE_OPTIONS=--import=tsx npx env node bad.cts',
    'NODE_OPTIONS=--import=tsx npm exec env node bad.cts',
    'NODE_OPTIONS=--import=tsx pnpm exec cross-env MODE=test node bad.cts',
    'NODE_OPTIONS=--import=tsx pnpm exec cross-env-shell MODE=test "node bad.cts"',
    'NODE_OPTIONS=--import=tsx env cross-env MODE=test node bad.cts',
  ])('keeps the preload and dependency for a wrapped incompatible entry: %s', (build) => {
    write('bad.cts', "import fs from 'node:fs'; console.log(typeof fs.readFileSync);\n");
    write('package.json', {
      type: 'module',
      scripts: { build },
      devDependencies: { tsx: '^4.23.15' },
    });
    const report = createMigrationReport();

    expect(migrateTsxToVpx(root, undefined, report)).toEqual({
      changed: false,
      dependencyRemoved: false,
    });
    expect(readJson('package.json')).toHaveProperty(['scripts', 'build'], build);
    expect(report.warnings).toContainEqual(expect.stringContaining('Kept tsx in'));
  });

  it('inspects a compatible command through env without removing the wrapper', () => {
    write('package.json', {
      type: 'module',
      scripts: { build: 'NODE_OPTIONS=--import=tsx env MODE=test node scripts/seed.ts' },
      devDependencies: { tsx: '^4.23.15' },
    });

    expect(migrateTsxToVpx(root).dependencyRemoved).toBe(true);
    expect(readJson('package.json')).toHaveProperty(
      ['scripts', 'build'],
      'NODE_OPTIONS=--import=vite-plus/register env MODE=test node scripts/seed.ts',
    );
  });

  it('resolves inherited script preloads within each workspace package', () => {
    write('package.json', {
      scripts: {
        build: 'NODE_OPTIONS=--import=tsx node --run generate',
        generate: 'node scripts/seed.ts',
      },
      devDependencies: { tsx: '^4.23.15' },
    });
    const build = 'NODE_OPTIONS=--import=tsx npm run generate';
    write('packages/a/package.json', {
      type: 'module',
      scripts: { build, generate: 'tsx bad.cts' },
    });
    write('packages/a/bad.cts', "import fs from 'node:fs'; console.log(typeof fs.readFileSync);\n");

    expect(migrateTsxToVpx(root, [{ name: 'a', path: 'packages/a' }]).dependencyRemoved).toBe(
      false,
    );
    expect(readJson('package.json')).toHaveProperty(
      ['scripts', 'build'],
      'NODE_OPTIONS=--import=vite-plus/register node --run generate',
    );
    expect(readJson('packages/a/package.json')).toHaveProperty(['scripts', 'build'], build);
  });

  it.each([
    ['a kept script', 'package.json', undefined, '`scripts` in package.json still uses tsx'],
    [
      'an import of the tsx API',
      'src/load.ts',
      "import { tsImport } from 'tsx/esm/api';\n",
      'src/load.ts still uses tsx',
    ],
    [
      'a template-literal import of the tsx API',
      'src/lazy.ts',
      'const { tsImport } = await import(`tsx/esm/api`);\n',
      'src/lazy.ts still uses tsx',
    ],
    [
      'an annotated dynamic import of the tsx API',
      'src/ignored.ts',
      "const api = await import(/* @vite-ignore */ 'tsx/esm/api');\n",
      'src/ignored.ts still uses tsx',
    ],
    [
      'a resolved tsx subpath',
      'src/register.ts',
      "const loader = import.meta.resolve('tsx/esm');\n",
      'src/register.ts still uses tsx',
    ],
    [
      'a Mocha YAML config',
      '.mocharc.yml',
      'node-option:\n  - import=tsx\n',
      '.mocharc.yml still uses tsx',
    ],
    [
      'a Mocha JavaScript config',
      '.mocharc.cjs',
      "module.exports = { 'node-option': ['import=tsx'] };\n",
      '.mocharc.cjs still uses tsx',
    ],
    [
      'a loader in a Mocha JavaScript config',
      '.mocharc.cjs',
      "module.exports = { require: 'tsx/cjs' };\n",
      '.mocharc.cjs still uses tsx',
    ],
    [
      'a bare loader in a Mocha JavaScript config',
      '.mocharc.mjs',
      "export default { import: 'tsx' };\n",
      '.mocharc.mjs still uses tsx',
    ],
    [
      'a bare loader list in a Mocha JavaScript config',
      '.mocharc.js',
      "module.exports = {\n  require: [\n    './setup.js',\n    'tsx',\n  ],\n};\n",
      '.mocharc.js still uses tsx',
    ],
    [
      'a CI workflow',
      '.github/workflows/ci.yml',
      'jobs:\n  run: npx tsx scripts/ci.ts\n',
      '.github/workflows/ci.yml still uses tsx',
    ],
    [
      'a git hook',
      '.husky/pre-commit',
      'npx tsx scripts/check.ts\n',
      '.husky/pre-commit still uses tsx',
    ],
    [
      'a bash script',
      'tools/release.bash',
      'tsx scripts/release.ts\n',
      'tools/release.bash still uses tsx',
    ],
    [
      'an extensionless shebang file',
      'bin/release',
      '#!/usr/bin/env tsx\nexport {};\n',
      'bin/release still uses tsx',
    ],
    [
      'an extensionless JavaScript file',
      'bin/cli',
      "import { tsImport } from 'tsx/esm/api';\n",
      'bin/cli still uses tsx',
    ],
    [
      'a nested package',
      'examples/demo/package.json',
      '{ "scripts": { "start": "tsx index.ts" } }\n',
      '`scripts` in examples/demo/package.json still uses tsx',
    ],
    [
      'build output',
      'dist/launcher.js',
      "import { register } from 'tsx/esm/api';\n",
      'dist/launcher.js still uses tsx',
    ],
    [
      'a process call',
      'src/run.ts',
      "import { spawn } from 'node:child_process';\nspawn('tsx', ['job.ts']);\n",
      'src/run.ts still uses tsx',
    ],
    [
      'a process call without arguments',
      'src/repl.ts',
      "import { spawn } from 'node:child_process';\nspawn('tsx');\n",
      'src/repl.ts still uses tsx',
    ],
    [
      'a process call with an argv array',
      'src/job.ts',
      "Bun.spawn(['tsx', 'job.ts']);\n",
      'src/job.ts still uses tsx',
    ],
    [
      'a TOML config',
      'netlify.toml',
      '[build]\ncommand = "tsx scripts/build.ts"\n',
      'netlify.toml still uses tsx',
    ],
    [
      'a shell pipe into tsx',
      'scripts/run.sh',
      'cat job.ts | tsx\n',
      'scripts/run.sh still uses tsx',
    ],
    [
      'a quoted tsx in a shell script',
      'scripts/job.sh',
      '"tsx" scripts/job.ts\n',
      'scripts/job.sh still uses tsx',
    ],
    [
      'a Windows batch file',
      'scripts/run.cmd',
      '@node_modules\\.bin\\tsx.cmd scripts\\a.ts\r\n',
      'scripts/run.cmd still uses tsx',
    ],
    [
      'a JSON tool config',
      '.mocharc.json',
      '{ "require": "tsx/cjs", "spec": "test/**/*.test.ts" }\n',
      '.mocharc.json still uses tsx',
    ],
    [
      'a bare loader in a JSON tool config',
      '.mocharc.json',
      '{ "import": "tsx" }\n',
      '.mocharc.json still uses tsx',
    ],
    [
      'a bare loader list in a JSON tool config',
      '.mocharc.json',
      '{ "require": ["tsx"] }\n',
      '.mocharc.json still uses tsx',
    ],
    [
      'a bare lint-staged task',
      '.lintstagedrc.json',
      '{ "*.ts": "tsx" }\n',
      '.lintstagedrc.json still uses tsx',
    ],
    [
      'a bare lint-staged task in an extensionless config',
      '.lintstagedrc',
      '{"*.ts":"tsx"}\n',
      '.lintstagedrc still uses tsx',
    ],
    [
      'a JSONC tool config',
      'wrangler.jsonc',
      '{\n  // Build step\n  "build": { "command": "tsx scripts/build.ts" },\n}\n',
      'wrangler.jsonc still uses tsx',
    ],
    [
      'a JavaScript tool config',
      'ava.config.js',
      "export default { nodeArguments: ['--import=tsx'] };\n",
      'ava.config.js still uses tsx',
    ],
    [
      'a JavaScript tool config with split loader arguments',
      'ava.config.mjs',
      "export default { nodeArguments: ['--import', 'tsx'] };\n",
      'ava.config.mjs still uses tsx',
    ],
    [
      'an import after a regular expression containing slashes',
      'src/regex.ts',
      'const slash = /[//]/; import("tsx/esm/api");\n',
      'src/regex.ts still uses tsx',
    ],
    [
      'a command string containing comment markers',
      'src/command.ts',
      'execSync(`tsx job.ts --url https://example.com --glob "src/*"`);\n',
      'src/command.ts still uses tsx',
    ],
    [
      'a runtime import after a Unicode comment',
      'src/unicode.ts',
      'const emoji = "🦀"; /* 文档: import("tsx") */ import("tsx/esm/api");\n',
      'src/unicode.ts still uses tsx',
    ],
    [
      'an import after a line comment',
      'src/commented-import.ts',
      'import(// Load the runtime\n"tsx/esm/api");\n',
      'src/commented-import.ts still uses tsx',
    ],
    [
      'a JSDoc import type',
      'src/options.js',
      "/** @param {import('tsx/esm/api').RegisterOptions} options */\nexport function withDefaults(options) { return options; }\n",
      'src/options.js still uses tsx',
    ],
    [
      'a JSDoc import tag',
      'src/options.js',
      "/** @import { RegisterOptions } from 'tsx/esm/api' */\n/** @param {RegisterOptions} options */\nexport function withDefaults(options) { return options; }\n",
      'src/options.js still uses tsx',
    ],
    [
      'a file that cannot be parsed',
      'src/invalid.ts',
      'const value = ; /* import("tsx") */\n',
      'src/invalid.ts still uses tsx',
    ],
    [
      'a framework component',
      'src/pages/index.astro',
      "---\nimport { tsImport } from 'tsx/esm/api';\n---\n",
      'src/pages/index.astro still uses tsx',
    ],
  ])('keeps the tsx dependency used by %s', (_, file, content, user) => {
    write('package.json', {
      scripts: {
        dev: 'tsx watch src/server.ts',
        ...(content === undefined ? { repl: 'tsx' } : undefined),
      },
      devDependencies: { tsx: '^4.20.0' },
    });
    if (content !== undefined) {
      write(file, content);
    }
    const report = createMigrationReport();

    expect(migrateTsxToVpx(root, undefined, report).dependencyRemoved).toBe(false);
    expect(readJson('package.json')).toHaveProperty(
      ['scripts', 'dev'],
      'vpx --watch src/server.ts',
    );
    expect(readJson('package.json').devDependencies).toEqual({ tsx: '^4.20.0' });
    expect(report.warnings).toContain(`Kept the tsx devDependency in package.json: ${user}.`);
  });

  it.each([
    [
      'js',
      '@typedef {{ nested: { enabled: boolean }, options: import("tsx/esm/api").RegisterOptions }} Options',
    ],
    ['jsx', '@param {"}" | import("tsx/esm/api").RegisterOptions} options'],
    ['mjs', '@type {typeof import("tsx/esm/api")}'],
    ['js', '@type import("tsx/esm/api").RegisterOptions'],
    ['js', '@type typeof import("tsx/esm/api")'],
    ['js', '@type null | import("tsx/esm/api").RegisterOptions - Options for registration.'],
    ['js', '@type Record<string, import("tsx/esm/api").RegisterOptions>'],
    ['js', '@type (\n * import("tsx/esm/api").RegisterOptions\n * | undefined\n * )'],
    ['js', '@type function(import("tsx/esm/api").RegisterOptions): void'],
    ['js', '@type null | function(import("tsx/esm/api").RegisterOptions): void'],
    ['js', '@this import("tsx/esm/api").RegisterOptions'],
    ['js', '@enum import("tsx/esm/api").RegisterOptions'],
    ['js', '@extends Base<import("tsx/esm/api").RegisterOptions>'],
    ['js', '@param options {import("tsx/esm/api").RegisterOptions}'],
    ['js', '@arg options {import("tsx/esm/api").RegisterOptions}'],
    ['js', '@argument [options={}] {import("tsx/esm/api").RegisterOptions}'],
    ['js', '@property options.nested {import("tsx/esm/api").RegisterOptions}'],
    ['js', '@prop [options="]"] {import("tsx/esm/api").RegisterOptions}'],
    ['js', '@param options[].nested {import("tsx/esm/api").RegisterOptions}'],
    ['js', '@template T, [U=import("tsx/esm/api").RegisterOptions]'],
    ['js', '@template {object} T, [U=import("tsx/esm/api").RegisterOptions]'],
    ['js', '@template T, U,\n * [V=object], [W=import("tsx/esm/api").RegisterOptions]'],
    ['js', '@template {import("tsx/esm/api").RegisterOptions} T, [U=object]'],
    [
      'cjs',
      '@returns {import("tsx/esm/api", { with: { "resolution-mode": "import" } }).RegisterOptions}',
    ],
    ['js', '@import * as tsx from "tsx/esm/api"'],
    ['js', '@template [T=import("tsx/esm/api").RegisterOptions]'],
    ['js', '@template {object} [T=object], [U=import("tsx/esm/api").RegisterOptions]'],
    ['js', '@import {\n * RegisterOptions\n * } from "tsx/esm/api"'],
    ['js', '@param {{\n * options: import(\n * "tsx/esm/api"\n * ).RegisterOptions\n * }} options'],
  ])('keeps tsx for a .%s JSDoc type: %s', (extension, annotation) => {
    write('package.json', {
      scripts: { start: 'tsx src/server.ts' },
      devDependencies: { tsx: '^4.20.0' },
    });
    write(
      `src/options.${extension}`,
      `/** ${annotation} */\nfunction withDefaults(options) { return options; }\n`,
    );
    const report = createMigrationReport();

    expect(migrateTsxToVpx(root, undefined, report).dependencyRemoved).toBe(false);
    expect(readJson('package.json')).toHaveProperty(['scripts', 'start'], 'vpx src/server.ts');
    expect(readJson('package.json').devDependencies).toEqual({ tsx: '^4.20.0' });
    expect(report.warnings).toEqual([
      `Kept the tsx devDependency in package.json: src/options.${extension} still uses tsx.`,
    ]);
  });

  it.each(['dependencies', 'optionalDependencies', 'peerDependencies'])(
    'keeps tsx in a package that lists it in %s',
    (field) => {
      write('package.json', {
        scripts: { start: 'tsx src/server.ts' },
        [field]: { tsx: '^4.20.0' },
      });
      const report = createMigrationReport();

      expect(detectTsxProject(root)).toBe(false);
      expect(migrateTsxToVpx(root, undefined, report).changed).toBe(false);
      expect(readJson('package.json')).toHaveProperty(['scripts', 'start'], 'tsx src/server.ts');
      expect(report.warnings).toEqual([expect.stringContaining('Kept tsx in package.json')]);
    },
  );

  it('keeps the tsx dependency of a workspace package used by its nested example', () => {
    write('package.json', { private: true });
    write('packages/a/package.json', {
      scripts: { gen: 'tsx gen.ts' },
      devDependencies: { tsx: '^4.20.0' },
    });
    write('packages/a/examples/demo/main.ts', "import { tsImport } from 'tsx/esm/api';\n");
    write('packages/a/examples/demo/package.json', { private: true });
    const report = createMigrationReport();

    migrateTsxToVpx(root, [{ name: 'a', path: 'packages/a' }], report);

    expect(readJson('packages/a/package.json')).toEqual({
      scripts: { gen: 'vpx gen.ts' },
      devDependencies: { tsx: '^4.20.0' },
    });
    expect(report.warnings).toEqual([
      'Kept the tsx devDependency in packages/a/package.json: packages/a/examples/demo/main.ts still uses tsx.',
    ]);
  });

  it.each([
    ['imports', { '#loader': { node: 'tsx/esm/api' } }],
    ['imports', { '#loader': 'tsx' }],
    ['ava', { extensions: { ts: 'module' }, nodeArguments: ['--import=tsx'] }],
  ])('keeps the tsx dependency used by the %s field of package.json', (field, value) => {
    write('package.json', {
      scripts: { dev: 'tsx watch src/server.ts' },
      [field]: value,
      devDependencies: { tsx: '^4.20.0' },
    });
    const report = createMigrationReport();

    expect(migrateTsxToVpx(root, undefined, report).dependencyRemoved).toBe(false);
    expect(readJson('package.json')).toHaveProperty(
      ['scripts', 'dev'],
      'vpx --watch src/server.ts',
    );
    expect(report.warnings).toEqual([
      `Kept the tsx devDependency in package.json: \`${field}\` in package.json still uses tsx.`,
    ]);
  });

  it('detects a project that runs tsx only through shebangs', () => {
    write('package.json', {
      type: 'module',
      scripts: { release: './scripts/release.ts' },
      devDependencies: { tsx: '^4.20.0' },
    });
    write('scripts/release.ts', '#!/usr/bin/env tsx\nexport {};\n');

    expect(detectTsxProject(root)).toBe(true);
    expect(migrateTsxToVpx(root)).toEqual({ changed: true, dependencyRemoved: true });
    expect(read('scripts/release.ts')).toBe('#!/usr/bin/env vpx\nexport {};\n');
    expect(detectTsxProject(root)).toBe(false);
  });

  it('detects tsx tasks in a lint-staged JSON file', () => {
    write('package.json', { scripts: { prepare: 'husky' } });
    write('.lintstagedrc.json', { '*.ts': 'tsx scripts/check.ts' });

    expect(detectTsxProject(root)).toBe(true);
    migrateTsxToVpx(root);
    expect(readJson('.lintstagedrc.json')).toEqual({ '*.ts': 'vpx scripts/check.ts' });
    expect(detectTsxProject(root)).toBe(false);
  });

  it('leaves a non-object lint-staged config alone when rewriting scripts', () => {
    write('package.json', { scripts: { build: 'tsx scripts/check.ts' } });
    write('.lintstagedrc.json', 'null');

    expect(detectTsxProject(root)).toBe(true);
    migrateTsxToVpx(root);
    expect(readJson('package.json')).toHaveProperty('scripts.build', 'vpx scripts/check.ts');
    expect(read('.lintstagedrc.json')).toBe('null');
  });

  it('rewrites shebang options as it rewrites commands', () => {
    write('package.json', { type: 'module' });
    write('scripts/a.ts', '#!/usr/bin/env -S tsx --no-cache --tsconfig cli.json\nexport {};\n');
    write('scripts/b.ts', '#!/usr/bin/env -S tsx -e x\nexport {};\n');
    const report = createMigrationReport();

    migrateTsxToVpx(root, undefined, report);

    expect(read('scripts/a.ts')).toBe('#!/usr/bin/env -S vpx --tsconfig cli.json\nexport {};\n');
    expect(read('scripts/b.ts')).toBe('#!/usr/bin/env -S tsx -e x\nexport {};\n');
    expect(report.warnings).toEqual([
      expect.stringContaining('Kept tsx in the shebang of scripts/b.ts: `vpx` does not run'),
    ]);
  });

  it.each(['tsx', 'tsx watch'])(
    'retains a %s shebang whose package-relative preload needs tsx',
    (command) => {
      write('package.json', { type: 'module', devDependencies: { tsx: '^4.20.0' } });
      write('setup.cts', "import fs from 'node:fs'; console.log(typeof fs.readFileSync);\n");
      const source = `#!/usr/bin/env -S ${command} --require ./setup.cts\nexport {};\n`;
      write('scripts/release.ts', source);
      const report = createMigrationReport();

      expect(migrateTsxToVpx(root, undefined, report)).toEqual({
        changed: false,
        dependencyRemoved: false,
      });
      expect(read('scripts/release.ts')).toBe(source);
      expect(readJson('package.json').devDependencies).toEqual({ tsx: '^4.20.0' });
      expect(report.warnings).toContainEqual(
        expect.stringContaining(
          'Kept tsx in the shebang of scripts/release.ts: `./setup.cts` uses import or export',
        ),
      );
    },
  );

  it('keeps tsx for a script that would lose CommonJS globals under vpx', () => {
    write('package.json', { scripts: { build: 'tsx scripts/build.ts' } });
    write('scripts/build.ts', "import fs from 'node:fs';\nfs.readdirSync(__dirname);\n");
    write(
      'scripts/release.ts',
      '#!/usr/bin/env tsx\nimport fs from "node:fs";\nrequire("node:path");\n',
    );
    const report = createMigrationReport();

    expect(detectTsxProject(root)).toBe(true);
    expect(detectTsxProject(root, undefined, { includeKeptUses: false })).toBe(false);
    migrateTsxToVpx(root, undefined, report);

    expect(readJson('package.json')).toHaveProperty(['scripts', 'build'], 'tsx scripts/build.ts');
    expect(read('scripts/release.ts')).toMatch(/^#!\/usr\/bin\/env tsx\n/);
    expect(report.warnings).toEqual([
      expect.stringContaining(
        'Kept tsx in package.json scripts "build": `scripts/build.ts` mixes import or export with CommonJS globals',
      ),
      expect.stringContaining(
        'Kept tsx in the shebang of scripts/release.ts: `./release.ts` mixes import or export with CommonJS globals',
      ),
    ]);
  });

  it('keeps the root tsx while a workspace package still uses it', () => {
    write('package.json', { private: true, devDependencies: { tsx: '^4.20.0' } });
    write('packages/a/package.json', { scripts: { gen: 'tsx gen.ts' } });
    write('packages/b/package.json', { scripts: { calc: "tsx -e 'run()'" } });
    const packages = [
      { name: 'a', path: 'packages/a' },
      { name: 'b', path: 'packages/b' },
    ];
    const report = createMigrationReport();

    migrateTsxToVpx(root, packages, report);

    expect(readJson('packages/a/package.json')).toHaveProperty(['scripts', 'gen'], 'vpx gen.ts');
    expect(readJson('packages/b/package.json')).toHaveProperty(
      ['scripts', 'calc'],
      "tsx -e 'run()'",
    );
    expect(readJson('package.json').devDependencies).toEqual({ tsx: '^4.20.0' });
    expect(report.warnings).toEqual([
      expect.stringContaining('Kept tsx in packages/b/package.json scripts "calc"'),
      'Kept the tsx devDependency in package.json: `scripts` in packages/b/package.json still uses tsx.',
    ]);
  });

  it.each([
    ['a line comment', 'index.ts', '// import("tsx/esm/api");\nexport {};\n'],
    ['a loader comment', 'index.js', '/* node --import tsx */\nexport {};\n'],
    [
      'a JSDoc description',
      'index.js',
      '/** Use import("tsx/esm/api") to load TypeScript. */\nexport {};\n',
    ],
    [
      'a parameter description',
      'index.js',
      '/** @param {object} options - See import("tsx/esm/api").RegisterOptions. */\nexport function run(options) {}\n',
    ],
    [
      'an unbraced type description',
      'index.js',
      '/** @type object See import("tsx/esm/api").RegisterOptions. */\nexport const options = {};\n',
    ],
    [
      'an unbraced union type description',
      'index.js',
      '/** @type object | undefined - See import("tsx/esm/api").RegisterOptions. */\nexport const options = {};\n',
    ],
    [
      'an example after an unbraced type',
      'index.js',
      '/** @type object\n * @example\n * import("tsx/esm/api");\n */\nexport const options = {};\n',
    ],
    [
      'a name-first parameter description',
      'index.js',
      '/** @param options {object} See import("tsx/esm/api").RegisterOptions. */\nexport function run(options) {}\n',
    ],
    [
      'an optional parameter default',
      'index.js',
      '/** @param [options=import("tsx/esm/api")] {object} */\nexport function run(options) {}\n',
    ],
    [
      'a required template parameter description',
      'index.js',
      '/** @template T See import("tsx/esm/api").RegisterOptions. */\nexport function run() {}\n',
    ],
    [
      'a defaulted template parameter description',
      'index.js',
      '/** @template {object} T, [U=object] See import("tsx/esm/api").RegisterOptions. */\nexport function run() {}\n',
    ],
    ['a JSDoc example', 'index.js', '/** @example\n * import("tsx/esm/api");\n */\nexport {};\n'],
    [
      'a fenced JSDoc example',
      'index.js',
      '/** @example\n * ```js\n * @import { RegisterOptions } from "tsx/esm/api"\n * ```\n */\nexport {};\n',
    ],
    [
      'a non-JSDoc block',
      'index.js',
      '/* @param {import("tsx/esm/api").RegisterOptions} options */\nexport function run(options) {}\n',
    ],
    [
      'a type tag in TypeScript',
      'index.ts',
      '/** @param {import("tsx/esm/api").RegisterOptions} options */\nexport function run(options: object) {}\n',
    ],
    [
      'an import of another package',
      'index.js',
      '/** @import { Options } from "tsx-other" */\nexport {};\n',
    ],
    [
      'a comment inside a template expression',
      'index.mts',
      'export const message = `value: ${/* import("tsx") */ 1}`;\n',
    ],
    [
      'a comment inside JSX',
      'index.tsx',
      'export const element = <div>{/* import("tsx") */}</div>;\n',
    ],
    [
      'a comment after Unicode text',
      'index.ts',
      'export const emoji = "🦀"; /* 文档: import("tsx") */\n',
    ],
  ])('removes tsx when only %s mentions it', (_, file, content) => {
    write('package.json', {
      scripts: { start: 'tsx src/server.ts' },
      devDependencies: { tsx: '^4.20.0' },
    });
    write(file, content);
    const report = createMigrationReport();

    expect(migrateTsxToVpx(root, undefined, report).dependencyRemoved).toBe(true);
    expect(readJson('package.json').devDependencies).toEqual({});
    expect(report.warnings).toEqual([]);
  });

  it('removes tsx when the only reference is a code fence inside a JSDoc comment', () => {
    write('package.json', {
      type: 'module',
      scripts: { start: 'tsx index.ts' },
      devDependencies: { tsx: '^4.20.0' },
    });
    write(
      'index.ts',
      [
        '/**',
        ' * @example',
        ' * ```tsx',
        ' * const isEditing = useEditingStore(selectIsEditing);',
        ' * ```',
        ' */',
        'export function useEditingStore() {}',
        '',
      ].join('\n'),
    );
    const report = createMigrationReport();

    expect(detectTsxProject(root)).toBe(true);
    expect(migrateTsxToVpx(root, undefined, report)).toEqual({
      changed: true,
      dependencyRemoved: true,
    });

    expect(readJson('package.json')).toEqual({
      type: 'module',
      scripts: { start: 'vpx index.ts' },
      devDependencies: {},
    });
    expect(report.tsxMigrated).toBe(true);
    expect(report.warnings).toEqual([]);
  });
});

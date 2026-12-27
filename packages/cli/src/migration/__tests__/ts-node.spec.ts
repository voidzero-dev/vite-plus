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

import {
  detectTsNodeProject,
  migrateTsNodeToVpx,
  rewriteTsNodeCommand,
} from '../migrator/ts-node.ts';
import { createMigrationReport } from '../report.ts';

describe('ts-node migration', () => {
  const initialCwd = process.cwd();
  let root: string;
  const write = (file: string, content: string | JsonObject) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  };
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  const readJson = (file: string) => readJsonFile(path.join(root, file));

  const expectRetained = () => {
    const command = 'ts-node -T a.ts';
    const report = createMigrationReport();
    for (const invocation of [
      command,
      'TS_NODE_PROJECT=tsconfig.json node -r ts-node/register/transpile-only a.ts',
      'TS_NODE_PROJECT=tsconfig.json NODE_OPTIONS="-r ts-node/register/transpile-only" node a.ts',
    ]) {
      expect(rewriteTsNodeCommand(invocation, root)).toEqual({
        command: invocation,
        kept: [expect.stringContaining('CommonJS interop')],
      });
    }
    expect(migrateTsNodeToVpx(root, undefined, report).dependencyRemoved).toBe(false);
    expect(readJson('package.json')).toHaveProperty(['scripts', 'run'], command);
    expect(readJson('package.json')).toHaveProperty(['devDependencies', 'ts-node'], '10.9.2');
    expect(report.warnings).toContainEqual(expect.stringContaining('CommonJS interop'));
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-ts-node-'));
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    write('package.json', { type: 'module' });
    for (const file of ['a.ts', 'b.ts', 'setup.ts', 'scripts/a.ts']) {
      write(file, 'export {};\n');
    }
    write('a.cts', 'exports.value = 1;\n');
    write('setup.cjs', "process.env.TS_NODE_TYPE_CHECK = 'true';\n");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // On Windows, `cross-spawn` changes to the mocked `process.cwd()`, and Windows does not remove
    // the current directory.
    process.chdir(initialCwd);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps CommonJS globals that the pinned tsconfig would run as an ES module', () => {
    write('package.json', {});
    write('scripts/a.ts', 'console.log(__dirname);\n');
    // ts-node applies the config to a script that `include` leaves out.
    const config = { include: ['src'], compilerOptions: { target: 'ES2022', module: 'ESNext' } };
    write('tsconfig.json', config);
    expect(rewriteTsNodeCommand('ts-node -T scripts/a.ts', root)).toEqual({
      command: 'ts-node -T scripts/a.ts',
      kept: [expect.stringContaining('its tsconfig `module` makes `vpx` run it as an ES module')],
    });
    config.compilerOptions.module = 'CommonJS';
    write('tsconfig.json', config);
    expect(rewriteTsNodeCommand('ts-node -T scripts/a.ts', root).command).toBe(
      'vpx --tsconfig=tsconfig.json scripts/a.ts',
    );
  });

  it('rewrites an ES module that uses `module`, as ts-node does not compile it to CommonJS', () => {
    write('tsconfig.json', { compilerOptions: { target: 'ES2022', module: 'NodeNext' } });
    write('scripts/a.ts', "if (typeof module !== 'undefined') module.exports = 1;\n");
    expect(rewriteTsNodeCommand('ts-node -T scripts/a.ts', root)).toEqual({
      command: 'vpx --tsconfig=tsconfig.json scripts/a.ts',
      kept: [],
    });
  });

  describe('CommonJS interop', () => {
    beforeEach(() => {
      write('package.json', {
        scripts: { run: 'ts-node -T a.ts' },
        devDependencies: { 'ts-node': '10.9.2' },
      });
      write('tsconfig.json', { compilerOptions: { module: 'CommonJS', target: 'ES2022' } });
      write('dep.cjs', 'module.exports = Object.assign({}, { value: 42 });\n');
      write('dep.js', 'module.exports = Object.assign({}, { value: 42 });\n');
    });

    it.each([
      "import { value } from './dep.cjs'; console.log(value);",
      "import { value as renamed } from './dep.cjs'; console.log(renamed);",
      "import dependency, { value } from './dep.cjs'; console.log(dependency, value);",
      "import { /* named value */ value }\nfrom './dep.cjs'; console.log(value);",
      "import { type Shape, value } from './dep.cjs'; console.log(value);",
      "import * as dependency from './dep.cjs'; console.log(dependency.value);",
      "export { value } from './dep.cjs'; console.log('loaded');",
      "export { type Shape, value } from './dep.cjs';",
      "export * from './dep.cjs';",
      "export * as dependency from './dep.cjs';",
      "import { value } from './dep.js'; console.log(value);",
      "import { value } from './dep'; console.log(value);",
      "import value from 'node:fs'; console.log(value);",
      "import * as dependency from 'node:fs'; console.log(dependency);",
    ])('retains runtime bindings in %s', (source) => {
      expect.hasAssertions();
      write('a.ts', source);
      expectRetained();
    });

    it.each([undefined, false, true])(
      'retains default bindings with esModuleInterop=%s',
      (esModuleInterop) => {
        expect.hasAssertions();
        write('tsconfig.json', {
          compilerOptions: { module: 'CommonJS', target: 'ES2022', esModuleInterop },
        });
        // Even with esModuleInterop, TypeScript unwraps __esModule.default;
        // Node's default import is the entire CommonJS exports object.
        write('dep.cjs', 'exports.__esModule = true; exports.default = 42;\n');
        for (const source of [
          "import value from './dep.cjs'; console.log(value);",
          "import { default as value } from './dep.cjs'; console.log(value);",
          "export { default } from './dep.cjs';",
          "export { default as value } from './dep.cjs';",
        ]) {
          write('a.ts', source);
          expectRetained();
        }
      },
    );

    it.each([
      ['dependency', 'node_modules/dependency/index.js', {}],
      ['dependency', 'node_modules/dependency/main.cjs', { main: './main.cjs' }],
      [
        'dependency/value',
        'node_modules/dependency/main.js',
        { exports: { './value': './main.js' } },
      ],
      ['./nested/dep.js', 'nested/dep.js', { type: 'commonjs' }],
      ['./nested', 'nested/index.js', {}],
      ['./nested/dep.cts', 'nested/dep.cts', {}],
    ])('resolves CommonJS target %s', (specifier, file, pkg) => {
      expect.hasAssertions();
      write(file, 'module.exports = Object.assign({}, { value: 42 });\n');
      write(path.join(path.dirname(file), 'package.json'), pkg);
      write('a.ts', `import { value } from '${specifier}'; console.log(value);`);
      expectRetained();
    });

    it('retains a dependency whose import and require conditions select different modules', () => {
      expect.hasAssertions();
      write('node_modules/dependency/package.json', {
        exports: { import: './import.mjs', require: './require.mjs' },
      });
      write('node_modules/dependency/import.mjs', 'export const value = 1;');
      write('node_modules/dependency/require.mjs', 'export const value = 2;');
      write('a.ts', "import { value } from 'dependency'; console.log(value);");
      expectRetained();
    });

    it('resolves imports relative to the real entry behind a symlink', () => {
      expect.hasAssertions();
      write('package.json', { ...readJson('package.json'), type: 'module' });
      write('dep.js', 'export const value = 1;');
      write('actual/package.json', { type: 'commonjs' });
      write('actual/dep.js', 'module.exports = Object.assign({}, { value: 42 });');
      write('actual/entry.ts', "import { value } from './dep.js'; console.log(value);");
      fs.rmSync(path.join(root, 'a.ts'));
      fs.symlinkSync(path.join(root, 'actual/entry.ts'), path.join(root, 'a.ts'));
      expectRetained();
    });

    it.each(['./missing.js', 'missing-package', './invalid/dep.js'])(
      'retains a binding when the target cannot be checked: %s',
      (specifier) => {
        expect.hasAssertions();
        write('invalid/package.json', '{');
        write('invalid/dep.js', 'exports.value = 42;');
        write('a.ts', `import { value } from '${specifier}'; console.log(value);`);
        expectRetained();
      },
    );

    it.each([
      "import type { Shape } from './dep.cjs'; export {};",
      "import { type Shape } from './dep.cjs'; export {};",
      "export type { Shape } from './dep.cjs';",
      "export { type Shape } from './dep.cjs';",
      "export type * from './dep.cjs';",
      "export type * as dependency from './dep.cjs';",
      "import './dep.cjs';",
      "// import { value } from './dep.cjs';\nexport {};",
      'console.log("import { value } from \'./dep.cjs\'");',
      "import { readFileSync } from 'node:fs'; console.log(typeof readFileSync);",
    ])('does not mistake type-only syntax or safe bindings for CommonJS interop: %s', (source) => {
      write('a.ts', source);
      expect(rewriteTsNodeCommand('ts-node -T a.ts', root)).toEqual({
        command: 'vpx --tsconfig=tsconfig.json a.ts',
        kept: [],
      });
    });

    it.each(['./dep.mjs', './esm/dep.js', 'esm-dependency'])(
      'accepts checked ES module bindings from %s',
      (specifier) => {
        write('dep.mjs', 'export const value = 42; export default value;');
        write('esm/dep.js', 'export const value = 42; export default value;');
        write('esm/package.json', { type: 'module' });
        write('node_modules/esm-dependency/package.json', {
          type: 'module',
          exports: './index.js',
        });
        write(
          'node_modules/esm-dependency/index.js',
          'export const value = 42; export default value;',
        );
        for (const source of [
          `import { value } from '${specifier}'; console.log(value);`,
          `import value from '${specifier}'; console.log(value);`,
          `import * as dependency from '${specifier}'; console.log(dependency.value);`,
          `export { value } from '${specifier}';`,
          `export * as dependency from '${specifier}';`,
          `export * from '${specifier}';`,
        ]) {
          write('a.ts', source);
          expect(rewriteTsNodeCommand('ts-node -T a.ts', root)).toEqual({
            command: 'vpx --tsconfig=tsconfig.json a.ts',
            kept: [],
          });
        }
      },
    );
  });

  it.each([
    ['ts-node -T a.ts --flag', 'vpx a.ts --flag'],
    ['ts-node --transpileOnly a.ts', 'vpx a.ts'],
    ['ts-node --transpile-only --esm a.ts', 'vpx a.ts'],
    ['ts-node-esm -T a.ts', 'vpx a.ts'],
    ['ts-node-transpile-only a.ts', 'vpx a.ts'],
    ['pnpm exec ts-node -T a.ts', 'vpx a.ts'],
    ['npx --yes ts-node -T a.ts', 'vpx a.ts'],
    ['npm exec -- ts-node -T a.ts', 'vpx a.ts'],
    ['yarn ts-node -T a.ts', 'vpx a.ts'],
    ['bunx ts-node -T a.ts', 'vpx a.ts'],
    ['node -r ts-node/register/transpile-only a.ts', 'node --import vite-plus/register a.ts'],
    [
      'node --require=ts-node/register/transpile-only a.cts',
      'node --import=vite-plus/register a.cts',
    ],
    ['node --loader ts-node/esm/transpile-only a.ts', 'node --import vite-plus/register a.ts'],
    [
      'node --loader=ts-node/esm/transpile-only.mjs --inspect a.ts',
      'node --import=vite-plus/register --inspect a.ts',
    ],
    [
      'node -C dev -r ts-node/register/transpile-only a.ts',
      'node -C dev --import vite-plus/register a.ts',
    ],
    [
      'node --experimental-loader ts-node/esm/transpile-only --watch a.ts',
      'node --import vite-plus/register --watch a.ts',
    ],
    [
      'node --import ts-node/register/transpile-only --test a.ts',
      'node --import vite-plus/register --test a.ts',
    ],
    [
      'TS_NODE_TRANSPILE_ONLY=1 node -r ts-node/register a.ts',
      'TS_NODE_TRANSPILE_ONLY=1 node --import vite-plus/register a.ts',
    ],
    [
      'NODE_OPTIONS="--require ts-node/register/transpile-only" node a.ts',
      'NODE_OPTIONS="--import vite-plus/register" node a.ts',
    ],
    [
      'NODE_OPTIONS=--loader=ts-node/esm/transpile-only node a.ts',
      'NODE_OPTIONS=--import=vite-plus/register node a.ts',
    ],
    [
      'NODE_OPTIONS="--trace-warnings" node -r ts-node/register/transpile-only a.ts',
      'NODE_OPTIONS="--trace-warnings" node --import vite-plus/register a.ts',
    ],
    [
      'NODE_OPTIONS="--require ts-node/register/transpile-only" concurrently "node a.ts" "node b.ts"',
      'NODE_OPTIONS="--import vite-plus/register" concurrently "node a.ts" "node b.ts"',
    ],
    [
      'cross-env-shell NODE_OPTIONS="--require ts-node/register/transpile-only" "node a.ts"',
      'cross-env-shell NODE_OPTIONS="--import vite-plus/register" "node a.ts"',
    ],
    [
      'cross-env TS_NODE_TRANSPILE_ONLY=true ts-node a.ts',
      'cross-env TS_NODE_TRANSPILE_ONLY=true vpx a.ts',
    ],
    ['ts-node -T a.ts && ts-node-transpile-only b.ts', 'vpx a.ts && vpx b.ts'],
    [
      'concurrently "ts-node -T a.ts" "ts-node-transpile-only b.ts"',
      'concurrently "vpx a.ts" "vpx b.ts"',
    ],
    ["nodemon --exec 'ts-node -T a.ts'", "nodemon --exec 'vpx a.ts'"],
    [
      'TS_NODE_TRANSPILE_ONLY=1 concurrently "ts-node a.ts"',
      'TS_NODE_TRANSPILE_ONLY=1 concurrently "vpx a.ts"',
    ],
  ])('rewrites %s and is idempotent', (command, expected) => {
    expect(rewriteTsNodeCommand(command, root)).toEqual({ command: expected, kept: [] });
    expect(rewriteTsNodeCommand(expected, root)).toEqual({ command: expected, kept: [] });
  });

  it.each([
    ['ts-node a.ts', 'type-checks'],
    ['ts-node-esm a.ts', 'type-checks'],
    ['node -r ts-node/register a.ts', 'type-checks'],
    ['ts-node -T --typeCheck a.ts', 'type-checks'],
    ['ts-node -T --typeCheck=false a.ts', 'enabled flag'],
    ['TS_NODE_TYPE_CHECK=true concurrently "ts-node -T a.ts"', 'type-checks'],
    ['TS_NODE_transpile_only=true ts-node a.ts', 'casing'],
    ['ts-node --swc a.ts', 'does not translate'],
    ['ts-node -T -C ttypescript a.ts', 'does not translate'],
    ['ts-node -T --compiler-options "{}" a.ts', 'does not translate'],
    ['ts-node -T watch a.ts', 'cannot be resolved'],
    ['ts-node -T --eval 1', 'does not translate'],
    ['ts-node -T', 'name a script'],
    ['node -r ts-node/register/transpile-only --env-file=.env a.ts', 'can configure ts-node'],
    ['node --env_file=.env -r ts-node/register/transpile-only a.ts', 'can configure ts-node'],
    ['node -r dotenv/config -r ts-node/register/transpile-only a.ts', 'additional preload'],
    [
      'NODE_OPTIONS="-r ./setup.cjs" node -r ts-node/register/transpile-only a.ts',
      'additional preload',
    ],
    ['NODE_OPTIONS="-r dotenv/config" ts-node -T a.ts', 'configuration preloads'],
    ['node -r ts-node/register/transpile-only --import ./setup.ts a.ts', 'additional preload'],
    [
      'NODE_OPTIONS=--require=ts-node/register/transpile-only ts-node -T a.ts',
      'hooks that would compete',
    ],
    ['bunx --bun ts-node -T a.ts', 'does not rewrite'],
    ['npx ts-node@10 -T a.ts', 'does not rewrite'],
    ['ts-node-cwd -T a.ts', 'does not rewrite'],
    ['ts-node -T a.ts | tee output', 'shell syntax'],
    ['ts-node -T $ENTRY', 'shell syntax'],
    ['NODE_OPTIONS="--require ts-node/register" node a.ts', 'type-checks'],
    [
      'TS_NODE_TYPE_CHECK=1 NODE_OPTIONS="--require ts-node/register/transpile-only" node a.ts',
      'type-checks',
    ],
    [
      'NODE_OPTIONS="--require ts-node/register/transpile-only" node -r ts-node/register/transpile-only a.ts',
      'more than once',
    ],
    [
      'NODE_OPTIONS="--require ts-node/register/transpile-only -r dotenv/config" node a.ts',
      'additional preload',
    ],
    [
      'NODE_OPTIONS="--require ts-node/register/transpile-only" node --env-file=.env a.ts',
      'can configure ts-node',
    ],
    [
      'TSX_TSCONFIG_PATH=other.json node -r ts-node/register/transpile-only a.ts',
      'different configuration',
    ],
    [
      'VP_SCRIPT_TSCONFIG=other.json node -r ts-node/register/transpile-only a.ts',
      'different configuration',
    ],
    [
      'OXC_TSCONFIG_PATH=other.json node -r ts-node/register/transpile-only a.ts',
      'different configuration',
    ],
    ['node -r ts-node/register/transpile-only --test', 'name a script'],
    [
      'node -r ts-node/register/transpile-only -e "require(\'ts-node\').register({ typeCheck: true })" a.ts',
      'inline code or REPL',
    ],
    ['node -r ts-node/register/transpile-only --print=1 a.ts', 'inline code or REPL'],
    ['node -r ts-node/register/transpile-only -pe1 a.ts', 'inline code or REPL'],
    ['node -r ts-node/register/transpile-only --interactive a.ts', 'inline code or REPL'],
    [
      'NODE_OPTIONS="--require ts-node/register/transpile-only" node --run check -- a.ts',
      'package script',
    ],
    ['NODE_OPTIONS="--require ts-node/register/transpile-only" mocha', 'literal node command'],
    ['NODE_OPTIONS="--require ts-node/register" concurrently npm:check', 'every launcher target'],
    [
      'NODE_OPTIONS="--require ts-node/register/transpile-only" concurrently "node a.ts" npm:check',
      'every launcher target',
    ],
    ['NODE_OPTIONS="--require ts-node/register" nodemon --exec node a.ts', 'every launcher target'],
    ['cross-env-shell NODE_OPTIONS="--require ts-node/register" node a.ts', 'type-checks'],
    ['cross-env-shell NODE_OPTIONS="--require ts-node/register" mocha', 'every launcher target'],
    ['NODE_OPTIONS="--require ts-node/register" nodemon a.ts', 'every launcher target'],
    [
      'NODE_OPTIONS="--require ts-node/register" concurrently "node a.ts" "npm run test"',
      'type-checks',
    ],
    ['cd scripts && ts-node -T a.ts', 'working directory is unknown'],
  ])('retains %s', (command, reason) => {
    expect(rewriteTsNodeCommand(command, root)).toEqual({
      command,
      kept: expect.arrayContaining([expect.stringContaining(reason)]),
    });
  });

  it('pins the CLI config and retains Node loaders that need an implicit config pin', () => {
    write('tsconfig.json', {
      compilerOptions: { useDefineForClassFields: false },
      'ts-node': { transpileOnly: true },
    });
    write('scripts/tsconfig.json', {
      'ts-node': { transpileOnly: true },
      compilerOptions: { jsx: 'react', useDefineForClassFields: false },
    });
    expect(rewriteTsNodeCommand('ts-node scripts/a.ts', root)).toEqual({
      command: 'vpx --tsconfig=scripts/tsconfig.json scripts/a.ts',
      kept: [],
    });
    for (const loader of [
      '--require ts-node/register',
      '--require=ts-node/register/transpile-only',
    ]) {
      const command = `node ${loader} scripts/a.ts`;
      expect(rewriteTsNodeCommand(command, root)).toEqual({
        command,
        kept: [expect.stringContaining('set TS_NODE_PROJECT')],
      });
    }
  });

  it('keeps explicit TS_NODE_PROJECT files for Node loaders and literal NODE_OPTIONS', () => {
    write('tsconfig.json', { 'ts-node': { typeCheck: true } });
    write('configs/runner.json', {
      compilerOptions: { useDefineForClassFields: false },
      'ts-node': { transpileOnly: true },
    });
    for (const [before, after] of [
      ['node -r ts-node/register a.ts', 'node --import vite-plus/register a.ts'],
      [
        'NODE_OPTIONS="--require ts-node/register" node a.ts',
        'NODE_OPTIONS="--import vite-plus/register" node a.ts',
      ],
    ]) {
      const prefix = 'TS_NODE_PROJECT=configs/runner.json ';
      expect(rewriteTsNodeCommand(prefix + before, root)).toEqual({
        command: prefix + after,
        kept: [],
      });
    }
  });

  it.each([
    'node -r ts-node/register/transpile-only scripts/a.ts',
    'NODE_OPTIONS="--require ts-node/register/transpile-only" node scripts/a.ts',
  ])('retains %s when the public preload would discover a new entrypoint config', (command) => {
    write('scripts/tsconfig.json', { compilerOptions: { useDefineForClassFields: true } });
    expect(rewriteTsNodeCommand(command, root)).toEqual({
      command,
      kept: [expect.stringContaining('an entrypoint tsconfig that ts-node does not use')],
    });
  });

  it.each(['./node_modules/.bin/ts-node-esm b.ts', 'npx ts-node-cwd b.ts'])(
    'keeps the runner while a Git hook runs %s',
    (command) => {
      const devDependencies = { 'ts-node': '^10.9.2' };
      write('package.json', {
        type: 'module',
        scripts: { seed: 'ts-node -T a.ts' },
        devDependencies,
      });
      execFileSync('git', ['init', '-q'], { cwd: root });
      write('.git/hooks/pre-commit', `#!/bin/sh\n${command}\n`);
      fs.chmodSync(path.join(root, '.git/hooks/pre-commit'), 0o755);
      const report = createMigrationReport();

      expect(migrateTsNodeToVpx(root, undefined, report)).toEqual({
        changed: true,
        dependencyRemoved: false,
      });
      expect(readJson('package.json').devDependencies).toEqual(devDependencies);
      expect(report.warnings).toEqual([
        expect.stringContaining('.git/hooks/pre-commit still uses ts-node.'),
      ]);
    },
  );

  it('removes ts-node when all Node.js loader and NODE_OPTIONS uses migrate', () => {
    write('package.json', {
      scripts: {
        seed: 'node -r ts-node/register/transpile-only a.ts',
        test: 'NODE_OPTIONS="--loader=ts-node/esm/transpile-only" node --test b.ts',
      },
      devDependencies: { 'ts-node': '^10.9.2' },
    });
    expect(migrateTsNodeToVpx(root)).toEqual({ changed: true, dependencyRemoved: true });
    expect(readJson('package.json').scripts).toEqual({
      seed: 'node --import vite-plus/register a.ts',
      test: 'NODE_OPTIONS="--import=vite-plus/register" node --test b.ts',
    });
    expect(readJson('package.json').devDependencies).toEqual({});
    expect(migrateTsNodeToVpx(root)).toEqual({ changed: false, dependencyRemoved: false });
  });

  it('translates explicit project paths with spaces using portable quotes', () => {
    write('config files/tsconfig.json', {
      compilerOptions: { useDefineForClassFields: false },
      'ts-node': { transpileOnly: true },
    });
    expect(rewriteTsNodeCommand('ts-node -P "config files" a.ts', root)).toEqual({
      command: 'vpx "--tsconfig=config files/tsconfig.json" a.ts',
      kept: [],
    });
    expect(
      rewriteTsNodeCommand('ts-node --project="config files/tsconfig.json" a.ts', root),
    ).toEqual({
      command: 'vpx "--tsconfig=config files/tsconfig.json" a.ts',
      kept: [],
    });
  });

  it('retains generated config arguments that require platform-specific escaping', () => {
    write("config's.json", {
      compilerOptions: { useDefineForClassFields: false },
      'ts-node': { transpileOnly: true },
    });
    const command = 'ts-node -P "config\'s.json" a.ts';
    expect(rewriteTsNodeCommand(command, root)).toEqual({
      command,
      kept: [expect.stringContaining('shell escaping')],
    });
  });

  it.each([
    ['a.cts', 'export const value = 1;\n', 'does not compile to CommonJS'],
    ['a.ts', "import fs from 'node:fs'; console.log(__dirname);\n", 'CommonJS globals'],
    [
      'setup.ts',
      "import { register } from 'ts-node'; register({ typeCheck: true });\n",
      'standalone ts-node API',
    ],
  ])('checks the source of %s before replacing its loader', (file, content, reason) => {
    write('package.json', {});
    write(file, content);
    const command = `ts-node -T ${file}`;
    expect(rewriteTsNodeCommand(command, root)).toEqual({
      command,
      kept: [expect.stringContaining(reason)],
    });
  });

  it('migrates scripts, staged tasks, and config-free shebangs and removes only ts-node', () => {
    write('package.json', {
      scripts: { seed: 'ts-node -T a.ts' },
      'lint-staged': { '*.ts': 'ts-node-transpile-only scripts/a.ts' },
      devDependencies: { 'ts-node': '^10.9.2', typescript: '^6.0.0' },
    });
    write('.lintstagedrc.json', { '*.md': 'ts-node -T b.ts' });
    write('scripts/release.ts', '#!/usr/bin/env -S ts-node -T\nexport {};\n');
    write('scripts/direct.ts', '#!/usr/bin/env ts-node-transpile-only\nexport {};\n');
    const report = createMigrationReport();
    expect(detectTsNodeProject(root)).toBe(true);
    expect(migrateTsNodeToVpx(root, undefined, report)).toEqual({
      changed: true,
      dependencyRemoved: true,
    });
    expect(readJson('package.json')).toEqual({
      scripts: { seed: 'vpx a.ts' },
      'lint-staged': { '*.ts': 'vpx scripts/a.ts' },
      devDependencies: { typescript: '^6.0.0' },
    });
    expect(readJson('.lintstagedrc.json')).toEqual({ '*.md': 'vpx b.ts' });
    expect(read('scripts/release.ts')).toBe('#!/usr/bin/env -S vpx\nexport {};\n');
    expect(read('scripts/direct.ts')).toBe('#!/usr/bin/env vpx\nexport {};\n');
    expect(report.tsNodeMigrated).toBe(true);
    expect(report.warnings).toEqual([]);
    expect(detectTsNodeProject(root)).toBe(false);
    expect(migrateTsNodeToVpx(root)).toEqual({ changed: false, dependencyRemoved: false });
  });

  it('keeps shebangs whose selected config cannot be pinned independently of caller cwd', () => {
    write('package.json', { devDependencies: { 'ts-node': '^10.9.2' } });
    write('scripts/tsconfig.json', {
      compilerOptions: { useDefineForClassFields: false },
      'ts-node': { transpileOnly: true },
    });
    const source = '#!/usr/bin/env -S ts-node -T\nexport {};\n';
    write('scripts/release.ts', source);
    const report = createMigrationReport();
    expect(migrateTsNodeToVpx(root, undefined, report)).toEqual({
      changed: false,
      dependencyRemoved: false,
    });
    expect(read('scripts/release.ts')).toBe(source);
    expect(report.warnings).toContainEqual(expect.stringContaining('pinned tsconfig'));
  });

  it.each([
    ['src/api.ts', "import { register } from 'ts-node';\n"],
    ['dist/api.js', "require('ts-node/register/transpile-only');\n"],
    ['src/spawn.ts', "spawn('ts-node-esm', ['a.ts']);\n"],
    ['configs/legacy.json', '{"extends":"ts-node/node16/tsconfig.json"}'],
    ['.env.local', 'NODE_OPTIONS=--require=ts-node/register\n'],
    ['.github/workflows/ci.yml', 'jobs:\n  run: ts-node scripts/ci.ts\n'],
    ['.husky/pre-commit', 'ts-node -T scripts/check.ts\n'],
    ['scripts/release.sh', 'ts-node -T a.ts\n'],
    ['.mocharc.json', '{"require":"ts-node/register"}'],
    ['lint-staged.config.ts', "export default { '*.ts': 'ts-node -T a.ts' };\n"],
  ])('retains the dependency used by %s', (file, content) => {
    write('package.json', {
      scripts: { seed: 'ts-node -T a.ts' },
      devDependencies: { 'ts-node': '^10.9.2' },
    });
    write(file, content);
    const report = createMigrationReport();
    expect(migrateTsNodeToVpx(root, undefined, report).dependencyRemoved).toBe(false);
    expect(readJson('package.json')).toHaveProperty(['scripts', 'seed'], 'vpx a.ts');
    expect(readJson('package.json')).toHaveProperty(['devDependencies', 'ts-node'], '^10.9.2');
    expect(report.warnings).toContainEqual(expect.stringContaining(`${file} still uses ts-node`));
  });

  it('ignores ts-node uses in Git-ignored directories', () => {
    write('.gitignore', 'node_modules/\nbower_components/\n');
    const sample = "exports.config = { onPrepare() { require('ts-node').register(); } };\n";
    write('bower_components/some-lib/samples/app/protractor.conf.js', sample);
    expect(detectTsNodeProject(root)).toBe(false);

    write('vendor/some-lib/samples/app/protractor.conf.js', sample);
    expect(detectTsNodeProject(root)).toBe(true);
  });

  it('scans a Git-ignored workspace package in full', () => {
    // Root the ignore rules at the repository, as in a real checkout.
    fs.mkdirSync(path.join(root, '.git'));
    write('.gitignore', 'packages/generated/\n');
    write('packages/generated/package.json', { name: 'generated' });
    write('packages/generated/src/register.js', "require('ts-node').register();\n");
    expect(detectTsNodeProject(root, [{ name: 'generated', path: 'packages/generated' }])).toBe(
      true,
    );
  });

  it.each(['dependencies', 'optionalDependencies', 'peerDependencies'])(
    'preserves scripts that need ts-node at runtime through %s',
    (field) => {
      write('package.json', {
        scripts: { seed: 'ts-node -T a.ts' },
        [field]: { 'ts-node': '^10.9.2' },
      });
      expect(detectTsNodeProject(root)).toBe(true);
      expect(migrateTsNodeToVpx(root).changed).toBe(false);
      expect(readJson('package.json')).toHaveProperty(['scripts', 'seed'], 'ts-node -T a.ts');
    },
  );

  it('reports projects that contain only type-checking commands', () => {
    write('package.json', {
      scripts: { seed: 'ts-node a.ts' },
      devDependencies: { 'ts-node': '^10.9.2' },
    });
    const report = createMigrationReport();
    expect(detectTsNodeProject(root)).toBe(true);
    expect(detectTsNodeProject(root, undefined, { includeKeptUses: false })).toBe(false);
    expect(migrateTsNodeToVpx(root, undefined, report).changed).toBe(false);
    expect(report.tsNodeMigrated).toBe(false);
    expect(report.warnings).toContainEqual(expect.stringContaining('type-checks'));
  });

  it('separates kept uses from uses that migration changes', () => {
    write('src/register.cjs', "require('ts-node').register();\n");
    expect(detectTsNodeProject(root)).toBe(true);
    expect(detectTsNodeProject(root, undefined, { includeKeptUses: false })).toBe(false);

    write('package.json', { scripts: { seed: 'ts-node -T a.ts' } });
    expect(detectTsNodeProject(root, undefined, { includeKeptUses: false })).toBe(true);
  });

  it('retains workspace and nested-package dependencies until all their users migrate', () => {
    write('package.json', { devDependencies: { 'ts-node': '^10.9.2' } });
    write('packages/a/package.json', {
      scripts: { seed: 'ts-node -T a.ts' },
      devDependencies: { 'ts-node': '^10.9.2' },
    });
    write('packages/a/a.ts', 'export {};\n');
    write('packages/a/examples/package.json', { imports: { '#loader': 'ts-node/register' } });
    write('packages/b/package.json', { scripts: { seed: 'ts-node a.ts' } });
    write('packages/b/a.ts', 'export {};\n');
    const packages = [
      { name: 'a', path: 'packages/a' },
      { name: 'b', path: 'packages/b' },
    ];
    expect(migrateTsNodeToVpx(root, packages).dependencyRemoved).toBe(false);
    expect(readJson('packages/a/package.json')).toHaveProperty(['scripts', 'seed'], 'vpx a.ts');
    expect(readJson('packages/b/package.json')).toHaveProperty(['scripts', 'seed'], 'ts-node a.ts');
    expect(readJson('packages/a/package.json')).toHaveProperty(
      ['devDependencies', 'ts-node'],
      '^10.9.2',
    );
    expect(readJson('package.json')).toHaveProperty(['devDependencies', 'ts-node'], '^10.9.2');
  });
});

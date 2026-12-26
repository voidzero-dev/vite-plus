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
  detectOxnodeProject,
  migrateOxnodeToVpx,
  rewriteOxnodeCommand,
} from '../migrator/oxnode.ts';
import { createMigrationReport } from '../report.ts';

describe('rewriteOxnodeCommand', () => {
  it.each([
    ['oxnode ./scripts/build.ts --flag', 'vpx ./scripts/build.ts --flag'],
    ['oxnode -C dev ./build.ts', 'vpx -C dev ./build.ts'],
    ['oxnode --conditions=dev --inspect ./build.mts', 'vpx --conditions=dev --inspect ./build.mts'],
    ['oxnode watch src/server.ts', 'vpx --watch src/server.ts'],
    [
      'oxnode watch --include "config/*.json" --exclude src/gen.ts --tsconfig cli.json --clear-screen=false src/server.ts --port 3000',
      'vpx --watch --include "config/*.json" --exclude src/gen.ts --tsconfig cli.json --clear-screen=false src/server.ts --port 3000',
    ],
    ['oxnode --test ./test.test.ts', 'vpx --test ./test.test.ts'],
    ['npx oxnode a.ts', 'vpx a.ts'],
    ['npx --yes oxnode a.ts', 'vpx a.ts'],
    ['pnpm exec oxnode a.ts', 'vpx a.ts'],
    ['pnpm dlx oxnode a.ts', 'vpx a.ts'],
    ['npm exec -- oxnode a.ts', 'vpx a.ts'],
    ['yarn oxnode a.ts', 'vpx a.ts'],
    ['bunx oxnode a.ts', 'vpx a.ts'],
    ['NODE_ENV=dev oxnode a.ts', 'NODE_ENV=dev vpx a.ts'],
    [
      'cross-env OXC_TSCONFIG_PATH=cli.json oxnode a.ts',
      'cross-env OXC_TSCONFIG_PATH=cli.json vpx a.ts',
    ],
    ['OXC_TRANSFORM_ALL=typescript oxnode a.ts', 'OXC_TRANSFORM_ALL=typescript vpx a.ts'],
    ['node --import @oxc-node/core/register a.ts', 'node --import vite-plus/register a.ts'],
    [
      'node --no-warnings --experimental-specifier-resolution=node --import @oxc-node/core/register --loader ./scripts/variant-loader.js --loader ./scripts/image-loader.js a.ts',
      'node --no-warnings --experimental-specifier-resolution=node --import vite-plus/register --loader ./scripts/variant-loader.js --loader ./scripts/image-loader.js a.ts',
    ],
    [
      'node --loader=./variant-loader.js --import=@oxc-node/core/register.mjs --experimental-loader ./image-loader.js a.ts',
      'node --loader=./variant-loader.js --import=vite-plus/register --experimental-loader ./image-loader.js a.ts',
    ],
    [
      'NODE_OPTIONS="--import @oxc-node/core/register --loader ./image-loader.js" node a.ts',
      'NODE_OPTIONS="--import vite-plus/register --loader ./image-loader.js" node a.ts',
    ],
    [
      'NODE_OPTIONS=--import=@oxc-node/core/register node --loader ./image-loader.js a.ts',
      'NODE_OPTIONS=--import=vite-plus/register node --loader ./image-loader.js a.ts',
    ],
    [
      'node --import @oxc-node/core/register --watch a.ts',
      'node --import vite-plus/register --watch a.ts',
    ],
    [
      'node --import @oxc-node/core/register --watch-path src a.ts',
      'node --import vite-plus/register --watch-path src a.ts',
    ],
    ['node --import @oxc-node/core/register --test', 'node --import vite-plus/register --test'],
    ['node --import @oxc-node/core/register -e 1', 'node --import vite-plus/register -e 1'],
    ['node --import @oxc-node/core/register', 'node --import vite-plus/register'],
    [
      'node --import @oxc-node/core/register src/index',
      'node --import vite-plus/register src/index',
    ],
    [
      'pnpm exec node --import=@oxc-node/core/register.mjs a.ts',
      'pnpm exec node --import=vite-plus/register a.ts',
    ],
    [
      'NODE_OPTIONS=--import=@oxc-node/core/register node a.ts',
      'NODE_OPTIONS=--import=vite-plus/register node a.ts',
    ],
    [
      "NODE_OPTIONS='--import @oxc-node/core/register.mjs' mocha",
      "NODE_OPTIONS='--import vite-plus/register' mocha",
    ],
    [
      'NODE_OPTIONS=--import=@oxc-node/core/register concurrently "node a.ts" "node --test"',
      'NODE_OPTIONS=--import=vite-plus/register concurrently "node a.ts" "node --test"',
    ],
    [
      'OXC_TSCONFIG_PATH=cli.json node --import @oxc-node/core/register a.ts',
      'OXC_TSCONFIG_PATH=cli.json node --import vite-plus/register a.ts',
    ],

    [
      'node --import=@oxc-node/core/register.mjs -C dev a.ts',
      'node --import=vite-plus/register -C dev a.ts',
    ],
    [
      'node --import vite-plus/register --import @oxc-node/core/register a.ts',
      'node --import vite-plus/register --import vite-plus/register a.ts',
    ],
    ['oxnode --import @oxc-node/core/register a.ts', 'vpx a.ts'],
    ['oxnode --import vite-plus/register a.ts', 'vpx --import vite-plus/register a.ts'],
    ['oxnode --loader ./image-loader.js a.ts', 'vpx --loader ./image-loader.js a.ts'],
    [
      'NODE_OPTIONS="--loader ./image-loader.js" oxnode a.ts',
      'NODE_OPTIONS="--loader ./image-loader.js" vpx a.ts',
    ],
    [
      'NODE_OPTIONS=--import=vite-plus/register oxnode a.ts',
      'NODE_OPTIONS=--import=vite-plus/register vpx a.ts',
    ],
    ['oxnode a.ts && oxnode watch b.ts', 'vpx a.ts && vpx --watch b.ts'],
    ["node -e 'console.log(1)' && oxnode a.ts", "node -e 'console.log(1)' && vpx a.ts"],
    ['concurrently "oxnode watch api.ts" "vp dev"', 'concurrently "vpx --watch api.ts" "vp dev"'],
    ["nodemon --exec 'oxnode a.ts'", "nodemon --exec 'vpx a.ts'"],
    ["sh -c 'oxnode a.ts'", "sh -c 'vpx a.ts'"],
    ['cross-env-shell "oxnode a.ts"', 'cross-env-shell "vpx a.ts"'],
  ])('rewrites %s', (command, expected) => {
    expect(rewriteOxnodeCommand(command)).toEqual({ command: expected, kept: [] });
    expect(rewriteOxnodeCommand(expected)).toEqual({ command: expected, kept: [] });
  });

  it.each([
    ['oxnode --watch a.ts', 'Node.js watcher'],
    ['oxnode -r ./setup.cjs a.ts', 'additional startup preload'],
    ['oxnode --require=dotenv/config a.ts', 'additional startup preload'],
    ['oxnode --import ./setup.mjs a.ts', 'additional startup preload'],
    ['oxnode --import=./setup.ts a.ts', 'additional startup preload'],
    ['oxnode watch -r ./setup.cjs a.ts', 'additional startup preload'],
    ['pnpm exec oxnode -r ./setup.cjs a.ts', 'additional startup preload'],
    ["NODE_OPTIONS='-r ./setup.cjs' oxnode a.ts", 'additional startup preload'],
    [
      'cross-env NODE_OPTIONS="--require=dotenv/config" pnpm exec oxnode a.ts',
      'additional startup preload',
    ],
    ["NODE_OPTIONS='--import ./setup.mjs' oxnode watch a.ts", 'additional startup preload'],
    ['NODE_OPTIONS="-r ./setup.cjs" concurrently "oxnode a.ts"', 'additional startup preload'],
    ['cross-env-shell NODE_OPTIONS="-r ./setup.cjs" "oxnode a.ts"', 'additional startup preload'],
    ['node -r ./setup.cjs --import @oxc-node/core/register a.ts', 'additional startup preload'],
    [
      'node --require=dotenv/config --import @oxc-node/core/register a.ts',
      'additional startup preload',
    ],
    [
      'node --import ./setup.mjs --import @oxc-node/core/register a.ts',
      'additional startup preload',
    ],
    [
      'node --import @oxc-node/core/register --import ./setup.ts a.ts',
      'additional startup preload',
    ],
    [
      'NODE_OPTIONS="-r ./setup.cjs --import @oxc-node/core/register" node a.ts',
      'additional startup preload',
    ],
    [
      'NODE_OPTIONS="--require=dotenv/config --import @oxc-node/core/register" mocha',
      'additional startup preload',
    ],

    ['oxnode --watch_path=src a.ts', 'Node.js watcher'],
    ['oxnode --node-help a.ts', '--node-help'],
    ['oxnode --env-file=.env a.ts', 'env file can configure'],
    ['node --import @oxc-node/core/register --env-file=.env a.ts', 'env file can configure'],
    ['node --import @oxc-node/core/register --env_file=.env a.ts', 'env file can configure'],
    [
      'node --import @oxc-node/core/register --experimental_config_file=node.json a.ts',
      'config file can load additional hooks',
    ],
    [
      'node --import @oxc-node/core/register --config-file=node.json a.ts',
      'config file can load additional hooks',
    ],
    [
      'node --import @oxc-node/core/register --experimental-default-config-file a.ts',
      'config file can load additional hooks',
    ],
    ['OXC_TRANSFORM_ALL=1 node --import @oxc-node/core/register a.ts', 'dependency transforms'],
    [
      'OXC_TRANSFORM_ALL=0 NODE_OPTIONS=--import=@oxc-node/core/register node a.ts',
      'dependency transforms',
    ],
    [
      'TSX_TSCONFIG_PATH=cli.json node --import @oxc-node/core/register a.ts',
      'different configuration',
    ],
    [
      'VP_SCRIPT_TSCONFIG=cli.json NODE_OPTIONS=--import=@oxc-node/core/register mocha',
      'different configuration',
    ],
    ['TSX_TSCONFIG_PATH=cli.json oxnode a.ts', 'different configuration'],
    [
      'NODE_OPTIONS=--import=@oxc-node/core/register concurrently "node --import @oxc-node/core/register a.ts" "oxnode b.ts"',
      'hooks that would compete',
    ],

    ['oxnode --env-file-if-exists .env a.ts', 'env file can configure'],
    ['oxnode --help a.ts', 'different help'],
    ['oxnode --version a.ts', 'different versions'],
    ["oxnode -e 'console.log(1)'", '--eval or --print'],
    ['oxnode -c a.ts', 'shell mode'],
    ['oxnode', 'REPL'],
    ['oxnode --test', 'test files explicitly'],
    ['oxnode watch --test a.test.ts', 'does not run `--test`'],
    ['oxnode src/index', 'file extension'],
    ['oxnode a.ts | tee output', 'shell syntax'],
    ['oxnode $ENTRY', 'shell syntax'],
    ['bunx --bun oxnode a.ts', 'does not rewrite'],
    ['npx oxnode@1 a.ts', 'does not rewrite'],
    ['node --loader @oxc-node/core/esm a.ts', 'does not rewrite --loader'],
    ['node --import @oxc-node/core/esm.mjs a.ts', 'does not rewrite --import'],
    ['oxnode --require @oxc-node/core/register a.ts', 'does not rewrite --require'],
    ['OXC_TRANSFORM_ALL=1 oxnode a.ts', 'dependency transforms'],
    ['OXC_TRANSFORM_ALL=0 oxnode a.ts', 'dependency transforms'],
    ['OXC_TRANSFORM_ALL=false oxnode a.ts', 'dependency transforms'],
    ['OXC_TRANSFORM_ALL= oxnode a.ts', 'dependency transforms'],
    ['OXC_TRANSFORM_ALL=TypeScript oxnode a.ts', 'dependency transforms'],
    ["OXC_TRANSFORM_ALL=' typescript ' oxnode a.ts", 'dependency transforms'],
    ['OXC_TRANSFORM_ALL=1 concurrently "oxnode a.ts"', 'dependency transforms'],
    [
      'cross-env NODE_OPTIONS=--import=@oxc-node/core/register oxnode a.ts',
      'hooks that would compete',
    ],
  ])('retains %s', (command, reason) => {
    expect(rewriteOxnodeCommand(command)).toEqual({
      command,
      kept: expect.arrayContaining([expect.stringContaining(reason)]),
    });
  });

  it.each(['vpx a.ts', 'node a.js', 'tsx a.ts', 'oxnode-tools a.ts'])(
    'ignores unrelated command %s',
    (command) => {
      expect(rewriteOxnodeCommand(command)).toEqual({ command, kept: [] });
    },
  );
});

describe('oxnode inline code', () => {
  it.each(['--eval', '--print', '-e', '-p', '-pe'])(
    'retains %s code that configures the standalone loader',
    (flag) => {
      const code = "require('@oxc-node/core').setTransformDeps('all')";
      for (const command of [
        `node --import @oxc-node/core/register ${flag} "${code}"`,
        `NODE_OPTIONS=--import=@oxc-node/core/register node ${flag} "${code}"`,
        `node --import @oxc-node/core/register ${flag}="${code}"`,
        ...(flag.startsWith('--')
          ? []
          : [`node --import @oxc-node/core/register ${flag}"${code}"`]),
      ]) {
        expect(rewriteOxnodeCommand(command)).toEqual({
          command,
          kept: [expect.stringContaining('inline code uses a standalone oxc-node API')],
        });
      }
    },
  );
});

describe('oxnode migration', () => {
  const initialCwd = process.cwd();
  let root: string;
  const write = (file: string, content: string | JsonObject) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  };
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  const readJson = (file: string) => readJsonFile(path.join(root, file));

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-oxnode-'));
    vi.spyOn(process, 'cwd').mockReturnValue(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // On Windows, `cross-spawn` changes to the mocked `process.cwd()`, and Windows does not remove
    // the current directory.
    process.chdir(initialCwd);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(['oxnode -r ./setup.cjs entry.ts', "NODE_OPTIONS='-r ./setup.cjs' oxnode entry.ts"])(
    'retains %s when its startup preload enables dependency transforms',
    (command) => {
      const devDependencies = { '@oxc-node/cli': '1.0.1', '@oxc-node/core': '1.0.1' };
      write('package.json', {
        scripts: { build: 'oxnode build.ts', run: command },
        devDependencies,
      });
      write('setup.cjs', "process.env.OXC_TRANSFORM_ALL = '1';\n");
      write('entry.ts', "import value from 'jsx-dep'; console.log(value);\n");
      const report = createMigrationReport();

      expect(migrateOxnodeToVpx(root, undefined, report)).toEqual({
        changed: true,
        dependencyRemoved: false,
      });
      expect(readJson('package.json').scripts).toEqual({
        build: 'vpx build.ts',
        run: command,
      });
      expect(readJson('package.json').devDependencies).toEqual(devDependencies);
      expect(report.warnings).toContainEqual(expect.stringContaining('additional startup preload'));
    },
  );

  it.each(['npx oxnode check.ts', 'node --import @oxc-node/core/register check.ts'])(
    'keeps the runner while a Git hook runs %s',
    (command) => {
      const devDependencies = { '@oxc-node/cli': '^1.0.0', '@oxc-node/core': '^1.0.0' };
      write('package.json', {
        type: 'module',
        scripts: { seed: 'oxnode build.ts' },
        devDependencies,
      });
      execFileSync('git', ['init', '-q'], { cwd: root });
      write('.git/hooks/pre-commit', `#!/bin/sh\n${command}\n`);
      fs.chmodSync(path.join(root, '.git/hooks/pre-commit'), 0o755);
      const report = createMigrationReport();

      expect(migrateOxnodeToVpx(root, undefined, report)).toEqual({
        changed: true,
        dependencyRemoved: false,
      });
      expect(readJson('package.json').devDependencies).toEqual(devDependencies);
      expect(report.warnings).toEqual([
        expect.stringContaining('.git/hooks/pre-commit still uses oxnode.'),
      ]);
    },
  );

  it('rewrites scripts, JSON staged tasks and shebangs, and removes unused packages', () => {
    write('package.json', {
      scripts: { build: 'oxnode -C dev ./build.ts', dev: 'oxnode watch src/server.ts' },
      'lint-staged': { '*.ts': ['oxnode scripts/check.ts'] },
      devDependencies: {
        '@oxc-node/cli': '^1.0.0',
        '@oxc-node/core': '^1.0.0',
        typescript: '^6.0.0',
      },
    });
    write('.lintstagedrc.json', { '*.md': 'oxnode scripts/docs.ts' });
    write('scripts/release.ts', '#!/usr/bin/env oxnode\nexport {};\n');
    write('scripts/dev.mts', '#!/usr/bin/env -S oxnode -C dev\nexport {};\n');
    const report = createMigrationReport();

    expect(detectOxnodeProject(root)).toBe(true);
    expect(migrateOxnodeToVpx(root, undefined, report)).toEqual({
      changed: true,
      dependencyRemoved: true,
    });
    expect(readJson('package.json')).toEqual({
      scripts: { build: 'vpx -C dev ./build.ts', dev: 'vpx --watch src/server.ts' },
      'lint-staged': { '*.ts': ['vpx scripts/check.ts'] },
      devDependencies: { typescript: '^6.0.0' },
    });
    expect(readJson('.lintstagedrc.json')).toEqual({ '*.md': 'vpx scripts/docs.ts' });
    expect(read('scripts/release.ts')).toBe('#!/usr/bin/env vpx\nexport {};\n');
    expect(read('scripts/dev.mts')).toBe('#!/usr/bin/env -S vpx -C dev\nexport {};\n');
    expect(report.oxnodeMigrated).toBe(true);
    expect(report.warnings).toEqual([]);
    expect(detectOxnodeProject(root)).toBe(false);
    expect(migrateOxnodeToVpx(root)).toEqual({ changed: false, dependencyRemoved: false });
  });

  it.each([
    ['src/api.ts', "import { OxcTransformer } from '@oxc-node/core';\n"],
    ['src/importer.ts', "import { createImporter } from '@oxc-node/core/importer';\n"],
    ['dist/helpers.js', "import helper from '@oxc-node/core/helpers/typeof';\n"],
    ['src/watch.ts', "import { runWatch } from '@oxc-node/cli/watch';\n"],
    ['src/spawn.ts', "spawn('oxnode', ['a.ts']);\n"],
    ['src/windows.ts', "spawn('OXNODE.CMD', ['a.ts']);\n"],
    ['src/path.ts', "spawn('./node_modules/.bin/oxnode', ['a.ts']);\n"],
    ['.github/workflows/ci.yml', 'jobs:\n  run: npx oxnode scripts/ci.ts\n'],
    ['.husky/pre-commit', 'oxnode scripts/check.ts\n'],
    ['scripts/release.sh', 'oxnode scripts/release.ts\n'],
    ['.mocharc.json', '{"import":"@oxc-node/core/register"}'],
    ['.env.local', 'NODE_OPTIONS=--import=@oxc-node/core/register\n'],
    ['.env.config.json', 'NODE_OPTIONS=--import=@oxc-node/core/register\n'],
    [
      'ava.config.js',
      "export default { nodeArguments: ['--import', '@oxc-node/core/register'] };\n",
    ],
    ['lint-staged.config.ts', "export default { '*.ts': 'oxnode check.ts' };\n"],
    ['bin/release', '#!/usr/bin/env oxnode\nexport {};\n'],
  ])('retains dependencies used by %s', (file, content) => {
    write('package.json', {
      scripts: { build: 'oxnode ./build.ts' },
      devDependencies: { '@oxc-node/cli': '^1.0.0', '@oxc-node/core': '^1.0.0' },
    });
    write(file, content);
    const report = createMigrationReport();

    expect(migrateOxnodeToVpx(root, undefined, report).dependencyRemoved).toBe(false);
    expect(readJson('package.json')).toHaveProperty(['scripts', 'build'], 'vpx ./build.ts');
    expect(readJson('package.json').devDependencies).toEqual({
      '@oxc-node/cli': '^1.0.0',
      '@oxc-node/core': '^1.0.0',
    });
    expect(report.warnings).toContainEqual(expect.stringContaining(`${file} still uses oxnode`));
  });

  it.each([
    ['scripts/entry.ts', '#!/usr/bin/env node --import @oxc-node/core/register'],
    ['scripts/entry.mts', '#!/usr/bin/env -S node --import=@oxc-node/core/register.mjs'],
    [
      'scripts/entry.ts',
      '#!/usr/bin/env node --no-warnings --experimental-specifier-resolution=node --import @oxc-node/core/register --loader ./scripts/variant-loader.js --loader ./scripts/image-loader.js',
    ],
    [
      'bin/release',
      '#!/usr/bin/env -S node --loader=./scripts/variant-loader.js --import @oxc-node/core/register --experimental-loader ./scripts/image-loader.js',
    ],
  ])('rewrites the Node.js preload shebang in %s: %s', (file, shebang) => {
    write('package.json', { devDependencies: { '@oxc-node/core': '^1.0.0' } });
    const body = '\nconst value: string = "hello";\nconsole.log(value);\n';
    write(file, shebang + body);
    const report = createMigrationReport();

    expect(detectOxnodeProject(root)).toBe(true);
    expect(migrateOxnodeToVpx(root, undefined, report)).toEqual({
      changed: true,
      dependencyRemoved: true,
    });
    expect(read(file)).toBe(
      shebang.replace(/@oxc-node\/core\/register(?:\.mjs)?/, 'vite-plus/register') + body,
    );
    expect(readJson('package.json').devDependencies).toEqual({});
    expect(report.oxnodeMigrated).toBe(true);
    expect(report.warnings).toEqual([]);
    expect(detectOxnodeProject(root)).toBe(false);
    expect(migrateOxnodeToVpx(root)).toEqual({ changed: false, dependencyRemoved: false });
  });

  it('preserves shebang whitespace, CRLF, and the executable file mode', () => {
    write('package.json', { devDependencies: { '@oxc-node/core': '^1.0.0' } });
    const source =
      '#!/usr/bin/env -S node\t--import "@oxc-node/core/register"  \r\nconsole.log(1);\r\n';
    write('bin/release', source);
    const file = path.join(root, 'bin/release');
    fs.chmodSync(file, 0o755);
    const mode = fs.statSync(file).mode;

    expect(migrateOxnodeToVpx(root)).toEqual({ changed: true, dependencyRemoved: true });
    expect(read('bin/release')).toBe(
      source.replace('@oxc-node/core/register', 'vite-plus/register'),
    );
    expect(fs.statSync(file).mode).toBe(mode);
  });

  it('ignores a Node.js shebang without the oxnode register preload', () => {
    write('package.json', {});
    const source = '#!/usr/bin/env -S node --no-warnings\nconsole.log(1);\n';
    write('entry.ts', source);
    const report = createMigrationReport();

    expect(detectOxnodeProject(root)).toBe(false);
    expect(migrateOxnodeToVpx(root, undefined, report)).toEqual({
      changed: false,
      dependencyRemoved: false,
    });
    expect(read('entry.ts')).toBe(source);
    expect(report.warnings).toEqual([]);
  });

  it('checks the entry body without mistaking its register shebang for an API call', () => {
    write('package.json', {
      scripts: { release: 'node --import @oxc-node/core/register scripts/release.ts' },
      devDependencies: { '@oxc-node/core': '^1.0.0' },
    });
    write(
      'scripts/release.ts',
      '#!/usr/bin/env -S node --import @oxc-node/core/register\nexport {};\n',
    );

    expect(migrateOxnodeToVpx(root)).toEqual({ changed: true, dependencyRemoved: true });
    expect(readJson('package.json')).toHaveProperty(
      ['scripts', 'release'],
      'node --import vite-plus/register scripts/release.ts',
    );
    expect(read('scripts/release.ts')).toBe(
      '#!/usr/bin/env -S node --import vite-plus/register\nexport {};\n',
    );
  });

  it('retains a Node.js preload shebang when the body calls a standalone API', () => {
    write('package.json', { devDependencies: { '@oxc-node/core': '^1.0.0' } });
    const source =
      '#!/usr/bin/env -S node --import @oxc-node/core/register\n' +
      "import { setTsconfigPath } from '@oxc-node/core'; setTsconfigPath('cli.json');\n";
    write('bin/release', source);
    const report = createMigrationReport();

    expect(migrateOxnodeToVpx(root, undefined, report)).toEqual({
      changed: false,
      dependencyRemoved: false,
    });
    expect(read('bin/release')).toBe(source);
    expect(report.warnings).toContainEqual(expect.stringContaining('standalone oxc-node API'));
  });

  it.each(['--require ./setup.cjs', '--import ./setup.mjs', '--env-file .env'])(
    'retains a Node.js preload shebang with %s',
    (option) => {
      write('package.json', { devDependencies: { '@oxc-node/core': '^1.0.0' } });
      const source = `#!/usr/bin/env -S node --import @oxc-node/core/register ${option}\nexport {};\n`;
      write('entry.ts', source);

      expect(migrateOxnodeToVpx(root)).toEqual({ changed: false, dependencyRemoved: false });
      expect(read('entry.ts')).toBe(source);
    },
  );

  it('checks an absolute shebang loader even when the caller directory is unknown', () => {
    write('package.json', { devDependencies: { '@oxc-node/core': '^1.0.0' } });
    write(
      'scripts/setup.js',
      "import { setTsconfigPath } from '@oxc-node/core'; setTsconfigPath('cli.json');\n",
    );
    const loader = path.join(root, 'scripts/setup.js').replaceAll(path.sep, '/');
    const source = `#!/usr/bin/env -S node --import @oxc-node/core/register --loader "${loader}"\nexport {};\n`;
    write('entry.ts', source);
    const report = createMigrationReport();

    expect(migrateOxnodeToVpx(root, undefined, report)).toEqual({
      changed: false,
      dependencyRemoved: false,
    });
    expect(read('entry.ts')).toBe(source);
    expect(report.warnings).toContainEqual(
      expect.stringContaining('Kept oxnode in the shebang of entry.ts:'),
    );
    expect(report.warnings).toContainEqual(expect.stringContaining('standalone oxc-node API'));
  });

  it('retains a shebang when a package-relative loader calls a standalone API', () => {
    write('package.json', { devDependencies: { '@oxc-node/core': '^1.0.0' } });
    write('setup.js', "import { setTsconfigPath } from '@oxc-node/core';\n");
    const source =
      '#!/usr/bin/env -S node --import @oxc-node/core/register --loader ./setup.js\nexport {};\n';
    write('scripts/entry.ts', source);
    const report = createMigrationReport();

    expect(migrateOxnodeToVpx(root, undefined, report)).toEqual({
      changed: false,
      dependencyRemoved: false,
    });
    expect(read('scripts/entry.ts')).toBe(source);
    expect(report.warnings).toContainEqual(
      expect.stringContaining('Kept oxnode in the shebang of scripts/entry.ts: `./setup.js`'),
    );
  });

  it('migrates a shebang with a compatible package-relative loader', () => {
    write('package.json', { devDependencies: { '@oxc-node/core': '^1.0.0' } });
    write('setup.js', 'export const resolve = (s, c, next) => next(s, c);\n');
    const source =
      '#!/usr/bin/env -S node --import @oxc-node/core/register --loader ./setup.js\nexport {};\n';
    write('scripts/entry.ts', source);

    expect(migrateOxnodeToVpx(root)).toEqual({ changed: true, dependencyRemoved: true });
    expect(read('scripts/entry.ts')).toBe(
      source.replace('@oxc-node/core/register', 'vite-plus/register'),
    );
  });

  it('does not inspect a relative loader as if it were beside the shebang file', () => {
    write('package.json', { devDependencies: { '@oxc-node/core': '^1.0.0' } });
    write('setup.js', 'export const resolve = (s, c, next) => next(s, c);\n');
    write('scripts/setup.js', "import { setTsconfigPath } from '@oxc-node/core';\n");
    const source =
      '#!/usr/bin/env -S node --import @oxc-node/core/register --loader ./setup.js\nexport {};\n';
    write('scripts/entry.ts', source);
    const report = createMigrationReport();

    expect(migrateOxnodeToVpx(root, undefined, report)).toEqual({
      changed: true,
      dependencyRemoved: false,
    });
    expect(read('scripts/entry.ts')).toBe(
      source.replace('@oxc-node/core/register', 'vite-plus/register'),
    );
    expect(report.warnings).not.toContainEqual(expect.stringContaining('in the shebang'));
    expect(report.warnings).toContainEqual(
      expect.stringContaining('scripts/setup.js still uses oxnode'),
    );
  });

  it.each(['dependencies', 'optionalDependencies', 'peerDependencies'])(
    'preserves a runner needed in %s',
    (field) => {
      write('package.json', {
        scripts: { start: 'oxnode a.ts' },
        [field]: { '@oxc-node/cli': '^1.0.0' },
      });
      const report = createMigrationReport();
      expect(detectOxnodeProject(root)).toBe(true);
      expect(detectOxnodeProject(root, undefined, { includeKeptUses: false })).toBe(false);
      expect(migrateOxnodeToVpx(root, undefined, report).changed).toBe(false);
      expect(readJson('package.json')).toHaveProperty(['scripts', 'start'], 'oxnode a.ts');
      expect(report.warnings).toContainEqual(expect.stringContaining('listed in dependencies'));
    },
  );

  it('detects and reports a project with only an unsupported command', () => {
    write('package.json', {
      scripts: { dev: 'oxnode --watch a.ts' },
      devDependencies: { '@oxc-node/cli': '^1.0.0' },
    });
    const report = createMigrationReport();
    expect(detectOxnodeProject(root)).toBe(true);
    expect(detectOxnodeProject(root, undefined, { includeKeptUses: false })).toBe(false);
    expect(migrateOxnodeToVpx(root, undefined, report).changed).toBe(false);
    expect(report.warnings).toContainEqual(expect.stringContaining('Node.js watcher'));
    expect(report.oxnodeMigrated).toBe(false);
  });

  it('does not report a Node.js shebang that does not load oxc-node', () => {
    write('package.json', {});
    write('scripts/生成.js', '#!/usr/bin/env node\nconsole.log(42);\n');
    write('bin/oxnode', '#!/usr/bin/env node\nconsole.log(42);\n');
    const report = createMigrationReport();
    expect(detectOxnodeProject(root)).toBe(false);
    expect(migrateOxnodeToVpx(root, undefined, report).changed).toBe(false);
    expect(report.warnings).toEqual([]);

    write('scripts/生成.js', '#!/usr/bin/env -S node --import @oxc-node/core/register\n');
    expect(detectOxnodeProject(root)).toBe(true);
    migrateOxnodeToVpx(root, undefined, report);
    expect(report.warnings).toEqual([
      expect.stringContaining('Kept oxnode in the shebang of scripts/生成.js'),
    ]);
  });

  it('detects a project that uses only the core register loader', () => {
    write('package.json', {
      scripts: { build: 'node --import @oxc-node/core/register.mjs build.ts' },
      devDependencies: { '@oxc-node/core': '^1.0.0' },
    });
    expect(detectOxnodeProject(root)).toBe(true);
    expect(detectOxnodeProject(root, undefined, { includeKeptUses: false })).toBe(true);
    expect(migrateOxnodeToVpx(root)).toEqual({ changed: true, dependencyRemoved: true });
    expect(readJson('package.json')).toHaveProperty(
      ['scripts', 'build'],
      'node --import vite-plus/register build.ts',
    );
  });

  it.each([
    ['oxnode --import ./setup.ts a.ts', 'additional startup preload'],
    ['oxnode ./setup.ts', 'standalone oxc-node API'],
    ['node --import @oxc-node/core/register --loader ./setup.ts a.ts', 'standalone oxc-node API'],
    [
      'NODE_OPTIONS="--import @oxc-node/core/register --loader ./setup.ts" node a.ts',
      'standalone oxc-node API',
    ],
  ])('retains %s when a named file configures the standalone loader', (command, reason) => {
    write(
      'setup.ts',
      "import { setTsconfigPath } from '@oxc-node/core'; setTsconfigPath('cli.json');\n",
    );
    expect(rewriteOxnodeCommand(command, root)).toEqual({
      command,
      kept: [expect.stringContaining(reason)],
    });
  });

  it('retains root dependencies while a workspace or nested package still uses them', () => {
    write('package.json', {
      devDependencies: { '@oxc-node/cli': '^1.0.0', '@oxc-node/core': '^1.0.0' },
    });
    write('packages/a/package.json', { scripts: { build: 'oxnode build.ts' } });
    write('packages/b/package.json', { scripts: { build: 'oxnode --watch build.ts' } });
    write('packages/a/examples/demo/package.json', {
      imports: { '#loader': '@oxc-node/core/importer' },
    });
    const packages = [
      { name: 'a', path: 'packages/a' },
      { name: 'b', path: 'packages/b' },
    ];
    expect(migrateOxnodeToVpx(root, packages).dependencyRemoved).toBe(false);
    expect(readJson('packages/a/package.json')).toHaveProperty(
      ['scripts', 'build'],
      'vpx build.ts',
    );
    expect(readJson('packages/b/package.json')).toHaveProperty(
      ['scripts', 'build'],
      'oxnode --watch build.ts',
    );
    expect(readJson('package.json')).toHaveProperty(
      ['devDependencies', '@oxc-node/core'],
      '^1.0.0',
    );
  });

  it('retains the loader referenced by an env file of a separate Node.js command', () => {
    write('package.json', {
      scripts: { build: 'oxnode build.ts', run: 'node --env-file=.env.local run.ts' },
      devDependencies: { '@oxc-node/cli': '^1.0.0', '@oxc-node/core': '^1.0.0' },
    });
    write('.env.local', 'NODE_OPTIONS=--import=@oxc-node/core/register\n');
    expect(migrateOxnodeToVpx(root).dependencyRemoved).toBe(false);
    expect(readJson('package.json').scripts).toEqual({
      build: 'vpx build.ts',
      run: 'node --env-file=.env.local run.ts',
    });
    expect(readJson('package.json')).toHaveProperty(
      ['devDependencies', '@oxc-node/core'],
      '^1.0.0',
    );
  });

  it.each([
    'node --env-file=config/node.env run.ts',
    'node --env-file config/runtime.conf run.ts',
    'node --env-file-if-exists=config/runtime.conf run.ts',
    'node --env-file-if-exists config/node.env run.ts',
    'node --env_file=config/node.env run.ts',
    'node --env_file_if_exists config/runtime.conf run.ts',
    'node --env-file="config/node options.env" run.ts',
    'node --env-file "config/node options.env" run.ts',
    'node --env-file=config/safe.conf --env-file=config/runtime.conf run.ts',
  ])('retains dependencies loaded through %s', (command) => {
    const devDependencies = { '@oxc-node/cli': '^1.0.0', '@oxc-node/core': '^1.0.0' };
    write('package.json', {
      scripts: { build: 'oxnode build.ts', run: command },
      devDependencies,
    });
    for (const file of ['config/node.env', 'config/runtime.conf', 'config/node options.env']) {
      write(file, 'NODE_OPTIONS=--import=@oxc-node/core/register\n');
    }
    write('config/safe.conf', 'NODE_ENV=production\n');

    expect(migrateOxnodeToVpx(root)).toEqual({ changed: true, dependencyRemoved: false });
    expect(readJson('package.json').scripts).toEqual({ build: 'vpx build.ts', run: command });
    expect(readJson('package.json').devDependencies).toEqual(devDependencies);
  });

  it.each(['--env-file', '--env-file-if-exists'])(
    'removes unused dependencies when %s names a readable file without a runner',
    (option) => {
      const command = `node ${option}=config/runtime.conf run.ts`;
      write('package.json', {
        scripts: { build: 'oxnode build.ts', run: command },
        devDependencies: { '@oxc-node/cli': '^1.0.0', '@oxc-node/core': '^1.0.0' },
      });
      write('config/runtime.conf', 'NODE_ENV=production\n');

      expect(migrateOxnodeToVpx(root)).toEqual({ changed: true, dependencyRemoved: true });
      expect(readJson('package.json').scripts).toEqual({ build: 'vpx build.ts', run: command });
      expect(readJson('package.json').devDependencies).toEqual({});
    },
  );

  it.each([
    'node --env-file=config/missing.env run.ts',
    'node --env-file-if-exists=config/missing.env run.ts',
    'node --env-file=$ENV_FILE run.ts',
    'node --env-file=%ENV_FILE% run.ts',
    'cd config && node --env-file=node.env run.ts',
    'custom-launcher node --env-file=config/safe.conf run.ts',
  ])('retains dependencies when the runtime env file cannot be checked in %s', (command) => {
    const devDependencies = { '@oxc-node/cli': '^1.0.0', '@oxc-node/core': '^1.0.0' };
    write('package.json', {
      scripts: { build: 'oxnode build.ts', run: command },
      devDependencies,
    });
    write('node.env', 'NODE_ENV=production\n');
    write('config/safe.conf', 'NODE_ENV=production\n');
    write('config/node.env', 'NODE_OPTIONS=--import=@oxc-node/core/register\n');

    expect(migrateOxnodeToVpx(root)).toEqual({ changed: true, dependencyRemoved: false });
    expect(readJson('package.json').scripts).toEqual({ build: 'vpx build.ts', run: command });
    expect(readJson('package.json').devDependencies).toEqual(devDependencies);
  });

  it('resolves a workspace env file relative to the package that runs Node.js', () => {
    const devDependencies = { '@oxc-node/cli': '^1.0.0', '@oxc-node/core': '^1.0.0' };
    write('package.json', { devDependencies });
    write('config/runtime.conf', 'NODE_ENV=production\n');
    write('packages/app/package.json', {
      scripts: {
        build: 'oxnode build.ts',
        run: 'node --env-file=config/runtime.conf run.ts',
      },
    });
    write('packages/app/config/runtime.conf', 'NODE_OPTIONS=--import=@oxc-node/core/register\n');

    expect(migrateOxnodeToVpx(root, [{ name: 'app', path: 'packages/app' }])).toEqual({
      changed: true,
      dependencyRemoved: false,
    });
    expect(readJson('packages/app/package.json').scripts).toEqual({
      build: 'vpx build.ts',
      run: 'node --env-file=config/runtime.conf run.ts',
    });
    expect(readJson('package.json').devDependencies).toEqual(devDependencies);
  });

  it('retains dependencies when tool settings load an env file from an unknown directory', () => {
    const devDependencies = { '@oxc-node/cli': '^1.0.0', '@oxc-node/core': '^1.0.0' };
    write('package.json', {
      scripts: { build: 'oxnode build.ts' },
      ava: { nodeArguments: ['--env-file=config/runtime.conf'] },
      devDependencies,
    });
    expect(migrateOxnodeToVpx(root)).toEqual({ changed: true, dependencyRemoved: false });
    expect(readJson('package.json').devDependencies).toEqual(devDependencies);
  });

  it('retains dependencies when a shell script loads an env file', () => {
    const devDependencies = { '@oxc-node/cli': '^1.0.0', '@oxc-node/core': '^1.0.0' };
    write('package.json', { scripts: { build: 'oxnode build.ts' }, devDependencies });
    write('scripts/run.sh', '#!/bin/sh\nnode --env-file=config/runtime.conf run.ts\n');
    expect(migrateOxnodeToVpx(root)).toEqual({ changed: true, dependencyRemoved: false });
    expect(readJson('package.json').devDependencies).toEqual(devDependencies);
  });

  it('detects a loader in a later env file after an unavailable optional input', () => {
    write('package.json', {
      scripts: {
        run: 'node --env-file-if-exists=missing.env --env-file=config/runtime.conf run.ts',
      },
    });
    write('config/runtime.conf', 'NODE_OPTIONS=--import=@oxc-node/core/register\n');
    expect(detectOxnodeProject(root)).toBe(true);
  });

  it.each(['--env-file', '--env-file-if-exists'])(
    'does not detect oxnode solely because %s names an unavailable file',
    (option) => {
      write('package.json', { scripts: { run: `node ${option}=config/missing.env run.ts` } });

      expect(detectOxnodeProject(root)).toBe(false);
    },
  );

  it.each([
    'node run.ts --env-file=config/runtime.conf',
    'node -- run.ts --env-file=config/runtime.conf',
  ])('does not treat application arguments as Node.js env-file options in %s', (command) => {
    write('package.json', {
      scripts: { build: 'oxnode build.ts', run: command },
      devDependencies: { '@oxc-node/cli': '^1.0.0', '@oxc-node/core': '^1.0.0' },
    });
    write('config/runtime.conf', 'NODE_OPTIONS=--import=@oxc-node/core/register\n');

    expect(migrateOxnodeToVpx(root)).toEqual({ changed: true, dependencyRemoved: true });
    expect(readJson('package.json').scripts).toEqual({ build: 'vpx build.ts', run: command });
    expect(readJson('package.json').devDependencies).toEqual({});
  });
});

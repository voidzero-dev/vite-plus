import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DotenvArgs } from '../../../binding/index.js';
import type { JsonObject } from '../../utils/json-value.ts';
import type { AddWorkspace } from '../varlock.ts';
import {
  addVarlockArgs,
  addVarlockCommand,
  addVarlockHint,
  buildVarlockInvocation,
  findPackageRoot,
  findVarlockPackage,
  formatCheckPassMessage,
  hasDotenvSchema,
  missingVarlockMessage,
  moveVarlockToDependencies,
  otherLoadPaths,
  parseLoadOutput,
  renderMaskedValues,
  schemaDirectory,
  schemaEntryFiles,
  supportedVarlockRange,
  unmatchedEnvWarning,
  varlockDependencyField,
  varlockLoadPaths,
  varlockRangeWarning,
  varlockVersionWarning,
  withVarlockDefaults,
} from '../varlock.ts';

function dotenvArgs(overrides: Partial<DotenvArgs> & Pick<DotenvArgs, 'command'>): DotenvArgs {
  return {
    format: 'env',
    reveal: false,
    targets: [],
    staged: false,
    includeIgnored: false,
    interactive: true,
    execCommand: [],
    keychainArgs: [],
    ...overrides,
  };
}

describe('buildVarlockInvocation', () => {
  it('maps init to varlock init, with --agent when prompts are off', () => {
    expect(buildVarlockInvocation(dotenvArgs({ command: 'init' }), false)).toEqual({
      argv: ['init'],
      output: 'inherit',
    });
    expect(
      buildVarlockInvocation(dotenvArgs({ command: 'init', interactive: false }), false),
    ).toEqual({
      argv: ['init', '--agent'],
      output: 'inherit',
    });
  });

  it('never lets varlock init prompt over an existing schema', () => {
    // Its prompts delete files that only the schema it writes would keep.
    expect(buildVarlockInvocation(dotenvArgs({ command: 'init' }), true)).toEqual({
      argv: ['init', '--agent'],
      output: 'inherit',
    });
  });

  it('validates with redacted JSON so check never prints values', () => {
    expect(
      buildVarlockInvocation(dotenvArgs({ command: 'check', env: 'production' }), false),
    ).toEqual({
      argv: ['load', '--format', 'json-full', '--compact', '--agent', '--env', 'production'],
      output: 'check',
    });
  });

  it('masks print output unless --reveal is passed', () => {
    for (const format of ['env', 'json', 'shell'] as const) {
      expect(buildVarlockInvocation(dotenvArgs({ command: 'print', format }), false)).toEqual({
        argv: ['load', '--format', 'json', '--agent'],
        output: 'masked',
      });
      expect(
        buildVarlockInvocation(dotenvArgs({ command: 'print', format, reveal: true }), false),
      ).toEqual({ argv: ['load', '--format', format], output: 'inherit' });
    }
  });

  it('explains one key, or lists every item through the pretty load output', () => {
    expect(
      buildVarlockInvocation(
        dotenvArgs({ command: 'explain', key: 'API_URL', env: 'test' }),
        false,
      ),
    ).toEqual({ argv: ['explain', 'API_URL', '--env', 'test'], output: 'inherit' });
    expect(buildVarlockInvocation(dotenvArgs({ command: 'explain' }), false)).toEqual({
      argv: ['load'],
      output: 'inherit',
    });
  });

  it('passes scan flags before the targets', () => {
    expect(
      buildVarlockInvocation(
        dotenvArgs({ command: 'scan', targets: ['dist'], staged: true, includeIgnored: true }),
        false,
      ),
    ).toEqual({ argv: ['scan', '--staged', '--include-ignored', 'dist'], output: 'inherit' });
  });

  it('maps exec to varlock run and keeps the command after --', () => {
    expect(
      buildVarlockInvocation(
        dotenvArgs({ command: 'exec', execCommand: ['node', '--inspect', 'a.ts'] }),
        false,
      ),
    ).toEqual({ argv: ['run', '--', 'node', '--inspect', 'a.ts'], output: 'inherit' });
  });

  it('maps encrypt and lock to the varlock commands with the terminal attached', () => {
    expect(buildVarlockInvocation(dotenvArgs({ command: 'encrypt' }), false)).toEqual({
      argv: ['encrypt'],
      output: 'inherit',
    });
    expect(
      buildVarlockInvocation(dotenvArgs({ command: 'encrypt', file: '.env.local' }), false),
    ).toEqual({
      argv: ['encrypt', '--file', '.env.local'],
      output: 'inherit',
    });
    expect(buildVarlockInvocation(dotenvArgs({ command: 'lock' }), false)).toEqual({
      argv: ['lock'],
      output: 'inherit',
    });
  });

  it('forwards keychain arguments to varlock keychain unchanged', () => {
    expect(
      buildVarlockInvocation(
        dotenvArgs({ command: 'keychain', keychainArgs: ['set', 'API_KEY', '--force'] }),
        false,
      ),
    ).toEqual({ argv: ['keychain', 'set', 'API_KEY', '--force'], output: 'inherit' });
  });
});

describe('renderMaskedValues', () => {
  const values = {
    API_URL: 'http://localhost:3000',
    API_PORT: 3000,
    DEBUG: false,
    GREETING: 'hello "world"',
    PRICE: '$5',
    QUOTE: "it's\nfine",
    STRIPE_SECRET_KEY: 'sk▒▒▒▒▒',
    EMPTY: null,
  };

  it('renders dotenv lines and quotes values that need it', () => {
    expect(renderMaskedValues(values, 'env')).toBe(
      [
        'API_URL=http://localhost:3000',
        'API_PORT=3000',
        'DEBUG=false',
        `GREETING='hello "world"'`,
        "PRICE='$5'",
        String.raw`QUOTE="it's\nfine"`,
        "STRIPE_SECRET_KEY='sk▒▒▒▒▒'",
        'EMPTY=',
        '',
      ].join('\n'),
    );
  });

  it('renders shell exports with single quotes', () => {
    expect(renderMaskedValues({ A: "it's", B: 'plain' }, 'shell')).toBe(
      "export A='it'\\''s'\nexport B=plain\n",
    );
  });

  it('renders JSON as is', () => {
    expect(renderMaskedValues({ A: 1 }, 'json')).toBe('{\n  "A": 1\n}\n');
  });

  it('prints nothing for an empty config', () => {
    expect(renderMaskedValues({}, 'env')).toBe('');
  });
});

describe('parseLoadOutput', () => {
  it('accepts a JSON object only', () => {
    expect(parseLoadOutput('{"A":"1"}')).toEqual({ A: '1' });
    expect(parseLoadOutput('[1]')).toBeUndefined();
    expect(parseLoadOutput('not json')).toBeUndefined();
  });

  it('skips lines that varlock prints before the JSON object', () => {
    expect(parseLoadOutput('warning: plugin is outdated\n{\n  "A": "1"\n}\n')).toEqual({ A: '1' });
  });

  it('skips lines that varlock prints after the JSON object', () => {
    expect(parseLoadOutput('{\n  "A": "1"\n}\nA new varlock version is available\n')).toEqual({
      A: '1',
    });
    expect(parseLoadOutput('note: cached\n{"A":"1"}\ndone\n')).toEqual({ A: '1' });
  });
});

const cwd = path.resolve('/project');

function graph(config: JsonObject): JsonObject {
  return { config };
}

describe('formatCheckPassMessage', () => {
  it('counts config items', () => {
    expect(formatCheckPassMessage(graph({ A: { value: 1 }, B: { isSensitive: false } }), cwd)).toBe(
      'Found no errors in 2 config items (1 has a value)',
    );
    expect(formatCheckPassMessage(graph({ A: { isSensitive: false } }), cwd)).toBe(
      'Found no errors in 1 config item (0 have a value)',
    );
    expect(formatCheckPassMessage(undefined, cwd)).toBe('Found no errors in the env config');
  });

  it('lists the loaded files in load order', () => {
    const sources = [
      { type: 'container', enabled: true },
      { type: 'overrides', path: '.env.production.local', enabled: true },
      { type: 'values', path: '.env.production', enabled: true },
      { type: 'values', path: '.env.staging', enabled: false },
      { type: 'values', path: '.env', enabled: true },
      { type: 'schema', path: '.env.schema', enabled: true },
    ];
    expect(formatCheckPassMessage({ config: { A: { value: 1 } }, sources }, cwd)).toBe(
      'Found no errors in 1 config item (1 has a value), loaded from .env.schema, .env, .env.production, .env.production.local',
    );
  });

  it('names the files relative to the working directory', () => {
    const sources = [
      { type: 'values', path: '.env', enabled: true },
      { type: 'schema', path: '.env.schema', enabled: true },
    ];
    const basePath = path.join(cwd, 'config');
    expect(formatCheckPassMessage({ config: {}, basePath, sources }, cwd)).toBe(
      `Found no errors in 0 config items (0 have a value), loaded from ${path.join('config', '.env.schema')}, ${path.join('config', '.env')}`,
    );
  });
});

describe('withVarlockDefaults', () => {
  it('turns telemetry off unless the user set the variable', () => {
    expect(withVarlockDefaults({ PATH: '/bin' })).toEqual({
      PATH: '/bin',
      VARLOCK_TELEMETRY_DISABLED: '1',
    });
    const env = { VARLOCK_TELEMETRY_DISABLED: '0' };
    expect(withVarlockDefaults(env)).toBe(env);
  });
});

describe('package lookups', () => {
  let dir: string;

  beforeEach(() => {
    // Module resolution returns real paths, and the macOS temp dir is a symlink.
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-')));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('detects .env.schema or a varlock.loadPath in package.json', () => {
    expect(hasDotenvSchema(dir)).toBe(false);
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ varlock: { loadPath: './env/' } }),
    );
    expect(hasDotenvSchema(dir)).toBe(true);
    fs.rmSync(path.join(dir, 'package.json'));
    fs.writeFileSync(path.join(dir, '.env.schema'), '# @defaultSensitive=false\n# ---\n');
    expect(hasDotenvSchema(dir)).toBe(true);
  });

  it('resolves varlock.loadPath from the project root', () => {
    expect(varlockLoadPaths(dir)).toBeUndefined();
    expect(schemaEntryFiles(dir)).toEqual([path.join(dir, '.env.schema')]);
    expect(schemaDirectory(dir)).toBe(dir);

    // A directory loads its .env.schema and env files; a file is an entry of its own.
    fs.mkdirSync(path.join(dir, 'env'));
    fs.writeFileSync(path.join(dir, 'shared.env'), '');
    const writeLoadPath = (loadPath: unknown) =>
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ varlock: { loadPath } }));

    writeLoadPath('./env/');
    expect(varlockLoadPaths(dir)).toEqual([path.join(dir, 'env')]);
    expect(otherLoadPaths(dir)).toEqual([path.join(dir, 'env')]);
    expect(schemaEntryFiles(dir)).toEqual([path.join(dir, 'env', '.env.schema')]);
    expect(schemaDirectory(dir)).toBe(path.join(dir, 'env'));

    writeLoadPath(['./env', './shared.env']);
    expect(schemaEntryFiles(dir)).toEqual([
      path.join(dir, 'env', '.env.schema'),
      path.join(dir, 'shared.env'),
    ]);
    expect(schemaDirectory(dir)).toBeUndefined();

    // varlock loads no `.env.[env]` files next to a file entry.
    writeLoadPath('./shared.env');
    expect(schemaDirectory(dir)).toBeUndefined();

    // An empty list loads the working directory, as no `loadPath` does.
    writeLoadPath([]);
    expect(varlockLoadPaths(dir)).toBeUndefined();
    expect(otherLoadPaths(dir)).toBeUndefined();
    expect(hasDotenvSchema(dir)).toBe(false);
    expect(schemaDirectory(dir)).toBe(dir);

    // `varlock init` writes the schema that these load.
    for (const loadPath of ['./', '.', './.env.schema', ['./.env.schema']]) {
      writeLoadPath(loadPath);
      expect(otherLoadPaths(dir)).toBeUndefined();
    }
    writeLoadPath(['./', './env/']);
    expect(otherLoadPaths(dir)).toEqual([dir, path.join(dir, 'env')]);
  });

  it('finds the package root by name', () => {
    const pkg = path.join(dir, 'node_modules', 'varlock');
    fs.mkdirSync(path.join(pkg, 'dist', 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"varlock"}');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app"}');

    expect(findPackageRoot(path.join(pkg, 'dist', 'runtime', 'env.cjs'), 'varlock')).toBe(pkg);
    expect(findPackageRoot(path.join(pkg, 'dist', 'runtime', 'env.cjs'), 'app')).toBe(dir);
    expect(findPackageRoot(path.join(dir, 'file.js'), 'missing')).toBeUndefined();
  });

  it("finds the project's varlock first", () => {
    const pkg = path.join(dir, 'node_modules', 'varlock');
    fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(pkg, 'package.json'),
      JSON.stringify({
        name: 'varlock',
        version: '1.99.0',
        bin: { varlock: './bin/cli.js' },
        exports: { './env': './dist/env.js' },
      }),
    );
    fs.writeFileSync(path.join(pkg, 'dist', 'env.js'), '');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app"}');

    expect(findVarlockPackage(dir)).toEqual({
      root: pkg,
      cli: path.join(pkg, 'bin', 'cli.js'),
      version: '1.99.0',
    });
  });

  it('reads the supported range from the vite-plus peer dependency', () => {
    expect(supportedVarlockRange()).toMatch(/^\^1\./);
  });
});

function loaded(...paths: Array<string>) {
  return {
    config: {},
    sources: paths.map((file) => ({ type: 'values', path: file, enabled: true })),
  };
}

describe('unmatchedEnvWarning', () => {
  it('warns when --env loaded no file of that environment', () => {
    expect(
      unmatchedEnvWarning(loaded('.env.schema', '.env.staging'), 'staging', cwd),
    ).toBeUndefined();
    expect(
      unmatchedEnvWarning(loaded('.env.schema', 'config/.env.staging.local'), 'staging', cwd),
    ).toBeUndefined();
    expect(unmatchedEnvWarning(loaded('.env.schema', '.env.staging'), 'stagign', cwd)).toBe(
      'varlock loaded no .env.stagign or .env.stagign.local file for `--env stagign`. Check the environment name.',
    );
    expect(unmatchedEnvWarning(undefined, 'staging', cwd)).toBeUndefined();
  });
});

describe('varlockRangeWarning', () => {
  it('warns about a range that allows versions outside the supported one', () => {
    const add = 'vp add -w varlock@^1.25.0';
    expect(varlockRangeWarning('^1.25.0', 'package.json', add, '^1.25.0')).toBeUndefined();
    expect(varlockRangeWarning('1.30.2', 'package.json', add, '^1.25.0')).toBeUndefined();
    expect(varlockRangeWarning('workspace:*', 'package.json', add, '^1.25.0')).toBeUndefined();
    expect(varlockRangeWarning('catalog:', 'package.json', add, '^1.25.0')).toBeUndefined();
    expect(varlockRangeWarning('^1.10.0', 'apps/web/package.json', add, '^1.25.0')).toBe(
      'varlock ^1.10.0 in apps/web/package.json allows versions that this version of Vite+ does not support (^1.25.0). Run `vp add -w varlock@^1.25.0`.',
    );
    expect(varlockRangeWarning('^2.0.0', 'package.json', add, '^1.25.0')).toBeDefined();
  });
});

describe('the command that adds varlock', () => {
  const dependency = `varlock@${supportedVarlockRange()}`;
  let dir: string;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-add-varlock-')));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(file: string, content: string): void {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }

  function workspace(
    packageManager: AddWorkspace['packageManager'],
    packageManagerVersion: string,
    workspacePatterns = ['apps/*'],
  ): AddWorkspace {
    return { rootDir: dir, packageManager, packageManagerVersion, workspacePatterns };
  }

  it('has -w at the root of a pnpm or Yarn 1 workspace, which refuses the dependency without it', () => {
    write('package.json', '{}\n');
    expect(addVarlockArgs(dir, workspace('pnpm', '10.34.10'))).toEqual(['add', '-w', dependency]);
    expect(addVarlockArgs(dir, workspace('pnpm', 'latest'))).toEqual(['add', '-w', dependency]);
    expect(addVarlockArgs(dir, workspace('yarn', '1.22.22'))).toEqual(['add', '-w', dependency]);
    // A directory of the root package without its own package.json.
    write('config/.env.schema', 'PORT=3000\n');
    expect(addVarlockArgs(path.join(dir, 'config'), workspace('pnpm', '10.34.10'))).toEqual([
      'add',
      '-w',
      dependency,
    ]);
  });

  it('has no flag where the package manager needs none or rejects it', () => {
    write('package.json', '{}\n');
    write('apps/web/package.json', '{}\n');
    const plain = ['add', dependency];
    // A workspace package.
    expect(addVarlockArgs(path.join(dir, 'apps/web'), workspace('pnpm', '10.34.10'))).toEqual(
      plain,
    );
    // A pnpm-workspace.yaml with settings only: pnpm fails with -w outside a workspace.
    expect(addVarlockArgs(dir, workspace('pnpm', '12.11.2', []))).toEqual(plain);
    // Yarn 2 and later reject the flag.
    expect(addVarlockArgs(dir, workspace('yarn', '4.9.2'))).toEqual(plain);
    expect(addVarlockArgs(dir, workspace('yarn', 'latest'))).toEqual(plain);
    expect(addVarlockArgs(dir, workspace('npm', '11.6.0'))).toEqual(plain);
    expect(addVarlockArgs(dir, workspace('bun', '1.3.0'))).toEqual(plain);
    expect(addVarlockArgs(dir, workspace(undefined, 'latest'))).toEqual(plain);
    expect(addVarlockArgs(dir)).toEqual(plain);
  });

  it('gives the exact command to code that detected the workspace', async () => {
    write('package.json', '{}\n');
    write('apps/web/package.json', '{}\n');
    const pnpm = workspace('pnpm', '10.34.10');
    const web = path.join(dir, 'apps/web');

    expect(addVarlockCommand(dir, pnpm)).toBe(`vp add -w ${dependency}`);
    expect(addVarlockCommand(web, pnpm)).toBe(`vp add ${dependency}`);
    expect(addVarlockCommand(dir)).toBe(`vp add ${dependency}`);
    const exact = vi.fn<() => Promise<string>>(() => Promise.resolve(addVarlockCommand(dir, pnpm)));
    expect(await varlockVersionWarning('1.24.0', exact, '^1.25.0')).toBe(
      `varlock 1.24.0 is installed, but this version of Vite+ supports varlock ^1.25.0. Run \`vp add -w ${dependency}\`.`,
    );
    // The detection runs only for a warning.
    exact.mockClear();
    expect(await varlockVersionWarning('1.25.0', exact, '^1.25.0')).toBeUndefined();
    expect(exact).not.toHaveBeenCalled();
  });

  it('names the case that needs -w in the messages of the Vite plugins', async () => {
    // The plugins cannot detect the workspace: its code needs the NAPI binding.
    const hint = `\`vp add ${dependency}\` (add \`-w\` at the root of a pnpm or Yarn 1 workspace)`;
    expect(addVarlockHint()).toBe(hint);
    expect(missingVarlockMessage(dir)).toBe(
      `${dir} has .env.schema, but varlock is not installed. Add it to the project with ${hint}.`,
    );
    expect(await varlockVersionWarning('1.24.0', undefined, '^1.25.0')).toBe(
      `varlock 1.24.0 is installed, but this version of Vite+ supports varlock ^1.25.0. Run ${hint}.`,
    );
  });
});

describe('varlockVersionWarning', () => {
  it('warns only outside the supported range', async () => {
    expect(await varlockVersionWarning('1.25.0', undefined, '^1.25.0')).toBeUndefined();
    expect(await varlockVersionWarning('1.30.2', undefined, '^1.25.0')).toBeUndefined();
    expect(await varlockVersionWarning('unknown', undefined, '^1.25.0')).toBeUndefined();
    expect(await varlockVersionWarning('1.24.0', undefined, '^1.25.0')).toMatch(
      /^varlock 1\.24\.0 is installed, but this version of Vite\+ supports varlock \^1\.25\.0\./,
    );
    expect(await varlockVersionWarning('2.0.0', undefined, '^1.25.0')).toContain('varlock 2.0.0');
  });
});

describe('varlock dependency field', () => {
  it('finds the field that lists varlock, dependencies first', () => {
    expect(varlockDependencyField({ name: 'app' })).toBeUndefined();
    expect(varlockDependencyField({ devDependencies: { varlock: '^1.25.0' } })).toBe(
      'devDependencies',
    );
    expect(
      varlockDependencyField({
        dependencies: { varlock: '^1.25.0' },
        devDependencies: { varlock: '^1.25.0' },
      }),
    ).toBe('dependencies');
  });

  it('moves varlock to dependencies with its range, and keeps the key order', () => {
    const moved = moveVarlockToDependencies(
      {
        name: 'app',
        dependencies: { zod: '^4.0.0', react: '^19.0.0' },
        devDependencies: { varlock: '~1.25.0', vite: '^8.0.0' },
      },
      'devDependencies',
    );
    expect(moved).toEqual({
      name: 'app',
      dependencies: { react: '^19.0.0', varlock: '~1.25.0', zod: '^4.0.0' },
      devDependencies: { vite: '^8.0.0' },
    });
    expect(Object.keys(moved)).toEqual(['name', 'dependencies', 'devDependencies']);
  });

  it('puts a new dependencies field where the emptied field was', () => {
    const moved = moveVarlockToDependencies(
      { name: 'app', devDependencies: { varlock: '^1.25.0' }, scripts: {} },
      'devDependencies',
    );
    expect(Object.keys(moved)).toEqual(['name', 'dependencies', 'scripts']);
    expect(moved.dependencies).toEqual({ varlock: '^1.25.0' });
  });
});

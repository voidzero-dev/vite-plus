import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type { ResolveFnOutput } from 'node:module';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { satisfies } from 'verkit';
import { afterEach, assert, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ResolveFilename } from '../../../../oxc-node/packages/core/cjs-resolve.mjs';
import type { CommonJsHandlers } from '../../../../oxc-node/packages/core/loader.mjs';
import {
  hideCjsHandler,
  isCompiledToCommonJs,
  runsCommonJsSource,
  runWithCommonJsLoader,
  withRequireAsyncModuleCode,
} from '../../../../oxc-node/packages/core/loader.mjs';
import { oxcNode } from '../../binding/index.js';
import { canRegisterSyncHooks, hooksThreadLoadsSync } from '../script-hooks-support.ts';
import {
  createGlobMatcher,
  createHelperResolver,
  HELPER_MODULE_NAME,
  isSupportedNodeVersion,
  loaderOptions,
  loadOxcNode,
  rejectLostFieldName,
  resolveHelperImport,
  runtimeHelperSpecifier,
  SUPPORTED_NODE_RANGE,
  unsupportedNodeHint,
} from '../script-hooks.ts';
import {
  canExecDirectly,
  checkExplicitProgram,
  commandName,
  detectScript,
  hasVersionSpec,
  NODE_OPTIONS_WITH_VALUE,
  NODE_OPTIONS_WITHOUT_ENTRY,
  packageInvocation,
  parseVpxArgs,
  SCRIPT_EXTENSIONS,
  ScriptError,
  WATCH_OPTIONS_WITH_VALUE,
} from '../vpx-script.ts';

const dirs: Array<string> = [];

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'vpx-script-'));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface DetectionCase {
  name: string;
  files?: Record<string, string>;
  args: Array<string>;
  expect:
    | 'package'
    | { error: string }
    | { script: Array<string>; tsconfig?: string; watch?: true };
}

const detectionTable: {
  scriptExtensions: Array<string>;
  nodeOptionsWithValue: Array<string>;
  nodeOptionsWithoutEntry: Array<string>;
  watchOptionsWithValue: Array<string>;
  packageSpecs: Array<{ spec: string; versioned: boolean; command: string }>;
  explicitPrograms: Array<{
    name: string;
    files?: Record<string, string>;
    executable?: Array<string>;
    token: string;
    unixOnly?: boolean;
    expect: 'ok' | { error: string; note?: string };
  }>;
  cases: Array<DetectionCase>;
} = JSON.parse(
  readFileSync(
    path.join(
      import.meta.dirname,
      '../../../../crates/vp_global_cli/src/commands/vpx_script_cases.json',
    ),
    'utf8',
  ),
);

describe('detectScript', () => {
  // The global CLI runs the same cases (`vpx_script.rs`), so both decide the same way.
  it.each(detectionTable.cases)('$name', ({ files = {}, args, expect: expected }) => {
    const cwd = project(files);
    const fill = (values: Array<string>) => values.map((value) => value.replaceAll('{cwd}', cwd));
    const detect = () => {
      const result = detectScript(fill(args), cwd);
      return (
        result && {
          nodeArgs: result.nodeArgs,
          tsconfig: result.tsconfig,
          watch: result.watch ?? false,
        }
      );
    };
    const outcome = () => {
      try {
        return detect();
      } catch (error) {
        return error;
      }
    };
    expect(outcome()).toEqual(
      expected === 'package'
        ? undefined
        : 'error' in expected
          ? new ScriptError(expected.error)
          : {
              nodeArgs: fill(expected.script),
              tsconfig: expected.tsconfig,
              watch: expected.watch ?? false,
            },
    );
  });

  it('accepts more script arguments than fit on the stack', () => {
    const cwd = project({ 'a.ts': '' });
    const args = Array.from({ length: 200_000 }, (_, index) => String(index));
    const nodeArgs = ['--no-warnings', './a.ts', ...args];
    // A plain comparison: `toEqual` takes seconds for such an array.
    expect(detectScript(nodeArgs, cwd)?.nodeArgs.join() === nodeArgs.join()).toBe(true);
  });

  it('declares the lists the global CLI declares', () => {
    // vpx_script_cases.json holds the lists; vpx_script.rs checks its own against it too.
    expect(SCRIPT_EXTENSIONS).toEqual(detectionTable.scriptExtensions);
    expect([...NODE_OPTIONS_WITH_VALUE]).toEqual(detectionTable.nodeOptionsWithValue);
    expect([...NODE_OPTIONS_WITHOUT_ENTRY]).toEqual(detectionTable.nodeOptionsWithoutEntry);
    expect([...WATCH_OPTIONS_WITH_VALUE]).toEqual(detectionTable.watchOptionsWithValue);
  });
});

describe('parseVpxArgs', () => {
  it('stops at the first positional or unknown option', () => {
    expect(parseVpxArgs(['--tsconfig=t.json', '-s', '--watch', './a.ts'])).toEqual({
      flags: {
        packages: [],
        shellMode: false,
        silent: true,
        yes: false,
        help: false,
        version: false,
        tsconfig: 't.json',
      },
      positional: ['--watch', './a.ts'],
    });
    expect(parseVpxArgs(['-p', 'cowsay', '-c', 'echo hi | cowsay']).flags).toMatchObject({
      packages: ['cowsay'],
      shellMode: true,
    });
    expect(parseVpxArgs(['-v']).flags.version).toBe(true);
    expect(parseVpxArgs(['-y', 'cowsay']).flags.yes).toBe(true);
    expect(parseVpxArgs(['cowsay', '--yes']).flags.yes).toBe(false);
    expect(parseVpxArgs(['--tsconfig'])).toMatchObject({ positional: ['--tsconfig'] });
    expect(parseVpxArgs(['--tsconfig']).flags.tsconfig).toBeUndefined();
    expect(parseVpxArgs(['./a.ts', '--version'])).toMatchObject({
      flags: { version: false },
      positional: ['./a.ts', '--version'],
    });
  });
});

function runPackage(args: Array<string>, cwd: string) {
  const { flags, positional } = parseVpxArgs(args);
  const [first, ...rest] = positional;
  if (first === undefined) {
    throw new Error('Expected a package argument');
  }
  return packageInvocation(flags, [first, ...rest], cwd);
}

describe('checkExplicitProgram', () => {
  // The global CLI runs the same cases (`vpx_script.rs`).
  it.each(detectionTable.explicitPrograms)(
    '$name',
    ({ files = {}, executable = [], token, unixOnly, expect: expected }) => {
      if (unixOnly && process.platform === 'win32') {
        return;
      }
      const cwd = project(files);
      for (const file of executable) {
        chmodSync(path.join(cwd, file), 0o755);
      }
      expect(checkExplicitProgram(token, cwd)).toEqual(expected === 'ok' ? undefined : expected);
    },
  );
});

describe.skipIf(process.platform === 'win32')('canExecDirectly', () => {
  it('runs a native binary or a script with a native interpreter without the shell', () => {
    const dir = project({
      'sh.sh': '#!/bin/sh\nexit 0\n',
      'env.js': '#!/usr/bin/env node\n',
      'spaced.sh': '#! /bin/sh -e\n',
      'plain.js': 'console.log(1);\n',
      'missing.sh': '#!/missing/interpreter\n',
      'relative.sh': '#!sh\n',
      'crlf.sh': '#!/bin/sh\r\nexit 0\r\n',
      'mode.sh': '#!/bin/sh\n',
    });
    writeFileSync(path.join(dir, 'nested.sh'), `#!${path.join(dir, 'sh.sh')}\n`);
    const file = (name: string) => path.join(dir, name);
    // Every file but `mode.sh` has the execute bit.
    for (const name of [
      'sh.sh',
      'env.js',
      'spaced.sh',
      'plain.js',
      'missing.sh',
      'relative.sh',
      'crlf.sh',
      'nested.sh',
    ]) {
      chmodSync(file(name), 0o755);
    }

    expect(canExecDirectly(process.execPath)).toBe(true);
    expect(['sh.sh', 'env.js', 'spaced.sh'].filter((name) => canExecDirectly(file(name)))).toEqual([
      'sh.sh',
      'env.js',
      'spaced.sh',
    ]);
    // The shell reports these, as a terminal does: no `#!` line, an interpreter that does
    // not exist, is relative, keeps the `\r` the kernel reads, or is itself a script,
    // and a file without the execute bit.
    const viaShell = ['plain.js', 'missing.sh', 'relative.sh', 'crlf.sh', 'nested.sh', 'mode.sh'];
    expect(viaShell.filter((name) => canExecDirectly(file(name)))).toEqual([]);
  });
});

describe('packageInvocation', () => {
  const bin =
    process.platform === 'win32' ? 'node_modules/.bin/eslint.cmd' : 'node_modules/.bin/eslint';

  it.each(detectionTable.packageSpecs)(
    'parses $spec the way the global CLI does',
    ({ spec, versioned, command }) => {
      expect(hasVersionSpec(spec)).toBe(versioned);
      expect(commandName(spec)).toBe(command);
    },
  );

  it('runs the nearest binary in node_modules/.bin, from a parent directory too', () => {
    const dir = project({ [bin]: '', 'packages/app/src/.keep': '', [`packages/lib/${bin}`]: '' });
    chmodSync(path.join(dir, bin), 0o755);
    chmodSync(path.join(dir, 'packages/lib', bin), 0o755);
    expect(runPackage(['eslint', '.'], path.join(dir, 'packages/app/src'))).toEqual({
      command: 'run',
      file: path.join(dir, bin),
      args: ['.'],
    });
    // `packages/lib` has no package.json, so `vp exec eslint` would not search it.
    expect(runPackage(['eslint'], path.join(dir, 'packages/lib'))).toEqual({
      command: 'run',
      file: path.join(dir, 'packages/lib', bin),
      args: [],
    });
  });

  it.skipIf(process.platform === 'win32')(
    'reports an installed binary that is not executable',
    () => {
      expect(runPackage(['eslint'], project({ [bin]: '' }))).toEqual({
        error: `'${bin}' is not executable`,
        note: `Reinstall dependencies with \`vp install\`, or make it executable with \`chmod +x ${bin}\`.`,
      });
    },
  );

  it('reports a binary that is not installed instead of downloading it', () => {
    expect(runPackage(['eslint', '.'], project({}))).toEqual({
      error: "'eslint' is not installed in node_modules",
      note: 'Add it to devDependencies, or run `vp dlx eslint` to download and run it.',
    });
  });

  it('downloads a package with --yes only if it is not installed', () => {
    expect(runPackage(['--yes', '-s', 'eslint', '.'], project({}))).toEqual({
      command: 'dlx',
      args: ['--silent', 'eslint', '.'],
    });
    const dir = project({ [bin]: '' });
    chmodSync(path.join(dir, bin), 0o755);
    expect(runPackage(['-y', 'eslint', '.'], dir)).toEqual({
      command: 'run',
      file: path.join(dir, bin),
      args: ['.'],
    });
  });

  it('downloads a versioned package, and anything with --package or --shell-mode', () => {
    const dir = project({ [bin]: '' });
    expect(runPackage(['eslint@9', '.'], dir)).toEqual({ command: 'dlx', args: ['eslint@9', '.'] });
    expect(runPackage(['-s', '-p', 'cowsay', '-c', 'echo hi | cowsay'], dir)).toEqual({
      command: 'dlx',
      args: ['--package', 'cowsay', '--shell-mode', '--silent', 'echo hi | cowsay'],
    });
  });

  it('runs an existing executable file and hands a local package directory to dlx', () => {
    const dir = project({ 'deploy.sh': '', 'tools/package.json': '{}' });
    chmodSync(path.join(dir, 'deploy.sh'), 0o755);
    expect(runPackage(['./deploy.sh', 'x'], dir)).toEqual({
      command: 'run',
      file: path.join(dir, 'deploy.sh'),
      args: ['x'],
    });
    expect(runPackage(['./tools'], dir)).toEqual({ command: 'dlx', args: ['./tools'] });
  });

  it('does not take an `@` in an explicit path for a version', () => {
    const dir = project({ '@scope/deploy.sh': '', 'tools@2/package.json': '{}' });
    chmodSync(path.join(dir, '@scope/deploy.sh'), 0o755);
    expect(runPackage(['./@scope/deploy.sh', 'x'], dir)).toEqual({
      command: 'run',
      file: path.join(dir, '@scope/deploy.sh'),
      args: ['x'],
    });
    expect(runPackage(['./tools@2'], dir)).toEqual({ command: 'dlx', args: ['./tools@2'] });
  });
});

describe('script hooks', () => {
  it('keeps the supported Node.js range in sync with engines.node', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(import.meta.dirname, '../../package.json'), 'utf8'),
    );
    expect(SUPPORTED_NODE_RANGE).toBe(pkg.engines.node);
    // The startup check is hand-written to keep a range parser out of the preload.
    for (const major of [20, 21, 22, 23, 24, 25, 26, 27]) {
      for (const minor of [0, 10, 11, 17, 18, 19, 22, 23]) {
        const version = `${major}.${minor}.0`;
        expect(isSupportedNodeVersion(version), version).toBe(satisfies(version, pkg.engines.node));
      }
    }
  });

  it('suggests `vp env install` only for a Node.js that `vp env` manages', () => {
    for (const [version, install] of [
      ['22.15.1', '22'],
      ['24.3.0', '24'],
      ['20.20.2', '22'],
      ['25.9.0', '26'],
    ] as const) {
      const execPath = `/home/me/.vite-plus/js_runtime/node/${version}/bin/node`;
      expect(unsupportedNodeHint(version, execPath)).toContain(`\`vp env install ${install}\``);
    }
    const windows = String.raw`C:\vp\js_runtime\node\22.15.1\node.exe`;
    expect(unsupportedNodeHint('22.15.1', windows)).toContain('`vp env install 22`');
    expect(unsupportedNodeHint('22.15.1', '/usr/bin/node')).toBe('');
  });

  it('uses in-thread hooks where registerHooks() has the fixes the hooks need', () => {
    expect(canRegisterSyncHooks('22.18.0')).toBe(false);
    expect(canRegisterSyncHooks('22.22.2')).toBe(false);
    expect(canRegisterSyncHooks('22.22.3')).toBe(true);
    expect(canRegisterSyncHooks('22.23.0')).toBe(true);
    expect(canRegisterSyncHooks('24.11.0')).toBe(false);
    expect(canRegisterSyncHooks('24.11.1')).toBe(true);
    expect(canRegisterSyncHooks('24.12.0')).toBe(true);
    expect(canRegisterSyncHooks('26.0.0')).toBe(true);
  });

  // Each start of a script pays for what this entry loads.
  it.runIf(canRegisterSyncHooks(process.versions.node))(
    'loads no hooks in the `--import` entry where the in-thread hooks work',
    () => {
      const entry = new URL('../script-register.ts', import.meta.url).href;
      const { stdout, stderr } = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `import { registerHooks } from 'node:module';
          const urls = [];
          registerHooks({ load: (url, context, next) => (urls.push(url), next(url, context)) });
          await import(${JSON.stringify(entry)});
          console.log(JSON.stringify(urls));`,
        ],
        { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } },
      );
      expect(stdout, stderr).not.toBe('');
      expect(JSON.parse(stdout)).toEqual([
        entry,
        new URL('../script-hooks-support.ts', import.meta.url).href,
      ]);
    },
  );

  it('knows which releases load without a promise on the thread of module.register()', () => {
    expect(hooksThreadLoadsSync('22.24.0')).toBe(false);
    expect(hooksThreadLoadsSync('24.11.1')).toBe(false);
    expect(hooksThreadLoadsSync('24.12.0')).toBe(true);
    expect(hooksThreadLoadsSync('26.0.0')).toBe(true);
  });

  it('knows which releases run the CommonJS source of a load hook', () => {
    expect(runsCommonJsSource('22.24.0')).toBe(false);
    expect(runsCommonJsSource('24.17.0')).toBe(false);
    expect(runsCommonJsSource('24.18.0')).toBe(true);
    expect(runsCommonJsSource('26.1.0')).toBe(false);
    expect(runsCommonJsSource('26.2.0')).toBe(true);
  });

  it('asks Node.js for a file that oxc-node found only when another hook can see it', () => {
    const root = project({ 'package.json': '{ "type": "module" }', 'value.ts': 'export {};\n' });
    // The temporary directory can be behind a symbolic link.
    const found = { url: expect.stringMatching(/\/vpx-script-[^/]+\/value\.ts$/) };
    const context = {
      conditions: ['node', 'import'],
      importAttributes: {},
      parentURL: pathToFileURL(path.join(root, 'main.ts')).href,
    };
    for (const [name, calls] of [
      ['createResolve', 1],
      ['createLastResolve', 0],
    ] as const) {
      const nextResolve = vi.fn<(specifier: string) => { url: string }>((specifier) => ({
        url: specifier,
      }));
      expect(loadOxcNode()[name]('./value', context, nextResolve)).toMatchObject(found);
      expect(nextResolve).toHaveBeenCalledTimes(calls);
    }
  });

  it('finds the file of a `require()` in TypeScript by path', () => {
    // The temporary directory can be behind a symbolic link, or have a short name on Windows.
    const root = realpathSync.native(project({ 'package.json': '{}', 'value.ts': 'export {};\n' }));
    const resolve = (specifier: string) =>
      loadOxcNode().resolveForRequire(root, path.join(root, 'main.ts'), specifier, [
        'node',
        'require',
      ]);
    expect(resolve('./value.js')).toBe(path.join(root, 'value.ts'));
    expect(resolve('./missing')).toBeNull();
    expect(resolve('node:fs')).toBeNull();
  });

  it('does not find the file of a `require()` that is gone since the last lookup', () => {
    const root = realpathSync.native(project({ 'package.json': '{}', 'value.ts': 'export {};\n' }));
    const find = () =>
      loadOxcNode().findForRequire(root, path.join(root, 'main.ts'), './value', [
        'node',
        'require',
      ]);
    expect(find()).toBe(path.join(root, 'value.ts'));
    rmSync(path.join(root, 'value.ts'));
    expect(find()).toBeNull();
  });

  it('compiles a file that the binding reads to the code of the other functions', () => {
    const root = realpathSync.native(
      project({
        'package.json': '{ "type": "module" }',
        'module.ts': 'export const text: string = "é";\n',
        'required.cts': 'module.exports = "é" as string;\n',
        'quoted.ts':
          "const column: any = () => {};\nexport class User { @column 'first-name' = 1; }\n",
        'quoted.cts':
          "const column: any = () => {};\nmodule.exports = class { @column 'first-name' = 1; };\n",
      }),
    );
    const file = (name: string) => path.join(root, name);
    const url = (name: string) => pathToFileURL(file(name)).href;
    const { binding } = loaderOptions();
    assert(binding.loadModule);
    const { source } = binding.load(
      url('module.ts'),
      { format: 'module', importAttributes: {}, conditions: [] },
      () => ({ format: 'module', source: readFileSync(file('module.ts')) }),
      HELPER_MODULE_NAME,
    );
    expect(binding.loadModule(url('module.ts'), HELPER_MODULE_NAME)).toBe(String(source));
    expect(binding.loadModule(url('missing.ts'), HELPER_MODULE_NAME)).toBeNull();

    const transformer = new binding.OxcTransformer(root, HELPER_MODULE_NAME);
    const { code } = transformer.transformForRequire(
      file('required.cts'),
      readFileSync(file('required.cts'), 'utf8'),
    );
    const required = transformer.loadForRequire?.(file('required.cts'));
    expect(required?.split('\n//# sourceMappingURL=')[0]).toBe(code);
    expect(transformer.loadForRequire?.(file('missing.cts'))).toBeNull();

    // These do not go through `load` and `transformForRequire`, which have the same check.
    const { loadModule } = binding;
    expect(() => loadModule(url('quoted.ts'), HELPER_MODULE_NAME)).toThrow('with a quoted name');
    expect(() => transformer.loadForRequire?.(file('quoted.cts'))).toThrow('with a quoted name');
  });

  it('maps oxc-node runtime helpers to @oxc-project/runtime', () => {
    expect(runtimeHelperSpecifier(`${HELPER_MODULE_NAME}/helpers/defineProperty`)).toBe(
      '@oxc-project/runtime/helpers/defineProperty',
    );
    // Helper imports another oxc-node copy emitted keep their own resolution.
    expect(runtimeHelperSpecifier('@oxc-node/core/helpers/defineProperty')).toBeUndefined();
    expect(runtimeHelperSpecifier(HELPER_MODULE_NAME)).toBeUndefined();
    expect(runtimeHelperSpecifier('./helpers/defineProperty')).toBeUndefined();
  });

  it('keeps `using` native where Node.js runs it, which the binding detects when it loads', () => {
    // `detect_runtime_syntax` runs from the binding's `module_exports` hook; without it,
    // `using` would be lowered to a helper on every version.
    const transformer = new oxcNode.OxcTransformer(process.cwd(), HELPER_MODULE_NAME);
    const { code } = transformer.transformForRequire(
      path.join(tmpdir(), 'using.ts'),
      '{ using x = { [Symbol.dispose]() {} }; }',
    );
    const major = Number(process.versions.node.split('.')[0]);
    expect(code.includes(`${HELPER_MODULE_NAME}/helpers/usingCtx`)).toBe(major < 24);
  });

  it('resolves helper requires from this package and leaves other requests alone', () => {
    // @ts-expect-error Node.js has `_resolveFilename` at runtime, but its declarations omit it.
    const { _resolveFilename: resolveFilename }: { _resolveFilename: ResolveFilename } = Module;
    const resolveHelper = createHelperResolver(resolveFilename);
    const resolve = (request: string) =>
      resolveHelper(request, { filename: '/project/main.cts', paths: [] }, false);
    const helper = resolve(`${HELPER_MODULE_NAME}/helpers/defineProperty`);
    expect(helper).toMatch(/@oxc-project[\\/]runtime[\\/]/);
    expect(path.isAbsolute(helper ?? '')).toBe(true);
    expect(resolve('./local')).toBeUndefined();
    expect(resolve('@oxc-node/core/helpers/defineProperty')).toBeUndefined();
  });

  it('looks up a required helper once, and again after a failed lookup', () => {
    const resolveFilename = vi
      .fn<ResolveFilename>()
      .mockImplementationOnce(() => {
        throw new Error('not found');
      })
      .mockImplementation((request) => `/runtime/${request}`);
    const resolveHelper = createHelperResolver(resolveFilename);
    const resolve = (name: string, filename: string) =>
      resolveHelper(`${HELPER_MODULE_NAME}/helpers/${name}`, { filename, paths: [] }, false);

    expect(() => resolve('decorate', '/project/a.cts')).toThrow('not found');
    const file = '/runtime/@oxc-project/runtime/helpers/decorate';
    expect(resolve('decorate', '/project/a.cts')).toBe(file);
    expect(resolve('decorate', '/project/b/c.cts')).toBe(file);
    expect(resolveFilename).toHaveBeenCalledTimes(2);
    expect(resolve('decorateParam', '/project/a.cts')).toBe(`${file}Param`);
    expect(resolveFilename).toHaveBeenCalledTimes(3);
  });

  // The two hook paths: `module.registerHooks()` calls the hook in the thread of the script, and
  // `module.register()` calls it with a `nextResolve` that returns a promise.
  type Resolved = ResolveFnOutput | Promise<ResolveFnOutput>;
  it.each<[string, (result: () => ResolveFnOutput) => Resolved]>([
    ['in-thread', (result) => result()],
    ['off-thread', async (result) => result()],
  ])('looks up an imported helper once with %s hooks', async (mode, settle) => {
    let error: Error | undefined = new Error('not found');
    const nextResolve = vi.fn<(specifier: string, context?: unknown) => Resolved>((specifier) =>
      settle(() => {
        if (error) {
          throw error;
        }
        return { url: `file:///runtime/${specifier}`, format: 'commonjs' };
      }),
    );
    // The loader keeps the results for the whole thread, so each case has its own helper.
    const helper = `helpers/${mode}`;
    const resolve = async (parentURL: string) => {
      const result = await resolveHelperImport(
        `${HELPER_MODULE_NAME}/${helper}`,
        { conditions: [], importAttributes: {}, parentURL },
        nextResolve,
      );
      assert(result);
      return result;
    };

    // A failed lookup is not kept.
    await expect(resolve('file:///project/a.ts')).rejects.toThrow('not found');
    error = undefined;
    const url = `file:///runtime/@oxc-project/runtime/${helper}`;
    const first = await resolve('file:///project/a.ts');
    expect(first).toEqual({ url, format: 'commonjs' });
    expect(nextResolve).toHaveBeenCalledTimes(2);

    // A hook of the user can change what it gets.
    first.url += '?changed';
    const second = await resolve('file:///project/b.ts');
    // Without `nextResolve`, Node.js needs `shortCircuit`.
    expect(second).toEqual({ url, format: 'commonjs', shortCircuit: true });
    second.url += '?changed';
    expect((await resolve('file:///project/c.ts')).url).toBe(url);
    expect(nextResolve).toHaveBeenCalledTimes(2);
  });

  it('rejects a decorated field whose name the transform loses', () => {
    const transformer = new oxcNode.OxcTransformer(process.cwd(), HELPER_MODULE_NAME);
    const compile = (element: string) =>
      transformer.transformForRequire(
        '/project/user.ts',
        `const column: any = () => {}; const key = 'id'; class User { ${element} }`,
      ).code;
    const file = 'file:///project/user.ts';

    for (const field of ["@column 'first-name' = 1;", '@column "name";', "@column 'null' = 1;"]) {
      expect(() => rejectLostFieldName(file, compile(field))).toThrow(
        "Failed to transform file:///project/user.ts: vpx does not support a standard decorator on an instance field with a quoted name, such as `@column 'first-name'`. Write the name in brackets: `@column ['first-name']`.",
      );
    }
    for (const element of [
      "@column ['first-name'] = 1;",
      '@column name = 1;',
      '@column null = 1;',
      '@column [null] = 1;',
      '@column [key] = 1;',
      '@column 1 = 1;',
      '@column #name = 1;',
      "@column static 'first-name' = 1;",
      "@column accessor 'first-name' = 1;",
      "@column 'first-name'() {}",
      "'first-name' = 1;",
    ]) {
      expect(() => rejectLostFieldName(file, compile(element))).not.toThrow();
    }
    // An ES module compiled to CommonJS calls the helper under another name.
    expect(() =>
      rejectLostFieldName(
        file,
        `const a = await __vite_ssr_import__("${HELPER_MODULE_NAME}/helpers/decorateElement"); (0, a.default)(_init2, 5, null, _member_dec, User);`,
      ),
    ).toThrow('Failed to transform');
    // Text in a file without decorators is not a match.
    expect(() =>
      rejectLostFieldName(file, "const text = '_decorateElement(_init, 5, null, a, b)';"),
    ).not.toThrow();
  });

  it('hides the `.cjs` handler of the loader from Node.js only', () => {
    // @ts-expect-error Node.js has these internals at runtime, but its declarations omit them.
    const CommonJsModule: CommonJsHandlers = Module;
    const { _extensions: extensions } = CommonJsModule;
    const dir = project({
      'a.cjs': "module.exports = 'a';\n",
      'b.cjs': "module.exports = 'b';\n",
      'c.cjs': "module.exports = 'c';\n",
    });
    const require = createRequire(path.join(dir, 'main.js'));
    const handler = vi.fn<() => void>();
    extensions['.cjs'] = handler;
    try {
      const keys = Object.keys(extensions);
      hideCjsHandler(CommonJsModule, undefined);
      // tsconfig-paths and require-dir find files with the keys, and proxyquire calls each value.
      expect(Object.keys(extensions)).toEqual(keys);
      expect(extensions['.cjs']).toBe(handler);
      // Node.js finds the file by the key, and loads it with the handler for `.js`.
      expect(require('./a')).toBe('a');
      expect(handler).not.toHaveBeenCalled();

      // Node.js calls the handler that a tool adds later, until the tool puts the first one back.
      extensions['.cjs'] = (module) => {
        module.exports = 'handled';
      };
      expect(require('./b')).toBe('handled');
      extensions['.cjs'] = handler;
      expect(require('./c')).toBe('c');
      expect(handler).not.toHaveBeenCalled();
    } finally {
      delete extensions['.cjs'];
    }
  });

  it('hides the `.cjs` handler of a second copy of the loader, but not one of another tool', () => {
    const extensions: CommonJsHandlers['_extensions'] = { '.cjs': vi.fn<() => void>() };
    hideCjsHandler({ _extensions: extensions }, undefined);
    // The second copy wraps the handler of the first one.
    const earlier = extensions['.cjs'];
    const second = vi.fn<() => void>();
    extensions['.cjs'] = second;
    hideCjsHandler({ _extensions: extensions }, earlier);
    expect(extensions['.cjs']).toBe(second);
    // The mark that oxc-node's `register.mjs` reads and sets too.
    const mark = Symbol.for('@oxc-node/core:cjsHandler');
    expect(Object.getOwnPropertySymbols(second)).toContain(mark);

    const wrapped = vi.fn<() => void>();
    const others: CommonJsHandlers['_extensions'] = { '.cjs': wrapped };
    hideCjsHandler({ _extensions: others }, vi.fn<() => void>());
    expect(Object.getOwnPropertyDescriptor(others, '.cjs')).toHaveProperty('value', wrapped);
  });

  // 22.18 to 22.22.2 keep ES modules, and 24.11.0 has `withLoader()` in the off-thread hooks.
  it.runIf(canRegisterSyncHooks(process.versions.node))(
    'has the CommonJS loader run what oxc-node compiled to CommonJS, and nothing else',
    () => {
      const source = 'export const a: number = 1;\n';
      const dir = project({
        'package.json': '{ "type": "commonjs" }',
        'tsconfig.json': '{ "compilerOptions": { "module": "commonjs" } }',
        'a.ts': source,
        'esm/package.json': '{ "type": "module" }',
        'esm/a.ts': source,
      });
      const load = (file: string, format: string) =>
        loadOxcNode().load(
          pathToFileURL(path.join(dir, file)).href,
          { format, conditions: ['node', 'import'], importAttributes: {} },
          () => ({ format, source, shortCircuit: true }),
          HELPER_MODULE_NAME,
        );
      const marked = { shouldBeReloadedByCJSLoader: true };

      const compiled = load('a.ts', 'commonjs');
      expect(compiled.format).toBe('commonjs');
      assert(typeof compiled.source === 'string');
      expect(isCompiledToCommonJs(compiled.source)).toBe(true);
      expect(runWithCommonJsLoader({ ...compiled })).toEqual({ ...compiled, ...marked });
      // A hook of the user added code.
      const changed = { ...compiled, source: `${compiled.source}\nglobalThis.a = 1;\n` };
      expect(runWithCommonJsLoader({ ...changed })).toEqual({ ...changed, ...marked });

      const esm = load('esm/a.ts', 'module');
      expect(esm.format).toBe('module');
      expect(runWithCommonJsLoader({ ...esm })).toEqual(esm);
      // The text of the mark in a file of the user.
      for (const code of ['// Compiled by @oxc-node/core', 'a;\n// Compiled by @oxc-node/core']) {
        expect(isCompiledToCommonJs(code)).toBe(false);
      }
      expect(isCompiledToCommonJs(null)).toBe(false);
    },
  );

  it("gives require() of a module with top-level await Node.js' error code", () => {
    const tla = new Error(
      'require() cannot be used on an ESM graph with top-level await. Use import() instead.\n  /x/dep.mts:1:1',
    );
    expect(withRequireAsyncModuleCode(tla)).toMatchObject({ code: 'ERR_REQUIRE_ASYNC_MODULE' });
    const other = new Error('Failed to parse /x/a.ts');
    expect(withRequireAsyncModuleCode(other)).not.toHaveProperty('code');
  });
});

const GLOB_PROJECT = {
  'src/server.ts':
    "export const routes = import.meta.glob(['./routes/**/*.ts', '!**/*.test.ts']);\n",
  'src/routes/health.ts': '',
  'src/routes/health.test.ts': '',
  'src/routes/admin/users.ts': '',
  'src/other.ts': '',
};
function transformServer(dir: string): string {
  const file = path.join(dir, 'src/server.ts');
  return new oxcNode.OxcTransformer(dir, HELPER_MODULE_NAME).transformForRequire(
    file,
    readFileSync(file, 'utf8'),
  ).code;
}

describe('glob imports', () => {
  // Recording stays on for the rest of this worker, as it does for a watched script.
  beforeAll(() => oxcNode.enableWatchReport());
  afterEach(() => {
    oxcNode.setImportGlob(false);
    oxcNode.takeWatchGlobs();
  });

  it('expands import.meta.glob only after the loader turns it on', () => {
    const dir = project(GLOB_PROJECT);
    // `OXC_IMPORT_GLOB=1` in the caller's environment turns it on from the start.
    oxcNode.setImportGlob(false);
    expect(transformServer(dir)).toContain('import.meta.glob(');
    expect(oxcNode.takeWatchGlobs()).toEqual([]);

    oxcNode.setImportGlob(true);
    const source = transformServer(dir);
    expect(source).not.toContain('import.meta.glob(');
    expect(source).toContain('"./routes/health.ts": () => import("./routes/health.ts")');
    expect(source).not.toContain('health.test.ts');
  });

  it('matches for the watcher what the transform listed', () => {
    const dir = project(GLOB_PROJECT);
    oxcNode.setImportGlob(true);
    transformServer(dir);
    const globs = oxcNode.takeWatchGlobs();
    expect(globs).toHaveLength(1);
    expect(oxcNode.takeWatchGlobs()).toEqual([]);

    const [glob] = globs;
    const base = glob.roots[0].base;
    expect(glob.files).toEqual([`${base}/admin/users.ts`, `${base}/health.ts`]);

    const matcher = createGlobMatcher(glob);
    expect(glob.files?.every((file) => matcher.matches(file))).toBe(true);
    expect(matcher.matches(`${base}/new.ts`)).toBe(true);
    expect(matcher.matches(`${base}/new.test.ts`)).toBe(false);
    expect(matcher.matches(`${base}/new.js`)).toBe(false);
    expect(matcher.mayEnter(`${base}/admin`)).toBe(true);
    expect(matcher.mayEnter(`${base}/node_modules`)).toBe(false);
    expect(matcher.mayEnter(`${base}/.cache`)).toBe(false);
  });
});

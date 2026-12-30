import vm from 'node:vm';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LoadedEnvGraph } from '../integration.ts';
import { BUILD_PHASE, loadedText, TEST_ENV_MARK } from '../integration.ts';
import { startEnvironment } from '../process-schema.ts';
import { serverInitCode } from '../test-env-setup.ts';
import { resetProcessState } from './fake-integration.ts';

beforeEach(resetProcessState);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetProcessState();
});

/** Give this process the env of `graph`, as varlock does. */
function apply(graph: LoadedEnvGraph): void {
  vi.stubEnv('__VARLOCK_ENV', JSON.stringify(graph));
  for (const [name, item] of Object.entries(graph.config)) {
    vi.stubEnv(name, loadedText(item));
  }
}

/** Start the next test file, whose test calls a command. Returns the env at the start. */
function startFile(): Readonly<NodeJS.ProcessEnv> {
  for (const key of ['vite-plus:dotenv-process-state', 'vite-plus:dotenv-first-env']) {
    Reflect.deleteProperty(globalThis, Symbol.for(key));
  }
  return startEnvironment();
}

const VARIABLES = ['TITLE', 'TOKEN', 'OTHER', BUILD_PHASE];
const variables = (env: NodeJS.ProcessEnv = process.env) => VARIABLES.map((name) => env[name]);

// The worker keeps one process, and each test file gets a `globalThis` of its own.
describe('the env of a worker of `vmThreads` or `vmForks`', () => {
  const production = { TITLE: { value: 'live' }, TOKEN: { value: 'secret' } };

  beforeEach(() => {
    for (const name of VARIABLES) {
      vi.stubEnv(name, undefined);
    }
  });

  /** What a build leaves that fails before Vite calls its last hook. */
  const failBuild = () => {
    apply({ config: production });
    vi.stubEnv(BUILD_PHASE, 'build');
    vi.stubEnv('OTHER', 'of the test');
  };

  it.each([
    ['with a schema', { config: { TITLE: { value: 'test' } } }],
    ['without a schema', undefined],
  ])('is the one of the tests again in the next test file, for tests %s', (_name, tests) => {
    if (tests) {
      apply(tests);
    } else {
      vi.stubEnv('__VARLOCK_ENV', undefined);
    }
    const { __VARLOCK_ENV: graph, TITLE: title } = startFile();
    failBuild();
    const start = startFile();
    // As with other pools, a variable outside the schemas stays.
    expect(variables()).toEqual([title, undefined, 'of the test', undefined]);
    expect(variables(start)).toEqual(variables());
    expect(start['__VARLOCK_ENV']).toBe(graph);
  });

  it('is the one of the tests before the next test file sets up `ENV`', () => {
    apply({ config: { TITLE: { value: 'test' } } });
    const seen: Array<unknown> = [];
    const openFile = () => {
      // The import of varlock comes first, and makes a copy.
      const state = { originalProcessEnv: { ...process.env } };
      vm.runInNewContext(serverInitCode(true), {
        process,
        __varlockEnvState: state,
        initVarlockRuntime() {
          const { __VARLOCK_ENV: graph } = process.env;
          seen.push([graph, variables(), variables(state.originalProcessEnv)]);
        },
      });
    };
    openFile();
    const { __VARLOCK_ENV: graph } = process.env;
    failBuild();
    openFile();
    const clean = ['test', undefined, 'of the test', undefined];
    expect(seen.at(-1)).toEqual([graph, clean, clean]);
  });

  it('is not set up when no test of the run uses the schema of the root config', () => {
    vi.stubEnv('__VARLOCK_ENV', undefined);
    const initVarlockRuntime = vi.fn<() => void>();
    const init = (isVitest: boolean, worker?: object) => {
      vm.runInNewContext(serverInitCode(isVitest), { process, initVarlockRuntime, ...worker });
    };
    // A global setup of the root config, whose server has the schema.
    init(true);
    expect(initVarlockRuntime).not.toHaveBeenCalled();
    // A built server without its env gets the error of varlock, and so does a worker.
    init(false);
    init(true, { __vitest_worker__: {} });
    expect(initVarlockRuntime).toHaveBeenCalledTimes(2);
    resetProcessState();
    apply({ config: { TITLE: { value: 'test' } } });
    init(true);
    expect(initVarlockRuntime).toHaveBeenCalledTimes(3);
  });

  it('stays while a test file runs', () => {
    startFile();
    failBuild();
    startEnvironment();
    expect(variables()).toEqual(['live', 'secret', 'of the test', 'build']);
  });

  it('is the one of the tests again when nobody can read the last graph', () => {
    vi.stubEnv('__VARLOCK_ENV', undefined);
    startFile();
    vi.stubEnv('__VARLOCK_ENV', 'varlock:v1:encrypted');
    expect(startFile()).not.toHaveProperty('__VARLOCK_ENV');
  });

  it('leaves a variable that the next test file sets before its first command', () => {
    vi.stubEnv('__VARLOCK_ENV', undefined);
    vi.stubEnv('TITLE', 'of the first file');
    startFile();
    failBuild();
    vi.stubEnv('TITLE', 'of the next file');
    startFile();
    expect(variables()).toEqual(['of the next file', undefined, 'of the test', undefined]);
  });

  it.each([
    ['with a schema', { config: { OTHER: { value: 'test' } } }],
    ['without a schema', undefined],
  ])('leaves a variable that varlock did not set, for tests %s', (_name, tests) => {
    vi.stubEnv('__VARLOCK_ENV', tests && JSON.stringify(tests));
    startFile();
    // The setup file sets it for the worker, or each test file does.
    vi.stubEnv('TITLE', 'of the tests');
    apply({ config: { TITLE: { value: 'of the tests' } }, overrideKeys: ['TITLE'] });
    startFile();
    expect(process.env.TITLE).toBe('of the tests');
  });

  it.each([
    ['of the shell', { value: 'of the shell' }, ['TITLE']],
    [undefined, { value: 'of a file' }, []],
    [undefined, {}, []],
  ])(
    'has no value of the first test, for tests without a schema: %s',
    (expected, item, overrideKeys) => {
      vi.stubEnv('__VARLOCK_ENV', undefined);
      // The first test sets it before the first import of `vite-plus`, and takes it back.
      vi.stubEnv('TITLE', 'of the first test');
      startFile();
      apply({ config: { TITLE: item }, overrideKeys });
      startFile();
      expect(process.env.TITLE).toBe(expected);
    },
  );

  it.each<LoadedEnvGraph>([
    { config: { TOKEN: { value: 'of the parent' } } },
    { config: { TOKEN: { value: 'of the parent' }, TITLE: { value: '1' } } },
    { config: { TOKEN: { value: 'of the parent' }, TITLE: { value: 1 } } },
    { config: { TOKEN: { value: 'of the parent' }, TITLE: { value: [1], envStr: '1' } } },
    {
      config: { TOKEN: { value: 'of the parent' }, TITLE: {} },
      settings: { injectUndefinedAsEmpty: true },
    },
  ])('has the variables of `varlock run`, and no value of the first test: %j', (parent) => {
    apply(parent);
    const { TITLE: title } = parent.config;
    vi.stubEnv('TITLE', 'of the first test');
    startFile();
    failBuild();
    startFile();
    const text = title && ('value' in title ? '1' : '');
    expect(variables().slice(0, 2)).toEqual([text, 'of the parent']);
  });

  it.each([{}, { disableProcessEnvInjection: true }])(
    'has no value of the first graph that the process did not have, with the settings %j',
    (settings) => {
      const parent = { config: { TITLE: { value: 'of a global setup' } }, settings };
      vi.stubEnv('__VARLOCK_ENV', JSON.stringify(parent));
      startFile();
      vi.stubEnv('__VARLOCK_ENV', JSON.stringify({ config: { TITLE: {} }, settings }));
      startFile();
      expect(process.env.TITLE).toBeUndefined();
    },
  );

  it('has no value of the first test when only another project has a schema', () => {
    vi.stubEnv('__VARLOCK_ENV', undefined);
    vi.stubEnv(TEST_ENV_MARK, 'test');
    vi.stubEnv('TITLE', 'of the first test');
    startFile();
    failBuild();
    startFile();
    expect(variables().slice(0, 2)).toEqual([undefined, undefined]);
  });

  it.each(['test', undefined])('has no value of a test that starts a built server: %s', (mark) => {
    vi.stubEnv('__VARLOCK_ENV', undefined);
    // It is there too when only another project has a schema.
    vi.stubEnv(TEST_ENV_MARK, mark);
    vi.stubEnv('TITLE', 'of the first test');
    importServer({ isBuilt: true });
    startFile();
    failBuild();
    startFile();
    expect(variables().slice(0, 2)).toEqual([undefined, undefined]);
  });

  it.each([{}, { injectUndefinedAsEmpty: true }])(
    'has the variable again that the last graph took away, with the settings %j',
    (settings) => {
      apply({ config: { OTHER: { value: 'test' } } });
      vi.stubEnv('TITLE', 'of the shell');
      importServer();
      apply({ config: { TITLE: {} }, settings });
      vi.stubEnv('TITLE', settings.injectUndefinedAsEmpty ? '' : undefined);
      startFile();
      expect(process.env.TITLE).toBe('of the shell');
    },
  );

  it('stays when the next test file loads it before its first command', () => {
    vi.stubEnv('__VARLOCK_ENV', undefined);
    startFile();
    apply({ config: production });
    // As `varlock/auto-load` does.
    vi.stubGlobal('__varlockLoadedEnv', { config: production });
    startFile();
    expect(variables().slice(0, 2)).toEqual(['live', 'secret']);
  });
});

/** Load a module that reads `ENV`, or a built server. varlock decrypts the graph then. */
function importServer({
  decrypted,
  isBuilt = false,
}: { decrypted?: LoadedEnvGraph; isBuilt?: boolean } = {}): void {
  vi.stubGlobal('initVarlockRuntime', () => decrypted && apply(decrypted));
  vm.runInThisContext(`{${serverInitCode(!isBuilt)}}`);
}

describe('the server init module of a test file', () => {
  const graph = { config: { TITLE: { value: 'test' } } };

  it('keeps the env that varlock decrypted for the first command', () => {
    vi.stubEnv('__VARLOCK_ENV', 'varlock:v1:encrypted');
    vi.stubEnv('TITLE', 'test');
    importServer({ decrypted: graph });
    expect(startEnvironment()['__VARLOCK_ENV']).toBe(JSON.stringify(graph));
  });

  it('gives a server the graph that the test sets for it', () => {
    apply(graph);
    importServer();
    apply({ config: { TITLE: { value: 'staging' } } });
    importServer();
    expect(process.env.TITLE).toBe('staging');
  });
});

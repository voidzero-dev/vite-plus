// The env of the tests in the main process of `vp test` (`keepTestEnv` in
// test-run.ts), and in a worker whose test file calls a command
// (`keepWorkerEnv`). This file is also the last global setup of a run: the
// workers start after it, with the env that the main process then has.
//
// Vitest can load this file again in its own module runner. So the state is on
// `globalThis`, and this file imports only types: the runner would load the rest too.

import type { LoadedEnvGraph } from './integration.ts';

const KEY = 'vite-plus:dotenv-test-env';
const TEST_ENV = Symbol.for(KEY);
/** Also in the text of `startTestFile`. */
const FIRST_ENV = Symbol.for('vite-plus:dotenv-first-env');

/** The environment of this process at the first call of `startTestFile()`. */
interface FirstEnv {
  env: NodeJS.ProcessEnv;
  /** Whether no setup file and no test ran before. */
  isEarly: boolean;
}

interface TestEnv {
  /** Prepare the env of a command that a test file calls. */
  startCommand?: () => void;
  /**
   * Give this process the env of the tests, with the variables that the global
   * setups or the test set until now. A build that they called can have replaced
   * it.
   */
  ensure: () => void;
  /** Run `action` with that env, and leave the variables of the process as they are. */
  run: <T>(action: () => T) => T;
}

const holder: typeof globalThis & { [TEST_ENV]?: TestEnv } = globalThis;

export function recordTestEnv(testEnv: TestEnv): void {
  holder[TEST_ENV] = testEnv;
}

/** Whether this process has the env of tests that use a schema. */
export function hasTestEnv(): boolean {
  return holder[TEST_ENV] !== undefined;
}

/** Prepare the env of a command in this process, when the tests use a schema. */
export function startCommandEnv(): void {
  holder[TEST_ENV]?.startCommand?.();
}

/** Give this process the env of the tests. */
export function ensureTestEnv(): void {
  holder[TEST_ENV]?.ensure();
}

/** Run `action` with the env of the tests, also while a global setup builds the app. */
export function runWithTestEnv<T>(action: () => T): T {
  const testEnv = holder[TEST_ENV];
  return testEnv === undefined ? action() : testEnv.run(action);
}

/**
 * Take the env that the last test file left out of this process. In the pools
 * `vmThreads` and `vmForks`, the files of a worker share `process`, but each one has
 * its own `globalThis`, so nothing there knows that env. It can be the one of a build
 * that failed. Only the first call for a file does something.
 *
 * The text of this function is also a part of the server init module, so it uses
 * nothing outside. Vitest loads that module before the setup files, so there
 * `isEarly` is `true` for tests with a schema.
 */
export function startTestFile(isEarly = false): void {
  const key = Symbol.for('vite-plus:dotenv-first-env');
  const holder: typeof globalThis & {
    [key]?: true;
    __varlockLoadedEnv?: unknown;
    __varlockEnvState?: { originalProcessEnv: NodeJS.ProcessEnv };
  } = globalThis;
  if (holder[key]) {
    return;
  }
  holder[key] = true;
  const shared: typeof process & { [key]?: FirstEnv } = process;
  const first = (shared[key] ??= { env: { ...process.env }, isEarly });
  const { __VARLOCK_ENV: ownGraph = '' } = first.env;
  const { __VARLOCK_ENV: lastGraph = '' } = process.env;
  const { __varlockLoadedEnv: loadedEnv, __varlockEnvState: state } = holder;
  // The file can have loaded the env itself, with `varlock/auto-load`.
  if (lastGraph === ownGraph || loadedEnv !== undefined) {
    return;
  }
  const parse: (text: string) => Partial<LoadedEnvGraph> | null = JSON.parse;
  const [last, own] = [lastGraph, ownGraph].map((source) => {
    // The text of each item, as `injectedText()` gives it.
    const texts = new Map<string, string | undefined>();
    try {
      const { config = {}, overrideKeys = [], settings } = parse(source) ?? {};
      const unset = settings?.injectUndefinedAsEmpty === true ? '' : undefined;
      for (const [name, { value, envStr }] of Object.entries(config)) {
        const text = value === undefined || typeof value === 'object' ? undefined : String(value);
        texts.set(name, envStr ?? text ?? unset);
      }
      return { texts, overrideKeys };
    } catch {
      // varlock encrypted it, or a test changed it.
      return { texts, overrideKeys: [] };
    }
  });
  const ofVarlock = /^_{1,2}VARLOCK_/;
  // varlock makes its copy at the import.
  for (const env of [process.env, state?.originalProcessEnv ?? {}]) {
    const names = Object.keys({ ...first.env, ...env }).filter((name) => ofVarlock.test(name));
    for (const [name, text] of last.texts) {
      // The value of an override is not from varlock. And a setup file can have set
      // another value for this file.
      if (env[name] === text && !last.overrideKeys.includes(name)) {
        names.push(name);
      }
    }
    for (const name of names) {
      // Before a late record, a test can have set the variable. Then only the values of
      // the first graph are known, from `varlock run` or a global setup. The process can
      // also have that graph without its variables.
      const isKnown = first.isEarly || ofVarlock.test(name);
      const ofGraph = name in first.env ? own.texts.get(name) : undefined;
      const value = isKnown ? first.env[name] : ofGraph;
      if (value === undefined) {
        delete env[name];
      } else {
        env[name] = value;
      }
    }
  }
}

/**
 * The environment of this process at the first call of `startTestFile()`. For tests
 * with a schema, that is before the first setup file. For others, it is at the first
 * import of `vite-plus`, so a setup file or a test can have set a variable before.
 */
export function firstEnvironment(): NodeJS.ProcessEnv | undefined {
  const shared: typeof process & { [FIRST_ENV]?: FirstEnv } = process;
  return shared[FIRST_ENV]?.env;
}

/**
 * What the server init module does in a test run, in place of
 * `initVarlockRuntime()`. A global setup is a server module too, and so is the
 * app that a setup or a test builds and imports. There, the runtime of varlock
 * would set each variable back to its value in the last load, also one that the
 * setup or the test set. The other processes do not have the env of the tests
 * here. `isVitest` is `true` for the module that Vitest loads, and `false` for the one
 * of a built server, which a test can import later.
 *
 * Vitest transforms a global setup of the root config with the hooks of that config, also in
 * a run whose projects all have `schema: false`. Such a run has no env. In a worker, an env
 * that is not there is an error, which varlock reports.
 */
export const serverInitCode = (
  isVitest: boolean,
): string => `const testEnv = globalThis[Symbol.for('${KEY}')];
if (testEnv) {
  testEnv.ensure();
} else {
  (${startTestFile.toString()})(${isVitest});
  if (${!isVitest} || '__vitest_worker__' in globalThis || process.env.__VARLOCK_ENV) {
    initVarlockRuntime();
  }
}`;

/** The global setup. */
export default ensureTestEnv;

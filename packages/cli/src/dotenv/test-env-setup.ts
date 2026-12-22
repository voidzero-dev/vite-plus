// The env of the tests in the main process of `vp test` (`keepTestEnv` in
// test-run.ts), and in a worker whose test file calls a command
// (`keepWorkerEnv`). This file is also the last global setup of a run: the
// workers start after it, with the env that the main process then has.
//
// Vitest can load this file again in its own module runner. So the state is on
// `globalThis`, and this file imports nothing: the runner would load that too.

const KEY = 'vite-plus:dotenv-test-env';
const TEST_ENV = Symbol.for(KEY);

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
 * What the server init module does in a test run, in place of
 * `initVarlockRuntime()`. A global setup is a server module too, and so is the
 * app that a setup or a test builds and imports. There, the runtime of varlock
 * would set each variable back to its value in the last load, also one that the
 * setup or the test set. The other processes do not have the env of the tests
 * here.
 */
export const SERVER_INIT_CODE = `const testEnv = globalThis[Symbol.for('${KEY}')];
testEnv ? testEnv.ensure() : initVarlockRuntime();`;

/** The global setup. */
export default ensureTestEnv;

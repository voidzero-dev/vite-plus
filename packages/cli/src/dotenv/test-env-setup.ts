// The last global setup of a `vp test` run with a schema (`keepTestEnv` in
// test-run.ts). The test workers start after it, with the env of the tests.
//
// Vitest can load this file again in its own module runner. So the state is on
// `globalThis`, and this file imports nothing: the runner would load that too.

const TEST_ENV = Symbol.for('vite-plus:dotenv-test-env');

/** How this process gets the env of the tests again. */
interface TestEnv {
  /** After the global setups, which can set variables, and replace the env. */
  afterSetups: () => void;
  /** When another config replaced the env. */
  ensure: () => void;
}

const holder: typeof globalThis & { [TEST_ENV]?: TestEnv } = globalThis;

export function recordTestEnv(testEnv: TestEnv): void {
  holder[TEST_ENV] = testEnv;
}

/** Whether the tests of this process use a schema. */
export function hasTestEnv(): boolean {
  return holder[TEST_ENV] !== undefined;
}

/** Give this process the env of the tests again, when another config replaced it. */
export function ensureTestEnv(): void {
  holder[TEST_ENV]?.ensure();
}

/** The global setup. */
export default function afterSetups(): void {
  holder[TEST_ENV]?.afterSetups();
}

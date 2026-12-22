// The last global setup of a `vp test` run with a schema (`keepTestEnv` in
// test-run.ts). The test workers start after it, with the env of the tests.
//
// Vitest can load this file again in its own module runner. So the state is on
// `globalThis`, and this file imports nothing: the runner would load that too.

const ENSURE_TEST_ENV = Symbol.for('vite-plus:dotenv-ensure-test-env');

const holder: typeof globalThis & { [ENSURE_TEST_ENV]?: () => void } = globalThis;

/** Record how this process gets the env of the tests again. */
export function recordTestEnv(ensure: () => void): void {
  holder[ENSURE_TEST_ENV] = ensure;
}

/** Give this process the env of the tests again, when another config changed it. */
export default function ensureTestEnv(): void {
  holder[ENSURE_TEST_ENV]?.();
}

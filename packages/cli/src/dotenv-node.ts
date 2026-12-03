// `vite-plus/dotenv` for Node.js (the `node` export condition). It has the
// exports of `dotenv.ts`, and its `ENV` loads the schema the first time code
// reads it when nothing has loaded the env yet. Vite+ adds the varlock
// integration when Vite resolves the plugins, after `vite.config.ts` has run,
// so without this a config file could not read `ENV`. Browser bundles use
// `dotenv.ts`, and Vite builds resolve this module to `varlock/env`.

import { createRequire } from 'node:module';

import type { ensureVarlockEnvFresh, varlockLastError } from '@varlock/vite-integration';
import { ENV as varlockEnv, initVarlockEnv } from 'varlock/env';

import { setVarlockIntegrationEnv } from './dotenv/integration.ts';
import { hasDotenvSchema } from './dotenv/varlock.ts';

// oxlint-disable-next-line import/export -- varlock/env re-exports its named exports from an internal chunk, which this rule does not follow.
export * from 'varlock/env';

// The variable that `varlock run` uses to pass the resolved env to a child.
const VARLOCK_ENV_BLOB = '__VARLOCK_ENV';

/** The parts of `@varlock/vite-integration` that this module uses. */
interface VarlockIntegration {
  ensureVarlockEnvFresh: typeof ensureVarlockEnvFresh;
  varlockLastError: typeof varlockLastError;
}

// `require()` of an ES module loads the integration synchronously, from a
// proxy trap. Every supported Node.js version supports it.
const requireIntegration: (id: '@varlock/vite-integration') => VarlockIntegration = createRequire(
  import.meta.url,
);

let loadAttempted = false;
/** The integration, when this module loaded it. */
let integration: VarlockIntegration | undefined;
let checkedThisTurn = false;

/**
 * Load the schema in the working directory, unless a parent `varlock run`,
 * `varlock/auto-load`, or an earlier load already provided the env.
 *
 * The varlock Vite integration loads the schema when it is imported, so this
 * imports it now instead of when Vite+ adds it to the plugins. Then one load
 * serves the config file and the Vite command, the integration copies
 * `process.env` before varlock adds the resolved values to it, and an invalid
 * config stops `vp build` and shows the `vp dev` error page as before.
 */
function loadSchema(): void {
  if (loadAttempted) {
    return;
  }
  loadAttempted = true;
  if (
    process.env[VARLOCK_ENV_BLOB] !== undefined ||
    '__varlockLoadedEnv' in globalThis ||
    !hasDotenvSchema(process.cwd())
  ) {
    return;
  }
  // `varlock/env` is already loaded (see `setVarlockIntegrationEnv`).
  const restoreEnv = setVarlockIntegrationEnv();
  try {
    integration = requireIntegration('@varlock/vite-integration');
  } finally {
    restoreEnv();
  }
}

/**
 * Make `ENV` match the env files before code reads it. A `vp dev` restart runs
 * the config file again before the integration checks the env files, so a
 * changed file is loaded here. The check reads every env file, so it runs once
 * per synchronous turn, for example once for the top level of a config file.
 */
function prepareEnv(): void {
  if (checkedThisTurn) {
    return;
  }
  checkedThisTurn = true;
  queueMicrotask(() => {
    checkedThisTurn = false;
  });
  if (integration === undefined) {
    loadSchema();
  } else {
    integration.ensureVarlockEnvFresh();
  }
  // After a failed load, the integration prints the errors and does not
  // update the runtime, so `ENV` would throw or keep old values. Initialize
  // it from the graph of the failed load instead: varlock then returns no
  // values and warns on each read.
  if (integration?.varlockLastError !== undefined) {
    initVarlockEnv({ allowFail: true });
  }
}

/** varlock's `ENV`, which loads the schema on first use when the env is not loaded. */
export const ENV: typeof varlockEnv = new Proxy(varlockEnv, {
  get(target, key, receiver) {
    prepareEnv();
    // oxlint-disable-next-line quality/no-reflect-get -- A proxy trap forwards to its target.
    const value: unknown = Reflect.get(target, key, receiver);
    return value;
  },
  has(target, key) {
    prepareEnv();
    return Reflect.has(target, key);
  },
  ownKeys(target) {
    prepareEnv();
    return Reflect.ownKeys(target);
  },
  getOwnPropertyDescriptor(target, key) {
    prepareEnv();
    return Reflect.getOwnPropertyDescriptor(target, key);
  },
});

// `varlock/exec-sync-varlock` for the bundled `@varlock/vite-integration`:
// `varlockExecPlugin` in tsdown.config.ts resolves its import to this module.
//
// The integration runs `varlock load` as soon as it is imported, in the
// working directory, and passes no environment. Vite+ knows the schema root
// and the Vite mode later, when Vite resolves the config. So this module
// refuses the load at import, and adds options to the loads that follow
// (`loadSchema` in load-schema.ts).

import { decryptEnvBlobSync, isEncryptedBlob } from 'varlock/encrypt-env';
import type { ExecVarlockResult } from 'varlock/exec-sync-varlock';
import { execSyncVarlock as execSync, VarlockExecError } from 'varlock/exec-sync-varlock';

import { errorMessage } from '../utils/error.ts';
import { parseEnvGraph } from './env-graph.ts';
import type { LoadedEnvGraph } from './integration.ts';
import { injectedItems, VARLOCK_VARIABLE } from './integration.ts';
import {
  currentLoadRequest,
  recordAppliedGraph,
  recordFailedLoad,
  requestLoad,
} from './load-request.ts';
import { testGraph } from './own-env.ts';
import { isParentValue } from './parent-env.ts';
import { hiddenVariable, variablesHiddenFrom } from './task-env.ts';
import { firstEnvironment } from './test-env-setup.ts';
import { withVarlockDefaults } from './varlock.ts';
import { VITE_KEYS } from './vite-env-files.ts';

export { VarlockExecError };

type ExecOptions = NonNullable<Parameters<typeof execSync>[1]> & { fullResult: true };

/** `stdout` without the lines that a plugin of the schema prints, because the integration parses all of it. */
function onlyGraph(stdout: string): string {
  const graph = parseEnvGraph(stdout);
  return graph === undefined ? stdout : JSON.stringify(graph);
}

/** Run varlock. The output of a load that passes or fails has only the graph. */
function runVarlock(command: string, options: ExecOptions): ExecVarlockResult {
  try {
    const result = execSync(command, options);
    return { ...result, stdout: onlyGraph(result.stdout) };
  } catch (error) {
    if (error instanceof VarlockExecError) {
      error.stdout = onlyGraph(error.stdout);
    }
    throw error;
  }
}

/**
 * `env` without the keys that Vite sets itself, such as `MODE`, when it comes from
 * a test worker. Vitest writes them there, so they are no variables for the app
 * that a test builds. But a test can set `BASE_URL`, such as to the address of a
 * server. Vitest always writes `/`.
 */
function withoutViteKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.VITEST_WORKER_ID === undefined) {
    return env;
  }
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name, value]) => !VITE_KEYS.has(name) || (name === 'BASE_URL' && value !== '/'),
    ),
  );
}

/**
 * `variables` of a request for a load with `env`. When a test takes its own value of
 * such a key back, the key has the one of Vitest again. Its name stays, because
 * varlock can have copied `env` while the test had its value. An item of the tests
 * never has the value of Vitest, because varlock replaces it.
 */
function withoutKeysOfVitest(
  variables: NodeJS.ProcessEnv,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (env.VITEST_WORKER_ID === undefined) {
    return variables;
  }
  const ofVitest: NodeJS.ProcessEnv = { ...firstEnvironment(), BASE_URL: '/' };
  const items = injectedItems(testGraph());
  return Object.fromEntries(
    Object.entries(variables).map(([name, value]) => [
      name,
      VITE_KEYS.has(name) && !Object.hasOwn(items, name) && value === ofVitest[name]
        ? undefined
        : value,
    ]),
  );
}

/**
 * The graph in `__VARLOCK_ENV` of `env`, if any. `varlock/auto-load` encrypts it
 * for a schema with `@encryptInjectedEnv`.
 */
function inheritedGraph(env: NodeJS.ProcessEnv): LoadedEnvGraph | undefined {
  const { __VARLOCK_ENV: blob = '', _VARLOCK_ENV_KEY: key = '' } = env;
  try {
    return parseEnvGraph(isEncryptedBlob(blob) ? decryptEnvBlobSync(blob, key) : blob);
  } catch {
    // Another process encrypted it with another key.
    return undefined;
  }
}

/**
 * Whether varlock takes `graph`, the output of `varlock freeze`, in place of a
 * load, because `env` tells it to.
 */
function isFrozen(graph: LoadedEnvGraph, env: NodeJS.ProcessEnv): boolean {
  const { _VARLOCK_USE_INJECTED_ENV: setting = '' } = env;
  return graph.frozen === true && ['1', 'true'].includes(setting.trim().toLowerCase());
}

/**
 * `env`, where the graph in `__VARLOCK_ENV` names the variables that are not its
 * items as overrides. varlock ignores them otherwise, because it compares `env`
 * with the items of that graph only. A worker of `vp test` has the graph of the
 * tests there, and a test file can build an app whose schema has other items.
 *
 * A value from another process above this one is not an override. varlock would
 * take it as one when the graph has another value for the item, so the graph goes
 * on without the item.
 */
function withOverrides(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const graph = inheritedGraph(env);
  if (graph?.overrideKeys === undefined || isFrozen(graph, env)) {
    return env;
  }
  const isOfUser = (name: string) => !isParentValue(name, env[name]);
  const config = Object.fromEntries(
    Object.entries(graph.config).filter(([name]) => isOfUser(name)),
  );
  const others = Object.keys(env).filter(
    (name) => !Object.hasOwn(graph.config, name) && !VARLOCK_VARIABLE.test(name) && isOfUser(name),
  );
  const overrideKeys = [...new Set([...graph.overrideKeys, ...others])];
  return { ...env, __VARLOCK_ENV: JSON.stringify({ ...graph, config, overrideKeys }) };
}

/**
 * Run varlock with `env`, and run it again as long as a cached `vp run` task
 * hides variables that the load needs. A graph names them also when its load
 * failed, for example because a required value is missing. With another value,
 * the schema can load a file that names more of them.
 */
function runWithHiddenVariables(
  command: string,
  options: ExecOptions,
  env: NodeJS.ProcessEnv,
): ExecVarlockResult {
  let result: ExecVarlockResult | undefined;
  let failure: unknown;
  try {
    result = runVarlock(command, { ...options, env: withOverrides(env) });
  } catch (error) {
    failure = error;
  }
  const stdout =
    result?.stdout ?? (failure instanceof VarlockExecError ? failure.stdout : undefined);
  const graph = stdout === undefined ? undefined : parseEnvGraph(stdout);
  const hidden = graph === undefined ? {} : variablesHiddenFrom(graph, env);
  if (Object.keys(hidden).length > 0) {
    return runWithHiddenVariables(command, options, { ...env, ...hidden });
  }
  if (result === undefined) {
    throw failure;
  }
  return result;
}

/** Run `varlock load` for the integration, with the options of the current request. */
export function execSyncVarlock(command: string, options: ExecOptions): ExecVarlockResult {
  const request = currentLoadRequest();
  if (request === undefined) {
    // The integration ignores an error of another class than
    // `VarlockExecError`. It then has no valid env, so a build that never
    // loads the schema stops.
    throw new Error('Vite+ loads the schema when Vite resolves the config.');
  }
  const { knownGraph, environment } = request;
  if (knownGraph !== undefined) {
    // A later load reads the env files again.
    requestLoad({ ...request, knownGraph: undefined });
    recordAppliedGraph(knownGraph, environment);
    return { stdout: JSON.stringify(knownGraph), stderr: '' };
  }
  const start = options.env ?? process.env;
  const env = withVarlockDefaults({
    ...withoutViteKeys(start),
    ...withoutKeysOfVitest(request.variables, start),
    ...request.testEnv,
  });
  // The keys of varlock are in this directory. Only varlock gets it, so the
  // rest of a cached task sees no variable that its config does not name.
  const configHome = env.XDG_CONFIG_HOME ?? hiddenVariable('XDG_CONFIG_HOME');
  if (configHome !== undefined) {
    env.XDG_CONFIG_HOME = configHome;
  }
  const deferred = request.allowsMissingBootValues ? ' --defer-boot-required' : '';
  try {
    const result = runWithHiddenVariables(
      `${command} --env ${environment}${deferred}`,
      // varlock looks for its command in the directory of the schema, then here.
      { ...options, callerDir: request.varlockDirectory },
      env,
    );
    const graph = parseEnvGraph(result.stdout);
    if (graph !== undefined) {
      recordAppliedGraph(graph, environment);
    }
    return result;
  } catch (error) {
    // Without this class, the integration would not print the reason.
    const failure =
      error instanceof VarlockExecError
        ? error
        : new VarlockExecError(errorMessage(error), '', '', 1);
    recordFailedLoad(parseEnvGraph(failure.stdout), environment);
    // The integration prints nothing for an error without a text.
    throw request.isProvisional ? new VarlockExecError('', failure.stdout, '', 1) : failure;
  }
}

// The env of a config without the values of a schema that another config of this
// process loaded: another build of a script, a project of the same test run, or
// the config before a restart. varlock wrote the values into `process.env`. A
// worker of `vp test` gets those of the tests from the main process.

import { AsyncLocalStorage } from 'node:async_hooks';

import type { ResolvedConfig } from 'vite';
import { loadEnv as viteLoadEnv } from 'vite';
import type { Vitest } from 'vitest/node';

import { realPath } from '../utils/path.ts';
import { parseEnvGraph } from './env-graph.ts';
import type { LoadedEnvGraph } from './integration.ts';
import { injectedText, loadFailed, TEST_ENV_MARK } from './integration.ts';
import {
  currentLoadRequest,
  forgetAppliedGraph,
  hasFailedValue,
  isLoadedValue,
  isTextOfUser,
  loadedNames,
} from './load-request.ts';
import {
  envFileDirectories,
  forgetSchema,
  isAutoLoaded,
  isTestWorker,
  loadedSchema,
  startEnvironment,
  usedSchemas,
} from './process-schema.ts';
import { processState } from './process-state.ts';
import type { VarlockModules } from './varlock-modules.ts';
import { envPrefixes, isClientKey, withEnvironment } from './vite-env-files.ts';
import type { ClientEnvConfig } from './vite5.ts';

/** The env of the tests in a worker of `vp test`, when they have a schema. */
export function testGraph(): LoadedEnvGraph | undefined {
  const { __VARLOCK_ENV: graph = '', [TEST_ENV_MARK]: mark } = startEnvironment();
  if (mark === undefined || !isTestWorker()) {
    return undefined;
  }
  // Code under test can import `varlock/auto-load`, which can encrypt the graph.
  return parseEnvGraph(graph) ?? processState().startGraph;
}

/**
 * Whether the user gave the variable `name` the value `text` before: for a load, or
 * before the first one. A worker starts with the values of the tests, and a test can
 * change one before its first command.
 */
function hadTextOfUser({ userEnv }: VarlockModules, name: string, text: string): boolean {
  const graph = testGraph();
  const item = graph?.config[name];
  const first = item === undefined ? userEnv()[name] : injectedText(item, graph?.settings);
  return text === first || isTextOfUser(name, text);
}

/**
 * Whether a config, a plugin, or a script changed the variable `name`, so that it
 * has no value of varlock and no copy.
 *
 * varlock writes nothing for a load that fails. So after it, a script can set the
 * variable to a text of an earlier load, as `vi.unstubAllEnvs()` does after a test
 * that deletes it. But server code can write the values of the failed load.
 */
export function isSetByScript(varlock: VarlockModules, name: string): boolean {
  const value = process.env[name];
  if (!isLoadedValue(name, value)) {
    return true;
  }
  if (!loadFailed(varlock.integration) || hasFailedValue(name, value)) {
    return false;
  }
  const given = currentLoadRequest()?.variables[name];
  if (value === undefined) {
    return Boolean(given);
  }
  // A variable that the load did not get counts only when it has a value of the user.
  return value !== given && (given !== undefined || hadTextOfUser(varlock, name, value));
}

/** The environment of this process without the values of varlock and the copies of its env files. */
export function ownEnvironment(varlock: VarlockModules): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  const { variables, hiddenVariables } = currentLoadRequest() ?? {};
  // The config that loaded the schema can have set variables too.
  const before = { ...varlock.userEnv(), ...variables, ...hiddenVariables };
  const restore = (key: string) => {
    if (before[key] === undefined) {
      delete environment[key];
    } else {
      environment[key] = before[key];
    }
  };
  for (const key of loadedNames()) {
    // The config file can have set another value after the load.
    if (!isSetByScript(varlock, key)) {
      restore(key);
    }
  }
  // The whole graph.
  restore('__VARLOCK_ENV');
  return environment;
}

/**
 * The names of the variables whose values `environment` has from the schema of the
 * tests, in a worker. A value from the shell, from `test.env`, or from a global
 * setup is not one of them. Vitest also writes the client keys, so a schema with
 * `@disableProcessEnvInjection` gives values too.
 */
export function testItems(environment: NodeJS.ProcessEnv): Set<string> {
  const graph = testGraph();
  const items = Object.entries(graph?.config ?? {}).filter(([name, item]) => {
    const text = injectedText(item, graph?.settings);
    return text !== undefined && text === environment[name] && !graph?.overrideKeys?.includes(name);
  });
  return new Set(items.map(([name]) => name));
}

/** Whether `process.env` can have values that varlock resolved for another config. */
export function hasOtherValues(): boolean {
  return loadedSchema() !== undefined || testGraph() !== undefined;
}

/**
 * The environment of a config that did not load a schema yet. In a worker of
 * `vp test`, it has no values of the tests, which stay in `process.env` while a
 * test file builds an app. Below `varlock run`, each program gets the values.
 */
function configEnvironment(): NodeJS.ProcessEnv {
  const schema = loadedSchema();
  const environment = schema === undefined ? { ...process.env } : ownEnvironment(schema.varlock);
  if (testGraph() !== undefined) {
    for (const name of ['__VARLOCK_ENV', ...testItems(environment)]) {
      delete environment[name];
    }
  }
  return environment;
}

/**
 * Call the function of a vite.config.ts. In a worker, it belongs to an app that a
 * test file builds or serves, so `loadEnv` gives it no values of the tests:
 * `define` could write a secret into the client code.
 */
export function callConfig<T>(config: () => T): T {
  // Other commands do not pay for the storage, which makes each promise slower in Node.js 22.
  if (testGraph() === undefined) {
    return config();
  }
  const state = processState();
  state.configScope ??= new AsyncLocalStorage();
  return state.configScope.run(true, config);
}

/**
 * Whether a test file asks for the env of the tests: a worker has it for `mode`
 * and the files of `envDir`.
 */
function isEnvOfTests(mode: string, envDir: string | false): boolean {
  const { [TEST_ENV_MARK]: testMode } = startEnvironment();
  const directory = testGraph()?.basePath;
  return (
    directory !== undefined &&
    mode === testMode &&
    envDir !== false &&
    processState().configScope?.getStore() !== true &&
    envFileDirectories(directory).includes(realPath(envDir))
  );
}

/** The variables that Vite's `loadEnv` copies from the env files into `process.env`. */
const COPIED_BY_VITE = ['VITE_USER_NODE_ENV', 'BROWSER', 'BROWSER_ARGS'];

const loadOwnEnv: typeof viteLoadEnv = (mode, envDir, prefixes) => {
  const schema = loadedSchema();
  const isResolved =
    schema === undefined
      ? isEnvOfTests(mode, envDir)
      : isAutoLoaded() &&
        (envDir === false || envFileDirectories(schema.root).includes(realPath(envDir)));
  if (isResolved || !hasOtherValues()) {
    return viteLoadEnv(mode, envDir, prefixes);
  }
  const own = configEnvironment();
  const env = withEnvironment(own, () => viteLoadEnv(mode, envDir, prefixes));
  for (const name of COPIED_BY_VITE) {
    if (own[name] !== undefined) {
      process.env[name] = own[name];
    }
  }
  return env;
};

/**
 * Vite's `loadEnv` for vite.config.ts. It reads the env files and the shell,
 * and not the values that varlock resolved for an earlier config of the
 * process. So a config gets the same result in the first build of a script and
 * in the next ones, and after a restart of `vp dev`.
 *
 * A config that imports `varlock/auto-load` asks for the resolved values, and so
 * does a test file or a setup file that reads the env files of the tests. The
 * config of an app that such a file builds does not.
 */
export const loadEnv: typeof viteLoadEnv = (...args) => {
  const env = loadOwnEnv(...args);
  // `withTestEnvSources` can tell a result from other objects.
  processState().loadEnvResults.add(env);
  return env;
};

/** All variables of the shell and of the env files of `config`, without the values of a schema. */
export function ownEnvOf({
  mode,
  envDir,
}: Pick<ResolvedConfig, 'mode' | 'envDir'>): Record<string, string> {
  return withEnvironment(configEnvironment(), () => viteLoadEnv(mode, envDir, ''));
}

/**
 * Give the client env of `config` its own values. Vite's `loadEnv` prefers a
 * key in `process.env` to the env files of the config.
 */
export function restoreClientEnv(config: ClientEnvConfig): void {
  const { env, envDir, mode } = config;
  if (!hasOtherValues()) {
    return;
  }
  const own = withEnvironment(configEnvironment(), () =>
    viteLoadEnv(mode, envDir, envPrefixes(config)),
  );
  for (const key of Object.keys(env)) {
    if (isClientKey(key, config)) {
      delete env[key];
    }
  }
  // Only the keys that Vite sets itself are left.
  Object.assign(env, { ...own, ...env });
}

/**
 * Take the loaded schema and its values out of this process. A later config can
 * load it again. A config that imports `varlock/auto-load` keeps `ENV`.
 */
export function unloadSchema(): void {
  const schema = loadedSchema();
  if (schema === undefined) {
    return;
  }
  const own = ownEnvironment(schema.varlock);
  if (!isAutoLoaded()) {
    schema.varlock.forgetEnv();
  }
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(own, key)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, own);
  forgetAppliedGraph();
  forgetSchema();
}

/**
 * Take the schema out of the test run when none of its projects, those that run, uses one.
 * The `test.env` of one that runs can have a copy of the values.
 */
export async function unloadUnusedSchema(
  vitest: Pick<Vitest, 'config' | 'projects' | 'vite'>,
): Promise<void> {
  if (loadedSchema() !== undefined && usedSchemas(vitest.projects).roots.length === 0) {
    // Vitest calls the hooks of the other plugins while this one waits.
    unloadSchema();
    const { finishTestEnv } = await import('./test-run.ts');
    finishTestEnv(vitest);
  }
}

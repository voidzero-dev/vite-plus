import path from 'node:path';

import { hookError } from '../utils/error.ts';
import type { VarlockIntegration } from './integration.ts';
import {
  environmentFiles,
  loadedEnvironment,
  loadedText,
  loadFailed,
  VARLOCK_VARIABLE,
} from './integration.ts';
import type { LoadRequest } from './load-request.ts';
import {
  appliedGraph,
  currentLoadRequest,
  hasLoadedText,
  loadedNames,
  requestLoad,
} from './load-request.ts';
import { loadedSchemaRoot, recordAutoLoad, recordLoadedSchema } from './process-schema.ts';
import { trackVariables, variablesHiddenFrom } from './task-env.ts';
import type { VarlockModules } from './varlock-modules.ts';
import { DOTENV_SCHEMA_FILE } from './varlock.ts';

// varlock splits the command line that Vite+ passes at spaces, and can run it
// in a shell on Windows.
const ENVIRONMENT_NAME = /^[\p{L}\p{N}_][\p{L}\p{N}_.:@+-]*$/u;

export interface LoadOptions {
  /** The Vite mode. */
  mode: string;
  /**
   * Whether the config is a test project. The projects share one env, and
   * `loadForProjects` decides about it later. Until then, the mode of the first
   * load stays, and errors are silent.
   */
  isProvisional?: boolean;
  isBuild?: boolean;
  /** Whether the output of the command has the resolved secrets. */
  outputHasSecrets?: boolean;
  /** The variables of `test.env`, when the tests of a run get this env. */
  testEnv?: Readonly<NodeJS.ProcessEnv>;
}

/**
 * The variables of the schema that vite.config.ts, a plugin, or a script set
 * since varlock wrote its values into `process.env`. A variable that the last
 * load got is `undefined` when one of them deleted it. `previous` has what that
 * load got.
 */
function variablesSetSince(
  { integration, userEnv }: VarlockModules,
  previous: LoadRequest | undefined,
): NodeJS.ProcessEnv {
  const requested = previous?.variables ?? {};
  const given = { ...userEnv(), ...requested };
  const applied = appliedGraph()?.config ?? {};
  const hasFailed = loadFailed(integration);
  const variables: NodeJS.ProcessEnv = {};
  for (const name of loadedNames()) {
    const value = process.env[name];
    if (value === given[name]) {
      continue;
    }
    if (value === undefined) {
      // varlock itself takes away a variable that has no value, such as `KEY=`.
      if (name in applied && loadedText(applied[name]) !== undefined) {
        variables[name] = undefined;
      }
    } else if (
      !hasLoadedText(name, value) ||
      // The next load must not get the value of the failed one again.
      (hasFailed && requested[name] !== undefined)
    ) {
      variables[name] = value;
    }
  }
  return variables;
}

/**
 * Run `load`, and keep the variables outside the schema. Before varlock writes
 * its values, it sets each variable back to the value that it had before the
 * first load. The config or a script can have changed it since, such as the
 * `NODE_ENV` of the next build.
 */
export function keepOtherVariables(load: () => void): void {
  const before = { ...process.env };
  const itemsBefore = appliedGraph()?.config;
  try {
    load();
  } finally {
    const items = { ...itemsBefore, ...appliedGraph()?.config };
    for (const name of Object.keys({ ...before, ...process.env })) {
      const value = before[name];
      if (
        process.env[name] === value ||
        Object.hasOwn(items, name) ||
        VARLOCK_VARIABLE.test(name)
      ) {
        continue;
      }
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

/** Resolve the env of the first config, unless vite.config.ts did it with `varlock/auto-load`. */
function loadFirst(
  { integration, userEnv }: VarlockModules,
  schemaRoot: string,
  mode: string,
): void {
  // The integration adopts the env that `varlock/auto-load` loaded. That load
  // knows neither the Vite mode, nor the variables that a cached task hides,
  // nor those that the config set after it.
  const adopted = integration.varlockLoadedEnv;
  if (adopted === undefined) {
    integration.ensureVarlockEnvFresh(schemaRoot);
    return;
  }
  recordAutoLoad();
  const files =
    loadedEnvironment(adopted) === undefined
      ? environmentFiles(adopted.basePath ?? schemaRoot, mode)
      : [];
  if (files.length > 0) {
    const names = files.map((file) => path.basename(file)).join(' and ');
    // oxlint-disable-next-line no-console -- no Vite logger exists before the config resolves.
    console.warn(
      `vite.config.ts loads the env with \`varlock/auto-load\`, which does not know the Vite mode "${mode}", so the config did not see the values of ${names}. \`ENV\` and \`import.meta.env\` have them. To load the same files in both places, select the environment with \`@currentEnv\` in ${DOTENV_SCHEMA_FILE}.`,
    );
  }
  const { variables, testEnv } = currentLoadRequest() ?? {};
  const others = { ...variables, ...variablesHiddenFrom(adopted, userEnv()) };
  if (
    files.length > 0 ||
    Object.keys(others).length > 0 ||
    Object.keys(testEnv ?? {}).some((name) => Object.hasOwn(adopted.config, name))
  ) {
    integration.refreshVarlockEnv(schemaRoot);
  } else {
    integration.ensureVarlockEnvFresh(schemaRoot);
  }
}

/**
 * Whether a load for a config with these options accepts a missing value of an
 * item with `@dynamic=boot`. A build does, because varlock checks the value when
 * the server starts. A server with the values in its output has no such check.
 * After a build, a dev server of the same process does too: a framework can
 * start one in a build, and with the same mode, it uses the env of the build.
 */
function acceptsMissingBootValues({ isBuild, outputHasSecrets }: LoadOptions): boolean {
  return (
    outputHasSecrets !== true &&
    (isBuild === true || currentLoadRequest()?.allowsMissingBootValues === true)
  );
}

/** Whether the last load took the same values for the schema from `test.env`. */
function hasSameTestEnv(integration: VarlockIntegration, testEnv: NodeJS.ProcessEnv): boolean {
  const last = currentLoadRequest()?.testEnv ?? {};
  const items = { ...integration.varlockLoadedEnv?.config, ...appliedGraph()?.config };
  return Object.keys({ ...last, ...testEnv }).every(
    (name) =>
      !Object.hasOwn(items, name) ||
      // `undefined` takes the variable of the shell away.
      (last[name] === testEnv[name] && name in last === name in testEnv),
  );
}

/** Whether the last load was the one for a config with `options`. */
function isLastLoad(
  integration: VarlockIntegration,
  schemaRoot: string,
  options: LoadOptions,
): boolean {
  const last = currentLoadRequest();
  return (
    loadedSchemaRoot() === schemaRoot &&
    last !== undefined &&
    (options.isProvisional === true ||
      (last.environment === options.mode &&
        last.allowsMissingBootValues === acceptsMissingBootValues(options) &&
        hasSameTestEnv(integration, options.testEnv ?? {})))
  );
}

/**
 * Resolve the env for a config with `mode`.
 *
 * The Vite mode is the environment of a schema without `@currentEnv`, so
 * varlock loads the env files that Vite loads, in the same order: `.env`,
 * `.env.local`, `.env.[mode]`, and `.env.[mode].local`. varlock ignores the
 * mode for a schema with `@currentEnv`.
 *
 * A later config with the same mode, such as the SSR build of a framework,
 * keeps the loaded env unless a file changed, or a variable that the config
 * sets itself, as in `process.env.VITE_APP_VERSION = version`.
 */
function resolveEnv(varlock: VarlockModules, schemaRoot: string, options: LoadOptions): void {
  const { integration } = varlock;
  const { mode, isProvisional = false, testEnv } = options;
  const previous = currentLoadRequest();
  // The test projects share one env, so only the final load looks for changes.
  const added = isProvisional ? {} : variablesSetSince(varlock, previous);
  if (
    previous !== undefined &&
    isLastLoad(integration, schemaRoot, options) &&
    Object.keys(added).length === 0
  ) {
    requestLoad({
      ...previous,
      isProvisional,
      testEnv: isProvisional ? previous.testEnv : testEnv,
    });
    integration.ensureVarlockEnvFresh(schemaRoot);
    return;
  }
  if (!ENVIRONMENT_NAME.test(mode)) {
    throw hookError(
      `varlock cannot load the env files of the Vite mode "${mode}". Use a mode of letters, digits, and ".", "_", or "-".`,
    );
  }
  requestLoad({
    environment: mode,
    varlockDirectory: varlock.directory,
    allowsMissingBootValues: acceptsMissingBootValues(options),
    isProvisional,
    variables: { ...previous?.variables, ...added },
    testEnv,
  });
  keepOtherVariables(() => {
    if (previous === undefined) {
      loadFirst(varlock, schemaRoot, mode);
    } else {
      integration.refreshVarlockEnv(schemaRoot);
    }
  });
}

/** Load the schema in `schemaRoot` into this process. */
export function loadSchema(
  varlock: VarlockModules,
  schemaRoot: string,
  options: LoadOptions,
): void {
  resolveEnv(varlock, schemaRoot, options);
  recordLoad(varlock, schemaRoot, options.outputHasSecrets === true);
}

/** Record the last load for the process and for the cache of a `vp run` task. */
function recordLoad(varlock: VarlockModules, schemaRoot: string, outputHasSecrets: boolean): void {
  recordLoadedSchema(schemaRoot, varlock);
  const graph = varlock.integration.varlockLoadedEnv;
  if (graph !== undefined) {
    trackVariables(graph, { secrets: outputHasSecrets, userEnv: varlock.userEnv() });
  }
}

/**
 * Load the schema of a test run again when a global setup set variables of the
 * schema, such as the address of a test database. Vitest gives them to the
 * tests, so they win over the env files. `request` is the one of the tests, and
 * `copiesOf` finds the variables that only have the text of an env file. Returns
 * the names of the others.
 *
 * A setup can also call `build()`, whose config sets variables for its own mode.
 * So a variable that the config of the tests sets too stays as it is then.
 */
export function loadAfterSetups(
  varlock: VarlockModules,
  schemaRoot: string,
  request: LoadRequest,
  copiesOf: (variables: NodeJS.ProcessEnv) => ReadonlySet<string>,
): Array<string> {
  const last = currentLoadRequest();
  const added = { ...last?.variables, ...variablesSetSince(varlock, last) };
  const copies = copiesOf(added);
  const own = request.variables;
  const names = Object.keys(added).filter(
    (name) =>
      !copies.has(name) && (!(name in own) || (last === request && added[name] !== own[name])),
  );
  if (names.length > 0) {
    const variables = { ...own, ...Object.fromEntries(names.map((name) => [name, added[name]])) };
    requestLoad({ ...request, variables });
    keepOtherVariables(() => varlock.integration.refreshVarlockEnv(schemaRoot));
    recordLoad(varlock, schemaRoot, false);
  }
  return names;
}

/**
 * Keep the env that `loadSchema` loaded for a config. The result gives it back to
 * the process when another config replaced it: the one of a dev server or a
 * build that a plugin or a global setup starts, or of a build with another mode
 * that runs at the same time. It has the values of the first load, as the config
 * does.
 */
export function keepLoadedEnv(varlock: VarlockModules, schemaRoot: string): () => void {
  const { integration } = varlock;
  const request = currentLoadRequest();
  let graph = integration.varlockLoadedEnv;
  return () => {
    const isLoaded = integration.varlockLoadedEnv === graph && !loadFailed(integration);
    if (!isLoaded && request !== undefined && graph !== undefined) {
      requestLoad({ ...request, knownGraph: graph });
      keepOtherVariables(() => integration.refreshVarlockEnv(schemaRoot));
      recordLoadedSchema(schemaRoot, varlock);
      graph = integration.varlockLoadedEnv;
    }
  };
}

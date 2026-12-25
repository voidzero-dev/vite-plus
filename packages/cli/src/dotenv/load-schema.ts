import fs from 'node:fs';
import path from 'node:path';

import { hookError } from '../utils/error.ts';
import { displayRelative } from '../utils/path.ts';
import { parseEnvGraph } from './env-graph.ts';
import type { LoadedEnvGraph, VarlockIntegration } from './integration.ts';
import {
  injectedItems,
  injectedText,
  knownPaths,
  loadedEnvironment,
  loadedText,
  loadFailed,
  TEST_ENV_MARK,
  VARLOCK_VARIABLE,
} from './integration.ts';
import type { LoadRequest } from './load-request.ts';
import {
  appliedGraph,
  currentLoadRequest,
  forgetAppliedGraph,
  hasLoadedText,
  isLoadedValue,
  isTakenAway,
  keepCopies,
  loadedNames,
  recordAppliedGraph,
  requestLoad,
} from './load-request.ts';
import { ownEnvironment } from './own-env.ts';
import {
  forgetSchema,
  loadedSchema,
  loadedSchemaRoot,
  recordAutoLoad,
  recordLoadedSchema,
  restoreSchema,
} from './process-schema.ts';
import { trackVariables, variablesHiddenFrom } from './task-env.ts';
import { hasTestEnv } from './test-env-setup.ts';
import type { VarlockModules } from './varlock-modules.ts';
import { DOTENV_SCHEMA_FILE } from './varlock.ts';
import { withEnvironment } from './vite-env-files.ts';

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
 * The variables that vite.config.ts, a plugin, or a script set since varlock
 * wrote its values into `process.env`. A variable that the last load got is
 * `undefined` when one of them deleted it. `previous` has what that load got.
 * varlock writes nothing for a load that fails. The process then still has what
 * the load got, unless `previous` hides it.
 *
 * For the loaded schema, only its items count. `isOtherSchema` gives all
 * variables, because only varlock knows the items of the next schema.
 */
function variablesSetSince(
  { integration, userEnv }: VarlockModules,
  previous: LoadRequest | undefined,
  { isOtherSchema }: { isOtherSchema: boolean },
): NodeJS.ProcessEnv {
  const requested = previous?.variables ?? {};
  const given = { ...userEnv(), ...requested };
  const names = isOtherSchema
    ? Object.keys({ ...given, ...process.env }).filter((name) => !VARLOCK_VARIABLE.test(name))
    : loadedNames();
  // The next load must not get the value of the failed one again.
  const isFailedValue = (name: string) =>
    loadFailed(integration) && !Object.hasOwn(previous?.hiddenVariables ?? {}, name);
  const variables: NodeJS.ProcessEnv = {};
  for (const name of names) {
    const value = process.env[name];
    if (value === given[name]) {
      continue;
    }
    if (value === undefined) {
      if (!isTakenAway(name) || (requested[name] && isFailedValue(name))) {
        variables[name] = undefined;
      }
    } else if (
      !hasLoadedText(name, value) ||
      (requested[name] !== undefined && isFailedValue(name))
    ) {
      variables[name] = value;
    }
  }
  return variables;
}

/**
 * The hidden variables of the load for `request`, as they are now. The process has
 * the values of the load in place of those that nobody changed since.
 */
function hiddenVariables(request: LoadRequest | undefined): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(request?.hiddenVariables ?? {}).map(([name, hidden]) => {
      const value = process.env[name];
      return [name, isLoadedValue(name, value) ? hidden : value];
    }),
  );
}

/** All variables that a config, a plugin, or a script set until now, also the hidden ones. */
function variablesUntilNow(varlock: VarlockModules): NodeJS.ProcessEnv {
  const last = currentLoadRequest();
  return {
    ...last?.variables,
    ...hiddenVariables(last),
    // The last command can have loaded another schema.
    ...variablesSetSince(varlock, last, { isOtherSchema: true }),
  };
}

function setVariable(environment: NodeJS.ProcessEnv, name: string, value?: string): void {
  if (value === undefined) {
    delete environment[name];
  } else if (environment[name] !== value) {
    environment[name] = value;
  }
}

/**
 * Run `load`, which can request it first, and keep the variables outside the
 * loaded schema. Before varlock writes its values, it sets a variable back to the
 * value that it had before the first load. The config or a script can have
 * changed it since, such as the `NODE_ENV` of the next build, or the address of
 * a container that only the last schema declares. A copy of a value or of an env
 * file stays with the env of its config.
 */
function keepOtherVariables(varlock: VarlockModules, load: () => void): void {
  const own = ownEnvironment(varlock);
  const copies = keepCopies();
  try {
    load();
  } finally {
    const items = injectedItems(appliedGraph());
    const others = { ...copies(), ...own };
    for (const name of Object.keys({ ...others, ...process.env })) {
      if (!Object.hasOwn(items, name) && !VARLOCK_VARIABLE.test(name)) {
        setVariable(process.env, name, others[name]);
      }
    }
  }
}

/**
 * Give an item its value again when the config deleted the variable, and the last
 * load did not get it either. A config that deletes a variable of the shell, so
 * that a file decides, does that each time it runs.
 */
function restoreDeletedItems({ integration, userEnv }: VarlockModules): void {
  if (loadFailed(integration)) {
    return;
  }
  const graph = appliedGraph();
  const given = { ...userEnv(), ...currentLoadRequest()?.variables };
  for (const [name, item] of Object.entries(injectedItems(graph))) {
    if (process.env[name] === undefined && given[name] === undefined) {
      setVariable(process.env, name, injectedText(item, graph?.settings));
    }
  }
}

/** The files that varlock looks for in each directory, without those of an environment. */
const COMMON_FILES = [DOTENV_SCHEMA_FILE, '.env', '.env.local'];

/**
 * The env files of `mode` that varlock would look for in the directories of
 * `graph`. An `@import` of a single file does not make a directory one of them.
 */
function filesOfMode(graph: LoadedEnvGraph, mode: string): Array<string> {
  const known = new Set(knownPaths(graph));
  const directories = new Set(Array.from(known, (file) => path.dirname(file)));
  return [...directories]
    .filter((directory) => COMMON_FILES.every((name) => known.has(path.join(directory, name))))
    .flatMap((directory) =>
      [`.env.${mode}`, `.env.${mode}.local`].map((name) => path.join(directory, name)),
    );
}

/** Resolve the env of the first config, unless vite.config.ts did it with `varlock/auto-load`. */
function loadFirst(varlock: VarlockModules, schemaRoot: string, mode: string): void {
  const { integration, userEnv } = varlock;
  // The integration adopts the env that `varlock/auto-load` loaded. That load
  // knows neither the Vite mode, nor the variables that a cached task hides,
  // nor those that the config set after it.
  const adopted = integration.varlockLoadedEnv;
  if (adopted === undefined) {
    integration.ensureVarlockEnvFresh(schemaRoot);
    return;
  }
  recordAutoLoad();
  const unknown = loadedEnvironment(adopted) === undefined ? filesOfMode(adopted, mode) : [];
  const { basePath = schemaRoot, absentSourcePaths = [] } = adopted;
  // `vp dev` loads the env again when the user adds one of the files that the graph names.
  adopted.absentSourcePaths = [
    ...absentSourcePaths,
    ...unknown.map((file) => path.relative(basePath, file)),
  ];
  const files = unknown.filter((file) => fs.existsSync(file));
  if (files.length > 0) {
    const names = files.map((file) => displayRelative(file, schemaRoot)).join(' and ');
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
    restoreDeletedItems(varlock);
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
  const isOtherSchema = previous !== undefined && loadedSchemaRoot() !== schemaRoot;
  const added = variablesSetSince(varlock, previous, { isOtherSchema });
  const hidden = hiddenVariables(previous);
  if (
    previous !== undefined &&
    isLastLoad(integration, schemaRoot, options) &&
    // The test projects share one env, so only the final load looks for changes.
    (isProvisional || Object.keys(added).length === 0)
  ) {
    keepOtherVariables(varlock, () => {
      requestLoad({
        ...previous,
        isProvisional,
        testEnv: isProvisional ? previous.testEnv : testEnv,
      });
      integration.ensureVarlockEnvFresh(schemaRoot);
    });
    restoreDeletedItems(varlock);
    return;
  }
  if (!ENVIRONMENT_NAME.test(mode)) {
    throw hookError(
      `varlock cannot load the env files of the Vite mode "${mode}". Use a mode of letters, digits, and ".", "_", or "-".`,
    );
  }
  keepOtherVariables(varlock, () => {
    requestLoad({
      environment: mode,
      varlockDirectory: varlock.directory,
      allowsMissingBootValues: acceptsMissingBootValues(options),
      isProvisional,
      variables: { ...previous?.variables, ...hidden, ...added },
      testEnv,
    });
    if (previous === undefined) {
      loadFirst(varlock, schemaRoot, mode);
    } else {
      integration.refreshVarlockEnv(schemaRoot);
    }
  });
}

/**
 * Load the env of a running `vp dev` again if a file changed, before the next
 * config runs.
 *
 * A load that fails does not change `process.env`, but server code that imports
 * varlock applies the invalid env. Then a variable with an invalid value is gone.
 * It comes back first: else it counts as one that the config deleted.
 */
export function loadBeforeConfig(varlock: VarlockModules, schemaRoot: string): void {
  const { integration, userEnv } = varlock;
  if (loadFailed(integration)) {
    const given = { ...userEnv(), ...currentLoadRequest()?.variables };
    for (const [name, item] of Object.entries(integration.varlockLoadedEnv?.config ?? {})) {
      if (process.env[name] === undefined && loadedText(item) === undefined) {
        setVariable(process.env, name, given[name]);
      }
    }
  }
  keepOtherVariables(varlock, () => {
    integration.ensureVarlockEnvFresh(schemaRoot);
  });
}

/**
 * After a load that failed, the process still has the values of an earlier one,
 * such as those of a build that runs. The variables of the request that they
 * replace are hidden ones: nobody set them to these values.
 */
function hideReplacedVariables({ integration }: VarlockModules): void {
  const request = currentLoadRequest();
  if (request === undefined || !loadFailed(integration)) {
    return;
  }
  const replaced = Object.entries(request.variables).filter(
    ([name, value]) => process.env[name] !== value,
  );
  requestLoad({
    ...request,
    // The build that runs can hide a later value.
    hiddenVariables: { ...Object.fromEntries(replaced), ...request.hiddenVariables },
  });
}

/** Load the schema in `schemaRoot` into this process. */
export function loadSchema(
  varlock: VarlockModules,
  schemaRoot: string,
  options: LoadOptions,
): void {
  resolveEnv(varlock, schemaRoot, options);
  hideReplacedVariables(varlock);
  recordLoad(varlock, schemaRoot, options.outputHasSecrets === true);
}

/**
 * Run `action`, which can give this process another env, and keep the variables
 * that a script set since the last load.
 */
export function keepSetVariables(varlock: VarlockModules, action: () => void): void {
  const added = variablesSetSince(varlock, currentLoadRequest(), { isOtherSchema: true });
  action();
  for (const [name, value] of Object.entries(added)) {
    setVariable(process.env, name, value);
  }
}

/** Record the last load for the process and for the cache of a `vp run` task. */
function recordLoad(varlock: VarlockModules, schemaRoot: string, outputHasSecrets: boolean): void {
  recordLoadedSchema(schemaRoot, varlock);
  const graph = varlock.integration.varlockLoadedEnv;
  if (graph !== undefined) {
    trackVariables(graph, { secrets: outputHasSecrets, userEnv: varlock.userEnv() });
  }
}

/** The env of one config. Another config can replace it in the process. */
export interface KeptEnv {
  /** What the load got. */
  request: LoadRequest;
  /** What it gave. */
  graph: LoadedEnvGraph;
  /** Whether the process has this env. */
  isLoaded: () => boolean;
  /** Give the process this env, when it has another one. */
  load: () => void;
  /**
   * Do the same for a command that runs. In a test process, a global setup or a
   * test can set variables in the meantime, and gets them back at the end.
   */
  ensure: () => void;
  /** Run `action` with this env, and leave the variables of the process as they are. */
  run: <T>(action: () => T) => T;
}

/**
 * Keep the env of the last load for its config, or return `undefined` when that
 * load failed. What can replace it is the env of a dev server or a build that a
 * plugin or a global setup starts, or of a build with another mode that runs at
 * the same time. The kept env has the values of its load, as the config does.
 */
export function keepLoadedEnv(varlock: VarlockModules, schemaRoot: string): KeptEnv | undefined {
  const { integration } = varlock;
  const request = currentLoadRequest();
  const graph = appliedGraph();
  if (request === undefined || graph === undefined || loadFailed(integration)) {
    return undefined;
  }
  const isLoaded = () => appliedGraph() === graph && !loadFailed(integration);
  const loadWith = (next: LoadRequest) => {
    keepOtherVariables(varlock, () => {
      requestLoad({ ...next, knownGraph: graph });
      integration.refreshVarlockEnv(schemaRoot);
    });
    recordLoadedSchema(schemaRoot, varlock);
  };
  const load = () => {
    if (!isLoaded()) {
      loadWith(request);
    }
  };
  return {
    request,
    graph,
    isLoaded,
    load,
    ensure() {
      if (!isLoaded()) {
        loadWith(
          hasTestEnv() ? { ...request, hiddenVariables: variablesUntilNow(varlock) } : request,
        );
      }
    },
    run(action) {
      if (isLoaded()) {
        return action();
      }
      const schema = loadedSchema();
      const other = keepLoadedEnv(varlock, schema?.root ?? schemaRoot);
      // varlock then changes only a copy of the variables.
      return withEnvironment({ ...process.env }, () => {
        load();
        try {
          return action();
        } finally {
          if (other === undefined) {
            forgetAppliedGraph();
          } else {
            other.load();
          }
          restoreSchema(schema);
        }
      });
    },
  };
}

/**
 * Record the env that this process got from another one, in `__VARLOCK_ENV`, as
 * its last load. A test worker gets the env of the tests in this way. Returns
 * its graph, unless this process loaded a schema itself.
 */
export function recordInheritedEnv(): LoadedEnvGraph | undefined {
  // `varlock run` knows no Vite mode.
  const { __VARLOCK_ENV: inherited = '', [TEST_ENV_MARK]: mode = '' } = process.env;
  const graph = currentLoadRequest() === undefined ? parseEnvGraph(inherited) : undefined;
  if (graph !== undefined) {
    recordAppliedGraph(graph, mode);
  }
  return graph;
}

/** Keep the env of `graph`, which `recordInheritedEnv` returned before the import of `varlock`. */
export function keepInheritedEnv(
  varlock: VarlockModules,
  schemaRoot: string,
  graph: LoadedEnvGraph,
): KeptEnv | undefined {
  // This process can have started with a copy of an empty line, `KEY=`, which varlock
  // took away.
  const withoutValue = loadedNames().filter((name) => isTakenAway(name));
  // Before the import, a request would make the integration run varlock then.
  requestLoad({
    environment: loadedEnvironment(graph) ?? '',
    varlockDirectory: varlock.directory,
    allowsMissingBootValues: false,
    isProvisional: false,
    variables: Object.fromEntries(withoutValue.map((name) => [name, undefined])),
  });
  return keepLoadedEnv(varlock, schemaRoot);
}

/**
 * Give the next load the variables of the schema as they are now, while the
 * process has the env of `tests`. varlock compares each one with the text that it
 * gave to this process, so only those that a test changed count.
 */
export function requestVariables(tests: KeptEnv): void {
  if (tests.isLoaded()) {
    const variables = Object.fromEntries(loadedNames().map((name) => [name, process.env[name]]));
    requestLoad({ ...tests.request, variables });
  }
}

/**
 * Give the process the env of `tests`, and leave the variables that a test set. The
 * process can have that env already, such as after a build that ended at the same
 * time. Then a test can also have set a variable to its value in `ENV`.
 */
export function returnToTests(varlock: VarlockModules, tests: KeptEnv): void {
  if (!tests.isLoaded()) {
    const own = ownEnvironment(varlock);
    tests.load();
    for (const name of Object.keys(tests.graph.config)) {
      setVariable(process.env, name, own[name]);
    }
  }
  // The next command can have another schema.
  forgetSchema();
}

interface TestVariables {
  /** The env of the tests, with the variables that the setups set before. */
  tests: KeptEnv;
  /** Whether the config of the tests sets the variable `name`. */
  isOfConfig: (name: string) => boolean;
  /** Finds the variables that only have the text of an env file. */
  copiesOf: (variables: NodeJS.ProcessEnv) => ReadonlySet<string>;
}

/**
 * Load the env of the tests again when a global setup set variables of the
 * schema, such as the address of a test database. Vitest gives them to the
 * tests, so they win over the env files. Returns their names.
 *
 * A setup can also call `build()`, whose config sets variables for its own mode.
 * So as long as the process has that env, a variable that the config of the tests
 * sets too stays as it is.
 */
export function loadSetupVariables(
  varlock: VarlockModules,
  schemaRoot: string,
  { tests, isOfConfig, copiesOf }: TestVariables,
): Array<string> {
  const { config } = tests.graph;
  const added = variablesUntilNow(varlock);
  const copies = copiesOf(added);
  // Also when an env file has the name without a value, as a placeholder.
  const turnsValueOff = (name: string) => added[name] === '' && Boolean(loadedText(config[name]));
  const known = tests.request.variables;
  const isLoaded = tests.isLoaded();
  const names = Object.keys(added).filter(
    (name) =>
      Object.hasOwn(config, name) &&
      (!copies.has(name) || turnsValueOff(name)) &&
      (isLoaded || !isOfConfig(name)) &&
      !(name in known && added[name] === known[name]),
  );
  if (names.length > 0) {
    const variables = { ...known, ...Object.fromEntries(names.map((name) => [name, added[name]])) };
    // The copies of its values go over to the next env.
    tests.load();
    keepOtherVariables(varlock, () => {
      requestLoad({ ...tests.request, variables });
      varlock.integration.refreshVarlockEnv(schemaRoot);
    });
    recordLoad(varlock, schemaRoot, false);
  }
  return names;
}

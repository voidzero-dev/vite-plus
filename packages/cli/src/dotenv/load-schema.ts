import fs from 'node:fs';
import path from 'node:path';

import { hookError } from '../utils/error.ts';
import { displayRelative } from '../utils/path.ts';
import { textsOfFiles } from './copied-env.ts';
import { parseEnvGraph } from './env-graph.ts';
import type { LoadedEnvGraph, VarlockIntegration } from './integration.ts';
import {
  injectedItems,
  injectedText,
  knownPaths,
  loadedEnvironment,
  loadedPaths,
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
  forgetShownText,
  isLoadedValue,
  isTakenAway,
  keepCopies,
  loadedNames,
  recordAppliedGraph,
  recordFailedEnvironment,
  recordShownText,
  requestLoad,
} from './load-request.ts';
import { isSetByScript, ownEnvironment, testGraph } from './own-env.ts';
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
import { DOTENV_SCHEMA_FILE, environmentSelector } from './varlock.ts';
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
 * `undefined` when one of them deleted it.
 *
 * For the loaded schema, only its items count. `isOtherSchema` gives all
 * variables, because only varlock knows the items of the next schema.
 */
function variablesSetSince(
  varlock: VarlockModules,
  { isOtherSchema }: { isOtherSchema: boolean },
): NodeJS.ProcessEnv {
  const given = { ...varlock.userEnv(), ...currentLoadRequest()?.variables };
  const names = isOtherSchema
    ? Object.keys({ ...given, ...process.env }).filter((name) => !VARLOCK_VARIABLE.test(name))
    : loadedNames();
  const changed = names.filter(
    (name) => process.env[name] !== given[name] && isSetByScript(varlock, name),
  );
  return Object.fromEntries(changed.map((name) => [name, process.env[name]]));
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
    ...variablesSetSince(varlock, { isOtherSchema: true }),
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
  const copies = keepCopies(own);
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

/**
 * After a load for a test project, which is provisional, give the variables of its
 * `test.env` the values that they have without it. A plugin of the project can need one,
 * and the config of another project can copy it. The final load needs those of `test.env`,
 * also when varlock does not run again.
 */
function showTestEnv(
  { integration, userEnv }: VarlockModules,
  schemaRoot: string,
  wasHidden: boolean,
): void {
  const request = currentLoadRequest();
  const { variables, testEnv = {}, hidesTestEnv = false } = request ?? {};
  const graph = appliedGraph();
  if (
    request === undefined ||
    graph === undefined ||
    loadFailed(integration) ||
    !(wasHidden || hidesTestEnv)
  ) {
    return;
  }
  const given = { ...userEnv(), ...variables };
  const items = injectedItems(graph);
  const names = Object.keys(testEnv).filter((name) => Object.hasOwn(items, name));
  const files =
    hidesTestEnv && names.length > 0
      ? textsOfFiles(schemaRoot, loadedEnvironment(graph) ?? request.environment)
      : undefined;
  for (const name of names) {
    const text = injectedText(items[name], graph.settings);
    if (!hidesTestEnv) {
      setVariable(process.env, name, text);
      forgetShownText(graph, name);
    } else if (process.env[name] === text) {
      const file = files?.get(name);
      // varlock did not resolve it in this load, so a function would stay a text.
      const ownText = file?.isLiteral === true ? file.text : undefined;
      setVariable(process.env, name, given[name] ?? ownText);
      if (given[name] === undefined && ownText !== undefined) {
        recordShownText(name, ownText);
      }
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
  const environment = loadedEnvironment(adopted);
  // Without `@currentEnv` in one of the files, only a parent process selects one:
  // `vp dotenv exec --env`. The mode of this command decides, as without `varlock/auto-load`.
  const isOfParent =
    environment !== undefined &&
    environment !== mode &&
    environmentSelector(loadedPaths(adopted)) === undefined;
  const unknown = environment === undefined || isOfParent ? filesOfMode(adopted, mode) : [];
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
    isOfParent ||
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
  const added = variablesSetSince(varlock, { isOtherSchema });
  const hidden = hiddenVariables(previous);
  const wasHidden = previous?.hidesTestEnv === true;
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
        hidesTestEnv: isProvisional && wasHidden,
      });
      integration.ensureVarlockEnvFresh(schemaRoot);
    });
    restoreDeletedItems(varlock);
    showTestEnv(varlock, schemaRoot, wasHidden);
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
      hidesTestEnv: isProvisional,
    });
    if (previous === undefined) {
      loadFirst(varlock, schemaRoot, mode);
    } else {
      integration.refreshVarlockEnv(schemaRoot);
    }
  });
  showTestEnv(varlock, schemaRoot, false);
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

/** Load the schema in `schemaRoot` into this process. */
export function loadSchema(
  varlock: VarlockModules,
  schemaRoot: string,
  options: LoadOptions,
): void {
  resolveEnv(varlock, schemaRoot, options);
  if (loadFailed(varlock.integration)) {
    recordFailedEnvironment();
  }
  recordLoad(varlock, schemaRoot, options.outputHasSecrets === true);
}

/**
 * Run `action`, which can give this process another env, and keep the variables
 * that a script set since the last load.
 */
export function keepSetVariables(varlock: VarlockModules, action: () => void): void {
  const added = variablesSetSince(varlock, { isOtherSchema: true });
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
  const graph =
    currentLoadRequest() === undefined ? (parseEnvGraph(inherited) ?? testGraph()) : undefined;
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
  // Each load starts from the environment at the import. The test can have set these
  // variables before, and change them for the next command.
  const others = Object.entries(variablesSetSince(varlock, { isOtherSchema: true })).filter(
    ([name]) => !Object.hasOwn(graph.config, name),
  );
  // Before the import, a request would make the integration run varlock then.
  requestLoad({
    environment: loadedEnvironment(graph) ?? '',
    varlockDirectory: varlock.directory,
    allowsMissingBootValues: false,
    isProvisional: false,
    variables: {
      ...Object.fromEntries(withoutValue.map((name) => [name, undefined])),
      ...Object.fromEntries(others),
    },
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
    requestLoad({ ...tests.request, variables: { ...tests.request.variables, ...variables } });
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

// What the dotenv modules keep for the whole process.
//
// varlock's env is in `process.env` and on `globalThis`, so all configs of a
// process share it. They can come from several copies of Vite+: Vite loads the
// config of a package without `"type": "module"` with `require()`, which gets
// the CommonJS build, and other configs with `import`. Two packages can also
// have two installations. If each copy kept a state of its own, a config would
// take the values that another copy loaded for its own ones, also the secrets.
//
// The copies can have different versions. So keep what a field means, and make a
// new field optional: an older copy can create the object.

import type { AsyncLocalStorage } from 'node:async_hooks';

import type { ConfigEnv } from 'vite';

import type { JsonObject } from '../utils/json-value.ts';
import type { LoadedEnvGraph } from './integration.ts';
import { autoLoadedGraph } from './integration.ts';
import type { LoadRequest } from './load-request.ts';
import { startTestFile } from './test-env-setup.ts';
import type { TestEnvSource } from './test-env-sources.ts';
import type { VarlockModules } from './varlock-modules.ts';

/** The last load, when it failed. */
export interface FailedLoad {
  /** The environment after it. varlock wrote only the graph. */
  environment: Readonly<NodeJS.ProcessEnv>;
  /**
   * The texts that each item can get from server code or from a copy. varlock prints
   * no graph when a plugin of the schema ends it. Server code then has the last one.
   */
  texts?: ReadonlyMap<string, ReadonlySet<string>>;
  /** The text that varlock writes for each item whose value the user set. */
  overrides?: ReadonlyMap<string, string | undefined>;
}

/** The schema that this process has. */
export interface ProcessSchema {
  /** The directory that varlock loads from. */
  root: string;
  /** The modules that loaded it. */
  varlock: VarlockModules;
  /** Whether the next config can load another one (`allowOtherSchema`). */
  isReplaceable?: boolean;
}

/** What the test projects of a run take from its root config. */
export interface RootConfig {
  isSchemaOff: boolean;
  schemaRoot: string | undefined;
  mode: string;
}

interface ProcessState {
  /** The environment before vite.config.ts changed it. */
  startEnvironment: Readonly<NodeJS.ProcessEnv>;
  /** The env that `varlock/auto-load` loaded before that, if any. */
  startGraph?: LoadedEnvGraph;
  /** The variables that Vite+ added, because a cached `vp run` task hides them. */
  addedVariables: Set<string>;
  /** The modules of varlock. A second integration would keep an env of its own. */
  varlock?: Promise<VarlockModules>;
  schema?: ProcessSchema;
  isAutoLoaded?: boolean;
  rootConfig?: RootConfig;
  /** The config resolutions that have their dotenv plugins. */
  resolutions: WeakSet<ConfigEnv>;
  /** The last config that loads its schema. The next one waits for it. */
  lastCall: Promise<unknown>;
  /** What the varlock integration loads next. */
  request?: LoadRequest;
  /** The last graph that varlock wrote into `process.env`. */
  appliedGraph?: LoadedEnvGraph;
  /**
   * The texts that each item can have in `process.env` from the last load that
   * passed, and from the loads that failed after it: what varlock wrote, and what
   * a copy of the values or of the env files has.
   */
  loadedTexts: Map<string, Set<string>>;
  /** The texts that the user gave each item in all loads, also in those that failed. */
  textsOfUser?: Map<string, Set<string>>;
  /** The texts that varlock resolved for each item in all loads, without those of the user. */
  resolvedTexts?: Map<string, Set<string>>;
  failedLoad?: FailedLoad;
  /** What each graph added to `loadedTexts`. An env that comes back has the texts of its load. */
  textsOfGraphs?: WeakMap<LoadedEnvGraph, ReadonlyMap<string, ReadonlySet<string>>>;
  /** The copies that the process had with a graph whose values varlock does not write. */
  copies?: WeakMap<LoadedEnvGraph, NodeJS.ProcessEnv>;
  /** The builds in a test process that run now: what gives each one its env. */
  runningBuilds: Set<() => void>;
  /** The keys for `@encryptInjectedEnv` that varlock created for this process only. */
  temporaryKeys?: Set<string>;
  /** A digest of each value that the parent processes resolved, and whether it is a secret. */
  parentValues?: Readonly<JsonObject>;
  /** The results of the `loadEnv` that Vite+ exports. */
  loadEnvResults: WeakSet<object>;
  /** The configs that set variables in `test.env`. Their options have the index of the source. */
  testEnvSources?: Array<TestEnvSource>;
  /**
   * The variables that the configs of a test run set in `test.env` themselves, as
   * `NAME=text`, for each directory of a schema. varlock can find the same text for the
   * item in a file, and the config of a project with another schema can copy it.
   */
  ownTestEnv?: Map<string, Set<string>>;
  /** In a test worker, `true` for the code of a vite.config.ts function. */
  configScope?: AsyncLocalStorage<true>;
}

const PROCESS_STATE = Symbol.for('vite-plus:dotenv-process-state');

/** The state of this process. The first call records the environment. */
export function processState(): ProcessState {
  const holder: typeof globalThis & { [PROCESS_STATE]?: ProcessState } = globalThis;
  startTestFile();
  return (holder[PROCESS_STATE] ??= {
    startEnvironment: { ...process.env },
    startGraph: autoLoadedGraph(),
    addedVariables: new Set(),
    resolutions: new WeakSet(),
    lastCall: Promise.resolve(),
    loadedTexts: new Map(),
    runningBuilds: new Set(),
    loadEnvResults: new WeakSet(),
  });
}

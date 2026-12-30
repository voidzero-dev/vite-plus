import fs from 'node:fs';
import path from 'node:path';

import type { PluginOption } from 'vite';

import type { JsonValue } from '../utils/json-value.ts';

/** The variables in which varlock keeps the whole resolved graph and its settings. */
export const VARLOCK_VARIABLE = /^_{1,2}VARLOCK_/;

/**
 * Those of them that say what varlock did in a process, such as `__VARLOCK_ENV` with the
 * graph. The user sets none of them.
 */
export const STATE_VARIABLE = /^__VARLOCK_/;

/**
 * The variable that the integration sets for a build, and that stays after it.
 * With it, `ENV` refuses a public item with `@dynamic`, whose value only a
 * server has.
 */
export const BUILD_PHASE = '__VARLOCK_EXECUTION_PHASE';

/**
 * The variable that `vp test` sets for its workers when `__VARLOCK_ENV` has the
 * env of the tests: their Vite mode. Without a schema of the tests, a worker can
 * have the env of `varlock run` there.
 */
export const TEST_ENV_MARK = '__VARLOCK_TEST_ENV';

/** An item of the env graph that the integration loaded: the fields that Vite+ reads. */
export interface LoadedEnvItem {
  value?: JsonValue;
  /** The text of an array or an object value in `process.env`. */
  envStr?: string;
  isSensitive?: boolean;
  /** `false` when `@sensitive={preventLeaks=false}` allows the value in the output. */
  preventLeaks?: boolean;
  /** Whether `ENV` reads the value at run time, also for a public item. */
  isDynamic?: boolean;
  /** Set for an item with `@dynamic=boot`: a server gets its value when it starts. */
  boot?: { required: boolean };
}

/** A source of the env graph, such as an env file or the directory that holds the files. */
export interface LoadedEnvSource {
  /** The path of a file source, relative to `basePath` of the graph. */
  path?: string;
  enabled?: boolean;
}

/** The env graph that the integration loaded: the fields that Vite+ reads. */
export interface LoadedEnvGraph {
  config: Record<string, LoadedEnvItem>;
  /** The errors of the load, when it found some. */
  errors?: {
    /** The error of each item that has no valid value. */
    configItems?: Record<string, string>;
    /** The errors of the schema and the env files. varlock then resolves no value. */
    root?: Array<string>;
  };
  /** The directory that varlock loaded from. */
  basePath?: string;
  sources?: Array<LoadedEnvSource>;
  /** The files that varlock looked for and did not find, relative to `basePath`. */
  absentSourcePaths?: Array<string>;
  /** The items whose value comes from the environment of the process. */
  overrideKeys?: Array<string>;
  /** Set in the output of `varlock freeze`. */
  frozen?: boolean;
  settings?: {
    disableProcessEnvInjection?: boolean;
    encryptInjectedEnv?: boolean;
    injectUndefinedAsEmpty?: boolean;
  };
}

/** The options of `varlockVitePlugin()` that Vite+ sets. */
export interface VarlockPluginOptions {
  ssrInjectMode?: 'init-only' | 'auto-load' | 'resolved-env';
  rootDir?: string;
  /** The ids of modules that set up `ENV` first, as the entries of a build do. */
  ssrEntryModuleIds?: Array<string>;
}

/** The integration's exported load state: live bindings of its last load. */
export interface VarlockLoadState {
  /** The stderr output of the last load, when it failed. */
  varlockLastError: string | undefined;
  /** Undefined when no load has printed JSON yet. */
  varlockLoadedEnv: LoadedEnvGraph | undefined;
}

/**
 * The parts of `@varlock/vite-integration` that Vite+ uses.
 *
 * These types are local on purpose. The declarations of the integration
 * import `varlock`, an optional peer, and a type import from the integration
 * here would put that import in the published declarations of `vite-plus`,
 * which every project loads. `varlock-types.spec.ts` compares them with the
 * types of the integration.
 */
export interface VarlockIntegration extends VarlockLoadState {
  varlockVitePlugin: (options?: VarlockPluginOptions) => PluginOption;
  /** Load again when the loaded env is invalid, out of date, or from another directory. */
  ensureVarlockEnvFresh: (rootDir?: string) => boolean;
  /** Load again. */
  refreshVarlockEnv: (rootDir?: string) => void;
}

/**
 * The text of a resolved value, as varlock writes it to `process.env`, or
 * `undefined` for an item without a value. An array or an object always has
 * `envStr`.
 */
export function loadedText({ value, envStr }: LoadedEnvItem): string | undefined {
  return value === undefined || typeof value === 'object' ? envStr : (envStr ?? String(value));
}

/**
 * The text that varlock writes to `process.env` for `item` of a graph with
 * `settings`, or `undefined` when it takes the variable out.
 */
export function injectedText(
  item: LoadedEnvItem,
  settings?: LoadedEnvGraph['settings'],
): string | undefined {
  return loadedText(item) ?? (settings?.injectUndefinedAsEmpty === true ? '' : undefined);
}

/** The items of `graph` that varlock writes to `process.env`. */
export function injectedItems(graph: LoadedEnvGraph | undefined): LoadedEnvGraph['config'] {
  return graph?.settings?.disableProcessEnvInjection === true ? {} : (graph?.config ?? {});
}

/** Whether the integration writes the value of `item` into the code that reads `ENV`. */
export function isInlined({ isDynamic, isSensitive }: LoadedEnvItem): boolean {
  return !(isDynamic ?? isSensitive);
}

/** The env that vite.config.ts loaded with `varlock/auto-load`, if any. */
export function autoLoadedGraph(): LoadedEnvGraph | undefined {
  const holder: typeof globalThis & { __varlockLoadedEnv?: LoadedEnvGraph } = globalThis;
  const { __varlockLoadedEnv: graph } = holder;
  return graph;
}

/** Whether the last load reported errors, or did not run varlock at all. */
export function loadFailed(state: VarlockLoadState): boolean {
  return state.varlockLastError !== undefined || state.varlockLoadedEnv?.errors !== undefined;
}

function graphPaths(graph: LoadedEnvGraph, files: ReadonlyArray<string>): Array<string> {
  const { basePath } = graph;
  return basePath === undefined ? [] : files.map((file) => path.resolve(basePath, file));
}

/** The files that varlock loaded, the one with the highest precedence first. */
export function loadedPaths(graph: LoadedEnvGraph): Array<string> {
  const files = (graph.sources ?? []).filter((source) => source.enabled !== false);
  return graphPaths(
    graph,
    files.flatMap((source) => source.path ?? []),
  );
}

/**
 * The files that varlock looked for: the loaded ones, those that the user
 * switched off with `# @disable`, and those that do not exist.
 */
export function knownPaths(graph: LoadedEnvGraph): Array<string> {
  const { sources = [], absentSourcePaths = [] } = graph;
  const files = sources.flatMap((source) => source.path ?? []);
  return graphPaths(graph, [...files, ...absentSourcePaths]);
}

/**
 * The environment whose files varlock looked for, from `@currentEnv` or from
 * `--env`: the graph then has `.env.[name]` and `.env.[name].local`.
 */
export function loadedEnvironment(graph: LoadedEnvGraph): string | undefined {
  const files = new Set(knownPaths(graph).map((file) => path.basename(file)));
  for (const file of files) {
    const name = /^\.env\.(.+)\.local$/.exec(file)?.[1];
    if (name !== undefined && files.has(`.env.${name}`)) {
      return name;
    }
  }
  return undefined;
}

/** The env files of `environment` in `directory`: those that exist. */
export function environmentFiles(directory: string, environment: string): Array<string> {
  return [`.env.${environment}`, `.env.${environment}.local`].filter((file) =>
    fs.existsSync(path.join(directory, file)),
  );
}

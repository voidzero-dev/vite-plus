// The state between Vite+ and `varlock-exec.ts`: what the varlock integration
// loads next, and what it loaded last.

import type { LoadedEnvGraph } from './integration.ts';
import { loadedText } from './integration.ts';

/** What the varlock integration loads next. */
export interface LoadRequest {
  /** The environment for a schema without `@currentEnv`: the Vite mode. */
  environment: string;
  /** The directory from which the project reaches varlock. */
  varlockDirectory: string;
  /**
   * Whether a required item with `@dynamic=boot` can be without a value. The
   * schema says that the server gets it when it starts.
   */
  allowsMissingBootValues: boolean;
  /**
   * Whether the load is for a test project, which `vp test --project` can leave
   * out. Its errors stay silent until the project runs.
   */
  isProvisional: boolean;
  /**
   * The variables of the schema that vite.config.ts, a plugin, or a script set
   * after the first load. They win over the env files, as the variables of the
   * shell do. `undefined` takes a variable of the shell away.
   */
  variables: Readonly<NodeJS.ProcessEnv>;
  /**
   * The variables of `test.env`, for a load that the tests of a run use. They
   * win over all others there, as Vitest does it. `undefined` takes a variable
   * of the shell away.
   */
  testEnv?: Readonly<NodeJS.ProcessEnv>;
  /**
   * The graph of an earlier load, for a config that needs its env again. The
   * next load then takes it, without a run of varlock.
   */
  knownGraph?: LoadedEnvGraph;
}

let request: LoadRequest | undefined;
let applied: LoadedEnvGraph | undefined;
/** The texts of each item in the last load that passed, and in the loads that failed after it. */
const loadedTexts = new Map<string, Set<string>>();

function addTexts({ config }: LoadedEnvGraph): void {
  for (const [name, item] of Object.entries(config)) {
    const texts = loadedTexts.get(name) ?? new Set();
    // An item without a value is '' when the schema has `@injectUndefinedAsEmpty`.
    texts.add(loadedText(item) ?? '');
    loadedTexts.set(name, texts);
  }
}

/** Allow the varlock integration to load the schema, as `next` says. */
export function requestLoad(next: LoadRequest): void {
  request = next;
}

/** The last request, or `undefined` before the first load. */
export function currentLoadRequest(): LoadRequest | undefined {
  return request;
}

/** Record the graph whose values varlock writes into `process.env`. */
export function recordAppliedGraph(graph: LoadedEnvGraph): void {
  applied = graph;
  loadedTexts.clear();
  addTexts(graph);
}

/**
 * Record the graph of a load that failed. varlock leaves `process.env` as it is
 * then, but the next server module of `vp dev` that sets up `ENV` writes the
 * values of this graph.
 */
export function recordFailedGraph(graph: LoadedEnvGraph): void {
  addTexts(graph);
}

/** The names of the items that varlock can have written into `process.env`. */
export function loadedNames(): Array<string> {
  return [...loadedTexts.keys()];
}

/** Whether varlock can have written `text` for the item `name`, so that no config or script set it. */
export function hasLoadedText(name: string, text: string): boolean {
  return loadedTexts.get(name)?.has(text) === true;
}

/** The last graph that varlock wrote into `process.env`. A load that fails changes nothing there. */
export function appliedGraph(): LoadedEnvGraph | undefined {
  return applied;
}

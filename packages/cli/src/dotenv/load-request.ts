// The state between Vite+ and `varlock-exec.ts`: what the varlock integration
// loads next, and what it loaded last.

import type { LoadedEnvGraph } from './integration.ts';
import { injectedItems, injectedText } from './integration.ts';
import { processState } from './process-state.ts';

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
   * The variables that vite.config.ts, a plugin, or a script set after the first
   * load. They win over the env files, as the variables of the shell do.
   * `undefined` takes a variable of the shell away. varlock ignores those that
   * its schema does not have.
   */
  variables: Readonly<NodeJS.ProcessEnv>;
  /**
   * The variables of `test.env`, for a load that the tests of a run use. They
   * win over all others there, as Vitest does it. `undefined` takes a variable
   * of the shell away.
   */
  testEnv?: Readonly<NodeJS.ProcessEnv>;
  /**
   * In a test process, the variables that a global setup or a test set while
   * builds run, and that the values of this load replace. The tests get them
   * back when the build ends. For a load that failed, the variables that the
   * values of an earlier load replace.
   */
  hiddenVariables?: Readonly<NodeJS.ProcessEnv>;
  /**
   * The graph of an earlier load, for a config that needs its env again. The
   * next load then takes it, without a run of varlock.
   */
  knownGraph?: LoadedEnvGraph;
}

function addTexts(graph: LoadedEnvGraph): void {
  const { loadedTexts } = processState();
  for (const name of Object.keys(graph.config)) {
    loadedTexts.set(name, loadedTexts.get(name) ?? new Set());
  }
  for (const [name, item] of Object.entries(injectedItems(graph))) {
    const text = injectedText(item, graph.settings);
    if (text !== undefined) {
      loadedTexts.get(name)?.add(text);
    }
  }
}

/** Allow the varlock integration to load the schema, as `next` says. */
export function requestLoad(next: LoadRequest): void {
  processState().request = next;
}

/** The last request, or `undefined` before the first load. */
export function currentLoadRequest(): LoadRequest | undefined {
  return processState().request;
}

/** Record the graph whose values varlock writes into `process.env`. */
export function recordAppliedGraph(graph: LoadedEnvGraph): void {
  const state = processState();
  state.appliedGraph = graph;
  state.loadedTexts.clear();
  addTexts(graph);
}

/** Forget the last graph, whose values are no longer in `process.env`. */
export function forgetAppliedGraph(): void {
  const state = processState();
  state.appliedGraph = undefined;
  state.loadedTexts.clear();
}

/**
 * Record the graph of a load that failed. varlock leaves `process.env` as it is
 * then, but the next server module of `vp dev` that sets up `ENV` writes the
 * values of this graph.
 */
export function recordFailedGraph(graph: LoadedEnvGraph): void {
  addTexts(graph);
}

/** The names of the items in the last loads. */
export function loadedNames(): Array<string> {
  return [...processState().loadedTexts.keys()];
}

/** Whether varlock can have written `text` for the item `name`, so that no config or script set it. */
export function hasLoadedText(name: string, text: string): boolean {
  return processState().loadedTexts.get(name)?.has(text) === true;
}

/** Whether varlock took the variable `name` out of `process.env`, because its item has no value. */
export function isTakenAway(name: string): boolean {
  const graph = appliedGraph();
  const items = injectedItems(graph);
  return Object.hasOwn(items, name) && injectedText(items[name], graph?.settings) === undefined;
}

/** Whether `process.env` can have `value` for the item `name` from varlock. */
export function isLoadedValue(name: string, value: string | undefined): boolean {
  return value === undefined ? isTakenAway(name) : hasLoadedText(name, value);
}

/** The last graph that varlock wrote into `process.env`. A load that fails changes nothing there. */
export function appliedGraph(): LoadedEnvGraph | undefined {
  return processState().appliedGraph;
}

// The state between Vite+ and `varlock-exec.ts`: what the varlock integration
// loads next, and what it loaded last.

import { copiedTexts } from './env-file-texts.ts';
import type { LoadedEnvGraph } from './integration.ts';
import { injectedItems, injectedText, loadedText } from './integration.ts';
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
   * Whether `process.env` does not have the variables of `testEnv`. The config of
   * another test project can copy `process.env`, and must not get those of this one.
   */
  hidesTestEnv?: boolean;
  /**
   * In a test process, the variables that a global setup or a test set while
   * builds run, and that the values of this load replace. The tests get them
   * back when the build ends.
   */
  hiddenVariables?: Readonly<NodeJS.ProcessEnv>;
  /**
   * The graph of an earlier load, for a config that needs its env again. The
   * next load then takes it, without a run of varlock.
   */
  knownGraph?: LoadedEnvGraph;
}

/** The names of the items of `graph` that the user set. Vitest sets those of `test.env`. */
function namesOfUser({ config, overrideKeys = [] }: LoadedEnvGraph): Array<string> {
  const { testEnv = {} } = processState().request ?? {};
  return overrideKeys.filter((name) => Object.hasOwn(config, name) && testEnv[name] === undefined);
}

/**
 * The texts that each item of `graph` can have in `process.env` when no config or
 * script set the variable: what varlock writes, and what a copy has. A framework
 * can copy the env files after the load, as React Router does in its `config` hook
 * with `Object.assign(process.env, loadEnv(mode, root, ''))`.
 */
function textsOf(graph: LoadedEnvGraph, mode: string): ReadonlyMap<string, ReadonlySet<string>> {
  const texts = copiedTexts(graph, mode, new Set(namesOfUser(graph)));
  for (const [name, item] of Object.entries(injectedItems(graph))) {
    const text = injectedText(item, graph.settings);
    if (text !== undefined) {
      texts.get(name)?.add(text);
    }
  }
  return texts;
}

/** Record that `process.env` has `text` for the item `name` from a load, and not from the user. */
function recordResolvedText(name: string, text: string): void {
  const texts = (processState().resolvedTexts ??= new Map<string, Set<string>>());
  texts.set(name, new Set([...(texts.get(name) ?? []), text]));
}

/**
 * Record that `process.env` has `text` for the item `name` in place of the one that
 * `test.env` sets, until `forgetShownText`.
 */
export function recordShownText(name: string, text: string): void {
  recordResolvedText(name, text);
  processState().loadedTexts.get(name)?.add(text);
}

/** Record that the item `name` has its text in `graph` again. A script can now set the other one. */
export function forgetShownText(graph: LoadedEnvGraph, name: string): void {
  const state = processState();
  state.loadedTexts.set(name, new Set(state.textsOfGraphs?.get(graph)?.get(name)));
}

/** Record the texts of `graph`, and return them. */
function addTexts(graph: LoadedEnvGraph, mode: string): ReadonlyMap<string, ReadonlySet<string>> {
  const state = processState();
  state.textsOfGraphs ??= new WeakMap();
  const texts = state.textsOfGraphs.get(graph) ?? textsOf(graph, mode);
  state.textsOfGraphs.set(graph, texts);
  for (const [name, own] of texts) {
    state.loadedTexts.set(name, new Set([...(state.loadedTexts.get(name) ?? []), ...own]));
  }
  // `namesOfUser` leaves out those of `test.env`, which varlock did not resolve either.
  const ofUser = new Set(graph.overrideKeys);
  for (const [name, item] of Object.entries(injectedItems(graph))) {
    const text = injectedText(item, graph.settings);
    if (text !== undefined && !ofUser.has(name)) {
      recordResolvedText(name, text);
    }
  }
  state.textsOfUser ??= new Map();
  for (const name of namesOfUser(graph)) {
    const text = injectedText(graph.config[name], graph.settings);
    if (text !== undefined) {
      state.textsOfUser.set(name, new Set([...(state.textsOfUser.get(name) ?? []), text]));
    }
  }
  return texts;
}

/**
 * The text that varlock writes for each item of `graph` that the user set. With
 * `@injectUndefinedAsEmpty`, varlock writes an empty text for a value that it
 * refuses. That is not in the result: a test can set the variable back to it.
 */
function overridesOf(graph: LoadedEnvGraph): ReadonlyMap<string, string | undefined> {
  const items = injectedItems(graph);
  const names = graph.overrideKeys ?? [];
  return new Map(names.map((name) => [name, items[name] && loadedText(items[name])]));
}

/** Allow the varlock integration to load the schema, as `next` says. */
export function requestLoad(next: LoadRequest): void {
  processState().request = next;
}

/** The last request, or `undefined` before the first load. */
export function currentLoadRequest(): LoadRequest | undefined {
  return processState().request;
}

/**
 * Record the graph whose values varlock writes into `process.env`. `mode` is the
 * Vite mode of the config that has this env. `@currentEnv` can select another
 * name, also one that Vite refuses, such as `local`.
 */
export function recordAppliedGraph(graph: LoadedEnvGraph, mode: string): void {
  const state = processState();
  state.appliedGraph = graph;
  state.failedLoad = undefined;
  state.loadedTexts.clear();
  addTexts(graph, mode);
}

/** Forget the last graph, whose values are no longer in `process.env`. */
export function forgetAppliedGraph(): void {
  const state = processState();
  state.appliedGraph = undefined;
  state.loadedTexts.clear();
}

/**
 * Record a load that failed, and its graph, if any. varlock leaves `process.env` as
 * it is then, but the next server module of `vp dev` that sets up `ENV` writes the
 * values of the last graph that varlock printed.
 */
export function recordFailedLoad(graph: LoadedEnvGraph | undefined, mode: string): void {
  const state = processState();
  const environment = { ...(state.failedLoad?.environment ?? process.env) };
  // Since an earlier load that failed, server code can have written its values, and a
  // script can have changed a variable. The next request gets only the second one.
  for (const [name, value] of Object.entries(process.env)) {
    if (hasFailedValue(name, value)) {
      environment[name] = value;
    }
  }
  const texts = graph === undefined ? state.failedLoad?.texts : addTexts(graph, mode);
  state.failedLoad = { environment, texts, overrides: graph && overridesOf(graph) };
}

/** Record that the last load, which failed, got all variables that a script set until now. */
export function recordFailedEnvironment(): void {
  const state = processState();
  state.failedLoad = { ...state.failedLoad, environment: { ...process.env } };
}

/** Record that Vite+ itself set the variable `name`, so that it is no change of a script. */
export function recordOwnValue(name: string, value: string): void {
  const state = processState();
  if (state.failedLoad !== undefined) {
    const environment = { ...state.failedLoad.environment, [name]: value };
    state.failedLoad = { ...state.failedLoad, environment };
  }
}

/**
 * Whether the variable `name` has `value` since the last load, which failed: from
 * before it, from server code, which writes the values of that load, or from a copy
 * of its env files.
 */
export function hasFailedValue(name: string, value: string | undefined): boolean {
  const { failedLoad, request } = processState();
  if (failedLoad === undefined) {
    return false;
  }
  const { environment, texts, overrides } = failedLoad;
  if (value === environment[name] || value === undefined) {
    return value === environment[name];
  }
  if (overrides?.has(name)) {
    // varlock can have converted the text of the user.
    return value === overrides.get(name);
  }
  // When the variable had the text that this load got, a test can set it back now to a
  // text that the env file has too.
  const isSameText = environment[name] === request?.variables?.[name];
  return !isSameText && texts?.get(name)?.has(value) === true;
}

/** The names of the items in the last loads. */
export function loadedNames(): Array<string> {
  return [...processState().loadedTexts.keys()];
}

/**
 * Whether the item `name` can have `text` in `process.env` from varlock or from a
 * copy, so that no config or script set another value.
 */
export function hasLoadedText(name: string, text: string): boolean {
  return processState().loadedTexts.get(name)?.has(text) === true;
}

/** Whether the user gave the item `name` the value `text` in a load of this process. */
export function isTextOfUser(name: string, text: string): boolean {
  return processState().textsOfUser?.get(name)?.has(text) === true;
}

/** Whether varlock resolved `text` for the item `name` in a load of this process, also an earlier one. */
export function isResolvedText(name: string, text: string): boolean {
  return processState().resolvedTexts?.get(name)?.has(text) === true;
}

/** Whether varlock took the variable `name` out of `process.env`, because its item has no value. */
export function isTakenAway(name: string): boolean {
  const graph = appliedGraph();
  const items = injectedItems(graph);
  return Object.hasOwn(items, name) && injectedText(items[name], graph?.settings) === undefined;
}

/** Whether `process.env` can have `value` for the item `name` from varlock, or from a copy. */
export function isLoadedValue(name: string, value: string | undefined): boolean {
  return value === undefined ? isTakenAway(name) : hasLoadedText(name, value);
}

/**
 * Keep the copies that the process has with the last graph. With
 * `@disableProcessEnvInjection`, varlock does not write the values, so the copies
 * are the only ones there. `own` is the environment without them. Call the result
 * after the next load. It returns the copies for the env that the process has then:
 * those that it had with it before, and those of now whose text a copy of that env
 * has too.
 */
export function keepCopies(own: Readonly<NodeJS.ProcessEnv>): () => NodeJS.ProcessEnv {
  const state = processState();
  const last = state.appliedGraph;
  const names = last?.settings?.disableProcessEnvInjection === true ? loadedNames() : [];
  const copies = Object.fromEntries(
    names.flatMap((name) => {
      const text = process.env[name];
      return text !== undefined && text !== own[name] ? [[name, text]] : [];
    }),
  );
  state.copies ??= new WeakMap();
  if (last !== undefined) {
    state.copies.set(last, copies);
  }
  return () => {
    const same = Object.entries(copies).filter(([name, text]) => hasLoadedText(name, text));
    const known = state.appliedGraph && state.copies?.get(state.appliedGraph);
    return { ...Object.fromEntries(same), ...known };
  };
}

/** The last graph that varlock wrote into `process.env`. A load that fails changes nothing there. */
export function appliedGraph(): LoadedEnvGraph | undefined {
  return processState().appliedGraph;
}

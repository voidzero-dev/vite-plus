// The errors that varlock finds only for one environment, such as those of
// `.env.production`. A load for an environment has the errors of `.env` too.

import { textsIn } from './changed-values.ts';
import type { LoadedEnvGraph } from './integration.ts';
import { loadedPaths } from './integration.ts';
import { references } from './schema-items.ts';
import { statIfExists } from './varlock.ts';

/** The error of an item whose value refers to another one with an error of its own. */
const DEPENDENCY_ERROR = /^Dependency (\S+) is invalid/;
/** An error in the text of an item. The value of another one, to which it refers, has no effect. */
const TEXT_ERROR = /^ref\(\)|resolver function/;

/**
 * Finds the items with an `error` that a file of `graph` can cause which `common` does not have:
 * it sets the item, or one that the value refers to. With `@currentEnv`, both loads have the same
 * files, because varlock ignores `--env`.
 */
function ownErrorFinder(
  graph: LoadedEnvGraph,
  common: LoadedEnvGraph,
): (key: string, error: string) => boolean {
  const commonFiles = new Set(loadedPaths(common));
  // The one with the highest precedence is first.
  const loaded = loadedPaths(graph).map((file) => {
    const isOwn = !commonFiles.has(file);
    // Each item can be in a named pipe, such as the `.env` of 1Password.
    const isUnknown = isOwn && statIfExists(file)?.isFile() !== true;
    return { isOwn, isUnknown, texts: textsIn(file) };
  });
  // varlock takes no value from `KEY=`.
  const settersOf = (key: string) =>
    loaded.filter(({ isUnknown, texts }) => isUnknown || (texts.get(key) ?? '') !== '');
  const isOwnValue = (key: string, seen: Set<string>): boolean => {
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    const setters = settersOf(key);
    const text = setters[0]?.texts.get(key) ?? '';
    return (
      setters.some(({ isOwn }) => isOwn) || references(text).some((name) => isOwnValue(name, seen))
    );
  };
  return (key, error) =>
    TEXT_ERROR.test(error) ? settersOf(key).some(({ isOwn }) => isOwn) : isOwnValue(key, new Set());
}

/**
 * `graph`, the load of an environment, without the errors that come from the files of each
 * environment. `common` is the load without an environment, which has them too.
 */
export function environmentErrors(
  graph: LoadedEnvGraph | undefined,
  common: LoadedEnvGraph,
): LoadedEnvGraph | undefined {
  if (graph?.errors === undefined || common.errors === undefined) {
    return graph;
  }
  const { configItems = {}, root = [] } = graph.errors;
  const { configItems: commonItems = {}, root: commonRoot = [] } = common.errors;
  const isOwnError = ownErrorFinder(graph, common);
  const items = Object.entries(configItems).filter(([key, message]) => {
    const cause = DEPENDENCY_ERROR.exec(message)?.[1];
    if (cause !== undefined && Object.hasOwn(configItems, cause)) {
      return false;
    }
    // The same text can be about another value.
    return message !== commonItems[key] || isOwnError(key, message);
  });
  const others = root.filter((message) => !commonRoot.includes(message));
  const hasErrors = items.length > 0 || others.length > 0;
  return {
    ...graph,
    errors: hasErrors ? { configItems: Object.fromEntries(items), root: others } : undefined,
  };
}

// The items of a new schema whose value is another one than before. varlock and
// Vite do not read each text of an env file in the same way, and an `@currentEnv` or
// an `@import` in an env file can make varlock load other files than Vite.

import fs from 'node:fs';
import path from 'node:path';

import { displayRelative, realPath } from '../utils/path.ts';
import type { LoadedEnvGraph } from './integration.ts';
import { loadedPaths, loadedText } from './integration.ts';
import { itemValues, readValue, references } from './schema-items.ts';
import { statIfExists } from './varlock.ts';
import { readViteEnvFiles, withEnvironment } from './vite-env-files.ts';

/** A Vite mode without env files of its own. */
const NO_MODE = 'none';

/**
 * Whether a variable in the env files of `mode` refers to itself, also through
 * others, as in `HOST=${HOST}`. Without a value in the shell, `loadEnv` of Vite
 * can run without an end then.
 */
function hasCycle(directory: string, mode: string): boolean {
  const variables: NodeJS.Dict<string> = {};
  for (const file of readViteEnvFiles(directory, mode)) {
    Object.assign(variables, file.variables);
  }
  const known = new Set<string>();
  const leadsToItself = (key: string, before: ReadonlyArray<string>): boolean => {
    if (before.includes(key)) {
      return true;
    }
    if (known.has(key) || process.env[key]) {
      return false;
    }
    known.add(key);
    // Also `\$NAME`: Vite takes the backslash away, and then expands the text again.
    const names = variables[key]?.matchAll(/\$\{?([A-Za-z_]\w*)/g) ?? [];
    return Array.from(names).some(([, name]) => leadsToItself(name, [...before, key]));
  };
  return Object.keys(variables).some((key) => leadsToItself(key, []));
}

/** The files that decide about a value, when varlock and Vite do not load the same ones. */
export interface ChangedSource {
  /** The variable with the value: the item, or one that its value refers to. */
  key: string;
  /** The file from which varlock takes the value, when Vite does not load it. */
  taken?: string;
  /** The file from which Vite takes the value, when varlock does not load it. */
  left?: string;
}

/** An item whose value is another one than before. */
export interface ChangedItem {
  key: string;
  /** Without it, varlock reads the text of the same file in another way. */
  source?: ChangedSource | undefined;
}

/** `file` without links in its directory. An env file can be a link to another one. */
function pathInDirectory(file: string): string {
  return path.join(realPath(path.dirname(file)), path.basename(file));
}

/** The text behind the `=` of each variable in `file`. A read of a named pipe asks the user. */
export function textsIn(file: string): ReadonlyMap<string, string> {
  const isFile = statIfExists(file)?.isFile() === true;
  return itemValues(isFile ? fs.readFileSync(file, 'utf8') : '');
}

/** Finds the files that decide about a variable, as in `ChangedItem`. */
function sourceFinder(
  directory: string,
  graph: LoadedEnvGraph,
  mode: string,
): (key: string) => ChangedSource | undefined {
  // Both have the file with the highest precedence first.
  const loaded = loadedPaths(graph).map((file) => ({
    file: pathInDirectory(file),
    texts: textsIn(file),
  }));
  const read = readViteEnvFiles(directory, mode)
    .map(({ file, variables }) => ({ file: pathInDirectory(file), variables }))
    .toReversed();
  const nameOf = (file: string) => displayRelative(file, realPath(directory));
  const find = (key: string, before: ReadonlyArray<string>): ChangedSource | undefined => {
    // Both take a variable of the shell.
    if (before.includes(key) || Object.hasOwn(process.env, key)) {
      return undefined;
    }
    const setters = loaded.filter(({ texts }) => (texts.get(key) ?? '') !== '');
    const item = Object.hasOwn(graph.config, key) ? graph.config[key] : undefined;
    // An import can leave out an item of the file, so a plain text has to be the value. varlock
    // masks the value of a secret.
    const canGive = ({ texts }: { texts: ReadonlyMap<string, string> }) => {
      const { text, isComputed } = readValue(texts.get(key) ?? '');
      return item?.isSensitive === false && (isComputed || text === loadedText(item));
    };
    const taken = setters.find(canGive) ?? setters[0];
    const left = read.find(({ variables }) => Object.hasOwn(variables, key));
    const leftIndex = loaded.findIndex(({ file }) => file === left?.file);
    const isLeft = left !== undefined && leftIndex === -1;
    const isTaken =
      taken !== undefined &&
      !read.some(({ file }) => file === taken.file) &&
      (leftIndex === -1 || loaded.indexOf(taken) < leftIndex);
    const text = taken?.texts.get(key) ?? '';
    const isSameText = left !== undefined && textsIn(left.file).get(key) === text;
    if ((isLeft || isTaken) && !isSameText) {
      return {
        key,
        ...(isTaken ? { taken: nameOf(taken.file) } : null),
        ...(isLeft ? { left: nameOf(left.file) } : null),
      };
    }
    for (const name of references(text)) {
      const source = find(name, [...before, key]);
      if (source !== undefined) {
        return source;
      }
    }
    return undefined;
  };
  return (key) => find(key, []);
}

/**
 * The public items of `graph` for which Vite gives another text to the code of the
 * app in `directory`, in the mode `mode`. varlock masks the secrets in `graph`.
 */
export async function changedItems(
  directory: string,
  graph: LoadedEnvGraph,
  mode: string = NO_MODE,
): Promise<Array<ChangedItem>> {
  if (hasCycle(directory, mode)) {
    return [];
  }
  const { loadEnv } = await import('vite');
  const before = withEnvironment({ ...process.env }, () => loadEnv(mode, directory, ''));
  const errors = graph.errors?.configItems ?? {};
  const sourceOf = sourceFinder(directory, graph, mode);
  return Object.entries(graph.config).flatMap(([key, item]) =>
    Object.hasOwn(before, key) &&
    item.isSensitive === false &&
    !Object.hasOwn(errors, key) &&
    (loadedText(item) ?? '') !== before[key]
      ? [{ key, source: sourceOf(key) }]
      : [],
  );
}

// The texts that a variable gets when a config, a plugin, or a script copies the
// env files or the values of `ENV` into `process.env`.

import { loadEnv } from 'vite';

import type { LoadedEnvGraph } from './integration.ts';
import { loadedText } from './integration.ts';
import { envFileDirectories, startEnvironment } from './process-schema.ts';
import { readViteEnvFiles, withEnvironment } from './vite-env-files.ts';

/** A function, such as `exec("…")`, or a reference, such as `$PORT`. */
export const UNRESOLVED_TEXT = /^\w+\(|\$/;

/** The texts that a config can read for a variable in the env files of a directory. */
export interface FileTexts {
  /** The text in each file that sets it, the one with the lowest precedence first. */
  files: Array<{ file: string; text: string }>;
  /** The text that `loadEnv` gives, or `undefined` for a variable of the shell. */
  expanded: string | undefined;
}

export function textsInFiles(directory: string, mode: string): Map<string, FileTexts> {
  const texts = new Map<string, FileTexts>();
  const files = readViteEnvFiles(directory, mode);
  if (files.length === 0) {
    return texts;
  }
  const start = startEnvironment();
  // Vite replaces the references in a text, and other readers keep them. It refuses the
  // name `local`, which `@currentEnv` can select. The file with this name has no mode.
  const viteMode = mode === 'local' ? '' : mode;
  const expanded = withEnvironment({ ...start }, () => loadEnv(viteMode, directory, ''));
  for (const { file, variables } of files) {
    for (const [name, text = ''] of Object.entries(variables)) {
      const known = texts.get(name) ?? {
        files: [],
        expanded: name in start ? undefined : expanded[name],
      };
      known.files.push({ file, text });
      texts.set(name, known);
    }
  }
  return texts;
}

/**
 * The texts that a copy gives each item of `graph`. The copy has the value, as in
 * `process.env.KEY = ENV.KEY`, or the text of an env file of `mode`. The value of
 * an item in `setNames` is no copy: the user set the variable.
 *
 * A text of an earlier file changes what the app gets, so it counts as set on
 * purpose, also an empty one. The text of the last file is a copy: varlock can have
 * converted it, such as `1` for a boolean. An item without a value has the text of an
 * empty line, `KEY=`, or one that varlock did not take. And only varlock can resolve a
 * function or a reference.
 */
export function copiedTexts(
  graph: LoadedEnvGraph,
  mode: string,
  setNames: ReadonlySet<string>,
): Map<string, Set<string>> {
  const { basePath, config } = graph;
  const directories = basePath === undefined ? [] : envFileDirectories(basePath);
  const textsOfFiles = directories.map((directory) => textsInFiles(directory, mode));
  const copies = new Map<string, Set<string>>();
  for (const [name, item] of Object.entries(config)) {
    const known = new Set<string>();
    copies.set(name, known);
    // Vite sets `NODE_ENV` for a script that calls `build()`.
    if (name === 'NODE_ENV') {
      continue;
    }
    const value = loadedText(item);
    const isSet = setNames.has(name);
    if (value !== undefined && !isSet) {
      known.add(value);
    }
    for (const { files, expanded } of textsOfFiles.flatMap((texts) => texts.get(name) ?? [])) {
      const converted = isSet ? [] : [expanded, files.at(-1)?.text].filter(Boolean);
      for (const text of [expanded, ...files.map((file) => file.text)]) {
        const isCopy = (candidate: string) =>
          value === undefined || UNRESOLVED_TEXT.test(candidate) || converted.includes(candidate);
        if (text !== undefined && isCopy(text)) {
          known.add(text);
        }
      }
    }
  }
  return copies;
}

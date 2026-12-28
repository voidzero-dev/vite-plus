// The variables that vite.config.ts copies from the env files into
// `process.env`, as in `Object.assign(process.env, loadEnv(mode, process.cwd(), ''))`.

import path from 'node:path';

import type { ResolvedConfig } from 'vite';

import { displayRelative, realPath } from '../utils/path.ts';
import type { FileTexts } from './env-file-texts.ts';
import { textsInFiles, UNRESOLVED_TEXT } from './env-file-texts.ts';
import type { LoadedEnvGraph } from './integration.ts';
import { autoLoadedGraph, injectedText, loadedEnvironment } from './integration.ts';
import { appliedGraph, currentLoadRequest, recordOwnValue } from './load-request.ts';
import {
  envFileDirectories,
  loadedSchema,
  loadedSchemaRoot,
  schemaFiles,
  startEnvironment,
} from './process-schema.ts';
import { processState } from './process-state.ts';
import { itemValues } from './schema-items.ts';
import { hiddenVariable } from './task-env.ts';
import { DOTENV_SCHEMA_FILE, environmentSelector, readSchemas } from './varlock.ts';
import { warnOnce } from './warn-once.ts';

/** A copy of an env file that has no effect, because another file overrides that file. */
export interface OverriddenCopy {
  name: string;
  /** The file that has the value of the copy. */
  file: string;
  /** The file whose value the app gets. */
  decides: string;
}

/**
 * Remove the variables that the config copied from the env files, so that
 * varlock reads the files itself. A copy counts as a variable of the shell: it
 * wins over the files of the environment that the schema selects, and a
 * function or a reference in it stays a text.
 *
 * A variable that the config sets itself can have the same text as an env
 * file, and looks like a copy. So the result has the copies that change what
 * the app gets.
 */
export function removeCopiedVariables(schemaRoot: string, mode: string): Array<OverriddenCopy> {
  const start = startEnvironment();
  const graph = appliedGraph() ?? autoLoadedGraph();
  const applied = graph?.config ?? {};
  const given = { ...loadedSchema()?.varlock.userEnv(), ...currentLoadRequest()?.variables };
  const overridden: Array<OverriddenCopy> = [];
  for (const directory of envFileDirectories(schemaRoot)) {
    for (const [name, { files, expanded }] of textsInFiles(directory, mode)) {
      const value = process.env[name];
      const copied = files.find(({ text }) => text === value);
      // Vite sets `NODE_ENV` for a script that calls `build()`.
      if (
        value === undefined ||
        (copied === undefined && value !== expanded) ||
        name === 'NODE_ENV'
      ) {
        continue;
      }
      const isFromShell = value === start[name] && !UNRESOLVED_TEXT.test(value);
      const loaded = name in applied ? injectedText(applied[name], graph?.settings) : undefined;
      if (isFromShell || value === loaded) {
        continue;
      }
      // varlock writes nothing when this config uses the env that is loaded.
      // When the last load got another text from a script, or failed after a script
      // took the variable away, it has to load again.
      const isWithout = name in given && processState().failedLoad !== undefined;
      if (loaded === undefined || given[name] !== undefined || isWithout) {
        delete process.env[name];
      } else {
        process.env[name] = loaded;
        recordOwnValue(name, loaded);
      }
      const last = files.at(-1);
      if (copied && last && value !== expanded && value !== last.text) {
        overridden.push({ name, file: copied.file, decides: last.file });
      }
    }
  }
  return overridden;
}

/**
 * The names of `variables` that have a text of an env file that only varlock can
 * resolve. An empty text is one: varlock can read it as no value.
 */
export function unresolvedCopies(
  variables: Readonly<NodeJS.ProcessEnv>,
  schemaRoot: string,
  mode: string,
): Set<string> {
  const copies = new Set<string>();
  const isUnresolved = (name: string) =>
    variables[name] === '' || UNRESOLVED_TEXT.test(variables[name] ?? '');
  if (Object.keys(variables).some(isUnresolved)) {
    for (const directory of envFileDirectories(schemaRoot)) {
      for (const [name, { files }] of textsInFiles(directory, mode)) {
        if (isUnresolved(name) && files.some(({ text }) => text === variables[name])) {
          copies.add(name);
        }
      }
    }
  }
  return copies;
}

/** `$NAME`, `${NAME}`, or `${NAME:-text}`, as Vite reads them. */
const REFERENCE = /(?<!\\)\$\{?([A-Za-z_]\w*)/g;

/**
 * Whether `loadEnv` cannot resolve a reference in the text of the variable `name`: to a
 * function, to an item that only the schema has, or to a variable that a cached task hides.
 */
function losesReference(name: string, texts: ReadonlyMap<string, FileTexts>): boolean {
  const start = startEnvironment();
  const seen = new Set<string>();
  const isLost = (key: string): boolean => {
    if (key in start || seen.has(key)) {
      return false;
    }
    seen.add(key);
    const text = texts.get(key)?.files.at(-1)?.text;
    // varlock reads an empty text as no value too.
    return (
      !text || /^\w+\(/.test(text) || hiddenVariable(key) !== undefined || hasLostReference(text)
    );
  };
  const hasLostReference = (text: string) =>
    Array.from(text.matchAll(REFERENCE), ([, key]) => key).some(isLost);
  seen.add(name);
  return hasLostReference(texts.get(name)?.files.at(-1)?.text ?? '');
}

/**
 * The names of the files in a full result of `loadEnv`, or none when `isIncluded` does
 * not have them all. The result for the mode `''` has those of the first two files.
 */
function fullResult(
  texts: ReadonlyMap<string, FileTexts>,
  isIncluded: (name: string) => boolean,
): ReadonlySet<string> {
  const names = [...texts.keys()];
  const withoutMode = names.filter((name) =>
    texts.get(name)?.files.some(({ file }) => /^\.env(?:\.local)?$/.test(path.basename(file))),
  );
  return new Set([names, withoutMode].find((result) => result.every(isIncluded)));
}

/**
 * The variables of `testEnv`, which a config sets in `test.env`, as varlock gets them. A
 * variable of `test.env` wins over all others, so one that has the same text as a file is
 * not always a copy: a global setup can set another value, and varlock reads `KEY=` in a
 * file as no value. These variables are not in the result:
 *
 * - Each text of a file in a result of `loadEnv`. For the `loadEnv` that Vite+ exports,
 *   that is an object which a config has as its `test.env` (`recordTestEnv`). In the other
 *   cases, `testEnv` has all variables of the shell and of the files, as
 *   `loadEnv(mode, directory, '')` gives them.
 * - A function or a reference, which only varlock can resolve, or what `loadEnv` made of
 *   it, but not an empty text.
 *
 * A variable is `undefined` when varlock has to read the file in place of the shell: one of
 * the second kind for which `shell` has another text, and one with the text that the file
 * gives varlock. varlock finds the type of `false` or `[a, b]` in a file, but not in a
 * variable.
 */
export function withoutCopies(
  testEnv: Readonly<NodeJS.ProcessEnv>,
  schemaRoot: string,
  mode: string,
  shell: Readonly<NodeJS.ProcessEnv>,
): NodeJS.ProcessEnv {
  const own = { ...testEnv };
  const start = startEnvironment();
  // `loadEnv(mode, directory, '')` prefers the shell. In a cached task, it does
  // not see a variable that the task hides, and gives the text of the file.
  const hasShell = Object.keys(start).every((name) => name in own);
  const isInTestEnv = (name: string) => name in testEnv;
  const ofVitePlus = [...processState().testEnvResults.values()].filter((names) =>
    [...names].every(isInTestEnv),
  );
  const directories = Object.keys(own).length > 0 ? envFileDirectories(schemaRoot) : [];
  for (const directory of directories) {
    const texts = textsInFiles(directory, mode);
    const results = hasShell ? [...ofVitePlus, fullResult(texts, isInTestEnv)] : ofVitePlus;
    for (const [name, { files, expanded }] of texts) {
      const value = own[name];
      if (value === undefined) {
        continue;
      }
      const last = files.at(-1)?.text;
      const isFromLoadEnv = results.some((names) => names.has(name));
      const isResult = isFromLoadEnv && (value === expanded || value === last);
      const isUnresolved =
        UNRESOLVED_TEXT.test(value) ||
        (value !== '' && value === expanded && losesReference(name, texts));
      const isText = value === expanded || files.some(({ text }) => text === value);
      if (!isResult && !(isUnresolved && isText)) {
        continue;
      }
      const ofShell =
        hasShell && isFromLoadEnv && !(name in start)
          ? undefined
          : (shell[name] ?? hiddenVariable(name));
      if (ofShell === undefined || ofShell === value) {
        delete own[name];
      } else if (isUnresolved) {
        own[name] = undefined;
      }
    }
  }
  const environment = environmentOf(schemaRoot, mode);
  if (environment !== undefined && Object.keys(own).length > 0) {
    for (const [name, file] of textsOfFiles(schemaRoot, environment)) {
      if (file?.isLiteral === true && file.text === own[name]) {
        own[name] = undefined;
      }
    }
  }
  return own;
}

/**
 * The environment whose files varlock loads for `mode`, or `undefined` when only a load can
 * tell, because the schema has `@currentEnv`.
 */
export function environmentOf(schemaRoot: string, mode: string): string | undefined {
  const isLoaded = loadedSchemaRoot() === schemaRoot && currentLoadRequest()?.environment === mode;
  const graph = isLoaded ? appliedGraph() : undefined;
  if (graph !== undefined) {
    return loadedEnvironment(graph) ?? mode;
  }
  return environmentSelector(schemaFiles(schemaRoot)) === undefined ? mode : undefined;
}

/** The text of a file that decides about an item. */
interface DecidingText {
  /** The text, as `loadEnv` gives it. */
  text: string;
  /** Whether the file has the same text, without a function or a reference. */
  isLiteral: boolean;
}

/**
 * The text that each item has from the env files of `environment`. `undefined` for an item
 * with a value in a schema that wins over the file. An empty text is no value for varlock.
 */
export function textsOfFiles(
  schemaRoot: string,
  environment: string,
): ReadonlyMap<string, DecidingText | undefined> {
  const result = new Map<string, DecidingText | undefined>();
  for (const directory of envFileDirectories(schemaRoot)) {
    for (const [name, { files, expanded }] of textsInFiles(directory, environment)) {
      const last = files.at(-1)?.text;
      const text = expanded ?? last;
      if (text && !result.has(name)) {
        result.set(name, { text, isLiteral: text === last && !UNRESOLVED_TEXT.test(text) });
      }
    }
    for (const { schema } of readSchemas([path.join(directory, DOTENV_SCHEMA_FILE)])) {
      for (const [name, text] of itemValues(schema)) {
        if (text !== '' && !result.has(name)) {
          result.set(name, undefined);
        }
      }
    }
  }
  return result;
}

/** Say which variables of vite.config.ts have no effect, because they are copies. */
export function warnAboutCopies(
  config: ResolvedConfig,
  copies: ReadonlyArray<OverriddenCopy>,
  graph: LoadedEnvGraph | undefined,
): void {
  const environment = graph === undefined ? undefined : loadedEnvironment(graph);
  // `@currentEnv` can select other files than the mode. That has its own warning.
  if (environment !== undefined && environment !== config.mode) {
    return;
  }
  const root = realPath(config.root);
  const names = new Map<string, Array<string>>();
  for (const { name, file, decides } of copies) {
    const [copy, other] = [file, decides].map((target) => displayRelative(target, root));
    const files = `to the text of ${copy}. That counts as a copy of the file, so ${other} decides.`;
    names.set(files, [...(names.get(files) ?? []), name]);
  }
  for (const [files, keys] of names) {
    warnOnce(
      config,
      `vite.config.ts sets ${keys.join(', ')} ${files} Remove the copy, or set the variable in the shell to override the env files.`,
    );
  }
}

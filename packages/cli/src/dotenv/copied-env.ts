// The variables that vite.config.ts copies from the env files into
// `process.env`, as in `Object.assign(process.env, loadEnv(mode, process.cwd(), ''))`.

import type { ResolvedConfig } from 'vite';
import { loadEnv } from 'vite';

import { displayRelative, realPath } from '../utils/path.ts';
import type { LoadedEnvGraph } from './integration.ts';
import { autoLoadedGraph, loadedEnvironment, loadedText } from './integration.ts';
import { appliedGraph, currentLoadRequest } from './load-request.ts';
import { envFileDirectories, loadedSchema, startEnvironment } from './process-schema.ts';
import { hiddenVariable } from './task-env.ts';
import { readViteEnvFiles, withEnvironment } from './vite-env-files.ts';
import { warnOnce } from './warn-once.ts';

/** A function, such as `exec("…")`, or a reference, such as `$PORT`. */
const UNRESOLVED_TEXT = /^\w+\(|\$/;

/** The texts that a config can read for a variable in the env files of a directory. */
interface FileTexts {
  /** The text in each file that sets it, the one with the lowest precedence first. */
  files: Array<{ file: string; text: string }>;
  /** The text that `loadEnv` gives, or `undefined` for a variable of the shell. */
  expanded: string | undefined;
}

function textsInFiles(directory: string, mode: string): Map<string, FileTexts> {
  const texts = new Map<string, FileTexts>();
  const files = readViteEnvFiles(directory, mode);
  if (files.length === 0) {
    return texts;
  }
  const start = startEnvironment();
  // Vite replaces the references in a text, and other readers keep them.
  const expanded = withEnvironment({ ...start }, () => loadEnv(mode, directory, ''));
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
  const applied = (appliedGraph() ?? autoLoadedGraph())?.config ?? {};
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
      const loaded = name in applied ? loadedText(applied[name]) : undefined;
      if (isFromShell || value === loaded) {
        continue;
      }
      // varlock writes nothing when this config uses the env that is loaded.
      // When the last load got another text from a script, it has to load again.
      if (loaded === undefined || given[name] !== undefined) {
        delete process.env[name];
      } else {
        process.env[name] = loaded;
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
 * resolve. An empty text is one, because varlock can read it as no value. But when
 * a file that decides has another text, the empty one turns that value off.
 */
export function unresolvedCopies(
  variables: Readonly<NodeJS.ProcessEnv>,
  schemaRoot: string,
  mode: string,
): Set<string> {
  const names = Object.keys(variables).filter(
    (name) => variables[name] === '' || UNRESOLVED_TEXT.test(variables[name] ?? ''),
  );
  if (names.length === 0) {
    return new Set();
  }
  const directories = envFileDirectories(schemaRoot).map((directory) =>
    textsInFiles(directory, mode),
  );
  const copies = names.filter((name) => {
    const sources = directories.flatMap((texts) => texts.get(name) ?? []);
    return variables[name] === ''
      ? sources.length > 0 && sources.every(({ files }) => files.at(-1)?.text === '')
      : sources.some(({ files }) => files.some(({ text }) => text === variables[name]));
  });
  return new Set(copies);
}

/**
 * The variables of `testEnv`, which a config sets in `test.env`, without the
 * copies of the env files, such as the result of `loadEnv`. A text stays when
 * it changes what the tests get: a file with a higher precedence, or `shell`,
 * has another one.
 *
 * Only varlock can resolve a function or a reference. When `shell` has another
 * text, such a variable is `undefined`, so varlock gets the one of the file.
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
  const isFromLoadEnv = Object.keys(start).every((name) => name in own);
  const directories = Object.keys(own).length > 0 ? envFileDirectories(schemaRoot) : [];
  for (const directory of directories) {
    for (const [name, { files, expanded }] of textsInFiles(directory, mode)) {
      const value = own[name];
      if (value === undefined) {
        continue;
      }
      const isResult = value === expanded || value === files.at(-1)?.text;
      const isUnresolved = UNRESOLVED_TEXT.test(value);
      if (!isResult && !(isUnresolved && files.some(({ text }) => text === value))) {
        continue;
      }
      const ofShell =
        isFromLoadEnv && !(name in start) ? undefined : (shell[name] ?? hiddenVariable(name));
      if (ofShell === undefined || ofShell === value) {
        delete own[name];
      } else if (isUnresolved) {
        own[name] = undefined;
      }
    }
  }
  return own;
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

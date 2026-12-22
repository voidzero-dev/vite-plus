// The variables that vite.config.ts copies from the env files into
// `process.env`, as in `Object.assign(process.env, loadEnv(mode, process.cwd(), ''))`.

import { loadEnv } from 'vite';

import { loadedText } from './integration.ts';
import { appliedGraph } from './load-request.ts';
import { envFileDirectories, startEnvironment } from './process-schema.ts';
import { readEnvFiles } from './vite-env-files.ts';

/** A function, such as `exec("…")`, or a reference, such as `$PORT`. */
const UNRESOLVED_TEXT = /^\w+\(|\$/;

/** What `loadEnv` read before the config changed `process.env`. */
function loadEnvAtStart(directory: string, mode: string): Record<string, string> {
  const environment = process.env;
  try {
    process.env = { ...startEnvironment() };
    return loadEnv(mode, directory, '');
  } finally {
    process.env = environment;
  }
}

/** The texts that a config can read for each variable in the env files of `directory`. */
function textsInFiles(directory: string, mode: string): Map<string, Set<string>> {
  const texts = new Map<string, Set<string>>();
  const files = readEnvFiles(directory, mode);
  if (files.length === 0) {
    return texts;
  }
  // Vite replaces the references in a text, and other readers keep them. For a
  // variable of the shell, `loadEnv` gives no text of a file.
  const expanded = loadEnvAtStart(directory, mode);
  for (const { variables } of files) {
    for (const [name, text = ''] of Object.entries(variables)) {
      const known = texts.get(name) ?? new Set(name in startEnvironment() ? [] : [expanded[name]]);
      texts.set(name, known.add(text));
    }
  }
  return texts;
}

/**
 * Remove the variables that the config copied from the env files, so that
 * varlock reads the files itself. A copy counts as a variable of the shell: it
 * wins over the files of the environment that the schema selects, and a
 * function or a reference in it stays a text.
 */
export function removeCopiedVariables(schemaRoot: string, mode: string): void {
  const start = startEnvironment();
  const applied = appliedGraph()?.config ?? {};
  for (const directory of envFileDirectories(schemaRoot)) {
    for (const [name, texts] of textsInFiles(directory, mode)) {
      const value = process.env[name];
      if (value === undefined || !texts.has(value)) {
        continue;
      }
      const isFromShell = value === start[name] && !UNRESOLVED_TEXT.test(value);
      const isFromVarlock = name in applied && value === loadedText(applied[name]);
      if (!isFromShell && !isFromVarlock) {
        delete process.env[name];
      }
    }
  }
}

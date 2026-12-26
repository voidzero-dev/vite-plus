// The items of a new schema whose value is another one than before. varlock and
// Vite do not read each text of an env file in the same way.

import type { LoadedEnvGraph } from './integration.ts';
import { loadedText } from './integration.ts';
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

/**
 * The public items of `graph` for which Vite gives another text to the code of the
 * app in `directory`, in the mode `mode`. varlock masks the secrets in `graph`.
 */
export async function changedItems(
  directory: string,
  graph: LoadedEnvGraph,
  mode: string = NO_MODE,
): Promise<Array<string>> {
  if (hasCycle(directory, mode)) {
    return [];
  }
  const { loadEnv } = await import('vite');
  const before = withEnvironment({ ...process.env }, () => loadEnv(mode, directory, ''));
  const errors = graph.errors?.configItems ?? {};
  return Object.entries(graph.config).flatMap(([key, item]) =>
    Object.hasOwn(before, key) &&
    item.isSensitive === false &&
    !Object.hasOwn(errors, key) &&
    (loadedText(item) ?? '') !== before[key]
      ? [key]
      : [],
  );
}

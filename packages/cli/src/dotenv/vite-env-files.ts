// The env files that Vite reads for `import.meta.env`, which varlock can leave out.

import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

import type { UserConfig } from 'vite';

import { displayRelative, realPath } from '../utils/path.ts';
import type { LoadedEnvGraph } from './integration.ts';
import { absentPaths, loadedPaths } from './integration.ts';
import { DOTENV_SCHEMA_FILE } from './varlock.ts';

/** The options that select the env files. A resolved config has them too. */
export interface EnvFileOptions {
  root: string;
  envDir?: string | false | undefined;
  mode: string;
}

/** An env file that Vite reads. */
export interface ViteEnvFile {
  /** The path, relative to the root. */
  name: string;
  keys: ReadonlySet<string>;
  /** Whether varlock loaded it too. */
  isLoaded: boolean;
}

/** Run `action` with `environment` as `process.env`, which also gets the changes of `action`. */
export function withEnvironment<T>(environment: NodeJS.ProcessEnv, action: () => T): T {
  const before = process.env;
  try {
    process.env = environment;
    return action();
  } finally {
    process.env = before;
  }
}

/** The env files in `directory` that Vite reads for `mode`, the one with the lowest precedence first. */
export function readViteEnvFiles(
  directory: string,
  mode: string,
): Array<{ file: string; variables: NodeJS.Dict<string> }> {
  return ['.env', '.env.local', `.env.${mode}`, `.env.${mode}.local`].flatMap((name) => {
    const file = path.join(directory, name);
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true
      ? [{ file, variables: parseEnv(fs.readFileSync(file, 'utf8')) }]
      : [];
  });
}

/** The env files that exist in the `envDir` of a config, or else in its root. */
export function viteEnvFiles(
  { root, envDir, mode }: EnvFileOptions,
  graph: LoadedEnvGraph | undefined,
): Array<ViteEnvFile> {
  if (envDir === false) {
    return [];
  }
  const loaded = new Set((graph === undefined ? [] : loadedPaths(graph)).map(realPath));
  return readViteEnvFiles(path.resolve(root, envDir ?? ''), mode).map(({ file, variables }) => ({
    name: displayRelative(file, root),
    keys: new Set(Object.keys(variables)),
    isLoaded: loaded.has(realPath(file)),
  }));
}

/**
 * Says that varlock did not look in the `envDir` of a config, which has env
 * files: the schema is in the root, and varlock looks for env files next to it.
 */
export function unloadedEnvDir(
  options: EnvFileOptions,
  graph: LoadedEnvGraph | undefined,
): string | undefined {
  const { root, envDir } = options;
  const known = graph === undefined ? [] : [...loadedPaths(graph), ...absentPaths(graph)];
  if (envDir === false || known.length === 0) {
    return undefined;
  }
  const directory = realPath(path.resolve(root, envDir ?? ''));
  const files = viteEnvFiles(options, graph);
  if (files.length === 0 || known.some((file) => realPath(path.dirname(file)) === directory)) {
    return undefined;
  }
  const names = files.map(({ name }) => name).join(' and ');
  return `varlock does not load ${names}, because ${DOTENV_SCHEMA_FILE} is in another directory. Move ${DOTENV_SCHEMA_FILE} to the directory of ${files.length === 1 ? 'that file' : 'those files'}, or add that directory to \`varlock.loadPath\` in package.json.`;
}

/** The prefixes of the keys in `import.meta.env`. */
export function envPrefixes({ envPrefix = 'VITE_' }: Pick<UserConfig, 'envPrefix'>): Array<string> {
  return [envPrefix].flat();
}

/** The keys of `import.meta.env` that Vite sets itself. */
export const VITE_KEYS: ReadonlySet<string> = new Set(['BASE_URL', 'DEV', 'MODE', 'PROD', 'SSR']);

/** Whether Vite gives a variable with the name `key` to client code. */
export function isClientKey(key: string, config: Pick<UserConfig, 'envPrefix'>): boolean {
  return !VITE_KEYS.has(key) && envPrefixes(config).some((prefix) => key.startsWith(prefix));
}

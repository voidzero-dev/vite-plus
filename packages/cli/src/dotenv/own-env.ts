// The env of a config without the values of a schema that another config of this
// process loaded: another build of a script, a project of the same test run, or
// the config before a restart. varlock wrote the values into `process.env`.

import { loadEnv as viteLoadEnv } from 'vite';

import { realPath } from '../utils/path.ts';
import { currentLoadRequest, hasLoadedText, loadedNames } from './load-request.ts';
import type { TestProjects } from './process-schema.ts';
import {
  envFileDirectories,
  forgetSchema,
  isAutoLoaded,
  loadedSchema,
  usedSchemas,
} from './process-schema.ts';
import type { VarlockModules } from './varlock-modules.ts';
import { envPrefixes, isClientKey, withEnvironment } from './vite-env-files.ts';
import type { ClientEnvConfig } from './vite5.ts';

/** The environment of this process without the values that `varlock` added. */
function ownEnvironment({ userEnv }: VarlockModules): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  // The config that loaded the schema can have set variables too.
  const before = { ...userEnv(), ...currentLoadRequest()?.variables };
  const restore = (key: string) => {
    if (before[key] === undefined) {
      delete environment[key];
    } else {
      environment[key] = before[key];
    }
  };
  for (const key of loadedNames()) {
    const value = environment[key];
    // The config file can have set another value after the load.
    if (value !== undefined && hasLoadedText(key, value)) {
      restore(key);
    }
  }
  // The whole graph.
  restore('__VARLOCK_ENV');
  return environment;
}

/** The variables that Vite's `loadEnv` copies from the env files into `process.env`. */
const COPIED_BY_VITE = ['VITE_USER_NODE_ENV', 'BROWSER', 'BROWSER_ARGS'];

/**
 * Vite's `loadEnv` for vite.config.ts. It reads the env files and the shell,
 * and not the values that varlock resolved for an earlier config of the
 * process. So a config gets the same result in the first build of a script and
 * in the next ones, and after a restart of `vp dev`.
 *
 * A config that imports `varlock/auto-load` asks for the resolved values.
 */
export const loadEnv: typeof viteLoadEnv = (mode, envDir, prefixes) => {
  const schema = loadedSchema();
  const isResolved =
    isAutoLoaded() &&
    schema !== undefined &&
    (envDir === false || envFileDirectories(schema.root).includes(realPath(envDir)));
  if (schema === undefined || isResolved) {
    return viteLoadEnv(mode, envDir, prefixes);
  }
  const own = ownEnvironment(schema.varlock);
  const env = withEnvironment(own, () => viteLoadEnv(mode, envDir, prefixes));
  for (const name of COPIED_BY_VITE) {
    if (own[name] !== undefined) {
      process.env[name] = own[name];
    }
  }
  return env;
};

/**
 * Give the client env of `config` its own values. Vite's `loadEnv` prefers a
 * key in `process.env` to the env files of the config.
 */
export function restoreClientEnv(config: ClientEnvConfig): void {
  const { env, envDir, mode } = config;
  const schema = loadedSchema();
  if (schema === undefined) {
    return;
  }
  const own = withEnvironment(ownEnvironment(schema.varlock), () =>
    viteLoadEnv(mode, envDir, envPrefixes(config)),
  );
  for (const key of Object.keys(env)) {
    if (isClientKey(key, config)) {
      delete env[key];
    }
  }
  // Only the keys that Vite sets itself are left.
  Object.assign(env, { ...own, ...env });
}

/**
 * Take the loaded schema and its values out of this process. A later config can
 * load it again. A config that imports `varlock/auto-load` keeps `ENV`.
 */
export function unloadSchema(): void {
  const schema = loadedSchema();
  if (schema === undefined) {
    return;
  }
  const own = ownEnvironment(schema.varlock);
  if (!isAutoLoaded()) {
    schema.varlock.forgetEnv();
  }
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(own, key)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, own);
  forgetSchema();
}

/** Take the schema out of this process when none of `projects`, those that run, uses one. */
export function unloadUnusedSchema(projects: TestProjects): void {
  if (usedSchemas(projects).roots.length === 0) {
    unloadSchema();
  }
}

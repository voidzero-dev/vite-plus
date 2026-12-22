// The env of a config that uses no schema, when another config of this process
// loaded one: a project of the same test run, or the config before a restart.
// varlock wrote the values into `process.env`.

import type { ResolvedConfig } from 'vite';
import { loadEnv } from 'vite';

import { loadedText } from './integration.ts';
import type { TestProjects } from './process-schema.ts';
import { forgetSchema, loadedSchema, usedSchemas } from './process-schema.ts';
import type { VarlockModules } from './varlock-modules.ts';
import { envPrefixes, isClientKey } from './vite-env-files.ts';

/** The environment of this process without the values that `varlock` added. */
function ownEnvironment({ integration, userEnv }: VarlockModules): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  const before = userEnv();
  const restore = (key: string) => {
    if (before[key] === undefined) {
      delete environment[key];
    } else {
      environment[key] = before[key];
    }
  };
  for (const [key, item] of Object.entries(integration.varlockLoadedEnv?.config ?? {})) {
    // The config file can have set another value after the load. An item
    // without a value is '' when the schema has `@injectUndefinedAsEmpty`.
    if (environment[key] === (loadedText(item) ?? '')) {
      restore(key);
    }
  }
  // The whole graph.
  restore('__VARLOCK_ENV');
  return environment;
}

/**
 * Give the client env of `config` its own values. Vite's `loadEnv` prefers a
 * key in `process.env` to the env files of the config.
 */
export function restoreClientEnv(config: ResolvedConfig): void {
  const { env, envDir, mode } = config;
  const schema = loadedSchema();
  if (schema === undefined) {
    return;
  }
  const environment = process.env;
  let own: Record<string, string>;
  try {
    process.env = ownEnvironment(schema.varlock);
    own = loadEnv(mode, envDir, envPrefixes(config));
  } finally {
    process.env = environment;
  }
  for (const key of Object.keys(env)) {
    if (isClientKey(key, config) && !Object.hasOwn(own, key)) {
      delete env[key];
    }
  }
  Object.assign(env, own);
}

/**
 * Take the schema out of this process when none of `projects`, those that run,
 * uses one. A later config can load it again.
 */
export function unloadUnusedSchema(projects: TestProjects): void {
  const schema = loadedSchema();
  if (schema === undefined || usedSchemas(projects).roots.length > 0) {
    return;
  }
  const own = ownEnvironment(schema.varlock);
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(own, key)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, own);
  forgetSchema();
}

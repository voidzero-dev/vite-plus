// The variables of the shell in a cached `vp run` task.
//
// Such a task starts in a clean environment. Without this module,
// `APP_ENV=staging vp run build` would build with the defaults of the schema,
// and a secret that only CI has would be missing. The schema names the
// variables that the app needs, so Vite+ asks the runner for those. Outside a
// cached task the process has all variables, and the runner returns none.

import fs from 'node:fs';

import { getEnv, getEnvs } from '@voidzero-dev/vite-task-client';

import type { LoadedEnvGraph } from './integration.ts';
import { isInlined } from './integration.ts';
import { itemNames } from './schema-header.ts';
import { schemaEntryFiles } from './varlock.ts';

/** The variables that Vite+ added to this process. */
const added = new Set<string>();

/** The result of `ask`, or `undefined` when the shell has a value that is not UTF-8. */
function fromRunner<T>(ask: () => T): T | undefined {
  try {
    return ask();
  } catch {
    return undefined;
  }
}

/** The variable `name` of the shell, when a cached task hides it. */
export function hiddenVariable(name: string): string | undefined {
  // Not tracked: only a load can tell whether the value is a secret.
  return fromRunner(() => getEnv(name, { tracked: false }));
}

/**
 * Add the variables that the schema of `schemaRoot` declares, and those that
 * configure varlock, such as `_VARLOCK_ENV_KEY`, to this process.
 */
export function addHiddenVariables(schemaRoot: string): void {
  const declared = schemaEntryFiles(schemaRoot)
    .filter((file) => fs.existsSync(file))
    .flatMap((file) => itemNames(fs.readFileSync(file, 'utf8')));
  const ofVarlock = Object.keys(fromRunner(() => getEnvs('*VARLOCK_*', { tracked: false })) ?? {});
  for (const name of [...declared, ...ofVarlock]) {
    const value = process.env[name] === undefined ? hiddenVariable(name) : undefined;
    if (value !== undefined) {
      process.env[name] = value;
      added.add(name);
    }
  }
}

/**
 * The variables that `graph` declares and that its load did not get, such as
 * those of an imported schema, which `addHiddenVariables` does not read.
 */
export function variablesHiddenFrom({
  config,
  overrideKeys,
}: {
  config?: unknown;
  overrideKeys?: unknown;
}): Record<string, string> {
  const names = typeof config === 'object' && config !== null ? Object.keys(config) : [];
  const known = new Set<unknown>(Array.isArray(overrideKeys) ? overrideKeys : []);
  const hidden: Record<string, string> = {};
  for (const name of names) {
    const value = known.has(name) ? undefined : hiddenVariable(name);
    if (value !== undefined) {
      hidden[name] = value;
    }
  }
  return hidden;
}

/**
 * Run the task again when a value changes that its output can have. The
 * runner stores a digest of each tracked value, so a secret is tracked only
 * when the output has it too.
 *
 * `userEnv` is the environment of the process before the load. The task
 * config decides about a variable that the task got from the runner, for
 * example with `cache.untrackedEnv`.
 */
export function trackVariables(
  graph: LoadedEnvGraph,
  { secrets, userEnv }: { secrets: boolean; userEnv: NodeJS.ProcessEnv },
): void {
  const names = Object.entries(graph.config)
    .filter(([, item]) => secrets || !item.isSensitive || isInlined(item))
    .map(([name]) => name);
  for (const name of secrets ? [...names, '_VARLOCK_ENV_KEY', 'VARLOCK_ENV_KEY'] : names) {
    if (userEnv[name] === undefined || added.has(name)) {
      fromRunner(() => getEnv(name));
    }
  }
}

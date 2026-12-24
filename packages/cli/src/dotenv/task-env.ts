// The variables of the shell in a cached `vp run` task.
//
// Such a task starts in a clean environment. Without this module,
// `APP_ENV=staging vp run build` would build with the defaults of the schema,
// and a secret that only CI has would be missing. The schema names the
// variables that the app needs, so Vite+ asks the runner for those. Outside a
// cached task the process has all variables, and the runner returns none.

import type { CiEnvInfo } from '@varlock/ci-env-info';
import { getCiEnv } from '@varlock/ci-env-info';
import { getEnv, getEnvs } from '@voidzero-dev/vite-task-client';

import type { LoadedEnvGraph } from './integration.ts';
import { isInlined, loadedPaths } from './integration.ts';
import { isParentValue } from './parent-env.ts';
import { processState } from './process-state.ts';
import { currentEnvReferences } from './schema-header.ts';
import { itemNames, itemValues, references } from './schema-items.ts';
import { readSchemas, schemaEntryFiles } from './varlock.ts';

/** The result of `ask`, or `undefined` when the shell has a value that is not UTF-8. */
function fromRunner<T>(ask: () => T): T | undefined {
  try {
    return ask();
  } catch {
    return undefined;
  }
}

/** Run the task again when the variable `name` of the shell changes. */
function track(name: string): void {
  fromRunner(() => getEnv(name));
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
  const declared = readSchemas(schemaEntryFiles(schemaRoot)).flatMap(({ schema }) =>
    itemNames(schema),
  );
  const ofVarlock = Object.keys(fromRunner(() => getEnvs('*VARLOCK_*', { tracked: false })) ?? {});
  for (const name of [...declared, ...ofVarlock]) {
    const value = process.env[name] === undefined ? hiddenVariable(name) : undefined;
    if (value !== undefined) {
      process.env[name] = value;
      processState().addedVariables.add(name);
    }
  }
}

/**
 * The built-in variables of varlock that the schema uses and that come from
 * the CI platform, such as `VARLOCK_ENV`. Each one is an item of the graph,
 * unless `varlock.filter` leaves it out, so the text of the files counts too.
 */
function platformItems(graph: LoadedEnvGraph): Set<string> {
  const inFiles = readSchemas(loadedPaths(graph)).flatMap(
    ({ schema }) => schema.match(/\bVARLOCK_[A-Z_]+/g) ?? [],
  );
  return new Set(
    [...Object.keys(graph.config), ...inFiles].filter((name) =>
      /^VARLOCK_(?!OS$|RUNTIME$|ENV_KEY$)/.test(name),
    ),
  );
}

/** What varlock finds about the CI platform, and each variable that it reads for that. */
function detectPlatform(env: NodeJS.ProcessEnv): {
  info: CiEnvInfo;
  variables: ReadonlyMap<string, string | undefined>;
} {
  const variables = new Map<string, string | undefined>();
  const recorder = new Proxy(env, {
    get(_, name) {
      if (typeof name === 'symbol') {
        return undefined;
      }
      const value = env[name] ?? hiddenVariable(name);
      variables.set(name, value);
      return value;
    },
  });
  return { info: getCiEnv(recorder), variables };
}

/**
 * The variables of the shell that the load of `graph` with `env` needs and did
 * not get: those of an imported schema, which `addHiddenVariables` does not
 * read, and those of the CI platform. The load must not get a variable that is
 * `undefined` in `env`, or that a process such as `varlock run` resolved for a
 * schema of its own.
 */
export function variablesHiddenFrom(
  graph: LoadedEnvGraph,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const { config, overrideKeys = [] } = graph;
  const items = Object.keys(config).filter((name) => !overrideKeys.includes(name));
  // The graph has no `@internal` items.
  const others = readSchemas(loadedPaths(graph))
    .flatMap(({ schema }) => itemNames(schema))
    .filter((name) => !Object.hasOwn(config, name));
  const ofPlatform = platformItems(graph).size === 0 ? [] : detectPlatform(env).variables.keys();
  const unset = [...others, ...ofPlatform].filter((name) => env[name] === undefined);
  const hidden: Record<string, string> = {};
  for (const name of new Set([...items, ...unset])) {
    const isTakenAway = name in env && env[name] === undefined;
    const value = isTakenAway ? undefined : hiddenVariable(name);
    if (value !== undefined && value !== env[name] && !isParentValue(name, value)) {
      hidden[name] = value;
    }
  }
  return hidden;
}

/**
 * The variables that select the env files: the one of `@currentEnv`, and those
 * that its value comes from. An item without a mark is sensitive, but the name
 * of an environment is no secret.
 */
function selectingVariables(graph: LoadedEnvGraph): Set<string> {
  const files = readSchemas(loadedPaths(graph));
  const names = new Set(files.flatMap(({ schema }) => currentEnvReferences(schema)));
  const values = files.map(({ schema }) => itemValues(schema));
  // The loop also visits the names that it adds.
  for (const name of names) {
    for (const reference of values.flatMap((items) => references(items.get(name) ?? ''))) {
      names.add(reference);
    }
  }
  return names;
}

/** The values that are new in each CI run, unless one of `items` has them. */
function valuesOfRun(info: CiEnvInfo, items: ReadonlySet<string>): Set<string | undefined> {
  const { buildUrl, commitSha } = info;
  const values = new Set([
    info.actor,
    info.eventName,
    info.workflowName,
    // Vercel has the address without the protocol.
    ...(items.has('VARLOCK_BUILD_URL')
      ? []
      : [info.runId, buildUrl, buildUrl?.replace('https://', '')]),
    ...(items.has('VARLOCK_COMMIT_SHA') || items.has('VARLOCK_COMMIT_SHA_SHORT')
      ? []
      : [commitSha]),
  ]);
  // A branch can have the name of the user who pushed it.
  for (const value of [info.branch, info.environment, info.prNumber?.toString(), undefined]) {
    values.delete(value);
  }
  return values;
}

/** The built-in variables that `graph` uses, and those of the CI platform that they depend on. */
function platformVariables(graph: LoadedEnvGraph, env: NodeJS.ProcessEnv): Array<string> {
  const items = platformItems(graph);
  if (items.size === 0) {
    return [];
  }
  const { info, variables } = detectPlatform(env);
  const ofRun = valuesOfRun(info, items);
  const ofPlatform = [...variables].flatMap(([name, value]) =>
    // npm sets `NODE` for a script. It counts only on Heroku.
    name === 'NODE' ||
    // `JENKINS_URL` says that this is a CI run. On another platform, only the
    // number of the build can say so.
    (name === 'BUILD_ID' && info.name === 'Jenkins') ||
    ofRun.has(value)
      ? []
      : [name],
  );
  return [...items, ...ofPlatform];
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
  const ofOutput = Object.entries(graph.config)
    .filter(([, item]) => secrets || !item.isSensitive || isInlined(item))
    .map(([name]) => name);
  const names = new Set([
    ...ofOutput,
    ...(secrets ? ['_VARLOCK_ENV_KEY', 'VARLOCK_ENV_KEY'] : []),
    ...selectingVariables(graph),
    ...platformVariables(graph, userEnv),
  ]);
  const { addedVariables } = processState();
  for (const name of names) {
    // The runner gives `CI` to every task and does not track it.
    if (userEnv[name] === undefined || addedVariables.has(name) || name === 'CI') {
      track(name);
    }
  }
}

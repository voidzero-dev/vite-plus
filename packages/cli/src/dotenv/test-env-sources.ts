// Which config of a test run sets each variable of `test.env`. The text alone does not
// tell where it comes from: a config can set the text of an env file itself.

import type { UserConfig } from 'vite';

import { isTestWorker } from './process-schema.ts';
import { processState } from './process-state.ts';

/** The `test.env` that one config or inline project sets. */
export interface TestEnvSource {
  /** All of it, also the variables that a merged config has from another one. */
  variables: Readonly<NodeJS.ProcessEnv>;
  /** Whether they are a result of the `loadEnv` that Vite+ exports. */
  isResult: boolean;
  /** The names of those that `process.env` had with the same text then: possible copies. */
  namesInProcess: ReadonlySet<string>;
  /** The names of those with the text of an env file, which `withoutCopies` finds. */
  namesInFiles: Set<string>;
}

/**
 * The option of `test` that has the index of the source for each variable. Vite and Vitest
 * copy `test.env` and merge it by variable, for example with the one of the config that an
 * inline project extends. They merge this option in the same way, so each source stays with
 * its variable. A config that the user prints shows the option, so it has no texts.
 */
const SOURCES = 'vite-plus:test-env-sources';

type SourceIndexes = Readonly<Record<string, number>>;

/** The `test` options of a config, also when a config in JavaScript has another type. */
interface TestOptions {
  env?: UserTestEnv;
  [SOURCES]?: SourceIndexes;
}

type UserTestEnv = NonNullable<UserConfig['test']>['env'];

/** The variables of `test.env`, and the config that sets each one, if known. */
export interface TestEnv {
  variables: Readonly<NodeJS.ProcessEnv>;
  sources: ReadonlyMap<string, TestEnvSource>;
}

/** The `test.env` in the `test` options of a config. */
export function testEnvOf(test: TestOptions | undefined): TestEnv {
  // A config in JavaScript can have `env: isCi && { ... }`.
  const variables = { ...test?.env };
  const { testEnvSources = [] } = processState();
  const sources = new Map<string, TestEnvSource>();
  for (const [name, index] of Object.entries(test?.[SOURCES] ?? {})) {
    const source = testEnvSources[index];
    // A config without `defineConfig` can have set another text since.
    if (source !== undefined && source.variables[name] === variables[name]) {
      sources.set(name, source);
    }
  }
  return { variables, sources };
}

/** Whether `defineConfig` runs for the configs of `vp test`, and not in a test file. */
export const isTestRun = (): boolean => process.env.VITEST !== undefined && !isTestWorker();

/**
 * `config` with the sources of its `test.env`. Vite and Vitest copy the object, so only the
 * config itself shows whether it is a result of `loadEnv`.
 */
export function withTestEnvSources<T extends { test?: TestOptions }>(config: T): T {
  const { test } = config;
  // `process.env` itself gets the env of the tests.
  if (!test?.env || test.env === process.env) {
    return config;
  }
  const state = processState();
  const { variables, sources } = testEnvOf(test);
  const indexes = { ...test[SOURCES] };
  const isResult = state.loadEnvResults.has(test.env);
  // `mergeConfig` can have made this config of others, which have their own sources. When
  // some of their variables are gone, a spread of `test` left the option behind.
  const isMerged = Object.keys(indexes).every((name) => name in variables);
  const isKnown = (name: string) =>
    isMerged && sources.has(name) && (!isResult || sources.get(name)?.isResult === true);
  const own = Object.entries(variables).filter(([name]) => !isKnown(name));
  if (own.length === 0) {
    return config;
  }
  state.testEnvSources ??= [];
  const index = state.testEnvSources.length;
  state.testEnvSources.push({
    variables,
    isResult,
    namesInProcess: new Set(
      own.flatMap(([name, value]) => (value === process.env[name] ? name : [])),
    ),
    namesInFiles: new Set(),
  });
  const ownIndexes = Object.fromEntries(own.map(([name]) => [name, index]));
  const known = isMerged ? indexes : {};
  return { ...config, test: { ...test, [SOURCES]: { ...known, ...ownIndexes } } };
}

/**
 * Give the `test` options of a project the variables of `parent` too, with their sources.
 * When one of them is `process.env` itself, it stays: it gets the env of the tests.
 */
export function inheritTestEnv(test: TestOptions, parent: TestOptions): void {
  if (!parent.env || parent.env === process.env || test.env === process.env) {
    return;
  }
  const own = test.env ?? {};
  const inherited = Object.entries(parent[SOURCES] ?? {}).filter(([name]) => !(name in own));
  test.env = { ...parent.env, ...own };
  test[SOURCES] = { ...Object.fromEntries(inherited), ...test[SOURCES] };
}

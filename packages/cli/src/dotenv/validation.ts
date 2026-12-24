// The checks of the loaded env in `vp dev`, `vp build`, `vp preview`, and `vp test`.

import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

import type { ConfigEnv, ResolvedConfig } from 'vite';

import { hookError } from '../utils/error.ts';
import type { LoadedEnvGraph, VarlockLoadState } from './integration.ts';
import {
  absentPaths,
  environmentFiles,
  isInlined,
  loadedEnvironment,
  loadedPaths,
  loadFailed,
} from './integration.ts';
import { isVitestConfig, ownSchemaRoot } from './process-schema.ts';
import { currentEnvVariable, modeMismatchWarning } from './schema-header.ts';
import { DOTENV_SCHEMA_FILE, environmentSelector } from './varlock.ts';
import { isClientKey, unloadedEnvDir } from './vite-env-files.ts';
import { viteEnvironments } from './vite5.ts';
import { warnOnce } from './warn-once.ts';

export type VpCommand = 'dev' | 'build' | 'preview' | 'test';

/** The `vp` command that resolves `config`. Vite calls all but a build `serve`. */
export function vpCommand(config: ResolvedConfig, env: ConfigEnv): VpCommand {
  if (env.command === 'build') {
    return 'build';
  }
  if (env.isPreview) {
    return 'preview';
  }
  return isVitestConfig(config) ? 'test' : 'dev';
}

/** The mode that each command uses without `--mode`. */
const DEFAULT_MODES: Record<VpCommand, string> = {
  dev: 'development',
  build: 'production',
  preview: 'production',
  test: 'test',
};

/** A required item that has no value, and whose value the build does not need. */
function missingRuntimeItem({ varlockLoadedEnv: graph }: VarlockLoadState): string | undefined {
  return Object.entries(graph?.errors?.configItems ?? {}).find(([name, message]) => {
    const item = graph?.config[name];
    return item !== undefined && !isInlined(item) && message.startsWith('Value is required');
  })?.[0];
}

interface InvalidBuildOptions {
  outputHasSecrets: boolean;
  /** The message about env files that varlock does not load (`unloadedEnvDir`). */
  unloaded: string | undefined;
}

/** What can give the build the values that it does not have. */
function missingValueHint(
  state: VarlockLoadState,
  { outputHasSecrets, unloaded }: InvalidBuildOptions,
): string | undefined {
  const item = outputHasSecrets ? undefined : missingRuntimeItem(state);
  return unloaded === undefined && item !== undefined
    ? `If a server gets the value of ${item} when it starts, mark the item \`@dynamic=boot\`. The build then accepts a missing value, but no other item can use the item in its value.`
    : unloaded;
}

/**
 * Stop a build with an invalid env, before the integration ends the process,
 * which it does also for a script that calls `build()`.
 */
export function stopInvalidBuild(state: VarlockLoadState, options: InvalidBuildOptions): void {
  if (loadFailed(state)) {
    const hint = missingValueHint(state, options);
    throw hookError(
      `The env config failed validation, so nothing was built. Fix the varlock errors above, or set \`dotenv.schema: false\` in vite.config.ts.${hint === undefined ? '' : ` ${hint}`}`,
    );
  }
}

/**
 * Check the loaded env for `config`. An invalid env stops `vp test`, where a
 * test that never reads the invalid value would pass. `vp dev` shows the error
 * page of the integration. `vp preview` serves the output of a build, so it
 * starts with a warning.
 */
export function checkLoadedEnv(
  state: VarlockLoadState,
  config: ResolvedConfig,
  command: VpCommand,
): void {
  const graph = state.varlockLoadedEnv;
  // The env files of a test project without a schema are its own business.
  const unloaded =
    ownSchemaRoot(config, config.root) === undefined ? undefined : unloadedEnvDir(config, graph);
  if (unloaded !== undefined) {
    warnOnce(config, unloaded);
  }
  if (loadFailed(state)) {
    if (command === 'test') {
      throw hookError(
        'The env config failed validation, so the tests did not run. Fix the varlock errors above, or set `dotenv.schema: false` in vite.config.ts.',
      );
    }
    if (command === 'preview') {
      config.logger.warn(
        'The env config failed validation. The preview serves the existing build output.',
        { timestamp: true },
      );
    }
    return;
  }
  if (config.dotenv?.schema === true) {
    requireLoadedFiles(graph, config);
  }
  if (graph !== undefined) {
    checkEnvironment(graph, config, command);
    warnAboutCachedSecrets(graph, config, command);
    warnAboutMissingBootValues(graph, config, command);
  }
}

/**
 * Fail when `dotenv.schema` is `true` and varlock loaded no file. A directory
 * with `varlock.loadPath` in its package.json counts as a schema, but
 * `varlock load --format json-full` exits with code 0 when that path has no
 * `.env.schema` and no env file, so nothing has validation. `vp dotenv check`
 * fails for the same load.
 */
function requireLoadedFiles(graph: LoadedEnvGraph | undefined, config: ResolvedConfig): void {
  if (graph === undefined || loadedPaths(graph).length === 0) {
    throw hookError(
      `\`dotenv.schema\` is true, but varlock loaded no ${DOTENV_SCHEMA_FILE} or env file from ${graph?.basePath ?? config.root}, so no value has validation. Point \`varlock.loadPath\` in package.json at the directory of the schema.`,
    );
  }
}

/** Warn when the config adds an integration of varlock too, whose plugins have `names`. */
export function warnAboutSecondIntegration(
  config: ResolvedConfig,
  names: ReadonlyArray<string>,
): void {
  if (config.plugins.some((plugin) => names.includes(plugin.name))) {
    warnOnce(
      config,
      'The config adds an integration of varlock, and Vite+ adds one too, so it runs twice. Remove varlockVitePlugin() and its import (`vp migrate --full` does it for a call in the config file). For another integration, such as varlockCloudflareVitePlugin(), set `dotenv: { schema: false }` to keep only yours. Vite+ then does not look for secrets in the client code and in the build output.',
    );
  }
}

function buildsServer(config: ResolvedConfig, command: VpCommand): boolean {
  return (
    command === 'build' &&
    // The server bundle of VitePress 1, which has no environments, only renders the pages.
    viteEnvironments(config).some(({ consumer }) => consumer === 'server')
  );
}

/** The items that `files` set, and that server code reads at run time. */
function runtimeItems(graph: LoadedEnvGraph, files: ReadonlyArray<string>): Array<string> {
  const keys = new Set(
    files.flatMap((file) => Object.keys(parseEnv(fs.readFileSync(file, 'utf8')))),
  );
  return [...keys].filter(
    (key) => Object.hasOwn(graph.config, key) && !isInlined(graph.config[key]),
  );
}

/**
 * Report env files that one part of the app has and another has not.
 *
 * With `@currentEnv`, the schema selects the environment, and the Vite mode
 * can name another one. That gives a warning, unless the user set the variable
 * for this run or neither environment has files. A build with a `--mode` of
 * its own stops, because its env files do not count.
 *
 * Without `@currentEnv`, varlock loads the files of the mode. A server knows no
 * mode, so it starts without the values that the build did not inline.
 */
function checkEnvironment(graph: LoadedEnvGraph, config: ResolvedConfig, command: VpCommand): void {
  const { mode } = config;
  const loaded = loadedPaths(graph);
  const selector = environmentSelector(loaded);
  const environment = loadedEnvironment(graph);
  const directories = new Set([...loaded, ...absentPaths(graph)].map((file) => path.dirname(file)));
  const filesOf = (name: string) => [
    ...new Set([...directories].flatMap((directory) => environmentFiles(directory, name))),
  ];
  const modeFiles = filesOf(mode);
  if (selector === undefined) {
    if (command === 'test' && environment !== mode && modeFiles.length > 0) {
      warnOnce(
        config,
        `A project of this test run has the Vite mode "${mode}", but varlock does not load ${modeFiles.join(' and ')}. The projects of a run share one env, and its mode is "${environment}". To test with the files of "${mode}", run the project alone: \`vp test --project <name>\`.`,
      );
    }
    const ssrInjectMode = config.dotenv?.ssrInjectMode;
    if (buildsServer(config, command) && ssrInjectMode !== 'resolved-env') {
      const names = new Set([`.env.${mode}`, `.env.${mode}.local`]);
      const files = loaded.filter((file) => names.has(path.basename(file)));
      const items = runtimeItems(graph, files);
      if (items.length > 0) {
        const list = files.map((file) => path.basename(file)).join(' and ');
        const [sets, file, it] =
          files.length === 1 ? ['sets', 'that file', 'it'] : ['set', 'those files', 'them'];
        const advice =
          ssrInjectMode === 'auto-load'
            ? `A server that starts with \`node\` does not load ${file}. To load ${it} there, select the environment with \`@currentEnv\` in ${DOTENV_SCHEMA_FILE}.`
            : `A server loads ${file} only when it starts with \`vp dotenv exec --env ${mode}\`, or when ${DOTENV_SCHEMA_FILE} selects the environment with \`@currentEnv\`.`;
        warnOnce(
          config,
          `${list} ${sets} ${items.join(', ')}, which server code reads at run time. ${advice}`,
        );
      }
    }
    return;
  }
  const variable = currentEnvVariable(selector.schema);
  const isChosen = variable !== undefined && graph.overrideKeys?.includes(variable) === true;
  if (environment === mode || isChosen) {
    return;
  }
  const files = environment === undefined ? [] : filesOf(environment);
  if (modeFiles.length === 0 && files.length === 0) {
    return;
  }
  const defaultMode = DEFAULT_MODES[command];
  const message = modeMismatchWarning({
    mode,
    defaultMode,
    command,
    variable,
    environment,
    modeFiles,
    files,
  });
  if (command === 'build' && mode !== defaultMode && modeFiles.length > 0) {
    throw hookError(message);
  }
  warnOnce(config, message);
}

/** Warn when the cache of `vp run` stores the secrets of a server bundle. */
function warnAboutCachedSecrets(
  graph: LoadedEnvGraph,
  config: ResolvedConfig,
  command: VpCommand,
): void {
  if (
    // The runner sets this variable in a task that it caches.
    process.env.VP_RUN_NODE_CLIENT_PATH !== undefined &&
    buildsServer(config, command) &&
    config.dotenv?.ssrInjectMode === 'resolved-env' &&
    graph.settings?.encryptInjectedEnv !== true &&
    Object.values(graph.config).some((item) => item.isSensitive && item.value !== undefined)
  ) {
    warnOnce(
      config,
      "`dotenv.ssrInjectMode: 'resolved-env'` writes the secrets into the server output, and the cache of `vp run` stores that output, also in a remote cache. Set `cache: false` for this task, or encrypt the embedded env with `@encryptInjectedEnv`.",
    );
  }
}

/** Warn about public values that only a server gets, when it starts. */
function warnAboutMissingBootValues(
  graph: LoadedEnvGraph,
  config: ResolvedConfig,
  command: VpCommand,
): void {
  if (command !== 'build' || config.build.ssr) {
    return;
  }
  const keys = Object.entries(graph.config).flatMap(([key, { boot, value, isSensitive }]) =>
    boot?.required && value === undefined && !isSensitive && isClientKey(key, config) ? [key] : [],
  );
  if (keys.length > 0) {
    const reads = keys.map((key) => `import.meta.env.${key}`).join(', ');
    warnOnce(
      config,
      `This build has no value for ${keys.join(', ')} (\`@dynamic=boot\`), so client code reads \`undefined\` from ${reads}.`,
    );
  }
}

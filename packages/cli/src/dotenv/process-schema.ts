// The schema of this process, and the schema that a config has.
//
// The varlock integration keeps one loaded env in module state, and varlock's
// runtime env lives in `process.env` and on `globalThis`, so one process can
// hold one schema.

import path from 'node:path';

import type { ConfigEnv, ConfigPluginContext, Plugin, ResolvedConfig, UserConfig } from 'vite';

import { hookError } from '../utils/error.ts';
import { DOTENV_SCHEMA_FILE, hasDotenvSchema, realPath, schemaEntryFiles } from './varlock.ts';
import { warnOnce } from './warn-once.ts';

interface ProcessSchema {
  /** The directory that varlock loads from. */
  root: string;
  /** The env files that varlock loaded, without symbolic links. */
  files: ReadonlySet<string>;
}

/** What the test projects of a run take from its root config. */
interface RootConfig {
  isSchemaOff: boolean;
  schemaRoot: string | undefined;
}

interface ProcessState {
  schema?: ProcessSchema;
  rootConfig?: RootConfig;
  /** The config resolutions that have their dotenv plugins. */
  resolutions: WeakSet<ConfigEnv>;
}

const PROCESS_STATE = Symbol.for('vite-plus:dotenv-process-state');

/** Kept on `globalThis`, so every vite-plus copy in the process sees the same state. */
function processState(): ProcessState {
  const holder: typeof globalThis & { [PROCESS_STATE]?: ProcessState } = globalThis;
  return (holder[PROCESS_STATE] ??= { resolutions: new WeakSet() });
}

/**
 * Claim the config resolution of `env`, or return `false` when it has its
 * dotenv plugins. Composed configs bring several entries, and Vite passes one
 * `env` object to all hooks of a resolution.
 */
export function claimResolution(env: ConfigEnv): boolean {
  const { resolutions } = processState();
  const isFirst = !resolutions.has(env);
  resolutions.add(env);
  return isFirst;
}

/** The directory of the schema that this process loaded, if any. */
export function loadedSchemaRoot(): string | undefined {
  return processState().schema?.root;
}

/** Record that this process loaded the schema of `root`, with `files`. */
export function recordLoadedSchema(root: string, files: ReadonlyArray<string>): void {
  processState().schema = { root, files: new Set(files.map(realPath)) };
}

/**
 * Whether this process has loaded the schema of `root`: as its own schema,
 * through a `varlock.loadPath` that several packages share, or through an
 * `@import` in the schema of a workspace root.
 */
export function isSchemaLoaded(root: string): boolean {
  const { schema } = processState();
  return (
    schema !== undefined &&
    (schema.root === root ||
      schemaEntryFiles(root).every((file) => schema.files.has(realPath(file))))
  );
}

/**
 * The directory to load the schema of `root` from. It is another one when the
 * loaded schema includes the one of `root`. A config with a schema that is not
 * loaded would mix the values of two schemas, so its resolution fails.
 */
export function directoryToLoad(root: string): string {
  const { schema } = processState();
  if (schema !== undefined && !isSchemaLoaded(root)) {
    throw hookError(
      `Two configs in one vp process load different ${DOTENV_SCHEMA_FILE} files: ${schema.root} and ${root}. varlock keeps one loaded env per process, so the second would replace the values of the first. Add a ${DOTENV_SCHEMA_FILE} at the workspace root that imports both with \`@import\`, or run vp separately for each one.`,
    );
  }
  return schema?.root ?? root;
}

function isPlugin(value: unknown): value is Plugin {
  return (
    typeof value === 'object' && value !== null && 'name' in value && typeof value.name === 'string'
  );
}

/** The plugins in a nested plugin list, without those in a promise. */
export function flattenPlugins(option: unknown): Array<Plugin> {
  if (Array.isArray(option)) {
    return option.flatMap((item: unknown) => flattenPlugins(item));
  }
  return isPlugin(option) ? [option] : [];
}

type ConfigWithPlugins = Pick<UserConfig, 'dotenv'> & { plugins?: unknown };

function hasPlugin({ plugins }: ConfigWithPlugins, name: string): boolean {
  return flattenPlugins(plugins).some((plugin) => plugin.name === name);
}

/** Whether Vitest resolves `config`, also as the config of a test project. */
export function isVitestConfig(config: ConfigWithPlugins): boolean {
  return hasPlugin(config, 'vitest:config');
}

/** Whether `config` belongs to a test project: an entry of `test.projects`. */
export function isTestProject(config: ConfigWithPlugins): boolean {
  return hasPlugin(config, 'vitest:project');
}

/** Record the config that the test projects after it belong to. */
export function recordRootConfig(rootConfig: RootConfig): void {
  processState().rootConfig = rootConfig;
}

/** The schema of the root config, which test projects without a schema use too. */
export function rootConfigSchema(): string | undefined {
  return processState().rootConfig?.schemaRoot;
}

/**
 * Whether `config` has no use for a schema. `dotenv.schema: false` in the root
 * config of a test run also counts for its projects, unless one sets `true`.
 */
export function isSchemaOff(config: ConfigWithPlugins): boolean {
  const schema = config.dotenv?.schema;
  return (
    schema === false ||
    (schema !== true && isTestProject(config) && processState().rootConfig?.isSchemaOff === true)
  );
}

/** The plugins that put `--root` and the directory of a test project into a config. */
const VITEST_ROOT_PLUGINS = new Set(['vitest:config:cli', 'vitest:project-root']);

/** The root that Vite and Vitest give `config`, in a `config` hook with `context`. */
export function configRoot(
  context: ConfigPluginContext,
  config: UserConfig,
  env: ConfigEnv,
): string {
  // The plugins of Vitest follow those of the config file, so their hooks run
  // after the one of Vite+. They change only this copy.
  const view: UserConfig = { ...config, test: { ...config.test } };
  for (const { name, config: hook } of flattenPlugins(config.plugins)) {
    if (VITEST_ROOT_PLUGINS.has(name) && typeof hook === 'object') {
      void hook.handler.call(context, view, env);
    }
  }
  return path.resolve(view.test?.root ?? view.root ?? process.cwd());
}

/**
 * The directory whose schema a config with `root` loads: the root, or else its
 * `envDir`, where Vite reads its own env files.
 */
export function ownSchemaRoot(
  { envDir }: Pick<UserConfig, 'envDir'>,
  root: string,
): string | undefined {
  const directory = path.resolve(root);
  const directories = [directory, ...(envDir ? [path.resolve(directory, envDir)] : [])];
  return directories.find((candidate) => hasDotenvSchema(candidate));
}

/**
 * Stop a build whose final root has a schema that is not loaded: a plugin set
 * `root` after Vite+ looked for the schema. The other commands warn.
 */
export function checkFinalRoot(config: ResolvedConfig): void {
  const own = ownSchemaRoot(config, config.root);
  if (own === undefined || isSchemaLoaded(own)) {
    return;
  }
  const message = `A plugin set the Vite root to ${config.root} after Vite+ looked for ${DOTENV_SCHEMA_FILE}, so ${path.join(own, DOTENV_SCHEMA_FILE)} is not loaded. Set \`root\` in vite.config.ts or on the command line.`;
  if (config.command === 'build') {
    throw hookError(message);
  }
  warnOnce(config, message);
}

// The schema of this process, and the schema that a config has.
//
// The varlock integration keeps one loaded env in module state, and varlock's
// runtime env lives in `process.env` and on `globalThis`, so one process can
// hold one schema.

import fs from 'node:fs';
import path from 'node:path';

import type { ConfigEnv, ConfigPluginContext, Plugin, ResolvedConfig, UserConfig } from 'vite';
import type { TestProject } from 'vitest/node';

import { hookError } from '../utils/error.ts';
import { realPath } from '../utils/path.ts';
import { wholeImports } from './schema-header.ts';
import type { VarlockModules } from './varlock-modules.ts';
import type { SchemaEntry } from './varlock.ts';
import { DOTENV_SCHEMA_FILE, hasDotenvSchema, schemaEntries, schemaEntry } from './varlock.ts';
import { warnOnce } from './warn-once.ts';

/** The schema that this process has. */
interface ProcessSchema {
  /** The directory that varlock loads from. */
  root: string;
  /** The modules that loaded it. */
  varlock: VarlockModules;
  /** Whether the next config can load another one (`allowOtherSchema`). */
  isReplaceable?: boolean;
}

/** What the test projects of a run take from its root config. */
interface RootConfig {
  isSchemaOff: boolean;
  schemaRoot: string | undefined;
  mode: string;
}

interface ProcessState {
  /** The environment before vite.config.ts changed it. */
  startEnvironment: Readonly<NodeJS.ProcessEnv>;
  schema?: ProcessSchema;
  rootConfig?: RootConfig;
  /** The config resolutions that have their dotenv plugins. */
  resolutions: WeakSet<ConfigEnv>;
  isAutoLoaded?: boolean;
}

const PROCESS_STATE = Symbol.for('vite-plus:dotenv-process-state');

/** Kept on `globalThis`, so every vite-plus copy in the process sees the same state. */
function processState(): ProcessState {
  const holder: typeof globalThis & { [PROCESS_STATE]?: ProcessState } = globalThis;
  return (holder[PROCESS_STATE] ??= {
    startEnvironment: { ...process.env },
    resolutions: new WeakSet(),
  });
}

/**
 * The environment of this process before vite.config.ts changed it. The first
 * call records it, so `vite-plugin.ts` makes one when the config imports it.
 */
export function startEnvironment(): Readonly<NodeJS.ProcessEnv> {
  return processState().startEnvironment;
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

/** The schema that this process loaded, if any. */
export function loadedSchema(): ProcessSchema | undefined {
  return processState().schema;
}

/** The directory of the schema that this process loaded, if any. */
export function loadedSchemaRoot(): string | undefined {
  return processState().schema?.root;
}

/** Record that `varlock` loaded the schema of `root` into this process. */
export function recordLoadedSchema(root: string, varlock: VarlockModules): void {
  processState().schema = { root, varlock };
}

/**
 * Let the next config load another schema. `vp dev` restarts with one config,
 * and the user can move the schema or change `envDir` before that.
 */
export function allowOtherSchema(): void {
  const { schema } = processState();
  if (schema !== undefined) {
    schema.isReplaceable = true;
  }
}

/** Record that vite.config.ts loaded the env itself, with `varlock/auto-load`. */
export function recordAutoLoad(): void {
  processState().isAutoLoaded = true;
}

/** Whether vite.config.ts loaded the env itself, so that its code reads the resolved values. */
export function isAutoLoaded(): boolean {
  return processState().isAutoLoaded === true;
}

/** Record that this process has `schema` again, a result of `loadedSchema()`. */
export function restoreSchema(schema: ProcessSchema | undefined): void {
  processState().schema = schema;
}

/** Record that this process has no schema any more. */
export function forgetSchema(): void {
  restoreSchema(undefined);
}

/** The files and directories whose items and values the schema of `root` has. */
function includedPaths(root: string): ReadonlySet<string> {
  const included = new Set<string>();
  const include = ({ file, directory }: SchemaEntry) => {
    const schema = realPath(file);
    const isNew = !included.has(schema);
    included.add(schema);
    if (directory !== undefined) {
      included.add(realPath(directory));
    }
    if (isNew && fs.existsSync(file)) {
      for (const imported of wholeImports(fs.readFileSync(file, 'utf8'))) {
        include(schemaEntry(path.resolve(path.dirname(file), imported), imported.endsWith('/')));
      }
    }
  };
  for (const entry of schemaEntries(root)) {
    include(entry);
  }
  return included;
}

/** The schema files of `root`, without those of a partial import. */
export function schemaFiles(root: string): Array<string> {
  return [...includedPaths(root)].filter(
    (target) => fs.statSync(target, { throwIfNoEntry: false })?.isFile() === true,
  );
}

/** The directories whose env files the schema of `root` loads, without those of a partial import. */
export function envFileDirectories(root: string): Array<string> {
  return [...includedPaths(root)].filter(
    (target) => fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() === true,
  );
}

/**
 * Whether the schema of `root` has every item and value of the one of `other`:
 * both have the same `varlock.loadPath`, or an `@import` loads the directory of
 * the other one as a whole. An `@import` of a file leaves out the env files next
 * to it.
 */
export function includesSchema(root: string, other: string): boolean {
  if (root === other) {
    return true;
  }
  const included = includedPaths(root);
  return schemaEntries(other).every(({ file, directory }) =>
    included.has(realPath(directory ?? file)),
  );
}

/** Whether the schema that this process loaded has the one of `root`. */
export function isSchemaLoaded(root: string): boolean {
  const loaded = loadedSchemaRoot();
  return loaded !== undefined && includesSchema(loaded, root);
}

/**
 * The directory to load the schema of `root` from. It is another one when the
 * loaded schema includes the one of `root`. A config with a schema that is not
 * loaded would mix the values of two schemas, so its resolution fails.
 */
export function directoryToLoad(root: string): string {
  const { schema } = processState();
  if (schema !== undefined && !isSchemaLoaded(root)) {
    if (schema.isReplaceable) {
      return root;
    }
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
export function recordRootConfig(config: RootConfig): void {
  processState().rootConfig = config;
}

/** The config that the test projects belong to. */
export function rootConfig(): RootConfig | undefined {
  return processState().rootConfig;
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
  if (!isVitestConfig(config)) {
    // `test.root` is for `vp test`.
    return path.resolve(config.root ?? process.cwd());
  }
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

/** The projects of a test run. */
export type TestProjects = ReadonlyArray<TestProject>;

/** The schemas that test projects use, those projects, and their modes. */
interface UsedSchemas {
  roots: ReadonlyArray<string>;
  modes: ReadonlyArray<string>;
  users: TestProjects;
}

/** The hook of each project asks for all of them. */
const usedByProjects = new WeakMap<TestProjects, UsedSchemas>();

/** The schemas that `projects` use: their own ones, or else the one of the root config. */
export function usedSchemas(projects: TestProjects): UsedSchemas {
  const known = usedByProjects.get(projects);
  if (known !== undefined) {
    return known;
  }
  const roots = new Set<string>();
  const modes = new Set<string>();
  const users: Array<TestProject> = [];
  for (const project of projects) {
    const { config } = project.vite;
    const root = isSchemaOff(config)
      ? undefined
      : (ownSchemaRoot(config, config.root) ?? rootConfig()?.schemaRoot);
    if (root !== undefined) {
      roots.add(root);
      modes.add(config.mode);
      users.push(project);
    }
  }
  const used = { roots: [...roots], modes: [...modes], users };
  usedByProjects.set(projects, used);
  return used;
}

/**
 * Stop a build whose final root has a schema that is not loaded: a plugin set
 * `root` or `envDir` after Vite+ looked for the schema. The other commands warn.
 */
export function checkFinalRoot(config: ResolvedConfig): void {
  const own = ownSchemaRoot(config, config.root);
  if (own === undefined || isSchemaLoaded(own)) {
    return;
  }
  const option = path.resolve(config.root) === own ? 'root' : 'envDir';
  const message = `A plugin set \`${option}\` to ${own} after Vite+ looked for ${DOTENV_SCHEMA_FILE}, so the ${DOTENV_SCHEMA_FILE} there is not loaded. Set \`${option}\` in vite.config.ts.`;
  if (config.command === 'build') {
    throw hookError(message);
  }
  warnOnce(config, message);
}

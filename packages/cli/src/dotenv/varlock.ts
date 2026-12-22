import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { isRangeSubset, normalizeRange, satisfies } from 'verkit';

import type { DotenvArgs } from '../../binding/index.js';
import type { WorkspaceInfoOptional } from '../types/workspace.ts';
import type { JsonObject, JsonValue } from '../utils/json-value.ts';
import { isObjectValue, parseJsonObject, parseJsonValue } from '../utils/json-value.ts';
import { pkgRoot } from '../utils/path.ts';
import { setsCurrentEnv } from './schema-header.ts';

// This module is part of the config graph that `defineConfig` loads, so it
// reads JSON without `utils/json.ts`, which pulls in `jsonc-parser`.
function readJsonObject(file: string): JsonObject {
  return parseJsonObject(fs.readFileSync(file, 'utf8'), file);
}

export const DOTENV_SCHEMA_FILE = '.env.schema';

/** The `varlock` field in the `package.json` of `root`, which configures varlock there. */
function varlockConfig(root: string): JsonObject | undefined {
  try {
    const config = readJsonObject(path.join(root, 'package.json')).varlock;
    return isObjectValue(config) ? config : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The paths of `varlock.loadPath` in the `package.json` of `root`, resolved
 * from `root`, or `undefined` when it sets none. varlock reads the field in
 * its working directory and then loads only these paths: a directory with its
 * `.env.schema` and env files, or a file as an entry. An empty list loads the
 * working directory, as no `loadPath` does.
 */
export function varlockLoadPaths(root: string): Array<string> | undefined {
  const config = varlockConfig(root);
  if (!config?.loadPath) {
    return undefined;
  }
  const entries = Array.isArray(config.loadPath) ? config.loadPath : [config.loadPath];
  const paths = entries
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => path.resolve(root, entry));
  return paths.length > 0 ? paths : undefined;
}

/**
 * The `varlock.loadPath` entries of `root` when they name another path than
 * `root` or its `.env.schema`, so that varlock would not load the schema that
 * `varlock init` writes in `root`. `undefined` when it would.
 */
export function otherLoadPaths(root: string): Array<string> | undefined {
  const loadPaths = varlockLoadPaths(root);
  const [entry] = loadPaths ?? [];
  const loadsRoot =
    loadPaths?.length === 1 &&
    (entry === path.resolve(root) || entry === path.resolve(root, DOTENV_SCHEMA_FILE));
  return loadsRoot ? undefined : loadPaths;
}

/** What varlock loads first in a directory, before the schemas that it imports. */
export interface SchemaEntry {
  /** The schema file. It may not exist. */
  file: string;
  /** The directory of the file, when varlock loads the env files there too. */
  directory?: string;
}

/** The entry for `target`, a directory or a single file. */
export function schemaEntry(target: string, isDirectory: boolean): SchemaEntry {
  return isDirectory
    ? { file: path.join(target, DOTENV_SCHEMA_FILE), directory: target }
    : { file: target };
}

/**
 * What varlock loads in `root`: each directory and file in `varlock.loadPath`,
 * or `root` without a `loadPath`.
 */
export function schemaEntries(root: string): Array<SchemaEntry> {
  const loadPaths = varlockLoadPaths(root);
  if (loadPaths === undefined) {
    return [schemaEntry(root, true)];
  }
  return loadPaths.map((target) =>
    schemaEntry(target, fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() === true),
  );
}

/** The files whose header configures the schema that varlock loads in `root`. */
export function schemaEntryFiles(root: string): Array<string> {
  return schemaEntries(root).map(({ file }) => file);
}

/** A schema file whose header selects the environment with `@currentEnv`. */
export interface EnvironmentSelector {
  file: string;
  schema: string;
}

/**
 * The first of `files` that selects the environment. One `@currentEnv` counts
 * for the whole schema, also when an imported file has it, and varlock then
 * ignores `--env`.
 */
export function environmentSelector(files: ReadonlyArray<string>): EnvironmentSelector | undefined {
  return files
    .values()
    .filter((file) => fs.existsSync(file))
    .map((file) => ({ file, schema: fs.readFileSync(file, 'utf8') }))
    .find(({ schema }) => setsCurrentEnv(schema));
}

/**
 * Whether varlock has a schema to load in `root`: a `.env.schema` file, or a
 * `varlock.loadPath` in `package.json`.
 */
export function hasDotenvSchema(root: string): boolean {
  return varlockLoadPaths(root) !== undefined || fs.existsSync(path.join(root, DOTENV_SCHEMA_FILE));
}

const FILTER_VARIABLE = '_VARLOCK_FILTER';

/** The setting that limits the items of the schema that varlock gives to `root`, if any. */
export function varlockFilter(root: string, env: NodeJS.ProcessEnv): string | undefined {
  if (env[FILTER_VARIABLE]) {
    return FILTER_VARIABLE;
  }
  return varlockConfig(root)?.filter ? '`varlock.filter` in package.json' : undefined;
}

/**
 * The arguments of `varlock load` that print the env graph: every item with its
 * value, the files, and the errors. `env` is the environment to load.
 */
export function loadGraphArgs(env: string | undefined, ...options: Array<string>): Array<string> {
  return ['load', '--format', 'json-full', '--compact', ...options, ...envArgs(env)];
}

function envArgs(env: string | undefined): Array<string> {
  return env ? ['--env', env] : [];
}

/** The arguments of a `vp dotenv` command that runs varlock once. `init` runs it several times. */
export type VarlockCommandArgs = DotenvArgs & { command: Exclude<DotenvArgs['command'], 'init'> };

/** The arguments of the varlock CLI for a `vp dotenv` command. */
export function varlockArgs(args: VarlockCommandArgs): Array<string> {
  switch (args.command) {
    case 'check':
      return loadGraphArgs(args.env, '--agent', '--include-internal');
    case 'print':
      // `--agent` masks the sensitive values.
      return loadGraphArgs(args.env, ...(args.reveal ? [] : ['--agent']));
    case 'explain':
      // `varlock explain` requires a key. The pretty `load` output is the
      // all-items view, and it masks sensitive values the same way.
      return [...(args.key ? ['explain', args.key] : ['load']), ...envArgs(args.env)];
    case 'scan':
      // The app does not get an `@internal` item, or one that `varlock.filter`
      // leaves out, but its value is a secret too.
      return loadGraphArgs(args.env, '--include-internal', '--filter', '*');
    case 'exec':
      return ['run', ...(args.redact ? [] : ['--no-redact-stdout']), '--', ...args.execCommand];
    case 'encrypt':
      // Without `--file`, varlock reads the value from stdin or prompts for it.
      return ['encrypt', ...(args.file ? ['--file', args.file] : [])];
    case 'lock':
      return ['lock'];
    case 'keychain':
      // macOS only. varlock parses the subcommands and options itself.
      return ['keychain', ...args.keychainArgs];
    default: {
      const command: never = args.command;
      throw new Error(`Unknown dotenv command: ${String(command)}`);
    }
  }
}

function tryParseJsonObject(text: string): JsonObject | undefined {
  try {
    const parsed = parseJsonValue(text);
    return isObjectValue(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Parse the JSON object that `varlock load` prints. varlock may write other
 * lines (such as plugin warnings) to stdout before or after it.
 */
export function parseLoadOutput(stdout: string): JsonObject | undefined {
  const whole = tryParseJsonObject(stdout);
  if (whole) {
    return whole;
  }
  const lines = stdout.split(/\r?\n/);
  const first = lines.findIndex((line) => line.startsWith('{'));
  if (first === -1) {
    return undefined;
  }
  for (let end = lines.length; end > first; end--) {
    const parsed = tryParseJsonObject(lines.slice(first, end).join('\n'));
    if (parsed) {
      return parsed;
    }
  }
  return undefined;
}

/** Walk up from `start` to the directory whose `package.json` has `name`. */
export function findPackageRoot(start: string, name: string): string | undefined {
  let dir = path.dirname(start);
  while (true) {
    const manifest = path.join(dir, 'package.json');
    if (fs.existsSync(manifest)) {
      try {
        if (readJsonObject(manifest).name === name) {
          return dir;
        }
      } catch {
        // Not a readable manifest; keep walking.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/** The varlock package that a project uses: its root, its CLI script, and its version. */
export interface VarlockPackage {
  root: string;
  cli: string;
  version: string;
}

function readVarlockPackage(root: string): VarlockPackage {
  const manifest = readJsonObject(path.join(root, 'package.json'));
  const bins = manifest.bin;
  const bin = typeof bins === 'string' ? bins : isObjectValue(bins) ? bins.varlock : undefined;
  if (typeof bin !== 'string' || !bin) {
    throw new Error(`Could not find the 'varlock' bin entry in ${root}/package.json`);
  }
  const version = typeof manifest.version === 'string' ? manifest.version : 'unknown';
  return { root, cli: path.join(root, bin), version };
}

/** `dir` and the directories above it, the nearest first. */
function* directoriesFrom(dir: string): Generator<string> {
  let current = path.resolve(dir);
  let previous: string | undefined;
  while (current !== previous) {
    yield current;
    previous = current;
    current = path.dirname(current);
  }
}

/** The root of the varlock package that a module in `dir` gets, or none. */
function varlockRoot(dir: string): string | undefined {
  for (const parent of directoriesFrom(dir)) {
    const root = path.join(parent, 'node_modules', 'varlock');
    if (fs.existsSync(path.join(root, 'package.json'))) {
      return realPath(root);
    }
  }
  // Yarn Plug'n'Play has no `node_modules`. Elsewhere, a failed `resolve` has a
  // cost: Node.js keeps it for the whole process, so this process would not
  // find the package that `vp dotenv init` or the user installs next.
  if (process.versions.pnp === undefined) {
    return undefined;
  }
  try {
    // varlock does not export `./package.json`, so resolve a public entry.
    const entry = createRequire(path.join(path.resolve(dir), 'package.json')).resolve(
      'varlock/env',
    );
    return findPackageRoot(entry, 'varlock');
  } catch {
    return undefined;
  }
}

/**
 * The varlock package of the project in `projectDir`, or `undefined` when the
 * project does not depend on it.
 *
 * varlock is a dependency of the project and an optional peer dependency of
 * vite-plus, so both get the same copy. The project is searched first, like
 * the varlock Vite integration searches `node_modules/.bin` from the project
 * root.
 */
export function findVarlockPackage(projectDir: string): VarlockPackage | undefined {
  const root = varlockRoot(projectDir) ?? varlockRoot(pkgRoot);
  return root === undefined ? undefined : readVarlockPackage(root);
}

/** The varlock versions that this vite-plus supports: its peer dependency range. */
export function supportedVarlockRange(): string {
  const peers = readJsonObject(path.join(pkgRoot, 'package.json')).peerDependencies;
  const range = isObjectValue(peers) ? peers.varlock : undefined;
  return typeof range === 'string' ? range : '*';
}

/** The parts of a workspace that decide how `vp add` runs in one of its directories. */
export type AddWorkspace = Pick<
  WorkspaceInfoOptional,
  'rootDir' | 'workspacePatterns' | 'packageManager' | 'packageManagerVersion'
>;

/** The nearest directory with a `package.json`, from `dir` up, or `dir`. */
export function packageDirectory(dir: string): string {
  for (const parent of directoriesFrom(dir)) {
    if (fs.existsSync(path.join(parent, 'package.json'))) {
      return parent;
    }
  }
  return path.resolve(dir);
}

/**
 * `file` without symbolic links, or its absolute path when it does not exist.
 * It has the spelling on disk, as the root of Vite does. On Windows, the user
 * can type another letter case or a short name, such as `RUNNER~1`.
 */
export function realPath(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}

/**
 * The arguments of the `vp` command that adds varlock to the package of
 * `projectDir`, at the range that this vite-plus supports.
 *
 * At the root of a workspace with packages, pnpm and Yarn 1 refuse to add a
 * dependency without `-w`. npm, bun, and Yarn 2 or later need no flag there,
 * and Yarn 2 or later reject it. pnpm fails with `-w` outside a workspace,
 * and a `pnpm-workspace.yaml` that only has settings lists no packages.
 */
export function addVarlockArgs(projectDir: string, workspace?: AddWorkspace): Array<string> {
  const dependency = `varlock@${supportedVarlockRange()}`;
  const refusesRoot =
    workspace?.packageManager === 'pnpm' ||
    (workspace?.packageManager === 'yarn' && workspace.packageManagerVersion.startsWith('1.'));
  const atWorkspaceRoot =
    workspace !== undefined &&
    workspace.workspacePatterns.length > 0 &&
    realPath(packageDirectory(projectDir)) === realPath(workspace.rootDir);
  return refusesRoot && atWorkspaceRoot ? ['add', '-w', dependency] : ['add', dependency];
}

/** The command that adds varlock to the package of `projectDir`, for messages. */
export function addVarlockCommand(projectDir: string, workspace?: AddWorkspace): string {
  return `vp ${addVarlockArgs(projectDir, workspace).join(' ')}`;
}

/**
 * How to add varlock, for a message of code that cannot detect the workspace.
 *
 * The workspace detection uses the NAPI binding. This module is in the module
 * graph of `defineConfig`, and a config that imports the built vite-plus by
 * file path has the whole graph in its bundle, dynamic imports included. The
 * bundler cannot load the binding. So the Vite plugins name the case that
 * needs `-w`, and the `vp dotenv` commands and the migration, which have the
 * binding, give the exact command.
 */
export function addVarlockHint(): string {
  return `\`vp add varlock@${supportedVarlockRange()}\` (add \`-w\` at the root of a pnpm or Yarn 1 workspace)`;
}

export const INSTALL_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
export type InstallField = (typeof INSTALL_FIELDS)[number];

/**
 * The `package.json` field that lists varlock, `dependencies` first.
 * `varlock init` checks only `dependencies`, and otherwise adds varlock
 * itself, without the range that Vite+ supports.
 */
export function varlockDependencyField(packageJson: JsonObject): InstallField | undefined {
  return INSTALL_FIELDS.find((field) => {
    const dependencies = packageJson[field];
    return isObjectValue(dependencies) && typeof dependencies.varlock === 'string';
  });
}

/**
 * Move varlock from `from` to `dependencies`, with the same version range.
 * Built server code imports varlock at run time.
 */
export function moveVarlockToDependencies(packageJson: JsonObject, from: InstallField): JsonObject {
  const source = packageJson[from];
  if (from === 'dependencies' || !isObjectValue(source) || source.varlock === undefined) {
    return packageJson;
  }
  const { varlock: range, ...rest } = source;
  const target = isObjectValue(packageJson.dependencies) ? packageJson.dependencies : {};
  // Package managers keep `dependencies` sorted when they add one.
  const dependencies = Object.fromEntries(
    Object.entries({ ...target, varlock: range }).toSorted(([a], [b]) => (a < b ? -1 : 1)),
  );
  // Keep the key order of the file. A new `dependencies` goes where `from` was.
  const entries: Array<[string, JsonValue | undefined]> = [];
  for (const [key, value] of Object.entries(packageJson)) {
    if (key === 'dependencies') {
      entries.push([key, dependencies]);
    } else if (key !== from) {
      entries.push([key, value]);
    } else {
      if (!('dependencies' in packageJson)) {
        entries.push(['dependencies', dependencies]);
      }
      if (Object.keys(rest).length > 0) {
        entries.push([from, rest]);
      }
    }
  }
  return Object.fromEntries(entries);
}

/** Whether the project in `projectDir`, or a workspace root above it, lists varlock. */
function listsVarlock(projectDir: string): boolean {
  for (const dir of directoriesFrom(projectDir)) {
    try {
      if (varlockDependencyField(readJsonObject(path.join(dir, 'package.json'))) !== undefined) {
        return true;
      }
    } catch {
      // No readable manifest here.
    }
  }
  return false;
}

/**
 * How to get varlock into the project in `projectDir`: install it when a
 * `package.json` lists it, as after `git pull`, or else add it with
 * `addCommand`, the exact command, or `addVarlockHint()`.
 */
export function varlockInstallHint(projectDir: string, addCommand?: string): string {
  return listsVarlock(projectDir)
    ? 'package.json lists it, so run `vp install`.'
    : `Add it to the project with ${addCommand === undefined ? addVarlockHint() : `\`${addCommand}\``}.`;
}

/** The error for a project with a schema and no varlock package. */
export function missingVarlockMessage(projectDir: string): string {
  return `${projectDir} has ${DOTENV_SCHEMA_FILE}, but varlock is not installed. ${varlockInstallHint(projectDir)}`;
}

/**
 * The warning for a `varlock` range in a `package.json` that allows versions
 * outside the range this vite-plus supports, or `undefined`. A range that is
 * not semver, such as `workspace:*` or `catalog:`, is not checked.
 * `addCommand` is the command that adds varlock to the package of `file`.
 */
export function varlockRangeWarning(
  range: string,
  file: string,
  addCommand: string,
  supported: string = supportedVarlockRange(),
): string | undefined {
  try {
    if (!normalizeRange(range) || isRangeSubset(range, supported)) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return `varlock ${range} in ${file} allows versions that this version of Vite+ does not support (${supported}). Run \`${addCommand}\`.`;
}

/**
 * A warning when the installed varlock is outside the range that Vite+
 * supports. `addCommand` gives the exact command that adds varlock, and runs
 * only for a warning. Without it, the warning has `addVarlockHint()`.
 */
export async function varlockVersionWarning(
  installed: string,
  addCommand?: () => Promise<string>,
  range: string = supportedVarlockRange(),
): Promise<string | undefined> {
  try {
    if (range === '*' || installed === 'unknown' || satisfies(installed, range)) {
      return undefined;
    }
  } catch {
    // An unparsable version or range: nothing to compare.
    return undefined;
  }
  const add = addCommand === undefined ? addVarlockHint() : `\`${await addCommand()}\``;
  return `varlock ${installed} is installed, but this version of Vite+ supports varlock ${range}. Run ${add}.`;
}

/** varlock telemetry is opt-out. Vite+ turns it off unless the user set the variable. */
export function withVarlockDefaults(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env.VARLOCK_TELEMETRY_DISABLED === undefined
    ? { ...env, VARLOCK_TELEMETRY_DISABLED: '1' }
    : env;
}

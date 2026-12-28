import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isRangeSubset, normalizeRange, satisfies } from 'verkit';

import type { DotenvArgs } from '../../binding/index.js';
import type { WorkspaceInfoOptional } from '../types/workspace.ts';
import type { JsonObject, JsonValue } from '../utils/json-value.ts';
import { isObjectValue, parseJsonObject } from '../utils/json-value.ts';
import { getParentDirectories, pkgRoot, realPath } from '../utils/path.ts';
import { hasOtherImports, setsCurrentEnv, wholeImports } from './schema-header.ts';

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
 * `vp dotenv init` writes in `root`. `undefined` when it would.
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
 * What is at `file`, or `undefined` for nothing. As in varlock, that includes a file in a
 * directory that this user cannot enter.
 */
export function statIfExists(file: string): fs.Stats | undefined {
  try {
    return fs.statSync(file);
  } catch {
    return undefined;
  }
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
    schemaEntry(target, statIfExists(target)?.isDirectory() === true),
  );
}

/** The entry for the path `target` of an `@import` in `file`. A path that ends with `/` is a directory. */
export function importedEntry(file: string, target: string): SchemaEntry {
  const imported = target.startsWith('~/')
    ? path.join(os.homedir(), target.slice(2))
    : path.resolve(path.dirname(file), target);
  return schemaEntry(imported, target.endsWith('/'));
}

/** The files whose header configures the schema that varlock loads in `root`. */
export function schemaEntryFiles(root: string): Array<string> {
  return schemaEntries(root).map(({ file }) => file);
}

/**
 * The schemas that varlock loads in `root`, with those that they import as a whole. The
 * first one with a value for an item decides: a schema comes before its imports, and a
 * later import before an earlier one. The paths of files that exist are real paths.
 */
export function includedSchemas(root: string): Array<SchemaEntry> {
  const included: Array<SchemaEntry> = [];
  const include = (entry: SchemaEntry) => {
    const file = realPath(entry.file);
    const directory = entry.directory === undefined ? undefined : realPath(entry.directory);
    const known = included.filter((other) => other.file === file);
    const stat = statIfExists(file);
    // varlock reports the path of a directory without a `/` at its end.
    if (stat?.isDirectory() || known.some((other) => other.directory === directory)) {
      return;
    }
    included.push({ file, directory });
    if (known.length > 0 || stat === undefined) {
      return;
    }
    for (const target of wholeImports(fs.readFileSync(file, 'utf8')).toReversed()) {
      include(importedEntry(entry.file, target));
    }
  };
  for (const entry of schemaEntries(root).toReversed()) {
    include(entry);
  }
  return included;
}

/**
 * The files that varlock loads in `root` for the environment `env`, without a run of it.
 * `undefined` when only varlock can tell: it reads the values for an import with a
 * condition, for example.
 */
export function filesForEnvironment(root: string, env: string): Array<string> | undefined {
  const names = [`.env.${env}.local`, `.env.${env}`, '.env.local', '.env'];
  const files = new Set<string>();
  for (const { file, directory } of includedSchemas(root)) {
    const envFiles = directory === undefined ? [] : names.map((name) => path.join(directory, name));
    for (const candidate of [...envFiles, file]) {
      // 1Password makes a pipe for `.env`, and Python can make a directory.
      if (statIfExists(candidate)?.isDirectory() !== false) {
        continue;
      }
      const schema = fs.readFileSync(candidate, 'utf8');
      // The files of an import in an env file are not in `includedSchemas`.
      if (hasOtherImports(schema, candidate === file ? wholeImports(schema).length : 0)) {
        return undefined;
      }
      files.add(candidate);
    }
  }
  return [...files];
}

/** A file that varlock loads, with its text. */
export interface SchemaText {
  file: string;
  schema: string;
}

/**
 * The text of each of `files` that exists. An array, because an iterator has no
 * `some()` on Node.js 20, which `vp migrate` upgrades.
 */
export function readSchemas(files: ReadonlyArray<string>): Array<SchemaText> {
  return files.flatMap((file) =>
    fs.existsSync(file) ? [{ file, schema: fs.readFileSync(file, 'utf8') }] : [],
  );
}

/**
 * The first of `files` that selects the environment. One `@currentEnv` counts
 * for the whole schema, also when an imported file has it, and varlock then
 * ignores `--env`.
 */
export function environmentSelector(files: ReadonlyArray<string>): SchemaText | undefined {
  return readSchemas(files).find(({ schema }) => setsCurrentEnv(schema));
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

/** The varlock package that a project uses. */
export interface VarlockPackage {
  root: string;
  /** The script of its command. */
  cli: string;
  version: string;
  /** The directory from which the project reaches it. */
  directory: string;
}

function readVarlockPackage(root: string, directory: string): VarlockPackage {
  const manifest = readJsonObject(path.join(root, 'package.json'));
  const bins = manifest.bin;
  const bin = typeof bins === 'string' ? bins : isObjectValue(bins) ? bins.varlock : undefined;
  if (typeof bin !== 'string' || !bin) {
    throw new Error(`Could not find the 'varlock' bin entry in ${root}/package.json`);
  }
  const version = typeof manifest.version === 'string' ? manifest.version : 'unknown';
  return { root, cli: path.join(root, bin), version, directory };
}

/**
 * The root of the varlock package that a module in `dir` gets, or none. This
 * does not use `require.resolve()`: Node.js keeps a failed result for the whole
 * process, which then would not find the package that `vp dotenv init` or the
 * user installs next.
 */
export function varlockRoot(dir: string): string | undefined {
  for (const parent of getParentDirectories(path.resolve(dir))) {
    const root = path.join(parent, 'node_modules', 'varlock');
    if (fs.existsSync(path.join(root, 'package.json'))) {
      return realPath(root);
    }
  }
  return undefined;
}

/** Whether the code in `directory` itself reaches varlock, and not only this vite-plus. */
export function reachesVarlock(directory: string): boolean {
  return varlockRoot(directory) !== undefined;
}

/**
 * The varlock package that the first of `directories` reaches, or `undefined`
 * when the project does not depend on it.
 *
 * varlock is a dependency of the project and an optional peer dependency of
 * vite-plus, so both get the same copy. vite-plus is the last place to look.
 */
export function findVarlockPackage(
  ...directories: ReadonlyArray<string>
): VarlockPackage | undefined {
  for (const directory of [...directories, pkgRoot]) {
    const root = varlockRoot(directory);
    if (root !== undefined) {
      return readVarlockPackage(root, directory);
    }
  }
  return undefined;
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
  for (const parent of getParentDirectories(path.resolve(dir))) {
    if (fs.existsSync(path.join(parent, 'package.json'))) {
      return parent;
    }
  }
  return path.resolve(dir);
}

/**
 * The arguments of the `vp` command that adds varlock to the package of
 * `projectDir`, at the range that this vite-plus supports.
 *
 * At the root of a workspace with packages, pnpm and Yarn 1 refuse to add a
 * dependency without `-w`. npm, bun, and Yarn 2 or later need no flag there,
 * and Yarn 2 or later reject it. pnpm fails with `-w` without a
 * `pnpm-workspace.yaml`, also when `package.json` has `workspaces`, and a file
 * that only has settings lists no packages.
 */
export function addVarlockArgs(projectDir: string, workspace?: AddWorkspace): Array<string> {
  const dependency = `varlock@${supportedVarlockRange()}`;
  const atWorkspaceRoot =
    workspace !== undefined &&
    workspace.workspacePatterns.length > 0 &&
    realPath(packageDirectory(projectDir)) === realPath(workspace.rootDir);
  return atWorkspaceRoot && refusesRootDependency(workspace)
    ? ['add', '-w', dependency]
    : ['add', dependency];
}

function refusesRootDependency({
  rootDir,
  packageManager,
  packageManagerVersion,
}: AddWorkspace): boolean {
  if (packageManager === 'pnpm') {
    return fs.existsSync(path.join(rootDir, 'pnpm-workspace.yaml'));
  }
  return packageManager === 'yarn' && isYarn1(packageManagerVersion);
}

/**
 * Whether `version` allows only Yarn 1. It can be a range, such as `1.x` for a
 * Yarn 1 lockfile. A tag does not count.
 */
function isYarn1(version: string): boolean {
  return Boolean(normalizeRange(version)) && isRangeSubset(version, '<2.0.0');
}

/** A `vp` command for messages. cmd.exe and some zsh setups change a `^` without quotes. */
export function vpCommandLine(args: ReadonlyArray<string>): string {
  return ['vp', ...args.map((arg) => (arg.includes('^') ? `"${arg}"` : arg))].join(' ');
}

/** The command that adds varlock to the package of `projectDir`, for messages. */
export function addVarlockCommand(projectDir: string, workspace?: AddWorkspace): string {
  return vpCommandLine(addVarlockArgs(projectDir, workspace));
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
  const command = vpCommandLine(['add', `varlock@${supportedVarlockRange()}`]);
  return `\`${command}\` (add \`-w\` at the root of a pnpm or Yarn 1 workspace)`;
}

export const INSTALL_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
export type InstallField = (typeof INSTALL_FIELDS)[number];

/** The `package.json` field that lists varlock, `dependencies` first. */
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
  for (const dir of getParentDirectories(path.resolve(projectDir))) {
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
 * only for a warning. Without it, the warning has `addVarlockHint()`. `app` is the
 * directory of the package, when the user is in another one.
 */
export async function varlockVersionWarning(
  installed: string,
  addCommand?: () => Promise<string>,
  range: string = supportedVarlockRange(),
  app?: string,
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
  const [place, there] = app === undefined ? ['', ''] : [`In ${app}, `, ' there'];
  return `${place}varlock ${installed} is installed, but this version of Vite+ supports varlock ${range}. Run ${add}${there}.`;
}

/** varlock telemetry is opt-out. Vite+ turns it off unless the user set the variable. */
export function withVarlockDefaults(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env.VARLOCK_TELEMETRY_DISABLED === undefined
    ? { ...env, VARLOCK_TELEMETRY_DISABLED: '1' }
    : env;
}

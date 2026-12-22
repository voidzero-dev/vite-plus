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

export type DotenvFormat = 'env' | 'json' | 'shell';

// This module is part of the config graph that `defineConfig` loads, so it
// reads JSON without `utils/json.ts`, which pulls in `jsonc-parser`.
function readJsonObject(file: string): JsonObject {
  return parseJsonObject(fs.readFileSync(file, 'utf8'), file);
}

export const DOTENV_SCHEMA_FILE = '.env.schema';

/**
 * The paths of `varlock.loadPath` in the `package.json` of `root`, resolved
 * from `root`, or `undefined` when it sets none. varlock reads the field in
 * its working directory and then loads only these paths: a directory with its
 * `.env.schema` and env files, or a file as an entry. An empty list loads the
 * working directory, as no `loadPath` does.
 */
export function varlockLoadPaths(root: string): Array<string> | undefined {
  let config: JsonValue | undefined;
  try {
    config = readJsonObject(path.join(root, 'package.json')).varlock;
  } catch {
    return undefined;
  }
  if (!isObjectValue(config) || !config.loadPath) {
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

/**
 * The files whose header configures the schema that varlock loads in `root`:
 * `.env.schema` of each directory in `varlock.loadPath` and each file it
 * names, or `root/.env.schema` without a `loadPath`. A file may not exist.
 */
export function schemaEntryFiles(root: string): Array<string> {
  const loadPaths = varlockLoadPaths(root);
  if (loadPaths === undefined) {
    return [path.join(root, DOTENV_SCHEMA_FILE)];
  }
  return loadPaths.map((entry) =>
    fs.statSync(entry, { throwIfNoEntry: false })?.isDirectory()
      ? path.join(entry, DOTENV_SCHEMA_FILE)
      : entry,
  );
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

/**
 * How `vp dotenv` runs the varlock CLI and handles its stdout.
 *
 * - `inherit`: varlock writes to the terminal directly.
 * - `check`: stdout is discarded and replaced by a pass line. varlock reports
 *   validation errors on stderr, which stays attached.
 * - `masked`: stdout is redacted JSON (`load --agent`), which Vite+ renders in
 *   the requested format. varlock rejects `--agent` for `env` and `shell`.
 */
export type VarlockOutputMode = 'inherit' | 'check' | 'masked';

export interface VarlockInvocation {
  argv: Array<string>;
  output: VarlockOutputMode;
}

function envArgs(env: string | undefined | null): Array<string> {
  return env ? ['--env', env] : [];
}

/**
 * `hasSchema` tells whether the project has a `.env.schema`, which decides
 * whether `varlock init` may prompt.
 */
export function buildVarlockInvocation(args: DotenvArgs, hasSchema: boolean): VarlockInvocation {
  switch (args.command) {
    case 'init':
      // `--agent` is varlock's non-interactive mode: default answers, no
      // prompts. With a schema, `varlock init` writes a new one only over a
      // schema that it cannot parse, and its prompts then offer to delete the
      // example file and the values of other env files that went into the new
      // schema. Vite+ puts the original schema back, so it must not prompt.
      return {
        argv: args.interactive && !hasSchema ? ['init'] : ['init', '--agent'],
        output: 'inherit',
      };
    case 'check':
      // The full graph lists every item, also the ones without a value.
      return {
        argv: ['load', '--format', 'json-full', '--compact', '--agent', ...envArgs(args.env)],
        output: 'check',
      };
    case 'print':
      if (args.reveal) {
        return {
          argv: ['load', '--format', args.format, ...envArgs(args.env)],
          output: 'inherit',
        };
      }
      return {
        argv: ['load', '--format', 'json', '--agent', ...envArgs(args.env)],
        output: 'masked',
      };
    case 'explain':
      // `varlock explain` requires a key. The pretty `load` output is the
      // all-items view, and it masks sensitive values the same way.
      return {
        argv: args.key
          ? ['explain', args.key, ...envArgs(args.env)]
          : ['load', ...envArgs(args.env)],
        output: 'inherit',
      };
    case 'scan':
      return {
        argv: [
          'scan',
          ...(args.staged ? ['--staged'] : []),
          ...(args.includeIgnored ? ['--include-ignored'] : []),
          ...args.targets,
        ],
        output: 'inherit',
      };
    case 'exec':
      return { argv: ['run', '--', ...args.execCommand], output: 'inherit' };
    case 'encrypt':
      // Without `--file`, varlock reads the value from stdin or prompts for it.
      return {
        argv: ['encrypt', ...(args.file ? ['--file', args.file] : [])],
        output: 'inherit',
      };
    case 'lock':
      return { argv: ['lock'], output: 'inherit' };
    case 'keychain':
      // macOS only. varlock parses the subcommands and options itself.
      return { argv: ['keychain', ...args.keychainArgs], output: 'inherit' };
    default: {
      const command: never = args.command;
      throw new Error(`Unknown dotenv command: ${String(command)}`);
    }
  }
}

const SAFE_VALUE = /^[\w@%+=:,./-]*$/;

function stringifyValue(value: JsonValue | undefined): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (value === null || value === undefined) {
    return '';
  }
  return JSON.stringify(value) ?? '';
}

function quoteEnvValue(value: string): string {
  if (SAFE_VALUE.test(value)) {
    return value;
  }
  // Single quotes are literal in dotenv files: no `$` expansion and no escapes.
  if (!/['\n\r]/.test(value)) {
    return `'${value}'`;
  }
  const escaped = value
    .replaceAll('\\', String.raw`\\`)
    .replaceAll('"', String.raw`\"`)
    .replaceAll('\n', String.raw`\n`)
    .replaceAll('\r', String.raw`\r`);
  return `"${escaped}"`;
}

function quoteShellValue(value: string): string {
  if (SAFE_VALUE.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Render the redacted values from `varlock load --format json --agent`. */
export function renderMaskedValues(values: JsonObject, format: DotenvFormat): string {
  if (format === 'json') {
    return `${JSON.stringify(values, null, 2)}\n`;
  }
  const lines = Object.entries(values).map(([key, value]) => {
    const text = stringifyValue(value);
    return format === 'shell'
      ? `export ${key}=${quoteShellValue(text)}`
      : `${key}=${quoteEnvValue(text)}`;
  });
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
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
 * Parse the JSON object that `varlock load --format json` prints. varlock may
 * write other lines (such as plugin warnings) to stdout before or after it.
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

/**
 * The files that varlock loaded, from the `sources` of the `json-full` graph.
 * varlock lists them with the highest priority first, so they are reversed
 * into load order: `.env.schema`, `.env`, `.env.local`, `.env.[env]`, and
 * `.env.[env].local`. Their paths are relative to the `basePath` of the
 * graph, a `varlock.loadPath` directory for example, and come out relative
 * to `cwd`.
 */
export function loadedFiles(
  graph: { sources?: unknown; basePath?: unknown },
  cwd: string,
): Array<string> {
  const sources = graph.sources;
  if (!Array.isArray(sources)) {
    return [];
  }
  const base = typeof graph.basePath === 'string' ? graph.basePath : cwd;
  return sources
    .filter(isObjectValue)
    .filter((source) => source.enabled !== false)
    .map((source) => source.path)
    .filter((file): file is string => typeof file === 'string')
    .map((file) => path.relative(cwd, path.resolve(base, file)))
    .toReversed();
}

/**
 * The warning for `--env <name>` when varlock loaded neither `.env.<name>` nor
 * `.env.<name>.local`: varlock accepts any name, so a typo passes silently.
 */
export function unmatchedEnvWarning(
  graph: JsonObject | undefined,
  env: string,
  cwd: string,
): string | undefined {
  if (!graph) {
    return undefined;
  }
  const names = new Set([`.env.${env}`, `.env.${env}.local`]);
  if (loadedFiles(graph, cwd).some((file) => names.has(path.basename(file)))) {
    return undefined;
  }
  return `varlock loaded no .env.${env} or .env.${env}.local file for \`--env ${env}\`. Check the environment name.`;
}

/**
 * The pass line of `vp dotenv check`, from the `json-full` graph: the number
 * of config items, how many of them have a value, and the files that varlock
 * loaded, which show the environment that the check covered. A schema can
 * declare optional items that no file sets, so the two numbers can differ.
 */
export function formatCheckPassMessage(graph: JsonObject | undefined, cwd: string): string {
  const config = graph?.config;
  if (!graph || !isObjectValue(config)) {
    return 'Found no errors in the env config';
  }
  const items = Object.values(config);
  const withValue = items.filter((item) => isObjectValue(item) && item.value !== undefined).length;
  const count = `${items.length} config ${items.length === 1 ? 'item' : 'items'}`;
  const message = `Found no errors in ${count} (${withValue} ${withValue === 1 ? 'has' : 'have'} a value)`;
  const files = loadedFiles(graph, cwd);
  return files.length > 0 ? `${message}, loaded from ${files.join(', ')}` : message;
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
function packageDirectory(dir: string): string {
  for (const parent of directoriesFrom(dir)) {
    if (fs.existsSync(path.join(parent, 'package.json'))) {
      return parent;
    }
  }
  return path.resolve(dir);
}

/** `file` without symbolic links, or its absolute path when it does not exist. */
export function realPath(file: string): string {
  try {
    return fs.realpathSync(file);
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

const INSTALL_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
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

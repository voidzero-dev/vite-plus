import fs from 'node:fs';
import path from 'node:path';

import { parse as parseJsonc } from 'jsonc-parser';

import type { LiteralCommandToken } from '../../../binding/index.js';
import { parseLiteralCommands } from '../../../binding/index.js';
import type { WorkspacePackage } from '../../types/index.ts';
import type { JsonObject, JsonValue } from '../../utils/json.ts';
import { editJsonFile, isJsonFile, readJsonValue, writeJsonFile } from '../../utils/json.ts';
import { readNearestPackageJson } from '../../utils/package.ts';
import { displayRelative } from '../../utils/path.ts';
import { NODE_OPTIONS_WITH_VALUE, SCRIPT_EXTENSIONS } from '../../vpx-script.ts';
import { collectHookUses, findGitHookFiles, sourceTreeMatches } from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import type { DependencyBag } from './shared.ts';
import {
  CODE_EXTENSIONS,
  COMMAND_LAUNCHERS,
  declaresRuntimeDependency,
  findDeclaredSpec,
  getCommandStartIndex,
  isPlainRecord,
  LINT_STAGED_JSON_CONFIG_FILES,
  readPackageJsonIfExists,
  RETENTION_SCAN_SKIP_DIRS,
  SHELL_STATE_COMMANDS,
  warnMigration,
} from './shared.ts';

/** A module that `--require` or `--import` loads before the scripts. */
export interface Preload {
  script: string;
  required: boolean;
}

/** What decides how the Vite+ loader runs a script. */
export interface ScriptLoad {
  /**
   * `require()` loads the script. A tsconfig or package.json then makes it an ES module only
   * when it imports or exports a type.
   */
  required?: boolean;
  /** The tsconfig the command selects for every file, relative to its working directory. */
  tsconfig?: string;
  /** The `--conditions` of the command, for `exports` and `imports` in package.json. */
  conditions?: ReadonlyArray<string>;
  /** The preloads of the command, which can add handlers of their own to Node.js. */
  preloads?: ReadonlyArray<Preload>;
}

type LoadOptions = Omit<ScriptLoad, 'required'>;

/** Runner-specific behavior; parsing, file edits, and dependency retention are shared. */
export interface ScriptRunnerMigration {
  name: string;
  aliases?: ReadonlyArray<string>;
  watchSubcommand?: boolean;
  dependencies: ReadonlyArray<string>;
  commandPattern: RegExp;
  loaderPattern: RegExp;
  envShebang: RegExp;
  shebangPattern: RegExp;
  includeExtensionlessShebangs?: boolean;
  codeReference: RegExp;
  /** Runner-specific source scanning, including meaningful type references. */
  codeUsesRunner?: (content: string, file: string) => boolean;
  textReference: RegExp;
  configValue: RegExp;
  referenceFileNamePattern?: RegExp;
  keepOptions: ReadonlyMap<string, string>;
  dropOptions?: ReadonlySet<string>;
  optionsWithValue?: ReadonlySet<string>;
  testWithoutFilesReason: string;
  envKeepReason: (assignments: ReadonlyArray<string>) => string | undefined;
  scriptKeepReason?: (
    cwd: string | undefined,
    script: string,
    load: ScriptLoad,
  ) => string | undefined;
  isLoader?: (option: string, value: string) => boolean;
  /** Loader imports that can keep Node.js and use the public registration entry. */
  isRegister?: (option: string, value: string) => boolean;
  registerEnvKeepReason?: (assignments: ReadonlyArray<string>) => string | undefined;
  registerKeepOptions?: ReadonlyMap<string, string>;
  registerPreloadKeepReason?: (option: string, value: string) => string | undefined;
  registerInlineCodeKeepReason?: (code: string) => string | undefined;
  /** Require a literal Node.js invocation when configuration preflight depends on its argv. */
  registerEnvRequiresNode?: boolean;
  prepareRun?: (
    args: ReadonlyArray<string>,
    context: {
      cwd: string | undefined;
      environment: ReadonlyArray<string>;
      nodeLoader: boolean;
      executable: string;
      shebang?: boolean;
      publicRegister?: boolean;
      /** Original literal NODE_OPTIONS arguments, or undefined when they cannot be parsed. */
      nodeOptionsArgs?: ReadonlyArray<string>;
    },
  ) => {
    keepReason?: string;
    /** Argument indices after the executable; no value removes that argument. */
    edits?: ReadonlyArray<{ index: number; value?: string }>;
    /** Options to add before the existing arguments, without changing their source ranges. */
    prependArgs?: ReadonlyArray<string>;
  };
  /**
   * Also detect a project where only source, configuration, or a runtime dependency
   * uses the runner. Without it, only a command or shebang that is kept counts.
   */
  detectKeptUses?: boolean;
}

// How a command runs a program in another package: from another directory, or with a package
// manager that selects a package or directory.
const RUNS_ELSEWHERE = new RegExp(
  [
    /(?:^|[\s;&|("'`])(?:cd|chdir|pushd|lerna)\s/.source,
    /(?:^|[\s;&|("'`/\\])(?:pnpm|npm|npx|yarn|bun|bunx|vp|env)(?:\.\w+)?\s(?:[^;&|]*\s)?(?:-[CFrw]\S*|--(?:chdir|cwd|dir|filter|filter-prod|prefix|recursive|workspaces?)(?=[\s=])|recursive\s|workspaces?\s)/
      .source,
  ].join('|'),
);

const LOADER_OPTIONS = new Set([
  '--import',
  '--loader',
  '--experimental-loader',
  '--require',
  '-r',
]);
const LOADER_SETTINGS = new Set(['import', 'loader', 'require']);
const KEEP_REPL = '`vpx` does not start a TypeScript REPL';
const KEEP_SHELL =
  'the command uses shell syntax that vp migrate does not rewrite, such as pipes, variables, or subshells';
const KEEP_WATCH_TEST = '`vpx --watch` does not run `--test`';

// package.json fields that name a runner without using it: dependency declarations and prose.
const IGNORED_FIELDS = new Set([
  'bundleDependencies',
  'bundledDependencies',
  'dependencies',
  'description',
  'devDependencies',
  'keywords',
  'name',
  'optionalDependencies',
  'overrides',
  'peerDependencies',
  'peerDependenciesMeta',
  'pnpm',
  'resolutions',
]);
const REFERENCE_EXTENSIONS: ReadonlySet<string> = new Set([
  ...CODE_EXTENSIONS,
  '.json',
  '.jsonc',
  '.toml',
  '.yml',
  '.yaml',
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.ps1',
  '.cmd',
  '.bat',
]);
// Lockfiles name packages without using them.
const LOCKFILES = new Set([
  'bun.lock',
  'npm-shrinkwrap.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
]);
// The scan for remaining runner uses reads build output, which can still load tsx, but not
// caches and reports.
const USE_SCAN_SKIP_DIRS: ReadonlySet<string> = new Set([
  ...RETENTION_SCAN_SKIP_DIRS,
  '.cache',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.vite',
  'coverage',
]);

export interface ScriptRunnerCommandRewrite {
  command: string;
  /** Why the runner stays in part of the command. */
  kept: Array<string>;
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

interface Rewrite {
  command: string;
  environment: ReadonlyArray<string>;
  /** The directory the next segment runs in, or undefined when it is not known. */
  cwd?: string;
  edits: Array<Edit>;
  kept: Array<string>;
  /** Package scripts already being checked through an inherited preload. */
  checkingScripts: ReadonlySet<string>;
}

function unknownUseReason(runner: ScriptRunnerMigration): string {
  return `vp migrate does not rewrite this use of ${runner.name}`;
}

/**
 * Rewrite supported runner and Node.js loader invocations while preserving shell
 * syntax and arguments. Unsupported forms remain, with their reasons in `kept`.
 */
export function rewriteScriptRunnerCommand(
  runner: ScriptRunnerMigration,
  command: string,
  cwd?: string,
  environment: ReadonlyArray<string> = [],
  checkingScripts: ReadonlySet<string> = new Set(),
): ScriptRunnerCommandRewrite {
  if (!runner.commandPattern.test(command) && !runner.envKeepReason(environment)) {
    return { command, kept: [] };
  }
  const segments = parseLiteralCommands(command, true);
  // The parser rejects `$VAR`; cmd.exe expands `%VAR%` too.
  if (!segments || /%\w+%/.test(command)) {
    return { command, kept: [KEEP_SHELL] };
  }
  const rewrite: Rewrite = { command, cwd, environment, edits: [], kept: [], checkingScripts };
  for (const tokens of segments) {
    const name = tokens[0].value;
    // After `cd` or another shell state change, scripts are no longer checked.
    if (SHELL_STATE_COMMANDS.includes(name) || name === 'chdir') {
      rewrite.cwd = undefined;
      continue;
    }
    rewriteSegment(runner, rewrite, tokens);
  }
  const rewritten = applyEdits(command, rewrite.edits);
  if (!rewrite.kept.length && runner.commandPattern.test(rewritten)) {
    rewrite.kept.push(unknownUseReason(runner));
  }
  return { command: rewritten, kept: rewrite.kept };
}

function rewriteSegment(
  runner: ScriptRunnerMigration,
  rewrite: Rewrite,
  tokens: Array<LiteralCommandToken>,
): void {
  const values = tokens.map(({ value }) => value);
  // Environment assignments and cross-env stay in front of the command.
  let first = 0;
  const skipAssignments = () => {
    while (/^[A-Za-z_]\w*=/.test(values[first] ?? '')) {
      first++;
    }
  };
  skipAssignments();
  // cross-env-shell runs its command, given as one quoted argument, in a shell.
  const shell = values[first] === 'cross-env-shell';
  if (values[first] === 'cross-env' || shell) {
    first++;
    skipAssignments();
  }
  // Inspect simple `env KEY=value command` wrappers. Options can change the
  // environment or working directory, so retain preloads for those forms.
  let unknownEnvironment = false;
  while (values[first] === 'env') {
    first++;
    if (values[first] === '--') {
      first++;
    }
    if (values[first]?.startsWith('-')) {
      unknownEnvironment = true;
      break;
    }
    skipAssignments();
  }
  if (first >= values.length) {
    return;
  }
  // Runner hooks in NODE_OPTIONS must be replaced together with command changes.
  // Environment assignments also reach the commands a launcher runs.
  const assignments = [...rewrite.environment, ...values.slice(0, first)];
  const envReason = runner.envKeepReason(assignments);
  const environment = scanEnvironmentOptions(runner, assignments);
  if (unknownEnvironment) {
    environment.keepReason ??= inheritedOptionsKeepReason(runner);
  }
  environment.keepReason ??= runner.registerEnvKeepReason?.(assignments);
  const editStart = rewrite.edits.length;
  const keptStart = rewrite.kept.length;
  const start = first + getCommandStartIndex(values.slice(first));
  const directRunner =
    values[start] === runner.name || runner.aliases?.includes(values[start]) === true;
  environment.keepReason ??= scriptsKeepReason(
    runner,
    rewrite.cwd,
    environment.preloads,
    [],
    loadOptions(runner, directRunner ? scanRunner(runner, tokens, start) : undefined, assignments),
  );
  // Nested wrappers can reveal another environment command whose assignments
  // and options were not inspected above.
  if (['env', 'cross-env', 'cross-env-shell'].includes(values[start])) {
    environment.keepReason ??= inheritedOptionsKeepReason(runner);
  }
  const launcher = COMMAND_LAUNCHERS.get(values[start]);
  if (directRunner) {
    // Inherited startup hooks also matter when no register import needs replacing.
    rewriteRunner(
      runner,
      rewrite,
      tokens,
      first,
      start,
      envReason ?? environment.keepReason,
      assignments,
    );
  } else if (values[start] === 'node') {
    rewriteNodeLoader(runner, rewrite, tokens, first, start, envReason, assignments, environment);
  } else if (shell || launcher) {
    const commands = shell
      ? tokens.slice(start)
      : tokens.slice(start + 1).filter((_, index) => launcher?.(values[start + index]));
    let checked = commands.length > 0;
    for (const token of commands) {
      if (!rewriteQuotedCommand(runner, rewrite, token, assignments)) {
        checked = false;
      }
    }
    if (!checked && environment.replacements.length && runner.registerEnvRequiresNode) {
      rewrite.kept.push(
        `vp migrate only replaces ${runner.name} in NODE_OPTIONS when every launcher target is a quoted literal node command`,
      );
    }
  } else if (values.slice(start).some((value) => runner.commandPattern.test(value))) {
    rewrite.kept.push(unknownUseReason(runner));
  } else if (environment.replacements.length && runner.registerEnvRequiresNode) {
    rewrite.kept.push(
      `vp migrate only replaces ${runner.name} in NODE_OPTIONS for a literal node command`,
    );
  }
  if (!environment.replacements.length) {
    return;
  }
  // All children inherit this assignment. Keep it and their edits together if one
  // still needs the old runner, rather than installing competing loaders.
  const taskStart = ['npm', 'pnpm', 'yarn', 'bun'].includes(values[start]) ? start : first;
  const reason =
    environment.keepReason ??
    packageTaskKeepReason(runner, rewrite, values.slice(taskStart), assignments);
  if (reason && rewrite.kept.length === keptStart) {
    rewrite.kept.push(reason);
  }
  if (rewrite.kept.length !== keptStart) {
    rewrite.edits.length = editStart;
    return;
  }
  for (const replacement of environment.replacements) {
    const index = replacement.index - rewrite.environment.length;
    if (index >= 0) {
      rewrite.edits.push(literalEdit(rewrite.command, tokens[index], replacement.value));
    }
  }
}

function inheritedOptionsKeepReason(runner: ScriptRunnerMigration): string {
  return `\`NODE_OPTIONS\` loads ${runner.name} into a child command that vp migrate cannot check`;
}

/** Check package scripts that inherit a preload without changing their definitions here. */
function taskKeepReason(
  runner: ScriptRunnerMigration,
  rewrite: Rewrite,
  name: string | undefined,
  inherited: ReadonlyArray<string>,
  lifecycle: boolean,
): string | undefined {
  if (!name || !rewrite.cwd) {
    return inheritedOptionsKeepReason(runner);
  }
  const scripts = readNearestPackageJson(rewrite.cwd)?.scripts;
  if (!isPlainRecord(scripts) || typeof scripts[name] !== 'string') {
    return inheritedOptionsKeepReason(runner);
  }
  const names = lifecycle ? [`pre${name}`, name, `post${name}`] : [name];
  for (const task of names) {
    const command = scripts[task];
    if (typeof command !== 'string') {
      continue;
    }
    const key = `${rewrite.cwd}\0${task}`;
    if (rewrite.checkingScripts.has(key)) {
      return inheritedOptionsKeepReason(runner);
    }
    const checking = new Set([...rewrite.checkingScripts, key]);
    // The task has its own migration. Check that result under the inherited
    // preload too: `node file.cts` can need the runner without naming it in the task.
    const migrated = rewriteScriptRunnerCommand(runner, command, rewrite.cwd, [], checking);
    const reason =
      migrated.kept[0] ??
      rewriteScriptRunnerCommand(runner, migrated.command, rewrite.cwd, inherited, checking)
        .kept[0];
    if (reason) {
      return `script \`${task}\` needs ${runner.name}: ${reason}`;
    }
  }
  return undefined;
}

function packageTaskKeepReason(
  runner: ScriptRunnerMigration,
  rewrite: Rewrite,
  values: ReadonlyArray<string>,
  inherited: ReadonlyArray<string>,
): string | undefined {
  const [manager, command] = values;
  if (!['npm', 'pnpm', 'yarn', 'bun'].includes(manager)) {
    return undefined;
  }
  if (['exec', 'x', 'dlx'].includes(command)) {
    return undefined;
  }
  const explicitRun = command === 'run' || command === 'run-script';
  const name = explicitRun ? values[2] : command;
  const expectedLength = explicitRun ? 3 : 2;
  // Includes lifecycle commands and script shorthands. Extra arguments can select
  // another workspace or supply an entry that the script itself does not name.
  if (values.length !== expectedLength || name?.startsWith('-')) {
    return inheritedOptionsKeepReason(runner);
  }
  return taskKeepReason(runner, rewrite, name, inherited, true);
}

function applyEdits(command: string, pending: ReadonlyArray<Edit>): string {
  let rewritten = command;
  // An option normalization and a loader removal can cover the same whitespace.
  const edits: Array<Edit> = [];
  for (const edit of pending.toSorted((a, b) => b.start - a.start || b.end - a.end)) {
    const previous = edits.at(-1);
    if (previous?.text === '' && edit.text === '' && edit.end >= previous.start) {
      previous.start = Math.min(previous.start, edit.start);
      previous.end = Math.max(previous.end, edit.end);
    } else {
      edits.push({ ...edit });
    }
  }
  for (const edit of edits) {
    rewritten = rewritten.slice(0, edit.start) + edit.text + rewritten.slice(edit.end);
  }
  return rewritten;
}

/** Preserve the surrounding quote style when replacing one complete shell token. */
function literalEdit(command: string, token: LiteralCommandToken, value: string): Edit {
  const raw = command.slice(token.start, token.end);
  const assignment = /^([A-Za-z_]\w*=)/.exec(raw);
  const prefix = assignment?.[1] ?? '';
  const quote = raw[prefix.length];
  const preserveQuote = prefix !== '' || raw.endsWith(quote);
  let content = value.slice(prefix.length);
  if (quote === "'" && preserveQuote) {
    content = `'${content.replaceAll("'", String.raw`'\''`)}'`;
  } else if ((quote === '"' && preserveQuote) || !/^[\w./=:-]+$/.test(content)) {
    content = `"${content.replaceAll(/[\\"$`]/g, String.raw`\$&`)}"`;
  }
  return { start: token.start, end: token.end, text: `${prefix}${content}` };
}

interface EnvironmentOptions {
  replacements: Array<{ index: number; value: string }>;
  preloads: Array<Preload>;
  conditions: Array<string>;
  args?: Array<string>;
  keepReason?: string;
}

/** NODE_OPTIONS uses double quotes and spaces, not shell single quotes or tab separators. */
function scanEnvironmentOptions(
  runner: ScriptRunnerMigration,
  assignments: ReadonlyArray<string>,
): EnvironmentOptions {
  const result: EnvironmentOptions = { replacements: [], preloads: [], conditions: [], args: [] };
  for (const [index, assignment] of assignments.entries()) {
    if (!/^NODE_OPTIONS=/i.test(assignment)) {
      continue;
    }
    const value = assignment.slice(13);
    const shellOnlySyntax = value.includes("'") || value.replaceAll(/"[^"]*"/g, '').includes('\t');
    const segments = shellOnlySyntax ? undefined : parseLiteralCommands(value, false);
    if (!segments || segments.length !== 1) {
      result.args = undefined;
      if (runner.commandPattern.test(value)) {
        result.keepReason =
          runner.envKeepReason([assignment]) ??
          `NODE_OPTIONS loads ${runner.name} hooks that vp migrate cannot replace`;
      }
      continue;
    }
    result.args?.push(...segments[0].map(({ value }) => value));
    const scanned = scanOptions(runner, segments[0], 0, false);
    result.preloads.push(...scanned.preloads);
    result.conditions.push(...scanned.conditions);
    result.keepReason ??= scanned.registerKeepReason;
    if (scanned.loaders !== scanned.imports.length || scanned.entryIndex !== segments[0].length) {
      if (runner.commandPattern.test(value)) {
        result.keepReason =
          runner.envKeepReason([assignment]) ??
          `NODE_OPTIONS loads ${runner.name} hooks that vp migrate cannot replace`;
      }
      continue;
    }
    if (scanned.imports.length) {
      result.replacements.push({
        index,
        value: `${assignment.slice(0, 13)}${applyEdits(value, importEdits(value, scanned))}`,
      });
    }
  }
  return result;
}

/**
 * An option's name without `=value`. Node.js reads `_` as `-` in long option names, as
 * in `--watch_path`, and so does `vpx`.
 */
function optionName(arg: string): string {
  const name = arg.split('=', 1)[0];
  return name.startsWith('--') ? `--${name.slice(2).replaceAll('_', '-')}` : name;
}

/** Remove `tokens[index]` with the space before it. */
function removal(tokens: Array<LiteralCommandToken>, index: number): Edit {
  return { start: tokens[index - 1]?.end ?? tokens[index].start, end: tokens[index].end, text: '' };
}

// The variables that select a tsconfig for the Vite+ loader, in its order.
const TSCONFIG_VARIABLES = [
  'VP_SCRIPT_TSCONFIG',
  'TSX_TSCONFIG_PATH',
  'TS_NODE_PROJECT',
  'OXC_TSCONFIG_PATH',
];

/** The tsconfig that literal assignments select, where the last value of a name applies. */
function environmentTsconfig(assignments: ReadonlyArray<string>): string | undefined {
  return TSCONFIG_VARIABLES.map((name) =>
    assignments.findLast((assignment) => assignment.startsWith(`${name}=`))?.slice(name.length + 1),
  ).find(Boolean);
}

/** What the scanned options and literal assignments select for the Vite+ loader. */
function loadOptions(
  runner: ScriptRunnerMigration,
  scanned: ScannedOptions | undefined,
  environment: ReadonlyArray<string>,
): LoadOptions {
  const inherited = scanEnvironmentOptions(runner, environment);
  return {
    tsconfig: scanned?.tsconfig ?? environmentTsconfig(environment),
    conditions: [...inherited.conditions, ...(scanned?.conditions ?? [])],
    preloads: [...inherited.preloads, ...(scanned?.preloads ?? [])],
  };
}

/** Whether a preload is a file of the project, not a package. */
export function isLocalPreload({ script }: Preload): boolean {
  return script.startsWith('.') || path.isAbsolute(script);
}

/** Why the Vite+ loader cannot run the local preloads or the scripts after them. */
function scriptsKeepReason(
  runner: ScriptRunnerMigration,
  cwd: string | undefined,
  preloads: ReadonlyArray<Preload>,
  scripts: ReadonlyArray<string>,
  load: LoadOptions,
): string | undefined {
  for (const { script, required } of [
    ...preloads.filter(isLocalPreload),
    ...scripts.map((script) => ({ script, required: false })),
  ]) {
    const reason = runner.scriptKeepReason?.(cwd, script, { ...load, required });
    if (reason) {
      return reason;
    }
  }
  return undefined;
}

/**
 * Why `vpx` cannot run an invocation: `positionals` are the entry
 * and its arguments, or with `--test`, the test files; `preloads` are the `--require`
 * and `--import` modules, which load first.
 */
function runKeepReason(
  runner: ScriptRunnerMigration,
  cwd: string | undefined,
  test: boolean,
  positionals: ReadonlyArray<string>,
  preloads: ReadonlyArray<Preload>,
  load: LoadOptions,
): string | undefined {
  const [entry] = positionals;
  if (entry === undefined) {
    return test ? runner.testWithoutFilesReason : KEEP_REPL;
  }
  // An extensionless entry can be an npm package to `vpx`, rather than a script.
  if (!test && !SCRIPT_EXTENSIONS.some((extension) => entry.endsWith(extension))) {
    return `\`${entry}\` has no file extension, which \`vpx\` needs to run it as a script`;
  }
  const scripts = test ? positionals.filter((value) => !value.startsWith('-')) : [entry];
  return scriptsKeepReason(runner, cwd, preloads, scripts, load);
}

function rewriteRunner(
  runner: ScriptRunnerMigration,
  rewrite: Rewrite,
  tokens: Array<LiteralCommandToken>,
  first: number,
  start: number,
  keepReason: string | undefined,
  environment: ReadonlyArray<string>,
): void {
  if (keepReason) {
    rewrite.kept.push(keepReason);
    return;
  }
  const prepared = prepareRun(runner, rewrite, tokens, start, environment, false);
  if (prepared.keepReason) {
    rewrite.kept.push(prepared.keepReason);
    return;
  }
  tokens = prepared.tokens;
  const watch = usesWatchSubcommand(runner, tokens, start);
  const index = start + (watch ? 2 : 1);
  const scanned = scanRunner(runner, tokens, start);
  const reason = runReason(runner, rewrite.cwd, tokens, scanned, watch, environment);
  if (reason) {
    rewrite.kept.push(reason);
    return;
  }
  rewrite.edits.push(
    { start: tokens[first].start, end: tokens[index - 1].end, text: watch ? 'vpx --watch' : 'vpx' },
    ...prepared.edits,
    ...scanned.removals,
  );
}

function rewriteNodeLoader(
  runner: ScriptRunnerMigration,
  rewrite: Rewrite,
  tokens: Array<LiteralCommandToken>,
  first: number,
  start: number,
  keepReason: string | undefined,
  environment: ReadonlyArray<string>,
  environmentOptions: EnvironmentOptions,
): void {
  const original = scanOptions(runner, tokens, start + 1, false);
  if (
    runner.isRegister &&
    original.loaders === original.imports.length &&
    (original.imports.length || environmentOptions.replacements.length)
  ) {
    const prepared = prepareRun(
      runner,
      rewrite,
      tokens,
      start,
      environment,
      true,
      environmentOptions,
    );
    const scanned = scanOptions(runner, prepared.tokens, start + 1, false);
    // Keep Node.js in charge of eval, test discovery, and native watch mode.
    const scripts = scanned.inlineCode
      ? []
      : prepared.tokens.slice(scanned.entryIndex).map(({ value }) => value);
    let reason = environmentOptions.keepReason ?? prepared.keepReason ?? scanned.registerKeepReason;
    if (
      reason === undefined &&
      environmentOptions.replacements.length &&
      scanned.runScript !== undefined
    ) {
      const name = scanned.entryIndex < prepared.tokens.length ? undefined : scanned.runScript;
      reason = taskKeepReason(runner, rewrite, name, environment, false);
    }
    reason ??= scriptsKeepReason(
      runner,
      rewrite.cwd,
      scanned.preloads,
      scanned.test ? scripts : scripts.slice(0, 1),
      loadOptions(runner, scanned, environment),
    );
    if (reason) {
      rewrite.kept.push(reason);
    } else {
      rewrite.edits.push(...prepared.edits, ...importEdits(rewrite.command, scanned));
    }
    return;
  }
  if (!original.loaders) {
    // An unrelated node command in the same script must not receive runner warnings.
    const environmentLoader = environment.some(
      (assignment) =>
        /^NODE_OPTIONS=/i.test(assignment) && runner.commandPattern.test(assignment.slice(13)),
    );
    const reason = original.runnerLoader
      ? original.keepReason
      : environmentLoader
        ? keepReason
        : undefined;
    if (reason) {
      rewrite.kept.push(reason);
    }
    return;
  }
  const prepared = prepareRun(runner, rewrite, tokens, start, environment, true);
  if (prepared.keepReason) {
    rewrite.kept.push(prepared.keepReason);
    return;
  }
  tokens = prepared.tokens;
  const scanned = scanOptions(runner, tokens, start + 1, false);
  if (!scanned.loaders) {
    // A loader can also be supplied through NODE_OPTIONS.
    if (keepReason) {
      rewrite.kept.push(keepReason);
    }
    return;
  }
  const reason = keepReason ?? runReason(runner, rewrite.cwd, tokens, scanned, false, environment);
  if (reason) {
    rewrite.kept.push(reason);
    return;
  }
  rewrite.edits.push(
    { start: tokens[first].start, end: tokens[start].end, text: 'vpx' },
    ...prepared.edits,
    ...scanned.removals,
  );
}

/** Preserve original source ranges while normalizing runner-specific options. */
function prepareRun(
  runner: ScriptRunnerMigration,
  rewrite: Rewrite,
  tokens: Array<LiteralCommandToken>,
  start: number,
  environment: ReadonlyArray<string>,
  nodeLoader: boolean,
  publicRegister?: EnvironmentOptions,
) {
  const prepared = runner.prepareRun?.(
    tokens.slice(start + 1).map(({ value }) => value),
    {
      cwd: rewrite.cwd,
      environment,
      nodeLoader,
      executable: tokens[start].value,
      publicRegister: publicRegister !== undefined,
      nodeOptionsArgs: publicRegister?.args,
    },
  );
  const edits: Array<Edit> = [];
  const added = prepared?.prependArgs?.map(quoteArgument) ?? [];
  if (
    added.some((value) => value === undefined) ||
    prepared?.edits?.some(
      (edit) => edit.value !== undefined && quoteArgument(edit.value) === undefined,
    )
  ) {
    return {
      tokens,
      edits,
      keepReason: 'a rewritten argument needs shell escaping that vp migrate does not support',
    };
  }
  const changes = new Map(prepared?.edits?.map((edit) => [start + 1 + edit.index, edit]));
  const normalized = tokens.flatMap((token, index) => {
    const change = changes.get(index);
    if (!change) {
      return [token];
    }
    if (change.value === undefined) {
      edits.push(removal(tokens, index));
      return [];
    }
    const text = quoteArgument(change.value);
    if (text === undefined) {
      throw new Error('Expected a validated shell argument');
    }
    edits.push({ start: token.start, end: token.end, text });
    return [{ ...token, value: change.value }];
  });
  if (prepared?.prependArgs?.length) {
    const position = tokens[start].end;
    edits.push({
      start: position,
      end: position,
      text: ` ${added.join(' ')}`,
    });
    normalized.splice(
      start + 1,
      0,
      ...prepared.prependArgs.map((value) => ({
        ...tokens[start],
        value,
        start: position,
        end: position,
      })),
    );
  }
  return { tokens: normalized, edits, keepReason: prepared?.keepReason };
}

/** Return `undefined` if a shell can read the quoted `value` differently. */
export function quoteArgument(value: string): string | undefined {
  if (/^[\w./:=@+-]+$/.test(value)) {
    return value;
  }
  // Double quotes work in both POSIX shells and cmd.exe for these literal paths.
  return /^[\w./:=@+ -]+$/.test(value) ? `"${value}"` : undefined;
}

/** The options before the script entry. */
interface ScannedOptions {
  /** Where the entry, or with `--test` the test files, start. */
  entryIndex: number;
  /** Runner-specific options and loader flags to remove. */
  removals: Array<Edit>;
  loaders: number;
  runnerLoader: boolean;
  imports: Array<{ token: LiteralCommandToken; value: string; option?: LiteralCommandToken }>;
  registerKeepReason?: string;
  inlineCode: boolean;
  runScript?: string;
  preloads: Array<Preload>;
  /** The value of the runner's `--tsconfig`. */
  tsconfig?: string;
  conditions: Array<string>;
  keepReason?: string;
  test: boolean;
  watch: boolean;
}

function importEdits(command: string, scanned: ScannedOptions): Array<Edit> {
  const edits: Array<Edit> = [];
  for (const { token, value, option } of scanned.imports) {
    if (option) {
      edits.push(literalEdit(command, option, '--import'));
    }
    edits.push(literalEdit(command, token, value));
  }
  return edits;
}

/** Read options from the executable to the entry file. */
function scanOptions(
  runner: ScriptRunnerMigration,
  tokens: Array<LiteralCommandToken>,
  index: number,
  directRunner: boolean,
): ScannedOptions {
  const scanned: ScannedOptions = {
    entryIndex: tokens.length,
    removals: [],
    loaders: 0,
    runnerLoader: false,
    imports: [],
    inlineCode: false,
    preloads: [],
    conditions: [],
    test: false,
    watch: false,
  };
  for (; index < tokens.length; index++) {
    const { value } = tokens[index];
    if (value === '--' || !value.startsWith('-')) {
      scanned.entryIndex = value === '--' ? index + 1 : index;
      break;
    }
    const name = optionName(value);
    const inline = value.includes('=');
    const argument = inline ? value.slice(value.indexOf('=') + 1) : tokens[index + 1]?.value;
    if (directRunner && runner.dropOptions?.has(name)) {
      // The profile declares this option redundant for vpx.
      scanned.removals.push(removal(tokens, index));
      continue;
    }
    if (LOADER_OPTIONS.has(name)) {
      const loader = argument;
      if (loader !== undefined && runner.loaderPattern.test(loader)) {
        scanned.runnerLoader = true;
        if (runner.isLoader && !runner.isLoader(name, loader)) {
          scanned.keepReason ??= `vp migrate does not rewrite ${name} ${loader}`;
          scanned.registerKeepReason ??= scanned.keepReason;
          if (!inline) {
            index++;
          }
          continue;
        }
        // The old loader would compete with the hooks of `vpx`.
        scanned.removals.push({
          ...removal(tokens, index),
          end: tokens[inline ? index : index + 1].end,
        });
        scanned.loaders++;
        if (runner.isRegister?.(name, loader)) {
          scanned.imports.push({
            token: tokens[inline ? index : index + 1],
            value: inline ? '--import=vite-plus/register' : 'vite-plus/register',
            option: !inline && name !== '--import' ? tokens[index] : undefined,
          });
        }
      } else if (loader !== undefined) {
        const reason = runner.registerPreloadKeepReason?.(name, loader);
        scanned.registerKeepReason ??= reason;
        if (directRunner) {
          scanned.keepReason ??= reason;
        }
        scanned.preloads.push({
          script: loader,
          required: name === '--require' || name === '-r',
        });
      }
      if (!inline) {
        index++;
      }
      continue;
    }
    scanned.keepReason ??= runner.keepOptions.get(name);
    scanned.registerKeepReason ??= runner.registerKeepOptions?.get(name);
    if (runner.registerInlineCodeKeepReason) {
      const code = ['-e', '-p', '-pe', '--eval', '--print'].includes(name)
        ? argument
        : /^-(?:pe|ep|e|p)(.+)$/.exec(value)?.[1];
      if (code !== undefined) {
        scanned.registerKeepReason ??= runner.registerInlineCodeKeepReason(code);
      }
    }
    scanned.test ||= name === '--test';
    scanned.watch ||= name === '--watch';
    scanned.inlineCode ||= ['-e', '-p', '-pe', '--eval', '--print', '--run'].includes(name);
    if (name === '--run') {
      scanned.runScript = argument ?? '';
    }
    if (directRunner && name === '--tsconfig') {
      scanned.tsconfig = argument;
    }
    if ((name === '--conditions' || name === '-C') && argument) {
      scanned.conditions.push(argument);
    }
    if (
      !inline &&
      (NODE_OPTIONS_WITH_VALUE.has(name) || (directRunner && runner.optionsWithValue?.has(name)))
    ) {
      index++;
    }
  }
  return scanned;
}

function usesWatchSubcommand(
  runner: ScriptRunnerMigration,
  tokens: ReadonlyArray<LiteralCommandToken>,
  start: number,
): boolean {
  return runner.watchSubcommand !== false && tokens[start + 1]?.value === 'watch';
}

/** The options of a direct runner command such as `tsx watch --tsconfig x.json a.ts`. */
function scanRunner(
  runner: ScriptRunnerMigration,
  tokens: Array<LiteralCommandToken>,
  start: number,
): ScannedOptions {
  const index = start + (usesWatchSubcommand(runner, tokens, start) ? 2 : 1);
  return scanOptions(runner, tokens, index, true);
}

/** Why `vpx` cannot run what the scanned options and the scripts after them run. */
function runReason(
  runner: ScriptRunnerMigration,
  cwd: string | undefined,
  tokens: Array<LiteralCommandToken>,
  scanned: ScannedOptions,
  watch: boolean,
  environment: ReadonlyArray<string>,
): string | undefined {
  if (scanned.keepReason) {
    return scanned.keepReason;
  }
  if ((watch || scanned.watch) && scanned.test) {
    return KEEP_WATCH_TEST;
  }
  return runKeepReason(
    runner,
    cwd,
    scanned.test,
    tokens.slice(scanned.entryIndex).map(({ value }) => value),
    scanned.preloads,
    loadOptions(runner, scanned, environment),
  );
}

/** Rewrite a quoted launcher command with the environment it inherits. */
function rewriteQuotedCommand(
  runner: ScriptRunnerMigration,
  rewrite: Rewrite,
  token: LiteralCommandToken,
  environment: ReadonlyArray<string>,
): boolean {
  const raw = rewrite.command.slice(token.start, token.end);
  const quote = raw[0];
  if ((quote !== '"' && quote !== "'") || raw.length < 2 || !raw.endsWith(quote)) {
    return false;
  }
  const inner = rewriteScriptRunnerCommand(
    runner,
    token.value,
    rewrite.cwd,
    environment,
    rewrite.checkingScripts,
  );
  rewrite.kept.push(...inner.kept);
  if (inner.command !== token.value) {
    rewrite.edits.push(literalEdit(rewrite.command, token, inner.command));
  }
  return token.value.trim() !== '';
}

/** The commands in a scripts or lint-staged record. */
function recordCommands(record: JsonValue | undefined): Array<string> {
  if (!isPlainRecord(record)) {
    return [];
  }
  return Object.values(record)
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .filter((command): command is string => typeof command === 'string');
}

/** The commands a package.json runs: its scripts and lint-staged tasks. */
function packageCommands(pkg: JsonObject): Array<string> {
  return [...recordCommands(pkg.scripts), ...recordCommands(pkg['lint-staged'])];
}

function lintStagedJsonFiles(dir: string): Array<string> {
  return LINT_STAGED_JSON_CONFIG_FILES.map((name) => path.join(dir, name)).filter(
    (file) => fs.existsSync(file) && isJsonFile(file),
  );
}

// `vpx` comes from the vite-plus devDependency, so it cannot replace a runner the package needs at runtime.
function ownsRunnerAtRuntime(runner: ScriptRunnerMigration, pkg: DependencyBag): boolean {
  return runner.dependencies.some((dependency) => declaresRuntimeDependency(pkg, dependency));
}

function packageDirs(rootDir: string, packages?: ReadonlyArray<WorkspacePackage>): Array<string> {
  return [rootDir, ...(packages ?? []).map((pkg) => path.join(rootDir, pkg.path))];
}

export interface ScriptRunnerMigrationOptions {
  /** Whether Git keeps running the current hooks, which the source scan does not reach in `.git`. */
  keepsHooks?: boolean;
}

export interface ScriptRunnerDetectionOptions {
  /**
   * Count uses that migration keeps with a warning.
   * Turn it off to ask only whether migration would change something.
   */
  includeKeptUses?: boolean;
}

/**
 * Detect uses that migration changes, or that it keeps and reports with a warning.
 */
export function detectScriptRunnerProject(
  runner: ScriptRunnerMigration,
  rootDir: string,
  packages?: ReadonlyArray<WorkspacePackage>,
  { includeKeptUses = true }: ScriptRunnerDetectionOptions = {},
): boolean {
  const countAllUses = includeKeptUses && runner.detectKeptUses === true;
  const dirs = packageDirs(rootDir, packages);
  const isInstalled = dirs.some((dir) => {
    const devDependencies = readPackageJsonIfExists(
      path.join(dir, 'package.json'),
    )?.devDependencies;
    return runner.dependencies.some((dependency) => devDependencies?.[dependency] !== undefined);
  });
  // These reasons do not prove that the command runs the runner: `esbuild --loader:.js=tsx`.
  const isReported = (reason: string) =>
    isInstalled || (reason !== KEEP_SHELL && reason !== unknownUseReason(runner));
  return dirs.some((dir) => {
    const pkg = readPackageJsonIfExists(path.join(dir, 'package.json'));
    if (!pkg || (!countAllUses && ownsRunnerAtRuntime(runner, pkg))) {
      return false;
    }
    const commands = [
      ...packageCommands(pkg),
      ...lintStagedJsonFiles(dir).flatMap((file) => recordCommands(readJsonValue(file))),
    ];
    return (
      commands.some((command) => {
        if (countAllUses) {
          return runner.commandPattern.test(command);
        }
        const result = rewriteScriptRunnerCommand(runner, command, dir);
        return result.command !== command || (includeKeptUses && result.kept.some(isReported));
      }) ||
      (countAllUses &&
        findRunnerUse(runner, dir, {
          retainUnverified:
            ownsRunnerAtRuntime(runner, pkg) ||
            runner.dependencies.some(
              (dependency) => pkg.devDependencies?.[dependency] !== undefined,
            ),
          skipGitignoredDirs: true,
        }) !== undefined) ||
      sourceTreeMatches(
        dir,
        (content, file) => {
          const result = rewriteRunnerShebang(runner, content, file, dir);
          return (
            result !== undefined &&
            ('content' in result || (includeKeptUses && isReported(result.reason)))
          );
        },
        shebangScanOptions(runner),
      )
    );
  });
}

/** Rewrite each command of a scripts or lint-staged record; returns whether one changed. */
function rewriteCommandRecord(
  runner: ScriptRunnerMigration,
  record: JsonObject,
  label: string,
  cwd: string,
  report?: MigrationReport,
): boolean {
  let edited = false;
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) {
      continue;
    }
    const commands = Array.isArray(value) ? value : [value];
    const rewritten = commands.map((command) => {
      if (typeof command !== 'string') {
        return command;
      }
      const result = rewriteScriptRunnerCommand(runner, command, cwd);
      for (const reason of result.kept) {
        warnMigration(`Kept ${runner.name} in ${label} "${key}": ${reason}.`, report);
      }
      return result.command;
    });
    if (rewritten.some((command, index) => command !== commands[index])) {
      record[key] = Array.isArray(value) ? rewritten : rewritten[0];
      edited = true;
    }
  }
  return edited;
}

/**
 * The migrated runner or Node.js preload shebang, or its retention reason.
 */
function rewriteRunnerShebang(
  runner: ScriptRunnerMigration,
  content: string,
  file: string,
  packageDir: string,
): { content: string } | { reason: string } | undefined {
  const match = runner.envShebang.exec(content);
  if (!match) {
    return undefined;
  }
  const [line, prefix, command] = match;
  // The pattern also accepts a plain `node`, and the file can have the name of the runner.
  if (!runner.commandPattern.test(command)) {
    return undefined;
  }
  // The kernel runs the shebang's command with the file appended.
  const entry = quoteArgument(`./${path.basename(file)}`);
  if (entry === undefined) {
    return { reason: 'the script path needs shell escaping that vp migrate does not support' };
  }
  const prepareRun = runner.prepareRun;
  const shebangRunner = prepareRun
    ? {
        ...runner,
        prepareRun: (
          args: ReadonlyArray<string>,
          context: Parameters<NonNullable<ScriptRunnerMigration['prepareRun']>>[1],
        ) =>
          // Inspect entry-relative configuration; shebang mode rejects settings
          // that would need a path pinned relative to the caller.
          prepareRun(args, { ...context, cwd: path.dirname(file), shebang: true }),
      }
    : runner;
  // The caller supplies the runtime working directory, not the script's location.
  const original = `${command} ${entry}`;
  const result = rewriteScriptRunnerCommand(shebangRunner, original);
  if (result.command === original && !result.kept.length) {
    return undefined;
  }
  // Inspect the package's explicit local hooks without treating the package
  // directory as the caller's runtime working directory above.
  const tokens = parseLiteralCommands(command, true)?.[0];
  const executable = tokens?.[0]?.value;
  const directRunner =
    executable === runner.name ||
    (executable !== undefined && runner.aliases?.includes(executable) === true);
  let scanned: ScannedOptions | undefined;
  if (tokens && directRunner) {
    scanned = scanRunner(runner, tokens, 0);
  } else if (tokens && executable === 'node') {
    scanned = scanOptions(runner, tokens, 1, false);
  }
  const load: LoadOptions = {
    tsconfig: scanned?.tsconfig && path.resolve(packageDir, scanned.tsconfig),
    conditions: scanned?.conditions,
    preloads: scanned?.preloads.map((preload) =>
      isLocalPreload(preload)
        ? { ...preload, script: path.resolve(packageDir, preload.script) }
        : preload,
    ),
  };
  const reason =
    result.kept[0] ??
    scriptsKeepReason(runner, packageDir, scanned?.preloads ?? [], [], load) ??
    scriptsKeepReason(runner, path.dirname(file), [], [`./${path.basename(file)}`], load);
  if (reason) {
    return { reason };
  }
  const rewritten = result.command.slice(0, -` ${entry}`.length);
  // Node.js can run an extensionless entry, while vpx can interpret it as a package.
  if (!path.extname(file) && /^vpx(?:\s|$)/.test(rewritten)) {
    return undefined;
  }
  return { content: `${prefix}${rewritten}${content.slice(line.length)}` };
}

/** Rewrite matching runner and Node.js preload shebangs in a package's scripts. */
function rewriteRunnerShebangs(
  runner: ScriptRunnerMigration,
  dir: string,
  report?: MigrationReport,
): boolean {
  let changed = false;
  // The callback never reports a match, so the walk visits every file.
  sourceTreeMatches(
    dir,
    (content, file) => {
      const result = rewriteRunnerShebang(runner, content, file, dir);
      if (result && 'reason' in result) {
        warnMigration(
          `Kept ${runner.name} in the shebang of ${displayRelative(file)}: ${result.reason}.`,
          report,
        );
      } else if (result) {
        fs.writeFileSync(file, result.content);
        changed = true;
      }
      return false;
    },
    shebangScanOptions(runner),
  );
  return changed;
}

// Git-ignored files, such as vendored `bower_components`, are not the project's own
// scripts: migration neither rewrites them nor offers to migrate them.
function shebangScanOptions(runner: ScriptRunnerMigration) {
  return { includeExtensionless: runner.includeExtensionlessShebangs, skipGitignoredDirs: true };
}

/**
 * Find a remaining use, including nested packages and build output that can resolve
 * the package's runner dependencies. Git-ignored files count by default: migration
 * leaves them unchanged, and they can still load the runner.
 */
function findRunnerUse(
  runner: ScriptRunnerMigration,
  dir: string,
  {
    retainUnverified = true,
    skipGitignoredDirs = false,
  }: { retainUnverified?: boolean; skipGitignoredDirs?: boolean } = {},
): string | undefined {
  let found: string | undefined;
  sourceTreeMatches(
    dir,
    (content, file) => {
      if (LOCKFILES.has(path.basename(file))) {
        return false;
      }
      if (fileUsesRunner(runner, content, file)) {
        found = `${displayRelative(file)} still uses ${runner.name}`;
      } else if (path.basename(file) !== 'package.json') {
        // Source and shell files can start Node from an unknown working directory.
        found = environmentFileUse(runner, content, undefined, retainUnverified);
      }
      return found !== undefined;
    },
    {
      crossPackageBoundaries: true,
      extensions: REFERENCE_EXTENSIONS,
      fileNamePattern: runner.referenceFileNamePattern,
      includeExtensionless: true,
      includePackageReferences: true,
      // Scripts, `imports` aliases, and tool settings such as ava's `nodeArguments`.
      matchesPackage: (packageDir, pkg) => {
        const field = Object.entries(pkg).find(
          ([key, value]) =>
            !IGNORED_FIELDS.has(key) &&
            jsonUsesRunner(runner, value, ['imports', 'lint-staged', 'scripts'].includes(key)),
        )?.[0];
        if (field !== undefined) {
          found = `\`${field}\` in ${displayRelative(path.join(packageDir, 'package.json'))} still uses ${runner.name}`;
        } else {
          found = packageCommands(pkg)
            .map((command) => environmentFileUse(runner, command, packageDir, retainUnverified))
            .find((reason) => reason !== undefined);
          // Tool options can also pass env files to Node, with an unknown cwd.
          found ??= environmentFileUse(
            runner,
            JSON.stringify(
              Object.fromEntries(
                Object.entries(pkg).filter(
                  ([key]) => !IGNORED_FIELDS.has(key) && key !== 'scripts' && key !== 'lint-staged',
                ),
              ),
            ),
            undefined,
            retainUnverified,
          );
        }
        return found !== undefined;
      },
      skipDirs: USE_SCAN_SKIP_DIRS,
      skipGitignoredDirs,
    },
  );
  return found;
}

const ENV_FILE_OPTION = /--env[-_]file(?:[-_]if[-_]exists)?(?=$|[=\s'"])/;

/** Explicit Node.js environment inputs need checking regardless of their extension. */
function environmentFileUse(
  runner: ScriptRunnerMigration,
  command: string,
  cwd?: string,
  retainUnverified = true,
): string | undefined {
  if (!ENV_FILE_OPTION.test(command)) {
    return undefined;
  }
  const unchecked = retainUnverified
    ? `an explicit Node.js env file could load ${runner.name}, but vp migrate cannot check it`
    : undefined;
  const segments = parseLiteralCommands(command, true);
  if (!cwd || !segments || /%\w+%/.test(command)) {
    return unchecked;
  }
  for (const tokens of segments) {
    const values = tokens.map(({ value }) => value);
    if (SHELL_STATE_COMMANDS.includes(values[0]) || values[0] === 'chdir') {
      cwd = undefined;
    }
    if (!values.some((value) => ENV_FILE_OPTION.test(value))) {
      continue;
    }
    const start = getCommandStartIndex(values);
    // Wrappers can change the working directory or interpret nested commands.
    if (!cwd || values[start] !== 'node') {
      return unchecked;
    }
    for (let index = start + 1; index < values.length; index++) {
      const value = values[index];
      if (value === '--' || !value.startsWith('-')) {
        break;
      }
      const name = optionName(value);
      const inline = value.includes('=');
      const takesArgument = NODE_OPTIONS_WITH_VALUE.has(name);
      const argument = inline ? value.slice(value.indexOf('=') + 1) : values[index + 1];
      if (name === '--env-file' || name === '--env-file-if-exists') {
        if (!argument) {
          return unchecked;
        }
        const file = path.resolve(cwd, argument);
        try {
          if (runner.textReference.test(fs.readFileSync(file, 'utf8'))) {
            return `${displayRelative(file)} still uses ${runner.name}`;
          }
        } catch {
          // An optional file can exist on another machine or be generated later.
          if (retainUnverified) {
            return `the env file ${displayRelative(file)} could load ${runner.name}, but vp migrate cannot read it`;
          }
        }
      } else if (
        ENV_FILE_OPTION.test(value) ||
        (takesArgument && argument && ENV_FILE_OPTION.test(argument))
      ) {
        return unchecked;
      }
      if (!inline && takesArgument) {
        index++;
      }
    }
  }
  return undefined;
}

/** Whether a file still runs, imports, or loads the runner. */
function fileUsesRunner(runner: ScriptRunnerMigration, content: string, file: string): boolean {
  if (runner.shebangPattern.test(content)) {
    return true;
  }
  // lint-staged appends staged files to bare runner commands.
  const name = path.basename(file);
  if (runner.referenceFileNamePattern?.test(name)) {
    return runner.textReference.test(content);
  }
  if (
    LINT_STAGED_JSON_CONFIG_FILES.some((config) => config === name) &&
    jsonUsesRunner(runner, parseJsonc(content), true)
  ) {
    return true;
  }
  const extension = path.extname(file);
  if (extension === '.json' || extension === '.jsonc') {
    return jsonUsesRunner(runner, parseJsonc(content), false);
  }
  if (CODE_EXTENSIONS.has(extension)) {
    return runner.codeUsesRunner?.(content, file) ?? runner.codeReference.test(content);
  }
  // An extensionless file can be JavaScript, such as an executable, as well as shell.
  return (
    runner.textReference.test(content) || (extension === '' && runner.codeReference.test(content))
  );
}

/** Recognize command strings and loader references in structured configuration. */
function jsonUsesRunner(runner: ScriptRunnerMigration, value: unknown, commands: boolean): boolean {
  if (typeof value === 'string') {
    return (commands && runner.commandPattern.test(value)) || runner.configValue.test(value);
  }
  if (Array.isArray(value)) {
    return value.some(
      (item, index) =>
        jsonUsesRunner(runner, item, commands) ||
        (typeof item === 'string' &&
          LOADER_OPTIONS.has(item) &&
          runner.loaderPattern.test(String(value[index + 1]))),
    );
  }
  return (
    isPlainRecord(value) &&
    Object.entries(value).some(
      ([key, item]) =>
        jsonUsesRunner(runner, item, commands) ||
        (LOADER_SETTINGS.has(key) &&
          [item]
            .flat()
            .some((loader) => typeof loader === 'string' && runner.loaderPattern.test(loader))),
    )
  );
}

/** The command of another package that can run the runner in `dir`, or undefined. */
function findCommandFromElsewhere(
  runner: ScriptRunnerMigration,
  dirs: ReadonlyArray<string>,
  dir: string,
): string | undefined {
  const pattern = new RegExp(runner.commandPattern, `${runner.commandPattern.flags}g`);
  for (const other of dirs) {
    const packageJsonPath = path.join(other, 'package.json');
    const pkg = other === dir ? undefined : readPackageJsonIfExists(packageJsonPath);
    if (!pkg) {
      continue;
    }
    const sources: Array<[string, Array<string>]> = [
      [packageJsonPath, packageCommands(pkg)],
      ...lintStagedJsonFiles(other).map((file): [string, Array<string>] => [
        file,
        recordCommands(readJsonValue(file)),
      ]),
    ];
    for (const [file, commands] of sources) {
      const command = commands.find((text) => {
        const last = [...text.matchAll(pattern)].at(-1);
        // The arguments after the runner do not select a package.
        return last !== undefined && RUNS_ELSEWHERE.test(text.slice(0, last.index + 1));
      });
      if (command !== undefined) {
        return `\`${command}\` in ${displayRelative(file)} can run ${runner.name} there`;
      }
    }
  }
  return undefined;
}

/** The packages whose runner a Git hook can start, with the file that starts it. */
function findHookUses(
  runner: ScriptRunnerMigration,
  dirs: ReadonlyArray<string>,
): ReadonlyMap<string, string> {
  const declaring = dirs.filter((dir) => {
    const pkg = readPackageJsonIfExists(path.join(dir, 'package.json'));
    return pkg && runner.dependencies.some((name) => findDeclaredSpec(pkg, name) !== undefined);
  });
  const names = new Set([runner.name, ...(runner.aliases ?? [])]);
  const hooks = collectHookUses(dirs);
  const runs = hooks.runs.filter(({ tool }) => names.has(tool));
  const files = new Set([...findGitHookFiles(dirs[0]).map(({ file }) => file), ...hooks.loaded]);
  // Forms such as `node --import tsx` and a shebang do not tell which package has the runner.
  const others = [...files].filter((file) => {
    try {
      return (
        !runs.some((run) => run.file === file) &&
        fileUsesRunner(runner, fs.readFileSync(file, 'utf8'), file)
      );
    } catch {
      // A hook that is not valid runs nothing.
      return false;
    }
  });
  const uses = new Map<string, string>();
  const add = (file: string, users: ReadonlyArray<string>) => {
    for (const dir of users) {
      uses.set(dir, `${displayRelative(file)} still uses ${runner.name}`);
    }
  };
  for (const file of others) {
    add(file, declaring);
  }
  for (const { file, packages } of runs) {
    if (packages.length > 0) {
      const owners = declaring.filter((dir) => packages.includes(dir));
      // The `PATH` can lead to another package, and npm links the programs of each one in the root.
      add(file, owners.length > 0 ? owners : declaring);
    }
  }
  return uses;
}

/**
 * Rewrite known command surfaces, then remove dependencies with no remaining uses. `keepsHooks` is
 * `false` when Vite+ hooks replace the current Git hooks.
 */
export function migrateScriptRunnerToVpx(
  runner: ScriptRunnerMigration,
  rootDir: string,
  packages?: ReadonlyArray<WorkspacePackage>,
  report?: MigrationReport,
  { keepsHooks = true }: ScriptRunnerMigrationOptions = {},
) {
  let changed = false;
  const migrated: Array<string> = [];
  const dirs = packageDirs(rootDir, packages);
  for (const dir of dirs) {
    const packageJsonPath = path.join(dir, 'package.json');
    const pkg = readPackageJsonIfExists(packageJsonPath);
    if (!pkg) {
      continue;
    }
    if (ownsRunnerAtRuntime(runner, pkg)) {
      if (packageCommands(pkg).some((c) => runner.commandPattern.test(c))) {
        warnMigration(
          `Kept ${runner.name} in ${displayRelative(packageJsonPath)}: it is listed in dependencies, optionalDependencies, or peerDependencies there, and \`vpx\` comes from the vite-plus devDependency.`,
          report,
        );
      }
      continue;
    }
    migrated.push(dir);
    editJsonFile(packageJsonPath, (json) => {
      let edited = false;
      for (const field of ['scripts', 'lint-staged']) {
        const record = json[field];
        if (
          isPlainRecord(record) &&
          rewriteCommandRecord(
            runner,
            record,
            `${displayRelative(packageJsonPath)} ${field}`,
            dir,
            report,
          )
        ) {
          edited = true;
        }
      }
      changed ||= edited;
      return edited ? json : undefined;
    });
    for (const file of lintStagedJsonFiles(dir)) {
      const config = readJsonValue(file);
      if (
        isPlainRecord(config) &&
        rewriteCommandRecord(runner, config, displayRelative(file), dir, report)
      ) {
        writeJsonFile(file, config);
        changed = true;
      }
    }
    if (rewriteRunnerShebangs(runner, dir, report)) {
      changed = true;
    }
  }

  // Remove dependencies after every package is rewritten: the root can serve
  // any package, so its scan covers the whole workspace.
  let dependencyRemoved = false;
  let hookUses: ReadonlyMap<string, string> | undefined;
  for (const dir of migrated) {
    const packageJsonPath = path.join(dir, 'package.json');
    const devDependencies = readPackageJsonIfExists(packageJsonPath)?.devDependencies;
    if (!runner.dependencies.some((dependency) => devDependencies?.[dependency] !== undefined)) {
      continue;
    }
    let use = findRunnerUse(runner, dir) ?? findCommandFromElsewhere(runner, dirs, dir);
    if (!use && keepsHooks) {
      hookUses ??= findHookUses(runner, dirs);
      use = hookUses.get(dir);
    }
    if (use) {
      warnMigration(
        `Kept the ${runner.dependencies.join(' / ')} devDependency in ${displayRelative(packageJsonPath)}: ${use}.`,
        report,
      );
      continue;
    }
    if (!changed) {
      // This run only reports the uses that it keeps.
      continue;
    }
    editJsonFile<DependencyBag>(packageJsonPath, (json) => {
      for (const dependency of runner.dependencies) {
        delete json.devDependencies?.[dependency];
      }
      return json;
    });
    dependencyRemoved = true;
  }
  return { changed: changed || dependencyRemoved, dependencyRemoved, scriptsChanged: changed };
}

// `vp dotenv`: manage `.env` files with a schema through the project's varlock.
//
// Arguments are parsed by clap in the native binding. This module maps them to
// a varlock invocation and runs varlock's own CLI script with the current Node
// runtime, so no `varlock` bin has to be on PATH. varlock is a dependency of
// the project; `vp dotenv init` adds it.

import type { DotenvArgs } from '../../binding/index.js';
import { parseDotenvArgs } from '../../binding/index.js';
import { unwrapCliParseOutcome } from '../utils/cli-parse.ts';
import type { RunInteractiveCommandOptions } from '../utils/command.ts';
import { runCommand, runCommandCapturingStdout, runCommandSilently } from '../utils/command.ts';
import { errorMessage } from '../utils/error.ts';
import { prependLocalBins } from '../utils/local-bins.ts';
import { displayRelative } from '../utils/path.ts';
import { errorMsg, log, noteMsg, warnMsg } from '../utils/terminal.ts';
import { reportLoad, withSummary } from './check.ts';
import {
  injectedEnv,
  loadedFiles,
  parseEnvGraph,
  renderValues,
  unmaskedNumbersWarning,
  unmatchedEnvWarning,
} from './env-graph.ts';
import { runInit } from './init.ts';
import type { LoadedEnvGraph } from './integration.ts';
import { BUILD_PHASE, loadedPaths } from './integration.ts';
import { reportScan } from './scan.ts';
import { currentEnvVariable } from './schema-header.ts';
import { installCommand, varlockCommand, warnForVersion } from './varlock-cli.ts';
import type { VarlockCommandArgs } from './varlock.ts';
import {
  DOTENV_SCHEMA_FILE,
  environmentSelector,
  filesForEnvironment,
  findVarlockPackage,
  hasDotenvSchema,
  loadGraphArgs,
  schemaEntryFiles,
  varlockArgs,
  varlockFilter,
  varlockInstallHint,
  withVarlockDefaults,
} from './varlock.ts';

/** A command that uses the schema of the project in `cwd`. */
interface CommandContext {
  args: VarlockCommandArgs;
  cwd: string;
  /** The options that run the varlock of the project with `argv`. */
  varlock: (argv: Array<string>, envs?: NodeJS.ProcessEnv) => RunInteractiveCommandOptions;
}

/**
 * Whether `--env` has no effect, with an error that says what to set instead.
 * varlock reads the option only for a schema without `@currentEnv`, and would
 * otherwise load the default environment without a word. One `@currentEnv` in
 * `files` counts for the whole schema.
 */
function isEnvOptionIgnored(
  { args, cwd }: Pick<CommandContext, 'args' | 'cwd'>,
  files: ReadonlyArray<string>,
): boolean {
  const selector = args.env ? environmentSelector(files) : undefined;
  if (selector === undefined) {
    return false;
  }
  const variable = currentEnvVariable(selector.schema);
  const instead = variable
    ? `Set ${variable} instead, for example \`${variable}=${args.env} vp dotenv ${args.command}\`.`
    : 'Set the value that @currentEnv reads instead.';
  errorMsg(
    `--env ${args.env} would be ignored, because ${displayRelative(selector.file, cwd)} selects the environment with @currentEnv. ${instead}`,
  );
  return true;
}

/**
 * Whether a load of `files` gives what the user asked for, with an error if not. An
 * environment without an env file gets a warning, because it can be a typo.
 */
function isRequestedLoad(context: CommandContext, files: ReadonlyArray<string>): boolean {
  // `varlock load --format json-full` exits with code 0 when it loads no file,
  // such as from a `varlock.loadPath` directory without a schema or env file.
  if (files.length === 0) {
    errorMsg(
      'varlock loaded no .env.schema or env file. Point `varlock.loadPath` in package.json at the directory of the schema.',
    );
    return false;
  }
  // An imported file can have the `@currentEnv` too.
  if (isEnvOptionIgnored(context, files)) {
    return false;
  }
  const { env } = context.args;
  const warning = env ? unmatchedEnvWarning(files, env) : undefined;
  if (warning !== undefined) {
    warnMsg(warning);
  }
  return true;
}

/** The error when varlock exits with 0 and prints no graph that Vite+ can use. */
const UNREADABLE_GRAPH = 'Could not read the resolved values from varlock.';

/**
 * Run `varlock load` with `argv` and read the graph that it prints. varlock
 * reports the errors of the schema and the values on stderr, and exits with
 * another code than 0. The exit code is also another one without a graph.
 */
async function loadGraph(
  context: CommandContext,
  argv: Array<string>,
): Promise<{ exitCode: number; graph: LoadedEnvGraph | undefined }> {
  const { exitCode, stdout } = await runCommandCapturingStdout(context.varlock(argv));
  const graph = parseEnvGraph(stdout.toString('utf8'));
  if (graph === undefined && exitCode === 0) {
    errorMsg(UNREADABLE_GRAPH);
  }
  return graph !== undefined && isRequestedLoad(context, loadedPaths(graph))
    ? { exitCode, graph }
    : { exitCode: exitCode || 1, graph: undefined };
}

async function runCheck(context: CommandContext): Promise<number> {
  const { args, cwd } = context;
  const { result, summary } = await withSummary(
    async (options) => await loadGraph(context, [...varlockArgs(args), ...options]),
  );
  const { exitCode, graph } = result;
  if (graph === undefined) {
    return exitCode;
  }
  if (exitCode !== 0) {
    noteMsg(`varlock loaded ${loadedFiles(graph, cwd).join(', ')}.`);
    return exitCode;
  }
  reportLoad(graph, summary, cwd, args.env);
  return 0;
}

async function runPrint(context: CommandContext): Promise<number> {
  const { args } = context;
  const { exitCode, graph } = await loadGraph(context, varlockArgs(args));
  if (graph === undefined || exitCode !== 0) {
    return exitCode;
  }
  let rendered: string;
  try {
    rendered = renderValues(graph, args.format, !args.reveal);
  } catch (error) {
    errorMsg(errorMessage(error));
    return 1;
  }
  if (rendered !== '') {
    // `log` goes through console, which ignores a closed pipe
    // (`vp dotenv print | head -n 1`); a raw stdout write throws EPIPE.
    log(rendered);
  }
  return 0;
}

/** The files that varlock loads for the environment `env`, or `undefined` when it cannot load them. */
async function filesToLoad(
  { cwd, varlock }: CommandContext,
  env: string,
): Promise<Array<string> | undefined> {
  const files = filesForEnvironment(cwd, env);
  if (files !== undefined) {
    return files;
  }
  // Without an item, varlock calls only the functions of the header, which run again after this.
  const argv = loadGraphArgs(env, '--filter', '!*');
  const { stdout } = await runCommandSilently(varlock(argv));
  const graph = parseEnvGraph(stdout.toString('utf8'));
  return graph === undefined || graph.errors?.root !== undefined ? undefined : loadedPaths(graph);
}

async function runExplain(context: CommandContext): Promise<number> {
  const { args, varlock } = context;
  if (args.env) {
    // varlock says nothing when the schema ignores `--env`, or for a typo.
    const files = await filesToLoad(context, args.env);
    if (files !== undefined && !isRequestedLoad(context, files)) {
      return 1;
    }
  }
  return (await runCommand(varlock(varlockArgs(args)))).exitCode;
}

async function runExec(context: CommandContext): Promise<number> {
  const { args, cwd, varlock } = context;
  let envs: NodeJS.ProcessEnv = {};
  if (args.env) {
    const filter = varlockFilter(cwd, process.env);
    if (filter !== undefined) {
      errorMsg(
        `\`vp dotenv exec --env\` does not work with ${filter}. Select the environment with @currentEnv in ${DOTENV_SCHEMA_FILE} instead.`,
      );
      return 1;
    }
    // `varlock run` takes `@internal` items out of the graph and out of the
    // environment of the command.
    const argv = loadGraphArgs(args.env, '--include-internal');
    const { exitCode, graph } = await loadGraph(context, argv);
    if (graph === undefined || exitCode !== 0) {
      return exitCode;
    }
    const warning = args.redact ? unmaskedNumbersWarning(graph) : undefined;
    if (warning !== undefined) {
      warnMsg(warning);
    }
    envs = injectedEnv(graph);
  }
  return (await runCommand(varlock(varlockArgs(args), envs))).exitCode;
}

async function runScan(context: CommandContext): Promise<number> {
  const { args, cwd } = context;
  // Without a secret, such as on the machine of a developer, varlock reports an
  // invalid config. The scan then looks for the values that it has.
  const { exitCode, stderr, stdout } = await runCommandSilently(context.varlock(varlockArgs(args)));
  const graph = parseEnvGraph(stdout.toString('utf8'));
  if (graph === undefined || graph.errors?.root !== undefined) {
    process.stderr.write(stderr);
    if (exitCode === 0) {
      errorMsg(UNREADABLE_GRAPH);
    }
    return exitCode || 1;
  }
  if (!isRequestedLoad(context, loadedPaths(graph))) {
    return 1;
  }
  return reportScan({ cwd, ...args }, graph);
}

/** Whether `args` are those of a command that runs varlock with the schema or a value. */
function usesVarlock(args: DotenvArgs): args is VarlockCommandArgs {
  return args.command !== 'init';
}

async function main(): Promise<number> {
  const args = unwrapCliParseOutcome(parseDotenvArgs(process.argv.slice(3)));
  const cwd = process.cwd();
  if (!usesVarlock(args)) {
    return await runInit(cwd);
  }

  // Without a schema, the JSON output of varlock is an empty config with exit
  // code 0, so a misplaced `check` or `scan` would pass without checking.
  // Encrypting one value and locking the session do not load the config, and
  // `varlock keychain import` checks for its schema itself.
  const loadsConfig =
    args.command !== 'lock' &&
    args.command !== 'keychain' &&
    !(args.command === 'encrypt' && !args.file);
  if (loadsConfig && !hasDotenvSchema(cwd)) {
    errorMsg(
      `No ${DOTENV_SCHEMA_FILE} in ${cwd}, and its package.json sets no \`varlock.loadPath\`. Run this command from the project root, or run \`vp dotenv init\` to create a schema.`,
    );
    return 1;
  }

  if (isEnvOptionIgnored({ args, cwd }, schemaEntryFiles(cwd))) {
    return 1;
  }

  const varlock = findVarlockPackage(cwd);
  if (varlock === undefined) {
    errorMsg(
      `varlock is not installed in ${cwd}. ${varlockInstallHint(cwd, await installCommand(cwd))}`,
    );
    return 1;
  }
  await warnForVersion(varlock, cwd);

  const envs = withVarlockDefaults(process.env);
  // `varlock run` finds the command on PATH. A plain terminal has no
  // `node_modules/.bin` there, so add the directories of the project and of
  // its workspace, as `vp exec` does.
  const commandEnvs = args.command === 'exec' ? prependLocalBins({ ...envs }, cwd) : envs;
  if (args.command === 'exec') {
    // A script can start its server with this command after `build()`.
    delete commandEnvs[BUILD_PHASE];
  }
  const context: CommandContext = {
    args,
    cwd,
    varlock: (argv, extraEnvs) =>
      varlockCommand(varlock, argv, cwd, { ...commandEnvs, ...extraEnvs }),
  };
  switch (args.command) {
    case 'check':
      return runCheck(context);
    case 'print':
      return runPrint(context);
    case 'explain':
      return runExplain(context);
    case 'exec':
      return runExec(context);
    case 'scan':
      return runScan(context);
    default:
      return (await runCommand(context.varlock(varlockArgs(args)))).exitCode;
  }
}

// Let piped stdout drain before exit; `process.exit()` can cut off `print` output.
process.exitCode = await main();

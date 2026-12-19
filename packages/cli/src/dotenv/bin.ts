// `vp dotenv`: manage `.env` files with a schema through the project's varlock.
//
// Arguments are parsed by clap in the native binding. This module maps them to
// a varlock invocation and runs varlock's own CLI script with the current Node
// runtime, so no `varlock` bin has to be on PATH. varlock is a dependency of
// the project; `vp dotenv init` adds it.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { findMonorepoRoot, parseDotenvArgs } from '../../binding/index.js';
import { unwrapCliParseOutcome } from '../utils/cli-parse.ts';
import type { RunInteractiveCommandOptions } from '../utils/command.ts';
import { getVpCommand, runCommand, runCommandCapturingStdout } from '../utils/command.ts';
import { errorCode, errorMessage } from '../utils/error.ts';
import type { JsonObject } from '../utils/json-value.ts';
import { isObjectValue, parseJsonObject } from '../utils/json-value.ts';
import { editJsonFile } from '../utils/json.ts';
import { prependLocalBins } from '../utils/local-bins.ts';
import { defaultInteractive } from '../utils/prompts.ts';
import { errorMsg, log, passMsg, warnMsg } from '../utils/terminal.ts';
import { detectWorkspace } from '../utils/workspace.ts';
import {
  availableTypesFile,
  ignoreInFormatter,
  includeInTsconfig,
  isUserFile,
  typesFileState,
  unloadedSchemaWarning,
} from './project-setup.ts';
import {
  adoptViteSchemaHeader,
  currentEnvVariable,
  environmentsWithEnvFiles,
  hasExamplePlaceholder,
  isPublicByDefault,
  itemsSensitiveByDefault,
  markItemsPublic,
  removeExamplePlaceholder,
  RUNTIME_ENV_KEYS,
  servesClientApp,
  setsCurrentEnv,
  setTypesFilePath,
} from './schema-header.ts';
import type { AddWorkspace, InstallField, VarlockPackage } from './varlock.ts';
import {
  addVarlockArgs,
  addVarlockCommand,
  buildVarlockInvocation,
  DOTENV_SCHEMA_FILE,
  findVarlockPackage,
  formatCheckPassMessage,
  hasDotenvSchema,
  loadedFiles,
  moveVarlockToDependencies,
  otherLoadPaths,
  parseLoadOutput,
  renderMaskedValues,
  schemaEntryFiles,
  unmatchedEnvWarning,
  varlockDependencyField,
  varlockVersionWarning,
  withVarlockDefaults,
} from './varlock.ts';

/** The `scripts` of a `package.json`, or none when it cannot be read. */
function readScripts(packageJsonPath: string): Record<string, string> {
  try {
    const scripts = parseJsonObject(fs.readFileSync(packageJsonPath, 'utf8')).scripts;
    if (!isObjectValue(scripts)) {
      return {};
    }
    return Object.fromEntries(
      Object.entries(scripts).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
  } catch {
    return {};
  }
}

/** The field of a `package.json` that lists varlock, or none when the file cannot be read. */
function readVarlockDependencyField(packageJsonPath: string): InstallField | undefined {
  try {
    return varlockDependencyField(parseJsonObject(fs.readFileSync(packageJsonPath, 'utf8')));
  } catch {
    return undefined;
  }
}

/**
 * Make `package.json` list varlock in `dependencies`, and install it.
 * `varlock init` checks only that field: without it, `varlock init` runs its
 * own `<package manager> add varlock`, without the range that this vite-plus
 * supports. Built server code also imports varlock at run time.
 *
 * - Not listed (also when only a workspace root has it): `vp add` at the
 *   range that this vite-plus supports.
 * - Listed in `devDependencies` or `optionalDependencies`: moved, with its
 *   range, because `vp add` keeps it there with bun and Yarn.
 */
/**
 * The workspace of `cwd`, for the `vp add` command. pnpm and Yarn 1 need `-w`
 * at the root of a workspace.
 */
async function addWorkspace(cwd: string): Promise<AddWorkspace | undefined> {
  return detectWorkspace(cwd).catch(() => undefined);
}

async function ensureVarlockDependency(cwd: string): Promise<VarlockPackage | undefined> {
  const packageJsonPath = path.join(cwd, 'package.json');
  const hasPackageJson = fs.existsSync(packageJsonPath);
  const field = hasPackageJson ? readVarlockDependencyField(packageJsonPath) : undefined;
  const installed = findVarlockPackage(cwd);
  if (installed !== undefined && (field === 'dependencies' || !hasPackageJson)) {
    return installed;
  }
  let vpArgs: Array<string>;
  if (field === undefined) {
    vpArgs = addVarlockArgs(cwd, await addWorkspace(cwd));
    log(`Adding varlock to the project dependencies (\`vp ${vpArgs.join(' ')}\`).`);
  } else {
    if (field !== 'dependencies') {
      editJsonFile<JsonObject>(packageJsonPath, (json) => moveVarlockToDependencies(json, field));
      log(
        `Moved varlock from \`${field}\` to \`dependencies\` in package.json, because built server code imports it at run time.`,
      );
    }
    vpArgs = ['install'];
  }
  const { exitCode } = await runCommand({ ...getVpCommand(vpArgs), cwd, envs: process.env });
  if (exitCode !== 0) {
    errorMsg(
      `Could not install varlock. Run \`vp ${vpArgs.join(' ')}\`, then \`vp dotenv init\` again.`,
    );
    return undefined;
  }
  const varlock = findVarlockPackage(cwd);
  if (varlock === undefined) {
    errorMsg(`varlock is not installed in ${cwd} after \`vp ${vpArgs.join(' ')}\`.`);
  }
  return varlock;
}

/**
 * The workspace root that contains `cwd`, found as `vp check` finds the root
 * config: `cwd` outside a monorepo, or `null` when it cannot be found.
 */
function workspaceRoot(cwd: string): string | null {
  try {
    return findMonorepoRoot(cwd) ?? cwd;
  } catch {
    return null;
  }
}

/**
 * Set up the types file that the schema generates: in the type-check, and out
 * of the formatter, because varlock rewrites it in its own style on every load.
 */
function setUpTypesFile(cwd: string, typesFile: string) {
  const tsconfig = includeInTsconfig(cwd, typesFile);
  if (tsconfig.status === 'added') {
    log(
      `Added ${typesFile} to the \`include\` of ${tsconfig.tsconfig}, so TypeScript applies the ENV types.`,
    );
  } else if (tsconfig.status === 'unknown') {
    warnMsg(
      `Make sure that TypeScript includes ${typesFile}, for example in the \`include\` of ${tsconfig.tsconfig}, so that it applies the ENV types.`,
    );
  }
  const formatter = ignoreInFormatter(cwd, typesFile, workspaceRoot(cwd));
  if (formatter.status === 'added') {
    log(
      `Added ${typesFile} to \`fmt.ignorePatterns\` in ${formatter.configFile}, because varlock rewrites it on every load.`,
    );
  } else if (formatter.status === 'manual') {
    warnMsg(
      formatter.reason === 'other-config-types'
        ? `${formatter.configFile} has config types that are not from \`vite-plus\`, and the types of \`vite\` have no \`fmt\`, so \`vp dotenv init\` did not edit it. Import \`defineConfig\` or the config type from \`vite-plus\`, then add '${formatter.pattern}' to \`fmt.ignorePatterns\`, so that \`vp check\` does not report the format of the file that varlock generates.`
        : `Add '${formatter.pattern}' to \`fmt.ignorePatterns\` in ${formatter.configFile}, so that \`vp check\` does not report the format of the file that varlock generates.`,
    );
  } else if (formatter.status === 'unknown-root') {
    warnMsg(
      `Add the path of ${typesFile} from the workspace root to \`fmt.ignorePatterns\` in the root Vite config, so that \`vp check\` does not report the format of the file that varlock generates.`,
    );
  }
}

/**
 * Adapt a schema that `varlock init` just created to a Vite project: remove
 * the `EXAMPLE_ITEM` placeholder, keep `import.meta.env` types with
 * `vite/client`, make only `VITE_*` variables public by default in a project
 * with a client app, and write the types to a file of their own when the user
 * already has a file at varlock's default path, such as the `env.d.ts` of
 * create-vue.
 */
function adoptNewSchema(cwd: string, schema: string, clientApp: boolean): string {
  const withoutPlaceholder = removeExamplePlaceholder(schema);
  if (withoutPlaceholder !== schema) {
    log('Removed the `EXAMPLE_ITEM` placeholder that `varlock init` writes.');
  }
  let adopted = adoptViteSchemaHeader(withoutPlaceholder, { inferVitePrefix: clientApp });
  if (adopted.includes("inferFromPrefix('VITE_')") && !schema.includes('inferFromPrefix')) {
    passMsg(
      "Only `VITE_*` variables are public by default (`@defaultSensitive=inferFromPrefix('VITE_')`), like in Vite. Mark other public items with `@public`.",
    );
    const runtime = markItemsPublic(adopted, RUNTIME_ENV_KEYS);
    adopted = runtime.schema;
    if (runtime.marked.length > 0) {
      log(
        `Marked ${runtime.marked.join(', ')} \`@public\`: Vite or Node.js tools set these values, which are not secrets.`,
      );
    }
    const sensitive = itemsSensitiveByDefault(adopted, 'VITE_');
    if (sensitive.length > 0) {
      log(
        `These items are sensitive now, so Vite+ keeps them out of client code and masks them in logs: ${sensitive.join(', ')}.`,
      );
    }
  } else if (isPublicByDefault(adopted)) {
    log(
      'Every item is public by default (`@defaultSensitive=false`), because the project has no client app. Mark secrets with `@sensitive`, so that varlock masks them in logs.',
    );
  }
  const types = typesFileState(cwd, adopted);
  if (types.status === 'user-file') {
    // `varlock init` writes one types decorator.
    for (const { file, ownFile } of types.conflicts) {
      adopted = setTypesFilePath(adopted, ownFile);
      log(`Kept your ${file}: varlock writes the ENV types to ${ownFile}.`);
    }
  }
  return adopted;
}

/** A notice for env files of an environment that varlock does not select. */
function environmentFilesNotice(cwd: string, schema: string): string | undefined {
  if (setsCurrentEnv(schema)) {
    return undefined;
  }
  const environments = environmentsWithEnvFiles(fs.readdirSync(cwd));
  if (environments.length === 0) {
    return undefined;
  }
  const files = environments.map((name) => `.env.${name}`).join(', ');
  const them = environments.length === 1 ? 'it' : 'them';
  return `varlock does not load ${files}, because ${DOTENV_SCHEMA_FILE} has no @currentEnv, and the Vite mode does not select a varlock environment. \`vp build\` stops when its mode has env files that varlock does not load. To load ${them}, add \`# @currentEnv=$APP_ENV\` to the header and a \`@public\` \`APP_ENV\` item to the schema, and set the variable, as in \`APP_ENV=${environments[0]} vp build\`.`;
}

/**
 * The bytes of `file`, or `undefined` when it does not exist. Any other read
 * error throws: an unreadable schema is not a missing one.
 */
function readFileIfExists(file: string): Buffer | undefined {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

/** Whether `file` can be read and holds `bytes`. */
function holdsBytes(file: string, bytes: Buffer): boolean {
  try {
    return fs.readFileSync(file).equals(bytes);
  } catch {
    return false;
  }
}

/**
 * Run `varlock init`, then set up the project for the schema: adapt a new
 * schema to Vite (`adoptNewSchema`), write the types, add the types file to
 * the tsconfig and to the formatter ignores, and point out env files that
 * varlock does not load. An existing schema stays unchanged: Vite+ sets up
 * the project for it, and points out what it would set differently. A
 * schema that still has the placeholder of `varlock init` is the draft of a
 * run that stopped, so it counts as new. When `varlock init` replaces a
 * schema that it cannot parse, Vite+ puts the original back and fails.
 *
 * `originalSchema` holds the bytes of the schema before the run. `options`
 * must keep varlock from prompting when there is one (`buildVarlockInvocation`).
 */
async function runInit(
  options: RunInteractiveCommandOptions,
  varlock: VarlockPackage,
  originalSchema: Buffer | undefined,
): Promise<number> {
  const { cwd } = options;
  const schemaFile = path.join(cwd, DOTENV_SCHEMA_FILE);
  const hadSchema = originalSchema !== undefined;
  // A draft that an earlier run left gets the setup of a new schema.
  const isNew = !hadSchema || hasExamplePlaceholder(originalSchema.toString('utf8'));
  const { exitCode } = await runCommand(options);
  // `varlock init` skips a schema that it cannot parse and writes a new one
  // in its place.
  if (hadSchema && !holdsBytes(schemaFile, originalSchema)) {
    fs.writeFileSync(schemaFile, originalSchema);
    errorMsg(
      `varlock could not parse ${DOTENV_SCHEMA_FILE} and replaced it with a new one, so Vite+ put your file back. Ignore the notes of varlock above about a new schema: Vite+ discarded it. Fix the file, then run \`vp dotenv init\` again. \`vp dotenv check\` shows the parse error.`,
    );
    return 1;
  }
  // varlock writes a new schema before its first prompt, and the user may
  // edit it before varlock parses it again, so it stays when varlock fails.
  // While it has the placeholder, a later run adapts it as a new schema.
  if (exitCode !== 0) {
    if (isNew && fs.existsSync(schemaFile)) {
      warnMsg(
        `varlock stopped before \`vp dotenv init\` finished, and ${DOTENV_SCHEMA_FILE} stays as it is. Fix it if needed (\`vp dotenv check\` shows the errors), then run \`vp dotenv init\` again to finish the setup.`,
      );
    }
    return exitCode;
  }
  // varlock exits with code 0 on a cancelled prompt, so check for the schema too.
  if (!fs.existsSync(schemaFile)) {
    return exitCode;
  }
  let schema = fs.readFileSync(schemaFile, 'utf8');
  const clientApp = servesClientApp(
    readScripts(path.join(cwd, 'package.json')),
    fs.existsSync(path.join(cwd, 'index.html')),
  );
  if (isNew) {
    const adopted = adoptNewSchema(cwd, schema, clientApp);
    if (adopted !== schema) {
      fs.writeFileSync(schemaFile, adopted);
      schema = adopted;
    }
  } else if (clientApp && isPublicByDefault(schema)) {
    warnMsg(
      `Items of ${DOTENV_SCHEMA_FILE} are public by default (\`@defaultSensitive=false\`), so client code can read every item without \`@sensitive\` through ENV, and the build inlines it. To make only \`VITE_*\` items public, like in Vite, set \`@defaultSensitive=inferFromPrefix('VITE_')\`.`,
    );
  }
  const types = typesFileState(cwd, schema);
  if (types.status === 'generated') {
    // Write the types now, so that the editor has them before the first `vp dev`.
    // `codegen` reads the schema without resolving values.
    const codegen = spawnSync(options.command, [varlock.cli, 'codegen'], {
      cwd,
      env: options.envs,
      stdio: 'ignore',
    });
    const missing: Array<string> = [];
    for (const file of types.typesFiles) {
      const typesFile = path.resolve(cwd, file);
      if (codegen.status === 0 && fs.existsSync(typesFile) && !isUserFile(typesFile)) {
        setUpTypesFile(cwd, file);
      } else {
        missing.push(file);
      }
    }
    if (missing.length > 0) {
      warnMsg(
        `varlock could not write ${missing.join(' and ')}. Run \`vp exec varlock codegen\` to see why, then run \`vp dotenv init\` again.`,
      );
    }
  } else if (types.status === 'user-file') {
    // `adoptNewSchema` moves the types of a new schema to a free file, so
    // this schema existed before. `varlock codegen` writes the output of
    // each decorator, so it does not run with one file of the user in the way.
    for (const { decorator, file, ownFile, types: isTypes } of types.conflicts) {
      warnMsg(
        `${file} is your own file, but ${DOTENV_SCHEMA_FILE} writes ${isTypes ? 'the ENV types' : 'generated code'} to it, so any command that loads the schema, such as \`vp dev\`, \`vp build\`, or \`vp dotenv check\`, replaces it. Change the \`path\` of that \`${decorator}(...)\` in ${DOTENV_SCHEMA_FILE} to ${ownFile}, then run \`vp dotenv init\` again.`,
      );
    }
  } else if (types.status === 'unreadable-path') {
    warnMsg(
      `\`vp dotenv init\` cannot read the \`path\` of \`${types.decorator}(...)\` in ${DOTENV_SCHEMA_FILE}, because it is not a plain value, so it cannot tell which file varlock writes. It did not run \`varlock codegen\`, which could replace a file of yours, and did not set up the types file. Any command that loads the schema, such as \`vp dev\` or \`vp dotenv check\`, writes the file. Use a plain \`path\`, then run \`vp dotenv init\` again.`,
    );
  } else if (!isNew) {
    const typesFile = isUserFile(path.join(cwd, 'env.d.ts'))
      ? availableTypesFile(cwd, 'env.d.ts')
      : 'env.d.ts';
    log(
      `${DOTENV_SCHEMA_FILE} generates no TypeScript types for ENV. To add them, put \`# @generateTsTypes(path=${typesFile}, importMetaEnv=none)\` in its header, then run \`vp dotenv init\` again.`,
    );
  }
  const notice = environmentFilesNotice(cwd, schema);
  if (notice !== undefined) {
    warnMsg(notice);
  }
  // A schema alone validates nothing in the Vite commands.
  const unloaded = unloadedSchemaWarning(cwd, clientApp);
  if (unloaded !== undefined) {
    warnMsg(unloaded);
  }
  // With a file of the user in the way, `vp dotenv check` would replace it,
  // so the warning above names the next step. It does so too for a path that
  // `init` cannot read.
  if (types.status !== 'user-file' && types.status !== 'unreadable-path') {
    log(
      !isNew
        ? 'Run `vp dotenv check` to validate the values.'
        : `Review ${DOTENV_SCHEMA_FILE}, then run \`vp dotenv check\` to validate the values.`,
    );
  }
  return 0;
}

async function main(): Promise<number> {
  const args = unwrapCliParseOutcome(parseDotenvArgs(process.argv.slice(3)));
  const cwd = process.cwd();
  const schemaFile = path.join(cwd, DOTENV_SCHEMA_FILE);

  // Without a schema, varlock loads an empty config and every command
  // succeeds, so a misplaced `check` or `scan` would pass without checking.
  // Encrypting one value and locking the session do not load the config, and
  // `varlock keychain import` checks for its schema itself.
  const loadsConfig =
    args.command !== 'init' &&
    args.command !== 'lock' &&
    args.command !== 'keychain' &&
    !(args.command === 'encrypt' && !args.file);
  if (loadsConfig && !hasDotenvSchema(cwd)) {
    errorMsg(
      `No ${DOTENV_SCHEMA_FILE} in ${cwd}, and its package.json sets no \`varlock.loadPath\`. Run this command from the project root, or run \`vp dotenv init\` to create a schema.`,
    );
    return 1;
  }

  // varlock reads `--env` only for a schema without `@currentEnv`, and would
  // otherwise load the default environment without a word. With several
  // `varlock.loadPath` entries, one `@currentEnv` makes it ignore the flag
  // for every entry.
  if (args.env) {
    const selecting = schemaEntryFiles(cwd)
      .filter((file) => fs.existsSync(file))
      .map((file) => ({ file, schema: fs.readFileSync(file, 'utf8') }))
      .find(({ schema }) => setsCurrentEnv(schema));
    if (selecting !== undefined) {
      const { file, schema } = selecting;
      const variable = currentEnvVariable(schema);
      const instead = variable
        ? `Set ${variable} instead, for example \`${variable}=${args.env} vp dotenv ${args.command}\`.`
        : 'Set the value that @currentEnv reads instead.';
      errorMsg(
        `--env ${args.env} would be ignored, because ${path.relative(cwd, file)} selects the environment with @currentEnv. ${instead}`,
      );
      return 1;
    }
  }

  // `varlock init` always writes `.env.schema` in the working directory, which
  // varlock does not load when `varlock.loadPath` names another path.
  const loadPaths = args.command === 'init' ? otherLoadPaths(cwd) : undefined;
  if (loadPaths !== undefined) {
    const paths = loadPaths.map((entry) => path.relative(cwd, entry) || '.').join(', ');
    errorMsg(
      `package.json sets \`varlock.loadPath\` to ${paths}, but \`varlock init\` writes ${DOTENV_SCHEMA_FILE} here, where varlock does not look. \`vp dotenv init\` does not support this layout yet: write the schema there yourself and run \`${addVarlockCommand(cwd, await addWorkspace(cwd))}\`, or remove \`varlock.loadPath\`.`,
    );
    return 1;
  }

  let varlock: VarlockPackage | undefined;
  if (args.command === 'init') {
    varlock = await ensureVarlockDependency(cwd);
    if (varlock === undefined) {
      return 1;
    }
  } else {
    varlock = findVarlockPackage(cwd);
  }
  if (varlock === undefined) {
    errorMsg(
      `varlock is not installed in ${cwd}. Add it to the project with \`${addVarlockCommand(cwd, await addWorkspace(cwd))}\`.`,
    );
    return 1;
  }
  const versionWarning = await varlockVersionWarning(varlock.version, async () =>
    addVarlockCommand(cwd, await addWorkspace(cwd)),
  );
  if (versionWarning !== undefined) {
    warnMsg(versionWarning);
  }

  // Read after `vp add`, which `init` may run: whether varlock may prompt and
  // what `runInit` restores both follow from this one read.
  let originalSchema: Buffer | undefined;
  if (args.command === 'init') {
    try {
      originalSchema = readFileIfExists(schemaFile);
    } catch (error) {
      errorMsg(`Could not read ${DOTENV_SCHEMA_FILE}: ${errorMessage(error)}`);
      return 1;
    }
  }
  // Without a terminal or in CI, varlock cannot ask, so it uses its defaults,
  // as `vp create` and `vp migrate` do.
  const invocation = buildVarlockInvocation(
    { ...args, interactive: args.interactive && defaultInteractive() },
    originalSchema !== undefined,
  );
  const envs = withVarlockDefaults(process.env);
  const options = {
    command: process.execPath,
    args: [varlock.cli, ...invocation.argv],
    cwd,
    // `varlock run` finds the command on PATH. A plain terminal has no
    // `node_modules/.bin` there, so add the directories of the project and of
    // its workspace, as `vp exec` does.
    envs: args.command === 'exec' ? prependLocalBins({ ...envs }, cwd) : envs,
    outliveSignals: true,
  };

  if (invocation.output === 'inherit') {
    if (args.command === 'init') {
      return runInit(options, varlock, originalSchema);
    }
    return (await runCommand(options)).exitCode;
  }

  const { exitCode, stdout } = await runCommandCapturingStdout(options);
  if (exitCode !== 0) {
    return exitCode;
  }
  const values = parseLoadOutput(stdout.toString('utf8'));
  if (invocation.output === 'check') {
    // varlock exits with code 0 when it loads no file, such as from a
    // `varlock.loadPath` directory without a schema or env file.
    if (values !== undefined && loadedFiles(values, cwd).length === 0) {
      errorMsg(
        'varlock loaded no .env.schema or env file, so there is nothing to check. Point `varlock.loadPath` in package.json at the directory of the schema.',
      );
      return 1;
    }
    passMsg(formatCheckPassMessage(values, cwd));
    const envWarning = args.env ? unmatchedEnvWarning(values, args.env, cwd) : undefined;
    if (envWarning !== undefined) {
      warnMsg(envWarning);
    }
    return 0;
  }
  if (!values) {
    errorMsg('Could not read the resolved values from varlock.');
    return 1;
  }
  const rendered = renderMaskedValues(values, args.format);
  if (rendered) {
    // `log` goes through console, which ignores a closed pipe
    // (`vp dotenv print | head -n 1`); a raw stdout write throws EPIPE.
    log(rendered.endsWith('\n') ? rendered.slice(0, -1) : rendered);
  }
  return 0;
}

// Let piped stdout drain before exit; `process.exit()` can cut off `print` output.
process.exitCode = await main();

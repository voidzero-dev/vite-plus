// `vp dotenv`: manage `.env` files with a schema through the project's varlock.
//
// Arguments are parsed by clap in the native binding. This module maps them to
// a varlock invocation and runs varlock's own CLI script with the current Node
// runtime, so no `varlock` bin has to be on PATH. varlock is a dependency of
// the project; `vp dotenv init` adds it.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { parseDotenvArgs } from '../../binding/index.js';
import { unwrapCliParseOutcome } from '../utils/cli-parse.ts';
import type { RunCommandOptions } from '../utils/command.ts';
import { getVpCommand, runCommand, runCommandCapturingStdout } from '../utils/command.ts';
import type { JsonObject } from '../utils/json-value.ts';
import { isObjectValue, parseJsonObject } from '../utils/json-value.ts';
import { editJsonFile } from '../utils/json.ts';
import { errorMsg, log, passMsg, warnMsg } from '../utils/terminal.ts';
import { ignoreInFormatter, includeInTsconfig } from './project-setup.ts';
import {
  adoptViteSchemaHeader,
  currentEnvVariable,
  itemsSensitiveByDefault,
  removeExamplePlaceholder,
  servesClientApp,
  setsCurrentEnv,
  typesFilePath,
} from './schema-header.ts';
import type { InstallField, VarlockPackage } from './varlock.ts';
import {
  addVarlockCommand,
  buildVarlockInvocation,
  DOTENV_SCHEMA_FILE,
  findVarlockPackage,
  formatCheckPassMessage,
  hasDotenvSchema,
  moveVarlockToDependencies,
  parseLoadOutput,
  renderMaskedValues,
  supportedVarlockRange,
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
    log(`Adding varlock to the project dependencies (\`${addVarlockCommand()}\`).`);
    vpArgs = ['add', `varlock@${supportedVarlockRange()}`];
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
 * Set up the types file that the schema generates: in the type-check, and out
 * of the formatter, because varlock rewrites it in its own style on every load.
 */
function setUpTypesFile(cwd: string, typesFile: string) {
  const tsconfig = includeInTsconfig(cwd, typesFile);
  if (tsconfig !== undefined) {
    log(
      `Added ${typesFile} to the \`include\` of ${tsconfig}, so TypeScript applies the ENV types.`,
    );
  }
  const formatter = ignoreInFormatter(cwd, typesFile);
  if (formatter.status === 'added') {
    log(
      `Added ${typesFile} to \`fmt.ignorePatterns\` in ${formatter.configFile}, because varlock rewrites it on every load.`,
    );
  } else if (formatter.status === 'manual') {
    warnMsg(
      `Add ${typesFile} to \`fmt.ignorePatterns\` in ${formatter.configFile ?? 'vite.config.ts'}, so that \`vp check\` does not report the format of the file that varlock generates.`,
    );
  }
}

/**
 * Run `varlock init`, then adapt a new schema to Vite: `import.meta.env`
 * types stay with `vite/client`, and in a project with a client app only
 * `VITE_*` variables are public by default. The `EXAMPLE_ITEM` placeholder of
 * `varlock init` goes. One load writes the types.
 */
async function runInit(options: RunCommandOptions, varlock: VarlockPackage): Promise<number> {
  const { cwd } = options;
  const schemaFile = path.join(cwd, DOTENV_SCHEMA_FILE);
  const hadSchema = fs.existsSync(schemaFile);
  const { exitCode } = await runCommand(options);
  // varlock exits with code 0 on a cancelled prompt, so check for the schema too.
  if (exitCode !== 0 || hadSchema || !fs.existsSync(schemaFile)) {
    return exitCode;
  }
  const schema = fs.readFileSync(schemaFile, 'utf8');
  const clientApp = servesClientApp(
    readScripts(path.join(cwd, 'package.json')),
    fs.existsSync(path.join(cwd, 'index.html')),
  );
  const withoutPlaceholder = removeExamplePlaceholder(schema);
  const adopted = adoptViteSchemaHeader(withoutPlaceholder, { inferVitePrefix: clientApp });
  if (adopted !== schema) {
    fs.writeFileSync(schemaFile, adopted);
    // Write the types again, so that the editor has them before the first `vp dev`.
    spawnSync(options.command, [varlock.cli, 'load', '--format', 'json', '--agent'], {
      cwd,
      env: options.envs,
      stdio: 'ignore',
    });
  }
  if (withoutPlaceholder !== schema) {
    log('Removed the `EXAMPLE_ITEM` placeholder that `varlock init` writes.');
  }
  if (adopted.includes("inferFromPrefix('VITE_')") && !schema.includes('inferFromPrefix')) {
    passMsg(
      "Only `VITE_*` variables are public by default (`@defaultSensitive=inferFromPrefix('VITE_')`), like in Vite. Mark other public items with `@public`.",
    );
    const sensitive = itemsSensitiveByDefault(adopted, 'VITE_');
    if (sensitive.length > 0) {
      log(
        `These items are sensitive now, so Vite+ keeps them out of client code and masks them in logs: ${sensitive.join(', ')}.`,
      );
    }
  }
  const typesFile = typesFilePath(adopted);
  if (typesFile !== undefined) {
    setUpTypesFile(cwd, typesFile);
  }
  log(`Review ${DOTENV_SCHEMA_FILE}, then run \`vp dotenv check\` to validate the values.`);
  return 0;
}

async function main(): Promise<number> {
  const args = unwrapCliParseOutcome(parseDotenvArgs(process.argv.slice(3)));
  const invocation = buildVarlockInvocation(args);
  const cwd = process.cwd();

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
  // otherwise load the default environment without a word.
  const schemaFile = path.join(cwd, DOTENV_SCHEMA_FILE);
  if (args.env && fs.existsSync(schemaFile)) {
    const schema = fs.readFileSync(schemaFile, 'utf8');
    if (setsCurrentEnv(schema)) {
      const variable = currentEnvVariable(schema);
      const instead = variable
        ? `Set ${variable} instead, for example \`${variable}=${args.env} vp dotenv ${args.command}\`.`
        : 'Set the value that @currentEnv reads instead.';
      errorMsg(
        `--env ${args.env} would be ignored, because ${DOTENV_SCHEMA_FILE} selects the environment with @currentEnv. ${instead}`,
      );
      return 1;
    }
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
      `varlock is not installed in ${cwd}. Add it to the project with \`${addVarlockCommand()}\`.`,
    );
    return 1;
  }
  const versionWarning = varlockVersionWarning(varlock.version);
  if (versionWarning !== undefined) {
    warnMsg(versionWarning);
  }

  const options = {
    command: process.execPath,
    args: [varlock.cli, ...invocation.argv],
    cwd,
    envs: withVarlockDefaults(process.env),
    forwardSignals: true,
  };

  if (invocation.output === 'inherit') {
    if (args.command === 'init') {
      return runInit(options, varlock);
    }
    return (await runCommand(options)).exitCode;
  }

  const { exitCode, stdout } = await runCommandCapturingStdout(options);
  if (exitCode !== 0) {
    return exitCode;
  }
  const values = parseLoadOutput(stdout.toString('utf8'));
  if (invocation.output === 'check') {
    passMsg(formatCheckPassMessage(values));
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

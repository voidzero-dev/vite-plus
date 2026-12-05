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
import { isObjectValue, parseJsonObject } from '../utils/json-value.ts';
import { errorMsg, log, passMsg, warnMsg } from '../utils/terminal.ts';
import {
  adoptViteSchemaHeader,
  currentEnvVariable,
  servesClientApp,
  setsCurrentEnv,
} from './schema-header.ts';
import type { VarlockPackage } from './varlock.ts';
import {
  addVarlockCommand,
  buildVarlockInvocation,
  DOTENV_SCHEMA_FILE,
  findVarlockPackage,
  formatCheckPassMessage,
  hasDotenvSchema,
  parseLoadOutput,
  renderMaskedValues,
  supportedVarlockRange,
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

/**
 * Add varlock to the project's dependencies with its package manager, at the
 * range that this vite-plus supports. `varlock init` then finds the
 * dependency and skips its own install.
 */
async function addVarlock(cwd: string): Promise<VarlockPackage | undefined> {
  log(`Adding varlock to the project dependencies (\`${addVarlockCommand()}\`).`);
  const { exitCode } = await runCommand({
    ...getVpCommand(['add', `varlock@${supportedVarlockRange()}`]),
    cwd,
    envs: process.env,
  });
  if (exitCode !== 0) {
    errorMsg(
      `Could not add varlock. Run \`${addVarlockCommand()}\`, then \`vp dotenv init\` again.`,
    );
    return undefined;
  }
  return findVarlockPackage(cwd);
}

/**
 * Run `varlock init`, then adapt a new schema to Vite: `import.meta.env`
 * types stay with `vite/client`, and in a project with a client app only
 * `VITE_*` variables are public by default. One load writes the types.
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
  const adopted = adoptViteSchemaHeader(schema, { inferVitePrefix: clientApp });
  if (adopted !== schema) {
    fs.writeFileSync(schemaFile, adopted);
    // Write the types again, so that the editor has them before the first `vp dev`.
    spawnSync(options.command, [varlock.cli, 'load', '--format', 'json', '--agent'], {
      cwd,
      env: options.envs,
      stdio: 'ignore',
    });
    if (adopted.includes("inferFromPrefix('VITE_')") && !schema.includes('inferFromPrefix')) {
      passMsg(
        "Only `VITE_*` variables are public by default (`@defaultSensitive=inferFromPrefix('VITE_')`), like in Vite. Mark other public items with `@public`.",
      );
    }
  }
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

  let varlock = findVarlockPackage(cwd);
  if (varlock === undefined && args.command === 'init') {
    varlock = await addVarlock(cwd);
    if (varlock === undefined) {
      return 1;
    }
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

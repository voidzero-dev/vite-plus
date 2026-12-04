// `vp dotenv`: manage `.env` files with a schema through the bundled varlock CLI.
//
// Arguments are parsed by clap in the native binding. This module maps them to
// a varlock invocation and runs varlock's own CLI script with the current Node
// runtime, so no `varlock` bin has to be on PATH.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { parseDotenvArgs } from '../../binding/index.js';
import { unwrapCliParseOutcome } from '../utils/cli-parse.ts';
import type { RunCommandOptions } from '../utils/command.ts';
import { runCommand, runCommandCapturingStdout } from '../utils/command.ts';
import { isObjectValue, parseJsonObject } from '../utils/json-value.ts';
import { errorMsg, log, passMsg } from '../utils/terminal.ts';
import { hasVitePlusInstalled, preseedVarlockDependency } from './dependency.ts';
import {
  addModeEnvironment,
  adoptVitePlusSchemaHeader,
  detectViteUsage,
  environmentNames,
  followsViteMode,
  VITE_MODE_ENV,
} from './schema-header.ts';
import type { VarlockPackage } from './varlock.ts';
import {
  buildVarlockInvocation,
  DOTENV_SCHEMA_FILE,
  formatCheckPassMessage,
  hasDotenvSchema,
  parseLoadOutput,
  renderMaskedValues,
  resolveVarlockPackage,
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
 * Run `varlock init` with the Vite+ setup. The bundled varlock provides the
 * CLI, the runtime, and the types, so the project needs no `varlock`
 * dependency. The dependency written first only makes `varlock init` skip its
 * own `<package manager> add varlock`, and `package.json` goes back to how it
 * was. A new schema then uses `@generateVitePlusTypes` from
 * `@plugin(vite-plus)`, and one load writes its types.
 *
 * A project without `vite-plus` in `node_modules` cannot load that plugin, and
 * a project with its own `varlock` keeps its setup, so `varlock init` runs as
 * it is for them.
 */
async function runInit(options: RunCommandOptions, varlock: VarlockPackage): Promise<number> {
  const { cwd } = options;
  const originalManifest = hasVitePlusInstalled(cwd)
    ? preseedVarlockDependency(cwd, varlock.version)
    : undefined;
  if (originalManifest === undefined) {
    return (await runCommand(options)).exitCode;
  }
  const schemaFile = path.join(cwd, DOTENV_SCHEMA_FILE);
  const hadSchema = fs.existsSync(schemaFile);
  let exitCode: number;
  try {
    ({ exitCode } = await runCommand(options));
  } finally {
    fs.writeFileSync(path.join(cwd, 'package.json'), originalManifest);
  }
  // varlock exits with code 0 on a cancelled prompt, so check for the schema too.
  if (exitCode !== 0 || hadSchema || !fs.existsSync(schemaFile)) {
    return exitCode;
  }
  const schema = fs.readFileSync(schemaFile, 'utf8');
  const usage = detectViteUsage(
    readScripts(path.join(cwd, 'package.json')),
    fs.existsSync(path.join(cwd, 'index.html')),
  );
  const header = adoptVitePlusSchemaHeader(schema, { inferVitePrefix: usage.clientApp });
  const adopted = usage.runsVite
    ? addModeEnvironment(header, environmentNames(fs.readdirSync(cwd)))
    : header;
  if (adopted !== schema) {
    fs.writeFileSync(schemaFile, adopted);
    // Write the types now, so that the editor has them before the first `vp dev`.
    spawnSync(options.command, [varlock.cli, 'load', '--format', 'json', '--agent'], {
      cwd,
      env: options.envs,
      stdio: 'ignore',
    });
    const prefixDefault =
      adopted.includes("inferFromPrefix('VITE_')") && !schema.includes('inferFromPrefix')
        ? " Only `VITE_*` variables are public by default (`@defaultSensitive=inferFromPrefix('VITE_')`), like in Vite."
        : '';
    const modeEnvironment =
      followsViteMode(adopted) && !followsViteMode(schema)
        ? ' `APP_ENV` follows the Vite mode, so `vp build` loads `.env.production` as in Vite.'
        : '';
    passMsg(
      `Set up \`.env.schema\` to type \`ENV\` from \`vite-plus/dotenv\` with \`@plugin(vite-plus)\` and \`@generateVitePlusTypes\`.${prefixDefault}${modeEnvironment} The project needs no \`varlock\` dependency.`,
    );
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

  let varlock: VarlockPackage;
  try {
    varlock = resolveVarlockPackage();
  } catch (error) {
    errorMsg(
      `Could not find the varlock package bundled with Vite+. Run \`vp install\` to restore dependencies.\n${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }

  const options = {
    command: process.execPath,
    args: [varlock.cli, ...invocation.argv],
    cwd,
    envs: withVarlockDefaults(
      args.mode ? { ...process.env, [VITE_MODE_ENV]: args.mode } : process.env,
    ),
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

// `vp dotenv`: manage `.env` files with a schema through the bundled varlock CLI.
//
// Arguments are parsed by clap in the native binding. This module maps them to
// a varlock invocation and runs varlock's own CLI script with the current Node
// runtime, so no `varlock` bin has to be on PATH.

import fs from 'node:fs';
import path from 'node:path';

import { parseDotenvArgs } from '../../binding/index.js';
import { unwrapCliParseOutcome } from '../utils/cli-parse.ts';
import { getVpCommand, runCommand, runCommandCapturingStdout } from '../utils/command.ts';
import { errorMsg, log, passMsg, warnMsg } from '../utils/terminal.ts';
import { preseedVarlockDependency } from './dependency.ts';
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

/**
 * Finish the dependency that `preseedVarlockDependency` added. When `varlock
 * init` wrote a schema, install it. When the init failed or was cancelled
 * (varlock exits with code 0 on a cancelled prompt), restore `package.json`.
 */
async function finishVarlockDependency(
  cwd: string,
  version: string,
  initExitCode: number,
  originalManifest: string,
): Promise<number> {
  if (initExitCode !== 0 || !hasDotenvSchema(cwd)) {
    fs.writeFileSync(path.join(cwd, 'package.json'), originalManifest);
    return initExitCode;
  }
  const { exitCode } = await runCommand({ ...getVpCommand(['install']), cwd, envs: process.env });
  if (exitCode !== 0) {
    warnMsg(
      `Added \`varlock\` ${version} to dependencies, but \`vp install\` failed. Run \`vp install\` again.`,
    );
    return exitCode;
  }
  passMsg(
    `Added \`varlock\` ${version}, the version Vite+ bundles, to dependencies. TypeScript uses it to apply the generated ENV types.`,
  );
  return 0;
}

async function main(): Promise<number> {
  const args = unwrapCliParseOutcome(parseDotenvArgs(process.argv.slice(3)));
  const invocation = buildVarlockInvocation(args);
  const cwd = process.cwd();

  // Without a schema, varlock loads an empty config and every command
  // succeeds, so a misplaced `check` or `scan` would pass without checking.
  if (args.command !== 'init' && !hasDotenvSchema(cwd)) {
    errorMsg(
      `No ${DOTENV_SCHEMA_FILE} in ${cwd}, and its package.json sets no \`varlock.loadPath\`. Run this command from the project root, or run \`vp dotenv init\` to create a schema.`,
    );
    return 1;
  }

  let varlock: { cli: string; version: string };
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
    envs: withVarlockDefaults(process.env),
    forwardSignals: true,
  };

  if (invocation.output === 'inherit') {
    const originalManifest =
      args.command === 'init' ? preseedVarlockDependency(cwd, varlock.version) : undefined;
    const { exitCode } = await runCommand(options);
    return originalManifest === undefined
      ? exitCode
      : finishVarlockDependency(cwd, varlock.version, exitCode, originalManifest);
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

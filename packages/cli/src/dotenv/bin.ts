// `vp dotenv`: manage `.env` files with a schema through the bundled varlock CLI.
//
// Arguments are parsed by clap in the native binding. This module maps them to
// a varlock invocation and runs varlock's own CLI script with the current Node
// runtime, so no `varlock` bin has to be on PATH.

import { parseDotenvArgs } from '../../binding/index.js';
import { unwrapCliParseOutcome } from '../utils/cli-parse.ts';
import { runCommand, runCommandCapturingStdout } from '../utils/command.ts';
import { errorMsg, log, passMsg, warnMsg } from '../utils/terminal.ts';
import {
  buildVarlockInvocation,
  DOTENV_SCHEMA_FILE,
  formatCheckPassMessage,
  hasDotenvSchema,
  hasVarlockDependency,
  parseLoadOutput,
  renderMaskedValues,
  resolveVarlockPackage,
  withVarlockDefaults,
} from './varlock.ts';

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
  } catch (err) {
    errorMsg(
      `Could not find the varlock package bundled with Vite+. Run \`vp install\` to restore dependencies.\n${err instanceof Error ? err.message : String(err)}`,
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
    const hadDependency = args.command === 'init' && hasVarlockDependency(cwd);
    const { exitCode } = await runCommand(options);
    if (args.command === 'init' && exitCode === 0 && !hadDependency && hasVarlockDependency(cwd)) {
      warnMsg(
        `\`varlock init\` added \`varlock\` to dependencies. Keep it at ${varlock.version}, the version Vite+ bundles: TypeScript needs it to apply the generated ENV types, and another version can disagree with the bundled Vite integration.`,
      );
    }
    return exitCode;
  }

  const { exitCode, stdout } = await runCommandCapturingStdout(options);
  if (exitCode !== 0) {
    return exitCode;
  }
  const values = parseLoadOutput(stdout.toString('utf-8'));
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

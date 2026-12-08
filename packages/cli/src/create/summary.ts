import { styleText } from 'node:util';

import type { CommandRunSummary } from '../utils/prompts.ts';
import { accent, formatDuration, log } from '../utils/terminal.ts';

export function getNextCommand(projectDir: string, command: string) {
  if (!projectDir || projectDir === '.') {
    return command;
  }
  return `cd ${formatProjectDirArgument(projectDir)} && ${command}`;
}

function formatProjectDirArgument(projectDir: string) {
  const argument = projectDir.startsWith('-') ? `./${projectDir}` : projectDir;
  return /^[A-Za-z0-9_@./\\-]+$/.test(argument) ? argument : JSON.stringify(argument);
}

/**
 * Print the result of `vp create`.
 *
 * A failed install leaves the project without `node_modules`. The summary
 * reports that, suggests `recoveryCommand` in place of `runCommand`, and sets
 * exit code 1. A format failure leaves a project that runs, so it shows as a
 * warning and the exit code stays 0.
 */
export function showCreateSummary(options: {
  description?: string;
  gitInitialized: boolean;
  installSummary?: CommandRunSummary;
  /** Absent when the format step did not run. */
  fmtSummary?: CommandRunSummary;
  /** Command that runs the project, such as `vp run` or `pnpm exec vp run`. */
  runCommand: string;
  /** Commands that finish the setup after a failed install, such as `vp install && vp fmt`. */
  recoveryCommand: string;
  packageManager: string;
  packageManagerVersion: string;
  projectDir: string;
}) {
  const {
    description,
    gitInitialized,
    installSummary,
    fmtSummary,
    runCommand,
    recoveryCommand,
    packageManager,
    packageManagerVersion,
    projectDir,
  } = options;
  const installFailed = installSummary?.status === 'failed';

  log(
    `${styleText('magenta', '◇')} Scaffolded ${accent(projectDir)}${
      description ? ` with ${description}` : ''
    }`,
  );
  log(
    `${styleText('gray', '•')} Node ${process.versions.node}  ${packageManager} ${packageManagerVersion}`,
  );
  if (installSummary?.status === 'installed') {
    log(
      `${styleText('green', '✓')} Dependencies installed in ${formatDuration(
        installSummary.durationMs,
      )}`,
    );
  }
  if (installFailed) {
    log(`${styleText('red', '✗')} Dependencies were not installed`);
  } else if (fmtSummary?.status === 'failed') {
    log(`${styleText('yellow', '!')} Code was not formatted`);
  }
  if (gitInitialized) {
    const git =
      !projectDir || projectDir === '.' ? 'git' : `git -C ${formatProjectDirArgument(projectDir)}`;
    const gitCommand = `${git} add -A && ${git} commit -m "chore: initial commit"`;
    log(`${styleText('blue', '→')} Git (optional): ${accent(gitCommand)}`);
  }
  log(
    `${styleText('blue', '→')} Next: ${accent(
      getNextCommand(projectDir, installFailed ? recoveryCommand : runCommand),
    )}`,
  );
  if (installFailed) {
    process.exitCode = 1;
  }
}

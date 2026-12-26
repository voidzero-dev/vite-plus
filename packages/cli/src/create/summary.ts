import { styleText } from 'node:util';

import type { CommandRunSummary } from '../utils/prompts.ts';
import { accent, formatDuration, log } from '../utils/terminal.ts';
import type { ProjectNode } from './template-node.ts';

export function getNextCommand(dir: string, command: string) {
  if (!dir || dir === '.') {
    return command;
  }
  return `cd ${formatPathArgument(dir)} && ${command}`;
}

/**
 * Print how the install went. A failed install sets exit code 1, so a CI job
 * does not continue with dependencies that are not installed.
 */
export function logInstallResult(installSummary: CommandRunSummary | undefined) {
  if (installSummary?.status === 'installed') {
    log(
      `${styleText('green', '✓')} Dependencies installed in ${formatDuration(
        installSummary.durationMs,
      )}`,
    );
  } else if (installSummary?.status === 'failed') {
    log(
      `${styleText('red', '✗')} Dependencies were not installed (exit code ${
        installSummary.exitCode ?? 1
      })`,
    );
    process.exitCode = 1;
  }
}

function formatPathArgument(file: string) {
  const argument = file.startsWith('-') ? `./${file}` : file;
  return /^[A-Za-z0-9_@./\\-]+$/.test(argument) ? argument : JSON.stringify(argument);
}

/**
 * Print the result of `vp create`.
 *
 * A failed install leaves the project without `node_modules`. The summary
 * reports that, sets exit code 1, and suggests the commands that repeat the
 * install and the format step in place of `runCommand`. A format failure
 * leaves a project that runs, so it shows as a warning and the exit code
 * stays 0.
 */
export function showCreateSummary(options: {
  description?: string;
  gitInitialized: boolean;
  installSummary?: CommandRunSummary;
  /** Absent when the format step did not run. */
  fmtSummary?: CommandRunSummary;
  /** Command that runs the project, such as `vp run` or `pnpm exec vp run`. */
  runCommand: string;
  /** Command that repeats the install, such as `vp install` or `pnpm install`. */
  installCommand: string;
  /** Command that repeats the format step, such as `vp fmt` or `pnpm exec vp fmt`. */
  formatCommand: string;
  /** Directory of the install, relative to the current directory. The default is `projectDir`. */
  installDir?: string;
  /**
   * Format targets, relative to `installDir`. The default is the full
   * directory. With an empty list, the retry has no format step.
   */
  formatPaths?: Array<string>;
  /** Node.js version of the project. The default is the version that runs `vp create`. */
  node?: ProjectNode;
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
    installCommand,
    formatCommand,
    node = { version: process.versions.node },
    packageManager,
    packageManagerVersion,
    projectDir,
    installDir = projectDir,
    formatPaths,
  } = options;
  const installFailed = installSummary?.status === 'failed';
  const formatStep = [formatCommand, ...(formatPaths ?? []).map(formatPathArgument)].join(' ');
  const retryCommand =
    formatPaths?.length === 0 ? installCommand : `${installCommand} && ${formatStep}`;
  // pnpm locks a runtime from `package.json`. A pin in `.node-version` keeps the new lockfile valid.
  const pinStep = node.undeclared ? `vp env pin ${node.version} --target node-version && ` : '';
  const nextCommand = installFailed
    ? getNextCommand(installDir, `${pinStep}${retryCommand}`)
    : getNextCommand(projectDir, `${pinStep}${runCommand}`);

  log(
    `${styleText('magenta', '◇')} Scaffolded ${accent(projectDir)}${
      description ? ` with ${description}` : ''
    }`,
  );
  log(`${styleText('gray', '•')} Node ${node.version}  ${packageManager} ${packageManagerVersion}`);
  logInstallResult(installSummary);
  if (!installFailed && fmtSummary?.status === 'failed') {
    log(`${styleText('yellow', '!')} Code was not formatted`);
  }
  if (node.undeclared) {
    log(
      `${styleText('yellow', '!')} The project declares no Node.js version, so Vite+ would run it on ${process.versions.node}`,
    );
  }
  if (gitInitialized) {
    const git =
      !projectDir || projectDir === '.' ? 'git' : `git -C ${formatPathArgument(projectDir)}`;
    const gitCommand = `${git} add -A && ${git} commit -m "chore: initial commit"`;
    log(`${styleText('blue', '→')} Git (optional): ${accent(gitCommand)}`);
  }
  log(`${styleText('blue', '→')} Next: ${accent(nextCommand)}`);
}

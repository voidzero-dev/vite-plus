import { styleText } from 'node:util';

import type { CommandRunSummary } from '../utils/prompts.ts';
import { accent, formatDuration, log } from '../utils/terminal.ts';
import { resolveCreateCompletion } from './utils.ts';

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
 * Report how `vp create` finished.
 *
 * Scaffolding, installing and formatting are separate steps, and the last two
 * can fail after the project directory exists. The summary therefore states
 * which steps failed, suggests the command that has to succeed first, and
 * raises the exit code so a script or CI job sees the failure.
 */
export function showCreateSummary(options: {
  description?: string;
  gitInitialized: boolean;
  installSummary?: CommandRunSummary;
  fmtSummary?: CommandRunSummary;
  /** Command that runs the project, such as `vp run` or `pnpm exec vp run`. */
  runCommand: string;
  /** Command that installs the dependencies, such as `vp install` or `pnpm install`. */
  installCommand: string;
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
    packageManager,
    packageManagerVersion,
    projectDir,
  } = options;

  const completion = resolveCreateCompletion({
    installSummary,
    fmtSummary,
    runCommand,
    installCommand,
  });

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
  // The scaffold itself succeeded, so the directory is still reported as
  // created — but a failed install or format must not be summarized as a
  // project that is ready to run.
  for (const failure of completion.failures) {
    log(`${styleText('red', '✗')} ${failure}`);
  }
  if (gitInitialized) {
    const git =
      !projectDir || projectDir === '.' ? 'git' : `git -C ${formatProjectDirArgument(projectDir)}`;
    const gitCommand = `${git} add -A && ${git} commit -m "chore: initial commit"`;
    log(`${styleText('blue', '→')} Git (optional): ${accent(gitCommand)}`);
  }
  log(
    `${styleText('blue', '→')} Next: ${accent(getNextCommand(projectDir, completion.nextCommand))}`,
  );
  // Only ever raise the exit code: `handleIgnoredBuilds` may already have set
  // it for a gated build that failed to run.
  if (completion.exitCode !== 0) {
    process.exitCode = completion.exitCode;
  }
}

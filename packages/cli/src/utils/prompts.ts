import { log } from '@voidzero-dev/vite-plus-prompts';

import type { DownloadPackageManagerResult } from '../../binding/index.js';
import {
  availablePackageManagers,
  downloadPackageManager as downloadPackageManagerBinding,
} from '../../binding/index.js';
import { PackageManager } from '../types/index.ts';
import { isPnpmIgnoredBuildsError, parseInstallGatedBuilds } from './approve-builds.ts';
import { cancelAndExit, confirm, select } from './cli-prompts.ts';
import { getVpCommand, runCommandSilently } from './command.ts';
import { SKIP_LIFECYCLE_CONFIG_ENV } from './constants.ts';
import { reconcilePreviewBridgeRegistry } from './preview-registry.ts';
import { describeReleaseAgeBlock } from './release-age.ts';
import { getSilentSpinner, getSpinner } from './spinner.ts';
import { accent } from './terminal.ts';
import { describeTrustPolicyFix } from './trust-policy.ts';

export interface CommandRunSummary {
  durationMs: number;
  exitCode?: number;
  status: 'installed' | 'formatted' | 'failed' | 'skipped';
  /**
   * Packages whose build (install/postinstall) scripts the package manager
   * gated during an install run by `runViteInstall` (pnpm, yarn, npm >= 12).
   * See {@link runViteInstall}.
   */
  pendingBuilds?: Array<string>;
  /** What to do when a release-age policy blocked the install. */
  releaseAgeBlock?: string;
  /** What to do if pnpm's `trustPolicy` blocks a release that the output names. */
  trustPolicyFix?: string;
}

// npm comes before yarn: it ships with Node.js, while a yarn on PATH is often Yarn Classic.
const DEFAULT_PACKAGE_MANAGER_ORDER = [
  PackageManager.pnpm,
  PackageManager.npm,
  PackageManager.yarn,
  PackageManager.bun,
];

export async function selectPackageManager(interactive?: boolean, silent = false, cwd?: string) {
  // Without a global install, Vite+ cannot download package managers, so only those on PATH work.
  // Check from the directory the download will use, so relative PATH entries resolve the same way.
  const available = new Set(await availablePackageManagers(cwd));
  const defaultPackageManager = DEFAULT_PACKAGE_MANAGER_ORDER.find((packageManager) =>
    available.has(packageManager),
  );
  if (!defaultPackageManager) {
    cancelAndExit(
      'No supported package manager found. Install pnpm, npm, yarn, or bun, or install the global `vp` CLI so Vite+ can manage one.',
      1,
    );
  }

  if (interactive) {
    return await select({
      message: 'Which package manager would you like to use?',
      options: [
        PackageManager.pnpm,
        PackageManager.yarn,
        PackageManager.npm,
        PackageManager.bun,
      ].map((value) =>
        available.has(value)
          ? { value, hint: value === PackageManager.pnpm ? 'recommended' : undefined }
          : { value, hint: 'not installed', disabled: true },
      ),
      initialValue: defaultPackageManager,
    });
  } else {
    if (!silent) {
      log.info(
        defaultPackageManager === PackageManager.pnpm
          ? `Using default package manager: ${accent(PackageManager.pnpm)}`
          : `${accent(PackageManager.pnpm)} is not installed, using ${accent(defaultPackageManager)}`,
      );
    }
    return defaultPackageManager;
  }
}

export async function downloadPackageManager(
  packageManager: PackageManager,
  version: string,
  interactive?: boolean,
  silent = false,
  cwd?: string,
  expectedHash?: string,
  fallbackToNpm?: boolean,
): Promise<DownloadPackageManagerResult> {
  const spinner = silent ? getSilentSpinner() : getSpinner(interactive);
  spinner.start(`${packageManager}@${version} installing...`);
  const downloadResult = await downloadPackageManagerBinding({
    name: packageManager,
    version,
    cwd,
    expectedHash,
    fallbackToNpm,
  });
  spinner.stop(`${downloadResult.name}@${downloadResult.version} installed`);
  return downloadResult;
}

export async function runViteInstall(
  cwd: string,
  interactive?: boolean,
  extraArgs?: Array<string>,
  options?: {
    silent?: boolean;
    packageManager?: PackageManager;
    /** Add `trustPolicyFix` to a failure. */
    explainTrustPolicy?: boolean;
    /** Keep creation's resolved version when installation runs in the generated project. */
    packageManagerOverride?: string;
    /**
     * Keep the project's lifecycle scripts from setting up Git hooks or agent
     * files: `vp config` does nothing, and Husky skips its install.
     */
    skipLifecycleSetup?: boolean;
  },
): Promise<CommandRunSummary> {
  // Reconcile the project's registry with this build before installing: a
  // preview/test build points it at the registry bridge so the
  // `0.0.0-commit.<sha>` versions migrate/create just pinned resolve (npmjs has
  // no such version); a real release removes any bridge registry a prior preview
  // run left behind so installs don't hit the test bridge. No-op for a real build
  // with no leftover. Done before the VP_SKIP_INSTALL return so it persists for
  // the project's own CI even when this run skips the install.
  reconcilePreviewBridgeRegistry(cwd, undefined, options?.packageManager);

  // install dependencies on non-CI environment
  if (process.env.VP_SKIP_INSTALL) {
    return { durationMs: 0, status: 'skipped' } satisfies CommandRunSummary;
  }

  const spinner = options?.silent ? getSilentSpinner() : getSpinner(interactive);
  const startTime = Date.now();
  spinner.start(`Installing dependencies...`);
  const envs: NodeJS.ProcessEnv = { ...process.env };
  if (options?.packageManagerOverride) {
    envs.VP_PACKAGE_MANAGER = options.packageManagerOverride;
  }
  if (options?.skipLifecycleSetup) {
    envs[SKIP_LIFECYCLE_CONFIG_ENV] = '1';
    envs.HUSKY = '0';
  }
  const { exitCode, stderr, stdout } = await runCommandSilently({
    ...getVpCommand(['install', ...(extraArgs ?? [])]),
    cwd,
    envs,
  });
  const combinedOutput = `${stdout.toString()}\n${stderr.toString()}`;
  const pendingBuilds = parseInstallGatedBuilds(combinedOutput, options?.packageManager);
  // pnpm >= 11 exits 1 when it gates a build script, but the install itself
  // completed: deps are on disk and approved builds ran. Treat that one case as
  // success so callers can offer to approve the builds rather than report a
  // broken install. Do not pass `--ignore-scripts` to avoid the exit: it also
  // skips approved builds such as a git dependency's `prepare`, which pnpm never
  // runs again. The `strict-dep-builds` setting is no replacement either, because
  // some pnpm releases ignore it on the command line or in the environment.
  const ignoredBuildsOnly = exitCode !== 0 && isPnpmIgnoredBuildsError(combinedOutput);
  if (exitCode === 0 || ignoredBuildsOnly) {
    spinner.stop(`Dependencies installed`);
    return {
      durationMs: Date.now() - startTime,
      exitCode,
      status: 'installed',
      pendingBuilds,
    } satisfies CommandRunSummary;
  } else {
    spinner.stop(`Install failed`);
    log.info(stdout.toString());
    log.error(stderr.toString());
    log.info(`You may need to run "vp install" manually in ${cwd}`);
    return {
      durationMs: Date.now() - startTime,
      exitCode,
      status: 'failed',
      releaseAgeBlock: describeReleaseAgeBlock(combinedOutput),
      trustPolicyFix: options?.explainTrustPolicy
        ? describeTrustPolicyFix(combinedOutput)
        : undefined,
    } satisfies CommandRunSummary;
  }
}

export async function runViteFmt(
  cwd: string,
  interactive?: boolean,
  paths?: Array<string>,
  options?: { silent?: boolean; command?: string; commandArgs?: Array<string> },
) {
  const spinner = options?.silent ? getSilentSpinner() : getSpinner(interactive);
  const startTime = Date.now();
  spinner.start(`Formatting code...`);

  const { exitCode, stderr, stdout } = await runCommandSilently({
    ...getVpCommand([...(options?.commandArgs ?? []), 'fmt', ...(paths ?? [])], options?.command),
    cwd,
    envs: process.env,
  });

  if (exitCode === 0) {
    spinner.stop(`Code formatted`);
    return {
      durationMs: Date.now() - startTime,
      exitCode,
      status: 'formatted',
    } satisfies CommandRunSummary;
  } else {
    spinner.stop(`Format failed`);
    log.info(stdout.toString());
    log.error(stderr.toString());
    // Migration can pass batches of thousands of paths; interpolating them all
    // would bury the formatter's diagnostic above under one enormous line.
    const joinedPaths = (paths ?? []).join(' ');
    const hint =
      joinedPaths.length === 0
        ? `You may need to run "vp fmt" manually in ${cwd}`
        : joinedPaths.length <= 256
          ? `You may need to run "vp fmt ${joinedPaths}" manually in ${cwd}`
          : `You may need to run "vp fmt" manually on the ${paths?.length} changed files in ${cwd}`;
    log.info(hint);
    return {
      durationMs: Date.now() - startTime,
      exitCode,
      status: 'failed',
    } satisfies CommandRunSummary;
  }
}

/** Upgrade the Yarn of the project, and return whether that succeeded. */
export async function upgradeYarn(
  cwd: string,
  // The executable, because PATH can have another Yarn than the project, or none.
  launcher: string,
  interactive?: boolean,
  silent = false,
): Promise<boolean> {
  const spinner = silent ? getSilentSpinner() : getSpinner(interactive);
  spinner.start(`Running yarn set version stable...`);
  const { exitCode, stderr, stdout } = await runCommandSilently({
    command: launcher,
    args: ['set', 'version', 'stable'],
    cwd,
    envs: process.env,
  });
  if (exitCode === 0) {
    spinner.stop(`Yarn upgraded to stable version`);
  } else {
    spinner.stop(`yarn upgrade failed`);
    log.info(stdout.toString());
    log.error(stderr.toString());
  }
  return exitCode === 0;
}

export async function promptGitHooks(options: {
  hooks?: boolean;
  interactive: boolean;
  message?: string;
}): Promise<boolean> {
  if (options.hooks === false) {
    return false;
  }
  if (options.hooks === true) {
    return true;
  }
  if (options.interactive) {
    return await confirm({
      message:
        options.message ??
        'Set up pre-commit hooks to run formatting, linting, and type checking with auto-fixes?',
      initialValue: true,
    });
  }
  return true; // non-interactive default
}

export async function promptGitInit(options: {
  git?: boolean;
  interactive: boolean;
}): Promise<boolean> {
  if (options.git === false) {
    return false;
  }
  if (options.git === true) {
    return true;
  }
  if (options.interactive) {
    return await confirm({
      message: 'Initialize a git repository?',
      initialValue: true,
    });
  }
  return false; // non-interactive default
}

// Git initialization only applies to a brand-new standalone project or
// monorepo. A package added to an existing monorepo shares that monorepo's
// repository, so git setup (and its prompt) is skipped.
export async function resolveGitInit(
  options: { git?: boolean; interactive: boolean },
  isMonorepo: boolean,
): Promise<boolean> {
  if (isMonorepo) {
    return false;
  }
  return promptGitInit(options);
}

export function defaultInteractive() {
  // If CI environment, use non-interactive mode by default
  return !process.env.CI && process.stdin.isTTY;
}

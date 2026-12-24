import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import { satisfies } from 'verkit';

import type { DownloadPackageManagerResult } from '../../binding/index.js';
import {
  effectivePackageManagerVersion,
  systemPackageManager,
  yarnMayDelegate,
} from '../../binding/index.js';
import type { WorkspaceInfoOptional } from '../types/index.ts';
import { PackageManager } from '../types/index.ts';
import { cancelAndExit } from '../utils/cli-prompts.ts';
import { hasPackageManagerDeclaration, readNearestPackageJson } from '../utils/package.ts';
import { downloadPackageManager, upgradeYarn } from '../utils/prompts.ts';
import { detectWorkspace } from '../utils/workspace.ts';

/**
 * Download the package manager that `vp install` starts in the project, and
 * return it with the version that runs there. `yarnPath` can select a release
 * that rejects the settings of a newer launcher.
 */
async function downloadProjectPackageManager(
  workspace: WorkspaceInfoOptional,
  packageManager: PackageManager,
  interactive: boolean,
): Promise<DownloadPackageManagerResult> {
  const download = await downloadPackageManager(
    packageManager,
    workspace.packageManagerVersion,
    interactive,
    true,
    workspace.rootDir,
    // The install looks for the download that this hash pins.
    workspace.packageManagerHash,
  );
  return {
    ...download,
    version: await effectivePackageManagerVersion(download, workspace.rootDir),
  };
}

/**
 * If `yarnPath` can select the Yarn release of the project, return the workspace
 * with the version of that release. The checks before the download, such as the
 * Plug'n'Play check, read this version. Other projects need no download here.
 *
 * This needs a Yarn launcher, so do not call it for a project that is up to date.
 */
export async function withYarnPathVersion(
  workspace: WorkspaceInfoOptional,
  interactive: boolean,
): Promise<WorkspaceInfoOptional> {
  if (
    workspace.downloadPackageManager ||
    workspace.packageManager !== PackageManager.yarn ||
    !yarnMayDelegate(workspace.rootDir)
  ) {
    return workspace;
  }
  const download = await downloadProjectPackageManager(workspace, PackageManager.yarn, interactive);
  return {
    ...workspace,
    packageManagerVersion: download.version,
    downloadPackageManager: download,
  };
}

/**
 * If the project declares no version of its package manager, return the workspace
 * with the version of the system one that the install uses. The install uses it
 * also if the lockfile, `VP_PACKAGE_MANAGER`, or `vp env default` selects another
 * version. Without a system one, the detected version stays.
 *
 * This downloads nothing, so an up-to-date project passes without a package manager.
 * If Corepack must download the system one first, its version is unknown.
 */
export async function withSystemPackageManagerVersion(
  workspace: WorkspaceInfoOptional,
): Promise<WorkspaceInfoOptional> {
  if (
    !workspace.packageManager ||
    workspace.downloadPackageManager ||
    // The system package manager itself follows or rejects a declared version.
    (workspace.packageManagerVersion !== 'default' &&
      hasPackageManagerDeclaration(readNearestPackageJson(workspace.rootDir)))
  ) {
    return workspace;
  }
  const system = await systemPackageManager(workspace.packageManager, workspace.rootDir);
  if (!system) {
    return workspace;
  }
  return system.version
    ? { ...workspace, packageManagerVersion: system.version, packageManagerHash: undefined }
    : { ...workspace, hasUnknownPackageManagerVersion: true };
}

/**
 * Whether `yarn set version` can upgrade the Yarn of the project. It writes only
 * the `packageManager` field. That is a new pin in a project without one, and it
 * contradicts `devEngines.packageManager`.
 */
function canUpgradeYarn(rootDir: string): boolean {
  const pkg = readNearestPackageJson(rootDir);
  return (
    hasPackageManagerDeclaration(pkg) &&
    !hasPackageManagerDeclaration({ devEngines: pkg?.devEngines })
  );
}

export async function downloadSupportedPackageManager(options: {
  workspace: WorkspaceInfoOptional;
  packageManager: PackageManager;
  interactive: boolean;
  updateMigrationProgress: (message: string) => void;
  failMigrationProgress: (message: string) => void;
}): Promise<DownloadPackageManagerResult> {
  const { workspace, packageManager, interactive, updateMigrationProgress, failMigrationProgress } =
    options;

  updateMigrationProgress('Preparing migration');
  const downloadResult =
    workspace.downloadPackageManager ??
    (await downloadProjectPackageManager(workspace, packageManager, interactive));

  if (
    packageManager === PackageManager.yarn &&
    satisfies(downloadResult.version, '>=4.0.0 <4.10.0') &&
    canUpgradeYarn(workspace.rootDir)
  ) {
    updateMigrationProgress('Upgrading Yarn');
    if (await upgradeYarn(workspace.rootDir, downloadResult.binPaths.yarn, interactive, true)) {
      // The upgrade wrote another declaration and `yarnPath`. The install follows them.
      const { packageManagerVersion, packageManagerHash } = await detectWorkspace(
        workspace.rootDir,
      );
      return await downloadProjectPackageManager(
        { ...workspace, packageManagerVersion, packageManagerHash },
        packageManager,
        interactive,
      );
    }
  } else if (
    packageManager === PackageManager.pnpm &&
    satisfies(downloadResult.version, '< 9.5.0')
  ) {
    failMigrationProgress('Migration failed');
    promptLog.error(
      `✘ pnpm@${downloadResult.version} is not supported by auto migration, please upgrade pnpm to >=9.5.0 first`,
    );
    cancelAndExit('Vite+ cannot automatically migrate this project yet.', 1);
  } else if (
    packageManager === PackageManager.npm &&
    satisfies(downloadResult.version, '< 8.3.0')
  ) {
    failMigrationProgress('Migration failed');
    promptLog.error(
      `✘ npm@${downloadResult.version} is not supported by auto migration, please upgrade npm to >=8.3.0 first`,
    );
    cancelAndExit('Vite+ cannot automatically migrate this project yet.', 1);
  }

  return downloadResult;
}

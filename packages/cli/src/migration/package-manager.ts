import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import { satisfies } from 'verkit';

import type { DownloadPackageManagerResult } from '../../binding/index.js';
import { effectivePackageManagerVersion, yarnMayDelegate } from '../../binding/index.js';
import type { WorkspaceInfoOptional } from '../types/index.ts';
import { PackageManager } from '../types/index.ts';
import { cancelAndExit } from '../utils/cli-prompts.ts';
import { hasPackageManagerDeclaration, readNearestPackageJson } from '../utils/package.ts';
import { downloadPackageManager, upgradeYarn } from '../utils/prompts.ts';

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
 */
export async function withYarnPathVersion(
  workspace: WorkspaceInfoOptional,
  interactive: boolean,
): Promise<WorkspaceInfoOptional> {
  if (workspace.packageManager !== PackageManager.yarn || !yarnMayDelegate(workspace.rootDir)) {
    return workspace;
  }
  const download = await downloadProjectPackageManager(workspace, PackageManager.yarn, interactive);
  return {
    ...workspace,
    packageManagerVersion: download.version,
    downloadPackageManager: download,
  };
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
    // `yarn set version` also writes a `packageManager` field. Migration adds no
    // pin to a project without one, so the project keeps its Yarn release.
    hasPackageManagerDeclaration(readNearestPackageJson(workspace.rootDir))
  ) {
    updateMigrationProgress('Upgrading Yarn');
    await upgradeYarn(workspace.rootDir, interactive, true);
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

import type { DownloadPackageManagerResult } from '../../binding/index.js';
import type { PackageManager } from './package.ts';

export interface WorkspacePackage {
  name: string;
  // The path of the package relative to the workspace root
  path: string;
  description?: string;
  version?: string;
}

export interface WorkspaceInfo {
  rootDir: string;
  isMonorepo: boolean;
  // The scope of the monorepo, e.g. @my
  // This is used to determine the scope of the generated package
  // For example, if the monorepo scope is @my, then the generated package will be @my/my-package
  monorepoScope: string;
  // The patterns of the workspace packages
  // For example, ["apps/*", "packages/*", "services/*", "tools/*"]
  workspacePatterns: Array<string>;
  // The parent directories of the generated package
  // For example, ["apps", "packages", "services", "tools"]
  parentDirs: Array<string>;
  packageManager: PackageManager;
  packageManagerVersion: string;
  // The hash that pins the package manager in the `packageManager` field
  packageManagerHash?: string;
  // The version to pin in a new project, if it is not `packageManagerVersion`:
  // the Yarn that starts the release in `yarnPath`
  packageManagerPinVersion?: string;
  downloadPackageManager: DownloadPackageManagerResult;
  // The `VP_PACKAGE_MANAGER` override pinned to the downloaded version, keeping any integrity hash
  packageManagerOverride?: string;
  packages: Array<WorkspacePackage>;
}

export interface WorkspaceInfoOptional extends Omit<
  WorkspaceInfo,
  'packageManager' | 'downloadPackageManager'
> {
  packageManager?: PackageManager;
  // Set when a step already downloaded the package manager to find its version
  downloadPackageManager?: DownloadPackageManagerResult;
  // Set when a system package manager runs the install, but its version is unknown
  // without a download. `packageManagerVersion` stays the detected version.
  hasUnknownPackageManagerVersion?: boolean;
}

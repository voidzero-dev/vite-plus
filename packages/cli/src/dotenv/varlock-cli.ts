// How the `vp dotenv` commands run the varlock of the project, and how they add
// it. This is not in `varlock.ts`: the workspace detection needs the NAPI
// binding, which the config graph of `defineConfig` must not load.

import os from 'node:os';
import path from 'node:path';

import { globSync } from 'tinyglobby';

import type { PackageManagerOverride } from '../../binding/index.js';
import { getPackageManagerOverride } from '../../binding/index.js';
import { isPackageManager } from '../types/package.ts';
import type { RunInteractiveCommandOptions } from '../utils/command.ts';
import { VITE_CONFIG_FILES } from '../utils/constants.ts';
import { findGitRoot } from '../utils/git.ts';
import { warnMsg } from '../utils/terminal.ts';
import {
  detectWorkspace,
  findPackageJsonFilesFromPatterns,
  hasMemberPackages,
} from '../utils/workspace.ts';
import type { AddWorkspace, VarlockPackage } from './varlock.ts';
import {
  addVarlockArgs,
  addVarlockCommand,
  packageDirectory,
  varlockVersionWarning,
} from './varlock.ts';

/** The workspace of `cwd`, with the package manager that `vp add` runs there. */
async function addWorkspace(cwd: string): Promise<AddWorkspace | undefined> {
  const workspace = await detectWorkspace(cwd).catch(() => undefined);
  let override: PackageManagerOverride | null = null;
  try {
    override = getPackageManagerOverride();
  } catch {
    // `vp add` reports the invalid value of `VP_PACKAGE_MANAGER`. The detection can
    // fail for it too, when `package.json` does not name the package manager.
  }
  return workspace && isPackageManager(override?.name)
    ? { ...workspace, packageManager: override.name, packageManagerVersion: override.version }
    : workspace;
}

/**
 * The arguments of the `vp` command that adds varlock to the package of `cwd`.
 * pnpm and Yarn 1 need `-w` at the root of a workspace.
 */
export async function installArgs(cwd: string): Promise<Array<string>> {
  return addVarlockArgs(cwd, await addWorkspace(cwd));
}

/** The command that adds varlock to the package of `cwd`, for messages. */
export async function installCommand(cwd: string): Promise<string> {
  return addVarlockCommand(cwd, await addWorkspace(cwd));
}

/** Whether Bun is the package manager of the project in `cwd`, and so runs its scripts. */
export async function usesBun(cwd: string): Promise<boolean> {
  const workspace = await detectWorkspace(cwd).catch(() => undefined);
  return workspace?.packageManager === 'bun';
}

/** Whether `directory` is the root of a workspace with packages. */
export async function isWorkspaceRoot(directory: string): Promise<boolean> {
  const workspace = await detectWorkspace(directory).catch(() => undefined);
  return (
    workspace !== undefined &&
    hasMemberPackages(workspace) &&
    path.resolve(workspace.rootDir) === path.resolve(directory)
  );
}

/** The directories with a Vite config below `directory`, at most two levels. */
function directoriesWithConfig(directory: string): Array<string> {
  const patterns = VITE_CONFIG_FILES.flatMap((name) => [`*/${name}`, `*/*/${name}`]);
  const files = globSync(patterns, {
    absolute: true,
    cwd: directory,
    ignore: ['**/node_modules/**'],
    expandDirectories: false,
  });
  return files.map(directoryOf);
}

/** The directory of `file`, a result of a glob, which has `/` between the names on Windows too. */
function directoryOf(file: string): string {
  return path.resolve(path.dirname(file));
}

/**
 * The directories of the apps that can have `cwd` as their `envDir`, although their
 * `package.json` is not the nearest one: the root and the packages of the workspace, and the
 * directories there with a Vite config, such as `client` next to `server`. Without a
 * workspace, the directories below `cwd`, as for one `.env` above `frontend` and `backend`,
 * and those below its project. In a repository, also the one above `cwd` and those next to it.
 */
export async function possibleApps(cwd: string): Promise<Array<string>> {
  const workspace = await detectWorkspace(cwd).catch(() => undefined);
  if (workspace !== undefined && hasMemberPackages(workspace)) {
    const files = findPackageJsonFilesFromPatterns(workspace.workspacePatterns, workspace.rootDir);
    const root = path.resolve(workspace.rootDir);
    const packages = [root, ...files.map(directoryOf)];
    return [...new Set([...packages, ...packages.flatMap(directoriesWithConfig)])].toSorted();
  }
  const parent = path.dirname(cwd);
  const repository = findGitRoot(cwd);
  const isInRepository = repository !== null && findGitRoot(parent) === repository;
  const directories = [cwd, packageDirectory(cwd), ...(isInRepository ? [parent] : [])];
  // The home directory can have any other project.
  const searched = directories.filter((directory) => directory !== os.homedir());
  const above = searched.filter((directory) => directory !== cwd);
  return [...new Set([...above, ...searched.flatMap(directoriesWithConfig)])].toSorted();
}

/**
 * Warn when the version of `varlock` is not one that Vite+ supports. `app` names the package of
 * `cwd` when it is another one than that of the working directory.
 */
export async function warnForVersion(
  { version }: VarlockPackage,
  cwd: string,
  app?: string,
): Promise<void> {
  const addCommand = async () => await installCommand(cwd);
  const warning = await varlockVersionWarning(version, addCommand, undefined, app);
  if (warning !== undefined) {
    warnMsg(warning);
  }
}

/** The options that run the CLI of `varlock` in `cwd` with `argv`. */
export function varlockCommand(
  { cli }: VarlockPackage,
  argv: ReadonlyArray<string>,
  cwd: string,
  envs: NodeJS.ProcessEnv,
): RunInteractiveCommandOptions {
  return {
    command: process.execPath,
    args: [path.resolve(cli), ...argv],
    cwd,
    envs,
    outliveSignals: true,
  };
}

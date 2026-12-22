// How the `vp dotenv` commands run the varlock of the project, and how they add
// it. This is not in `varlock.ts`: the workspace detection needs the NAPI
// binding, which the config graph of `defineConfig` must not load.

import path from 'node:path';

import type { RunInteractiveCommandOptions } from '../utils/command.ts';
import { warnMsg } from '../utils/terminal.ts';
import { detectWorkspace, hasMemberPackages } from '../utils/workspace.ts';
import type { VarlockPackage } from './varlock.ts';
import { addVarlockArgs, addVarlockCommand, varlockVersionWarning } from './varlock.ts';

/**
 * The arguments of the `vp` command that adds varlock to the package of `cwd`.
 * pnpm and Yarn 1 need `-w` at the root of a workspace.
 */
export async function installArgs(cwd: string): Promise<Array<string>> {
  return addVarlockArgs(cwd, await detectWorkspace(cwd).catch(() => undefined));
}

/** The command that adds varlock to the package of `cwd`, for messages. */
export async function installCommand(cwd: string): Promise<string> {
  return addVarlockCommand(cwd, await detectWorkspace(cwd).catch(() => undefined));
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

/** Warn when the version of `varlock` is not one that Vite+ supports. */
export async function warnForVersion({ version }: VarlockPackage, cwd: string): Promise<void> {
  const warning = await varlockVersionWarning(version, async () => await installCommand(cwd));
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

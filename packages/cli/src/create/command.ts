import fs from 'node:fs';
import path from 'node:path';

import { runCommand as runCommandWithFspy } from '../../binding/index.js';
import type { ExecutionResult, RunCommandOptions } from '../utils/command.ts';
import type { ProjectNode } from './template-node.ts';

/** Set by `runCommandAndDetectProjectDir` and the template executors
 * that call it; plain `runCommand` / `runCommandSilently` don't. */
export interface ExecutionWithProjectDir extends ExecutionResult {
  projectDir?: string;
  /** Set by `executeRemoteTemplate` when the new project does not use the current Node.js. */
  node?: ProjectNode;
}

/** Returns `null` when the file is not accessible, so that it can exist or not. */
function lstatPackageJson(dir: string) {
  try {
    return fs.lstatSync(path.join(dir, 'package.json'), { bigint: true, throwIfNoEntry: false });
  } catch {
    return null;
  }
}

export async function runCommandAndDetectProjectDir(
  options: RunCommandOptions,
  parentDir?: string,
): Promise<ExecutionWithProjectDir> {
  const cwd = parentDir ? path.join(options.cwd, parentDir) : options.cwd;
  const existingPackages = new Map<string, fs.BigIntStats | null>();
  if (parentDir) {
    fs.mkdirSync(cwd, { recursive: true });
    // Get existing packages before running the command
    for (const entry of fs.readdirSync(cwd, { withFileTypes: true })) {
      const stats = entry.isDirectory() ? lstatPackageJson(path.join(cwd, entry.name)) : undefined;
      if (stats !== undefined) {
        existingPackages.set(entry.name, stats);
      }
    }
  }

  const result = await runCommandWithFspy({
    binName: options.command,
    args: options.args,
    envs: Object.fromEntries(
      Object.entries(options.envs).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
    cwd,
  });

  // Detect project directory from path accesses
  // Find the closest directory containing package.json relative to cwd
  const newDirs: Array<string> = [];
  const replacedDirs: Array<string> = [];
  let writesToCwd = false;

  for (const [filePath, pathAccess] of Object.entries(result.pathAccesses)) {
    // The binding returns slash-separated relative paths even on Windows.
    if (pathAccess.write && path.posix.basename(filePath) === 'package.json') {
      const dir = path.posix.dirname(filePath);

      if (dir === '.' || dir === '') {
        writesToCwd = true;
        continue;
      }
      if (dir.split('/').includes('node_modules')) {
        continue;
      }
      const before = existingPackages.get(dir);
      if (before === undefined) {
        newDirs.push(dir);
        continue;
      }
      // A template can edit an existing sibling package, which is not the project.
      // A template that replaces an existing project creates a new package.json file.
      const after = lstatPackageJson(path.join(cwd, dir));
      if (
        before &&
        after &&
        (after.ino !== before.ino || after.birthtimeNs !== before.birthtimeNs)
      ) {
        replacedDirs.push(dir);
      }
    }
  }

  // Prefer a new package over a replaced one, except when the replaced one contains it.
  const [newDir] = newDirs
    .filter((dir) => !replacedDirs.some((replaced) => dir.startsWith(`${replaced}/`)))
    .toSorted((a, b) => a.split('/').length - b.split('/').length);
  let projectDir: string | undefined = newDir ?? replacedDirs[0] ?? (writesToCwd ? '.' : undefined);

  // If parentDir is provided, join it with the project directory
  if (parentDir && projectDir) {
    projectDir = path.join(parentDir, projectDir);
  }

  return {
    exitCode: result.exitCode,
    projectDir,
  };
}

/** The name of `PATH` in a copy of `process.env`, for example `Path` on Windows. */
export function getPathKey(envs: NodeJS.ProcessEnv): string {
  return Object.keys(envs).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
}

/**
 * Add a directory to the front of PATH. A listed directory keeps its position,
 * because the directory of a system package manager can also contain a Node.js,
 * which must not replace the selected one.
 */
export function prependToPathToEnvs(extraPath: string, envs: NodeJS.ProcessEnv) {
  const delimiter = path.delimiter;
  const pathKey = getPathKey(envs);

  const current = envs[pathKey] ?? '';

  // avoid duplicate
  const parts = current.split(delimiter).filter(Boolean);
  if (!parts.includes(extraPath)) {
    envs[pathKey] = extraPath + (current ? delimiter + current : '');
  }
  return envs;
}

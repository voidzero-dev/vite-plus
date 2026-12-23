import fs from 'node:fs/promises';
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

export async function runCommandAndDetectProjectDir(
  options: RunCommandOptions,
  parentDir?: string,
): Promise<ExecutionWithProjectDir> {
  const cwd = parentDir ? path.join(options.cwd, parentDir) : options.cwd;
  const existingDirs = new Set<string>();
  if (parentDir) {
    await fs.mkdir(cwd, { recursive: true });
    // Get existing subdirectories before running the command
    const entries = await fs.readdir(cwd, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        existingDirs.add(entry.name);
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
  let projectDir: string | undefined;
  let minDepth = Infinity;

  for (const [filePath, pathAccess] of Object.entries(result.pathAccesses)) {
    // The binding returns slash-separated relative paths even on Windows.
    if (pathAccess.write && path.posix.basename(filePath) === 'package.json') {
      const dir = path.posix.dirname(filePath);

      if (dir === '.' || dir === '') {
        projectDir ??= '.';
        continue;
      }
      const segments = dir.split('/');
      if (segments.includes('node_modules') || existingDirs.has(dir)) {
        continue;
      }

      if (segments.length < minDepth) {
        minDepth = segments.length;
        projectDir = dir;
      }
    }
  }

  // If parentDir is provided, join it with the project directory
  if (parentDir && projectDir) {
    projectDir = path.join(parentDir, projectDir);
  }

  return {
    exitCode: result.exitCode,
    projectDir,
  };
}

/**
 * Add a directory to the front of PATH. A listed directory keeps its position,
 * because the directory of a system package manager can also contain a Node.js,
 * which must not replace the selected one. `moveToFront` moves it.
 */
export function prependToPathToEnvs(
  extraPath: string,
  envs: NodeJS.ProcessEnv,
  options?: { moveToFront?: boolean },
) {
  const delimiter = path.delimiter;
  const pathKey = Object.keys(envs).find((key) => key.toLowerCase() === 'path') ?? 'PATH';

  const current = envs[pathKey] ?? '';

  // avoid duplicate
  const parts = current.split(delimiter).filter(Boolean);
  if (!parts.includes(extraPath)) {
    envs[pathKey] = extraPath + (current ? delimiter + current : '');
  } else if (options?.moveToFront) {
    const others = parts.filter((part) => part !== extraPath);
    envs[pathKey] = [extraPath, ...others].join(delimiter);
  }
  return envs;
}

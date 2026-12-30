import fs from 'node:fs';
import path from 'node:path';

import { runCommand as runCommandWithFspy } from '../../binding/index.js';
import type { ExecutionResult, RunCommandOptions } from '../utils/command.ts';
import { readJsonFile } from '../utils/json.ts';
import type { ProjectNode } from './template-node.ts';

/** Set by `runCommandAndDetectProjectDir` and the template executors
 * that call it; plain `runCommand` / `runCommandSilently` don't. */
export interface ExecutionWithProjectDir extends ExecutionResult {
  projectDir?: string;
  /**
   * Existing packages that the template replaced, set when none of them is known to be the
   * project. A template can also replace a sibling package.
   */
  replacedDirs?: Array<string>;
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

/** A project that exists before a template runs. */
export interface ExistingProject {
  scripts: Record<string, string>;
  /** The top-level entries, which tell an edited project from a replaced one. */
  entries: ReadonlyMap<string, fs.BigIntStats>;
}

/** Returns `undefined` when `dir` has no valid `package.json`. */
export function readExistingProject(dir: string): ExistingProject | undefined {
  try {
    const pkg = readJsonFile(path.join(dir, 'package.json')) as {
      scripts?: Record<string, string>;
    };
    return { scripts: pkg.scripts ?? {}, entries: lstatEntries(dir) };
  } catch {
    return undefined;
  }
}

/**
 * Whether a template replaced `project` in `dir`. A template that edits the project keeps some
 * of its entries. A new `package.json` alone is no proof, because pnpm renames a new file over it.
 */
export function isProjectReplaced(dir: string, project: ExistingProject): boolean {
  const after = lstatEntries(dir);
  return ![...project.entries].some(([name, before]) => isSameFile(before, after.get(name)));
}

function lstatEntries(dir: string): Map<string, fs.BigIntStats> {
  const entries = new Map<string, fs.BigIntStats>();
  for (const name of fs.readdirSync(dir)) {
    // A template that replaces a project can keep its repository.
    const stats =
      name === '.git'
        ? undefined
        : fs.lstatSync(path.join(dir, name), { bigint: true, throwIfNoEntry: false });
    if (stats) {
      entries.set(name, stats);
    }
  }
  return entries;
}

/** An inode number can be used again, but not with the same time of creation. */
function isSameFile(before: fs.BigIntStats, after: fs.BigIntStats | undefined): boolean {
  return after?.ino === before.ino && after.birthtimeNs === before.birthtimeNs;
}

/** `requestedDir` is the first template argument, which can be the target relative to `parentDir`. */
export async function runCommandAndDetectProjectDir(
  options: RunCommandOptions,
  parentDir?: string,
  requestedDir?: string,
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
      if (before && after && !isSameFile(before, after)) {
        replacedDirs.push(dir);
      }
    }
  }

  const requestedPath = requestedDir && path.resolve(cwd, requestedDir);
  // A new package inside a replaced one, such as an example, is not the project.
  const [newDir] = newDirs
    .filter((dir) => !replacedDirs.some((replaced) => dir.startsWith(`${replaced}/`)))
    .toSorted()
    .toSorted((a, b) => a.split('/').length - b.split('/').length);
  const projectDir =
    [...newDirs, ...replacedDirs].find((dir) => path.resolve(cwd, dir) === requestedPath) ??
    newDir ??
    (writesToCwd ? '.' : undefined);

  // If parentDir is provided, join it with the project directory
  const joinParentDir = (dir: string) => (parentDir ? path.join(parentDir, dir) : dir);
  if (!projectDir && replacedDirs.length > 0) {
    // The binding returns the paths in a random order.
    return {
      exitCode: result.exitCode,
      replacedDirs: replacedDirs.map(joinParentDir).toSorted(),
    };
  }
  return {
    exitCode: result.exitCode,
    projectDir: projectDir && joinParentDir(projectDir),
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

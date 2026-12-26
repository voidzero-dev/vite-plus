import fs from 'node:fs';
import path from 'node:path';

// Get the package root directory (packages/cli)
// Works from both source (src/utils/) and bundled (dist/) locations
function findPkgRoot(): string {
  let dir = import.meta.dirname;
  while (dir !== path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  return dir;
}

export const pkgRoot = findPkgRoot();

export const templatesDir = path.join(pkgRoot, 'templates');
export const rulesDir = path.join(pkgRoot, 'rules');

/**
 * `file` without symbolic links, or its absolute path when it does not exist.
 * It has the spelling on disk, as the root of Vite does. On Windows, the user
 * can type another letter case or a short name, such as `RUNNER~1`.
 */
export function realPath(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}

/** Whether `file` is `directory`, or a path in it. */
export function isInside(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** `directory` and its parents, from the inside to the outside. */
export function getParentDirectories(directory: string): Array<string> {
  const parent = path.dirname(directory);
  return parent === directory ? [directory] : [directory, ...getParentDirectories(parent)];
}

export function isSamePath(a: string, b: string): boolean {
  try {
    // The native function also normalizes the letter case and Windows short names.
    return fs.realpathSync.native(a) === fs.realpathSync.native(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

export function displayRelative(to: string, from = process.cwd()): string {
  return path.relative(from, to).replaceAll('\\', '/');
}

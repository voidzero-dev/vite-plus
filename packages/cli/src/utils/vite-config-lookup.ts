import fs from 'node:fs';
import path from 'node:path';

import { VITE_CONFIG_FILES } from './constants.ts';

/** Find the first Vite config directly in `dir`, without walking up. */
export function findViteConfig(dir: string): string | undefined {
  const filename = VITE_CONFIG_FILES.find((f) => fs.existsSync(path.join(dir, f)));
  return filename ? path.join(dir, filename) : undefined;
}

/**
 * Find a vite config file by walking up from `startDir` to `stopDir`.
 * Returns the absolute path of the first config file found, or undefined.
 * `vp pack` and `vp migrate` share this lookup, so it stays free of Vite imports.
 */
export function findViteConfigUp(startDir: string, stopDir: string): string | undefined {
  let dir = path.resolve(startDir);
  const stop = path.resolve(stopDir);
  // Callers may start above `stopDir`, e.g. at the parent of a workspace root.
  const relative = path.relative(stop, dir);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return undefined;
  }

  while (true) {
    const configFile = findViteConfig(dir);
    if (configFile) {
      return configFile;
    }
    const parent = path.dirname(dir);
    if (dir === stop || parent === dir) {
      break;
    }
    dir = parent;
  }
  return undefined;
}

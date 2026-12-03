import fs from 'node:fs';
import path from 'node:path';

import { editJsonFile } from '../utils/json.ts';

/**
 * Add `varlock` at the version that Vite+ bundles to `dependencies`, before
 * `varlock init` runs. Without it, `varlock init` runs `<package manager> add
 * varlock`, which installs the latest release with a range. Returns the
 * original `package.json` text, so the caller can restore it, or `undefined`
 * when nothing changed.
 */
export function preseedVarlockDependency(projectDir: string, version: string): string | undefined {
  const file = path.join(projectDir, 'package.json');
  if (!fs.existsSync(file)) {
    return undefined;
  }
  const original = fs.readFileSync(file, 'utf8');
  let changed = false;
  editJsonFile<{ dependencies?: Record<string, string> }>(file, (manifest) => {
    if (manifest.dependencies?.varlock) {
      return undefined;
    }
    // Package managers keep `dependencies` sorted when they add one.
    const entries = Object.entries({ ...manifest.dependencies, varlock: version });
    manifest.dependencies = Object.fromEntries(entries.toSorted(([a], [b]) => (a < b ? -1 : 1)));
    changed = true;
    return manifest;
  });
  return changed ? original : undefined;
}

/**
 * Whether `vite-plus` is installed for `projectDir`, the way varlock resolves
 * `@plugin(vite-plus)`: in `node_modules` of the directory or a parent.
 */
export function hasVitePlusInstalled(projectDir: string): boolean {
  let dir = path.resolve(projectDir);
  while (true) {
    if (fs.existsSync(path.join(dir, 'node_modules', 'vite-plus', 'package.json'))) {
      return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return false;
    }
    dir = parent;
  }
}

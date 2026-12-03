import path from 'node:path';

import { editJsonFile } from '../utils/json.ts';

/**
 * Pin the `varlock` dependency to the version that Vite+ bundles. `varlock
 * init` runs `<package manager> add varlock`, which saves the latest release
 * with a range, so the project could resolve a second copy. Returns whether
 * `package.json` changed.
 */
export function pinVarlockDependency(projectDir: string, version: string): boolean {
  let changed = false;
  editJsonFile<{ dependencies?: Record<string, string> }>(
    path.join(projectDir, 'package.json'),
    (manifest) => {
      const current = manifest.dependencies?.varlock;
      if (!current || current === version) {
        return undefined;
      }
      manifest.dependencies = { ...manifest.dependencies, varlock: version };
      changed = true;
      return manifest;
    },
  );
  return changed;
}

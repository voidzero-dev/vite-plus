import path from 'node:path';

import { findMonorepoRoot } from '../../binding/index.js';
import { loadUserConfig } from '../load-user-config.ts';
import type { StagedConfig } from '../staged-config.ts';
import { configNodeEnv } from '../utils/config-node-env.ts';

export async function resolveStagedConfig(cwd: string): Promise<StagedConfig | undefined> {
  // The config function and its tasks inherit the same environment as before.
  process.env.NODE_ENV = configNodeEnv();
  const result = await loadUserConfig({ cwd, fields: ['staged'] });
  return result?.config.staged;
}

/**
 * Find the nearest config that defines `staged`, from `cwd` up to the monorepo root,
 * so a package without its own rules uses the root rules, as a Git hook would.
 */
export async function findStagedConfig(
  cwd: string,
): Promise<{ config: StagedConfig; dir: string } | undefined> {
  const start = path.resolve(cwd);
  const root = findMonorepoRoot(start) ?? start;
  for (let dir = start; ; dir = path.dirname(dir)) {
    const config = await resolveStagedConfig(dir);
    if (config) {
      return { config, dir };
    }
    if (dir === root || path.dirname(dir) === dir) {
      return undefined;
    }
  }
}

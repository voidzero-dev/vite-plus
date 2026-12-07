import path from 'node:path';

import { findMonorepoRoot } from '../binding/index.js';
import type { LoadUserConfigResult } from './load-user-config.ts';
import { loadUserConfig } from './load-user-config.ts';
import { configNodeEnv } from './utils/config-node-env.ts';
import { findViteConfig, findViteConfigUp } from './utils/vite-config-lookup.ts';

function findSharedConfig(cwd: string): string | undefined {
  const root = findMonorepoRoot(cwd);
  return root ? findViteConfigUp(path.dirname(cwd), root) : undefined;
}

/** Prefer the package's config. A shared config still builds from the package cwd. */
export async function resolvePackConfig(
  cwd: string,
): Promise<LoadUserConfigResult<'pack'> | undefined> {
  process.env.NODE_ENV = configNodeEnv();
  const configFile = findViteConfig(cwd) ?? findSharedConfig(cwd);
  return configFile ? loadUserConfig({ cwd, configFile, fields: ['pack'] }) : undefined;
}

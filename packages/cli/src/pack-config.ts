import path from 'node:path';

import { findMonorepoRoot } from '../binding/index.js';
import { loadUserConfig } from './load-user-config.ts';
import { configNodeEnv } from './utils/config-node-env.ts';
import { findViteConfig, findViteConfigUp } from './utils/vite-config-lookup.ts';

/** Prefer the package's config. A shared config still builds from the package cwd. */
export async function resolvePackConfig(cwd: string) {
  process.env.NODE_ENV = configNodeEnv();
  let configFile = findViteConfig(cwd);
  if (!configFile) {
    const workspaceRoot = findMonorepoRoot(cwd);
    if (workspaceRoot) {
      configFile = findViteConfigUp(path.dirname(cwd), workspaceRoot);
    }
  }
  return configFile ? loadUserConfig({ cwd, configFile, fields: ['pack'] }) : undefined;
}

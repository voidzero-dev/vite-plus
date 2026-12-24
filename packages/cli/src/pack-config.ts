import path from 'node:path';

import type { InlineConfig, UserConfigFnContext } from 'vite/pack';
import { toArray } from 'vite/pack/internal';

import { findMonorepoRoot } from '../binding/index.js';
import type { UserConfig } from './index.ts';
import type { LoadUserConfigResult } from './load-user-config.ts';
import { loadUserConfig } from './load-user-config.ts';
import type { PackUserConfig } from './pack.ts';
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

/**
 * Call a `pack` block that is a config function, as tsdown calls one exported
 * from a config file. Other blocks are returned as they are.
 */
export async function resolvePackFunction(
  pack: UserConfig['pack'],
  flags: InlineConfig,
  context: UserConfigFnContext,
): Promise<PackUserConfig | Array<PackUserConfig> | undefined> {
  if (typeof pack !== 'function') {
    return pack;
  }
  const configs = toArray(await pack(flags, context));
  return configs.length > 0 ? configs : [{}];
}

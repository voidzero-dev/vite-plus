import path from 'node:path';

import { findMonorepoRoot } from '../binding/index.js';
import { withConfigMetadataResolution } from './config-metadata.ts';
import { configNodeEnv } from './utils/config-node-env.ts';
import { findViteConfig, findViteConfigUp } from './utils/vite-config-lookup.ts';

export { findViteConfig, findViteConfigUp };

export function hasViteConfig(dir: string): boolean {
  return findViteConfig(dir) !== undefined;
}

export interface ResolveViteConfigOptions {
  traverseUp?: boolean;
}

/**
 * Resolve vite.config.ts and return the config object.
 */
export async function resolveViteConfig(cwd: string, options?: ResolveViteConfigOptions) {
  const { resolveConfig } = await import('./index.js');

  // Full resolution keeps Vite hooks and dependency tracking for consumers
  // such as pack. Skip factories explicitly wrapped in lazyPlugins.
  return withConfigMetadataResolution(async () => {
    if (options?.traverseUp && !hasViteConfig(cwd)) {
      const workspaceRoot = findMonorepoRoot(cwd);
      if (workspaceRoot) {
        const configFile = findViteConfigUp(path.dirname(cwd), workspaceRoot);
        if (configFile) {
          return resolveConfig({ root: cwd, configFile }, 'build');
        }
      }
    }

    return resolveConfig({ root: cwd }, 'build');
  });
}

/** Read only the fields used by the Rust check command, before plugin hooks. */
export async function resolveCheckConfig(err: null | Error, cwd: string) {
  if (err) {
    throw err;
  }
  process.env.NODE_ENV = configNodeEnv();
  const { loadConfigMetadata } = await import('./load-config-metadata.ts');
  const result = await loadConfigMetadata({ cwd, fields: ['check', 'lint', 'fmt'] });
  return JSON.stringify({ configFile: result?.path, ...result?.config });
}

export async function resolveUniversalViteConfig(err: null | Error, viteConfigCwd: string) {
  if (err) {
    throw err;
  }
  try {
    const config = await resolveViteConfig(viteConfigCwd);

    return JSON.stringify({
      configFile: config.configFile,
      lint: config.lint,
      fmt: config.fmt,
      check: config.check,
      run: config.run,
      staged: config.staged,
    });
  } catch (error) {
    console.error('[Vite+] resolve universal vite config error:', error);
    throw error;
  }
}

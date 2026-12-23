import type { ResolvedConfig, UserConfig } from 'vite';

import { withConfigMetadataResolution } from './config-metadata.ts';
import { configNodeEnv } from './utils/config-node-env.ts';
import { configLoadError } from './utils/error.ts';
import { findViteConfig, findViteConfigUp } from './utils/vite-config-lookup.ts';

export { findViteConfig, findViteConfigUp };

export function hasViteConfig(dir: string): boolean {
  return findViteConfig(dir) !== undefined;
}

/** Resolve the full config for consumers of Vite plugin hooks. */
export async function resolveViteConfig(cwd: string): Promise<ResolvedConfig> {
  const { resolveConfig } = await import('./index.js');
  return withConfigMetadataResolution(() => resolveConfig({ root: cwd }, 'build'));
}

/** JavaScript fallback when the Rust CLI cannot read the requested settings directly. */
export async function resolveConfigFields(command: 'check' | 'run', cwd: string, noFmt = false) {
  process.env.NODE_ENV = configNodeEnv();
  const { loadUserConfig } = await import('./load-user-config.ts');
  // Rust already tried the same field extractor.
  const options = { cwd, skipStaticExtraction: true };
  if (command === 'run') {
    return loadUserConfig({ ...options, fields: ['run'] });
  }

  const result = await loadUserConfig(options);
  if (!result) {
    return undefined;
  }
  try {
    return { ...result, config: selectCheckFields(result.config, noFmt) };
  } catch (error) {
    throw configLoadError(result.path, error);
  }
}

function selectCheckFields(source: UserConfig, noFmt: boolean) {
  const config: Pick<UserConfig, 'check' | 'lint' | 'fmt'> = {};
  if (Object.hasOwn(source, 'check')) {
    // Read flag getters once so field selection and the JSON sent to Rust agree.
    const check = source.check;
    config.check = check && { ...check };
  }
  if (Object.hasOwn(source, 'lint')) {
    config.lint = source.lint;
  }
  if (!noFmt && config.check?.fmt !== false && Object.hasOwn(source, 'fmt')) {
    config.fmt = source.fmt;
  }
  return config;
}

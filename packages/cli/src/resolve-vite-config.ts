import type { ResolvedConfig } from 'vite';

import { withConfigMetadataResolution } from './config-metadata.ts';
import { configNodeEnv } from './utils/config-node-env.ts';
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

const configFields = {
  check: ['check', 'lint', 'fmt'],
  run: ['run'],
} as const;

/** JavaScript fallback when the Rust CLI cannot read the requested settings directly. */
export async function resolveConfigFields(
  command: keyof typeof configFields,
  cwd: string,
): Promise<string> {
  process.env.NODE_ENV = configNodeEnv();
  const { loadUserConfig } = await import('./load-user-config.ts');
  // Rust calls this only after its own static read, which accepts every literal config this one does.
  const result = await loadUserConfig({
    cwd,
    fields: configFields[command],
    skipStaticExtraction: true,
  });
  return JSON.stringify({ configFile: result?.path, ...result?.config });
}

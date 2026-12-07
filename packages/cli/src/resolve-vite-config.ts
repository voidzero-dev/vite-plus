import { withConfigMetadataResolution } from './config-metadata.ts';
import { configNodeEnv } from './utils/config-node-env.ts';
import { findViteConfig, findViteConfigUp } from './utils/vite-config-lookup.ts';

export { findViteConfig, findViteConfigUp };

export function hasViteConfig(dir: string): boolean {
  return findViteConfig(dir) !== undefined;
}

/** Resolve the full config for consumers of Vite plugin hooks. */
export async function resolveViteConfig(cwd: string) {
  const { resolveConfig } = await import('./index.js');
  return withConfigMetadataResolution(() => resolveConfig({ root: cwd }, 'build'));
}

/** JavaScript fallback when the Rust CLI cannot read the requested settings directly. */
async function resolveConfigFields(
  err: null | Error,
  cwd: string,
  fields: Array<'check' | 'lint' | 'fmt' | 'run'>,
) {
  if (err) {
    throw err;
  }
  process.env.NODE_ENV = configNodeEnv();
  const { loadUserConfig } = await import('./load-user-config.ts');
  const result = await loadUserConfig({ cwd, fields });
  return JSON.stringify({ configFile: result?.path, ...result?.config });
}

export function resolveCheckConfig(err: null | Error, cwd: string) {
  return resolveConfigFields(err, cwd, ['check', 'lint', 'fmt']);
}

export function resolveRunConfig(err: null | Error, cwd: string) {
  return resolveConfigFields(err, cwd, ['run']);
}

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

/** Read only the fields used by the Rust check command, before plugin hooks. */
export async function resolveCheckConfig(err: null | Error, cwd: string) {
  if (err) {
    throw err;
  }
  process.env.NODE_ENV = configNodeEnv();
  const { loadUserConfig } = await import('./load-user-config.ts');
  const result = await loadUserConfig({ cwd, fields: ['check', 'lint', 'fmt'] });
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

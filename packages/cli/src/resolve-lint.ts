/**
 * Oxlint tool resolver for the vite-plus CLI.
 *
 * This module exports a function that resolves the oxlint binary path
 * using Node.js module resolution. The resolved path is passed back
 * to the Rust core, which then executes oxlint for code linting.
 *
 * Used for: `vite-plus lint` command
 *
 * Oxlint is a fast JavaScript/TypeScript linter written in Rust that
 * provides ESLint-compatible linting with significantly better performance.
 */

import { dirname, join } from 'node:path';

import {
  CONFIG_METADATA_ENV,
  DEFAULT_ENVS,
  resolveBundled,
  resolveOxcBin,
} from './utils/constants.ts';
import { resolveLintBackendExecutable } from './utils/lint-backend-path.ts';

export { resolveWindowsLintBackendExecutable } from './utils/lint-backend-path.ts';

/**
 * Resolves the oxlint binary path and environment variables.
 *
 * @returns Promise containing:
 *   - binPath: Absolute path to the oxlint binary
 *   - envs: Environment variables to set when executing oxlint
 *
 * The environment variables provide runtime context to oxlint,
 * including Node.js version information and package manager details.
 */
export async function lint(): Promise<{
  binPath: string;
  envs: Record<string, string>;
}> {
  const binPath = resolveOxcBin('oxlint');
  const tsrsLintPath = resolveLintBackendExecutable(
    join(dirname(resolveBundled('tsrs/package.json')), 'bin', 'tsrs-lint'),
    import.meta.url,
  );
  return {
    binPath,
    // TODO: provide envs inference API
    envs: {
      ...DEFAULT_ENVS,
      // Oxlint uses this variable to find the type-aware backend, including tsrs-lint.
      OXLINT_TSGOLINT_PATH: tsrsLintPath,
      // oxlint loads vite.config.ts only to read the `lint` block, so skip the
      // user's Vite plugin factory (lazyPlugins) while it evaluates the config.
      [CONFIG_METADATA_ENV]: '1',
    },
  };
}

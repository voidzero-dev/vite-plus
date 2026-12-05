import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import type { JsCommandContext, JsCommandResolvedResult } from '../binding/index.js';
import { resolveCore } from './resolve-core.ts';
import { DEFAULT_ENVS } from './utils/constants.ts';

const PACK_BIN = 'pack-bin.js';

/**
 * Returns the pack entry of the `vite-plus` installation that resolves from
 * `cwd`, or else the entry of this installation in `cliDistDir`.
 *
 * A direct `vp pack` runs the `vite-plus` that resolves from its working
 * directory. `vp run` resolves a task's `vp pack` in its own process, which can
 * belong to another installation: pnpm installs one `vite-plus` instance for
 * each set of peer versions, so a workspace package that declares its own
 * `typescript` gets its own instance. The declaration plugin in core loads
 * the `typescript` and other peers of its own instance, so the build must
 * start from the package's instance to use the package's compiler.
 */
export function resolvePackBin(cwd: string, cliDistDir: string = import.meta.dirname): string {
  const cliBin = join(cliDistDir, PACK_BIN);
  let projectDistDir: string;
  try {
    const manifest = createRequire(join(cwd, 'package.json')).resolve('vite-plus/package.json');
    projectDistDir = join(realpathSync(dirname(manifest)), 'dist');
  } catch {
    // The project resolves no `vite-plus`, as when only the global CLI is installed.
    return cliBin;
  }
  const projectBin = join(projectDistDir, PACK_BIN);
  if (projectDistDir === realpathSync(cliDistDir) || !existsSync(projectBin)) {
    return cliBin;
  }
  return projectBin;
}

/** Validate the target project's core alias before starting the selected pack entry. */
export async function pack(
  err: Error | null,
  { cwd }: JsCommandContext,
): Promise<JsCommandResolvedResult> {
  if (err) {
    throw err;
  }
  const binPath = resolvePackBin(cwd);
  // Validate the core of the installation that runs the build.
  resolveCore('/pack', cwd, binPath);
  return {
    binPath,
    envs: { ...DEFAULT_ENVS },
  };
}

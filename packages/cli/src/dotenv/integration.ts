// The environment that `@varlock/vite-integration` needs while it loads.

import fs from 'node:fs';
import path from 'node:path';

import { pkgRoot } from '../utils/path.ts';

/**
 * The bin directory that the package manager links for the dependencies of
 * `packageRoot`. pnpm creates it inside the package; hoisting installs (npm,
 * Bun) put the bin in the project's `node_modules/.bin` instead.
 */
export function findDependencyBinDir(
  packageRoot: string,
  bin: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const dir = path.join(packageRoot, 'node_modules', '.bin');
  return fs.existsSync(path.join(dir, platform === 'win32' ? `${bin}.cmd` : bin)) ? dir : undefined;
}

function pathKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
}

export function prependPathEntry(
  env: NodeJS.ProcessEnv,
  dir: string,
  delimiter: string = path.delimiter,
): void {
  const key = pathKey(env);
  const entries = (env[key] ?? '').split(delimiter).filter(Boolean);
  if (!entries.includes(dir)) {
    env[key] = [dir, ...entries].join(delimiter);
  }
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

/**
 * Change `process.env` for the import of the varlock Vite integration, and
 * return a function that undoes the changes. The integration loads the schema
 * when it is imported, copies `process.env` at that time, and passes that copy
 * to every varlock CLI call. Undo the changes right after the import, so that
 * they do not reach other child processes:
 *
 * - varlock telemetry is off unless the user set it.
 * - The integration runs the varlock CLI that it finds in `node_modules/.bin`
 *   above the project root, then on PATH. Under pnpm, a dependency of
 *   vite-plus has no link there, so vite-plus's own bin directory goes first
 *   on PATH.
 *
 * The varlock runtime also copies `process.env` when `varlock/env` first
 * loads, and writes that copy back on every later reload (a dev restart, or a
 * Vite root that differs from the working directory). Load `varlock/env`
 * before this call, so that the copy holds the user's own PATH, not the
 * changed one. The copy lives on `globalThis`, so the first load wins for
 * every copy of the module.
 */
export function setVarlockIntegrationEnv(): () => void {
  const key = pathKey(process.env);
  const savedPath = process.env[key];
  const savedTelemetry = process.env.VARLOCK_TELEMETRY_DISABLED;
  process.env.VARLOCK_TELEMETRY_DISABLED ??= '1';
  const binDir = findDependencyBinDir(pkgRoot, 'varlock');
  if (binDir) {
    prependPathEntry(process.env, binDir);
  }
  return () => {
    restoreEnv(key, savedPath);
    restoreEnv('VARLOCK_TELEMETRY_DISABLED', savedTelemetry);
  };
}

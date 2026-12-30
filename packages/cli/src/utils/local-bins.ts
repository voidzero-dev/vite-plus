// The `node_modules/.bin` directories of a project, for commands that run a
// program by name: `vpx` and `vp dotenv exec`. No import of the CLI bundle or
// the native binding: `vpx-bin.ts` loads this module.

import { statSync } from 'node:fs';
import path from 'node:path';

/** Every `node_modules/.bin` path from `cwd` up to the root, nearest first, whether or not it exists. */
export function nodeModulesBinPaths(cwd: string): Array<string> {
  const paths: Array<string> = [];
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    paths.push(path.join(dir, 'node_modules', '.bin'));
    if (path.dirname(dir) === dir) {
      return paths;
    }
  }
}

function isAccessibleDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    // Missing, or a parent directory that this process must not read.
    return false;
  }
}

/** `env` with every existing `node_modules/.bin` from `cwd` up first on PATH, nearest first, like the global CLI. */
export function prependLocalBins(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  const entries = (env[key] ?? '').split(path.delimiter).filter(Boolean);
  const bins = nodeModulesBinPaths(cwd).filter(isAccessibleDirectory);
  // On Windows, an entry can have `/` separators.
  const others = entries.filter((entry) => !bins.includes(entry.replaceAll('/', path.sep)));
  env[key] = [...bins, ...others].join(path.delimiter);
  return env;
}

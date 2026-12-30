import { getCompileCacheDir } from 'node:module';
import path from 'node:path';

import { ignoreInput, ignoreOutput } from '@voidzero-dev/vite-task-client';

import { useCompileCache as enableCompileCache } from '../../../oxc-node/packages/cli/src/compile-cache.ts';

/**
 * Keeps the code that V8 compiled for the files of `script`, an absolute path, so its next start
 * does not compile them again. This is the cache of `oxnode`, with the same folder,
 * `node_modules/.cache/oxc-node`, and the same rules: off in CI, for coverage, with
 * `NODE_DISABLE_COMPILE_CACHE`, and when the user has a `NODE_COMPILE_CACHE`.
 */
export function enableScriptCompileCache(script: string): void {
  const inherited = getCompileCacheDir();
  enableCompileCache(script);
  const dir = getCompileCacheDir();
  if (dir === undefined || dir === inherited) {
    return;
  }
  // `dir` is `<folder>/<month>/<Node.js version>`. Its files do not change what the script does.
  // Without this, a cached `vp run` task would run again when they are gone.
  const folder = path.dirname(path.dirname(dir));
  ignoreInput(folder);
  ignoreOutput(folder);
}

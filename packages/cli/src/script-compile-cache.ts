import { getCompileCacheDir } from 'node:module';
import path from 'node:path';

import { ignoreInput, ignoreOutput } from '@voidzero-dev/vite-task-client';

import { useCompileCache as enableCompileCache } from '../../../oxc-node/packages/cli/src/compile-cache.ts';
import { NODE_OPTIONS_WITHOUT_ENTRY, nodeOptionName } from './vpx-script.ts';

/** Options that turn on coverage in the test runner, or can do so. */
const COVERAGE_OPTION = /^--(?:experimental-)?(?:test-coverage|(?:default-)?config-file)/;

/**
 * Whether the Node.js option `arg` rules out the cache. Without an entry file, a path on the
 * command line is data, and can be in another project. Coverage has less detail for a function
 * from the cache. The test runner sets `NODE_V8_COVERAGE` only for the processes that it starts,
 * so a test file that runs without `--test` has only the option, or the same in a config file.
 */
function rulesOutCache(arg: string): boolean {
  const name = nodeOptionName(arg);
  return NODE_OPTIONS_WITHOUT_ENTRY.has(name) || COVERAGE_OPTION.test(name);
}

/**
 * Keeps the code that V8 compiled for the files of `script`, so its next start does not compile
 * them again. `script` is `process.argv[1]`, and `execArgv` has the Node.js options before it. This
 * is the cache of `oxnode`, with the same folder, `node_modules/.cache/oxc-node`, and the same
 * rules: off in CI, for coverage, with `NODE_DISABLE_COMPILE_CACHE`, and when the user has a
 * `NODE_COMPILE_CACHE`.
 */
export function enableScriptCompileCache(script: string, execArgv: Array<string>): void {
  // Node.js makes the path of a script absolute before a preload runs, but keeps `-`, the script
  // from stdin, and the URL after `--entry-url`. As paths, those are in the working directory.
  if (!path.isAbsolute(script) || execArgv.some(rulesOutCache)) {
    return;
  }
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

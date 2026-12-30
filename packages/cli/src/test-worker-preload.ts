/**
 * `--require` entry for the test workers, built to `dist/test-worker-preload.cjs`.
 *
 * Each isolated worker compiles Vitest, the test environment, and the
 * dependencies again. The Node.js compile cache avoids that. `bin/vp` turns it on
 * for its own process only, and the worker uses the same directory.
 *
 * The worker does not get `NODE_COMPILE_CACHE` instead, because the processes
 * that a test starts would inherit the variable. V8 cannot report precise
 * coverage for cached code, so a test that measures the coverage of such a
 * process would get a wrong result. That is also why the cache stays off under
 * `NODE_V8_COVERAGE`. For its own V8 coverage, Vitest starts the workers with
 * `NODE_DISABLE_COMPILE_CACHE`, which `enableCompileCache()` respects.
 */

import { enableCompileCache } from 'node:module';

// `fork()` passes `process.execArgv` on, so take this file out of it. Only a
// `new Worker()` that a test starts still inherits the preload.
const index = process.execArgv.indexOf(import.meta.filename);
if (index > 0) {
  process.execArgv.splice(index - 1, 2);
}

if (!process.env.NODE_V8_COVERAGE) {
  enableCompileCache();
}

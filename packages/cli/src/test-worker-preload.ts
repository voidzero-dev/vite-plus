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

import fs from 'node:fs';
import Module, { enableCompileCache, getCompileCacheDir } from 'node:module';
import { join } from 'node:path';
import { isMainThread } from 'node:worker_threads';

// `fork()` passes `process.execArgv` on, so take this file out of it.
const index = process.execArgv.indexOf(import.meta.filename);
if (index > 0) {
  process.execArgv.splice(index - 1, 2);
}

// A `new Worker()` still inherits the preload. It writes the cache when it is
// terminated, and nothing can prevent that before Node.js 26.8, so do not turn the
// cache on in threads. `VITEST_INTERNAL_COMPILE_CACHE` is Vitest's own cache.
if (isMainThread && !process.env.NODE_V8_COVERAGE && !process.env.VITEST_INTERNAL_COMPILE_CACHE) {
  enableCompileCache();
  const directory = getCompileCacheDir();
  if (directory) {
    limitWriters(join(directory, 'vite-plus-test.lock'));
  }
}

/**
 * Vitest calls `flushCompileCache()` when it stops a worker, and starts the next
 * worker without waiting for the end. If all workers write the same files to a
 * slow disk, the stopped workers pile up and use the memory. So only one worker
 * writes at a time, and the others leave it to a later one.
 */
function limitWriters(lock: string) {
  // A test can replace these, and the worker can stop before they are restored.
  const { mkdirSync, rmdirSync, statSync } = fs;
  const { now } = Date;
  const { flushCompileCache } = Module;

  Module.flushCompileCache = () => {
    try {
      mkdirSync(lock);
    } catch {
      // Node.js also writes the cache when a process ends by itself, so stay
      // until Vitest stops this one.
      if (process.listenerCount('SIGTERM') === 0) {
        process.channel?.ref();
      }
      // A worker that was killed leaves its lock behind.
      if (now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) > 60_000) {
        rmdirSync(lock);
      }
      return;
    }
    try {
      flushCompileCache();
    } finally {
      rmdirSync(lock);
    }
  };
}

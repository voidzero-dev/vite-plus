import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Add the variable that turns on the Node.js compile cache in an Oxlint or
 * Oxfmt process. Their CLIs do not call `module.enableCompileCache()`, and a
 * call in this process does not reach a child. Vitest gets no such variable: it
 * decides itself where its test workers use the cache, and keeps the variable
 * out of the tests.
 *
 * The directory is Node.js's default, the one Vite's CLI uses, so all tools
 * share one cache. On CI the cache usually starts empty and is not kept, so a
 * run would only pay to write it. A `NODE_COMPILE_CACHE` that the user set stays
 * in effect, and Node.js ignores the variable while `NODE_DISABLE_COMPILE_CACHE`
 * is set.
 */
export function withCompileCache<T extends Record<string, string>>(envs: T) {
  if (process.env.CI || process.env.NODE_COMPILE_CACHE || process.env.NODE_DISABLE_COMPILE_CACHE) {
    return envs;
  }
  return { ...envs, NODE_COMPILE_CACHE: join(tmpdir(), 'node-compile-cache') };
}

/**
 * What the module hooks of each Node.js release can do. A file of its own, so that
 * `script-register.ts` can ask without loading the hooks.
 */

/**
 * Whether to use the in-thread `module.registerHooks()` instead of the off-thread
 * `module.register()`, which needs a hooks thread (about twice the startup time) and
 * which Node.js deprecates from 25.9 (DEP0205).
 *
 * The in-thread hooks need two fixes: a sync resolve hook had its `conditions`
 * overridden (nodejs/node#59011, in 22.19 and 24.5), and a sync load hook could not
 * return a null source for CommonJS (nodejs/node#59929, in 22.22.3 and 24.11.1). tsx and
 * oxc-node switch at the same releases. A third fix, nodejs/node#62920 (in 24.18.0 and 26.2.0),
 * only matters when a load hook returns CommonJS source. Without that fix,
 * `runWithCommonJsLoader` covers the files that oxc-node compiled, and `require()` can fail
 * inside a module whose source another hook supplied.
 */
export function canRegisterSyncHooks(version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(Number);
  if (major === 22) {
    return minor > 22 || (minor === 22 && patch >= 3);
  }
  if (major === 24) {
    return minor > 11 || (minor === 11 && patch >= 1);
  }
  return major >= 26;
}

/**
 * Whether the thread of `module.register()` can resolve and load without a promise
 * (nodejs/node#60380, in 24.12). `require()` of an ES module that has imports needs that, and so
 * do in-thread hooks on that thread. Other releases throw `ERR_METHOD_NOT_IMPLEMENTED`.
 */
export function hooksThreadLoadsSync(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major >= 26 || (major === 24 && minor >= 12);
}

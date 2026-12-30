/**
 * `--import` entry for `vpx <script>`; `script-preload.ts` (the `--require` entry) runs
 * first and does the rest.
 *
 * Where `canRegisterSyncHooks` rules out the in-thread hooks, it registers the off-thread
 * ESM hooks through `module.register()`, which Node.js 22 cannot run from a `--require`.
 * On every version, an `--import` makes Node.js run the entry point through the ESM
 * loader, where the hooks decide each file's module format.
 */

import { canRegisterSyncHooks } from './script-hooks-support.ts';

if (!canRegisterSyncHooks(process.versions.node)) {
  // Only here: the in-thread hooks do not need these files, which take 2 to 3 ms to load.
  const { registerOffThreadHooks } = await import('./script-register-off-thread.ts');
  registerOffThreadHooks();
}

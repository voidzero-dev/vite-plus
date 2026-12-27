/**
 * `--import` entry for `vpx <script>`; `script-preload.ts` (the `--require` entry) runs
 * first and does the rest.
 *
 * Where `canRegisterSyncHooks` rules out the in-thread hooks, it registers the off-thread
 * ESM hooks through `module.register()`, which Node.js 22 cannot run from a `--require`.
 * On every version, an `--import` makes Node.js run the entry point through the ESM
 * loader, where the hooks decide each file's module format.
 */

import { registerOffThread } from '../../../oxc-node/packages/core/loader.mjs';
import { canRegisterSyncHooks, loaderOptions } from './script-hooks.ts';

if (!canRegisterSyncHooks(process.versions.node)) {
  registerOffThread(loaderOptions());
}

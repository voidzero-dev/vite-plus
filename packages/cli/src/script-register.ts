/**
 * `--import` entry for `vpx <script>`; `script-preload.ts` (the `--require` entry) runs
 * first and does the rest.
 *
 * Where `canRegisterSyncHooks` rules out the in-thread hooks, it registers the off-thread
 * ESM hooks through `module.register()`, which Node.js 22 cannot run from a `--require`.
 * On every version, an `--import` makes Node.js run the entry point through the ESM
 * loader, where the hooks decide each file's module format.
 */

import NodeModule, { syncBuiltinESMExports } from 'node:module';

import { canRegisterSyncHooks, registerOffThreadHooks } from './script-hooks.ts';

// Look `register` up on the namespace: a named import would fail to link on every
// version once Node.js removes the deprecated API (DEP0205), even where it is unused.
const { register } = NodeModule as Partial<typeof NodeModule>;

if (!canRegisterSyncHooks(process.versions.node)) {
  if (!register) {
    throw new Error('This Node.js version does not support module.register().');
  }
  NodeModule.register = registerOffThreadHooks(register);
  syncBuiltinESMExports();
}

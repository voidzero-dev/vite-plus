/**
 * Off-thread ESM hooks for `vpx <script>`. oxc-node's loader gives this module to
 * `module.register()`: for `script-register.ts` where `canRegisterSyncHooks` rules out the
 * in-thread hooks, and for `script-preload.ts` when the program calls `module.register()`.
 */

import { createThreadHooks } from '../../../oxc-node/packages/core/loader.mjs';
import { loaderOptions } from './script-hooks.ts';

// `dist/hook-adapter.mjs` imports both from the chunk with `compiled-file.mjs`. A chunk exports
// only what another file imports from it.
export { adaptResolve, withLoader } from '../../../oxc-node/packages/core/compiled-file.mjs';

export const { initialize, load, resolve } = createThreadHooks(loaderOptions());

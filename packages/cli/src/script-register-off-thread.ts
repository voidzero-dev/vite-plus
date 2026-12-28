/**
 * The off-thread ESM hooks for `vpx <script>`, which `script-register.ts` registers on the Node.js
 * releases without usable in-thread hooks.
 */

import { registerOffThread } from '../../../oxc-node/packages/core/loader.mjs';
import { loaderOptions } from './script-hooks.ts';

// A function, not code that runs on import: `sideEffects` in `package.json` does not list this
// file, so the bundler would drop an import that uses nothing of it.
export function registerOffThreadHooks(): void {
  registerOffThread(loaderOptions());
}

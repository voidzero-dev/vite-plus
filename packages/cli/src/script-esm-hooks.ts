/**
 * Off-thread ESM hooks for `vpx <script>`, registered by `script-register.ts` through
 * `module.register()` where `canRegisterSyncHooks` rules out the in-thread hooks, and by
 * `script-preload.ts` when the program calls `module.register()`.
 * Adapted from oxc-node's `packages/core/esm.mjs`.
 */

import type { InitializeHook, LoadHook, ResolveHook } from 'node:module';
import type { MessagePort } from 'node:worker_threads';
import { isMainThread, MessageChannel } from 'node:worker_threads';

import {
  adaptResolve,
  installOnHookThread,
  withLoader,
} from '../../../oxc-node/packages/core/compiled-file.mjs';
import type { FrozenTsconfig } from '../binding/index.js';
import {
  HELPER_MODULE_NAME,
  loadOxcNode,
  rejectLostFieldName,
  reportLoads,
  resolveWithOxcNode,
  runsCommonJsSource,
  withFlush,
} from './script-hooks.ts';

const oxcNode = loadOxcNode();

// Keep the loader worker alive, as upstream does.
if (!isMainThread) {
  new MessageChannel().port1.ref();
}

const resolveHook: ResolveHook = (specifier, context, nextResolve) =>
  resolveWithOxcNode(oxcNode, specifier, context, nextResolve);

const compile: LoadHook = async (url, context, nextLoad) => {
  const result = await oxcNode.load(url, context, nextLoad, HELPER_MODULE_NAME);
  rejectLostFieldName(url, result.source);
  return result;
};

// `withLoader` does what `runWithCommonJsLoader` does for the in-thread hooks.
const loadHook = runsCommonJsSource(process.versions.node) ? compile : withLoader(compile);

/** Under watch mode, the hooks wrapped to report what each call read or looked for. */
let watchHooks: { resolve: ResolveHook; load: LoadHook } | undefined;

/** Receives the frozen loader settings and watch relay from `script-register.ts`. */
export const initialize: InitializeHook<{
  tsconfig: FrozenTsconfig;
  transformDeps: string;
  watchPort?: MessagePort;
}> = (data) => {
  // An absent path explicitly selects discovery, without consulting a stale
  // environment snapshot in the hooks thread.
  oxcNode.initializeLoader(data.tsconfig.path, data.tsconfig.source);
  oxcNode.setTransformDeps(data.transformDeps);
  // The switch is per thread, as in `script-preload.ts`.
  oxcNode.setImportGlob(true);
  if (!runsCommonJsSource(process.versions.node)) {
    installOnHookThread();
  }
  const port = data.watchPort;
  if (port) {
    port.unref();
    const sink = (message: unknown) => port.postMessage(message);
    watchHooks = {
      resolve: withFlush(resolveHook, sink, oxcNode.takeWatchDependencies),
      // Only a load expands globs. It also reports the file before it loads it, as in
      // `script-preload.ts`.
      load: withFlush(
        reportLoads(loadHook, sink),
        sink,
        oxcNode.takeWatchDependencies,
        oxcNode.takeWatchGlobs,
      ),
    };
    oxcNode.enableWatchReport();
  }
};

export const resolve: ResolveHook = adaptResolve((specifier, context, nextResolve) =>
  (watchHooks?.resolve ?? resolveHook)(specifier, context, nextResolve),
);

export const load: LoadHook = (url, context, nextLoad) =>
  (watchHooks?.load ?? loadHook)(url, context, nextLoad);

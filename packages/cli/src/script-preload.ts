/**
 * `--require` entry for `vpx <script>`, built to `dist/script-preload.cjs`.
 *
 * The CLIs pass `--require <dist/script-preload.cjs> --import <dist/script-register.js>`.
 * This preload runs first, before any user `--require` or `--import`, so a
 * `--require ./setup.ts` preload works too. It checks the Node.js version, installs the
 * CommonJS resolver and hook, and registers the in-thread ESM hooks where
 * `canRegisterSyncHooks` allows; elsewhere `script-register.js` registers off-thread ESM
 * hooks instead. A program that calls `module.register()` gets the off-thread hooks too.
 *
 * The hooks and their registration are oxc-node's (`packages/core/loader.mjs`), with the
 * oxc-node functions compiled into the Vite+ native binding: see `loaderOptions()`.
 */

import workerThreads from 'node:worker_threads';

import { addHook } from 'pirates';

import { installRequire, registerInThread } from '../../../oxc-node/packages/core/loader.mjs';
import { installSignalAck } from '../../../oxc-node/packages/core/signal-ack.mjs';
import { enableScriptCompileCache } from './script-compile-cache.ts';
import { canRegisterSyncHooks, hooksThreadLoadsSync } from './script-hooks-support.ts';
import {
  hasThreadScriptConfig,
  isSupportedNodeVersion,
  loaderOptions,
  loadOxcNode,
  SUPPORTED_NODE_RANGE,
  threadScriptConfig,
  unsupportedNodeHint,
} from './script-hooks.ts';

if (!isSupportedNodeVersion(process.versions.node)) {
  process.stderr.write(
    `error: Running scripts with vpx requires Node.js ${SUPPORTED_NODE_RANGE} (current: ${process.version})\n${unsupportedNodeHint(process.versions.node, process.execPath)}`,
  );
  process.exit(1);
}

// Under `vpx --watch`, tell the watcher about each SIGINT the script handles, so a Ctrl+C
// the script already got from the terminal is not sent again. A no-op otherwise.
if (workerThreads.isMainThread) {
  installSignalAck();
}

// Only for `vpx <script>`, which has this file in its Node.js options, not for a program that
// loads `vite-plus/register`.
const [, script] = process.argv;
if (workerThreads.isMainThread && script && process.execArgv.includes(import.meta.filename)) {
  enableScriptCompileCache(script, process.execArgv);
}

// Loaded after the version check so the native addon never loads on an
// unsupported Node.js.
const loader = loaderOptions();
const { binding } = loader;

// Node.js runs the hooks from the last one registered to the first, and then its own resolution.
// No hook is older than these when this file is the first preload, so none has to see the files
// that oxc-node finds, and Node.js does not resolve them again. The names are what can follow
// `--require` or `--import`: this file, or `vite-plus/register`, which loads it. The bare name can
// be another copy of the loader. A worker can run preloads of its parent that the binding does not
// see.
const runsLast =
  workerThreads.isMainThread &&
  !hasThreadScriptConfig() &&
  loadOxcNode().isFirstPreload([
    import.meta.filename,
    new URL('./register.js', import.meta.url).href,
    'vite-plus/register',
  ]);
const options = { ...loader, addHook, runsLast };

// Pin this thread's config before its first transform or resolve. The ESM entry
// passes the same choice to the off-thread hooks on older Node.js releases.
const tsconfig = threadScriptConfig();
binding.initializeLoader(tsconfig.path, tsconfig.source);
// Dependencies run as published, except TypeScript, which Node.js refuses to strip
// under `node_modules`. Set the same way, before the first transform or resolve.
binding.setTransformDeps('typescript');
// `import.meta.glob` is Vite's syntax, so oxc-node expands it only when asked to.
binding.setImportGlob(true);

installRequire(options);

// Node.js runs this preload again on the thread that `module.register()` starts for the hooks of
// the program. There, in-thread hooks serve only the imports of an ES module that a later
// `--require` preload loads. Without `hooksThreadLoadsSync`, Node.js cannot load such a preload
// on that thread, and in-thread hooks make the thread fail for every program.
if (
  canRegisterSyncHooks(process.versions.node) &&
  (!workerThreads.isInternalThread || hooksThreadLoadsSync(process.versions.node))
) {
  registerInThread(options);
}

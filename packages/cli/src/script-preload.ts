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
 * It uses the oxc-node hooks compiled into the Vite+ native binding (exported as
 * `oxcNode`). Adapted from oxc-node's `packages/core/register.mjs`; keep them in sync
 * when bumping the vendored oxc-node in `.upstream-versions.json`.
 */

import type { LoadFnOutput, LoadHookSync, ResolveHookSync } from 'node:module';
import Module, { registerHooks, setSourceMapsSupport, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import workerThreads from 'node:worker_threads';

import { addHook } from 'pirates';

import { createResolveFilename } from '../../../oxc-node/packages/core/cjs-resolve.mjs';
import {
  adaptHooks,
  isComplete,
  keepPath,
} from '../../../oxc-node/packages/core/compiled-file.mjs';
import { installSignalAck } from '../../../oxc-node/packages/core/signal-ack.mjs';
import type { CommonJsLookup } from './script-hooks.ts';
import {
  canRegisterSyncHooks,
  createHelperResolver,
  flush,
  HELPER_MODULE_NAME,
  hideCjsHandler,
  hooksThreadLoadsSync,
  isCommonJsRequire,
  isCompiledToCommonJs,
  isSupportedNodeVersion,
  loadOxcNode,
  registerOffThreadHooks,
  rejectLostFieldName,
  reportLoads,
  resolveWithOxcNode,
  runsCommonJsSource,
  runWithCommonJsLoader,
  SUPPORTED_NODE_RANGE,
  threadScriptConfig,
  unsupportedNodeHint,
  watchSink,
  withFlush,
  withRequireAsyncModuleCode,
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

// Loaded after the version check so the native addon never loads on an
// unsupported Node.js.
const oxcNode = loadOxcNode();

// Under `vpx --watch`, report what Node.js does not: the tsconfig files oxc-node read,
// the paths a failed resolve looked for, and the globs a transform expanded. Turned on
// before the first transform or resolve, which is when tsconfig files are read.
const watch = watchSink();
if (watch) {
  oxcNode.enableWatchReport();
}

// Pin this thread's config before its first transform or resolve. The ESM entry
// passes the same choice to the off-thread hooks on older Node.js releases.
const tsconfig = threadScriptConfig();
oxcNode.initializeLoader(tsconfig.path, tsconfig.source);
// Dependencies run as published, except TypeScript, which Node.js refuses to strip
// under `node_modules`. Set the same way, before the first transform or resolve.
oxcNode.setTransformDeps('typescript');
// `import.meta.glob` is Vite's syntax, so oxc-node expands it only when asked to.
oxcNode.setImportGlob(true);

setSourceMapsSupport(true, { nodeModules: true, generatedCode: true });

// `require()` never reaches the `module.register()` hooks, and `registerHooks()` hands it
// to Node.js' CommonJS resolution. Both call `Module._resolveFilename`, so oxc-node's
// resolver wraps it, as upstream's `register.mjs` does. A `require()`, also one that
// oxc-node compiled from an `import`, then finds what the import finds: `./lib.js` that
// names `lib.ts`, a source before the output next to it, and tsconfig `paths`.
// @ts-expect-error Node.js has these internals at runtime, but its declarations omit them.
const CommonJsModule: CommonJsLookup = Module;
/* oxlint-disable no-underscore-dangle -- Node.js' CommonJS resolver */
const resolveFilename = CommonJsModule._resolveFilename;
// `keepPath`: for an ES module that imports a CommonJS file, the CommonJS loader resolves the
// path of that file again. It must find the module that Node.js created for the path.
CommonJsModule._resolveFilename = keepPath(
  createResolveFilename(resolveFilename, {
    // Only oxc-node's own binding takes options before the specifier.
    createResolve: (_options, specifier, context, nextResolve) =>
      oxcNode.createResolve(specifier, context, nextResolve),
    resolveHelper: createHelperResolver(resolveFilename),
    takeWatchDependencies: oxcNode.takeWatchDependencies,
    transformsDep: oxcNode.transformsDep,
    tsconfigPathCandidates: oxcNode.tsconfigPathCandidates,
    watch,
  }),
);
/* oxlint-enable no-underscore-dangle */

const EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.mts', '.cjs', '.cts', '.es6', '.es'];
const NODE_MODULES = `${path.sep}node_modules${path.sep}`;
const SOURCEMAP_PREFIX = '\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,';

const transformer = new oxcNode.OxcTransformer(process.cwd(), HELPER_MODULE_NAME);

// oxlint-disable-next-line no-underscore-dangle -- Node.js' CommonJS loader
const earlierCjsHandler = CommonJsModule._extensions['.cjs'];

addHook(
  (code, filename) => {
    if (isCompiledToCommonJs(code) || isComplete(code)) {
      return code;
    }
    let output;
    try {
      output = transformer.transform(filename, code);
    } catch (error) {
      throw withRequireAsyncModuleCode(error);
    } finally {
      // A transform reads the tsconfig of the file it compiles and expands its globs.
      if (watch) {
        flush(watch, oxcNode.takeWatchDependencies, oxcNode.takeWatchGlobs);
      }
    }
    const source = output.source;
    rejectLostFieldName(filename, source);
    const sourceMap = output.sourceMap;
    return sourceMap
      ? source + SOURCEMAP_PREFIX + Buffer.from(sourceMap, 'utf8').toString('base64')
      : source;
  },
  {
    exts: EXTENSIONS,
    // oxc-node decides which dependencies to transform, as for `import`.
    ignoreNodeModules: false,
    matcher: (filename) => {
      // `pirates` asks for each file before it loads it. Node.js does not report a file
      // whose export names it read first, as it does for a re-export, and the off-thread
      // hooks do not see it. The sink sends each file once.
      watch?.({ 'watch:import': [pathToFileURL(filename).href] });
      return !filename.includes(NODE_MODULES) || oxcNode.transformsDep(filename);
    },
  },
);

hideCjsHandler(CommonJsModule, earlierCjsHandler);

/**
 * Calls the binding with a hook that it can call, and throws what the hook threw. The binding
 * throws a new error with only the message for an error that Node.js brought from the thread of
 * `module.register()`. Copied from oxc-node's `register.mjs`.
 */
function callBinding<Args extends Array<unknown>, Next, Result>(
  next: (...args: Args) => Next,
  call: (next: (...args: Args) => Next) => Result,
): Result {
  let failed = false;
  let thrown: unknown;
  const keepError = (...args: Args) => {
    try {
      return next(...args);
    } catch (error) {
      failed = true;
      thrown = error;
      throw error;
    }
  };
  try {
    return call(keepError);
  } catch (error) {
    throw failed ? thrown : error;
  }
}

const resolve: ResolveHookSync = (specifier, context, nextResolve) =>
  isCommonJsRequire(context)
    ? nextResolve(specifier, context)
    : callBinding(nextResolve, (next) => resolveWithOxcNode(oxcNode, specifier, context, next));

const load: LoadHookSync = (url, context, nextLoad) => {
  if (isCommonJsRequire(context)) {
    return nextLoad(url, context);
  }
  const result = callBinding(nextLoad, (next) =>
    oxcNode.load(url, context, next, HELPER_MODULE_NAME),
  );
  rejectLostFieldName(url, result.source);
  // oxc-node returns no source for a CommonJS file it leaves to the CommonJS loader,
  // which compiles it through `pirates` with an accurate source map; source that
  // another hook supplied is transformed and kept. A null source keeps `require()`
  // inside such a module working on every runtime (nodejs/node#62920).
  if (result.format === 'commonjs' && (result.source === null || result.source === undefined)) {
    // `@types/node` does not model the null source Node.js accepts for CommonJS.
    const commonJs: LoadFnOutput & { responseURL: string } = {
      format: 'commonjs',
      // @ts-expect-error Node accepts null to delegate CommonJS loading to its native loader.
      source: null,
      responseURL: result.responseURL ?? url,
    };
    return commonJs;
  }
  return runWithCommonJsLoader(result);
};

/** `register` is missing once Node.js removes the deprecated API (DEP0205). */
const NodeModule: Omit<typeof Module, 'register'> & Partial<Pick<typeof Module, 'register'>> =
  Module;

/**
 * Has the first `module.register()` call of the program move the in-thread hooks to the thread of
 * its hooks, as oxc-node's `register.mjs` does.
 *
 * Node.js runs all in-thread hooks before the off-thread ones. A `resolve` hook of the program
 * would get the URL of the file that `resolve` found in place of the specifier. In-thread hooks do
 * not see the hook files either, so nothing would compile one in TypeScript. Off-thread, the hooks
 * of the program run first, because they are registered last.
 */
function moveHooksOnRegister(hooks: ReturnType<typeof registerHooks>): void {
  const { register } = NodeModule;
  if (!register) {
    return;
  }
  let registerHook: typeof register | undefined;
  NodeModule.register = new Proxy(register, {
    apply(_target, _this, args: Parameters<typeof register>) {
      if (!registerHook) {
        // First, because it throws when Node.js cannot start that thread.
        registerHook = registerOffThreadHooks(register);
        hooks.deregister();
      }
      registerHook(...args);
    },
  });
  syncBuiltinESMExports();
}

// Node.js runs this preload again on the thread that `module.register()` starts for the hooks of
// the program. There, in-thread hooks serve only the imports of an ES module that a later
// `--require` preload loads. Without `hooksThreadLoadsSync`, Node.js cannot load such a preload
// on that thread, and in-thread hooks make the thread fail for every program.
if (
  canRegisterSyncHooks(process.versions.node) &&
  (!workerThreads.isInternalThread || hooksThreadLoadsSync(process.versions.node))
) {
  // Each hook reports what it read or looked for, even when it throws. Only a load
  // expands globs. It also reports the file before it loads it: Node.js can miss one with
  // an error or one that a worker thread loads.
  const hooks = registerHooks(
    watch
      ? {
          resolve: withFlush(resolve, watch, oxcNode.takeWatchDependencies),
          load: withFlush(
            reportLoads(load, watch),
            watch,
            oxcNode.takeWatchDependencies,
            oxcNode.takeWatchGlobs,
          ),
        }
      : { resolve, load },
  );
  // A hook module that registers more hooks has the off-thread hooks already.
  if (!workerThreads.isInternalThread) {
    moveHooksOnRegister(hooks);
  }
}

// Where `withLoader` changes the format of a compiled file, the off-thread hooks show it to the
// in-thread hooks of the program. Node.js 24.11 to 24.13 also send a second `resolve` request for
// such a file. Hide both from the hooks that the program registers after this point.
if (!runsCommonJsSource(process.versions.node)) {
  const { registerHooks: register } = Module;
  Module.registerHooks = (hooks) => register(adaptHooks(hooks));
  syncBuiltinESMExports();
}

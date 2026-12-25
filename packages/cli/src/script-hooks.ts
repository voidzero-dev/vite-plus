/**
 * Shared pieces of the `vpx <script>` loader (see `script-preload.ts`).
 */

import type { LoadHook, LoadHookSync, LoadFnOutput } from 'node:module';
import { createRequire } from 'node:module';

import type { WatchGlob, WatchGlobSink } from '../../../oxc-node/packages/core/watch-report.mjs';
import { watchSink } from '../../../oxc-node/packages/core/watch-report.mjs';
import type { FrozenTsconfig, oxcNode } from '../binding/index.js';

// oxc-node's watch reporting for a loader of its own (`@oxc-node/core/watch-report`),
// bundled from the vendored source, so it matches the binding. `script-preload.ts` also
// imports `@oxc-node/core/signal-ack` this way.
export { createRelay, flush, withFlush } from '../../../oxc-node/packages/core/watch-report.mjs';

// The generated N-API types merge Node's synchronous and asynchronous hooks.
// The native functions follow nextLoad/nextResolve and preserve their return mode.
type OxcNodeBinding = Omit<typeof oxcNode, 'load' | 'createResolve'> & {
  load(...args: [...Parameters<LoadHookSync>, string]): LoadFnOutput & { responseURL?: string };
  load(...args: [...Parameters<LoadHook>, string]): ReturnType<LoadHook>;
  createResolve<Context, Result>(
    specifier: string,
    context: Context,
    nextResolve: (specifier: string, context?: Context) => Result,
  ): Result;
};

/**
 * The oxc-node hooks compiled into the Vite+ binding. Required, not imported: importing
 * `index.js` makes a `module.register()` hooks thread translate the whole CommonJS
 * binding for ESM, and `module.register()` waits for that (5-13 ms).
 */
export function loadOxcNode(): OxcNodeBinding {
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- The CommonJS entry is the same generated binding as the imported declarations.
  const binding: { oxcNode: OxcNodeBinding } = createRequire(import.meta.url)(
    '../binding/index.cjs',
  );
  return binding.oxcNode;
}

/**
 * The test `vpx --watch` runs for one `import.meta.glob` call of the script: the code that
 * listed the call's files, so the watcher and the script cannot disagree about a file.
 * The watcher gets here with the script's first glob, so it loads the binding only then.
 */
export function createGlobMatcher(
  glob: Pick<WatchGlob, 'include' | 'exclude' | 'dot' | 'nocase'>,
): InstanceType<OxcNodeBinding['GlobMatcher']> {
  const { GlobMatcher } = loadOxcNode();
  return new GlobMatcher(glob.include, glob.exclude, glob.dot, glob.nocase);
}

const WATCH_SINK = Symbol.for('vite-plus:script-watch-sink');
const SCRIPT_CONFIG = Symbol.for('vite-plus:script-config');

/**
 * Capture this JavaScript thread's configuration before its first resolve. Worker
 * environments can differ from the native process environment, including clearing
 * the parent's variables. Both emitted preload entries share this selection.
 */
export function threadScriptConfig(): FrozenTsconfig {
  const holder: typeof globalThis & { [SCRIPT_CONFIG]?: FrozenTsconfig } = globalThis;
  if (holder[SCRIPT_CONFIG] === undefined) {
    const source = [
      'VP_SCRIPT_TSCONFIG',
      'TSX_TSCONFIG_PATH',
      'TS_NODE_PROJECT',
      'OXC_TSCONFIG_PATH',
    ].find((name) => process.env[name]);
    holder[SCRIPT_CONFIG] = {
      path: source ? process.env[source] : undefined,
      source: source === 'TS_NODE_PROJECT' || source === 'OXC_TSCONFIG_PATH' ? source : undefined,
    };
  }
  return holder[SCRIPT_CONFIG];
}

/**
 * Where this thread reports the files watch mode restarts on, or `null` when nobody is
 * watching (see oxc-node's `watchSink()`). It opens a channel, so it runs once per thread:
 * the preload and the `--import` entry are separate bundles and share it here.
 */
export function threadWatchSink(): WatchGlobSink | null {
  const holder: typeof globalThis & { [WATCH_SINK]?: WatchGlobSink | null } = globalThis;
  if (holder[WATCH_SINK] === undefined) {
    holder[WATCH_SINK] = watchSink();
  }
  return holder[WATCH_SINK];
}

/** Must match `engines.node` in package.json; `__tests__/vpx-script.spec.ts` checks it. */
export const SUPPORTED_NODE_RANGE = '^22.18.0 || ^24.11.0 || >=26.0.0';

export function isSupportedNodeVersion(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  if (major === 22) {
    return minor >= 18;
  }
  if (major === 24) {
    return minor >= 11;
  }
  return major >= 26;
}

/**
 * How to get a supported Node.js, or an empty string when `vp env` does not manage the
 * one at `execPath`. A project range such as `22` keeps using an installed 22.15.
 */
export function unsupportedNodeHint(version: string, execPath: string): string {
  if (!/[\\/]js_runtime[\\/]node[\\/]/.test(execPath)) {
    return '';
  }
  const major = Number(version.split('.')[0]);
  const supported = [22, 24].find((line) => major <= line) ?? 26;
  return `hint: Run \`vp env install ${supported}\` to install a newer release. If that changes nothing, \`vp env current node\` shows where the version is set.\n`;
}

/**
 * Whether to use the in-thread `module.registerHooks()` instead of the off-thread
 * `module.register()`, which needs a hooks thread (about twice the startup time) and
 * which Node.js deprecates from 25.9 (DEP0205).
 *
 * The in-thread hooks need two fixes: a sync resolve hook had its `conditions`
 * overridden (nodejs/node#59011, in 22.19 and 24.5), and a sync load hook could not
 * return a null source for CommonJS (nodejs/node#59929, in 22.22.3 and 24.11.1). tsx
 * switches at the same releases. Upstream oxc-node waits for 26.2 for a third fix,
 * nodejs/node#62920 (also in 24.18.0), which only matters when a load hook returns
 * CommonJS source. These hooks return it only for source another hook supplied, so
 * without that fix `require()` inside such a module can fail.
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
 * Whether Node.js reports an imported file to the watcher before it loads the file, so the
 * report arrives even when the file has an error (nodejs/node#61232, in 24.13.1 and 26.0,
 * not in 22.x). Earlier releases report it only after it loaded and compiled.
 */
export function reportsImportBeforeLoad(version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(Number);
  if (major === 24) {
    return minor > 13 || (minor === 13 && patch >= 1);
  }
  return major >= 26;
}

/**
 * The module name oxc-node gives the runtime helpers it injects, passed to its transformer
 * and load hook. Only these hooks emit it, so they redirect only their own helper imports,
 * not `@oxc-node/core/helpers/*` imports that another oxc-node copy produced.
 *
 * It must not parse as a URL: for a `require()` of an ES module, Node.js 22 and 24.11.0
 * assert that an import with a scheme is a `file:`, `node:`, or `data:` URL before they
 * call the resolve hook.
 */
export const HELPER_MODULE_NAME = '@vite-plus/oxc-node';

const OXC_NODE_HELPERS = `${HELPER_MODULE_NAME}/helpers/`;
const RUNTIME_HELPERS = '@oxc-project/runtime/helpers/';

/**
 * oxc-node lowers class fields, static blocks, `using`, `accessor` fields, and
 * decorators to helper imports. The same helpers ship in `@oxc-project/runtime`, a
 * dependency of `vite-plus`; the hooks resolve them from here, because the user's project usually
 * does not have it.
 */
export function runtimeHelperSpecifier(specifier: string): string | undefined {
  return specifier.startsWith(OXC_NODE_HELPERS)
    ? RUNTIME_HELPERS + specifier.slice(OXC_NODE_HELPERS.length)
    : undefined;
}

const lostFieldNameMessage = (file: string) =>
  `Failed to transform ${file}: vpx does not support a standard decorator on an instance field with a quoted name, such as \`@column 'first-name'\`. Write the name in brackets: \`@column ['first-name']\`.`;

// The arguments of a `decorateElement` call: 5 is a public instance field, then comes its name.
// The callee is not always `_decorateElement`: a module compiled to CommonJS gives it another name.
const LOST_FIELD_NAME = /\(_init\d*,\s*5,\s*null,/;

/**
 * Oxc 0.164 loses the name of a decorated instance field when the name is quoted: it compiles
 * `@column 'first-name' = 1` to `_decorateElement(_init, 5, null, …)`. The decorator would then
 * read and write a property named "null" without an error, so fail instead. No other element
 * has `null` there. Remove this check when Oxc has oxc-project/oxc#32205.
 */
export function rejectLostFieldName(file: string, source: unknown): void {
  if (
    typeof source === 'string' &&
    source.includes(`${OXC_NODE_HELPERS}decorateElement`) &&
    LOST_FIELD_NAME.test(source)
  ) {
    throw new Error(lostFieldNameMessage(file));
  }
}

/** URL that runtime helper imports resolve from: this package. */
const HELPERS_PARENT_URL = import.meta.url;

interface CommonJsModule {
  _resolveFilename: (
    this: unknown,
    request: string,
    parent: unknown,
    isMain: boolean,
    options?: unknown,
  ) => string;
}

/**
 * CommonJS output (a file without `import`/`export`) loads helpers with `require()`,
 * which never reaches the `module.register()` hooks, while `registerHooks()` hands it
 * to Node.js' CommonJS resolution. Both go through `Module._resolveFilename`, so this
 * wraps it to resolve the helpers from this package, as upstream's `register.mjs` does.
 * The mapped specifier is not a helper specifier, so resolving it falls through.
 */
export function routeHelperRequires(Module: CommonJsModule): void {
  /* oxlint-disable no-underscore-dangle -- Node.js' CommonJS resolver */
  const resolveFilename = Module._resolveFilename;
  const requireFromHere = createRequire(HELPERS_PARENT_URL);
  Module._resolveFilename = function (request, parent, isMain, options) {
    const helper = runtimeHelperSpecifier(request);
    return helper
      ? requireFromHere.resolve(helper)
      : resolveFilename.call(this, request, parent, isMain, options);
  };
  /* oxlint-enable no-underscore-dangle */
}

/**
 * The first line of oxc-node's error for `require()` of an ES module with top-level
 * await, worded as Node.js words it.
 */
const REQUIRE_ASYNC_MODULE_MESSAGE =
  'require() cannot be used on an ESM graph with top-level await. Use import() instead.';

/**
 * Give oxc-node's `require()`-with-top-level-await error the code Node.js uses, which
 * code catches to fall back to `import()`; the binding can only report `GenericFailure`.
 * Mirrors upstream's `register.mjs` (oxc-project/oxc-node#842).
 */
export function withRequireAsyncModuleCode<T>(error: T): T {
  if (error instanceof Error && error.message.startsWith(REQUIRE_ASYNC_MODULE_MESSAGE)) {
    Object.assign(error, { code: 'ERR_REQUIRE_ASYNC_MODULE' });
  }
  return error;
}

/**
 * Whether this request comes from `require()`. Only `module.registerHooks()` shows
 * `require()` to the hooks; those requests stay on Node.js' CommonJS resolution and
 * the `pirates` hook. A CommonJS context never carries `importAttributes`.
 */
export function isCommonJsRequire(context: { importAttributes?: unknown } | undefined): boolean {
  return context?.importAttributes === undefined;
}

/**
 * The resolve hook for both hook paths: `require()` stays on Node.js' resolution, where
 * `routeHelperRequires` maps runtime helpers (it resolves from the requiring file and
 * ignores a `parentURL`), runtime helper imports resolve from this package, and
 * everything else goes through oxc-node.
 */
export function resolveWithOxcNode<Context extends { importAttributes?: unknown }, Result>(
  oxcNode: OxcNodeBinding,
  specifier: string,
  context: Context,
  nextResolve: (specifier: string, context?: Context) => Result,
): Result {
  if (isCommonJsRequire(context)) {
    return nextResolve(specifier, context);
  }
  const helper = runtimeHelperSpecifier(specifier);
  if (helper) {
    return nextResolve(helper, { ...context, parentURL: HELPERS_PARENT_URL });
  }
  return oxcNode.createResolve(specifier, context, nextResolve);
}

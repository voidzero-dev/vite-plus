/**
 * Shared pieces of the `vpx <script>` loader (see `script-preload.ts`).
 */

import type { LoadHook, LoadHookSync, LoadFnOutput, register, ResolveFnOutput } from 'node:module';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import util from 'node:util';

import type {
  CjsResolveBinding,
  ResolveFilename,
} from '../../../oxc-node/packages/core/cjs-resolve.mjs';
import { adaptRegister } from '../../../oxc-node/packages/core/compiled-file.mjs';
import type { WatchGlob } from '../../../oxc-node/packages/core/watch-report.mjs';
import { createRelay, watchSink } from '../../../oxc-node/packages/core/watch-report.mjs';
import type { FrozenTsconfig, oxcNode } from '../binding/index.js';

// oxc-node's watch reporting for a loader of its own (`@oxc-node/core/watch-report`),
// bundled from the vendored source, so it matches the binding. The loader files also import
// `signal-ack.mjs`, `cjs-resolve.mjs`, and `compiled-file.mjs` this way. The preload and the
// `--import` entry are separate bundles, and `watchSink()` gives both the one sink of their
// thread.
export { flush, reportLoads, withFlush } from '../../../oxc-node/packages/core/watch-report.mjs';
export { watchSink };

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
 * switches at the same releases. Upstream oxc-node waits for a third fix,
 * nodejs/node#62920 (in 24.18.0 and 26.2.0), which only matters when a load hook returns
 * CommonJS source. Without that fix, `runWithCommonJsLoader` covers the files that oxc-node
 * compiled, and `require()` can fail inside a module whose source another hook supplied.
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
 * Whether Node.js runs the CommonJS source that a load hook returns without a defect
 * (nodejs/node#62920, in 24.18 and 26.2). Before that, the CommonJS loader has to run it: see
 * `runWithCommonJsLoader` for the in-thread hooks and `withLoader` for the off-thread ones.
 */
export function runsCommonJsSource(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > 26 || (major === 26 && minor >= 2) || (major === 24 && minor >= 18);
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

/**
 * Register the off-thread ESM hooks with Node.js' own `module.register()`, and return the function
 * that the program must call in its place. That one hides the format that `withLoader` gives a
 * compiled file from the hooks of the program.
 *
 * The native loader context is thread-local. Freeze the tsconfig and the dependency policy here,
 * so ESM uses the same ones as the CommonJS preload.
 */
export function registerOffThreadHooks(registerHook: typeof register): typeof register {
  const oxcNode = loadOxcNode();
  // The hooks thread has no IPC channel, so under watch mode its reports come back
  // through this port, and this thread passes them on.
  const watch = watchSink();
  const watchPort = watch
    ? createRelay(watch, oxcNode.takeWatchDependencies, oxcNode.takeWatchGlobs)
    : undefined;
  registerHook(new URL('./script-esm-hooks.js', import.meta.url), {
    data: {
      tsconfig: oxcNode.freezeTsconfig(process.cwd()),
      transformDeps: oxcNode.freezeTransformDeps(),
      watchPort,
    },
    transferList: watchPort ? [watchPort] : [],
  });
  return runsCommonJsSource(process.versions.node) ? registerHook : adaptRegister(registerHook);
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

/**
 * CommonJS output (a file without `import`/`export`) loads helpers with `require()`. This
 * resolves them from this package for oxc-node's CommonJS resolver, which
 * `script-preload.ts` installs. It calls `resolveFilename`, the function which that
 * resolver wraps, so no tsconfig `paths` apply to a helper.
 */
export function createHelperResolver(
  resolveFilename: ResolveFilename,
): NonNullable<CjsResolveBinding['resolveHelper']> {
  const paths = [path.dirname(fileURLToPath(HELPERS_PARENT_URL))];
  // Many files require the same few helpers, and Node.js reads the `exports` of the package
  // again for each folder or file. Look each helper up once, as oxc-node does.
  const files = new Map<string, string>();
  return function resolveHelper(this: unknown, request, parent, isMain) {
    const helper = runtimeHelperSpecifier(request);
    if (!helper) {
      return undefined;
    }
    let file = files.get(helper);
    if (file === undefined) {
      file = resolveFilename.call(this, helper, parent, isMain, { paths });
      files.set(helper, file);
    }
    return file;
  };
}

/**
 * `COMPILED_BY_LOAD_HOOK` in oxc-node's `src/lib.rs`. It ends an ES module that the load hook
 * compiled to CommonJS, after the source map.
 */
const COMPILED_BY_LOAD_HOOK = '\n// Compiled by @oxc-node/core';

/**
 * Whether oxc-node's load hook compiled this source from an ES module to CommonJS. The
 * CommonJS loader gives the source of a hook to `pirates`, and to compile it again would lose
 * the columns of its source map. A hook of the user can have added code at the end. Mirrors
 * `compiled_by_load_hook()`, which oxc-node's own `transformForRequire()` calls.
 */
export function isCompiledToCommonJs(source: unknown): boolean {
  if (typeof source !== 'string') {
    return false;
  }
  const end = source.lastIndexOf(COMPILED_BY_LOAD_HOOK);
  // A file of the user can contain the comment, but not after a source map.
  return (
    end > 0 &&
    source.startsWith('//# sourceMappingURL=data:', source.lastIndexOf('\n', end - 1) + 1)
  );
}

/**
 * Has Node.js' CommonJS loader run a file that oxc-node compiled from an ES module.
 *
 * Node.js reads the named exports from the source that a load hook returns. Before
 * nodejs/node#62920 (24.18.0 and 26.2.0) it then runs that source outside the CommonJS loader,
 * with a `require()` that cannot link an ES module that has imports (nodejs/node#60380, before
 * 24.12) and that runs the TypeScript text on the disk.
 *
 * Node.js' default load step sets this property for a CommonJS file that no hook changed. The
 * CommonJS loader then runs the source of the hook. Releases with the fix ignore the property.
 */
export function runWithCommonJsLoader(result: LoadFnOutput): LoadFnOutput {
  return result.format === 'commonjs' && isCompiledToCommonJs(result.source)
    ? Object.assign(result, { shouldBeReloadedByCJSLoader: true })
    : result;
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
 * `require()` to the hooks; those requests stay on Node.js' CommonJS resolution, with
 * oxc-node's resolver around it, and the `pirates` hook. A CommonJS context never carries
 * `importAttributes`.
 */
export function isCommonJsRequire(context: { importAttributes?: unknown } | undefined): boolean {
  return context?.importAttributes === undefined;
}

/**
 * What each runtime helper resolved to in this thread. Many files import the same few helpers,
 * and the off-thread hooks of Node.js resolve the package again for each file. The in-thread
 * hooks have a cache in Node.js.
 */
const resolvedHelpers = new Map<string, ResolveFnOutput>();

/**
 * The resolve hook for both hook paths: `require()` goes on to Node.js' resolution, where
 * oxc-node's CommonJS resolver takes it (it resolves from the requiring file and ignores a
 * `parentURL`), runtime helper imports resolve from this package, and everything else goes
 * through oxc-node.
 */
export function resolveWithOxcNode<
  Context extends { importAttributes?: unknown },
  Result extends ResolveFnOutput | Promise<ResolveFnOutput>,
>(
  oxcNode: OxcNodeBinding,
  specifier: string,
  context: Context,
  nextResolve: (specifier: string, context?: Context) => Result,
): Result | ResolveFnOutput {
  if (isCommonJsRequire(context)) {
    return nextResolve(specifier, context);
  }
  const helper = runtimeHelperSpecifier(specifier);
  if (helper) {
    const known = resolvedHelpers.get(helper);
    if (known) {
      return { ...known };
    }
    // Keep a copy: a hook of the user can change the result that it gets.
    const remember = (result: ResolveFnOutput) => {
      resolvedHelpers.set(helper, { ...result, shortCircuit: true });
    };
    const result = nextResolve(helper, { ...context, parentURL: HELPERS_PARENT_URL });
    if ('then' in result) {
      // The caller gets the error of a failed lookup, and the next import looks again.
      result.then(remember, () => {});
    } else {
      remember(result);
    }
    return result;
  }
  // `mock.module()` of `node:test` resolves with null attributes on Node.js 22 and 24.11.0. The
  // binding accepts only an object.
  return oxcNode.createResolve(
    specifier,
    context.importAttributes === null ? { ...context, importAttributes: {} } : context,
    nextResolve,
  );
}

// The mark of oxc-node's `register.mjs`: each copy of the loader hides its own handler.
const CJS_HANDLER: unique symbol = Symbol.for('@oxc-node/core:cjsHandler');

type CommonJsHandler = ((module: NodeJS.Module, filename: string) => void) & {
  [CJS_HANDLER]?: boolean;
};

/** The part of Node.js' `Module` that finds the file and the handler for a `require()`. */
export interface CommonJsLookup {
  _extensions: Partial<Record<string, CommonJsHandler>>;
  _resolveFilename: ResolveFilename;
}

/**
 * Hide the `.cjs` handler that `pirates` added to `Module._extensions` from Node.js, and from
 * nothing else, as oxc-node's `register.mjs` does.
 *
 * To link `import { x } from './lib.cjs'`, Node.js reads the export names of `lib.cjs`. It
 * follows `module.exports = require('./impl.cjs')` only to a file that the `.js` handler
 * loads, which includes each file whose extension has no handler. A `.cjs` file still gets
 * transformed, because `pirates` hooks the `.js` handler too.
 *
 * Other code needs the key and a function under it. Node.js and tsconfig-paths complete
 * `require('./impl')` with the keys, in their order. proxyquire wraps each handler and calls
 * the one it found, and Node.js must call the handler that it sets.
 *
 * The TypeScript and JSX handlers are not hidden, so Node.js does not follow a re-export of
 * such a file.
 *
 * `earlier` is the handler from before `pirates` added one. The handler of another tool stays
 * visible: `pirates` wrapped it, and the one for `.js` does not call it.
 */
export function hideCjsHandler(
  { _extensions: extensions }: Pick<CommonJsLookup, '_extensions'>,
  earlier: CommonJsHandler | undefined,
): void {
  let handler = extensions['.cjs'];
  if (!handler || (earlier && !earlier[CJS_HANDLER])) {
    return;
  }
  handler[CJS_HANDLER] = true;
  Object.defineProperty(extensions, '.cjs', {
    configurable: true,
    enumerable: true,
    get() {
      return handler?.[CJS_HANDLER] && util.getCallSites(2)[1]?.scriptName.startsWith('node:')
        ? undefined
        : handler;
    },
    set(value: CommonJsHandler | undefined) {
      handler = value;
    },
  });
}

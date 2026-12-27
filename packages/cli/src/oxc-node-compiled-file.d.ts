/** oxc-node has no declarations for this file. */
declare module '*/oxc-node/packages/core/compiled-file.mjs' {
  import type { LoadHook, register, RegisterHooksOptions, ResolveHook } from 'node:module';

  /** Whether `withLoader` or `adaptHooks` returned this code, for the `require()` hook to keep. */
  export function isComplete(code: string): boolean;

  /** Has the CommonJS loader find the module of a file that it runs for an ES module. */
  export function keepPath<ResolveFilename>(resolveFilename: ResolveFilename): ResolveFilename;

  /** Has the CommonJS loader run the files that this off-thread hook compiles to CommonJS. */
  export function withLoader(load: LoadHook): LoadHook;

  /** Has Node.js register the hooks of the user through `hook-adapter.mjs`, which hides the format. */
  export function adaptRegister(registerHook: typeof register): typeof register;

  /** Has this off-thread hook find the hook modules that `adaptRegister` asks for. */
  export function adaptResolve(resolve: ResolveHook): ResolveHook;

  /** Prepares the thread of `module.register()` for hook modules that `withLoader` handles. */
  export function installOnHookThread(): void;

  /** Hides the format that `withLoader` gives such a file from the in-thread hooks of the user. */
  export function adaptHooks(hooks: RegisterHooksOptions): RegisterHooksOptions;
}

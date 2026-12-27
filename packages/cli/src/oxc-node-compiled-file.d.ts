/** oxc-node has no declarations for this file. */
declare module '*/oxc-node/packages/core/compiled-file.mjs' {
  import type { LoadHook, ResolveHook } from 'node:module';

  /** Has the CommonJS loader run the files that this off-thread hook compiles to CommonJS. */
  export function withLoader(load: LoadHook): LoadHook;

  /** Has this off-thread hook find the hook modules that go through `hook-adapter.mjs`. */
  export function adaptResolve(resolve: ResolveHook): ResolveHook;
}

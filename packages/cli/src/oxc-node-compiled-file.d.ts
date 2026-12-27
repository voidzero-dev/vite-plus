/** oxc-node has no declarations for this file. */
declare module '*/oxc-node/packages/core/compiled-file.mjs' {
  import type { LoadHook, RegisterHooksOptions } from 'node:module';

  /** Whether `withLoader` or `adaptHooks` returned this code, for the `require()` hook to keep. */
  export function isComplete(code: string): boolean;

  /** Has the CommonJS loader find the module of a file that it runs for an ES module. */
  export function keepPath<ResolveFilename>(resolveFilename: ResolveFilename): ResolveFilename;

  /** Has the CommonJS loader run the files that this off-thread hook compiles to CommonJS. */
  export function withLoader(load: LoadHook): LoadHook;

  /** Hides the format that `withLoader` gives such a file from the in-thread hooks of the user. */
  export function adaptHooks(hooks: RegisterHooksOptions): RegisterHooksOptions;
}

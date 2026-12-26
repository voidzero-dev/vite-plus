// Finish the load of Vite and its Rolldown before the bundled tsdown loads
// Rolldown with a synchronous `require`. Node.js rejects a `require` of an ES
// module that a parallel `import('vite')` still loads
// (ERR_REQUIRE_ESM_RACE_CONDITION). `pack-bin.ts` has no parallel import, and
// loading all of Vite would slow down each `vp pack`.
// oxlint-disable-next-line import/no-unassigned-import -- Only the order of the module loads matters.
import 'vite';
import type { UserConfig as TsdownUserConfig } from '#tsdown';

export * from '#tsdown';

export interface PackUserConfig extends TsdownUserConfig {
  /**
   * Embed the variables with these prefixes in the bundle. The prefixes select
   * variables from `process.env` and from the files in `envFile`.
   * @default ['VITE_PACK_', 'TSDOWN_']
   */
  envPrefix?: string | Array<string>;
}

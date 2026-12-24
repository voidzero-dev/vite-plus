import type { UserConfig as TsdownUserConfig } from 'vite/pack';

export * from 'vite/pack';

export interface PackUserConfig extends TsdownUserConfig {
  /**
   * Embed the variables with these prefixes in the bundle. The prefixes select
   * variables from `process.env` and from the files in `envFile`.
   * @default ['VITE_PACK_', 'TSDOWN_']
   */
  envPrefix?: string | Array<string>;
}

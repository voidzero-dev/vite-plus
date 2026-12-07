import type { UserConfig as TsdownUserConfig } from 'vite/pack';

import { registerBundledTsrs } from './pack-dts.ts';

export * from 'vite/pack';

registerBundledTsrs();

export interface PackUserConfig extends TsdownUserConfig {
  /**
   * When loading env variables from `envFile`, only include variables with these prefixes.
   * @default ['VITE_PACK_', 'TSDOWN_']
   */
  envPrefix?: string | Array<string>;
}

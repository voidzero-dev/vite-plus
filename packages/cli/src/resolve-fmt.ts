import type { JsCommandResolvedResult } from '../binding/index.js';
import { withCompileCache } from './utils/compile-cache.ts';
import { configNodeEnv } from './utils/config-node-env.ts';
import { CONFIG_METADATA_ENV, DEFAULT_ENVS, resolveOxcBin } from './utils/constants.ts';

export async function fmt(): Promise<JsCommandResolvedResult> {
  return {
    binPath: resolveOxcBin('oxfmt'),
    // TODO: provide envs inference API
    envs: withCompileCache({
      ...DEFAULT_ENVS,
      // oxfmt loads vite.config.ts only to read the `fmt` block, so skip the
      // user's Vite plugin factory (lazyPlugins) while it evaluates the config.
      [CONFIG_METADATA_ENV]: '1',
      NODE_ENV: configNodeEnv(),
    }),
  };
}

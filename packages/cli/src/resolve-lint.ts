import { dirname, join } from 'node:path';

import type { JsCommandResolvedResult } from '../binding/index.js';
import { withCompileCache } from './utils/compile-cache.ts';
import { configNodeEnv } from './utils/config-node-env.ts';
import {
  CONFIG_METADATA_ENV,
  DEFAULT_ENVS,
  resolveBundled,
  resolveOxcBin,
} from './utils/constants.ts';
import { resolveLintBackendExecutable } from './utils/lint-backend-path.ts';

export { resolveWindowsLintBackendExecutable } from './utils/lint-backend-path.ts';

export async function lint(): Promise<JsCommandResolvedResult> {
  const binPath = resolveOxcBin('oxlint');
  const tsrsLintPath = resolveLintBackendExecutable(
    join(dirname(resolveBundled('tsrs/package.json')), 'bin', 'tsrs-lint'),
    import.meta.url,
  );
  return {
    binPath,
    // TODO: provide envs inference API
    envs: withCompileCache({
      ...DEFAULT_ENVS,
      // Oxlint uses this variable to find the type-aware backend, including tsrs-lint.
      OXLINT_TSGOLINT_PATH: tsrsLintPath,
      // oxlint loads vite.config.ts only to read the `lint` block, so skip the
      // user's Vite plugin factory (lazyPlugins) while it evaluates the config.
      [CONFIG_METADATA_ENV]: '1',
      NODE_ENV: configNodeEnv(),
    }),
  };
}

// Kept apart from define-config.ts, which imports Vite at the top level, so a
// command that imports resolve-vite-config.ts but only looks up config files
// (for example `vp create`) does not load Vite at startup.
import { rawConfigScope } from './raw-config-scope.ts';

/**
 * Run a config-metadata resolution (a `resolveConfig` call that loads the
 * user's config purely to read a non-plugin block) in the metadata scope, so
 * any `lazyPlugins` evaluated during it skips the plugin factory.
 *
 * The scope follows the async calls that `fn` starts and is shared by the ESM
 * and CommonJS copies of vite-plus. A build that runs in the same process at
 * the same time stays outside it and loads its plugins. The scope does not
 * reach child processes: resolvers for tools that load the config in their own
 * process set `CONFIG_METADATA_ENV` instead.
 */
export function withConfigMetadataResolution<T>(fn: () => Promise<T>): Promise<T> {
  return rawConfigScope.run('metadata', fn);
}

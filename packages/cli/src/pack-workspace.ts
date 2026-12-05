import fs from 'node:fs';
import path from 'node:path';

import { glob } from 'tinyglobby';
import type { InlineConfig, Workspace } from 'vite/pack';

/**
 * Mirrors tsdown's `DEFAULT_EXCLUDE_WORKSPACE`, so `vp pack` skips the same
 * directories when it expands the `workspace` option.
 */
const DEFAULT_EXCLUDE_WORKSPACE = [
  '**/node_modules/**',
  '**/dist/**',
  '**/test?(s)/**',
  '**/t?(e)mp/**',
];

function toPosix(value: string): string {
  return value.replaceAll('\\', '/');
}

/**
 * Expand the `workspace` option of a `pack` block into one config per matched
 * package.
 *
 * Upstream tsdown expands `workspace` in its internal `resolveWorkspace`, which
 * is only reachable through `resolveConfig`; tsdown's own CLI and `build()`
 * use that path. `vp pack` instead resolves each `pack` block itself with
 * `resolveUserConfig` (configuration comes from `vite.config.ts`, not
 * `tsdown.config.*`, and each config needs Vite+'s declaration-generator
 * selection), so the expansion is mirrored here:
 *
 * - `true` auto-detects nested `package.json` files (excluding the root), and a
 *   string or string array is the `include` glob.
 * - Every expanded config keeps `workspace` set, like upstream, so tsdown
 *   defaults its name from each package's `package.json` and logs it as the
 *   `[name]` label.
 * - Expanded configs without an `entry` are skipped, like upstream
 *   `resolveConfig`'s `!config.workspace || config.entry` filter, so a
 *   workspace root without an entry does not fail the build. Unlike upstream,
 *   a package that resolves to the default `src/index.ts` entry is kept, so
 *   plain packages still build.
 *
 * `workspace.config` (a per-package tsdown config file) is intentionally not
 * supported: `vp pack` reads configuration from `vite.config.ts` only.
 *
 * @throws When `workspace` is set but no package matches it, mirroring
 *   upstream's error.
 */
export async function expandWorkspaceConfigs(config: InlineConfig): Promise<Array<InlineConfig>> {
  const option = config.workspace;
  if (!option) {
    return [config];
  }
  let workspace: Workspace;
  if (option === true) {
    workspace = {};
  } else if (typeof option === 'string' || Array.isArray(option)) {
    workspace = { include: option };
  } else {
    workspace = option;
  }
  const { include = 'auto', exclude = DEFAULT_EXCLUDE_WORKSPACE } = workspace;
  const rootCwd = config.cwd ?? process.cwd();
  const directories =
    include === 'auto'
      ? (
          await glob('**/package.json', {
            ignore: exclude,
            cwd: rootCwd,
            expandDirectories: false,
          })
        )
          .filter((file) => file !== 'package.json')
          .map((file) => toPosix(path.resolve(rootCwd, file, '..')))
      : (
          await glob(include, {
            ignore: exclude,
            cwd: rootCwd,
            onlyDirectories: true,
            absolute: true,
            expandDirectories: false,
          })
        ).map((directory) => toPosix(path.resolve(directory)));
  if (directories.length === 0) {
    throw new Error('No workspace packages found, please check your config');
  }
  const expanded: Array<InlineConfig> = [];
  for (const cwd of directories) {
    const configForPackage: InlineConfig = { ...config, cwd };
    // Upstream drops workspace configs without an explicit `entry` before
    // resolution. `vp pack` additionally keeps packages that resolve to the
    // default `src/index.ts` entry, so a package with no per-package
    // configuration still builds like `vp pack` run inside it would.
    if (configForPackage.entry || fs.existsSync(path.join(cwd, 'src/index.ts'))) {
      expanded.push(configForPackage);
    }
  }
  return expanded;
}

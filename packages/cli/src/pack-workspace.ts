import fs from 'node:fs';
import path from 'node:path';

import { glob } from 'tinyglobby';
import type { InlineConfig, UserConfig, Workspace } from 'vite/pack';
import { mergeConfig } from 'vite/pack';

import { mergeFlags } from './pack-flags.ts';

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

export interface ExpandWorkspaceOptions {
  /**
   * CLI flags. They merge over the root and package `pack` blocks with
   * `mergeFlags`, so pass the root block without them.
   */
  flags?: InlineConfig;
  /**
   * Returns the `pack` configs from the package's own `vite.config.*`, or an
   * empty array when the package has none.
   */
  loadPackageConfigs?: (packageDir: string) => Promise<Array<UserConfig>>;
}

function normalizeWorkspace(option: NonNullable<InlineConfig['workspace']>): Workspace {
  if (option === true) {
    return {};
  }
  if (typeof option === 'string' || Array.isArray(option)) {
    return { include: option };
  }
  return option;
}

/**
 * Whether the config sets `entry` at the top level or in the override of one
 * format, as in `format: { esm: { entry: ['src/main.ts'] } }`.
 */
function hasEntry(config: InlineConfig): boolean {
  if (config.entry) {
    return true;
  }
  const { format } = config;
  return (
    typeof format === 'object' &&
    !Array.isArray(format) &&
    Object.values(format).some((overrides) => overrides?.entry)
  );
}

async function findWorkspacePackages(
  workspace: Workspace,
  rootCwd: string,
): Promise<Array<string>> {
  const { include = 'auto', exclude = DEFAULT_EXCLUDE_WORKSPACE } = workspace;
  if (include === 'auto') {
    const files = await glob('**/package.json', {
      ignore: exclude,
      cwd: rootCwd,
      expandDirectories: false,
    });
    return files
      .filter((file) => file !== 'package.json')
      .map((file) => toPosix(path.resolve(rootCwd, file, '..')));
  }
  const directories = await glob(include, {
    ignore: exclude,
    cwd: rootCwd,
    onlyDirectories: true,
    absolute: true,
    expandDirectories: false,
  });
  return directories.map((directory) => toPosix(path.resolve(directory)));
}

/**
 * Expand the `workspace` option of a `pack` block into one config per matched
 * package.
 *
 * tsdown expands `workspace` in its internal `resolveWorkspace`, which only
 * its `resolveConfig` calls, and that function reads `tsdown.config.*` files.
 * `vp pack` reads `pack` blocks from `vite.config.*` and resolves each one with
 * `resolveUserConfig`, so it repeats the expansion here with the same rules:
 *
 * - `true` finds every nested `package.json` (not the root one). A string or a
 *   string array is the `include` glob.
 * - For each package, the `pack` block of the package's own `vite.config.*`
 *   merges over the root block with tsdown's `mergeConfig`, where tsdown reads
 *   the package's `tsdown.config.*`. A package `pack` array gives one config
 *   per element. `workspace.config: false` skips the package configs.
 * - CLI flags merge over the package block. tsdown merges the package config
 *   over the flags, so there a package setting beats a flag.
 * - Each expanded config keeps `workspace` set, so tsdown takes the config
 *   name from the package's `package.json` and logs it as the `[name]` label.
 * - tsdown skips a package config without a top-level `entry`. `vp pack` also
 *   keeps a package with an `entry` for one format, or with tsdown's default
 *   `src/index.ts` entry.
 *
 * @throws When `workspace` matches no package, with tsdown's error message.
 */
export async function expandWorkspaceConfigs(
  config: InlineConfig,
  options: ExpandWorkspaceOptions = {},
): Promise<Array<InlineConfig>> {
  const { flags = {}, loadPackageConfigs } = options;
  // The flags can set `workspace` (`-W`), so read it after the merge.
  const rootConfig = mergeFlags(config, flags);
  if (!rootConfig.workspace) {
    return [rootConfig];
  }
  const workspace = normalizeWorkspace(rootConfig.workspace);
  if (typeof workspace.config === 'string') {
    throw new Error(
      '`pack.workspace.config` does not accept a file path in `vp pack`. Put package settings in the `pack` block of each package `vite.config.*`.',
    );
  }
  const directories = await findWorkspacePackages(workspace, rootConfig.cwd ?? process.cwd());
  if (directories.length === 0) {
    throw new Error('No workspace packages found, please check your config');
  }
  const expanded: Array<InlineConfig> = [];
  for (const directory of directories) {
    const packageConfigs =
      workspace.config === false || !loadPackageConfigs ? [] : await loadPackageConfigs(directory);
    for (const packageConfig of packageConfigs.length > 0 ? packageConfigs : [{}]) {
      const cwd = packageConfig.cwd ? path.resolve(directory, packageConfig.cwd) : directory;
      // The package block takes precedence over the root block, and CLI flags
      // take precedence over both, as they do outside workspace mode. Start from
      // the blocks without the flags: `mergeFlags` reads the `format` object of
      // the blocks, which a merged `--format` value replaces.
      const merged = mergeFlags(mergeConfig({ ...config }, { ...packageConfig, cwd }), flags);
      if (hasEntry(merged) || fs.existsSync(path.join(cwd, 'src/index.ts'))) {
        expanded.push(merged);
      }
    }
  }
  return expanded;
}

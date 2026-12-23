import fs from 'node:fs';
import path from 'node:path';

import type { InlineConfig, UserConfig, UserConfigFnContext } from 'vite/pack';
import { mergeConfig } from 'vite/pack';
import { resolveWorkspace } from 'vite/pack/internal';

import { mergeFlags } from './pack-flags.ts';

/** The entry that tsdown builds when a config sets no `entry`. */
const DEFAULT_ENTRY = 'src/index.ts';

function rejectBeforeResolution(name: string) {
  return () =>
    Promise.reject(
      new Error(`\`watch.${name}\` cannot be called before config resolution is complete.`),
    );
}

/**
 * `resolveWorkspace` passes its context only to `loadConfig`. The loader in
 * `expandWorkspaceConfigs` reads only `rootConfig`. Like tsdown's own context,
 * `watch` rejects until the configs are resolved.
 */
const LOADER_CONTEXT: UserConfigFnContext = {
  ci: false,
  watch: { restart: rejectBeforeResolution('restart'), close: rejectBeforeResolution('close') },
};

export interface ExpandWorkspaceOptions {
  /**
   * CLI flags. They merge over the root and package `pack` blocks with
   * `mergeFlags`, so pass the root block without them.
   */
  flags?: InlineConfig;
  /**
   * Returns the `pack` configs from the package's own `vite.config.*`, or an
   * empty array when the package has none. A config function in that file
   * receives `rootConfig`.
   */
  loadPackageConfigs?: (packageDir: string, rootConfig?: UserConfig) => Promise<Array<UserConfig>>;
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

function hasDefaultEntry(cwd: string): boolean {
  return fs.existsSync(path.join(cwd, DEFAULT_ENTRY));
}

/**
 * Expand the `workspace` option of a `pack` block into one config per matched
 * package with tsdown's `resolveWorkspace`.
 *
 * tsdown loads the `tsdown.config.*` of each package. `vp pack` loads the
 * `pack` block of the package's own `vite.config.*` instead, and keeps three
 * rules of its own:
 *
 * - CLI flags merge over the package block, as they do outside workspace mode.
 *   tsdown merges the package config over the flags, so there a package setting
 *   beats a flag.
 * - `--format` keeps the settings of the formats it selects (see `mergeFlags`).
 *   tsdown replaces the `format` object of the root config with the flag value.
 * - A package with tsdown's default `src/index.ts` entry builds. tsdown skips a
 *   package config without an `entry`.
 *
 * `workspace.config: false` skips the package configs.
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
  // `resolveWorkspace` merges the flags with `mergeConfig`, which replaces the
  // `format` object of the root block with a `--format` value. Leave that flag
  // to `mergeFlags`.
  const { format: _format, ...workspaceFlags } = flags;
  const workspaceRoot = { ...config, cwd: path.resolve(config.cwd ?? '') };
  const { configs } = await resolveWorkspace(workspaceRoot, workspaceFlags, LOADER_CONTEXT, {
    async loadConfig({ cwd: packageDir = process.cwd(), config: workspaceConfig }, context) {
      if (typeof workspaceConfig === 'string') {
        throw new Error(
          '`pack.workspace.config` does not accept a file path in `vp pack`. Put package settings in the `pack` block of each package `vite.config.*`.',
        );
      }
      const packageConfigs =
        workspaceConfig === false || !loadPackageConfigs
          ? []
          : await loadPackageConfigs(packageDir, {
              ...context.rootConfig,
              format: rootConfig.format,
            });
      const base = { ...context.rootConfig };
      // `resolveWorkspace` drops a config without an `entry` before tsdown
      // applies its default entry, so set the default here.
      const withDefaultEntry = (packageConfig: UserConfig): UserConfig => {
        const cwd = packageConfig.cwd ? path.resolve(packageDir, packageConfig.cwd) : packageDir;
        return hasEntry(mergeConfig(base, packageConfig)) || !hasDefaultEntry(cwd)
          ? packageConfig
          : { ...packageConfig, entry: [DEFAULT_ENTRY] };
      };
      return {
        configs: (packageConfigs.length > 0 ? packageConfigs : [{}]).map(withDefaultEntry),
      };
    },
  });
  return (
    configs
      // The package blocks merge over the flags in `resolveWorkspace`. Merge the
      // flags again so they take precedence over both blocks.
      .map((packageConfig) => mergeFlags(packageConfig, flags))
      // A `--format` value without settings for that format drops a per-format
      // entry, and then only tsdown's default entry is left.
      .filter(
        (packageConfig) =>
          hasEntry(packageConfig) || hasDefaultEntry(packageConfig.cwd ?? process.cwd()),
      )
  );
}

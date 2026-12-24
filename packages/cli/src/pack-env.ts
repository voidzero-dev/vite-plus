import path from 'node:path';
import { isRegExp } from 'node:util/types';

import { getEnvs } from '@voidzero-dev/vite-task-client';
import type { InlineConfig, UserConfig } from 'vite/pack';
import { mergeConfig } from 'vite/pack';
import { toArray } from 'vite/pack/internal';

import { readNearestPackageJson } from './utils/package.ts';

/**
 * tsdown's `filterConfig`, which it does not export: `--filter` selects a
 * config by its name or by its directory relative to the current directory.
 * In workspace mode, the name defaults to the one in `package.json`.
 */
function matchesFilter(
  { cwd, name, workspace }: UserConfig,
  filter: InlineConfig['filter'],
): boolean {
  if (!filter) {
    return true;
  }
  const configDir = path.resolve(cwd ?? '');
  const configName = name || (workspace ? readNearestPackageJson(configDir)?.name : undefined);
  const candidates = [path.relative(process.cwd(), configDir) || '.', configName].filter(
    (candidate) => typeof candidate === 'string',
  );
  return isRegExp(filter)
    ? candidates.some((candidate) => filter.test(candidate))
    : toArray(filter).some((pattern) => candidates.includes(pattern));
}

/** One config per format when `format` is an object with settings per format. */
function expandFormats(config: UserConfig): Array<UserConfig> {
  const { format } = config;
  return typeof format === 'object' && !Array.isArray(format)
    ? Object.values(format).map((settings) => mergeConfig(config, settings ?? {}))
    : [config];
}

/**
 * Copy the variables that match the env prefixes of a `pack` config from the
 * task runner to `process.env`, where tsdown reads them.
 *
 * A cached `vp run` task starts with a clean environment, so `vp pack` has to
 * ask for these variables. The runner then adds each prefix to the cache key.
 * Outside a task, there is no runner and `process.env` stays as it is.
 *
 * A config that `filter` excludes is not built, so its prefixes stay out of the
 * cache key.
 */
function loadRunnerEnvs(config: UserConfig, filter: InlineConfig['filter']): void {
  const prefixes = expandFormats(config)
    .filter((expanded) => matchesFilter(expanded, filter))
    .flatMap(({ envPrefix = 'TSDOWN_' }) => toArray(envPrefix)); // the default of tsdown
  for (const prefix of new Set(prefixes)) {
    for (const [name, value] of Object.entries(getEnvs({ prefix }))) {
      process.env[name] ??= value;
    }
  }
}

/**
 * Load the runner envs of `config` when tsdown resolves it.
 *
 * Other plugins can change the name, directory, or env prefixes of a config in
 * their `tsdownConfig` hook. tsdown calls these hooks in order before it applies
 * `--filter` and reads `process.env`, so the last plugin sees the final values.
 * tsdown appends the `plugins` of a format to the shared ones, so with settings
 * per format, the hook goes at the end of each format instead.
 */
export function addRunnerEnvsPlugin(config: InlineConfig, filter: InlineConfig['filter']): void {
  const plugin = {
    name: 'vite-plus:runner-envs',
    tsdownConfig: (merged: UserConfig) => loadRunnerEnvs(merged, filter),
  };
  const { format } = config;
  if (typeof format === 'object' && !Array.isArray(format)) {
    config.format = Object.fromEntries(
      Object.entries(format).map(([name, settings]) => [
        name,
        { ...settings, plugins: [settings?.plugins, plugin] },
      ]),
    );
  } else {
    config.plugins = [config.plugins, plugin];
  }
}

import { getEnvs } from '@voidzero-dev/vite-task-client';
import type { InlineConfig } from 'vite/pack';
import { toArray } from 'vite/pack/internal';

/** The env prefixes that tsdown uses for the formats of a `pack` config. */
function effectiveEnvPrefixes({ envPrefix, format }: InlineConfig): Set<string> {
  const values =
    typeof format === 'object' && !Array.isArray(format)
      ? Object.values(format).map((settings) => settings?.envPrefix ?? envPrefix)
      : [envPrefix];
  return new Set(values.flatMap((value) => toArray(value)));
}

/**
 * Copy the variables that match the env prefixes of a `pack` config from the
 * task runner to `process.env`, where tsdown reads them.
 *
 * A cached `vp run` task starts with a clean environment, so `vp pack` has to
 * ask for these variables. The runner then adds each prefix to the cache key.
 * Outside a task, there is no runner and `process.env` stays as it is.
 */
export function loadRunnerEnvs(config: InlineConfig): void {
  for (const prefix of effectiveEnvPrefixes(config)) {
    for (const [name, value] of Object.entries(getEnvs({ prefix }))) {
      process.env[name] ??= value;
    }
  }
}

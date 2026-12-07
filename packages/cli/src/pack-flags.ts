import type { InlineConfig } from 'vite/pack';
import { mergeConfig } from 'vite/pack';

/** A value cac parses from the command line. */
export type CliFlagValue = string | number | boolean | undefined | Array<CliFlagValue> | CliFlags;

/** Parsed command-line options, nested at each dot of a flag name. */
export interface CliFlags {
  [key: string]: CliFlagValue;
}

/**
 * Options whose nested keys are user-defined values (environment variable
 * names, module ids, entry names, ...) instead of option names.
 */
const VERBATIM_KEYS = new Set([
  'alias',
  'define',
  'entry',
  'env',
  'loader',
  'inputOptions.moduleTypes',
  'outputOptions.globals',
]);

/**
 * cac camel-cases only the first segment of a dotted flag, so
 * `--deps.never-bundle` is parsed as `deps['never-bundle']` while the config
 * expects `deps.neverBundle`. Camel-case the remaining segments, leaving the
 * keys of {@link VERBATIM_KEYS} untouched, as tsdown's own CLI does.
 */
export function camelizeFlags(flags: CliFlags, path = ''): void {
  for (const key of Object.keys(flags)) {
    const camelKey = key.replaceAll(
      /([a-z])-([a-z])/g,
      (_, prev: string, next: string) => prev + next.toUpperCase(),
    );
    const value = flags[key];
    const childPath = path ? `${path}.${camelKey}` : camelKey;
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !VERBATIM_KEYS.has(childPath)
    ) {
      camelizeFlags(value, childPath);
    }
    if (camelKey !== key) {
      if (!(camelKey in flags)) {
        flags[camelKey] = value;
      }
      delete flags[key];
    }
  }
}

/** tsdown's `normalizeFormat`, so `es`, `esm`, and `module` name one format. */
function normalizeFormat(format: string): string {
  switch (format) {
    case 'es':
    case 'esm':
    case 'module':
      return 'es';
    case 'cjs':
    case 'commonjs':
      return 'cjs';
    default:
      return format;
  }
}

/**
 * Merge CLI flags into a `pack` block with tsdown's `mergeConfig`, so a nested
 * flag such as `--env.KEY` adds to the block's object.
 *
 * `mergeConfig` replaces an object-form `format` with the `--format` value and
 * drops the overrides of each format, such as `format.esm.entry`. tsdown does
 * the same. `vp pack` keeps the overrides of each format that `--format`
 * selects, matched by tsdown's format aliases.
 */
export function mergeFlags(config: InlineConfig, flags: InlineConfig): InlineConfig {
  // Spread first, as tsdown does for config files: the merge drops non-plain objects.
  const merged = mergeConfig({ ...config }, flags);
  const { format } = config;
  if (
    typeof format !== 'object' ||
    Array.isArray(format) ||
    (typeof flags.format !== 'string' && !Array.isArray(flags.format))
  ) {
    return merged;
  }
  // `--format esm,cjs` and a repeated `--format` both select several formats.
  const selected = (Array.isArray(flags.format) ? flags.format : [flags.format])
    .flatMap((value: string) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean);
  const overrides = Object.entries(format);
  merged.format = Object.fromEntries(
    selected.map((name) => [
      name,
      overrides.find(([key]) => normalizeFormat(key) === normalizeFormat(name))?.[1] ?? {},
    ]),
  );
  return merged;
}

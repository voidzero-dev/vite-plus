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

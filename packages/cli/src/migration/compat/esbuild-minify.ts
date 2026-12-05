/** Build options that run esbuild when set to `'esbuild'`. Vite 8 no longer
 * installs esbuild, so each one fails the build until the project adds it. */
export const ESBUILD_MINIFIER_OPTIONS = ['minify', 'cssMinify'] as const;

export type EsbuildMinifierOption = (typeof ESBUILD_MINIFIER_OPTIONS)[number];

/** The `esbuild` settings that each minifier option passes to esbuild. The
 * built-in minifiers do not read them. `supported` stops esbuild from emitting
 * the syntax that it disables. */
export const ESBUILD_MINIFY_SETTINGS: Record<EsbuildMinifierOption, ReadonlySet<string>> = {
  minify: new Set([
    'charset',
    'drop',
    'dropLabels',
    'ignoreAnnotations',
    'keepNames',
    'legalComments',
    'lineLimit',
    'mangleCache',
    'mangleProps',
    'mangleQuoted',
    'minifyIdentifiers',
    'minifySyntax',
    'minifyWhitespace',
    'pure',
    'reserveProps',
    'supported',
  ]),
  cssMinify: new Set([
    'charset',
    'legalComments',
    'minifyIdentifiers',
    'minifySyntax',
    'minifyWhitespace',
  ]),
};

// Vite 7 and 8 add these values to the resolved `esbuild` option.
const VITE_ESBUILD_DEFAULTS = new Map([
  ['charset', 'utf8'],
  ['legalComments', 'none'],
]);

interface BuildOptions {
  minify?: unknown;
  cssMinify?: unknown;
}

/** A minifier option that selects esbuild, and the config path that sets it. */
export interface EsbuildMinifierUse {
  option: EsbuildMinifierOption;
  /** `build.<option>`, or `environments.<name>.build.<option>`. */
  path: string;
}

/** What the resolved config of a project selects for minification. */
export interface ResolvedEsbuildMinify {
  /** Minifier options that select esbuild, at the top level or in an environment. */
  minifiers: Array<EsbuildMinifierUse>;
  /** esbuild minify settings with a value other than the Vite default. */
  settings: Array<string>;
}

const BUILT_IN_MINIFIER: Record<EsbuildMinifierOption, string> = {
  minify: 'Oxc',
  cssMinify: 'Lightning CSS',
};

/** Name the Vite 8 default minifiers that replace esbuild for `options`. */
export function builtInMinifiers(options: ReadonlyArray<EsbuildMinifierOption>): string {
  return ESBUILD_MINIFIER_OPTIONS.flatMap((option) =>
    options.includes(option) ? [BUILT_IN_MINIFIER[option]] : [],
  ).join(' and ');
}

export function isEsbuildMinifierOption(value: unknown): value is EsbuildMinifierOption {
  return ESBUILD_MINIFIER_OPTIONS.some((option) => option === value);
}

export function isEsbuildMinifierUse(value: unknown): value is EsbuildMinifierUse {
  return (
    typeof value === 'object' &&
    value !== null &&
    'option' in value &&
    isEsbuildMinifierOption(value.option) &&
    'path' in value &&
    typeof value.path === 'string'
  );
}

export function isEsbuildMinifySetting(name: string): boolean {
  return ESBUILD_MINIFIER_OPTIONS.some((option) => ESBUILD_MINIFY_SETTINGS[option].has(name));
}

/**
 * Read the esbuild minifiers and minify settings from a resolved config. Vite
 * resolves `build` from the top-level option only, and each environment
 * inherits it. The environment values are the effective ones. The top-level
 * path covers them when it selects esbuild and an environment still uses it.
 * Otherwise each environment that selects esbuild gets its own path.
 */
export function resolvedEsbuildMinify(config: {
  build?: BuildOptions;
  environments?: Record<string, { build?: BuildOptions } | undefined>;
  esbuild?: unknown;
}): ResolvedEsbuildMinify {
  const esbuild =
    typeof config.esbuild === 'object' && config.esbuild !== null ? config.esbuild : {};
  return {
    minifiers: ESBUILD_MINIFIER_OPTIONS.flatMap((option) => {
      const environments = Object.entries(config.environments ?? {});
      const users = environments.filter(
        ([, environment]) => environment?.build?.[option] === 'esbuild',
      );
      if (config.build?.[option] === 'esbuild' && (environments.length === 0 || users.length > 0)) {
        return [{ option, path: `build.${option}` }];
      }
      return users.map(([name]) => ({ option, path: `environments.${name}.build.${option}` }));
    }),
    settings: Object.entries(esbuild).flatMap(([name, value]) =>
      isEsbuildMinifySetting(name) &&
      value !== undefined &&
      value !== VITE_ESBUILD_DEFAULTS.get(name)
        ? [name]
        : [],
    ),
  };
}

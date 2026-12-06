/** Build options that run esbuild when set to `'esbuild'`. Vite 8 no longer
 * installs esbuild, so each one fails the build until the project adds it. */
export const ESBUILD_MINIFIER_OPTIONS = ['minify', 'cssMinify'] as const;

export type EsbuildMinifierOption = (typeof ESBUILD_MINIFIER_OPTIONS)[number];

/** The `esbuild` settings that each minifier option passes to esbuild. The
 * built-in minifiers do not read them. `supported` stops esbuild from emitting
 * the syntax that it disables. Vite 8 runs esbuild on each chunk only for
 * `build.minify: 'esbuild'`, so `banner`, `footer`, and `define` apply to each
 * chunk only then. Oxc applies `define` only to TypeScript and JSX modules. */
export const ESBUILD_MINIFY_SETTINGS: Record<EsbuildMinifierOption, ReadonlySet<string>> = {
  minify: new Set([
    'banner',
    'charset',
    'define',
    'drop',
    'dropLabels',
    'footer',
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

/** A minifier option that a build of the resolved config runs with esbuild. */
export interface EsbuildMinifierState {
  option: EsbuildMinifierOption;
  /** The top-level `build` option selects esbuild. */
  topLevel: boolean;
  /** The environments that use esbuild. Empty when the config has none. */
  environments: Array<string>;
}

/** What the resolved config of a project selects for minification. */
export interface ResolvedEsbuildMinify {
  minifiers: Array<EsbuildMinifierState>;
  /** esbuild minify settings that the config or a plugin supplies. */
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

export function isEsbuildMinifierState(value: unknown): value is EsbuildMinifierState {
  return (
    typeof value === 'object' &&
    value !== null &&
    'option' in value &&
    isEsbuildMinifierOption(value.option) &&
    'topLevel' in value &&
    typeof value.topLevel === 'boolean' &&
    'environments' in value &&
    Array.isArray(value.environments) &&
    value.environments.every((name: unknown) => typeof name === 'string')
  );
}

/**
 * The config paths to change for a minifier state. Each environment inherits
 * the top-level option unless it sets its own, so a top-level esbuild minifier
 * covers the environments that use esbuild.
 */
export function esbuildMinifierPaths({
  option,
  topLevel,
  environments,
}: EsbuildMinifierState): Array<EsbuildMinifierUse> {
  return topLevel
    ? [{ option, path: `build.${option}` }]
    : environments.map((name) => ({ option, path: `environments.${name}.build.${option}` }));
}

export function isEsbuildMinifySetting(name: string): boolean {
  return ESBUILD_MINIFIER_OPTIONS.some((option) => ESBUILD_MINIFY_SETTINGS[option].has(name));
}

/**
 * Read the esbuild minifiers from a resolved config, and the minify settings
 * from `esbuild`. Vite resolves `build` from the top-level option only, and
 * each environment inherits it. The environment values are the effective
 * ones, so an option counts only when an environment uses esbuild. Pass the
 * `esbuild` option that the config and its plugins supply: Vite adds
 * `charset` and `legalComments` to the resolved option, so a user value that
 * matches those defaults is visible only before Vite resolves it.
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
      const topLevel = config.build?.[option] === 'esbuild';
      if (!config.environments) {
        return topLevel ? [{ option, topLevel, environments: [] }] : [];
      }
      const environments = Object.entries(config.environments).flatMap(([name, environment]) =>
        environment?.build?.[option] === 'esbuild' ? [name] : [],
      );
      return environments.length > 0 ? [{ option, topLevel, environments }] : [];
    }),
    settings: Object.entries(esbuild).flatMap(([name, value]) =>
      isEsbuildMinifySetting(name) && value !== undefined ? [name] : [],
    ),
  };
}

/**
 * Add the SSR environment of a separate `vite build --ssr` build. That build
 * resolves the config with `build.ssr`, so its SSR environment can inherit a
 * top-level esbuild minifier that the client build overrides.
 */
export function withSsrBuild(
  client: ResolvedEsbuildMinify,
  ssr: ResolvedEsbuildMinify,
): ResolvedEsbuildMinify {
  return {
    minifiers: ESBUILD_MINIFIER_OPTIONS.flatMap((option) => {
      const state = client.minifiers.find((minifier) => minifier.option === option);
      const ssrState = ssr.minifiers.find((minifier) => minifier.option === option);
      if (!ssrState?.environments.includes('ssr') || state?.environments.includes('ssr')) {
        return state ? [state] : [];
      }
      return [
        {
          option,
          topLevel: (state?.topLevel ?? false) || ssrState.topLevel,
          environments: [...(state?.environments ?? []), 'ssr'],
        },
      ];
    }),
    settings: [...new Set([...client.settings, ...ssr.settings])],
  };
}

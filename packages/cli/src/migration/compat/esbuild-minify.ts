/** Build options that run esbuild when set to `'esbuild'`. Vite 8 no longer
 * installs esbuild, so each one fails the build until the project adds it. */
export const ESBUILD_MINIFIER_OPTIONS = ['minify', 'cssMinify'] as const;

export type EsbuildMinifierOption = (typeof ESBUILD_MINIFIER_OPTIONS)[number];

interface BuildOptions {
  minify?: unknown;
  cssMinify?: unknown;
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

/** The minifier options that select esbuild in a resolved config, at the top
 * level or in any environment. */
export function resolvedEsbuildMinifiers(config: {
  build?: BuildOptions;
  environments?: Record<string, { build?: BuildOptions } | undefined>;
}): Array<EsbuildMinifierOption> {
  const builds = [
    config.build,
    ...Object.values(config.environments ?? {}).map((environment) => environment?.build),
  ];
  return ESBUILD_MINIFIER_OPTIONS.filter((option) =>
    builds.some((build) => build?.[option] === 'esbuild'),
  );
}

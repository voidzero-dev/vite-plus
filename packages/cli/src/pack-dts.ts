/**
 * Declaration generator selection for `vp pack`.
 *
 * Use the `tsrs` compiler that Vite+ ships for linting when TypeScript is
 * missing or is 7.0. The declaration plugin dropped the TypeScript 7.0 CLI
 * backend, and the native declaration API starts with TypeScript 7.1.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { resolveBundled } from './utils/constants.ts';
import { parseJsonObject } from './utils/json-value.ts';
import { findNearestTsconfig, readTsconfigBooleanOption } from './utils/tsconfig.ts';

/**
 * The declaration plugin prints this notice the first time it runs `tsrs`.
 * Under `failOnWarn` it fails a build that emitted correctly, so it is
 * suppressed when Vite+ selects `tsrs`. An info line replaces it.
 */
export const TSRS_EXPERIMENTAL_WARNING = /^tsrs support is (?:highly )?experimental\b/;

export type SuppressWarnings =
  | string
  | RegExp
  | Array<string | RegExp>
  | ((message: string) => boolean);

/**
 * The declaration plugin options that the selection reads or sets. The bundled
 * plugin's own types describe the full set.
 */
export interface DtsGeneratorOptions {
  generator?: unknown;
  cwd?: string;
  tsconfig?: string | boolean;
  compilerOptions?: { isolatedDeclarations?: unknown };
  tsconfigRaw?: object;
  customLanguages?: ReadonlyArray<unknown>;
  tsc?: { vue?: unknown };
  /** Deprecated alias of `tsc.vue`. */
  vue?: unknown;
  tsrs?: { moduleUrl?: string };
}

/** The resolved tsdown config fields that the selection reads. */
export interface DtsGeneratorConfig<T extends DtsGeneratorOptions> {
  cwd: string;
  tsconfig: false | string;
  dts: false | T;
}

export interface DtsGeneratorEnvironment {
  /** Resolve `typescript` from the declaration plugin and read its version when available. */
  resolveTypeScript(): { path: string; version?: string } | undefined;
  /** Returns the `file://` URL of the `tsrs` package that `vite-plus` ships. */
  tsrsModuleUrl(): string;
}

export type DtsGeneratorSelection<T extends DtsGeneratorOptions> =
  /** Declarations are off, or upstream keeps its selection. */
  | { kind: 'unchanged'; dts: false | T; typescriptPath?: string }
  /** The user selected `tsrs`. `bundled` means that Vite+ filled the missing `moduleUrl`. */
  | { kind: 'explicit-tsrs'; dts: T; bundled: boolean }
  /** Vite+ selected `tsrs` automatically. `bundled` as above. */
  | { kind: 'tsrs'; dts: T; bundled: boolean; reason: 'missing' | 'typescript-7.0' };

/**
 * The environment of the installed `vite-plus`. The declaration plugin is
 * bundled into core's `vite/pack` and resolves `typescript` relative to
 * itself, so the lookup starts there and not at the project root.
 */
export function createDtsGeneratorEnvironment(): DtsGeneratorEnvironment {
  return {
    resolveTypeScript() {
      const require = createRequire(import.meta.resolve('vite/pack'));
      for (const specifier of ['typescript/package.json', 'typescript']) {
        try {
          const file = require.resolve(specifier);
          if (specifier === 'typescript') {
            return { path: file };
          }
          const { version } = parseJsonObject(fs.readFileSync(file, 'utf8'), file);
          return { path: file, version: typeof version === 'string' ? version : undefined };
        } catch {
          // Try the next specifier. TypeScript 7 may not export `package.json`.
        }
      }
      return undefined;
    },
    tsrsModuleUrl() {
      return pathToFileURL(resolveBundled('tsrs')).href;
    },
  };
}

/** The version of the `tsrs` package that `vite-plus` ships. */
export function bundledTsrsVersion(): string {
  const file = resolveBundled('tsrs/package.json');
  const { version } = parseJsonObject(fs.readFileSync(file, 'utf8'), file);
  if (typeof version !== 'string') {
    throw new TypeError(`Expected a version in ${file}`);
  }
  return version;
}

/**
 * Whether Vite+ supplies its own `tsrs` when `tsrs` runs for a `pack.dts` value.
 * That is the case without a user `dts.tsrs.moduleUrl`, when the value selects
 * no generator or `generator: 'tsrs'`.
 */
export function usesBundledTsrs(dts: boolean | string | DtsGeneratorOptions | undefined): boolean {
  if (typeof dts !== 'object') {
    return true;
  }
  return (
    dts.tsrs?.moduleUrl === undefined && (dts.generator === undefined || dts.generator === 'tsrs')
  );
}

/** Adds {@link TSRS_EXPERIMENTAL_WARNING} to a `suppressWarnings` value and keeps its entries. */
export function withTsrsWarningSuppressed(
  suppressWarnings: SuppressWarnings | undefined,
): SuppressWarnings {
  if (suppressWarnings === undefined) {
    return TSRS_EXPERIMENTAL_WARNING;
  }
  if (typeof suppressWarnings === 'function') {
    return (message) => TSRS_EXPERIMENTAL_WARNING.test(message) || suppressWarnings(message);
  }
  return [
    ...(Array.isArray(suppressWarnings) ? suppressWarnings : [suppressWarnings]),
    TSRS_EXPERIMENTAL_WARNING,
  ];
}

function withTsrsModuleUrl<T extends DtsGeneratorOptions>(dts: T, env: DtsGeneratorEnvironment): T {
  if (dts.tsrs?.moduleUrl !== undefined) {
    return dts;
  }
  return { ...dts, tsrs: { ...dts.tsrs, moduleUrl: env.tsrsModuleUrl() } };
}

/**
 * Selects the declaration generator for one resolved tsdown config.
 *
 * Throws when Vite+ would select `tsrs` but the config sets compiler options
 * that native generators do not apply to the program.
 */
export function selectDtsGenerator<T extends DtsGeneratorOptions>(
  config: DtsGeneratorConfig<T>,
  env: DtsGeneratorEnvironment,
): DtsGeneratorSelection<T> {
  const { dts } = config;
  if (dts === false) {
    return { kind: 'unchanged', dts };
  }
  if (dts.generator === 'tsrs') {
    return {
      kind: 'explicit-tsrs',
      dts: withTsrsModuleUrl(dts, env),
      bundled: dts.tsrs?.moduleUrl === undefined,
    };
  }
  if (dts.generator !== undefined || usesCustomLanguages(dts)) {
    return { kind: 'unchanged', dts };
  }

  const typescript = env.resolveTypeScript();
  if (typescript && !typescript.version?.startsWith('7.0.')) {
    return { kind: 'unchanged', dts, typescriptPath: typescript.path };
  }

  // Native generators need a tsconfig file. Without one, keep the upstream error.
  const tsconfigPath = resolveDtsTsconfig(config, dts);
  if (tsconfigPath === undefined) {
    return { kind: 'unchanged', dts };
  }

  // Upstream selects Oxc for isolated declarations, which works without TypeScript.
  const isolatedDeclarations =
    dts.compilerOptions?.isolatedDeclarations ?? readIsolatedDeclarations(tsconfigPath);
  // `undefined` means that the tsconfig chain could not be read. Upstream reports that error.
  if (isolatedDeclarations !== false) {
    return { kind: 'unchanged', dts };
  }

  const overrides = (['compilerOptions', 'tsconfigRaw'] as const).filter(
    (key) => Object.keys(dts[key] ?? {}).length > 0,
  );
  if (overrides.length > 0) {
    const names = overrides.map((key) => `\`dts.${key}\``).join(' and ');
    const condition = typescript ? 'with TypeScript 7.0' : 'without `typescript`';
    const compiler = dts.tsrs?.moduleUrl === undefined ? 'bundled tsrs' : 'tsrs';
    const alternative = typescript ? 'install TypeScript 5 or 6' : 'install `typescript`';
    throw new Error(
      `${names} cannot be used ${condition}. ` +
        `The ${compiler} declaration generator reads compiler options only from the tsconfig file. ` +
        `Move these options into ${tsconfigPath}, or ${alternative}.`,
    );
  }

  return {
    kind: 'tsrs',
    reason: typescript ? 'typescript-7.0' : 'missing',
    dts: withTsrsModuleUrl({ ...dts, generator: 'tsrs' }, env),
    bundled: dts.tsrs?.moduleUrl === undefined,
  };
}

function usesCustomLanguages(dts: DtsGeneratorOptions): boolean {
  return !!dts.tsc?.vue || !!dts.vue || (dts.customLanguages?.length ?? 0) > 0;
}

/**
 * Returns the tsconfig file that the declaration plugin loads. tsdown passes
 * its resolved `tsconfig` to the plugin, and `dts.tsconfig` overrides it.
 */
function resolveDtsTsconfig(
  config: Pick<DtsGeneratorConfig<DtsGeneratorOptions>, 'cwd' | 'tsconfig'>,
  dts: DtsGeneratorOptions,
): string | undefined {
  const cwd = dts.cwd ?? config.cwd;
  const tsconfig = dts.tsconfig ?? config.tsconfig;
  if (tsconfig === false) {
    return undefined;
  }
  if (typeof tsconfig === 'string') {
    const file = path.resolve(cwd, tsconfig);
    return fs.existsSync(file) ? file : undefined;
  }
  return findNearestTsconfig(cwd);
}

/**
 * Reads the effective `compilerOptions.isolatedDeclarations` of a tsconfig,
 * including `extends`. Returns `undefined` when a file in the chain cannot be
 * read or resolved, or when the chain has a cycle.
 */
export function readIsolatedDeclarations(tsconfigPath: string): boolean | undefined {
  return readTsconfigBooleanOption(tsconfigPath, 'isolatedDeclarations');
}

/**
 * Declaration generator selection for `vp pack`.
 *
 * When a build needs declarations and the declaration plugin cannot load
 * `typescript`, select the `tsrs` generator with the `tsrs` package that
 * `vite-plus` ships for `vp lint` and `vp check`. Upstream reports "TypeScript
 * is not installed" in that case, so builds that work today are unchanged.
 * An explicit `tsgo` generator instead keeps upstream selection, but points
 * `tsgo.moduleUrl` at the packed project's `typescript` when only that
 * compiler supports native declarations and the plugin's own resolution does
 * not. Every other case keeps the upstream selection. See
 * `rfcs/tsdown-native-declarations.md`.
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
export const TSRS_EXPERIMENTAL_WARNING = /^tsrs support is highly experimental\b/;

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
  tsgo?: { moduleUrl?: string };
}

/** The resolved tsdown config fields that the selection reads. */
export interface DtsGeneratorConfig<T extends DtsGeneratorOptions> {
  cwd: string;
  tsconfig: false | string;
  dts: false | T;
}

export interface DtsGeneratorEnvironment {
  /** Returns the path of `typescript` as the declaration plugin resolves it, if it resolves. */
  resolveTypeScript(): string | undefined;
  /**
   * Returns the path of `typescript` as the packed project resolves it from `cwd`, if it
   * resolves. The project can resolve a different instance than the plugin: pnpm provisions
   * one core peer instance per distinct `typescript` version in the workspace.
   */
  resolveProjectTypeScript(cwd: string): string | undefined;
  /**
   * Whether the `typescript` at `typescriptPath` exposes the declaration emit API that the
   * `tsgo` generator loads, mirroring the plugin's `tryLoadTsgoApi` check. TypeScript 6 and
   * the CLI-only 7.0 line do not.
   */
  supportsTsgoDeclarations(typescriptPath: string): boolean;
  /** Returns the `file://` URL of the `tsrs` package that `vite-plus` ships. */
  tsrsModuleUrl(): string;
}

export type DtsGeneratorSelection<T extends DtsGeneratorOptions> =
  /** Declarations are off, or upstream keeps its selection. */
  | { kind: 'unchanged'; dts: false | T; typescriptPath?: string }
  /** The user selected `tsrs`. `bundled` means that Vite+ filled the missing `moduleUrl`. */
  | { kind: 'explicit-tsrs'; dts: T; bundled: boolean }
  /** Vite+ selected `tsrs` because `typescript` did not resolve. `bundled` as above. */
  | { kind: 'tsrs'; dts: T; bundled: boolean };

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
          return require.resolve(specifier);
        } catch {
          // Try the next specifier. TypeScript 7 may not export `package.json`.
        }
      }
      return undefined;
    },
    resolveProjectTypeScript(cwd: string) {
      const require = createRequire(path.join(cwd, 'package.json'));
      for (const specifier of ['typescript', 'typescript/package.json']) {
        try {
          return require.resolve(specifier);
        } catch {
          // Try the next specifier. TypeScript 7 may not export `package.json`.
        }
      }
      return undefined;
    },
    supportsTsgoDeclarations(typescriptPath) {
      return typeScriptSupportsTsgoDeclarations(typescriptPath);
    },
    tsrsModuleUrl() {
      return pathToFileURL(resolveBundled('tsrs')).href;
    },
  };
}

/**
 * Whether the `typescript` package that `typescriptPath` belongs to exposes the
 * declaration emit API the `tsgo` generator needs. Mirrors the bundled
 * plugin's `tryLoadTsgoApi`: resolve `typescript/async` from the compiler and
 * check `Program.prototype.getDeclarationEmit`. TypeScript 6 does not export
 * `typescript/async`; the CLI-only TypeScript 7.0 exports it without the API.
 */
export function typeScriptSupportsTsgoDeclarations(typescriptPath: string): boolean {
  let apiPath: string | undefined;
  try {
    apiPath = createRequire(typescriptPath).resolve('typescript/async');
  } catch {
    return false;
  }
  const api: unknown = createRequire(import.meta.url)(apiPath);
  if (typeof api !== 'object' || api === null || !('Program' in api)) {
    return false;
  }
  // `Program` is a class, so `typeof` reports `function`, not `object`.
  const program: unknown = api.Program;
  if (
    (typeof program !== 'object' && typeof program !== 'function') ||
    program === null ||
    !('prototype' in program)
  ) {
    return false;
  }
  const prototype: unknown = program.prototype;
  return (
    (typeof prototype === 'object' || typeof prototype === 'function') &&
    prototype !== null &&
    'getDeclarationEmit' in prototype &&
    typeof prototype.getDeclarationEmit === 'function'
  );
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
 * Points an explicit `tsgo` generator at the packed project's `typescript` when only that
 * compiler supports native declarations.
 *
 * The declaration plugin resolves `typescript` from its own core instance, so a task
 * synthesized by `vp run` from the workspace root, or a root `vp pack` run inside a
 * package, loads the root compiler while the package's own `vp pack` loads its own
 * (pnpm provisions one core peer instance per `typescript` version). `vp migrate` upgrades
 * the package that supplies the compiler, so follow the project when its compiler works
 * and the plugin's does not. A user `tsgo.moduleUrl` and a compiler without the
 * declaration API stay untouched.
 */
function withProjectTsgoModuleUrl<T extends DtsGeneratorOptions>(
  config: DtsGeneratorConfig<T>,
  dts: T,
  env: DtsGeneratorEnvironment,
): T {
  if (dts.tsgo?.moduleUrl !== undefined) {
    return dts;
  }
  const projectTypeScript = env.resolveProjectTypeScript(dts.cwd ?? config.cwd);
  if (projectTypeScript === undefined) {
    return dts;
  }
  const coreTypeScript = env.resolveTypeScript();
  if (coreTypeScript === projectTypeScript || !env.supportsTsgoDeclarations(projectTypeScript)) {
    return dts;
  }
  if (coreTypeScript !== undefined && env.supportsTsgoDeclarations(coreTypeScript)) {
    return dts;
  }
  return { ...dts, tsgo: { ...dts.tsgo, moduleUrl: pathToFileURL(projectTypeScript).href } };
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
  if (dts.generator === 'tsgo') {
    return { kind: 'unchanged', dts: withProjectTsgoModuleUrl(config, dts, env) };
  }
  if (dts.generator !== undefined || usesCustomLanguages(dts)) {
    return { kind: 'unchanged', dts };
  }

  const typescriptPath = env.resolveTypeScript();
  if (typescriptPath !== undefined) {
    return { kind: 'unchanged', dts, typescriptPath };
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
    throw new Error(
      `${names} cannot be used without \`typescript\`. ` +
        'The bundled tsrs declaration generator reads compiler options only from the tsconfig file. ' +
        `Move these options into ${tsconfigPath}, or install \`typescript\`.`,
    );
  }

  return {
    kind: 'tsrs',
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

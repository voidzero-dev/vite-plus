#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import module from 'node:module';
import path from 'node:path';

import type {
  InlineConfig,
  Logger,
  ResolvedConfig,
  TsdownHandle,
  UserConfig,
  UserConfigFnContext,
} from '#tsdown';
import { buildWithConfigs, enableDebug, globalLogger, resolveUserConfig, Rolldown } from '#tsdown';
import { camelizeFlags, createConcurrencyExecutor } from '#tsdown/internal';
import { cac } from 'cac';

import { loadUserConfig } from './load-user-config.ts';
import { resolvePackConfig, resolvePackFunction } from './pack-config.ts';
import {
  bundledTsrsVersion,
  createDtsGeneratorEnvironment,
  selectDtsGenerator,
  usesBundledTsrs,
  withTsrsWarningSuppressed,
} from './pack-dts.ts';
import { addRunnerEnvsPlugin } from './pack-env.ts';
import { mergeFlags } from './pack-flags.ts';
import { describeRolldownMismatch } from './pack-rolldown-range.ts';
import { expandWorkspaceConfigs } from './pack-workspace.ts';
import { rawConfigScope } from './raw-config-scope.ts';
import { muteSlowConfigNote } from './slow-config-note.ts';
import { parseJsonObject } from './utils/json-value.ts';
import { findViteConfig } from './utils/vite-config-lookup.ts';

// Matches a `.d.ts` / `.d.mts` / `.d.cts` importer.
const RE_DTS = /\.d\.[cm]?ts$/;
// Bare specifier for postcss / lightningcss / vitest / `@vitest/*` /
// vite-plus (root or any subpath).
const EXTERNAL_DTS_PKG_RE = /^(?:postcss|lightningcss|vitest|@vitest\/[^/]+|vite-plus)(?:\/|$)/;

/**
 * Rolldown plugin that keeps `postcss` / `lightningcss` / `vitest` / `@vitest/*`
 * / `vite-plus` external to the DTS bundle.
 *
 * The DTS bundler resolves these packages and tries to inline their `.d.ts`
 * files. postcss ships its public types as a CJS `export = postcss` over a
 * `declare namespace postcss { export { AtRule, ... } }` (see
 * postcss/lib/postcss.d.ts), and its ESM types entry (postcss.d.mts) re-exports
 * those names with `export { AtRule, ... } from './postcss.js'`. The bundler
 * cannot map named imports onto an `export =`'d namespace's members, so every
 * consumer `import type { AtRule } from 'postcss'` becomes a MISSING_EXPORT
 * error.
 *
 * vitest fails for a different reason: `vitest@4.1.9`'s `dist/index.d.ts`
 * re-exports `ExpectPollOptions` from `@vitest/expect`, but `@vitest/expect`
 * does not actually export that name. `tsc` tolerates the dangling re-export
 * because it only resolves re-exports lazily on use, but the DTS bundler
 * eagerly resolves every re-export while inlining and so hits the missing
 * export. `@vitest/browser/matchers.d.ts` then re-imports the same name from
 * `vitest`, propagating the failure. Established vite-plus projects reach
 * these files through the `vite-plus/test*` shims, which re-export `vitest` /
 * `@vitest/*` from declaration files.
 *
 * `vite-plus` itself (root and `vite-plus/test*` shims) is kept external so the
 * PUBLIC specifier survives in the emitted declarations. If the shim were
 * inlined instead, its private `vitest` / `@vitest/*` re-exports would be the
 * ones externalized above and the published `.d.ts` would carry bare `vitest`
 * specifiers — unresolvable for consumers under strict pnpm / Yarn PnP layouts,
 * where `vitest` is a dependency of `vite-plus` and not of the packed package.
 *
 * Marking these packages external for `.d.ts` importers leaves the import
 * untouched in the emitted declarations (`import type { AtRule } from 'postcss'`),
 * which is how third-party packages should be treated in a DTS bundle anyway.
 * They are only externalized when imported *from a declaration file*, so runtime
 * bundling is unaffected.
 */
function externalDtsTypeOnlyPlugin() {
  return {
    name: 'vite-plus:external-dts-type-only',
    resolveId: {
      order: 'pre' as const,
      handler(id: string, importer: string | undefined) {
        // Normalize Windows backslash paths to forward slashes for regex matching
        const normalizedImporter = importer?.replaceAll('\\', '/');
        if (normalizedImporter && RE_DTS.test(normalizedImporter) && EXTERNAL_DTS_PKG_RE.test(id)) {
          return { id, external: true };
        }
        return undefined;
      },
    },
  };
}

function isQuiet({ level }: Logger): boolean {
  return level === 'error' || level === 'silent';
}

/**
 * Warn through the loggers of the configs, so that `failOnWarn`, `suppressWarnings`,
 * and `logLevel` apply. `warnOnce` also records a warning that `logLevel` hides, so
 * quiet loggers come last.
 */
function warnOnceForConfigs(configs: Array<ResolvedConfig>, message: string): void {
  const loggers = new Set(configs.map((config) => config.logger));
  for (const logger of [...loggers].toSorted((a, b) => Number(isQuiet(a)) - Number(isQuiet(b)))) {
    logger.warnOnce(message);
  }
}

const cli = cac('vp pack');
cli.help();

// support `TSDOWN_` for migration compatibility
const DEFAULT_ENV_PREFIXES = ['VITE_PACK_', 'TSDOWN_'];

cli
  .command('[...files]', 'Bundle files', {
    ignoreOptionDefaultValue: true,
    allowUnknownOptions: true,
  })
  // Only support config file in vite.config.ts
  // .option('-c, --config <filename>', 'Use a custom config file')
  .option('--config-loader <loader>', 'Config loader to use: auto, native, tsx, unrun', {
    default: 'auto',
  })
  .option('--no-config', 'Disable config file')
  .option('-f, --format <format>', 'Bundle format: esm, cjs, iife, umd', {
    default: 'esm',
  })
  .option('--clean', 'Clean output directory, --no-clean to disable')
  .option('--deps.never-bundle <module>', 'Mark dependencies as external')
  .option('--minify', 'Minify output')
  .option('--devtools', 'Enable devtools integration')
  .option('--debug [feat]', 'Show debug logs')
  .option('--target <target>', 'Bundle target, e.g "es2015", "esnext"')
  .option('-l, --logLevel <level>', 'Set log level: info, warn, error, silent')
  .option('--fail-on-warn', 'Fail on warnings')
  .option('--no-write', 'Disable writing files to disk, incompatible with watch mode')
  .option('-d, --out-dir <dir>', 'Output directory', { default: 'dist' })
  .option('--treeshake', 'Tree-shake bundle', { default: true })
  .option('--sourcemap', 'Generate source map', { default: false })
  .option('--shims', 'Enable cjs and esm shims', { default: false })
  .option('--platform <platform>', 'Target platform', {
    default: 'node',
  })
  .option('--dts', 'Generate dts files')
  .option('--publint', 'Enable publint', { default: false })
  .option('--attw', 'Enable Are the types wrong integration', {
    default: false,
  })
  .option('--unused', 'Enable unused dependencies check', { default: false })
  .option('-w, --watch [path]', 'Watch mode')
  .option('--ignore-watch <path>', 'Ignore custom paths in watch mode')
  .option('--from-vite [vitest]', 'Reuse config from Vite or Vitest')
  .option('--report', 'Size report', { default: true })
  .option('--env.* <value>', 'Define compile-time env variables')
  .option('--env-file <file>', 'Load environment variables from a file, can be repeated')
  .option('--env-prefix <prefix>', 'Prefix for env variables to inject into the bundle', {
    default: DEFAULT_ENV_PREFIXES,
  })
  .option('--on-success <command>', 'Command to run on success')
  .option('--copy <dir>', 'Copy files to output dir')
  // NOTE: `--public-dir` (deprecated alias for `--copy`) was removed from the
  // tsdown CLI in v0.23.0, so it is no longer forwarded.
  .option('--tsconfig <tsconfig>', 'Set tsconfig path')
  .option('--unbundle', 'Unbundle mode')
  .option('--root <dir>', 'Root directory of input files')
  .option('--exe', 'Bundle as executable')
  .option('-W, --workspace [dir]', 'Enable workspace mode')
  .option('--concurrency <count>', 'Maximum number of Rolldown builds to run in parallel')
  .option('-F, --filter <pattern>', 'Filter configs (cwd or name), e.g. /pkg-name$/ or pkg-name')
  .option('--exports', 'Generate export-related metadata for package.json (experimental)')
  .action(async (input: Array<string>, flags: InlineConfig) => {
    if (input.length > 0) {
      flags.entry = input;
    }

    const viteManifest = module.createRequire(import.meta.url).resolve('vite/package.json');
    const rolldownMismatch = describeRolldownMismatch(
      parseJsonObject(readFileSync(viteManifest, 'utf8')),
      Rolldown.VERSION,
    );

    async function runBuild(): Promise<TsdownHandle> {
      // The context that tsdown passes to a config function. `watch` acts on this build.
      const ci = process.env.CI;
      const build: { handle?: Promise<TsdownHandle> } = {};
      const watchHandle = async () => {
        if (!build.handle) {
          throw new Error('`watch` cannot be used before config resolution is complete.');
        }
        return (await build.handle).watch;
      };
      const context: UserConfigFnContext = {
        ci: ci !== undefined && ci !== '0' && ci.toLowerCase() !== 'false',
        watch: {
          restart: async () => (await watchHandle()).restart(),
          close: async () => (await watchHandle()).close(),
        },
      };

      muteSlowConfigNote(true);
      const loaded = flags.config === false ? undefined : await resolvePackConfig(process.cwd());
      const configDeps = new Set(loaded?.dependencies);
      const pack = await resolvePackFunction(loaded?.config.pack, flags, context);
      const packConfigs = Array.isArray(pack) ? pack : [pack ?? {}];

      // In workspace mode, each package reads the `pack` block of its own vite
      // config, where tsdown reads the package's tsdown config. A glob that
      // selects the root package, as in `['.', 'packages/*']`, finds the root
      // config again. Its block is already the base of the merge. Like tsdown,
      // only call a config function again, because it can return other settings
      // for `rootConfig`.
      async function loadPackageConfigs(
        packageDir: string,
        rootConfig?: UserConfig,
      ): Promise<Array<UserConfig>> {
        const packageConfigFile = flags.config === false ? undefined : findViteConfig(packageDir);
        if (packageConfigFile === undefined) {
          return [];
        }
        const isRootFile =
          loaded !== undefined && path.resolve(packageConfigFile) === path.resolve(loaded.path);
        if (isRootFile && typeof loaded.config.pack !== 'function') {
          return [];
        }
        const packageConfig = isRootFile
          ? loaded
          : await loadUserConfig({
              cwd: packageDir,
              configFile: packageConfigFile,
              fields: ['pack'],
            });
        packageConfig?.dependencies.forEach((dependency) => configDeps.add(dependency));
        const packageBlock = await resolvePackFunction(
          packageConfig?.config.pack,
          { ...flags, cwd: packageDir },
          { ...context, rootConfig },
        );
        if (packageBlock === undefined) {
          return [];
        }
        return Array.isArray(packageBlock) ? packageBlock : [packageBlock];
      }

      // A package without its own vite config reads the shared config of the
      // workspace root. The `pack.workspace` globs of that config are relative
      // to the root, so `vp pack` builds only the current package with the root
      // block. The `-W` flag still expands from the current directory.
      const inheritsRootConfig =
        loaded !== undefined &&
        path.resolve(path.dirname(loaded.path)) !== path.resolve(process.cwd());

      // One executor for all configs, so `--concurrency` limits the builds of
      // every pack block and every workspace package together.
      const runConcurrently = createConcurrencyExecutor(flags.concurrency);
      const configs: Array<ResolvedConfig> = [];
      const dtsEnvironment = createDtsGeneratorEnvironment();
      // The first config that uses tsrs with its notice, and the `typescript` path
      // that kept upstream selection.
      let tsrsNotice: { config: ResolvedConfig; message: () => string } | undefined;
      let typescriptPath: string | undefined;
      for (const packConfig of packConfigs) {
        // In workspace mode, `expandWorkspaceConfigs` merges the flags into each package.
        const expandedConfigs =
          inheritsRootConfig && flags.workspace === undefined
            ? [mergeFlags(packConfig, flags)]
            : await expandWorkspaceConfigs(packConfig, { flags, loadPackageConfigs });
        for (const expanded of expandedConfigs) {
          // Default after merging so `pack.envPrefix` from the config file is kept.
          expanded.envPrefix ??= DEFAULT_ENV_PREFIXES;
          // When Vite+ supplies its own tsrs, the plugin's experimental notice must
          // not fail a `failOnWarn` build, and an info line replaces it. tsdown builds
          // its logger during resolution, so add the entry before resolution.
          if (usesBundledTsrs(expanded.dts)) {
            expanded.suppressWarnings = withTsrsWarningSuppressed(expanded.suppressWarnings);
          }
          // Keep postcss/lightningcss external to the dts bundle (see plugin doc)
          if (expanded.dts) {
            expanded.plugins = [expanded.plugins, externalDtsTypeOnlyPlugin()];
          }
          // Last, so that it sees the changes of the other plugins to the config.
          addRunnerEnvsPlugin(expanded, flags.filter);
          // --from-vite reads the file again for top-level plugins and aliases.
          // Defer factories so tsdown only initializes the plugins it consumes.
          const resolvedConfig = await rawConfigScope.run('pack', () =>
            resolveUserConfig(expanded, flags, configDeps, runConcurrently),
          );
          for (const config of resolvedConfig) {
            config.configDeps.forEach((dep) => configDeps.add(dep));
            // tsdown has resolved declaration enablement, including inference from package.json.
            const selection = selectDtsGenerator(config, dtsEnvironment);
            config.dts = selection.dts;
            if (selection.kind === 'tsrs' || selection.kind === 'explicit-tsrs') {
              const reason =
                selection.kind === 'tsrs' ? ' because `typescript` is not installed' : '';
              if (selection.bundled) {
                tsrsNotice ??= {
                  config,
                  message: () =>
                    `Generating declarations with bundled tsrs v${bundledTsrsVersion()} (experimental)${reason}`,
                };
              } else if (reason) {
                // The user's tsrs keeps the upstream warning. Still name the reason.
                tsrsNotice ??= {
                  config,
                  message: () =>
                    `Generating declarations with the tsrs in dts.tsrs.moduleUrl (experimental)${reason}`,
                };
              }
            } else if (selection.kind === 'unchanged') {
              typescriptPath ??= selection.typescriptPath;
            }
          }
          configs.push(...resolvedConfig);
        }
      }
      if (configs.length === 0) {
        // Mirrors tsdown's `resolveConfig`, so a `--filter` that matches nothing
        // or a workspace without buildable packages is not a silent no-op build.
        throw new Error('No valid configuration found.');
      }
      muteSlowConfigNote(!configs.some((config) => config.logger.level === 'info'));
      if (flags.concurrency !== undefined && configs.some((config) => config.watch)) {
        globalLogger.warn('`--concurrency` is not supported in watch mode and will be ignored.');
      }
      if (rolldownMismatch) {
        warnOnceForConfigs(configs, rolldownMismatch);
      }
      if (tsrsNotice) {
        tsrsNotice.config.logger.info(tsrsNotice.message());
      } else if (typescriptPath && cli.options.debug) {
        globalLogger.info(
          `Declarations use the default generator selection because \`typescript\` resolves to ${typescriptPath}`,
        );
      }

      build.handle = buildWithConfigs(configs, configDeps, runBuild);
      return build.handle;
    }

    await runBuild();
  });

export async function runCLI(): Promise<void> {
  cli.parse(process.argv, { run: false });
  camelizeFlags(cli.options);

  const debug: unknown = cli.options.debug;
  if (
    typeof debug === 'boolean' ||
    typeof debug === 'string' ||
    (Array.isArray(debug) && debug.every((feature: unknown) => typeof feature === 'string'))
  ) {
    enableDebug(debug);
  }

  try {
    await cli.runMatchedCommand();
  } catch (error) {
    globalLogger.error(error instanceof Error ? error.stack || error.message : error);
    process.exit(1);
  }
}

if (module.enableCompileCache) {
  module.enableCompileCache();
}

await runCLI();

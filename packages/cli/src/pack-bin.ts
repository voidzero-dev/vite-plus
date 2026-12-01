#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import module from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { styleText } from 'node:util';

import { cac } from 'cac';
import type { InlineConfig, ResolvedConfig, TsdownHandle } from 'vite/pack';
import { buildWithConfigs, resolveUserConfig, globalLogger, enableDebug } from 'vite/pack';

import { resolveViteConfig } from './resolve-vite-config.ts';
import { parseJsonObject } from './utils/json-value.ts';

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

interface InstalledPackage {
  manifestPath: string;
  version: string;
}

type DtsOptions = Exclude<ResolvedConfig['dts'], false>;
type DtsGenerator = Exclude<DtsOptions['generator'], string | undefined>;
type DtsGeneratorResult = Awaited<ReturnType<DtsGenerator['emit']>>;

function resolveInstalledPackage(require: NodeRequire, name: string): InstalledPackage | undefined {
  try {
    const manifestPath = require.resolve(`${name}/package.json`);
    const manifest = parseJsonObject(readFileSync(manifestPath, 'utf8'));
    if (typeof manifest.version !== 'string') {
      return undefined;
    }
    return { manifestPath, version: manifest.version };
  } catch {
    return undefined;
  }
}

function declarationFileName(fileName: string): string | undefined {
  const extension = path.extname(fileName);
  let declarationExtension: string;
  switch (extension) {
    case '.ts':
    case '.tsx':
    case '.js':
    case '.jsx':
      declarationExtension = '.d.ts';
      break;
    case '.mts':
    case '.mjs':
      declarationExtension = '.d.mts';
      break;
    case '.cts':
    case '.cjs':
      declarationExtension = '.d.cts';
      break;
    default:
      return undefined;
  }
  return fileName.slice(0, -extension.length) + declarationExtension;
}

async function runNativePreview(bin: string, args: Array<string>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve();
      } else if (signal) {
        reject(new Error(`tsgo process terminated by signal ${signal}`));
      } else {
        reject(new Error(`tsgo process exited with code ${code}`));
      }
    });
  });
}

/**
 * rolldown-plugin-dts 0.30 removed its legacy native-preview CLI backend.
 * Preserve explicit `tsgo` configs that still use TypeScript <=6 together with
 * `@typescript/native-preview`; TypeScript 7.x stays on the upstream backend.
 */
function createNativePreviewGenerator(config: ResolvedConfig): DtsGenerator | undefined {
  const dts = config.dts;
  if (dts === false || dts.generator !== 'tsgo' || config.tsconfig === false) {
    return undefined;
  }

  const projectRequire = module.createRequire(
    path.join(config.cwd ?? process.cwd(), 'package.json'),
  );
  const typescript = resolveInstalledPackage(projectRequire, 'typescript');
  if (typescript && Number.parseInt(typescript.version, 10) >= 7) {
    return undefined;
  }
  const nativePreview = resolveInstalledPackage(projectRequire, '@typescript/native-preview');
  if (!nativePreview) {
    return undefined;
  }

  const bin = path.join(path.dirname(nativePreview.manifestPath), 'bin/tsgo');
  const tsconfig = config.tsconfig;
  const rootDir = path.dirname(tsconfig);
  const sourcemap = dts.sourcemap;
  const typecheck = dts.typecheck;
  let outputDir: string | undefined;

  const dispose = async () => {
    if (outputDir) {
      await rm(outputDir, { recursive: true, force: true });
      outputDir = undefined;
    }
  };

  return {
    async init() {
      await dispose();
      config.logger.warn(
        'TypeScript 7.0 does not yet have a stable API and is experimental. Some options will be unavailable.',
      );
      config.logger.info(
        `Emit types with ${styleText('underline', `@typescript/native-preview@${nativePreview.version}`)}`,
      );
      outputDir = await mkdtemp(path.join(tmpdir(), 'vite-plus-native-preview-dts-'));
      const args = [
        '--noEmit',
        'false',
        '--declaration',
        '--emitDeclarationOnly',
        '-p',
        tsconfig,
        '--outDir',
        outputDir,
        '--rootDir',
        rootDir,
        ...(typecheck ? [] : ['--noCheck']),
        ...(sourcemap ? ['--declarationMap'] : []),
      ];
      try {
        await runNativePreview(bin, args);
      } catch (error) {
        await dispose();
        throw error;
      }
    },
    async emit(_code, fileName): Promise<DtsGeneratorResult> {
      const declarationName = declarationFileName(fileName);
      if (!declarationName) {
        return { error: `tsgo does not support ${path.extname(fileName)} files.` };
      }
      if (!outputDir) {
        throw new Error('Native preview declaration generator has not been initialized.');
      }
      const dtsPath = path.resolve(outputDir, path.relative(rootDir, declarationName));
      if (!existsSync(dtsPath)) {
        return {
          error: `tsgo did not generate dts file for ${fileName}, please check your tsconfig.`,
        };
      }
      const code = await readFile(dtsPath, 'utf8');
      let map: DtsGeneratorResult['map'];
      const mapPath = `${dtsPath}.map`;
      if (existsSync(mapPath)) {
        const mapData = parseJsonObject(await readFile(mapPath, 'utf8'));
        if (typeof mapData.mappings !== 'string') {
          throw new Error(`Invalid declaration map at ${mapPath}`);
        }
        map = { ...mapData, mappings: mapData.mappings, sources: [fileName] };
      }
      return { code, map };
    },
    dispose,
  };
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
  .option('--fail-on-warn', 'Fail on warnings', { default: true })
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

    async function runBuild(): Promise<TsdownHandle> {
      const viteConfig =
        flags.config === false
          ? undefined
          : await resolveViteConfig(process.cwd(), { traverseUp: true });

      const configDeps = new Set<string>();
      if (viteConfig?.configFile) {
        // Vite uses forward slashes, but watcher events use native path separators.
        configDeps.add(path.normalize(viteConfig.configFile));
      }

      const configs: Array<ResolvedConfig> = [];
      const packConfigs = Array.isArray(viteConfig?.pack)
        ? viteConfig.pack
        : [viteConfig?.pack ?? {}];
      for (const packConfig of packConfigs) {
        const merged = { ...packConfig, ...flags };
        // Default after merging so `pack.envPrefix` from the config file is kept.
        merged.envPrefix ??= DEFAULT_ENV_PREFIXES;
        // Keep postcss/lightningcss external to the dts bundle (see plugin doc)
        if (merged.dts) {
          const existingPlugins = Array.isArray(merged.plugins) ? merged.plugins : [];
          merged.plugins = [...existingPlugins, externalDtsTypeOnlyPlugin()];
        }
        const resolvedConfig = await resolveUserConfig(merged, flags, configDeps);
        for (const config of resolvedConfig) {
          if (config.dts !== false) {
            const nativePreviewGenerator = createNativePreviewGenerator(config);
            if (nativePreviewGenerator) {
              config.dts.generator = nativePreviewGenerator;
            }
          }
          config.configDeps.forEach((dep) => configDeps.add(dep));
        }
        configs.push(...resolvedConfig);
      }

      return buildWithConfigs(configs, configDeps, runBuild);
    }

    await runBuild();
  });

export async function runCLI(): Promise<void> {
  cli.parse(process.argv, { run: false });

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

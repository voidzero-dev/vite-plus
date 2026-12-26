/**
 * Build script for vite-plus CLI package
 *
 * This script performs the following main tasks:
 * 1. bundleTsdown() - Bundles tsdown into dist/tsdown for `vp pack`
 * 2. buildWithTsdown() - Bundles all CLI entry points via tsdown
 * 3. buildNapiBinding() - Builds the native Rust binding via NAPI
 * 4. syncCorePackageExports() - Creates shim files to re-export from @voidzero-dev/vite-plus-core
 * 5. syncTestPackageExports() - Creates shim files to re-export from vitest
 * 6. syncPackPeerDependencies() - Copies the peers of tsdown into package.json
 * 7. syncToolchainExports() - Generates the toolchain manifest and ./versions module
 * 8. copyBundledDocs() - Copies docs into docs/ for bundled package access
 * 9. syncReadmeFromRoot() - Keeps package README in sync
 *
 * The sync functions allow this package to be a drop-in replacement for 'vite' by
 * re-exporting all the same subpaths (./client, ./types/*, etc.) while delegating
 * to the core package for actual implementation.
 *
 * IMPORTANT: The core package must be built before running this script.
 * Native binding is built first because TypeScript may depend on generated binding types.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { parseArgs } from 'node:util';

import { createBuildCommand, NapiCli } from '@napi-rs/cli';
import { format } from 'oxfmt';
import { z } from 'zod';

import { bundledModuleIds, generateLicenseFile } from '../../scripts/generate-license.js';
import corePkg from '../core/package.json' with { type: 'json' };
import { writeTestCompletionMetadata } from './build/completion-metadata.ts';
import { VITEST_VERSION } from './src/utils/constants.ts';
import { errorMessage } from './src/utils/error.ts';
import type { JsonObject, JsonValue } from './src/utils/json-value.ts';
import { isObjectValue, parseJsonObject } from './src/utils/json-value.ts';

const toolchainConfigSchema = z.object({
  schemaVersion: z.number(),
  versionExportIds: z.array(z.string()),
  nodes: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      kind: z.enum(['package', 'tool', 'engine']),
      delivery: z.array(z.enum(['dependency', 'bundled', 'compiled'])),
      aliases: z.array(z.string()),
      versionSource: z.discriminatedUnion('type', [
        z.object({ type: z.literal('cli-package') }),
        z.object({ type: z.literal('core-package') }),
        z.object({ type: z.literal('core-bundled'), key: z.string() }),
        z.object({ type: z.literal('npm-dependency'), package: z.string() }),
        z.object({
          type: z.literal('cargo'),
          package: z.string(),
          revision: z.boolean().optional(),
          builtAt: z.boolean().optional(),
        }),
        z.object({ type: z.literal('vendored'), upstream: z.string(), packageJson: z.string() }),
      ]),
    }),
  ),
  edges: z.array(
    z.object({
      from: z.string(),
      to: z.string(),
      relationship: z.enum(['depends-on', 'bundles', 'uses', 'compiles']),
    }),
  ),
});
type ToolchainConfig = z.infer<typeof toolchainConfigSchema>;
type ToolchainConfigNode = ToolchainConfig['nodes'][number];

const cargoMetadataSchema = z.object({
  packages: z.array(
    z.object({ name: z.string(), version: z.string(), source: z.string().nullable() }),
  ),
});
type CargoMetadata = z.infer<typeof cargoMetadataSchema>;

const projectDir = import.meta.dirname;
const TEST_PACKAGE_NAME = 'vitest';
const CORE_PACKAGE_NAME = '@voidzero-dev/vite-plus-core';
const CORE_IMPORT_SPECIFIER = 'vite';
const NATIVE_BUILD_TIME_PATH = join(projectDir, 'binding', 'vite-plus.build-time');
const UTC_BUILD_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

// Browser providers projected under ./test/* and ./test/browser/providers/* so the
// public surface matches what the deleted `@voidzero-dev/vite-plus-test` wrapper exposed.
// Each entry maps the upstream package name to the short provider name used in the
// `./test/browser/providers/<short>` alias path.
const BROWSER_PROVIDER_PACKAGES: ReadonlyArray<{ pkg: string; short: string }> = [
  { pkg: '@vitest/browser-playwright', short: 'playwright' },
  { pkg: '@vitest/browser-preview', short: 'preview' },
];

// The peers of `vite-plus/test*` and of `vp dotenv`. The build copies all other peers from tsdown.
const OWN_PEER_PACKAGES = new Set([
  '@vitest/browser-playwright',
  '@vitest/browser-webdriverio',
  'playwright',
  'varlock',
]);

// Plugin shim entries: each `@vitest/*` package/subpath projected under
// `./test/plugins/<name>` to restore the surface that the removed
// `@voidzero-dev/vite-plus-test` wrapper previously exposed.
const PLUGIN_SHIM_ENTRIES: ReadonlyArray<readonly [importSpecifier: string, pluginName: string]> = [
  ['@vitest/utils', 'utils'],
  ['@vitest/utils/source-map', 'utils-source-map'],
  ['@vitest/utils/source-map/node', 'utils-source-map-node'],
  ['@vitest/utils/error', 'utils-error'],
  ['@vitest/utils/helpers', 'utils-helpers'],
  ['@vitest/utils/display', 'utils-display'],
  ['@vitest/utils/timers', 'utils-timers'],
  ['@vitest/utils/offset', 'utils-offset'],
  ['@vitest/utils/resolver', 'utils-resolver'],
  ['@vitest/utils/serialize', 'utils-serialize'],
  ['@vitest/utils/constants', 'utils-constants'],
  ['@vitest/utils/diff', 'utils-diff'],
  ['@vitest/spy', 'spy'],
  ['@vitest/snapshot', 'snapshot'],
  ['@vitest/snapshot/environment', 'snapshot-environment'],
  ['@vitest/snapshot/manager', 'snapshot-manager'],
  ['@vitest/mocker', 'mocker'],
  ['@vitest/mocker/node', 'mocker-node'],
  ['@vitest/mocker/browser', 'mocker-browser'],
  ['@vitest/mocker/redirect', 'mocker-redirect'],
  ['@vitest/mocker/transforms', 'mocker-transforms'],
  ['@vitest/mocker/automock', 'mocker-automock'],
  ['@vitest/mocker/register', 'mocker-register'],
  ['@vitest/pretty-format', 'pretty-format'],
  ['@vitest/browser', 'browser'],
  ['@vitest/browser/context', 'browser-context'],
  ['@vitest/browser/client', 'browser-client'],
  ['@vitest/browser/locators', 'browser-locators'],
  ['@vitest/browser-playwright', 'browser-playwright'],
  ['@vitest/browser-preview', 'browser-preview'],
];

/**
 * Vitest-related bare specifiers that appear in `@vitest/browser-*` d.ts files
 * and the sub-path under `dist/test/` whose shim re-exports the same module.
 * Longer prefixes are listed first so substring matches don't shadow them
 * (e.g. `vitest/internal/browser` before `vitest/browser`).
 */
const VITEST_TYPE_SPECIFIER_REWRITES: ReadonlyArray<readonly [string, string]> = [
  ['@vitest/browser/context', '_at-vitest-browser/context'],
  ['@vitest/browser', '_at-vitest-browser'],
  ['vitest/internal/browser', 'internal/browser'],
  ['vitest/browser', 'browser'],
  ['vitest/node', 'node'],
];

const {
  values: { ['skip-native']: skipNative, ['skip-ts']: skipTs, ['skip-format']: skipFormat },
} = parseArgs({
  options: {
    ['skip-native']: { type: 'boolean', default: false },
    ['skip-ts']: { type: 'boolean', default: false },
    ['skip-format']: { type: 'boolean', default: false },
  },
  strict: false,
});

// Filter out custom flags before passing to NAPI CLI
const customFlags = new Set(['--skip-native', '--skip-ts', '--skip-format']);
const napiArgs = process.argv.slice(2).filter((arg) => !customFlags.has(arg));

if (!skipTs) {
  const promptsDir = join(projectDir, '..', 'prompts');
  const promptsLicensePath = join(promptsDir, 'dist', 'LICENSE');
  if (!existsSync(promptsLicensePath)) {
    throw new Error(
      `Missing ${promptsLicensePath}. From the repository root, run ` +
        '`pnpm --filter @voidzero-dev/vite-plus-prompts build`.',
    );
  }
  await rm(join(projectDir, 'dist'), { recursive: true, force: true });
  // These modules load the Rolldown binding on import. The jobs that build only
  // the Windows NAPI binding (`--skip-ts`) do not have it.
  const { bundleTsdown, packPeerNames, tsdownLicensePackages } =
    await import('./build/bundle-tsdown.ts');
  // The CLI entries import `#tsdown`, and their declarations need its types.
  const bundledModules = [...(await bundleTsdown()), ...(await buildWithTsdown())];
  await syncPackPeerDependencies(packPeerNames());
  generateLicenseFile({
    title: 'Vite-Plus CLI license',
    packageName: 'Vite-Plus',
    outputPath: join(projectDir, 'LICENSE'),
    coreLicensePath: join(projectDir, '..', '..', 'LICENSE'),
    bundledModules,
    // The CLI bundles only the manifest of core.
    excludePackageNames: ['vite-plus', CORE_PACKAGE_NAME],
    extraPackages: [
      {
        // Its dist contains inlined packages. The build of prompts writes their notices.
        packageDir: promptsDir,
        licensePaths: [promptsLicensePath],
      },
      ...tsdownLicensePackages(),
      ...(await varlockInlinedPackages()),
    ],
  });
  if (!existsSync(join(projectDir, 'LICENSE'))) {
    throw new Error('LICENSE was not generated during build');
  }
}
// Build native first - TypeScript may depend on the generated binding types
if (!skipNative) {
  await buildNapiBinding();
}
if (!skipTs) {
  await syncCorePackageExports();
  await syncTestPackageExports();
  await syncToolchainExports();
  await writeTestCompletionMetadata(projectDir, VITEST_VERSION);
}
await copyBundledDocs();
await syncReadmeFromRoot();

// The varlock integration inlines these packages in its published file, so the
// module IDs belong to it. Its source map names them, and the `devDependencies`
// supply their license texts.
async function varlockInlinedPackages() {
  const file = join(projectDir, 'node_modules/@varlock/vite-integration/dist/index.mjs.map');
  const { sources } = parseJsonObject(await readFile(file, 'utf8'), file);
  if (!Array.isArray(sources)) {
    throw new Error(`${file} has no sources`);
  }
  return sources.flatMap((source) => {
    if (typeof source !== 'string' || !source.includes('/node_modules/')) {
      return [];
    }
    // `.bun/<name>@<version>/node_modules/<name>/<file>`
    const [, version, name] = /@([^/@]+)\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(source) ?? [];
    if (name === undefined) {
      throw new Error(`Cannot find the package of ${source} in ${file}`);
    }
    return [{ packageDir: join(projectDir, 'node_modules', name), version }];
  });
}

async function buildNapiBinding() {
  const buildCommand = createBuildCommand(napiArgs);
  const passedInOptions = buildCommand.getOptions();

  const cli = new NapiCli();

  const bindingFeatures = ['rolldown', 'oxc-node'];
  const { dtsHeader } = (
    await import('../../rolldown/packages/rolldown/package.json', { with: { type: 'json' } })
  ).default.napi;
  passedInOptions.dtsHeader = `type BindingErrorsOr<T> = T | BindingErrors;\ntype FxHashSet<T> = Set<T>;\ntype FxHashMap<K, V> = Map<K, V>;\n${dtsHeader}`;

  const { task } = await cli.build({
    ...passedInOptions,
    packageJsonPath: '../package.json',
    cwd: 'binding',
    platform: true,
    jsBinding: 'index.cjs',
    dts: 'index.d.cts',
    release: !passedInOptions.profile && process.env.VP_CLI_DEBUG !== '1',
    // napi-rs passes each entry as a separate cargo argument after one `--features`.
    features: [bindingFeatures.join(',')],
  });

  const outputs = await task;
  await writeFile(NATIVE_BUILD_TIME_PATH, `${resolveBuildTime()}\n`);
  // --skip-format: importing the repo vite config pulls in the built
  // vite-plus dist, which doesn't exist in CI jobs that cross-compile only
  // the native binding (build-windows-cli); formatting the generated
  // bindings is cosmetic there.
  if (skipFormat) {
    return;
  }
  const viteConfig = await import('../../vite.config.js');
  for (const output of outputs) {
    if (output.kind !== 'node') {
      const { code, errors } = await format(output.path, await readFile(output.path, 'utf8'), {
        ...viteConfig.default.fmt,
        embeddedCode: true,
      });
      if (errors.length > 0) {
        for (const error of errors) {
          console.error(error);
        }
        process.exit(1);
      }
      await writeFile(output.path, code);
    }
  }
}

async function buildWithTsdown(): Promise<Array<string>> {
  const { build } = await import('tsdown');
  const { bundles } = await build({ cwd: projectDir });
  return bundles.flatMap(({ chunks }) => bundledModuleIds(chunks));
}

/**
 * Sync Vite core exports from @voidzero-dev/vite-plus-core to vite-plus
 *
 * Creates shim files that re-export from the core package, enabling imports like:
 * - `import type { ... } from 'vite-plus/types/importGlob.d.ts'`
 * - `import { ... } from 'vite-plus/module-runner'`
 *
 * Export paths created:
 * - ./client - Triple-slash reference (ambient type declarations for CSS, assets, etc.)
 * - ./module-runner - Re-exports both JS and types
 * - ./internal - Re-exports both JS and types
 * - ./dist/client/* - Re-exports client runtime files (.mjs, .cjs)
 * - ./types/* - Type-only re-exports using `export type *`
 *
 * @throws Error if core package is not built (missing dist directories)
 */
async function syncCorePackageExports(): Promise<void> {
  console.log('\nSyncing core package exports...');

  const distDir = join(projectDir, 'dist');
  const clientDir = join(distDir, 'client');
  const typesDir = join(distDir, 'types');

  // Clean up previous build
  await rm(clientDir, { recursive: true, force: true });
  await rm(typesDir, { recursive: true, force: true });
  await mkdir(clientDir, { recursive: true });
  await mkdir(typesDir, { recursive: true });

  // Create ./client shim (types only) - uses triple-slash reference since client.d.ts is ambient
  console.log('  Creating ./client');
  await writeFile(
    join(distDir, 'client.d.ts'),
    `/// <reference types="${CORE_IMPORT_SPECIFIER}/client" />\n`,
  );

  // Create ./pack/client shim (types only) - ambient type declarations for tsdown bundler features
  console.log('  Creating ./pack/client');
  await writeFile(
    join(distDir, 'pack-client.d.ts'),
    '/// <reference path="./tsdown/client.d.ts" />\n',
  );

  for (const subpath of ['module-runner', 'internal']) {
    console.log(`  Creating ./${subpath}`);
    const reExport = `export * from '${CORE_IMPORT_SPECIFIER}/${subpath}';\n`;
    await writeFile(join(distDir, `${subpath}.js`), reExport);
    await writeFile(join(distDir, `${subpath}.d.ts`), reExport);
  }

  // Create ./dist/client/* shims by reading core's dist/vite/client files
  console.log('  Creating ./dist/client/*');
  const coreClientDir = join(projectDir, '../core/dist/vite/client');
  if (!existsSync(coreClientDir)) {
    throw new Error(
      `Core client artifacts not found at "${coreClientDir}". ` +
        `Make sure ${CORE_PACKAGE_NAME} is built before building the CLI.`,
    );
  }
  for (const file of readdirSync(coreClientDir)) {
    const srcPath = join(coreClientDir, file);
    const shimPath = join(clientDir, file);
    // Skip directories
    if (statSync(srcPath).isDirectory()) {
      continue;
    }
    if (file.endsWith('.js') || file.endsWith('.mjs') || file.endsWith('.cjs')) {
      await writeFile(shimPath, `export * from '${CORE_IMPORT_SPECIFIER}/dist/client/${file}';\n`);
    } else if (file.endsWith('.d.ts') || file.endsWith('.d.mts') || file.endsWith('.d.cts')) {
      const baseFile = file.replace(/\.d\.[mc]?ts$/, '');
      await writeFile(
        shimPath,
        `export * from '${CORE_IMPORT_SPECIFIER}/dist/client/${baseFile}';\n`,
      );
    } else {
      // Copy non-JS/TS files directly (e.g., CSS, source maps)
      await copyFile(srcPath, shimPath);
    }
  }

  // Create ./types/* shims by reading core's dist/vite/types files
  console.log('  Creating ./types/*');
  const coreTypesDir = join(projectDir, '../core/dist/vite/types');
  if (!existsSync(coreTypesDir)) {
    throw new Error(
      `Core type definitions not found at "${coreTypesDir}". ` +
        `Make sure ${CORE_PACKAGE_NAME} is built before building the CLI.`,
    );
  }
  await syncTypesDir(coreTypesDir, typesDir, '');

  console.log('\nSynced core package exports');
}

/**
 * Recursively sync type definition files from core to CLI package
 *
 * Creates shim .d.ts files that re-export types from the core package.
 * Uses `export type * from` syntax which is valid in TypeScript 5.0+.
 *
 * @param srcDir - Source directory containing .d.ts files
 * @param destDir - Destination directory for shim files
 * @param relativePath - Current path relative to types root (empty string at top level)
 *
 * Special handling:
 * - Skips top-level 'internal' directory (blocked by ./types/internal/* export)
 * - Supports .d.ts, .d.mts, and .d.cts extensions
 * - Preserves directory structure recursively
 */
async function syncTypesDir(srcDir: string, destDir: string, relativePath: string) {
  const entries = readdirSync(srcDir);

  for (const entry of entries) {
    const srcPath = join(srcDir, entry);
    const destPath = join(destDir, entry);
    const entryRelPath = relativePath ? `${relativePath}/${entry}` : entry;

    if (statSync(srcPath).isDirectory()) {
      // Skip top-level internal directory - it's blocked by ./types/internal/* export
      if (entry === 'internal' && relativePath === '') {
        continue;
      }

      await mkdir(destPath, { recursive: true });
      await syncTypesDir(srcPath, destPath, entryRelPath);
    } else if (/\.d\.[mc]?ts$/.test(entry)) {
      // Create shim that re-exports from core - must include extension for wildcard exports
      // Use 'export type *' since we're re-exporting from a .d.ts file
      await writeFile(
        destPath,
        `export type * from '${CORE_IMPORT_SPECIFIER}/types/${entryRelPath}';\n`,
      );
    }
  }
}

/**
 * Sync exports from vitest to vite-plus
 *
 * This function reads vitest's package.json exports and creates shim files that
 * re-export everything under the ./test/* subpath. This allows users to import
 * from vite-plus/test/* instead of vitest/*.
 */
async function syncTestPackageExports() {
  console.log('\nSyncing test package exports...');

  // Resolve vitest's package.json via Node's resolver so we always read the
  // currently installed copy — packages/test/ no longer exists.
  const require = createRequire(import.meta.url);
  const testPkgPath = require.resolve(`${TEST_PACKAGE_NAME}/package.json`, {
    paths: [projectDir],
  });
  const cliPkgPath = join(projectDir, 'package.json');
  const testDistDir = join(projectDir, 'dist/test');

  // Read test package.json
  const testPkg = parseJsonObject(await readFile(testPkgPath, 'utf8'));
  if (testPkg.version !== VITEST_VERSION) {
    throw new Error(`Expected vitest@${VITEST_VERSION}, found ${JSON.stringify(testPkg.version)}`);
  }
  const testExports = testPkg.exports;
  if (!isObjectValue(testExports)) {
    throw new Error(`Expected exports in ${testPkgPath}`);
  }

  // Clean up previous build
  await rm(testDistDir, { recursive: true, force: true });
  await mkdir(testDistDir, { recursive: true });

  const generatedExports: JsonObject = {};

  for (const [exportPath, exportValue] of Object.entries(testExports)) {
    // Skip package.json export and wildcard exports
    if (exportPath === './package.json' || exportPath.includes('*')) {
      continue;
    }

    // Convert ./foo to ./test/foo, . to ./test
    const cliExportPath = exportPath === '.' ? './test' : `./test${exportPath.slice(1)}`;
    const shimBaseName = exportPath === '.' ? 'index' : exportPath.slice(2);
    const importSpecifier =
      exportPath === '.' ? TEST_PACKAGE_NAME : `${TEST_PACKAGE_NAME}${exportPath.slice(1)}`;

    // Create shim files and build export entry
    const shimExport = await createShimForExport(
      shimBaseName,
      exportValue,
      importSpecifier,
      testDistDir,
    );
    if (shimExport) {
      generatedExports[cliExportPath] = shimExport;
      console.log(`  Created ${cliExportPath}`);
    }
  }

  // Vitest v5 no longer re-exports the standalone mocker package. Keep this
  // public migration target; the other removed entry points use node/runtime.
  generatedExports['./test/mocker'] = await createShimForExport(
    'mocker',
    { types: './index.d.ts', default: './index.js' },
    '@vitest/mocker',
    testDistDir,
  );

  // Private shims for `@vitest/browser` and `@vitest/browser/context`. These
  // are referenced as relative paths from the inlined browser-provider d.ts
  // shims so that `@vitest/browser` resolves through vite-plus's own pnpm-edge
  // (same one that owns the `vitest` direct dep) — preventing the two-vitest
  // type-identity split that breaks user `provider: playwright()` typechecks.
  await writePrivateAtVitestBrowserShims(testDistDir);

  // Mirror upstream @vitest/browser-* provider packages under ./test/<provider> and
  // ./test/browser/providers/<short>. Existing vite-plus user code imports from these
  // paths (e.g., `vite-plus/test/browser-playwright`) and must keep resolving after
  // the bundled `@voidzero-dev/vite-plus-test` wrapper was removed.
  for (const { pkg, short } of BROWSER_PROVIDER_PACKAGES) {
    let providerPkgPath: string;
    try {
      providerPkgPath = require.resolve(`${pkg}/package.json`, { paths: [projectDir] });
    } catch (error) {
      console.warn(`  Skipping ${pkg} — not installed: ${errorMessage(error)}`);
      continue;
    }
    const providerPkg = parseJsonObject(await readFile(providerPkgPath, 'utf8'));
    const providerPkgRoot = dirname(providerPkgPath);
    const providerExports = isObjectValue(providerPkg.exports) ? providerPkg.exports : {};

    for (const [providerExportPath, providerExportValue] of Object.entries(providerExports)) {
      if (providerExportPath === './package.json' || providerExportPath.includes('*')) {
        continue;
      }

      const providerSubPath = providerExportPath === '.' ? '' : providerExportPath.slice(1);
      // Two CLI surfaces that map to the same provider shim:
      //   ./test/<pkgShortName>           → e.g. ./test/browser-playwright
      //   ./test/browser/providers/<short> → e.g. ./test/browser/providers/playwright
      const pkgShortName = pkg.startsWith('@vitest/') ? pkg.slice('@vitest/'.length) : pkg;
      const surfaces = [
        {
          cliPath: `./test/${pkgShortName}${providerSubPath}`,
          baseName: `${pkgShortName}${providerSubPath}`,
        },
        {
          cliPath: `./test/browser/providers/${short}${providerSubPath}`,
          baseName: `browser/providers/${short}${providerSubPath}`,
        },
      ];
      const importSpecifier =
        providerExportPath === '.' ? pkg : `${pkg}${providerExportPath.slice(1)}`;

      for (const { cliPath, baseName } of surfaces) {
        const shimBaseName = baseName.replace(/^\//, '');
        const shimExport = await createShimForExport(
          shimBaseName,
          providerExportValue,
          importSpecifier,
          testDistDir,
          { providerPkgRoot },
        );
        if (shimExport) {
          // Upstream `@vitest/browser-<provider>/context` is types-only and just
          // re-exports from `@vitest/browser/context`. To make the migrated
          // `vite-plus/test/browser-<provider>/context` import resolvable at
          // runtime (Node ESM resolution requires `default`/`import`), emit a
          // JS shim that re-exports from `@vitest/browser/context` and amend
          // the export entry.
          if (providerExportPath === './context') {
            await ensureContextRuntimeShim(shimBaseName, testDistDir, shimExport);
          }
          generatedExports[cliPath] = shimExport;
          console.log(`  Created ${cliPath}`);
        }
      }
    }
  }

  // Emit `./test/browser/context` — vitest's exports map only covers `./browser`
  // (which becomes `vite-plus/test/browser`), but the migration rewrites
  // `@vitest/browser/context` → `vite-plus/test/browser/context`. Without this
  // entry Node throws ERR_PACKAGE_PATH_NOT_EXPORTED at runtime.
  generatedExports['./test/browser/context'] = await createBrowserContextExport(testDistDir);
  console.log('  Created ./test/browser/context');

  // Bare `./test/<subpath>` shims for the bundled `@vitest/browser` surfaces
  // the old `@voidzero-dev/vite-plus-test` wrapper used to expose:
  //   ./test/client, ./test/context, ./test/locators, ./test/matchers, ./test/utils
  // `oxlint-plugin.ts` autofixes `@vitest/browser/client` →
  // `vite-plus/test/client` and `@vitest/browser/locators` →
  // `vite-plus/test/locators`, so the runtime targets MUST resolve.
  const bareBrowserShims = await createBareBrowserShims(require, testDistDir);
  for (const [cliPath, exportValue] of Object.entries(bareBrowserShims)) {
    generatedExports[cliPath] = exportValue;
    console.log(`  Created ${cliPath}`);
  }

  // Emit `./test/browser-compat` — used when downstream consumers point
  // `@vitest/browser` at vite-plus via a pnpm/yarn override. The shim
  // re-exports the four symbols vitest's browser plugin checks for to
  // identify a compatible browser provider package.
  generatedExports['./test/browser-compat'] = await createBrowserCompatExport(testDistDir);
  console.log('  Created ./test/browser-compat');

  for (const [importSpecifier, pluginName] of PLUGIN_SHIM_ENTRIES) {
    const [scope, name, ...subpath] = importSpecifier.split('/');
    const packageName = `${scope}/${name}`;
    const packagePath = require.resolve(`${packageName}/package.json`, { paths: [projectDir] });
    const packageJson = parseJsonObject(await readFile(packagePath, 'utf8'));
    const exportKey = subpath.length ? `./${subpath.join('/')}` : '.';
    const exportValue = isObjectValue(packageJson.exports)
      ? packageJson.exports[exportKey]
      : undefined;
    if (!exportValue) {
      throw new Error(`Missing public export ${importSpecifier} for ./test/plugins/${pluginName}`);
    }
    const shimExport = await createShimForExport(
      `plugins/${pluginName}`,
      exportValue,
      importSpecifier,
      testDistDir,
    );
    if (shimExport) {
      generatedExports[`./test/plugins/${pluginName}`] = shimExport;
      console.log(`  Created ./test/plugins/${pluginName}`);
    }
  }

  // Update CLI package.json
  await updateCliPackageJson(cliPkgPath, generatedExports);

  console.log(`\nSynced ${Object.keys(generatedExports).length} exports from test package`);
}

/**
 * `@vitest/browser` exports a handful of subpaths (`./client`, `./context`,
 * `./locators`, `./matchers`, `./utils`) that the deleted vite-plus-test
 * wrapper surfaced as bare `./test/<subpath>` entries. Without these, code
 * that imports `vite-plus/test/client` (and friends) — including code
 * produced by `vp lint --fix` via the autofix rule in
 * `packages/cli/src/oxlint-plugin.ts` — fails with
 * `ERR_PACKAGE_PATH_NOT_EXPORTED`.
 *
 * `./matchers` and `./utils` resolve to a `dummy.js` upstream (types-only
 * entrypoints) and we mirror that — `createShimForExport` is happy with the
 * empty default file because it still creates a valid shim that just
 * re-exports nothing at runtime; type imports continue to resolve.
 */
async function createBareBrowserShims(
  require: NodeRequire,
  testDistDir: string,
): Promise<Record<string, ExportValue>> {
  const result: Record<string, ExportValue> = {};
  let browserPkgPath: string;
  try {
    browserPkgPath = require.resolve('@vitest/browser/package.json', { paths: [projectDir] });
  } catch (error) {
    console.warn(
      `  Skipping bare browser shims — @vitest/browser not installed: ${errorMessage(error)}`,
    );
    return result;
  }
  const browserPkg = parseJsonObject(await readFile(browserPkgPath, 'utf8'));
  const browserExports = isObjectValue(browserPkg.exports) ? browserPkg.exports : {};

  // The base browser package already resolves through vite-plus's own dependency
  // edge. Forward its declarations instead of copying them: relative helpers
  // stay resolvable, and context aliases share the provider-augmented types.
  // Keep declaration inlining scoped to provider packages.
  const bareSubpaths = ['./client', './context', './locators', './matchers', './utils'] as const;
  for (const sub of bareSubpaths) {
    const exportValue = browserExports[sub];
    if (!exportValue) {
      continue;
    }
    const subName = sub.slice(2);
    const cliPath = `./test/${subName}`;
    const shimBaseName = subName;
    const importSpecifier = `@vitest/browser${sub.slice(1)}`;
    const shimExport = await createShimForExport(
      shimBaseName,
      exportValue,
      importSpecifier,
      testDistDir,
    );
    if (shimExport) {
      result[cliPath] = shimExport;
    }
  }
  return result;
}

/**
 * Browser-compat shim — preserves the `./test/browser-compat` surface from
 * the deleted wrapper. Re-exports the four symbols vitest's own browser
 * plugin spotchecks for when treating a package as a browser provider
 * override target.
 */
async function createBrowserCompatExport(testDistDir: string): Promise<ExportValue> {
  const dir = testDistDir;
  await mkdir(dir, { recursive: true });
  const symbols = [
    'asLocator',
    'defineBrowserCommand',
    'defineBrowserProvider',
    'parseKeyDef',
    'resolveScreenshotPath',
  ];
  const jsPath = join(dir, 'browser-compat.js');
  const dtsPath = join(dir, 'browser-compat.d.ts');
  await writeFile(jsPath, `export { ${symbols.join(', ')} } from '@vitest/browser';\n`);
  await writeFile(
    dtsPath,
    `import '@vitest/browser';\nexport { ${symbols.join(', ')} } from '@vitest/browser';\n`,
  );
  return {
    types: './dist/test/browser-compat.d.ts',
    default: './dist/test/browser-compat.js',
  };
}

interface ResolvedToolchainNode {
  id: string;
  name: string;
  version?: string;
  revision?: string;
  builtAt?: string;
  kind: ToolchainConfigNode['kind'];
  delivery: ToolchainConfigNode['delivery'];
  aliases: Array<string>;
}

async function readPackageVersion(packageJsonPath: string, label: string): Promise<string> {
  const pkg = parseJsonObject(await readFile(packageJsonPath, 'utf8'));
  if (typeof pkg.version !== 'string' || pkg.version.length === 0) {
    throw new Error(`Expected an exact version in ${label}`);
  }
  return pkg.version;
}

async function readCargoMetadata(): Promise<CargoMetadata> {
  const metadataPath = process.env.VP_BUILD_CARGO_METADATA;
  if (metadataPath) {
    return cargoMetadataSchema.parse(JSON.parse(await readFile(metadataPath, 'utf8')));
  }
  const repoDir = join(projectDir, '..', '..');
  const stdout = execFileSync('cargo', ['metadata', '--locked', '--format-version', '1'], {
    cwd: repoDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return cargoMetadataSchema.parse(JSON.parse(stdout));
}

function resolveCargoPackage(metadata: CargoMetadata, packageName: string) {
  const matches = metadata.packages.filter((pkg) => pkg.name === packageName);
  if (matches.length !== 1) {
    throw new Error(
      `Expected one Cargo package named ${JSON.stringify(packageName)}, found ${matches.length}`,
    );
  }
  return matches[0];
}

function sourceRevision(source: string | null): string | undefined {
  return source?.match(/#([0-9a-f]{40})$/)?.[1];
}

function resolveBuildTime(): string {
  const sourceDateEpoch = process.env.SOURCE_DATE_EPOCH;
  if (sourceDateEpoch !== undefined && !/^(?:0|[1-9]\d*)$/.test(sourceDateEpoch)) {
    throw new Error(`Invalid SOURCE_DATE_EPOCH: ${JSON.stringify(sourceDateEpoch)}`);
  }
  const seconds = sourceDateEpoch === undefined ? undefined : Number(sourceDateEpoch);
  if (seconds !== undefined && !Number.isSafeInteger(seconds)) {
    throw new Error(`Invalid SOURCE_DATE_EPOCH: ${JSON.stringify(sourceDateEpoch)}`);
  }
  const date = seconds === undefined ? new Date() : new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid SOURCE_DATE_EPOCH: ${JSON.stringify(sourceDateEpoch)}`);
  }
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

async function resolveNativeBuildTime(): Promise<string | undefined> {
  if (process.env.SOURCE_DATE_EPOCH !== undefined) {
    return resolveBuildTime();
  }
  if (!existsSync(NATIVE_BUILD_TIME_PATH)) {
    return undefined;
  }
  const buildTime = (await readFile(NATIVE_BUILD_TIME_PATH, 'utf8')).trim();
  if (!UTC_BUILD_TIME_RE.test(buildTime)) {
    throw new Error(`Invalid native build time in ${NATIVE_BUILD_TIME_PATH}`);
  }
  return buildTime;
}

function validateToolchainConfig(config: ToolchainConfig) {
  if (config.schemaVersion !== 1) {
    throw new Error(`Unsupported toolchain schema version: ${config.schemaVersion}`);
  }

  const ids = new Set<string>();
  const labels = new Map<string, string>();
  for (const node of config.nodes) {
    if (!node.id || !node.name) {
      throw new Error('Toolchain node IDs and names must not be empty');
    }
    if (ids.has(node.id)) {
      throw new Error(`Duplicate toolchain node ID: ${node.id}`);
    }
    ids.add(node.id);

    for (const label of [node.id, node.name, ...node.aliases]) {
      if (!label) {
        throw new Error(`Toolchain node ${node.id} has an empty name or alias`);
      }
      const existingNode = labels.get(label);
      if (existingNode && existingNode !== node.id) {
        throw new Error(
          `Toolchain filter label ${JSON.stringify(label)} is shared by ${existingNode} and ${node.id}`,
        );
      }
      labels.set(label, node.id);
    }
  }

  for (const edge of config.edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) {
      throw new Error(`Toolchain edge references an unknown node: ${edge.from} -> ${edge.to}`);
    }
  }

  for (const id of config.versionExportIds) {
    if (!ids.has(id)) {
      throw new Error(`versions export references an unknown toolchain node: ${id}`);
    }
  }
}

async function resolveToolchainNode(
  node: ToolchainConfigNode,
  cargoMetadata: CargoMetadata,
  cliVersion: string,
  buildTime: string | undefined,
): Promise<ResolvedToolchainNode> {
  let version: string | undefined;
  let revision: string | undefined;
  let builtAt: string | undefined;
  const source = node.versionSource;

  switch (source.type) {
    case 'cli-package':
      version = cliVersion;
      break;
    case 'core-package':
      version = corePkg.version;
      break;
    case 'core-bundled': {
      const bundledVersions = (corePkg as { bundledVersions?: Record<string, string> })
        .bundledVersions;
      version = bundledVersions?.[source.key];
      break;
    }
    case 'npm-dependency':
      version = await readPackageVersion(
        join(projectDir, 'node_modules', source.package, 'package.json'),
        `${source.package}/package.json`,
      );
      break;
    case 'cargo': {
      const pkg = resolveCargoPackage(cargoMetadata, source.package);
      revision = sourceRevision(pkg.source);
      if (source.revision && !revision) {
        throw new Error(`Expected an exact source revision for Cargo package ${pkg.name}`);
      }
      if (source.builtAt) {
        builtAt = buildTime;
      } else {
        version = pkg.version;
      }
      break;
    }
    case 'vendored': {
      const repoRoot = join(projectDir, '..', '..');
      const upstreamVersions = parseJsonObject(
        await readFile(join(repoRoot, 'packages', 'tools', '.upstream-versions.json'), 'utf8'),
      );
      const entry = upstreamVersions[source.upstream];
      revision = isObjectValue(entry) && typeof entry.hash === 'string' ? entry.hash : undefined;
      if (!revision) {
        throw new Error(`Missing ${source.upstream} in packages/tools/.upstream-versions.json`);
      }
      version = await readPackageVersion(join(repoRoot, source.packageJson), source.packageJson);
      break;
    }
  }

  if (!version && !builtAt && !revision) {
    throw new Error(`Could not resolve identity for toolchain node ${node.id}`);
  }

  return {
    id: node.id,
    name: node.name,
    version,
    revision,
    builtAt,
    kind: node.kind,
    delivery: node.delivery,
    aliases: node.aliases,
  };
}

/**
 * Generate the published toolchain manifest and derive the existing versions export from it.
 */
async function syncToolchainExports() {
  console.log('\nSyncing toolchain exports...');
  const distDir = join(projectDir, 'dist');
  const config = toolchainConfigSchema.parse(
    JSON.parse(await readFile(join(projectDir, 'toolchain.config.json'), 'utf8')),
  );
  validateToolchainConfig(config);

  const cliVersion = await readPackageVersion(join(projectDir, 'package.json'), 'vite-plus');
  const cargoMetadata = await readCargoMetadata();
  const buildTime = await resolveNativeBuildTime();
  const nodes = await Promise.all(
    config.nodes.map((node) => resolveToolchainNode(node, cargoMetadata, cliVersion, buildTime)),
  );
  const toolchain = {
    schemaVersion: config.schemaVersion,
    nodes,
    edges: config.edges,
  };
  const serializedToolchain = JSON.stringify(toolchain, null, 2);

  await writeFile(join(distDir, 'toolchain.json'), `${serializedToolchain}\n`);
  await writeFile(
    join(distDir, 'toolchain.js'),
    `export const toolchain = ${serializedToolchain};\nexport default toolchain;\n`,
  );
  await writeFile(
    join(distDir, 'toolchain.d.ts'),
    `export type ToolchainNodeKind = 'package' | 'tool' | 'engine';
export type ToolchainDelivery = 'dependency' | 'bundled' | 'compiled';
export type ToolchainRelationship = 'depends-on' | 'bundles' | 'uses' | 'compiles';
export interface ToolchainNode {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly revision?: string;
  readonly builtAt?: string;
  readonly kind: ToolchainNodeKind;
  readonly delivery: readonly ToolchainDelivery[];
  readonly aliases: readonly string[];
}
export interface ToolchainEdge {
  readonly from: string;
  readonly to: string;
  readonly relationship: ToolchainRelationship;
}
export interface ToolchainManifest {
  readonly schemaVersion: 1;
  readonly nodes: readonly ToolchainNode[];
  readonly edges: readonly ToolchainEdge[];
}
export declare const toolchain: ToolchainManifest;
export default toolchain;
`,
  );

  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const versions = Object.fromEntries(
    config.versionExportIds.map((id) => {
      const node = nodesById.get(id);
      if (!node) {
        throw new Error(`Missing generated toolchain node for versions export: ${id}`);
      }
      if (!node.version) {
        throw new Error(`Toolchain node ${id} has no version for the versions export`);
      }
      return [node.name, node.version];
    }),
  );

  await writeFile(
    join(distDir, 'versions.js'),
    `export const versions = ${JSON.stringify(versions, null, 2)};\n`,
  );
  const typeFields = Object.keys(versions)
    .map((key) => `  readonly '${key}': string;`)
    .join('\n');
  await writeFile(
    join(distDir, 'versions.d.ts'),
    `export declare const versions: {\n${typeFields}\n};\n`,
  );

  console.log(`  Created ./toolchain (${nodes.length} components)`);
  console.log(`  Created ./versions (${Object.keys(versions).length} tools)`);
}

async function copyBundledDocs(): Promise<void> {
  console.log('\nCopying bundled docs...');

  const docsSourceDir = join(projectDir, '..', '..', 'docs');
  const docsTargetDir = join(projectDir, 'docs');

  if (!existsSync(docsSourceDir)) {
    console.log('  Docs source directory not found, skipping docs copy');
    return;
  }

  await rm(docsTargetDir, { recursive: true, force: true });
  const skipPrefixes = ['node_modules', '.vitepress/cache', '.vitepress/dist'];
  await cp(docsSourceDir, docsTargetDir, {
    recursive: true,
    filter: (source) => {
      const relativePath = relative(docsSourceDir, source).replaceAll('\\', '/');
      return (
        !skipPrefixes.some(
          (prefix) => relativePath === prefix || relativePath.startsWith(`${prefix}/`),
        ) &&
        (statSync(source).isDirectory() || source.endsWith('.md'))
      );
    },
  });

  await renderBundledPrompts(docsTargetDir);
  console.log('  Copied Markdown docs to docs/');
}

async function renderBundledPrompts(docsTargetDir: string): Promise<void> {
  // Use the same templates as VitePress, with production URLs for the npm package.
  const { createMigrationPrompts } =
    await import('../../docs/.vitepress/theme/data/migration-prompts.ts');
  const prompts = createMigrationPrompts({
    docsOrigin: 'https://viteplus.dev',
    installShUrl: 'https://vite.plus',
    installPs1Url: 'https://vite.plus/ps1',
  });
  const promptsByName = new Map(Object.entries(prompts));
  for (const relativeDoc of ['guide/migrate.md', 'guide/index.md']) {
    const filePath = join(docsTargetDir, relativeDoc);
    const text = await readFile(filePath, 'utf8');
    const rendered = text
      .replace(/<script setup lang="ts">[\s\S]*?<\/script>\n\n/, (block) =>
        block.includes('site-migration-prompts.ts') ? '' : block,
      )
      .replaceAll(
        /<CopyPrompt(?:\s+:prompt="(\w+)")?(?:\s+label="[^"]*")?\s*\/>/g,
        (_tag, promptVar: string = 'setupPrompt') => {
          const prompt = promptsByName.get(promptVar);
          if (!prompt) {
            throw new Error(`Unknown prompt ${promptVar} in ${relativeDoc}`);
          }
          return [
            'When offline, read the bundled guides in `node_modules/vite-plus/docs/guide/` instead of fetching web URLs.',
            '',
            '```text',
            prompt,
            '```',
          ].join('\n');
        },
      );
    if (rendered.includes('<CopyPrompt')) {
      throw new Error(`Unrendered CopyPrompt in ${relativeDoc}`);
    }
    await writeFile(filePath, rendered);
  }
}

async function syncReadmeFromRoot() {
  const rootReadmePath = join(projectDir, '..', '..', 'README.md');
  const packageReadmePath = join(projectDir, 'README.md');
  const [rootReadme, packageReadme] = await Promise.all([
    readFile(rootReadmePath, 'utf8'),
    readFile(packageReadmePath, 'utf8'),
  ]);

  const { suffix: rootSuffix } = splitReadme(rootReadme, rootReadmePath);
  const { prefix: packagePrefix } = splitReadme(packageReadme, packageReadmePath);
  const nextReadme = `${packagePrefix}\n\n${rootSuffix}\n`;

  if (nextReadme !== packageReadme) {
    await writeFile(packageReadmePath, nextReadme);
  }
}

function splitReadme(content: string, label: string) {
  const match = /^---\s*$/m.exec(content);
  if (!match || match.index === undefined) {
    throw new Error(`Expected ${label} to include a '---' separator.`);
  }

  const delimiterStart = match.index;
  const delimiterEnd = delimiterStart + match[0].length;
  const afterDelimiter = content.slice(delimiterEnd);
  const newlineMatch = /^\r?\n/.exec(afterDelimiter);
  const delimiterWithNewlineEnd = delimiterEnd + (newlineMatch ? newlineMatch[0].length : 0);

  return {
    prefix: content.slice(0, delimiterWithNewlineEnd).trim(),
    suffix: content.slice(delimiterWithNewlineEnd).trim(),
  };
}

type ExportValue =
  | string
  | {
      types?: string;
      default?: string;
      import?: ExportValue;
      require?: ExportValue;
      node?: string;
    };

/**
 * Write private shims at `dist/test/_at-vitest-browser{.d.ts,/context.d.ts}`
 * that re-export the `@vitest/browser` package. These are referenced by the
 * inlined browser-provider d.ts shims via relative paths so all of
 * `@vitest/browser`, `vitest/node`, etc. resolve through vite-plus's own
 * pnpm-edge — the same edge that owns vite-plus's `vitest` direct dep.
 * The underscore prefix marks them as private; they are not surfaced in the
 * package.json `exports` map (TS resolves the relative paths directly).
 */
async function writePrivateAtVitestBrowserShims(testDistDir: string): Promise<void> {
  await mkdir(join(testDistDir, '_at-vitest-browser'), { recursive: true });
  await writeFile(
    join(testDistDir, '_at-vitest-browser.d.ts'),
    `import '@vitest/browser';\nexport * from '@vitest/browser';\n`,
  );
  await writeFile(
    join(testDistDir, '_at-vitest-browser/context.d.ts'),
    `import '@vitest/browser/context';\nexport * from '@vitest/browser/context';\n`,
  );
}

/**
 * Write a JS shim for a provider-`/context` export and amend the export entry
 * with a runtime target.
 *
 * Upstream `@vitest/browser-<provider>/context` is declared types-only (its
 * `context.d.ts` simply re-exports from `@vitest/browser/context`). After the
 * migration rewrites `@vitest/browser-<provider>/context` →
 * `vite-plus/test/browser-<provider>/context`, Node ESM resolution fails with
 * ERR_PACKAGE_PATH_NOT_EXPORTED unless the export entry has a `default`/`import`
 * target. Re-export from `vitest/browser`, the v5 virtual runtime entry.
 * `@vitest/browser/context` now contains a context-error stub even in a browser.
 */
async function ensureContextRuntimeShim(
  shimBaseName: string,
  testDistDir: string,
  shimExport: ExportValue,
): Promise<void> {
  if (typeof shimExport !== 'object' || shimExport === null) {
    return;
  }
  const entry = shimExport;
  if (entry.default || entry.import) {
    return;
  }
  const jsRelPath = `./dist/test/${shimBaseName}.js`;
  const jsAbsPath = join(testDistDir, `${shimBaseName}.js`);
  await mkdir(dirname(jsAbsPath), { recursive: true });
  await writeFile(jsAbsPath, `export * from 'vitest/browser';\n`);
  entry.default = jsRelPath;
}

/**
 * Build the `./test/browser/context` export entry and write its JS/d.ts shims.
 *
 * Vitest's package.json only exposes `./browser` (mapped to `./test/browser`).
 * The migration rewrites `@vitest/browser/context` →
 * `vite-plus/test/browser/context`, so we add this path with both runtime and
 * type targets. Runtime imports use the v5 `vitest/browser` virtual module;
 * types retain the upstream browser-context declarations and augmentations.
 */
async function createBrowserContextExport(testDistDir: string): Promise<ExportValue> {
  const dir = join(testDistDir, 'browser');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'context.js'), `export * from 'vitest/browser';\n`);
  await writeFile(
    join(dir, 'context.d.ts'),
    `import '@vitest/browser/context';\nexport * from '@vitest/browser/context';\n`,
  );
  return {
    types: './dist/test/browser/context.d.ts',
    default: './dist/test/browser/context.js',
  };
}

/**
 * Inline-copy a browser-provider's upstream `.d.ts` file into `outDtsPath` and
 * rewrite vitest-related bare specifiers to relative paths inside the
 * vite-plus test shim tree. See `VITEST_TYPE_SPECIFIER_REWRITES` and
 * `writePrivateAtVitestBrowserShims` for the rationale.
 *
 * Specifiers that are user peer dependencies (`playwright`, `webdriverio`,
 * `tinyrainbow`, etc.) and the `@vitest/browser-*` self-import are left bare.
 */
async function writeInlinedProviderDts(
  outDtsPath: string,
  upstreamDtsPath: string,
  testDistDir: string,
): Promise<void> {
  const upstream = await readFile(upstreamDtsPath, 'utf8');
  const outDir = dirname(outDtsPath);
  // Resolve to the file basename appended to the relative dir, never to the
  // bare directory. `relative('dist/test/x/', 'dist/test/y')` returns `'../y'`
  // but `relative('dist/test/x/', 'dist/test/y/')` returns `'..'` — TS would
  // then look for `dist/test/y/index.d.ts` instead of `dist/test/y.d.ts`. We
  // always emit `<relDir>/<basename>` so the basename lookup hits the file.
  const relToShim = (sub: string): string => {
    const r = relative(outDir, testDistDir).replaceAll('\\', '/');
    const prefix = r === '' ? '.' : r.startsWith('.') ? r : `./${r}`;
    return `${prefix}/${sub}.js`;
  };
  let result = upstream;
  for (const [bare, sub] of VITEST_TYPE_SPECIFIER_REWRITES) {
    const escaped = bare.replaceAll('/', String.raw`\/`);
    const pattern = new RegExp(`(['"])${escaped}\\1`, 'g');
    result = result.replaceAll(pattern, `'${relToShim(sub)}'`);
  }
  await mkdir(outDir, { recursive: true });
  await writeFile(outDtsPath, result);
}

/**
 * Resolve the upstream `.d.ts` path for a given export value. Returns null
 * when the export does not declare a types file (runtime-only exports).
 */
function resolveUpstreamDtsPath(
  providerPkgRoot: string,
  exportValue: JsonValue | undefined,
  condition: 'types' | 'require-types' = 'types',
): string | null {
  if (typeof exportValue === 'string') {
    return exportValue.endsWith('.d.ts') || exportValue.endsWith('.d.cts')
      ? join(providerPkgRoot, exportValue)
      : null;
  }
  if (!isObjectValue(exportValue)) {
    return null;
  }
  if (condition === 'types' && typeof exportValue.types === 'string') {
    return join(providerPkgRoot, exportValue.types);
  }

  const branch = condition === 'types' ? exportValue.import : exportValue.require;
  return isObjectValue(branch) && typeof branch.types === 'string'
    ? join(providerPkgRoot, branch.types)
    : null;
}

async function writeShimDts(
  outDtsPath: string,
  importSpecifier: string,
  upstreamDtsPath: string | null,
  testDistDir: string,
): Promise<void> {
  if (upstreamDtsPath) {
    await writeInlinedProviderDts(outDtsPath, upstreamDtsPath, testDistDir);
    return;
  }
  // Include side-effect import to preserve module augmentations (e.g., toMatchSnapshot on Assertion)
  await writeFile(
    outDtsPath,
    `import '${importSpecifier}';\nexport * from '${importSpecifier}';\n`,
  );
}

/**
 * Create shim file(s) for a single export and return the export entry for package.json.
 *
 * @param shimBaseName Path under dist/test/ (e.g. 'index', 'config', 'browser-playwright/context').
 * @param exportValue  The upstream package's export value for this entry.
 * @param testImportSpecifier The bare import specifier the shim should re-export from
 *   (e.g. 'vitest', 'vitest/node', '@vitest/browser-playwright').
 * @param distDir      Output dist/test directory.
 * @param opts         Optional shim context. Pass `providerPkgRoot` for browser-provider
 *                     packages to inline-copy their upstream d.ts content with specifier rewrites.
 */
async function createShimForExport(
  shimBaseName: string,
  exportValue: JsonValue | undefined,
  testImportSpecifier: string,
  distDir: string,
  opts: { providerPkgRoot?: string } = {},
): Promise<ExportValue | null> {
  const shimDir = join(distDir, dirname(shimBaseName));
  await mkdir(shimDir, { recursive: true });

  const baseFileName = shimBaseName.slice(shimBaseName.lastIndexOf('/') + 1);
  const shimDirForFile = shimBaseName.includes('/') ? shimDir : distDir;
  // Preserve the Vite+ browser-context aliases after v5 moved the virtual
  // module. Keep the original type specifier for module augmentations.
  const runtimeSpecifier =
    testImportSpecifier === '@vitest/browser/context' ? 'vitest/browser' : testImportSpecifier;

  // Handle different export value formats
  if (typeof exportValue === 'string') {
    // Simple string export: "./browser-compat": "./dist/browser-compat.js"
    // Check if it's a type-only export
    if (exportValue.endsWith('.d.ts')) {
      const dtsPath = join(shimDirForFile, `${baseFileName}.d.ts`);
      const upstream = opts.providerPkgRoot
        ? resolveUpstreamDtsPath(opts.providerPkgRoot, exportValue, 'types')
        : null;
      await writeShimDts(dtsPath, testImportSpecifier, upstream, distDir);
      return { types: `./dist/test/${shimBaseName}.d.ts` };
    }

    const jsPath = join(shimDirForFile, `${baseFileName}.js`);
    await writeFile(jsPath, `export * from '${runtimeSpecifier}';\n`);
    return { default: `./dist/test/${shimBaseName}.js` };
  }

  if (!isObjectValue(exportValue)) {
    return null;
  }

  // Check if it has import/require conditions (complex conditional export)
  if ('import' in exportValue || 'require' in exportValue) {
    return await createConditionalShim(
      exportValue,
      testImportSpecifier,
      shimDirForFile,
      baseFileName,
      shimBaseName,
      distDir,
      opts,
    );
  }

  // Simple object with types/default
  const result: ExportValue = {};

  if (exportValue.types && typeof exportValue.types === 'string') {
    const dtsPath = join(shimDirForFile, `${baseFileName}.d.ts`);
    const upstream = opts.providerPkgRoot
      ? resolveUpstreamDtsPath(opts.providerPkgRoot, exportValue, 'types')
      : null;
    await writeShimDts(dtsPath, testImportSpecifier, upstream, distDir);
    result.types = `./dist/test/${shimBaseName}.d.ts`;
  }

  if (exportValue.default && typeof exportValue.default === 'string') {
    const jsPath = join(shimDirForFile, `${baseFileName}.js`);
    await writeFile(jsPath, `export * from '${runtimeSpecifier}';\n`);
    result.default = `./dist/test/${shimBaseName}.js`;
  }

  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Handle complex conditional exports with import/require/node conditions
 *
 * Handles both nested structures like:
 *   { import: { types, node, default }, require: { types, default } }
 * And flat structures like:
 *   { types, require, default }
 *
 * Insertion order matters: Node.js package-exports conditions are order-sensitive.
 * For dual-condition entries, `require` MUST come before `default` so that
 * `require('vite-plus/test/config')` resolves to the `.cjs` shim instead of
 * matching the catch-all `default` (which would point at the ESM file).
 */
async function createConditionalShim(
  value: JsonObject,
  testImportSpecifier: string,
  shimDir: string,
  baseFileName: string,
  shimBaseName: string,
  distDir: string,
  opts: { providerPkgRoot?: string } = {},
): Promise<ExportValue> {
  // Build entries as an array of tuples so we control insertion order explicitly.
  // Final order for flat entries: types, import (if present), require, default.
  // `require` MUST come before `default` — `default` matches everything, so
  // putting it first makes the `require` branch unreachable for CJS consumers.
  const entries: Array<[string, ExportValue]> = [];

  // Handle top-level types (flat structure like { types, require, default })
  if (value.types && typeof value.types === 'string' && !value.import) {
    const dtsPath = join(shimDir, `${baseFileName}.d.ts`);
    const upstream = opts.providerPkgRoot
      ? resolveUpstreamDtsPath(opts.providerPkgRoot, value, 'types')
      : null;
    await writeShimDts(dtsPath, testImportSpecifier, upstream, distDir);
    entries.push(['types', `./dist/test/${shimBaseName}.d.ts`]);
  }

  // Handle import condition
  if (value.import) {
    const importValue = value.import;

    if (typeof importValue === 'string') {
      const jsPath = join(shimDir, `${baseFileName}.js`);
      await writeFile(jsPath, `export * from '${testImportSpecifier}';\n`);
      entries.push(['import', `./dist/test/${shimBaseName}.js`]);
    } else if (isObjectValue(importValue)) {
      const importResult: Record<string, string> = {};

      if (importValue.types && typeof importValue.types === 'string') {
        const dtsPath = join(shimDir, `${baseFileName}.d.ts`);
        const upstream = opts.providerPkgRoot
          ? resolveUpstreamDtsPath(opts.providerPkgRoot, value, 'types')
          : null;
        await writeShimDts(dtsPath, testImportSpecifier, upstream, distDir);
        importResult.types = `./dist/test/${shimBaseName}.d.ts`;
      }

      // Create main JS shim - used for both 'node' and 'default' conditions
      const jsPath = join(shimDir, `${baseFileName}.js`);
      await writeFile(jsPath, `export * from '${testImportSpecifier}';\n`);

      if (importValue.node) {
        importResult.node = `./dist/test/${shimBaseName}.js`;
      }
      if (importValue.default) {
        importResult.default = `./dist/test/${shimBaseName}.js`;
      }

      entries.push(['import', importResult]);
    }
  }

  // Handle require condition — emitted BEFORE `default` so CJS resolution
  // picks the `.cjs` shim instead of the catch-all `default` entry.
  if (value.require) {
    const requireValue = value.require;

    if (typeof requireValue === 'string') {
      const cjsPath = join(shimDir, `${baseFileName}.cjs`);
      await writeFile(cjsPath, `module.exports = require('${testImportSpecifier}');\n`);
      entries.push(['require', `./dist/test/${shimBaseName}.cjs`]);
    } else if (isObjectValue(requireValue)) {
      const requireResult: Record<string, string> = {};

      if (requireValue.types && typeof requireValue.types === 'string') {
        const dctsPath = join(shimDir, `${baseFileName}.d.cts`);
        const upstream = opts.providerPkgRoot
          ? resolveUpstreamDtsPath(opts.providerPkgRoot, value, 'require-types')
          : null;
        await writeShimDts(dctsPath, testImportSpecifier, upstream, distDir);
        requireResult.types = `./dist/test/${shimBaseName}.d.cts`;
      }

      if (requireValue.default && typeof requireValue.default === 'string') {
        const cjsPath = join(shimDir, `${baseFileName}.cjs`);
        await writeFile(cjsPath, `module.exports = require('${testImportSpecifier}');\n`);
        requireResult.default = `./dist/test/${shimBaseName}.cjs`;
      }

      entries.push(['require', requireResult]);
    }
  }

  // Handle top-level default (flat structure, only when no import condition).
  // Emitted LAST among siblings so `require` (and any specific condition)
  // wins resolution against the catch-all `default`.
  if (value.default && typeof value.default === 'string' && !value.import) {
    const jsPath = join(shimDir, `${baseFileName}.js`);
    await writeFile(jsPath, `export * from '${testImportSpecifier}';\n`);
    entries.push(['default', `./dist/test/${shimBaseName}.js`]);
  }

  return Object.fromEntries(entries);
}

/**
 * Copy the peers of the bundled tsdown into package.json, and drop the peers that
 * an earlier tsdown declared.
 */
async function syncPackPeerDependencies(names: Array<string>): Promise<void> {
  const pkgPath = join(projectDir, 'package.json');
  const pkg = parseJsonObject(await readFile(pkgPath, 'utf8'));
  const generated = {
    peerDependencies: Object.fromEntries(names.map((name) => [name, '*'])),
    peerDependenciesMeta: Object.fromEntries(names.map((name) => [name, { optional: true }])),
  };
  for (const field of ['peerDependencies', 'peerDependenciesMeta'] as const) {
    const current = pkg[field];
    const own = Object.entries(isObjectValue(current) ? current : {}).filter(([name]) =>
      OWN_PEER_PACKAGES.has(name),
    );
    pkg[field] = { ...Object.fromEntries(own), ...generated[field] };
  }
  await writeCliPackageJson(pkgPath, pkg);
}

/**
 * Update CLI package.json with the generated exports
 */
async function updateCliPackageJson(pkgPath: string, generatedExports: JsonObject) {
  const pkg = parseJsonObject(await readFile(pkgPath, 'utf8'));

  // Remove old ./test/* exports (if any) to ensure clean sync
  if (isObjectValue(pkg.exports)) {
    for (const key of Object.keys(pkg.exports)) {
      if (key.startsWith('./test')) {
        delete pkg.exports[key];
      }
    }
  }

  // Add new exports
  pkg.exports = {
    ...(isObjectValue(pkg.exports) ? pkg.exports : undefined),
    ...generatedExports,
  };

  await writeCliPackageJson(pkgPath, pkg);
}

async function writeCliPackageJson(pkgPath: string, pkg: JsonObject): Promise<void> {
  const { code, errors } = await format(pkgPath, JSON.stringify(pkg, null, 2) + '\n', {
    sortPackageJson: true,
  });
  if (errors.length > 0) {
    for (const error of errors) {
      console.error(error);
    }
    process.exit(1);
  }

  await writeFile(pkgPath, code);
}

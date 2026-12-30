import path from 'node:path';
import { fileURLToPath } from 'node:url';

import lintStagedPackageJson from 'lint-staged/package.json' with { type: 'json' };
import { defineConfig } from 'tsdown';

import { bundleSbom } from '../../scripts/bundle-sbom.ts';
import { packPeerNames } from './build/bundle-tsdown.ts';

if (typeof lintStagedPackageJson?.version !== 'string') {
  throw new Error('Expected lint-staged to have a package version');
}

const oxcNodeCli = fileURLToPath(new URL('../../oxc-node/packages/cli/', import.meta.url));

/**
 * Bundle oxc-node's watcher (`@oxc-node/cli/watch`) from the vendored source.
 *
 * `src/script-watch.ts` imports `oxc-node/packages/cli/watch.js`, which exists only as
 * upstream's hand-written `watch.d.ts`, so type checking sees that declaration rather
 * than upstream's sources, which upstream checks against its own `@types/node`. This
 * resolves the import to the sources for the bundle.
 */
const vendoredWatcherPlugin = {
  name: 'vendored-oxc-node-watcher',
  resolveId(source: string, importer: string | undefined) {
    if (importer && path.resolve(path.dirname(importer), source) === `${oxcNodeCli}watch.js`) {
      return `${oxcNodeCli}src/watch/index.ts`;
    }
    return undefined;
  },
};

/**
 * Rewrite `../versions.js` → `./versions.js` at resolve time.
 *
 * `src/migration/migrator.ts` dynamically imports `../versions.js` (one directory up
 * from `src/migration/`). After bundling, all output lands in `dist/`, so the correct
 * runtime path is `./versions.js`. Using `resolveId` rewrites the specifier during
 * resolution rather than doing post-hoc string surgery on rendered chunks.
 */
const fixVersionsPathPlugin = {
  name: 'fix-versions-path',
  resolveId(source: string) {
    if (source === '../versions.js') {
      return { id: './versions.js', external: true };
    }
    return undefined;
  },
};

/**
 * Replace lint-staged's lib/version.js with a build-time version value.
 *
 * The original module reads ../package.json at runtime when debug logging is enabled,
 * but that file does not exist in the bundled dist/staged/bin.js.
 */
const inlineLintStagedVersionPlugin = {
  name: 'inline-lint-staged-version',
  load(id: string) {
    if (id.replaceAll('\\', '/').endsWith('/lint-staged/lib/version.js')) {
      return `export const getVersion = async () => ${JSON.stringify(lintStagedPackageJson.version)};\n`;
    }
    return undefined;
  },
};

/**
 * Give the bundled varlock Vite integration the Vite+ version of its CLI runner.
 *
 * The integration runs `varlock load` when it is imported, before Vite+ knows the schema
 * root and the Vite mode, and it has no option for either. `src/dotenv/varlock-exec.ts`
 * defers that load and passes the mode. A build that bundles the integration without this
 * import fails, because the integration would then load the schema by itself.
 */
function varlockExecPlugin() {
  const integration = '/node_modules/@varlock/vite-integration/';
  let replaced = false;
  return {
    name: 'varlock-exec',
    resolveId: {
      order: 'pre' as const,
      handler(source: string, importer: string | undefined) {
        if (
          source !== 'varlock/exec-sync-varlock' ||
          !importer?.replaceAll('\\', '/').includes(integration)
        ) {
          return undefined;
        }
        replaced = true;
        return fileURLToPath(new URL('./src/dotenv/varlock-exec.ts', import.meta.url));
      },
    },
    buildEnd(error?: Error) {
      if (!error && !replaced) {
        throw new Error(
          'The varlock Vite integration no longer imports `varlock/exec-sync-varlock`. Update src/dotenv/varlock-exec.ts.',
        );
      }
    },
  };
}

/**
 * The bundled tsdown loads its optional peers at run time, so `package.json`
 * declares them. Without this function, the CLI's own bundles would also import
 * a peer such as `yaml` at run time, and a user project does not install it.
 */
const packPeers = packPeerNames();
const alwaysBundle = (id: string) =>
  packPeers.some((name) => id === name || id.startsWith(`${name}/`));

export default defineConfig([
  // ESM — all entry points bundled to dist/
  {
    name: 'cli',
    entry: {
      bin: './src/bin.ts',
      index: './src/index.ts',
      'define-config': './src/define-config.ts',
      config: './src/load-user-config.ts',
      fmt: './src/fmt.ts',
      lint: './src/lint.ts',
      // `vp check` starts it as a process of its own.
      'check-config-worker': './src/check-config-worker.ts',
      'lint-plugins': './src/lint-plugins.ts',
      'lint-plugins-dev': './src/lint-plugins-dev.ts',
      'oxlint-plugin': './src/oxlint-plugin.ts',
      pack: './src/pack.ts',
      'pack-bin': './src/pack-bin.ts',
      // Global commands — explicit entries ensure lazy loading via dynamic import in bin.ts.
      // Without these, tsdown inlines them into bin.js, breaking on-demand loading.
      'create/bin': './src/create/bin.ts',
      'migration/bin': './src/migration/bin.ts',
      'migration/compat/worker': './src/migration/compat/worker.ts',
      'sync-versions/bin': './src/sync-versions/bin.ts',
      version: './src/version.ts',
      'config/bin': './src/config/bin.ts',
      'dotenv/bin': './src/dotenv/bin.ts',
      // Vitest imports it by its path, as a global setup file.
      'dotenv/test-env-setup': './src/dotenv/test-env-setup.ts',
      'hooks/bin': './src/hooks/bin.ts',
      'staged/bin': './src/staged/bin.ts',
      // `vpx <script>` loader: `--import` entry and its off-thread ESM hooks
      // (the `--require` preload is built as CommonJS below).
      'script-register': './src/script-register.ts',
      'script-esm-hooks': './src/script-esm-hooks.ts',
      // Public Node.js preload; reuses the emitted loader entries above/below.
      register: './src/register.ts',
      // `vpx --watch`: oxc-node's watcher with that loader.
      'script-watch': './src/script-watch.ts',
      // Project-local `vpx` bin; kept apart from bin.js so it loads no binding.
      'vpx-bin': './src/vpx-bin.ts',
    },
    outDir: 'dist',
    format: 'esm',
    fixedExtension: false,
    shims: true,
    dts: true,
    // `build.ts` empties `dist` before it bundles tsdown into `dist/tsdown`.
    clean: false,
    // `adaptResolve()` has Node.js load this file by its path. The file imports `adaptResolve` and
    // `withLoader` from the chunk with `compiled-file.mjs`, which must keep these names.
    copy: { from: '../../oxc-node/packages/core/hook-adapter.mjs', to: 'dist' },
    deps: {
      alwaysBundle,
      neverBundle: [
        // NAPI binding uses a relative path that tsdown can't auto-detect from package.json
        /\.\.\/binding\/index\.(js|cjs)/,
        // The bundled tsdown, see `imports` in package.json
        /^#tsdown/,
      ],
    },
    inputOptions: {
      resolve: {
        // Prefer ESM entry (module field) over CJS/UMD (main field) for bundled deps.
        // Without this, packages like jsonc-parser resolve to their UMD entry which
        // has internal require('./impl/...') calls that break in bundled ESM output.
        mainFields: ['module', 'main'],
      },
    },
    plugins: [
      fixVersionsPathPlugin,
      inlineLintStagedVersionPlugin,
      vendoredWatcherPlugin,
      varlockExecPlugin(),
      bundleSbom('cli'),
    ],
  },

  // `vpx <script>` `--require` preload. CommonJS, so it loads before any user
  // `--require` without going through `require(esm)`; see src/script-preload.ts.
  {
    name: 'script-preload',
    plugins: [bundleSbom('cli-preload')],
    entry: {
      'script-preload': './src/script-preload.ts',
    },
    outDir: 'dist',
    format: 'cjs',
    fixedExtension: true,
    shims: true,
    dts: false,
    clean: false,
    deps: { alwaysBundle, neverBundle: [/\.\.\/binding\/index\.(js|cjs)/] },
    outputOptions: {
      codeSplitting: false,
    },
  },

  // Standalone machine protocol shipped with the prebuilt `vp` archive.
  // Keep this as one self-contained file so Containerbase can extract the
  // verified release asset without installing npm dependencies.
  {
    name: 'sync-versions',
    plugins: [bundleSbom('cli-sync-versions')],
    entry: {
      'sync-versions/bin': './src/sync-versions/bin.ts',
    },
    outDir: 'dist',
    format: 'esm',
    fixedExtension: true,
    dts: false,
    clean: false,
    deps: { alwaysBundle },
    outputOptions: {
      codeSplitting: false,
    },
    inputOptions: {
      resolve: {
        mainFields: ['module', 'main'],
      },
    },
  },

  // CJS — dual-format entries
  {
    name: 'cli-cjs',
    plugins: [varlockExecPlugin(), bundleSbom('cli-cjs')],
    entry: {
      'define-config': './src/define-config.ts',
      index: './src/index.cts',
      // Match @oxlint/plugins' CJS support for compiled plugins. plugins-dev
      // uses its ESM entry for both import and require, matching upstream.
      'lint-plugins': './src/lint-plugins.ts',
    },
    outDir: 'dist',
    format: 'cjs',
    dts: false,
    clean: false,
    deps: { alwaysBundle },
    // Vitest cannot resolve an `import()` of a package in a CommonJS file in the pools
    // `vmThreads` and `vmForks`. It gives Node.js the path of the file, not its URL.
    outputOptions: { dynamicImportInCjs: false },
  },
]);

import { existsSync, realpathSync } from 'node:fs';
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';

import { format } from 'oxfmt';

// Convert native path to POSIX format for glob patterns
function toPosixPath(nativePath: string): string {
  return nativePath.split(path.sep).join(path.posix.sep);
}

import type { BuildOptions, RolldownOptions } from 'rolldown';
import { build } from 'rolldown';
import { glob } from 'tinyglobby';

import type { BundleSources, ExternalImport } from '../../scripts/bundle-sbom.ts';
import { bundleSbom } from '../../scripts/bundle-sbom.ts';
import { bundledModuleIds, generateLicenseFile } from '../../scripts/generate-license.js';
import viteRolldownConfig from '../../vite/packages/vite/rolldown.config.js';
import cliPkgJson from '../cli/package.json' with { type: 'json' };
import { isObjectValue } from '../cli/src/utils/json-value.ts';
import { readPackageManifest } from '../tools/src/package-manifest.ts';
import { assertViteConfigPatched } from '../tools/src/patch-vite-config.ts';
import { RewriteImportsPlugin } from './build-support/rewrite-imports.js';
import type { ReplacementRule } from './build-support/rewrite-module-specifiers.js';
import {
  createRolldownRewriteRules,
  createViteRewriteRules,
  rewriteModuleSpecifiers,
} from './build-support/rewrite-module-specifiers.js';
import { rewriteRolldownBindingRequires } from './build-support/rewrite-rolldown-binding.js';
import pkgJson from './package.json' with { type: 'json' };

const projectDir = import.meta.dirname;

const rolldownPluginUtilsDir = resolve(
  projectDir,
  '..',
  '..',
  'rolldown',
  'packages',
  'rolldown',
  'node_modules',
  '@rolldown',
  'pluginutils',
);

const rolldownSourceDir = resolve(projectDir, '..', '..', 'rolldown', 'packages', 'rolldown');

const rolldownViteSourceDir = resolve(projectDir, '..', '..', 'vite', 'packages', 'vite');

// Direct copies bypass generateBundle. Keep their input paths alongside the
// chunk module IDs so the report can follow each final file to its source.
const sbomDir = process.env.BUNDLE_SBOM_DIR;
const copiedFiles: BundleSources = {};
const externalImports: Array<ExternalImport> = [];

const bundledModules: Array<string> = [];

function recordCopy(from: string, to: string): boolean {
  if (sbomDir && /\.[cm]?js$/.test(to)) {
    copiedFiles[to] = { [realpathSync(from)]: [to] };
  }
  return true;
}

// Resolve imports marked external by the individual builds through Core's
// exports. Only surviving chunks can import files copied into the package.
function linkCopiedImports(): void {
  for (const { file, importer, specifier } of externalImports) {
    if (!specifier.startsWith(`${pkgJson.name}/`) || !existsSync(file)) {
      continue;
    }
    const target = fileURLToPath(import.meta.resolve(specifier));
    for (const importers of Object.values(copiedFiles[target] ?? {})) {
      importers.push(importer);
    }
  }
}

// Main build orchestration
try {
  assertViteConfigPatched(
    await readFile(join(rolldownViteSourceDir, 'src/node/config.ts'), 'utf8'),
  );
} catch (error) {
  throw new Error(
    'Prepare the Vite source before building core. From the repository root, run ' +
      '`pnpm exec tool brand-vite` and `pnpm --filter vite build-types`.',
    { cause: error },
  );
}
// The copy and build steps below only add files. Remove the previous output so
// chunks from an earlier Rolldown or Vite checkout do not ship in the package.
await rm(join(projectDir, 'dist'), { recursive: true, force: true });
await bundleRolldownPluginutils();
await bundleRolldown();
await traceRolldownModules();
await buildVite();
if (sbomDir) {
  linkCopiedImports();
  await writeFile(join(sbomDir, 'core-copies.chunks.json'), JSON.stringify(copiedFiles));
}
generateLicenseFile({
  title: 'Vite-Plus core license',
  packageName: 'Vite-Plus',
  outputPath: join(projectDir, 'LICENSE'),
  coreLicensePath: join(projectDir, '..', '..', 'LICENSE'),
  bundledModules,
  excludePackageNames: [pkgJson.name],
  extraPackages: [
    {
      packageDir: rolldownSourceDir,
      licensePaths: ['LICENSE', 'THIRD-PARTY-LICENSE'].map((name) =>
        join(projectDir, '..', '..', 'rolldown', name),
      ),
    },
    {
      packageDir: rolldownPluginUtilsDir,
    },
    {
      // Oxc injects these helpers as virtual modules without a file path.
      packageDir: join(projectDir, '..', 'cli', 'node_modules', '@oxc-project', 'runtime'),
    },
    {
      // Rolldown contains a copy of the source. The package has no license text.
      packageDir: join(projectDir, 'node_modules', 'locate-character'),
    },
    {
      packageDir: rolldownViteSourceDir,
    },
    {
      // Vite emits it as prebuilt chunks without module IDs.
      packageDir: join(rolldownViteSourceDir, 'node_modules', 'es-module-lexer'),
    },
  ],
});
if (!existsSync(join(projectDir, 'LICENSE'))) {
  throw new Error('LICENSE was not generated during build');
}
await mergePackageJson();

function hasSingleOutput(config: RolldownOptions): config is BuildOptions {
  return !Array.isArray(config.output);
}

async function buildVite() {
  const newViteRolldownConfig = viteRolldownConfig.map((config, index) => {
    config.tsconfig = join(projectDir, 'tsconfig.json');
    config.cwd = projectDir;

    if (Array.isArray(config.external)) {
      config.external = config.external.filter((external) => {
        return !(
          (typeof external === 'string' &&
            (external === 'picomatch' ||
              external === 'tinyglobby' ||
              external === 'fdir' ||
              external === 'rolldown')) ||
          external === 'yaml' ||
          (types.isRegExp(external) && (external.test('rolldown/') || external.test('vite/')))
        );
      });
    }

    if (typeof config.output === 'object' && !Array.isArray(config.output)) {
      config.output.dir = './dist/vite';
    }

    if (config.platform === 'node') {
      if (config.resolve) {
        if (Array.isArray(config.resolve?.conditionNames)) {
          config.resolve?.conditionNames?.unshift('dev');
        } else {
          config.resolve.conditionNames = ['dev'];
        }
      } else {
        config.resolve = {
          conditionNames: ['dev'],
        };
      }
    }

    if (Array.isArray(config.plugins)) {
      config.plugins = [
        // Add RewriteImportsPlugin to handle vite/rolldown import rewrites
        RewriteImportsPlugin,
        {
          name: 'fix-module-runner-dynamic-request-url',
          transform(_, id, meta) {
            if (id.endsWith(join('vite', 'src', 'module-runner', 'runner.ts'))) {
              const { magicString } = meta;
              if (magicString) {
                // Fix dynamicRequest to use the server-normalized module URL
                // (mod.url) instead of the raw URL parameter for relative path
                // resolution. The raw `url` can be a file:// URL (e.g. from
                // VitePress's `import(pathToFileURL(entryPath).href)`) which
                // pathe.join normalizes into a malformed "file:/..." path.
                // mod.url is always a server-normalized URL (e.g. /@fs/...)
                // that posixJoin handles correctly.
                magicString.replace(
                  'posixJoin(posixDirname(url), dep)',
                  'posixJoin(posixDirname(mod.url), dep)',
                );
                return {
                  code: magicString,
                };
              }
            }
            return undefined;
          },
        },
        {
          name: 'rewrite-static-paths',
          transform(_, id, meta) {
            if (id.endsWith(join('vite', 'src', 'node', 'constants.ts'))) {
              const { magicString } = meta;
              if (magicString) {
                magicString.replace(
                  `export const VITE_PACKAGE_DIR: string = resolve(
  fileURLToPath(import.meta.url),
  '../../..',
)`,
                  // From 'node_modules/@voidzero-dev/vite-plus-core/dist/vite/node/chunks/const.js' to  'node_modules/@voidzero-dev/vite-plus-core'
                  `export const VITE_PACKAGE_DIR: string = path.join(fileURLToPath(/** #__KEEP__ */import.meta.url), '..', '..', '..', '..', '..')`,
                );
                magicString.replace(
                  `export const CLIENT_ENTRY: string = resolve(
  VITE_PACKAGE_DIR,
  'dist/client/client.mjs',
)`,
                  `export const CLIENT_ENTRY = path.join(VITE_PACKAGE_DIR, 'dist/vite/client/client.mjs')`,
                );
                magicString.replace(
                  `export const BUNDLED_DEV_CLIENT_ENTRY: string = resolve(
  VITE_PACKAGE_DIR,
  'dist/client/bundledDevClient.mjs',
)`,
                  `export const BUNDLED_DEV_CLIENT_ENTRY = path.join(VITE_PACKAGE_DIR, 'dist/vite/client/bundledDevClient.mjs')`,
                );
                magicString.replace(
                  `export const ENV_ENTRY: string = resolve(
  VITE_PACKAGE_DIR,
  'dist/client/env.mjs',
)`,
                  `export const ENV_ENTRY = path.join(VITE_PACKAGE_DIR, 'dist/vite/client/env.mjs')`,
                );
                magicString.replace(
                  `const { version } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url)).toString(),
)`,
                  `import { version } from '../../package.json' with { type: 'json' }`,
                );
                return {
                  code: magicString,
                };
              }
            }
            if (id.endsWith(join('vite', 'src', 'node', 'plugins', 'clientInjections.ts'))) {
              const { magicString } = meta;
              if (magicString) {
                // Resolve the runtime bundled with core. Keep ROLLDOWN_DEV_RUNTIME_ENTRY
                // unchanged: it also matches the import in bundledDevClient.mjs.
                magicString.replace(
                  'import.meta.resolve(ROLLDOWN_DEV_RUNTIME_ENTRY)',
                  `import.meta.resolve('${pkgJson.name}/rolldown/experimental/runtime')`,
                );
                return { code: magicString };
              }
            }
            return undefined;
          },
        },
        ...config.plugins.filter((plugin) => {
          return !(
            typeof plugin === 'object' &&
            plugin !== null &&
            'name' in plugin &&
            (plugin.name === 'rollup-plugin-license' || plugin.name === 'bundle-limit')
          );
        }),
      ];
    }

    config.plugins = [
      config.plugins,
      bundleSbom(`core-vite-${index}`, { project: rolldownViteSourceDir, externalImports }),
    ];
    if (!hasSingleOutput(config)) {
      throw new Error('The Vite build requires one output per Rolldown configuration');
    }
    return config;
  });

  for (const { output } of await build(newViteRolldownConfig)) {
    bundledModules.push(...bundledModuleIds(output));
  }

  // Copy additional vite files

  await cp(join(rolldownViteSourceDir, 'misc'), join(projectDir, 'dist/vite/misc'), {
    recursive: true,
    filter: recordCopy,
  });

  // `vp dev`, `vp build`, and `vp preview` start through Vite's bin script, as
  // `vite` does (see BUNDLING.md). Point its CLI import at the `dist/vite` layout.
  const binSource = join(rolldownViteSourceDir, 'bin', 'vite.js');
  const binOutput = join(projectDir, 'dist/vite/bin/vite.js');
  const viteBin = await readFile(binSource, 'utf8');
  const viteBinCliImport = `import('../dist/node/cli.js')`;
  if (!viteBin.includes(viteBinCliImport)) {
    throw new Error(
      `Expected vite bin/vite.js to contain \`${viteBinCliImport}\`; ` +
        'update the bin/vite.js rewrite in packages/core/build.ts for the current upstream script.',
    );
  }
  await mkdir(dirname(binOutput), { recursive: true });
  await writeFile(binOutput, viteBin.replaceAll(viteBinCliImport, `import('../node/cli.js')`));
  recordCopy(binSource, binOutput);

  // Copy and rewrite .d.ts files
  // Normalize glob pattern to use forward slashes on Windows
  const dtsFiles = await glob(
    toPosixPath(join(rolldownViteSourceDir, 'dist', 'node', '**/*.d.ts')),
    { absolute: true },
  );

  for (const dtsFile of dtsFiles) {
    const file = await readFile(dtsFile, 'utf8');
    // Normalize paths to use forward slashes for consistent replacement on Windows
    const relativePath = toPosixPath(dtsFile).replace(
      toPosixPath(join(rolldownViteSourceDir, 'dist', 'node')),
      '',
    );
    const dstFilePath = join(projectDir, 'dist', 'vite', 'node', relativePath);
    const rewrittenFile = rewriteModuleSpecifiers(file, dtsFile, {
      rules: [...createViteRewriteRules(pkgJson.name), ...createRolldownRewriteRules(pkgJson.name)],
    });
    await writeFile(dstFilePath, rewrittenFile);
  }

  // Copy type files
  // Normalize glob pattern to use forward slashes on Windows
  const srcTypeFiles = await glob(toPosixPath(join(rolldownViteSourceDir, 'types', '**/*.d.ts')), {
    absolute: true,
  });

  await mkdir(join(projectDir, 'dist/vite/types'), { recursive: true });

  for (const srcDtsFile of srcTypeFiles) {
    const file = await readFile(srcDtsFile, 'utf8');
    // Normalize paths to use forward slashes for consistent replacement on Windows
    const relativePath = toPosixPath(srcDtsFile).replace(
      toPosixPath(join(rolldownViteSourceDir, 'types')),
      '',
    );
    const dstFilePath = join(projectDir, 'dist', 'vite', 'types', relativePath);
    const dir = dirname(dstFilePath);
    if (!existsSync(dir)) {
      await mkdir(dir, { recursive: true });
    }
    let rewrittenFile = rewriteModuleSpecifiers(file, srcDtsFile, {
      rules: [...createViteRewriteRules(pkgJson.name), ...createRolldownRewriteRules(pkgJson.name)],
    });
    // Upstream bug (vitejs/vite#21863, commit cc39e5540): `node/index.ts`
    // re-exports `KnownQueryTypeMap` from `#types/importGlob`, but the type is
    // declared there without `export`. Bundling vite's types into a downstream
    // project then fails with `[MISSING_EXPORT]`. Add the missing `export` here
    // until it is fixed upstream (drop this once vite exports it).
    if (relativePath === '/importGlob.d.ts') {
      const knownQueryTypeMapPattern = /^type KnownQueryTypeMap\b/m;
      if (!knownQueryTypeMapPattern.test(rewrittenFile)) {
        throw new Error(
          'Expected vite types/importGlob.d.ts to declare non-exported KnownQueryTypeMap. ' +
            'Upstream may have fixed vitejs/vite#21863; remove the KnownQueryTypeMap export workaround from packages/core/build.ts.',
        );
      }
      rewrittenFile = rewrittenFile.replace(
        knownQueryTypeMapPattern,
        'export type KnownQueryTypeMap',
      );
    }
    await writeFile(dstFilePath, rewrittenFile);
  }

  await cp(
    join(rolldownViteSourceDir, 'client.d.ts'),
    join(projectDir, 'dist', 'vite', 'client.d.ts'),
  );
}

async function bundleRolldownPluginutils() {
  await mkdir(join(projectDir, 'dist', 'pluginutils'), { recursive: true });

  await cp(join(rolldownPluginUtilsDir, 'dist'), join(projectDir, 'dist', 'pluginutils'), {
    recursive: true,
    filter: recordCopy,
  });
}

async function bundleRolldown() {
  await mkdir(join(projectDir, 'dist/rolldown'), { recursive: true });

  const { version: rolldownVersion } = readPackageManifest(join(rolldownSourceDir, 'package.json'));
  if (!rolldownVersion) {
    throw new Error('Missing Rolldown package version');
  }
  // Rolldown 1.3.4 calls a lazy `(__require())` helper; earlier releases call
  // `__require.resolve` directly.
  const webContainerVersionLookup =
    /JSON\.parse\(fs\.readFileSync\((?:__require|\(\/\* @__PURE__ \*\/ __require\(\)\))\.resolve\("rolldown\/package\.json"\), "utf-8"\)\)\.version/g;
  let webContainerVersionRewrites = 0;
  const rolldownFiles = new Set<string>();

  await cp(join(rolldownSourceDir, 'dist'), join(projectDir, 'dist/rolldown'), {
    recursive: true,
    filter: async (from, to) => {
      if ((await stat(from)).isFile()) {
        rolldownFiles.add(to);
        recordCopy(from, to);
      }
      return true;
    },
  });

  // Platform suffixes Vite+ publishes native packages for, e.g. `darwin-arm64`
  // from `aarch64-apple-darwin`. `@rolldown/binding-*` uses the same napi
  // suffix convention, so these are the loader branches release builds
  // redirect to `<napi.packageName>-<suffix>`. `@napi-rs/cli` loads lazily
  // because only release builds need it (it costs ~120ms to import).
  let vitePlusPlatformSuffixes: ReadonlySet<string> | undefined;
  if (process.env.RELEASE_BUILD) {
    const { parseTriple } = await import('@napi-rs/cli');
    vitePlusPlatformSuffixes = new Set(
      cliPkgJson.napi.targets.map((target) => parseTriple(target).platformArchABI),
    );
  }
  const rewrittenSuffixes = new Set<string>();
  let bindingSpecifierRewrites = 0;
  let bindingGuardRewrites = 0;

  // Rewrite @rolldown/pluginutils imports in JS and type declaration files
  for (const file of rolldownFiles) {
    if (
      file.endsWith('.mjs') ||
      file.endsWith('.js') ||
      file.endsWith('.d.mts') ||
      file.endsWith('.d.ts')
    ) {
      let source = await readFile(file, 'utf8');
      // WebContainer downloads the upstream WASM binding. Inline Rolldown's
      // version so it needs neither an undeclared package nor Vite+'s version.
      source = source.replaceAll(webContainerVersionLookup, () => {
        webContainerVersionRewrites++;
        return JSON.stringify(rolldownVersion);
      });
      const rules: Array<ReplacementRule> = [...createRolldownRewriteRules(pkgJson.name)];
      if (vitePlusPlatformSuffixes) {
        const result = rewriteRolldownBindingRequires(source, {
          packageName: cliPkgJson.napi.packageName,
          platformSuffixes: vitePlusPlatformSuffixes,
          // The platform packages publish at the CLI version. The core version
          // encodes the bundled Vite version instead (rfcs/core-version-alignment.md).
          version: cliPkgJson.version,
        });
        source = result.source;
        for (const suffix of result.rewrittenSuffixes) {
          rewrittenSuffixes.add(suffix);
        }
        bindingSpecifierRewrites += result.specifierRewrites;
        bindingGuardRewrites += result.guardRewrites;
      }
      const newSource = rewriteModuleSpecifiers(source, file, { rules });
      await writeFile(file, newSource);
    }
  }

  if (webContainerVersionRewrites !== 1) {
    throw new Error(
      `bundleRolldown: expected one WebContainer version lookup, found ${webContainerVersionRewrites}; ` +
        'review the upstream fallback and update or remove its version rewrite',
    );
  }

  // Every published platform suffix must find its loader branch, and each
  // redirected branch requires the platform package twice (the binding itself
  // and its package.json version guard) with one guard. A napi-rs upgrade
  // that reshapes the generated loader, or a Rolldown loader that drops a
  // branch, breaks these invariants; fail the release build instead of
  // shipping a partial rewrite.
  if (vitePlusPlatformSuffixes) {
    const missing = [...vitePlusPlatformSuffixes].filter((s) => !rewrittenSuffixes.has(s));
    if (missing.length > 0 || bindingSpecifierRewrites !== bindingGuardRewrites * 2) {
      throw new Error(
        `bundleRolldown: unexpected Rolldown binding loader shape ` +
          `(${bindingSpecifierRewrites} specifier rewrites, ${bindingGuardRewrites} guard rewrites` +
          (missing.length > 0 ? `, missing platform branches: ${missing.join(', ')}` : '') +
          `); update build-support/rewrite-rolldown-binding.ts for the current napi-rs loader format`,
      );
    }
  }
}

// Core copies Rolldown's dist, so no build above reports the packages in it.
// Trace the entries from source, without output files.
async function traceRolldownModules() {
  const { dependencies, exports } = readPackageManifest(join(rolldownSourceDir, 'package.json'));
  const input = ['./src/cli/index.ts'];
  for (const entry of isObjectValue(exports) ? Object.values(exports) : []) {
    if (isObjectValue(entry) && typeof entry.dev === 'string') {
      input.push(entry.dev);
    }
  }
  if (input.length === 1) {
    throw new Error('Update the license trace: Rolldown exports have no `dev` entries');
  }
  const { output } = await build({
    cwd: rolldownSourceDir,
    input,
    platform: 'node',
    external: [/@rolldown\/binding-/, /rolldown-binding\./, ...Object.keys(dependencies ?? {})],
    write: false,
  });
  bundledModules.push(...bundledModuleIds(output));
}

async function mergePackageJson() {
  const rolldownPkg = readPackageManifest(join(rolldownSourceDir, 'package.json'));
  const vitePkg = readPackageManifest(join(rolldownViteSourceDir, 'package.json'));
  const destPkgPath = resolve(projectDir, 'package.json');
  const destPkg = readPackageManifest(destPkgPath);

  destPkg.peerDependencies = vitePkg.peerDependencies;
  destPkg.peerDependenciesMeta = vitePkg.peerDependenciesMeta;

  destPkg.bundledVersions = {
    vite: vitePkg.version,
    rolldown: rolldownPkg.version,
  };

  const { code, errors } = await format(destPkgPath, JSON.stringify(destPkg, null, 2) + '\n', {
    sortPackageJson: true,
  });
  if (errors.length > 0) {
    for (const error of errors) {
      console.error(error);
    }
    process.exit(1);
  }
  await writeFile(destPkgPath, code);
}

/**
 * Bundle tsdown and its extensions into `dist/tsdown`.
 *
 * The bundle contains no Rolldown. `src/pack-rolldown` loads the copy of the
 * active `vite` at run time.
 */
import { realpathSync } from 'node:fs';
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, posix, resolve, sep } from 'node:path';

import type { Plugin } from 'rolldown';
import { build } from 'rolldown';
import { dts } from 'rolldown-plugin-dts';
import { glob } from 'tinyglobby';

import type { BundleSources } from '../../../scripts/bundle-sbom.ts';
import { bundleSbom } from '../../../scripts/bundle-sbom.ts';
import { bundledModuleIds } from '../../../scripts/generate-license.ts';
import { readPackageManifest } from '../../tools/src/package-manifest.ts';
import { isStringRecord } from '../src/utils/json-value.ts';
import { buildCjsDeps } from './build-cjs-deps.ts';
import { replaceThirdPartyCjsRequires } from './find-create-require.ts';

const projectDir = resolve(import.meta.dirname, '..');
const tsdownSourceDir = join(projectDir, 'node_modules/tsdown');
const tsdownDistDir = join(projectDir, 'dist/tsdown');
const rolldownHostDir = join(projectDir, 'src/pack-rolldown');

const require = createRequire(import.meta.url);
const tsdownPkg = readPackageManifest(join(tsdownSourceDir, 'package.json'));

// `@tsdown/exe` and `@tsdown/css` are bundled instead of declared as peers. They
// have a hard peer dependency on `tsdown` and import `tsdown/internal`, but
// `vite-plus` exposes no resolvable top-level `tsdown` package. The bundle
// resolves `tsdown/internal` to the bundled tsdown at build time, so
// `vp pack --exe` and CSS bundling work without an extra install.
// See https://github.com/voidzero-dev/vite-plus/issues/1586
const bundledExtensions = new Set(['@tsdown/exe', '@tsdown/css']);

// `@tsdown/css` loads the preprocessors, and `postcss-load-config` loads the
// parsers of a PostCSS config. tsdown does not declare them as peers.
const CSS_PEERS = ['jiti', 'less', 'sass', 'sass-embedded', 'stylus', 'tsx', 'yaml'];

// Convert a native path to POSIX format for glob patterns.
function toPosixPath(nativePath: string): string {
  return nativePath.split(sep).join(posix.sep);
}

/**
 * Resolve `rolldown` and its subpaths to the modules that load Rolldown from the
 * active `vite`. An import that those modules do not provide fails the build.
 */
function rolldownHostPlugin(namespaceImport: string): Plugin {
  return {
    name: 'vite-plus-rolldown-host',
    resolveId: {
      order: 'pre',
      async handler(id, importer) {
        const match = /^rolldown(?:\/(.+))?$/.exec(id);
        if (!match) {
          return undefined;
        }
        // The declaration plugin maps the source file to its generated types.
        const host = join(rolldownHostDir, `${match[1] ?? 'index'}.ts`);
        const resolved = await this.resolve(host, importer, { skipSelf: true });
        // Without a host module, the bundle would contain a second Rolldown.
        return resolved ?? this.error(`${importer} imports ${id}. Add ${host}.`);
      },
    },
    transform: {
      order: 'pre',
      // tsdown exports the whole `Rolldown` namespace. An `import *` from the
      // host module has only the listed exports.
      handler(code) {
        const updated = code.replaceAll(/import \* as (\w+) from "rolldown";/g, namespaceImport);
        return updated === code ? undefined : { code: updated };
      },
    },
  };
}

/** Bundle tsdown. Returns the IDs of the bundled modules. */
export async function bundleTsdown(): Promise<Array<string>> {
  // Everything else in tsdown's peer dependencies stays external. `lightningcss`
  // (a native module) and `postcss` also stay external: `@tsdown/css` pulls them
  // in and they cannot be bundled. Both are `dependencies`, so they resolve at
  // run time and CSS bundling works without an extra install.
  //
  // The declaration plugin imports `yuku` and `yuku/utils`. Keep them external
  // so Yuku can resolve its native binding for the user's platform.
  //
  // The declaration plugin resolves `tsrs` at run time and loads its native
  // binding. Keep it external. It is a `dependency`, not a peer, so the peer
  // list does not cover it.
  //
  // `src/pack-rolldown` loads Rolldown through `vite`.
  const external = [...packPeerNames(), 'lightningcss', 'postcss', 'tsrs', 'vite', 'yuku'];
  const isExternal = (id: string) =>
    external.some((name) => id === name || id.startsWith(`${name}/`));

  const thirdPartyCjsModules = new Map<string, Set<string>>();

  // Build tsdown's CLI entry plus the bundled `@tsdown/exe` and `@tsdown/css`
  // extensions as stable named entries (`tsdown-exe.js`, `tsdown-css.js`).
  // `internal` is `tsdown/internal`. `vp pack` expands `pack.workspace` with
  // its `resolveWorkspace`.
  const { output } = await build({
    input: {
      run: join(tsdownSourceDir, 'dist/run.mjs'),
      index: join(tsdownSourceDir, 'dist/index.mjs'),
      internal: join(tsdownSourceDir, 'dist/internal.mjs'),
      'tsdown-exe': require.resolve('@tsdown/exe'),
      'tsdown-css': require.resolve('@tsdown/css'),
    },
    output: {
      format: 'esm',
      cleanDir: true,
      dir: tsdownDistDir,
      entryFileNames: '[name].js',
    },
    platform: 'node',
    external: isExternal,
    plugins: [
      // wireBundledExtensions connects tsdown to the extension entries after bundling.
      bundleSbom('cli-tsdown', { project: tsdownSourceDir }),
      rolldownHostPlugin('import { namespace as $1 } from "rolldown";'),
      {
        name: 'find-third-party-cjs-requires',
        async transform(code, id) {
          if (id.endsWith('.js') || id.endsWith('.mjs')) {
            const { code: updatedCode, modules: thirdPartyModules } =
              await replaceThirdPartyCjsRequires(code, id, new Set(external));
            for (const module of thirdPartyModules) {
              const importers = thirdPartyCjsModules.get(module) ?? new Set<string>();
              importers.add(id);
              thirdPartyCjsModules.set(module, importers);
            }
            return { code: updatedCode };
          }
          return undefined;
        },
      },
    ],
  });

  const cjsModules = await buildCjsDeps(thirdPartyCjsModules, tsdownDistDir);

  const { output: dtsOutput } = await build({
    input: {
      index: join(tsdownSourceDir, 'dist/index.d.mts'),
      internal: join(tsdownSourceDir, 'dist/internal.d.mts'),
    },
    output: {
      format: 'esm',
      dir: tsdownDistDir,
    },
    external: (id) => id === '#rolldown-types' || isExternal(id),
    plugins: [
      // The `Rolldown` namespace that `vite` exports has no values. Core also
      // exports the module itself, so `Rolldown.build` keeps its type. TypeScript
      // reads the namespace from `vite` when that entry is missing.
      rolldownHostPlugin('import * as $1 from "#rolldown-types";'),
      dts({
        generator: 'oxc',
        dtsOnly: true,
      }),
    ],
  });

  // tsdown's `shims` option resolves this file from its own directory with
  // `path.resolve(import.meta.dirname, '..', 'esm-shims.js')`.
  const shimsSource = join(tsdownSourceDir, 'esm-shims.js');
  const shimsOutput = join(projectDir, 'dist/esm-shims.js');
  await copyFile(shimsSource, shimsOutput);
  // The copy bypasses the bundle report, so record its source here.
  const sbomDir = process.env.BUNDLE_SBOM_DIR;
  if (sbomDir) {
    const copies: BundleSources = {
      [shimsOutput]: { [realpathSync(shimsSource)]: [shimsOutput] },
    };
    await writeFile(join(sbomDir, 'cli-copies.chunks.json'), JSON.stringify(copies));
  }

  await copyFile(
    join(rolldownHostDir, 'upstream-types.d.cts'),
    join(tsdownDistDir, 'upstream-types.d.cts'),
  );

  // `vite-plus/pack/client` refers to this file, which is `tsdown/client`.
  await copyFile(join(tsdownSourceDir, 'client.d.ts'), join(tsdownDistDir, 'client.d.ts'));

  await brandTsdown();
  await wireBundledExtensions();

  return [...bundledModuleIds([...output, ...dtsOutput]), ...cjsModules];
}

/** The packages whose license texts the bundled module IDs do not cover. */
export function tsdownLicensePackages(): Array<{ packageDir: string; version?: string }> {
  const { inlinedDependencies } = tsdownPkg;
  return [
    { packageDir: tsdownSourceDir },
    // tsdown inlines these packages in its published files, so the module IDs
    // belong to tsdown. The `devDependencies` supply their license texts.
    ...Object.entries(isStringRecord(inlinedDependencies) ? inlinedDependencies : {}).map(
      ([name, version]) => ({ packageDir: join(projectDir, 'node_modules', name), version }),
    ),
  ];
}

/**
 * The optional peers that the bundle loads at run time. Isolated installs need
 * them in the manifest of `vite-plus`, or `dist/tsdown` cannot resolve them.
 *
 * They accept every version. npm rejects the install when an optional peer of a
 * direct dependency does not match, and only warns below that level. Core
 * declared these peers before, so a project with an older `vue-tsc` or `publint`
 * still installs.
 */
export function packPeerNames(): Array<string> {
  // Read the `rolldown-plugin-dts` that tsdown depends on, which is the copy in
  // the bundle, rather than the direct development dependency.
  const dtsPkg = readPackageManifest(
    createRequire(join(realpathSync(tsdownSourceDir), 'package.json')).resolve(
      'rolldown-plugin-dts/package.json',
    ),
  );
  // The bundle contains the extensions and loads Rolldown from `vite`. `tsrs` is
  // a `dependency`. As an optional peer, it could split `vite-plus` into two
  // variants in one workspace.
  const provided = new Set([...bundledExtensions, 'rolldown', 'tsrs']);
  return [
    ...new Set([
      ...Object.keys(dtsPkg.peerDependencies ?? {}),
      ...Object.keys(tsdownPkg.peerDependencies ?? {}),
      ...CSS_PEERS,
    ]),
  ].filter((name) => !provided.has(name));
}

async function brandTsdown() {
  // Rolldown's chunking decides which shared chunk holds the patched code: the
  // missing-entry message (`build-*.js` or `options-*.js`) and the logger
  // (`main-*.js` or `debug-*.js`). Scan every chunk.
  const chunkFiles = await glob(toPosixPath(join(tsdownDistDir, '*.js')), { absolute: true });
  if (chunkFiles.length === 0) {
    throw new Error('brandTsdown: no chunk found in dist/tsdown/');
  }

  const search = '"tsdown <your-file>"';
  const replacement = '"vp pack <your-file>"';
  let patched = false;

  for (const chunkFile of chunkFiles) {
    const content = await readFile(chunkFile, 'utf8');
    if (content.includes(search)) {
      await writeFile(chunkFile, content.replace(search, replacement), 'utf8');
      console.log(`Branded tsdown → vp pack in ${chunkFile}`);
      patched = true;
    }
  }

  if (!patched) {
    throw new Error(`brandTsdown: pattern ${search} not found in any build chunk`);
  }

  // The styleText proxy is local to the logger chunk, but Rolldown may rename
  // it to avoid a binding conflict. Capture and reuse its emitted name.
  const loggerPatches = [
    {
      search:
        /output\("warn", `\\n\$\{(styleText\$?\w*)\.bgYellow\(" WARN "\)\} \$\{message\}\\n`\);/g,
      replacement: 'output("warn", `${$1.bold.yellow("warn:")} ${message}`);',
    },
    {
      search:
        /output\("error", `\\n\$\{(styleText\$?\w*)\.bgRed\(" ERROR "\)\} \$\{format\(msgs\)\}\\n`\);/g,
      replacement:
        'output("error", `${$1.bold.red("error:")} ${format(msgs).replace(/^([A-Za-z]*Error):\\s*/, "")}`);',
    },
  ];
  let loggerPatched = false;

  for (const candidateFile of chunkFiles) {
    let content = await readFile(candidateFile, 'utf8');
    let changed = false;
    for (const { search, replacement } of loggerPatches) {
      if (!search.test(content)) {
        continue;
      }
      content = content.replaceAll(search, replacement);
      changed = true;
    }
    if (!changed) {
      continue;
    }
    await writeFile(candidateFile, content, 'utf8');
    console.log(`Branded tsdown logger prefixes in ${candidateFile}`);
    loggerPatched = true;
  }

  if (!loggerPatched) {
    throw new Error('brandTsdown: logger prefix patterns not found in any chunk');
  }
}

// Wire the bundled `@tsdown/exe` and `@tsdown/css` extensions into the bundled
// tsdown so they load from the local chunks instead of resolving external
// top-level packages. See https://github.com/voidzero-dev/vite-plus/issues/1586
async function wireBundledExtensions() {
  // Scan every emitted chunk, not just `build-*.js`: which chunk rolldown hoists
  // these call sites into depends on its chunking heuristics, so don't pin to one.
  const chunkFiles = await glob(toPosixPath(join(tsdownDistDir, '*.js')), { absolute: true });
  if (chunkFiles.length === 0) {
    throw new Error('wireBundledExtensions: no chunk found in dist/tsdown/');
  }

  // Route `@tsdown/exe` and `@tsdown/css` to the bundled entries.
  //   - `importWithError("@tsdown/exe")` dynamically imports a runtime string,
  //     which rolldown cannot follow, so rewrite the call site to the chunk.
  //   - `pkgExists("@tsdown/css")` resolves the top-level package at runtime;
  //     since it is bundled now, force it on and point the import at the chunk.
  // `@tsdown/css` still imports `lightningcss` (a native module that cannot be
  // bundled), which resolves to the `lightningcss` dependency of `vite-plus`.
  let exeWired = false;
  let cssWired = false;
  // The `import("@tsdown/css")` call site may already be deduped to the bundled
  // entry by rolldown; track whether the bundled load ends up referenced either
  // way so a silent miss (no rewrite and no dedup) fails the build.
  let cssLoadWired = false;
  // Newer rolldown neither leaves `import("@tsdown/css")` as a literal nor dedupes
  // it to the `tsdown-css` entry: it splits `@tsdown/css` into its own generated
  // chunk (`import("./dist-<hash>.js")`), leaving a redundant duplicate of the
  // `tsdown-css.js` bundle. Collect those generated chunks (keyed off the stable
  // `{ CssPlugin }` destructure, not the hashed name) so they can be dropped once
  // the call site is repointed at the stable entry.
  const redundantCssChunks = new Set<string>();
  for (const chunkFile of chunkFiles) {
    let content = await readFile(chunkFile, 'utf8');
    let changed = false;
    if (content.includes('importWithError("@tsdown/exe")')) {
      content = content.replaceAll('importWithError("@tsdown/exe")', 'import("./tsdown-exe.js")');
      exeWired = true;
      changed = true;
    }
    if (content.includes('pkgExists("@tsdown/css")')) {
      content = content.replaceAll('pkgExists("@tsdown/css")', 'true');
      cssWired = true;
      changed = true;
    }
    if (content.includes('import("@tsdown/css")')) {
      content = content.replaceAll('import("@tsdown/css")', 'import("./tsdown-css.js")');
      changed = true;
    }
    const cssChunkImport = content.match(/const \{ CssPlugin \} = await import\("(\.\/[^"]+)"\)/);
    if (cssChunkImport && cssChunkImport[1] !== './tsdown-css.js') {
      content = content.replaceAll(
        cssChunkImport[0],
        'const { CssPlugin } = await import("./tsdown-css.js")',
      );
      redundantCssChunks.add(cssChunkImport[1].slice(2));
      changed = true;
    }
    if (content.includes('import("./tsdown-css.js")')) {
      cssLoadWired = true;
    }
    if (changed) {
      await writeFile(chunkFile, content);
    }
  }
  // Drop the now-orphaned duplicate `@tsdown/css` chunks emitted by rolldown.
  for (const chunk of redundantCssChunks) {
    await rm(join(tsdownDistDir, chunk), { force: true });
  }
  if (!exeWired) {
    throw new Error('wireBundledExtensions: `importWithError("@tsdown/exe")` not found');
  }
  if (!cssWired) {
    throw new Error('wireBundledExtensions: `pkgExists("@tsdown/css")` not found');
  }
  if (!cssLoadWired) {
    throw new Error('wireBundledExtensions: bundled `./tsdown-css.js` is never imported');
  }
}

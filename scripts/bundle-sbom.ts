import { globSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';

import type { Plugin, RolldownPluginOption } from 'rolldown';

// Prebuilt chunks emitted with emitFile can have no module IDs. Accept only
// a unique byte-for-byte match in the upstream project's direct dependencies.
function prebuiltSource(project: string, file: string, code: string) {
  const cwd = join(project, 'node_modules');
  const matches = new Set<string>();
  for (const pkg of globSync(['*', '@*/*'], { cwd })) {
    if (pkg.startsWith('@') && !pkg.includes('/')) {
      continue;
    }
    const dir = join(cwd, pkg);
    for (const path of globSync(`**/${basename(file)}`, {
      cwd: dir,
      exclude: ['node_modules/**'],
    })) {
      const source = join(dir, path);
      if (readFileSync(source, 'utf8') === code) {
        matches.add(realpathSync(source));
      }
    }
  }
  return matches.size === 1 ? [...matches] : [];
}

// Only the report pass loads the plugin. Ordinary builds and published packages
// must not depend on a successful inventory or contain its output.
export function bundleSbom(name: string, project?: string): RolldownPluginOption {
  const dir = process.env.BUNDLE_SBOM_DIR;
  if (!dir) {
    return;
  }

  const filename = `${name}.cdx.json`;
  const collect: Plugin = {
    name: 'collect-bundle-sbom',
    generateBundle(options, bundle) {
      const asset = bundle[filename];
      if (asset?.type !== 'asset') {
        throw new Error(`Missing SBOM for ${name}`);
      }
      writeFileSync(join(dir, filename), asset.source);
      delete bundle[filename];

      // Keep absolute paths in the private build inputs to follow chunks
      // through subsequent copies and bundles, including workspace packages.
      const chunks: Record<string, Array<string>> = {};
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === 'chunk' && /\.[cm]?js$/.test(chunk.fileName)) {
          const file = resolve(options.dir ?? '.', chunk.fileName);
          const ids = chunk.moduleIds.filter(isAbsolute);
          chunks[file] = ids.length || !project ? ids : prebuiltSource(project, file, chunk.code);
        }
      }
      writeFileSync(join(dir, `${name}.chunks.json`), JSON.stringify(chunks));
    },
  };

  return import('rollup-plugin-sbom').then(({ default: sbom }) => [
    sbom({
      rootComponentType: 'library',
      outFormats: ['json'],
      outDir: '.',
      outFilename: `${name}.cdx`,
      saveTimestamp: false,
      includeWellKnown: false,
    }),
    collect,
  ]);
}

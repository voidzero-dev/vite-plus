import { existsSync, globSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import type {
  ModuleInfo,
  OutputChunk,
  Plugin,
  PluginContext,
  RolldownPluginOption,
} from 'rolldown';

import type { JsonObject, JsonValue } from '../packages/cli/src/utils/json-value.ts';
import { readJsonObject } from './json.ts';

const root = resolve(import.meta.dirname, '..');
const manifests = new Map<string, JsonObject>();

interface ModulePackage {
  name: string;
  dir: string;
  key: string;
  inlined: JsonValue | undefined;
}

export function modulePackage(id: string): ModulePackage | undefined {
  // Walk up from the actual module, skipping nested type-only package.json
  // files. This works for both vendored source and parallel pnpm versions.
  for (let dir = dirname(id); dir !== root && dir !== dirname(dir); dir = dirname(dir)) {
    if (basename(dir) === 'node_modules') {
      break;
    }
    const path = join(dir, 'package.json');
    if (!existsSync(path)) {
      continue;
    }
    const manifest = manifests.get(path) ?? readJsonObject(path);
    manifests.set(path, manifest);
    if (typeof manifest.name === 'string' && typeof manifest.version === 'string') {
      return {
        name: manifest.name,
        dir,
        key: `${manifest.name}@${manifest.version}`,
        inlined: manifest.inlinedDependencies,
      };
    }
  }
  return undefined;
}

// Output path -> bundled module ID -> files that import that module.
export type BundleSources = Record<string, Record<string, Array<string>>>;

export interface ExternalImport {
  file: string;
  importer: string;
  specifier: string;
}

interface BundleOptions {
  // Upstream project that loads the bundled entries and prebuilt chunks.
  project?: string;
  entryImporters?: Map<string, Set<string>>;
  externalImports?: Array<ExternalImport>;
}

// Rolldown does not list importers for externals. Match each module's resolved
// imports against those still present in its output chunk.
function externalSpecifiers(info: ModuleInfo | null, chunk: OutputChunk): Array<string> {
  if (!info) {
    return [];
  }
  return [
    ...info.importedIds.filter((id) => chunk.imports.includes(id)),
    ...info.dynamicallyImportedIds.filter((id) => chunk.dynamicImports.includes(id)),
  ];
}

// Follow tree-shaken re-exports within the same package. Crossing another
// package here would turn a transitive dependency into a direct one.
function moduleImporters(
  context: PluginContext,
  id: string,
  file: string,
  emitted: Set<string>,
  { project, entryImporters }: BundleOptions,
): Array<string> {
  const pending = new Set([id]);
  const importers = new Set<string>();
  for (const source of pending) {
    const info = context.getModuleInfo(source);
    if (!info) {
      continue;
    }
    if (info.isEntry) {
      importers.add(file);
      if (project) {
        importers.add(join(project, 'package.json'));
      }
    }
    for (const importer of [...info.importers, ...info.dynamicImporters]) {
      const originalImporters = entryImporters?.get(importer);
      if (originalImporters) {
        for (const path of originalImporters) {
          importers.add(path);
        }
        continue;
      }
      if (
        emitted.has(importer) ||
        (isAbsolute(importer) && modulePackage(importer)?.key !== modulePackage(id)?.key)
      ) {
        importers.add(importer);
      } else {
        pending.add(importer);
      }
    }
  }
  return [...importers];
}

// Prebuilt chunks emitted with emitFile can have no module IDs. Accept only
// a unique byte-for-byte match in the upstream project's direct dependencies.
function prebuiltSource(project: string, file: string, code: string): string | undefined {
  const cwd = join(project, 'node_modules');
  const pattern = `**/${basename(file)}`;
  const matches = new Set<string>();
  for (const pkg of globSync(['*', '@*/*'], { cwd })) {
    if (pkg.startsWith('@') && !pkg.includes('/')) {
      continue;
    }
    const dir = join(cwd, pkg);
    for (const path of globSync(pattern, {
      cwd: dir,
      exclude: ['node_modules/**'],
    })) {
      const source = join(dir, path);
      if (readFileSync(source, 'utf8') === code) {
        matches.add(realpathSync(source));
      }
    }
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

// Only the report pass loads the plugin. Ordinary builds and published packages
// must not depend on a successful inventory or contain its output.
export function bundleSbom(name: string, sources: BundleOptions = {}): RolldownPluginOption {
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
      const outputs = Object.values(bundle)
        .filter((output) => output.type === 'chunk')
        .map((chunk) => ({ chunk, ids: chunk.moduleIds.filter(isAbsolute) }));
      const emitted = new Set(outputs.flatMap(({ ids }) => ids));
      const { project, externalImports } = sources;
      const chunks: BundleSources = {};
      for (const { chunk, ids } of outputs) {
        if (!/\.[cm]?js$/.test(chunk.fileName)) {
          continue;
        }
        const file = resolve(options.dir ?? '.', chunk.fileName);
        const modules: Record<string, Array<string>> = {};
        if (!ids.length && project) {
          const source = prebuiltSource(project, file, chunk.code);
          if (source) {
            modules[source] = [join(project, 'package.json')];
          }
        }
        for (const id of ids) {
          modules[id] = moduleImporters(this, id, file, emitted, sources);
          if (!externalImports) {
            continue;
          }
          for (const specifier of externalSpecifiers(this.getModuleInfo(id), chunk)) {
            externalImports.push({ file, importer: id, specifier });
          }
        }
        chunks[file] = modules;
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

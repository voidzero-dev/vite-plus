import { execSync, spawnSync } from 'node:child_process';
import { existsSync, globSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import type { findMinimumForRange, isGreaterThan, normalize, normalizeRange } from 'verkit';
import type { Pair, YAMLMap, isScalar, isMap, parse, parseDocument, stringify } from 'yaml';

import type { JsonObject, JsonValue } from '../../cli/src/utils/json-value.ts';
import { isObjectValue, isStringRecord } from '../../cli/src/utils/json-value.ts';
import type { YamlMapping } from '../../cli/src/utils/yaml-value.ts';
import { isYamlMapping } from '../../cli/src/utils/yaml-value.ts';
import upstreamVersions from '../.upstream-versions.json' with { type: 'json' };
import {
  findWorkspaceDependencies,
  parseCargoOxcVersions,
  parseInheritedDependencies,
  replaceCargoCrateVersion,
  syncCargoRolldownDependencies,
} from './cargo-toml.ts';
import { mergeViteCanary } from './merge-vite-canary.ts';
import type { PackageManifest as PackageJson } from './package-manifest.ts';
import { dependencyFields, readPackageManifest } from './package-manifest.ts';
import { OXC_NODE_DIR, patchOxcNode } from './patch-oxc-node.ts';
import {
  alignVendoredVitestDependencies,
  REMOVED_VITEST_PACKAGES,
  VITEST_EXACT_VERSION_PACKAGES,
} from './vendored-vitest.ts';

interface Verkit {
  normalize: typeof normalize;
  normalizeRange: typeof normalizeRange;
  isGreaterThan: typeof isGreaterThan;
  findMinimumForRange: typeof findMinimumForRange;
}
interface WorkspaceYaml {
  isScalar: typeof isScalar;
  isMap: typeof isMap;
  parse: typeof parse;
  parseDocument: typeof parseDocument;
  stringify: typeof stringify;
}

interface PnpmWorkspace extends YamlMapping {
  packages?: Array<string>;
  catalog?: Record<string, string>;
  catalogMode?: string;
  minimumReleaseAge?: number;
  minimumReleaseAgeExclude?: Array<string>;
  patchedDependencies?: Record<string, string>;
  peerDependencyRules?: {
    allowedVersions?: Record<string, string>;
  };
  packageExtensions?: YamlMapping;
  overrides?: Record<string, string>;
  ignoreScripts?: boolean;
}

function workspaceFromYaml(value: unknown): PnpmWorkspace {
  if (value === null || value === undefined) {
    return {};
  }
  if (!isYamlMapping(value) || !isWorkspace(value)) {
    throw new Error('Invalid pnpm workspace configuration');
  }
  return value;
}

function isWorkspace(value: YamlMapping): value is PnpmWorkspace {
  const peers = value.peerDependencyRules;
  return (
    [value.packages, value.minimumReleaseAgeExclude].every(
      (items) =>
        items === undefined ||
        (Array.isArray(items) && items.every((item) => typeof item === 'string')),
    ) &&
    [value.catalog, value.patchedDependencies, value.overrides].every(
      (section) => section === undefined || isStringRecord(section),
    ) &&
    (peers === undefined ||
      (isYamlMapping(peers) &&
        (peers.allowedVersions === undefined || isStringRecord(peers.allowedVersions)))) &&
    (value.packageExtensions === undefined || isYamlMapping(value.packageExtensions)) &&
    (value.catalogMode === undefined || typeof value.catalogMode === 'string') &&
    (value.minimumReleaseAge === undefined || typeof value.minimumReleaseAge === 'number') &&
    (value.ignoreScripts === undefined || typeof value.ignoreScripts === 'boolean')
  );
}

const ROLLDOWN_DIR = 'rolldown';
const VITE_DIR = 'vite';
const CORE_PACKAGE_PATH = 'packages/core';
const VITE_DEVTOOLS_PACKAGE = '@vitejs/devtools';
const DTS_PLUGIN = 'rolldown-plugin-dts';

// A fresh checkout or a changed tsdown pin may need an install before the merge.
async function loadWorkspaceDependencies(rootDir: string, mainWorkspacePath: string) {
  const yaml = await import('yaml');
  const verkit = await import('verkit');
  const mainSrc = readFileSync(mainWorkspacePath, 'utf8');
  const mainWorkspace = workspaceFromYaml(yaml.parse(mainSrc));
  const tsdown = readPackageManifest(
    join(rootDir, CORE_PACKAGE_PATH, 'node_modules/tsdown/package.json'),
  );
  const tsdownPin = mainWorkspace.catalog?.tsdown;
  if (!tsdown.version || !tsdownPin || !verkit.satisfies(tsdown.version, tsdownPin)) {
    throw new Error(
      `Installed tsdown ${tsdown.version} does not match the catalog pin ${tsdownPin}`,
    );
  }
  return {
    yaml,
    verkit,
    mainSrc,
    mainWorkspace,
    tsdownDtsRange: tsdown.dependencies?.[DTS_PLUGIN],
  };
}

function workspacePackages(packages: Array<string> = []): Array<string> {
  // Keep upstream build roots and the packages we bundle. Broad globs also
  // install upstream benchmarks, test servers, and unrelated published tools.
  return [
    ...packages.filter((pattern) => !/^!?(rolldown|vite)(\/|$)/.test(pattern)),
    ROLLDOWN_DIR,
    `${ROLLDOWN_DIR}/packages/rolldown`,
    VITE_DIR,
    `${VITE_DIR}/packages/vite`,
  ];
}

export function collectWorkspaceCatalogReferences(
  rootDir: string,
  packages: Array<string>,
): Set<string> {
  const patterns = workspacePackages(packages);
  const files = globSync(
    patterns
      .filter((pattern) => !pattern.startsWith('!'))
      .map((pattern) => `${pattern}/package.json`),
    {
      cwd: rootDir,
      exclude: [
        '**/node_modules/**',
        ...patterns
          .filter((pattern) => pattern.startsWith('!'))
          .map((pattern) => `${pattern.slice(1)}/package.json`),
      ],
    },
  );
  const references = new Set<string>();
  for (const file of new Set(['package.json', ...files])) {
    const pkg = readPackageManifest(join(rootDir, file));
    for (const field of dependencyFields) {
      for (const [name, version] of Object.entries(pkg[field] ?? {})) {
        if (version === 'catalog:' || version === 'catalog:default') {
          references.add(name);
        }
      }
    }
  }
  return references;
}

function log(message: string) {
  console.log(`[sync-rolldown] ${message}`);
}

function error(message: string): never {
  console.error(`[sync-rolldown] ERROR: ${message}`);
  process.exit(1);
}

const getMajor = (range: string): number | null => {
  const match = range.match(/(\d+)\./);
  return match ? Number.parseInt(match[1], 10) : null;
};

function execCommand(command: string, cwd?: string): string {
  try {
    return execSync(command, {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  } catch (error) {
    throw new Error(
      `Failed to execute: ${command}\n${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function fetchPinnedCommit(dir: string, hash: string): void {
  if (spawnSync('git', ['cat-file', '-e', `${hash}^{commit}`], { cwd: dir }).status === 0) {
    return;
  }
  // A pin can name an unmerged pull request, which a branch/tag fetch omits.
  const result = spawnSync('git', ['fetch', 'origin', hash], { cwd: dir, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(
      `Failed to fetch pinned commit ${hash}: ${result.error?.message ?? result.stderr}`,
    );
  }
}

export function cloneOrResetRepo(
  repoUrl: string,
  dir: string,
  branch: string = 'main',
  hash?: string,
) {
  log(`Processing ${dir}...`);

  if (existsSync(dir)) {
    log(`${dir} exists, checking git status...`);
    try {
      // Check if it's a valid git repo
      const result = spawnSync('git', ['rev-parse', '--git-dir'], {
        cwd: dir,
        encoding: 'utf8',
      });

      if (result.status !== 0) {
        log(`${dir} is not a valid git repo, removing and re-cloning...`);
        rmSync(dir, { recursive: true, force: true });
        cloneRepo(repoUrl, dir, branch, hash);
        return;
      }

      // Check remote URL
      const remoteUrl = execCommand('git remote get-url origin', dir);
      if (remoteUrl !== repoUrl) {
        log(`${dir} has wrong remote (${remoteUrl} vs ${repoUrl}), removing and re-cloning...`);
        rmSync(dir, { recursive: true, force: true });
        cloneRepo(repoUrl, dir, branch, hash);
        return;
      }

      // Fetch latest commits and tags
      execCommand('git fetch origin --tags', dir);

      if (hash) {
        // Reset to specific hash
        fetchPinnedCommit(dir, hash);
        log(`Resetting ${dir} to pinned hash ${hash.slice(0, 8)}...`);
        execCommand(`git checkout ${branch}`, dir);
        execCommand(`git reset --hard ${hash}`, dir);
        log(`${dir} reset to ${hash.slice(0, 8)}`);
      } else {
        // Reset to latest - check if branch is a tag or a branch
        log(`Resetting ${dir} to latest ${branch}...`);
        const isTag =
          spawnSync('git', ['tag', '-l', branch], {
            cwd: dir,
            encoding: 'utf8',
          }).stdout.trim() === branch;

        if (isTag) {
          // For tags, just checkout the tag directly
          execCommand(`git checkout ${branch}`, dir);
          log(`${dir} reset to tag ${branch}`);
        } else {
          // For branches, reset to origin/branch
          execCommand(`git checkout ${branch}`, dir);
          execCommand(`git reset --hard origin/${branch}`, dir);
          log(`${dir} reset to latest ${branch}`);
        }
      }
    } catch (error) {
      log(
        `Failed to reset ${dir} (${error instanceof Error ? error.message : String(error)}), removing and re-cloning...`,
      );
      rmSync(dir, { recursive: true, force: true });
      cloneRepo(repoUrl, dir, branch, hash);
    }
  } else {
    cloneRepo(repoUrl, dir, branch, hash);
  }
}

function cloneRepo(repoUrl: string, dir: string, branch: string, hash?: string) {
  log(`Cloning ${repoUrl} (${branch}) into ${dir}...`);
  execCommand(`git clone --branch ${branch} ${repoUrl} ${dir}`);
  if (hash) {
    fetchPinnedCommit(dir, hash);
    log(`Checking out pinned hash ${hash.slice(0, 8)}...`);
    execCommand(`git reset --hard ${hash}`, dir);
    log(`${dir} cloned and reset to ${hash.slice(0, 8)}`);
  } else {
    log(`${dir} cloned successfully`);
  }
}

function createExportTransformer(exportPathPrefix: string, distPathPrefix: string) {
  return (exportPath: string, exportValue: JsonValue | undefined): [string, JsonValue] => {
    if (exportPath === './package.json') {
      return ['', null];
    }

    const newExportPath =
      exportPath === '.' ? exportPathPrefix : `${exportPathPrefix}${exportPath.slice(1)}`;

    const transformValue = (value: JsonValue | undefined): JsonValue => {
      if (typeof value === 'string') {
        if (value.startsWith('./src/')) {
          return null;
        }
        return value.replace(/^\.\/dist\//, distPathPrefix);
      }

      if (value && typeof value === 'object') {
        const result: JsonObject = {};
        for (const [key, val] of Object.entries(value)) {
          if (key === 'dev') {
            continue;
          }
          const transformed = transformValue(val);
          if (transformed !== null) {
            result[key] = transformed;
          }
        }
        return Object.keys(result).length > 0 ? result : null;
      }

      return value ?? null;
    };

    const newValue = transformValue(exportValue);

    if (typeof newValue === 'string') {
      if (newValue.endsWith('.mjs')) {
        return [
          newExportPath,
          {
            default: newValue,
            types: newValue.replace(/\.mjs$/, '.d.mts'),
          },
        ];
      } else if (newValue.endsWith('.js')) {
        return [
          newExportPath,
          {
            default: newValue,
            types: newValue.replace(/\.js$/, '.d.ts'),
          },
        ];
      }
      return [newExportPath, newValue];
    }

    if (isObjectValue(newValue)) {
      const importPath = 'import' in newValue ? newValue.import : newValue.default;
      if (typeof importPath === 'string' && importPath && !('types' in newValue)) {
        if (importPath.endsWith('.mjs')) {
          newValue.types = importPath.replace(/\.mjs$/, '.d.mts');
        } else if (importPath.endsWith('.js')) {
          newValue.types = importPath.replace(/\.js$/, '.d.ts');
        }
      }
    }

    return [newExportPath, newValue];
  };
}

const transformRolldownExport = createExportTransformer('./rolldown', './dist/rolldown/');
const transformPluginutilsExport = createExportTransformer(
  './rolldown/pluginutils',
  './dist/pluginutils/',
);

function transformViteExport(
  exportPath: string,
  exportValue: JsonValue | undefined,
): [string, JsonValue] {
  // Skip package.json
  if (exportPath === './package.json') {
    return ['', null];
  }

  // Keys remain unchanged
  const newExportPath = exportPath;

  // Transform paths in values
  const transformValue = (value: JsonValue | undefined): JsonValue => {
    if (typeof value === 'string') {
      // Transform types paths
      if (value.startsWith('./types/')) {
        return value.replace(/^\.\/types\//, './dist/vite/types/');
      } else if (value.startsWith('./dist')) {
        return value.replace(/^\.\/dist\//, './dist/vite/');
      }

      return `./dist/vite/${value.slice(2)}`;
    }

    if (value && typeof value === 'object') {
      const result: JsonObject = {};
      for (const [key, val] of Object.entries(value)) {
        const transformed = transformValue(val);
        if (transformed !== null) {
          result[key] = transformed;
        }
      }
      return Object.keys(result).length > 0 ? result : null;
    }

    return value ?? null;
  };

  const newValue = transformValue(exportValue);

  if (isObjectValue(newValue)) {
    const importPath = 'import' in newValue ? newValue.import : newValue.default;
    if (importPath && !('types' in newValue) && typeof importPath === 'string') {
      if (importPath.endsWith('.js')) {
        newValue.types = importPath.replace(/\.js$/, '.d.ts');
      }
    }
  }

  return [newExportPath, newValue];
}

function mergePackageExports(
  corePkg: PackageJson,
  rolldownPkg: PackageJson,
  rolldownVitePkg: PackageJson,
  pluginutilsPkg: PackageJson,
): JsonObject {
  const result: JsonObject = {};

  if (isObjectValue(corePkg.exports)) {
    for (const [path, value] of Object.entries(corePkg.exports)) {
      result[path] = value;
    }
  }

  const sources = [
    [rolldownPkg, transformRolldownExport],
    [pluginutilsPkg, transformPluginutilsExport],
    [rolldownVitePkg, transformViteExport],
  ] as const;
  for (const [pkg, transform] of sources) {
    if (!isObjectValue(pkg.exports)) {
      continue;
    }
    for (const [path, value] of Object.entries(pkg.exports)) {
      const [newPath, newValue] = transform(path, value);
      if (newPath && newValue !== null) {
        result[newPath] = newValue;
      }
    }
  }

  return Object.fromEntries(
    Object.keys(result)
      .toSorted()
      .map((key) => [key, result[key]]),
  );
}

export function syncViteDevtoolsDependencies(corePkg: PackageJson, vitePkg: PackageJson): void {
  const devRange = vitePkg.devDependencies?.[VITE_DEVTOOLS_PACKAGE];
  const peerRange = vitePkg.peerDependencies?.[VITE_DEVTOOLS_PACKAGE];

  if (!devRange || !peerRange) {
    throw new Error(
      `Vite package.json must define ${VITE_DEVTOOLS_PACKAGE} in devDependencies and peerDependencies`,
    );
  }

  corePkg.devDependencies ??= {};
  corePkg.peerDependencies ??= {};
  corePkg.devDependencies[VITE_DEVTOOLS_PACKAGE] = devRange;
  corePkg.peerDependencies[VITE_DEVTOOLS_PACKAGE] = peerRange;
}

// These packages pair with the oxc crates that this workspace compiles, and
// `syncCargoOxcVersions` keeps those crates at Rolldown's version. The catalog
// follows Rolldown's exact pin instead of the newest Oxc release:
// - `@oxc-project/types` describes the AST that the Rolldown binding returns.
//   Core bundles Rolldown's declarations, which import it, so a project's
//   `rolldown` of the same release shares this copy.
// - `@oxc-project/runtime` provides the helpers that the vendored oxc-node
//   transformer emits for `vpx`.
const ROLLDOWN_OXC_PACKAGES = new Set(['@oxc-project/runtime', '@oxc-project/types']);

// Oxc-related packages that should use the higher version on conflict
const OXC_PACKAGE_PREFIXES = [
  '@oxc-node/',
  '@oxc-project/',
  '@oxlint/',
  '@oxc-minify/',
  '@oxc-parser/',
  '@oxc-resolver/',
  '@oxc-transform/',
  '@oxfmt/',
];
const SYNCED_PACKAGES = new Set([
  '@napi-rs/cli',
  'oxc-minify',
  'oxc-parser',
  'oxc-transform',
  'oxfmt',
  'oxlint',
  'tinybench',
]);
// These packages should always use the highest version
function syncedPackages(packageName: string): boolean {
  return (
    SYNCED_PACKAGES.has(packageName) ||
    OXC_PACKAGE_PREFIXES.some((prefix) => packageName.startsWith(prefix))
  );
}

function higherMinimumRange(first: string, second: string, verkit: Verkit): string {
  const firstMinimum = verkit.findMinimumForRange(first);
  const secondMinimum = verkit.findMinimumForRange(second);
  return firstMinimum && secondMinimum && verkit.isGreaterThan(secondMinimum, firstMinimum)
    ? second
    : first;
}

function mergeSemverVersions(v1: string, v2: string, packageName: string, verkit: Verkit): string {
  // Handle special cases
  if (v1 === v2) {
    return v1;
  }

  // Handle exact version specifiers (=)
  const isExact1 = v1.startsWith('=');
  const isExact2 = v2.startsWith('=');
  if (isExact1 || isExact2) {
    if (isExact1 && isExact2 && v1 !== v2) {
      // For synced packages, use the higher version
      if (syncedPackages(packageName)) {
        const ver1 = v1.slice(1); // Remove '=' prefix
        const ver2 = v2.slice(1);
        if (verkit.normalize(ver1) && verkit.normalize(ver2)) {
          const higher = verkit.isGreaterThan(ver1, ver2) ? v1 : v2;
          log(`Resolving ${packageName} version conflict: ${v1} vs ${v2} -> ${higher}`);
          return higher;
        }
      }
      error(`Incompatible exact versions for ${packageName}: ${v1} vs ${v2}`);
    }
    return isExact1 ? v1 : v2;
  }

  if (v1.startsWith('npm:') || v2.startsWith('npm:')) {
    if (!v1.startsWith('npm:')) {
      return v1;
    }
    if (!v2.startsWith('npm:')) {
      return v2;
    }
    return v1;
  }

  const range1 = verkit.normalizeRange(v1);
  const range2 = verkit.normalizeRange(v2);

  if (!range1 || !range2) {
    log(`Warning: Could not parse semver for ${packageName}: ${v1}, ${v2}. Using ${v1}`);
    return v1;
  }

  const major1 = getMajor(v1);
  const major2 = getMajor(v2);

  if (major1 === null || major2 === null) {
    return v1;
  }

  // Check if major versions are compatible
  if (major1 !== major2) {
    // For synced packages, use the higher major version
    if (syncedPackages(packageName)) {
      const higher = major1 > major2 ? v1 : v2;
      log(`Resolving ${packageName} major version conflict: ${v1} vs ${v2} -> ${higher}`);
      return higher;
    }
    error(
      `Incompatible semver ranges for ${packageName}: ${v1} (major: ${major1}) vs ${v2} (major: ${major2})`,
    );
  }

  return higherMinimumRange(v1, v2, verkit);
}

// Parse a minimumReleaseAgeExclude entry (`<name>` or `<name>@<version>`) into
// its package name and optional version. The version separator is the LAST `@`
// whose index is > 0, so a scoped name's leading `@` is never split on:
// `@oxc-project/runtime@0.134.0` -> name `@oxc-project/runtime`, version `0.134.0`.
function parseExcludeEntry(entry: string) {
  const at = entry.lastIndexOf('@');
  if (at > 0) {
    return { name: entry.slice(0, at), version: entry.slice(at + 1) };
  }
  return { name: entry };
}

// Build a matcher for a version-less name pattern. The exclude list only ever
// uses the `*` wildcard, so a tiny *-only glob (escape regex specials, `*` ->
// `.*`, anchored) is enough and keeps `minimatch` out of this module: it is
// loaded via dynamic import before the yaml/verkit install fallback runs, so a
// top-level dependency import could fail on a clean clone.
function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replaceAll(/[.+?^${}()|[\]\\]/g, String.raw`\$&`).replaceAll('*', '.*');
  return new RegExp(`^${escaped}$`);
}

// Merge minimumReleaseAgeExclude entries from multiple workspaces:
// - Preserve insertion order and dedupe exact-string duplicates.
// - Always keep version-less patterns (the broad rules).
// - Drop versioned entries (`name@version`) whose package name is already
//   covered by a version-less pattern anywhere in the merged set, since pnpm
//   excludes every version under the broader rule.
function mergeMinimumReleaseAgeExclude(entries: Array<string>): Array<string> {
  // Dedupe exact-string duplicates (Set preserves insertion order) and parse
  // each entry once.
  const parsed = Array.from(new Set(entries), (entry) => {
    const { name, version } = parseExcludeEntry(entry);
    return { entry, name, version };
  });

  // Collect matchers for all version-less name patterns (the broad rules).
  const versionlessMatchers = parsed
    .filter((p) => p.version === undefined)
    .map((p) => globToRegExp(p.name));

  // Keep every version-less pattern; drop a versioned entry once a version-less
  // pattern already covers its name, since pnpm excludes every version under it.
  return parsed
    .filter((p) => p.version === undefined || !versionlessMatchers.some((m) => m.test(p.name)))
    .map((p) => p.entry);
}

interface CatalogMergeOptions {
  catalogReferences?: ReadonlySet<string>;
  tsdownDtsRange?: string;
}

export function mergePnpmWorkspaces(
  main: PnpmWorkspace,
  rolldown: PnpmWorkspace,
  rolldownVite: PnpmWorkspace,
  vitePackage: PackageJson,
  verkit: Verkit,
  { catalogReferences, tsdownDtsRange: tsdownDtsSpec }: CatalogMergeOptions = {},
): PnpmWorkspace {
  const result: PnpmWorkspace = { ...main };

  result.packages = workspacePackages(main.packages);

  // The upgrade script selects the latest supported Vitest release and updates
  // the runtime constant with it. Upstream catalogs must not replace that pin.
  const vitestVersion = main.catalog?.vitest;
  // Vite declares its compiler in the root package.json, outside its catalog.
  // Follow that range exactly, even when Rolldown still uses an older major.
  const typescriptSpecifier = vitePackage.devDependencies?.typescript;
  const typescriptRange =
    typescriptSpecifier === 'catalog:' ? rolldownVite.catalog?.typescript : typescriptSpecifier;
  if (!typescriptRange || !verkit.normalizeRange(typescriptRange)) {
    throw new Error('Vite must declare a valid TypeScript devDependency range');
  }
  const catalog: NonNullable<PnpmWorkspace['catalog']> = { typescript: typescriptRange };
  // Core builds declarations with the catalog plugin and bundles tsdown's copy.
  // A preview tarball is private to tsdown. Keep the build plugin on its
  // published range until tsdown depends on a published version again.
  const tsdownDtsRange = tsdownDtsSpec?.startsWith('https://pkg.pr.new/')
    ? main.catalog?.[DTS_PLUGIN]
    : tsdownDtsSpec;
  if (tsdownDtsRange) {
    const rolldownDtsRange = rolldown.catalog?.[DTS_PLUGIN];
    catalog[DTS_PLUGIN] = rolldownDtsRange
      ? higherMinimumRange(rolldownDtsRange, tsdownDtsRange, verkit)
      : tsdownDtsRange;
  }
  const upstreamCatalogPackages = new Set<string>();
  for (const workspace of [main, rolldown, rolldownVite]) {
    for (const [pkg, version] of Object.entries(workspace.catalog || {})) {
      if (catalogReferences && !catalogReferences.has(pkg)) {
        continue;
      }
      if (pkg === 'typescript' || (pkg === DTS_PLUGIN && tsdownDtsRange)) {
        continue;
      }
      if (REMOVED_VITEST_PACKAGES.has(pkg)) {
        // Unused upstream entries are harmless; actual dependency uses fail in
        // alignVendoredVitestDependencies instead of reinstalling removed packages.
        continue;
      }
      if (ROLLDOWN_OXC_PACKAGES.has(pkg)) {
        // Keep the first declaration; the Rolldown pin replaces it after this loop.
        catalog[pkg] ??= version;
      } else if (VITEST_EXACT_VERSION_PACKAGES.has(pkg)) {
        if (
          !vitestVersion ||
          !/^5\.\d+\.\d+$/.test(vitestVersion) ||
          verkit.normalize(vitestVersion) !== vitestVersion
        ) {
          throw new Error('The root Vitest catalog entry must be an exact stable v5 version');
        }
        catalog[pkg] = vitestVersion;
      } else if (pkg === '@vitest/browser-webdriverio' && main.catalog?.[pkg]) {
        // This community provider does not share the official release schedule.
        catalog[pkg] = main.catalog[pkg];
      } else {
        // Upstream owns ordinary catalog entries, including downgrades. Merge
        // only declarations from both upstreams or packages whose explicit
        // policy keeps the higher version selected by this workspace.
        const mergeExisting = syncedPackages(pkg) || upstreamCatalogPackages.has(pkg);
        catalog[pkg] =
          catalog[pkg] && mergeExisting
            ? mergeSemverVersions(catalog[pkg], version, pkg, verkit)
            : version;
      }
      if (workspace !== main) {
        upstreamCatalogPackages.add(pkg);
      }
    }
  }
  for (const pkg of ROLLDOWN_OXC_PACKAGES) {
    const declared = catalog[pkg];
    if (!declared) {
      continue;
    }
    const rolldownVersion = rolldown.catalog?.[pkg];
    if (!rolldownVersion) {
      throw new Error(`Rolldown must declare ${pkg} in its catalog`);
    }
    if (declared !== rolldownVersion) {
      log(`Using Rolldown's ${pkg} pin: ${declared} -> ${rolldownVersion}`);
    }
    catalog[pkg] = rolldownVersion;
  }

  // Remove vite from catalog
  delete catalog.vite;

  // Sort catalog keys alphabetically
  result.catalog = Object.keys(catalog)
    .filter((pkg) => !catalogReferences || catalogReferences.has(pkg))
    .toSorted()
    .reduce(
      (sorted, key) => {
        sorted[key] = catalog[key];
        return sorted;
      },
      {} as Record<string, string>,
    );

  // Vite's language-tooling overrides keep legacy compiler API consumers working.
  const typescriptOverrides = Object.fromEntries(
    Object.entries(rolldownVite.overrides ?? {}).filter(([selector]) =>
      />typescript(?:@|$)/.test(selector),
    ),
  );

  // Rolldown's build uses the compiler API from its own TypeScript range.
  // Its catalog reference must not pick up Vite's compiler after the merge.
  if (rolldown.catalog?.typescript) {
    typescriptOverrides['rolldown>typescript'] = rolldown.catalog.typescript;
  }
  if (Object.keys(typescriptOverrides).length > 0) {
    result.overrides = { ...result.overrides, ...typescriptOverrides };
  }

  // Merge minimumReleaseAgeExclude
  result.minimumReleaseAgeExclude = mergeMinimumReleaseAgeExclude([
    ...(main.minimumReleaseAgeExclude || []),
    ...(rolldown.minimumReleaseAgeExclude || []),
    ...(rolldownVite.minimumReleaseAgeExclude || []),
  ]);

  // Merge patchedDependencies: start with vite-plus root patches so they are
  // preserved across syncs (e.g. patches/@vitest__mocker@*), then layer vite's
  // patches with the `vite/` directory prefix on top.
  if (main.patchedDependencies || rolldownVite.patchedDependencies) {
    result.patchedDependencies = { ...main.patchedDependencies };
    for (const [dep, patchPath] of Object.entries(rolldownVite.patchedDependencies ?? {})) {
      // Prepend vite directory to patch paths
      result.patchedDependencies[dep] = patchPath.startsWith('./')
        ? `./${VITE_DIR}/${patchPath.slice(2)}`
        : `${VITE_DIR}/${patchPath}`;
    }
  }

  // Merge peerDependencyRules
  if (rolldownVite.peerDependencyRules) {
    result.peerDependencyRules = {
      ...main.peerDependencyRules,
      allowedVersions: {
        ...main.peerDependencyRules?.allowedVersions,
        ...rolldownVite.peerDependencyRules.allowedVersions,
      },
    };
    // Add rolldown to allowed versions
    if (result.peerDependencyRules.allowedVersions) {
      result.peerDependencyRules.allowedVersions.rolldown = '*';
    }
  }

  // Copy packageExtensions from vite
  if (rolldownVite.packageExtensions) {
    result.packageExtensions = {
      ...main.packageExtensions,
      ...rolldownVite.packageExtensions,
    };
  }

  // Set ignoreScripts
  result.ignoreScripts = true;

  return result;
}

// Read the string key of a `Pair`. Keys parsed from source are `Scalar` nodes
// (`key.value`); keys added via `map.set(name, ...)` are plain strings.
function pairKey(pair: Pair, yaml: WorkspaceYaml) {
  const key: unknown = yaml.isScalar(pair.key) ? pair.key.value : pair.key;
  return typeof key === 'string' ? key : undefined;
}

// Reconcile a plain `value` object back INTO an existing `YAMLMap` node so that
// keys/values that survive the merge keep their attached comments. Updating an
// existing scalar key via `set` keeps its `Pair` (and `commentBefore`/`comment`);
// recursing into a child map keeps nested comments (e.g. the catalog's `zod`
// pin rationale). The final reorder rebuilds `items` strictly from `value`'s key
// order (the merge sorts `catalog` alphabetically), which also drops any key that
// no longer exists in the merged value, while keeping the existing `Pair` objects
// so comments stay attached.
function reconcileMap(mapNode: YAMLMap, value: YamlMapping, yaml: WorkspaceYaml): void {
  const keys = Object.keys(value);
  for (const key of keys) {
    const existing = mapNode.get(key, true);
    const next = value[key];
    if (yaml.isMap(existing) && isYamlMapping(next)) {
      // Recurse so nested comments survive instead of replacing the whole node.
      reconcileMap(existing, next, yaml);
    } else {
      // Scalars and sequences carry no comments today; replace wholesale.
      mapNode.set(key, next);
    }
  }

  // Reorder existing `Pair` objects to match the merged key order; keys absent
  // from `value` are not re-added, so this also drops them.
  const byKey = new Map(mapNode.items.map((pair) => [pairKey(pair, yaml), pair]));
  mapNode.items = keys.map((key) => byKey.get(key)).filter((pair) => pair !== undefined);
}

// Comment-preserving parse + merge + serialize seam used by `syncRemote`. Parses
// the main workspace as a `Document` (which retains comments), merges the upstream
// rolldown/vite workspaces via `mergePnpmWorkspaces` (no semantic drift), then
// reconciles the merged data back into the main document so author comments (e.g.
// the zod-v3 pin rationale) survive the round-trip.
export function mergeWorkspaceYaml(
  mainSrc: string,
  rolldownSrc: string,
  rolldownViteSrc: string,
  vitePackage: PackageJson,
  yaml: WorkspaceYaml,
  verkit: Verkit,
  options?: CatalogMergeOptions,
): string {
  const mainDoc = yaml.parseDocument(mainSrc);
  const rolldown = workspaceFromYaml(yaml.parse(rolldownSrc));
  const rolldownVite = workspaceFromYaml(yaml.parse(rolldownViteSrc));

  const merged = mergePnpmWorkspaces(
    workspaceFromYaml(mainDoc.toJSON()),
    rolldown,
    rolldownVite,
    vitePackage,
    verkit,
    options,
  );

  const stringifyOptions = { lineWidth: -1, singleQuote: true } as const;

  if (!yaml.isMap(mainDoc.contents)) {
    // Empty/invalid main document: no comments to preserve, serialize merged data.
    return yaml.stringify(merged, stringifyOptions);
  }

  reconcileMap(mainDoc.contents, merged, yaml);

  return mainDoc.toString(stringifyOptions);
}

export interface CargoOxcChange {
  key: string;
  from: string;
  to: string;
}

// Keep vp's root `Cargo.toml` oxc pins in lockstep with the vendored rolldown
// source. When the daily upgrade bumps the rolldown hash to a commit built
// against a newer oxc release, rolldown's crates no longer compile against vp's
// stale oxc pin (e.g. `oxc_ast::template_element` gaining an argument between
// 0.134 and 0.135). For every oxc-family crate in the root
// `[workspace.dependencies]`, follow the version rolldown's `Cargo.toml`
// declares; crates rolldown does not pin explicitly but that currently track
// the umbrella `oxc` version (oxc_ast/oxc_parser/oxc_span, ...) follow rolldown's
// `oxc` version. Crates with an independent pin rolldown does not declare are
// left untouched. Only the `[workspace.dependencies]` section is edited so that
// `[patch.*]` overrides are never rewritten.
export function syncCargoOxcVersions(mainCargoSrc: string, rolldownCargoSrc: string) {
  const changes: Array<CargoOxcChange> = [];

  const bounds = findWorkspaceDependencies(mainCargoSrc);
  if (!bounds) {
    return { content: mainCargoSrc, changes };
  }

  let section = mainCargoSrc.slice(bounds.start, bounds.end);

  const mainVersions = parseCargoOxcVersions(section);
  const rolldownVersions = parseCargoOxcVersions(rolldownCargoSrc);
  const mainUmbrella = mainVersions.get('oxc');
  const rolldownUmbrella = rolldownVersions.get('oxc');

  for (const [key, current] of mainVersions) {
    // Prefer rolldown's explicit pin; otherwise, if this crate currently tracks
    // the umbrella `oxc` version, follow rolldown's umbrella bump. Independent
    // pins rolldown does not declare are skipped.
    let target = rolldownVersions.get(key);
    if (!target && mainUmbrella && current === mainUmbrella) {
      target = rolldownUmbrella;
    }
    if (!target || target === current) {
      continue;
    }
    section = replaceCargoCrateVersion(section, key, target);
    changes.push({ key, from: current, to: target });
  }

  if (changes.length === 0) {
    return { content: mainCargoSrc, changes };
  }

  const content = mainCargoSrc.slice(0, bounds.start) + section + mainCargoSrc.slice(bounds.end);
  return { content, changes };
}

// Rewrite the root Cargo.toml in place to match the freshly cloned rolldown, so the
// bumped rolldown source finds every dependency it inherits and compiles against the
// same oxc release.
function syncCargoWithRolldown(rootDir: string): void {
  const mainCargoPath = join(rootDir, 'Cargo.toml');
  const rolldownCargoPath = join(rootDir, ROLLDOWN_DIR, 'Cargo.toml');
  if (!existsSync(mainCargoPath) || !existsSync(rolldownCargoPath)) {
    return;
  }

  const rolldownCargoSrc = readFileSync(rolldownCargoPath, 'utf8');
  const inherited = new Set(
    globSync(`${ROLLDOWN_DIR}/crates/*/Cargo.toml`, { cwd: rootDir }).flatMap((file) =>
      parseInheritedDependencies(readFileSync(join(rootDir, file), 'utf8')),
    ),
  );
  const oxc = syncCargoOxcVersions(readFileSync(mainCargoPath, 'utf8'), rolldownCargoSrc);
  const shared = syncCargoRolldownDependencies(oxc.content, rolldownCargoSrc, inherited);
  if (oxc.changes.length === 0 && shared.changes.length === 0) {
    log('✓ Cargo.toml already in sync with rolldown');
    return;
  }

  writeFileSync(mainCargoPath, shared.content, 'utf8');
  for (const change of [...oxc.changes, ...shared.changes]) {
    log(`  ${change.key}: ${change.from ?? '(new)'} -> ${change.to}`);
  }
  log('✓ Cargo.toml updated; run `cargo update --workspace` to refresh Cargo.lock');
}

export async function syncRemote() {
  const { values } = parseArgs({
    options: {
      clean: {
        type: 'boolean',
      },
      'update-hashes': {
        type: 'boolean',
      },
    },
    args: process.argv.slice(3),
  });

  log('Starting rolldown/vite sync...');

  // Get the root directory (assuming script is run from root)
  const rootDir = process.cwd();
  // Each upstream checkout and its pin in `.upstream-versions.json`.
  const upstreamRepos = [
    [ROLLDOWN_DIR, upstreamVersions.rolldown],
    [VITE_DIR, upstreamVersions.vite],
    [OXC_NODE_DIR, upstreamVersions['oxc-node']],
  ] as const;

  if (values.clean) {
    log('Cleaning existing repositories...');
    for (const [dir] of upstreamRepos) {
      if (existsSync(join(rootDir, dir))) {
        rmSync(join(rootDir, dir), { recursive: true, force: true });
        log(`Removed ${dir}`);
      }
    }
    // Clean up legacy 'rolldown-vite' directory (renamed to 'vite')
    const legacyViteDir = join(rootDir, 'rolldown-vite');
    if (existsSync(legacyViteDir)) {
      rmSync(legacyViteDir, { recursive: true, force: true });
      log('Removed legacy rolldown-vite directory');
    }
  }

  for (const [dir, { repo, branch, hash }] of upstreamRepos) {
    cloneOrResetRepo(repo, join(rootDir, dir), branch, hash);
  }
  mergeViteCanary(rootDir);

  // oxc-node shares the root Oxc pins, which follow the vendored Rolldown.
  syncCargoWithRolldown(rootDir);
  patchOxcNode(rootDir);

  log('Reading pnpm-workspace.yaml files...');

  const mainWorkspacePath = join(rootDir, 'pnpm-workspace.yaml');
  const rolldownWorkspacePath = join(rootDir, ROLLDOWN_DIR, 'pnpm-workspace.yaml');
  const rolldownViteWorkspacePath = join(rootDir, VITE_DIR, 'pnpm-workspace.yaml');

  const { yaml, verkit, mainSrc, mainWorkspace, tsdownDtsRange } = await loadWorkspaceDependencies(
    rootDir,
    mainWorkspacePath,
  ).catch(() => {
    log('Installing workspace dependencies before sync...');
    execCommand('pnpm install --no-frozen-lockfile', rootDir);
    return loadWorkspaceDependencies(rootDir, mainWorkspacePath);
  });
  const rolldownSrc = readFileSync(rolldownWorkspacePath, 'utf8');
  const rolldownViteSrc = readFileSync(rolldownViteWorkspacePath, 'utf8');
  const viteRootPackage = readPackageManifest(join(rootDir, VITE_DIR, 'package.json'));
  const catalogReferences = collectWorkspaceCatalogReferences(
    rootDir,
    mainWorkspace.packages ?? [],
  );

  log('Merging pnpm-workspace.yaml files...');

  // Merge upstream catalogs into the main workspace while preserving its comments.
  const yamlContent = mergeWorkspaceYaml(
    mainSrc,
    rolldownSrc,
    rolldownViteSrc,
    viteRootPackage,
    yaml,
    verkit,
    { catalogReferences, tsdownDtsRange },
  );

  const vitestVersion = workspaceFromYaml(yaml.parse(yamlContent)).catalog?.vitest;
  if (!vitestVersion || !verkit.normalize(vitestVersion)) {
    throw new Error('The Vitest catalog entry must be an exact version');
  }
  writeFileSync(mainWorkspacePath, yamlContent, 'utf8');
  alignVendoredVitestDependencies(rootDir, vitestVersion);

  log('✓ pnpm-workspace.yaml updated successfully!');

  const corePackagePath = join(rootDir, CORE_PACKAGE_PATH, 'package.json');
  const rolldownVitePackagePath = join(rootDir, VITE_DIR, 'packages', 'vite', 'package.json');
  const corePackage = readPackageManifest(corePackagePath);
  const rolldownVitePackage = readPackageManifest(rolldownVitePackagePath);

  syncViteDevtoolsDependencies(corePackage, rolldownVitePackage);
  writeFileSync(corePackagePath, JSON.stringify(corePackage, null, 2) + '\n', 'utf8');
  log('✓ package.json Vite DevTools ranges updated successfully!');

  execCommand('pnpm install --no-frozen-lockfile', rootDir);

  // Merge package.json exports
  log('Merging package.json exports...');

  const rolldownPackagePath = join(rootDir, ROLLDOWN_DIR, 'packages', 'rolldown', 'package.json');
  const pluginutilsPackagePath = join(
    rootDir,
    ROLLDOWN_DIR,
    'packages',
    'rolldown',
    'node_modules',
    '@rolldown',
    'pluginutils',
    'package.json',
  );

  const rolldownPackage = readPackageManifest(rolldownPackagePath);
  const pluginutilsPackage = readPackageManifest(pluginutilsPackagePath);

  const mergedExports = mergePackageExports(
    corePackage,
    rolldownPackage,
    rolldownVitePackage,
    pluginutilsPackage,
  );

  // additional tsdown exports (vp pack)
  mergedExports['./pack'] = {
    default: './dist/tsdown/index.js',
    types: './dist/tsdown/index-types.d.ts',
  };

  // Update CLI package.json with merged exports
  corePackage.exports = mergedExports;

  writeFileSync(corePackagePath, JSON.stringify(corePackage, null, 2) + '\n', 'utf8');

  log('✓ package.json exports updated successfully!');

  // Apply Vite+ branding patches to vite source
  const { brandVite } = await import('./brand-vite.ts');
  brandVite(rootDir);

  log('✓ Done!');
}

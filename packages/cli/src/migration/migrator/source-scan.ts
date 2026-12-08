import fs from 'node:fs';
import path from 'node:path';

import {
  findRetainedVitestPackages,
  GitignoreMatcher,
  isDirectoryGitignored,
} from '../../../binding/index.js';
import type { WorkspacePackage } from '../../types/index.ts';
import { VITE_PLUS_NAME } from '../../utils/constants.ts';
import { findGitRoot } from '../../utils/git.ts';
import { parseJsonObject } from '../../utils/json-value.ts';
import { editJsonFile, readJsonFile } from '../../utils/json.ts';
import { detectPackageMetadata } from '../../utils/package.ts';
import { hasVitestTypesInTsconfig } from '../../utils/tsconfig.ts';
import { projectUsesVitestDirectly } from '../migrator.ts';
import type { DependencyBag, RetainedImportDependencies } from './shared.ts';
import {
  DISABLED_IMPORT_RULE_CONFIG,
  OPT_IN_BROWSER_PROVIDERS,
  OXLINT_PLUGINS_PACKAGE,
  packageOwnsOxlintApi,
  PLAYWRIGHT_PROVIDER,
  readPackageJsonIfExists,
  RETENTION_SCAN_SKIP_DIRS,
} from './shared.ts';

type WorkspaceProjects = { rootDir: string; packages?: ReadonlyArray<WorkspacePackage> };

export function getWorkspaceProjectPaths({ rootDir, packages }: WorkspaceProjects): Array<string> {
  return [rootDir, ...(packages ?? []).map((pkg) => path.join(rootDir, pkg.path))];
}

/** Find the managed packages that supply imports preserved by the lint rule. */
export function collectRetainedImportDependencies(
  workspace: WorkspaceProjects,
  importRuleConfig: string | null | undefined,
): RetainedImportDependencies {
  const retained = { vitest: new Set<string>(), browser: new Map<string, Set<string>>() };
  if (importRuleConfig === undefined) {
    return retained;
  }
  const imports = findRetainedVitestPackages(
    workspace.rootDir,
    importRuleConfig ?? DISABLED_IMPORT_RULE_CONFIG,
  );
  if (imports.length === 0) {
    return retained;
  }

  const declarations = new Map(
    getWorkspaceProjectPaths(workspace).map((dir) => {
      const pkg = readPackageJsonIfExists(path.join(dir, 'package.json'));
      return [dir, { installed: collectInstallDependencyNames(pkg), peers: pkg?.peerDependencies }];
    }),
  );

  function retainSuppliers(packageDir: string, name: string): void {
    // Unmanaged templates resolve imports through their workspace ancestors.
    // Keep browser peer contracts on the way to the nearest install declaration.
    for (let dir = packageDir; ; dir = path.dirname(dir)) {
      const pkg = declarations.get(dir);
      const installed = pkg?.installed.has(name);
      if (name === 'vitest') {
        // A known rule can also repair a missing install in the importing package.
        if (installed || (dir === packageDir && pkg && importRuleConfig !== null)) {
          retained.vitest.add(dir);
          return;
        }
      } else if (installed || pkg?.peers?.[name] !== undefined) {
        const names = retained.browser.get(dir) ?? new Set<string>();
        names.add(name);
        retained.browser.set(dir, names);
      }
      if (installed || dir === workspace.rootDir || dir === path.dirname(dir)) {
        return;
      }
    }
  }

  for (const { packageDir, dependencies } of imports) {
    for (const name of dependencies) {
      retainSuppliers(packageDir, name);
    }
  }
  return retained;
}

// Workspace-wide direct-vitest signal for the SHARED sinks a monorepo root
// owns (pnpm-workspace.yaml catalog/overrides/peer rules, .yarnrc.yml catalog,
// bun catalog): `vitest` stays managed there iff ANY package in the workspace —
// the root or any sub-package — uses vitest directly. See
// `projectUsesVitestDirectly`.
export function workspaceUsesVitestDirectly(
  rootDir: string,
  packages: Array<WorkspacePackage> | undefined,
  preserveNuxtVitestImports = true,
  protectedVitestImportOwners?: ReadonlySet<string>,
  sourceScans?: PackageSourceScanCache,
): boolean {
  if (protectedVitestImportOwners?.size) {
    return true;
  }
  return getWorkspaceProjectPaths({ rootDir, packages }).some((dir) => {
    const pkg = readPackageJsonIfExists(path.join(dir, 'package.json')) ?? {};
    return projectUsesVitestDirectly(dir, pkg, undefined, preserveNuxtVitestImports, sourceScans);
  });
}

// Specifier fragments that signal vitest browser mode. Matched as substrings
// against source (see `sourceTreeReferencesAny`), so subpath imports are
// covered too. Each indicates the package drives vitest's browser runner:
//   - `@vitest/browser`         upstream, pre-migration (incl. `/context`,
//                               `/client`, … subpaths)
//   - `vite-plus/test/browser`  migrated (re-run on an already-migrated
//                               project); also covers `…/browser/context` and
//                               the `…/browser/providers/*` provider forms
//   - `vite-plus/test/{client,context,locators,matchers,utils}`  the published
//                               bare browser shims (`build.ts`
//                               `createBareBrowserShims`): each re-exports
//                               `@vitest/browser/<sub>` but DROPS the `browser`
//                               segment, so they carry no `browser` substring.
//                               The import rewriter flattens
//                               `@vitest/browser/{client,locators,matchers,
//                               utils}` to four of these in already-migrated
//                               source; `vite-plus/test/context` is reachable
//                               as the published bare export (the rewriter
//                               instead routes `@vitest/browser/context` to
//                               `vite-plus/test/browser/context`, already
//                               covered above). All five are browser-only
//                               re-exports, so they never collide with a
//                               non-browser vitest export.
//   - `vite-plus/test/plugins/browser`  prefix for the generated plugin shims
//                               (`build.ts` `PLUGIN_SHIM_ENTRIES`:
//                               `plugins/browser`, `plugins/browser-context`,
//                               `plugins/browser-client`, `plugins/browser-
//                               locators`, `plugins/browser-playwright`,
//                               `plugins/browser-preview`), which re-export `@vitest/browser*`
//                               under a `/plugins/` segment that the
//                               `vite-plus/test/browser` hint does not match.
//                               One prefix covers the whole family.
//   - `vite-plus/test/internal/browser`  the published internal browser shim
//                               (`./test/internal/browser`, re-exports
//                               `vitest/internal/browser`) — also a `/browser`
//                               surface with no `vite-plus/test/browser`
//                               substring.
// Without a matching hint a package importing only one of these published
// browser surfaces (with no `@vitest/browser*` dep) would miss browser mode and
// skip pinning the direct `vitest` the browser optimizer needs resolvable from
// the package root under pnpm strict / Yarn PnP. This set is verified complete
// against every browser-surface `./test/*` export in package.json (those that
// re-export `@vitest/browser*` or `vitest/internal/browser`).
const VITEST_BROWSER_SPECIFIER_HINTS = [
  // Before v0.2, projects commonly aliased `vitest` to
  // `@voidzero-dev/vite-plus-test`, whose browser exports used these paths.
  'vitest/browser',
  'vitest/plugins/browser',
  '@vitest/browser',
  'vite-plus/test/browser',
  'vite-plus/test/plugins/browser',
  'vite-plus/test/internal/browser',
  'vite-plus/test/client',
  'vite-plus/test/context',
  'vite-plus/test/locators',
  'vite-plus/test/matchers',
  'vite-plus/test/utils',
] as const;

// Detect the community package and legacy aliases for the versioned migration
// and driver-build allowances. Generic reconciliation must not repin the provider.
const WEBDRIVERIO_PROVIDER_SPECIFIER_HINTS = [
  'vitest/browser-webdriverio',
  'vitest/browser/providers/webdriverio',
  'vitest/plugins/browser-webdriverio',
  '@vitest/browser-webdriverio',
  'vite-plus/test/browser-webdriverio',
  'vite-plus/test/browser/providers/webdriverio',
  'vite-plus/test/plugins/browser-webdriverio',
] as const;

// Specifier fragments that signal the PLAYWRIGHT provider specifically — the
// playwright analogue of WEBDRIVERIO_PROVIDER_SPECIFIER_HINTS (same prefix /
// substring matching for `/provider`, `/context` subpaths). Playwright is opt-in:
// vite-plus no longer bundles `@vitest/browser-playwright`
// at runtime, so a source-only user (e.g. `vite.config.ts` importing the
// provider via a `vite-plus/test/browser-playwright` shim with no declared dep)
// must still have the provider kept/injected for the rewritten import to resolve.
const PLAYWRIGHT_PROVIDER_SPECIFIER_HINTS = [
  // Legacy `@voidzero-dev/vite-plus-test` exports reached through the `vitest`
  // alias. These must be detected before rewriteAllImports changes the prefix.
  'vitest/browser-playwright',
  'vitest/browser/providers/playwright',
  'vitest/plugins/browser-playwright',
  '@vitest/browser-playwright',
  'vite-plus/test/browser-playwright',
  'vite-plus/test/browser/providers/playwright',
  'vite-plus/test/plugins/browser-playwright',
] as const;

// Per-provider source-scan hint lists, used to build the `providerSourceModes`
// map passed to `rewritePackageJson`.
const BROWSER_PROVIDER_SPECIFIER_HINTS = {
  [PLAYWRIGHT_PROVIDER]: PLAYWRIGHT_PROVIDER_SPECIFIER_HINTS,
};

// TypeScript/JavaScript source extensions scanned for browser-mode hints.
const VITEST_SCAN_EXTENSIONS = new Set([
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
]);

// Directories never worth scanning for browser-mode hints — generated output,
// installed deps, VCS metadata. Skipped at every recursion level.
const VITEST_SCAN_SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.git',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.vite',
  '.cache',
  '.yarn',
]);

/**
 * Match the `.gitignore` rules that apply under `directory`, rooted at the Git root
 * so that a workspace package inherits the repository's rules. Returns undefined
 * when the rules ignore `directory` itself: a workspace can include an ignored
 * package explicitly, and then all of its files count.
 */
export function createGitignoreMatcher(directory: string): GitignoreMatcher | undefined {
  const ignoreRoot = findGitRoot(directory) ?? directory;
  return isDirectoryGitignored(ignoreRoot, directory)
    ? undefined
    : new GitignoreMatcher(ignoreRoot);
}

/** Return the child directories of `dir` that a scan enters. */
export function scannedChildDirectories(
  dir: string,
  entries: ReadonlyArray<fs.Dirent>,
  skipDirs: ReadonlySet<string>,
  gitignore: GitignoreMatcher | undefined,
): Set<string> {
  const names = entries.flatMap((entry) =>
    entry.isDirectory() && !skipDirs.has(entry.name) ? [entry.name] : [],
  );
  return new Set(
    gitignore && names.length > 0 ? gitignore.unignoredChildDirectories(dir, names) : names,
  );
}

/**
 * Detect whether a package uses vitest's browser mode.
 *
 * Upstream `@vitest/browser` injects `optimizeDeps.include` entries of the form
 * `vitest > expect-type` (and `vitest > @vitest/snapshot > magic-string`,
 * `vitest > @vitest/expect > chai`). Vite resolves the leading `vitest` segment
 * from the Vite config root, so `vitest` MUST be resolvable as a package from
 * the consuming package's directory. In a pnpm strict (non-hoisted) layout,
 * `vitest` pulled in only transitively via `vite-plus` is NOT reachable from the
 * package root — the optimizer then fails with `Failed to resolve dependency`
 * and the browser test page hangs forever.
 *
 * When this returns true the migration adds `vitest` as a direct
 * devDependency so it is hoisted next to the package and the optimizer chain
 * resolves. The signal is any of the package's TS/JS files (config, workspace
 * config under any name, or test file) referencing `@vitest/browser*` or
 * `vite-plus/test/browser*`. The scan recurses through the package directory
 * (skipping `node_modules`, build output, VCS metadata) so browser config in a
 * non-standard filename or browser imports in test files are all caught.
 *
 * Recursion stops at nested `package.json` boundaries: a workspace sub-package
 * is a separate package that the migration scans on its own pass, so the root
 * package must not inherit a browser-mode signal from a sub-package.
 */
export function sourceTreeMatches(
  projectPath: string,
  matchesContent: (content: string, file: string) => boolean,
  options: {
    // Nested examples can resolve the root's dependency through source or
    // package imports/scripts, even when they are not workspace members.
    crossPackageBoundaries?: boolean;
    extensions?: ReadonlySet<string>;
    /** Additional text files whose names do not have a known source extension. */
    fileNamePattern?: RegExp;
    includePackageReferences?: boolean;
    includeExtensionless?: boolean;
    matchesPackage?: (projectPath: string, pkg: DependencyBag) => boolean;
    skipDirs?: ReadonlySet<string>;
    /** Skip directories that `.gitignore` files exclude. */
    skipGitignoredDirs?: boolean;
  } = {},
): boolean {
  const skipDirs = options.skipDirs ?? VITEST_SCAN_SKIP_DIRS;
  const extensions = options.extensions ?? VITEST_SCAN_EXTENSIONS;
  const gitignore = options.skipGitignoredDirs ? createGitignoreMatcher(projectPath) : undefined;
  function scanDir(dir: string, isRoot: boolean): boolean {
    let entries: Array<fs.Dirent>;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    // A nested package.json marks a separate workspace package — it is migrated
    // (and scanned) on its own pass, so don't let its files leak into this one.
    if (
      !options.crossPackageBoundaries &&
      !isRoot &&
      entries.some((e) => e.isFile() && e.name === 'package.json')
    ) {
      return false;
    }
    const directories = scannedChildDirectories(dir, entries, skipDirs, gitignore);
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (directories.has(entry.name) && scanDir(entryPath, false)) {
          return true;
        }
      } else if (
        entry.isFile() &&
        !['.pnp.cjs', '.pnp.loader.mjs'].includes(entry.name) &&
        (extensions.has(path.extname(entry.name)) ||
          options.fileNamePattern?.test(entry.name) ||
          (options.includeExtensionless && path.extname(entry.name) === '') ||
          (options.includePackageReferences && entry.name === 'package.json'))
      ) {
        try {
          let content = fs.readFileSync(entryPath, 'utf8');
          if (entry.name === 'package.json') {
            // Check alias targets and inline scripts without counting dependency
            // declarations as uses. Serialization includes conditional targets.
            const pkg = parseJsonObject(content);
            if (options.matchesPackage?.(dir, pkg)) {
              return true;
            }
            content = JSON.stringify({ imports: pkg.imports, scripts: pkg.scripts });
          }
          if (matchesContent(content, entryPath)) {
            return true;
          }
        } catch {
          // Unreadable file — ignore and keep scanning.
        }
      }
    }
    return false;
  }

  return scanDir(projectPath, true);
}

/**
 * Evaluate several independent content predicates in one traversal.
 *
 * `sourceTreeMatches` reads each eligible source file once. Every predicate that
 * has not matched yet sees that content, and the traversal stops when all
 * predicates have matched. Each result equals the result of `sourceTreeMatches`
 * for that predicate alone, so N predicates cost one pass instead of N.
 */
function sourceTreeMatchesEach(
  projectPath: string,
  predicates: ReadonlyArray<(content: string) => boolean>,
): Array<boolean> {
  const results = predicates.map(() => false);
  let undecided = predicates.length;
  if (undecided === 0) {
    return results;
  }
  sourceTreeMatches(projectPath, (content) => {
    for (const [index, matchesContent] of predicates.entries()) {
      if (!results[index] && matchesContent(content)) {
        results[index] = true;
        undecided--;
      }
    }
    return undecided === 0;
  });
  return results;
}

// A hint list as a content predicate, for a standalone scan or a combined one.
function hintMatcher(hints: ReadonlyArray<string>): (content: string) => boolean {
  return (content) => hints.some((hint) => content.includes(hint));
}

function sourceTreeReferencesAny(projectPath: string, hints: ReadonlyArray<string>): boolean {
  return sourceTreeMatches(projectPath, hintMatcher(hints));
}

// Source references that keep the upstream `vitest` package identity. The
// combined scan and `sourceTreeReferencesRetainedVitestModule` share this
// definition.
function matchesRetainedVitestModule(content: string): boolean {
  return (
    /\bdeclare\s+module\s+['"]vitest(?:\/[^'"]*)?['"]/.test(content) ||
    content.includes('vitest/package.json') ||
    /\brequire\.resolve\s*\(\s*['"]vitest(?:\/[^'"]*)?['"]/.test(content) ||
    /\bimport\.meta\.resolve\s*\(\s*['"]vitest(?:\/[^'"]*)?['"]/.test(content)
  );
}

function findPackageTsconfigFiles(projectPath: string): Array<string> {
  const files: Array<string> = [];
  const scanDir = (dir: string, isRoot: boolean): void => {
    let entries: Array<fs.Dirent>;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (!isRoot && entries.some((entry) => entry.isFile() && entry.name === 'package.json')) {
      return;
    }
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!VITEST_SCAN_SKIP_DIRS.has(entry.name)) {
          scanDir(entryPath, false);
        }
      } else if (entry.isFile() && /^tsconfig(?:\.[\w-]+)?\.json$/i.test(entry.name)) {
        files.push(entryPath);
      }
    }
  };
  scanDir(projectPath, true);
  return files;
}

export function hasNuxtTestUtilsDependency(pkg: DependencyBag): boolean {
  return [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies].some(
    (dependencies) => dependencies?.['@nuxt/test-utils'] !== undefined,
  );
}

// These references keep their upstream package identity even when import
// rewriting is enabled. They need a package-local Vitest dependency.
export function sourceTreeReferencesRetainedVitestModule(
  projectPath: string,
  sourceScans?: PackageSourceScanCache,
): boolean {
  if (sourceScans) {
    return packageSourceScanSignals(projectPath, sourceScans).retainedModule;
  }
  return (
    findPackageTsconfigFiles(projectPath).some(hasVitestTypesInTsconfig) ||
    sourceTreeMatches(projectPath, matchesRetainedVitestModule)
  );
}

export function usesVitestBrowserMode(
  projectPath: string,
  sourceScans?: PackageSourceScanCache,
): boolean {
  return sourceScans
    ? packageSourceScanSignals(projectPath, sourceScans).browserMode
    : sourceTreeReferencesAny(projectPath, VITEST_BROWSER_SPECIFIER_HINTS);
}

// Source-only signal that a package targets the WEBDRIVERIO provider — used to
// allow the edgedriver/geckodriver builds even when no dep is declared yet (the
// webdriverio-specific postinstall hazard; playwright has no such drivers). See
// `usesVitestBrowserMode` for the shared traversal semantics (extensions, skip
// dirs, nested-package boundary).
export function usesWebdriverioProvider(
  projectPath: string,
  sourceScans?: PackageSourceScanCache,
): boolean {
  // A cache that does not collect this signal cannot answer. Scan for it then.
  const cached = sourceScans?.collectsWebdriverioProvider
    ? packageSourceScanSignals(projectPath, sourceScans).webdriverioProvider
    : undefined;
  return cached ?? sourceTreeReferencesAny(projectPath, WEBDRIVERIO_PROVIDER_SPECIFIER_HINTS);
}

// Source-scan signal per opt-in browser provider, used to inject the (opt-in,
// no-longer-bundled) provider + its framework peer even when no dep is declared
// yet (e.g. a `vite.config.ts` importing the provider via a `vite-plus/test`
// shim). Mirrors `usesWebdriverioProvider`'s scan for each provider.
export function collectProviderSourceModes(
  projectPath: string,
  sourceScans?: PackageSourceScanCache,
) {
  if (sourceScans) {
    return packageSourceScanSignals(projectPath, sourceScans).providerSourceModes;
  }
  const matches = sourceTreeMatchesEach(
    projectPath,
    OPT_IN_BROWSER_PROVIDERS.map((provider) =>
      hintMatcher(BROWSER_PROVIDER_SPECIFIER_HINTS[provider]),
    ),
  );
  const modes: Record<string, boolean> = {};
  for (const [index, provider] of OPT_IN_BROWSER_PROVIDERS.entries()) {
    modes[provider] = matches[index];
  }
  return modes;
}

/**
 * The source-scan signals that the migration needs for one package. Every
 * reader of one cache shares the same object, so the fields are read-only.
 */
export interface PackageSourceScanSignals {
  /** @see usesVitestBrowserMode */
  readonly browserMode: boolean;
  /** @see sourceTreeReferencesRetainedVitestModule */
  readonly retainedModule: boolean;
  /** @see collectProviderSourceModes */
  readonly providerSourceModes: Readonly<Record<string, boolean>>;
  /**
   * `undefined` when the cache does not collect this signal.
   * @see usesWebdriverioProvider
   */
  readonly webdriverioProvider: boolean | undefined;
}

/**
 * Collect the per-package source signals in one traversal of the package tree.
 *
 * `usesVitestBrowserMode`, `usesWebdriverioProvider`, each provider scan in
 * `collectProviderSourceModes`, and `sourceTreeReferencesRetainedVitestModule`
 * walk the same files with the same rules. Separate calls read every eligible
 * source file once per signal. This function reads each file once, and every
 * result equals the result of the separate call.
 *
 * The traversal stops when every signal that it collects has matched. A signal
 * without a reader can keep it going to the last file, so the caller leaves out
 * the WebdriverIO provider signal when no reader needs it.
 *
 * A tsconfig that already settles the retained-module signal keeps its
 * short-circuit: the scan then skips the source predicate for that signal.
 */
function collectPackageSourceScanSignals(
  projectPath: string,
  withWebdriverioProvider: boolean,
): PackageSourceScanSignals {
  const retainedFromTsconfig = findPackageTsconfigFiles(projectPath).some(hasVitestTypesInTsconfig);

  // Each enrolled predicate gets the index of its result.
  const predicates: Array<(content: string) => boolean> = [];
  const enroll = (predicate: (content: string) => boolean): number =>
    predicates.push(predicate) - 1;
  const browserModeIndex = enroll(hintMatcher(VITEST_BROWSER_SPECIFIER_HINTS));
  const providerIndexes = OPT_IN_BROWSER_PROVIDERS.map((provider) =>
    enroll(hintMatcher(BROWSER_PROVIDER_SPECIFIER_HINTS[provider])),
  );
  const retainedModuleIndex = retainedFromTsconfig
    ? undefined
    : enroll(matchesRetainedVitestModule);
  const webdriverioProviderIndex = withWebdriverioProvider
    ? enroll(hintMatcher(WEBDRIVERIO_PROVIDER_SPECIFIER_HINTS))
    : undefined;

  const matches = sourceTreeMatchesEach(projectPath, predicates);
  const providerSourceModes: Record<string, boolean> = {};
  for (const [index, provider] of OPT_IN_BROWSER_PROVIDERS.entries()) {
    providerSourceModes[provider] = matches[providerIndexes[index]];
  }

  return {
    browserMode: matches[browserModeIndex],
    retainedModule: retainedModuleIndex === undefined || matches[retainedModuleIndex],
    providerSourceModes,
    webdriverioProvider:
      webdriverioProviderIndex === undefined ? undefined : matches[webdriverioProviderIndex],
  };
}

/**
 * The source signals of one phase. Use one cache for a stretch of work that
 * changes no scanned source file. Each package is then scanned once, for any
 * number of signals and callers.
 */
export interface PackageSourceScanCache {
  /** Signals by package path. */
  readonly signals: Map<string, PackageSourceScanSignals>;
  /** Whether the scans collect the WebdriverIO provider signal. */
  readonly collectsWebdriverioProvider: boolean;
}

/**
 * Make an empty cache for one phase. Pass `webdriverioProvider: false` when no
 * reader of the phase needs that signal. The scan of a package can then stop
 * when the other signals have matched.
 */
export function createPackageSourceScanCache(
  options: { webdriverioProvider?: boolean } = {},
): PackageSourceScanCache {
  return {
    signals: new Map(),
    collectsWebdriverioProvider: options.webdriverioProvider ?? true,
  };
}

/** Read the signals of one package from `cache`. The first read scans the package. */
export function packageSourceScanSignals(
  projectPath: string,
  cache: PackageSourceScanCache,
): PackageSourceScanSignals {
  let signals = cache.signals.get(projectPath);
  if (signals === undefined) {
    signals = collectPackageSourceScanSignals(projectPath, cache.collectsWebdriverioProvider);
    cache.signals.set(projectPath, signals);
  }
  return signals;
}

/**
 * Check final source, build output, aliases, scripts, and dependency peers.
 * A substring scan conservatively retains references the rewriter leaves alone,
 * including require calls, type references, and strings.
 */
export function sourceTreeReferencesOxlintPluginsPackage(
  projectPath: string,
  originalDependencies: ReadonlyMap<string, ReadonlySet<string>> = collectOxlintDependencyNames(
    projectPath,
  ),
): boolean {
  return sourceTreeMatches(projectPath, (content) => content.includes(OXLINT_PLUGINS_PACKAGE), {
    crossPackageBoundaries: true,
    includePackageReferences: true,
    // Node can execute these scripts without a shebang or executable bit.
    includeExtensionless: true,
    // Nested fixtures and templates can declare dependencies that this workspace
    // never installs. Their source still counts, but unknown peers do not.
    matchesPackage: (dir, pkg) =>
      projectListsRequiredOxlintPluginsPeer(dir, pkg, {
        retainUnknownPeers: originalDependencies.has(dir),
        originalDependencyNames: originalDependencies.get(dir),
      }),
    skipDirs: RETENTION_SCAN_SKIP_DIRS,
  });
}

// Keep the explicit peer provider in strict package-manager layouts. A copy
// installed transitively through vite-plus cannot satisfy another plugin's peer.
export function projectListsRequiredOxlintPluginsPeer(
  projectPath: string,
  pkg: DependencyBag,
  {
    retainUnknownPeers = true,
    originalDependencyNames,
  }: {
    retainUnknownPeers?: boolean;
    originalDependencyNames?: ReadonlySet<string>;
  } = {},
): boolean {
  const dependencyNames = collectInstallDependencyNames(pkg);
  dependencyNames.delete(OXLINT_PLUGINS_PACKAGE);
  // These toolchain packages do not require an @oxlint/plugins peer.
  dependencyNames.delete(VITE_PLUS_NAME);
  dependencyNames.delete('vite');
  for (const name of dependencyNames) {
    if (originalDependencyNames && !originalDependencyNames.has(name)) {
      continue;
    }
    const metadata = detectPackageMetadata(projectPath, name);
    if (!metadata) {
      if (retainUnknownPeers) {
        return true;
      }
      continue;
    }
    try {
      const installedPkg = readJsonFile(path.join(metadata.path, 'package.json')) as {
        peerDependencies?: Record<string, string>;
        peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      };
      if (
        typeof installedPkg.peerDependencies?.[OXLINT_PLUGINS_PACKAGE] === 'string' &&
        installedPkg.peerDependenciesMeta?.[OXLINT_PLUGINS_PACKAGE]?.optional !== true
      ) {
        return true;
      }
    } catch {
      // An unknown peer contract is not evidence that the provider is unused.
      if (retainUnknownPeers) {
        return true;
      }
    }
  }
  return false;
}

export function collectInstallDependencyNames(pkg?: DependencyBag): Set<string> {
  return new Set([
    ...Object.keys(pkg?.dependencies ?? {}),
    ...Object.keys(pkg?.devDependencies ?? {}),
    ...Object.keys(pkg?.optionalDependencies ?? {}),
  ]);
}

// Capture the original dependency names before migration injects new toolchain
// packages. Check peers only for original dependencies that survive migration;
// newly injected packages are not installed until after source cleanup.
export function collectOxlintDependencyNames(
  rootDir: string,
  packages?: ReadonlyArray<{ path: string }>,
): Map<string, ReadonlySet<string>> {
  const names = new Map<string, ReadonlySet<string>>();
  for (const dir of [rootDir, ...(packages ?? []).map((pkg) => path.join(rootDir, pkg.path))]) {
    const pkg = readPackageJsonIfExists(path.join(dir, 'package.json'));
    names.set(dir, collectInstallDependencyNames(pkg));
  }
  return names;
}

/**
 * Drop `@oxlint/plugins` from devDependencies once nothing names it any more.
 *
 * Runs AFTER the import rewrite, so the scan sees final source. Skips a package
 * that owns the API as a runtime or peer dependency, and skips any package
 * whose source, build output, or installed dependencies still require it.
 */
export function dropDeadOxlintPluginsDependency(
  rootDir: string,
  packages?: ReadonlyArray<{ path: string }>,
  originalDependencies: ReadonlyMap<string, ReadonlySet<string>> = collectOxlintDependencyNames(
    rootDir,
    packages,
  ),
): boolean {
  let changed = false;
  const dirs = [rootDir, ...(packages ?? []).map((pkg) => path.join(rootDir, pkg.path))];
  for (const dir of dirs) {
    const packageJsonPath = path.join(dir, 'package.json');
    const pkg = readPackageJsonIfExists(packageJsonPath);
    if (pkg?.devDependencies?.[OXLINT_PLUGINS_PACKAGE] === undefined) {
      continue;
    }
    if (
      packageOwnsOxlintApi(pkg) ||
      sourceTreeReferencesOxlintPluginsPackage(dir, originalDependencies)
    ) {
      continue;
    }
    editJsonFile<{
      devDependencies?: Record<string, string>;
    }>(packageJsonPath, (json) => {
      if (json.devDependencies?.[OXLINT_PLUGINS_PACKAGE] === undefined) {
        return undefined;
      }
      delete json.devDependencies[OXLINT_PLUGINS_PACKAGE];
      changed = true;
      return json;
    });
  }
  return changed;
}

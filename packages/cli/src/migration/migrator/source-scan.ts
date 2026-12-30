import fs from 'node:fs';
import path from 'node:path';

import {
  findMonorepoRoot,
  findRetainedOxcPackages,
  findRetainedVitestPackages,
  GitignoreMatcher,
  isDirectoryGitignored,
  ResolverFactory,
} from '../../../binding/index.js';
import type { WorkspacePackage } from '../../types/index.ts';
import { VITE_PLUS_NAME } from '../../utils/constants.ts';
import { findGitRoot } from '../../utils/git.ts';
import { isPlainObject, parseJsonObject } from '../../utils/json-value.ts';
import { editJsonFile, readJsonFile } from '../../utils/json.ts';
import { detectPackageMetadata } from '../../utils/package.ts';
import { displayRelative } from '../../utils/path.ts';
import {
  ANY_TSCONFIG_FILE_RE,
  findVitestTypesConfig,
  hasVitestTypesInTsconfig,
  withReferencedConfigs,
} from '../../utils/tsconfig.ts';
import {
  collectHookTools,
  collectKeptScriptTools,
  collectRemainingRuns,
  findKeptOxcTools,
  planVitestDeclarations,
  projectUsesVitestDirectly,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import type { DependencyBag, OxcMerges, RetainedImportDependencies } from './shared.ts';
import {
  CODE_EXTENSIONS,
  collectOxlintOwnerDirs,
  DISABLED_IMPORT_RULE_CONFIG,
  findPackageDir,
  MODULE_REFERENCE_START,
  OPT_IN_BROWSER_PROVIDERS,
  OXC_TOOL_NAMES,
  OXLINT_PLUGINS_PACKAGE,
  packageDeclaresRuntimeDependency,
  packageOwnsOxlintApi,
  PLAYWRIGHT_PROVIDER,
  readPackageJsonIfExists,
  RETENTION_SCAN_SKIP_DIRS,
  warnMigration,
} from './shared.ts';

/** The tools that migration keeps for a Git hook. It moves the config of the other ones. */
const HOOK_TOOLS = ['oxlint', 'oxfmt', 'tsdown', 'vitest'];

type WorkspaceProjects = { rootDir: string; packages?: ReadonlyArray<{ path: string }> };

/** The root and its workspace packages. A workspace can list the root itself (`packages: ['.']`). */
export function getWorkspaceProjectPaths({ rootDir, packages }: WorkspaceProjects): Array<string> {
  return [...new Set([rootDir, ...(packages ?? []).map((pkg) => path.join(rootDir, pkg.path))])];
}

/**
 * Find the managed packages that supply imports the migration leaves alone: Vitest imports
 * preserved by the lint rule, and `oxlint` or `oxfmt` imports without a Vite+ equivalent.
 * The current Git hooks and their lint-staged commands also need these tools until Vite+ hooks
 * replace them. The tools of {@link findKeptOxcTools} and {@link collectRemainingRuns} also stay.
 * Set `rewritesScripts` to `false` after the scripts were migrated.
 */
export function collectRetainedImportDependencies(
  workspace: WorkspaceProjects,
  importRuleConfig: string | null | undefined,
  report?: MigrationReport,
  {
    keepsHooks = true,
    merges,
    rewritesScripts = true,
  }: { keepsHooks?: boolean; merges?: OxcMerges; rewritesScripts?: boolean } = {},
): RetainedImportDependencies {
  const retained = { vitest: new Set<string>(), bundled: new Map<string, Set<string>>() };
  const ruleConfig = importRuleConfig === null ? DISABLED_IMPORT_RULE_CONFIG : importRuleConfig;
  const projectPaths = getWorkspaceProjectPaths(workspace);
  const declarations = new Map(projectPaths.map((dir) => [dir, readDeclarations(dir)]));

  /** Returns whether a package supplies the import. */
  function retainSuppliers(packageDir: string, name: string, canRepair = true): boolean {
    // Unmanaged templates resolve imports through their workspace ancestors.
    // Keep peer contracts on the way to the nearest install declaration.
    for (let dir = packageDir; ; dir = path.dirname(dir)) {
      const pkg = declarations.get(dir);
      const installed = pkg?.installed.has(name);
      if (name === 'vitest') {
        // A known rule can also repair a missing install in the importing package.
        if (installed || (canRepair && dir === packageDir && pkg && importRuleConfig !== null)) {
          retained.vitest.add(dir);
          return true;
        }
      } else if (installed || pkg?.peers?.[name] !== undefined) {
        const names = retained.bundled.get(dir) ?? new Set<string>();
        names.add(name);
        retained.bundled.set(dir, names);
      }
      if (installed || dir === workspace.rootDir || dir === path.dirname(dir)) {
        return !!installed;
      }
    }
  }

  const vitestImports =
    ruleConfig === undefined ? [] : findRetainedVitestPackages(workspace.rootDir, ruleConfig);
  for (const { packageDir, dependencies } of vitestImports) {
    for (const name of dependencies) {
      retainSuppliers(packageDir, name);
    }
  }
  const { vitestPackages } = planVitestDeclarations(workspace.rootDir, {
    importRuleConfig: ruleConfig,
    projectPaths,
  });
  for (const packageDir of vitestPackages) {
    retainSuppliers(packageDir, 'vitest');
  }

  const declaring = (name: string) =>
    projectPaths.filter((dir) => declarations.get(dir)?.installed.has(name));
  if (keepsHooks && HOOK_TOOLS.some((name) => declaring(name).length > 0)) {
    const used = collectHookTools(projectPaths);
    for (const name of HOOK_TOOLS) {
      for (const dir of used.get(name) ?? []) {
        // The `PATH` can lead to another package, and npm links the tools of each one in the root.
        if (!retainSuppliers(dir, name, false)) {
          declaring(name).forEach((supplier) => retainSuppliers(supplier, name, false));
        }
        if (name === 'oxlint') {
          // `oxlint --type-aware` runs it.
          retainSuppliers(dir, 'oxlint-tsgolint', false);
        }
      }
    }
  }
  const keptTools = findKeptOxcTools(workspace, { merges });
  const keepsTools = keptTools.byProject.size > 0;
  /** Keep a tool that the commands in a package run. */
  function retainTool(dir: string, name: string): void {
    if (!retainSuppliers(dir, name, false)) {
      declaring(name).forEach((supplier) => retainSuppliers(supplier, name, false));
    } else if (!declarations.get(dir)?.installed.has(name)) {
      // `pnpm run` finds the tools of the package and of the root, not those of a package between.
      retainSuppliers(workspace.rootDir, name, false);
    }
    if (name === 'oxlint') {
      retainTool(dir, 'oxlint-tsgolint');
    }
  }
  for (const dir of keepsTools ? projectPaths : []) {
    for (const name of [
      ...(keptTools.byProject.get(dir) ?? []),
      ...collectKeptScriptTools(dir, keptTools),
    ]) {
      retainTool(dir, name);
    }
  }
  const result = keepsTools ? { ...retained, keptTools } : retained;
  // Without a declaration there is nothing to keep, so skip the scans.
  const tools = new Set([...OXC_TOOL_NAMES, 'tsdown'].filter((name) => declaring(name).length > 0));
  if (tools.size === 0) {
    return result;
  }
  const remaining = collectRemainingRuns(projectPaths, tools, { rewritesScripts });
  for (const { tool, file, packages } of remaining) {
    // `pnpm --filter web exec oxlint` can use the tool of either package.
    for (const dir of [path.dirname(file), ...packages]) {
      retainTool(dir, tool);
    }
  }
  if (declaring('oxlint').length + declaring('oxfmt').length === 0) {
    return result;
  }
  const { packages, unreadablePaths } = findRetainedOxcPackages(
    workspace.rootDir,
    collectOxlintOwnerDirs(workspace.rootDir, workspace.packages),
    ruleConfig,
    projectPaths,
  );
  if (unreadablePaths.length > 0) {
    const paths = unreadablePaths.map((file) => displayRelative(file, workspace.rootDir));
    warnMigration(
      `Could not read ${paths.join(', ')}. Files there can import oxlint or oxfmt, so migration keeps these dependencies.`,
      report,
    );
  }
  for (const { packageDir, dependencies } of packages) {
    // Migration does not edit a manifest outside the workspace, so its own tools stay.
    const unmanaged = declarations.has(packageDir) ? undefined : readDeclarations(packageDir);
    for (const name of dependencies) {
      if (!unmanaged?.installed.has(name)) {
        retainSuppliers(packageDir, name);
      }
    }
  }
  return result;
}

function readDeclarations(dir: string) {
  const pkg = readPackageJsonIfExists(path.join(dir, 'package.json'));
  return { installed: collectInstallDependencyNames(pkg), peers: pkg?.peerDependencies };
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
// against source (see `hintMatcher`), so subpath imports are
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

interface SourceTreeScanOptions {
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
}

interface ScannedSourceFile {
  dir: string;
  name: string;
  path: string;
}

/** The TypeScript configs of a workspace, also with names such as `tsconfig.unit.test.json`. */
export function findWorkspaceTsconfigFiles(
  rootDir: string,
  projectPaths: ReadonlyArray<string>,
): Set<string> {
  const files = new Set<string>();
  // The scan from the root skips directories such as `build`, which can be a package.
  for (const dir of [rootDir, ...projectPaths]) {
    const configs = scannedSourceFiles(dir, {
      extensions: new Set(),
      fileNamePattern: ANY_TSCONFIG_FILE_RE,
      crossPackageBoundaries: dir === rootDir,
    });
    for (const file of configs) {
      files.add(file.path);
    }
  }
  return files;
}

/**
 * Walk the files that a source-tree scan reads, in scan order. The walk lists a
 * directory only when the caller asks for a file in it, so a caller that stops
 * lists and reads no more than it needs.
 */
function* scannedSourceFiles(
  projectPath: string,
  options: SourceTreeScanOptions = {},
): Generator<ScannedSourceFile> {
  const skipDirs = options.skipDirs ?? VITEST_SCAN_SKIP_DIRS;
  const extensions = options.extensions ?? VITEST_SCAN_EXTENSIONS;
  const gitignore = options.skipGitignoredDirs ? createGitignoreMatcher(projectPath) : undefined;
  function* scanDir(dir: string, isRoot: boolean): Generator<ScannedSourceFile> {
    let entries: Array<fs.Dirent>;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // A nested package.json marks a separate workspace package — it is migrated
    // (and scanned) on its own pass, so don't let its files leak into this one.
    if (
      !options.crossPackageBoundaries &&
      !isRoot &&
      entries.some((e) => e.isFile() && e.name === 'package.json')
    ) {
      return;
    }
    const directories = scannedChildDirectories(dir, entries, skipDirs, gitignore);
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (directories.has(entry.name)) {
          yield* scanDir(entryPath, false);
        }
      } else if (
        entry.isFile() &&
        !['.pnp.cjs', '.pnp.loader.mjs'].includes(entry.name) &&
        (extensions.has(path.extname(entry.name)) ||
          options.fileNamePattern?.test(entry.name) ||
          (options.includeExtensionless && path.extname(entry.name) === '') ||
          (options.includePackageReferences && entry.name === 'package.json'))
      ) {
        yield { dir, name: entry.name, path: entryPath };
      }
    }
  }
  yield* scanDir(projectPath, true);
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
  options: SourceTreeScanOptions = {},
): boolean {
  for (const file of scannedSourceFiles(projectPath, options)) {
    try {
      let content = fs.readFileSync(file.path, 'utf8');
      if (file.name === 'package.json') {
        // Check alias targets and inline scripts without counting dependency
        // declarations as uses. Serialization includes conditional targets.
        const pkg = parseJsonObject(content);
        if (options.matchesPackage?.(file.dir, pkg)) {
          return true;
        }
        content = JSON.stringify({ imports: pkg.imports, scripts: pkg.scripts });
      }
      if (matchesContent(content, file.path)) {
        return true;
      }
    } catch {
      // Unreadable file — ignore and keep scanning.
    }
  }
  return false;
}

type ContentPredicate = (content: string) => boolean;

function hintMatcher(hints: ReadonlyArray<string>): ContentPredicate {
  return (content) => hints.some((hint) => content.includes(hint));
}

// The import rewriter moves these declarations to `vite-plus/test*`.
const VITEST_DECLARATION_RE = /\bdeclare\s+module\s+['"]vitest(?:\/(?:browser|node))?['"]/;

/**
 * Whether the rewriter can leave a declaration, because the file has no top-level import or
 * export. A wrong `true` only keeps `vitest`, so an import after the declaration doesn't count.
 */
function mayKeepVitestDeclaration(content: string): boolean {
  const start = content.search(VITEST_DECLARATION_RE);
  return start >= 0 && !/^(?:import\b(?!\s*[.(])|export\b)/m.test(content.slice(0, start));
}

function matchesRetainedVitestModule(content: string): boolean {
  return (
    mayKeepVitestDeclaration(content) ||
    /\bdeclare\s+module\s+['"]vitest\/(?!(?:browser|node)['"])/.test(content) ||
    content.includes('vitest/package.json') ||
    /\brequire\.resolve\s*\(\s*['"]vitest(?:\/[^'"]*)?['"]/.test(content) ||
    /\bimport\.meta\.resolve\s*\(\s*['"]vitest(?:\/[^'"]*)?['"]/.test(content)
  );
}

// The source signals that the migration reads from a package, each with the
// predicate that one source file must match. An opt-in browser provider is the
// signal with its package name (see `collectProviderSourceModes`).
const SOURCE_SIGNAL_PREDICATES = {
  browserMode: hintMatcher(VITEST_BROWSER_SPECIFIER_HINTS),
  retainedVitestModule: matchesRetainedVitestModule,
  vitestDeclaration: (content) => VITEST_DECLARATION_RE.test(content),
  webdriverioProvider: hintMatcher(WEBDRIVERIO_PROVIDER_SPECIFIER_HINTS),
  [PLAYWRIGHT_PROVIDER]: hintMatcher(PLAYWRIGHT_PROVIDER_SPECIFIER_HINTS),
} satisfies Record<string, ContentPredicate>;
type SourceSignal = keyof typeof SOURCE_SIGNAL_PREDICATES;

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
  if (
    tsconfigListsVitestTypes(projectPath, sourceScans) ||
    matchesSourceSignal(projectPath, 'retainedVitestModule', sourceScans)
  ) {
    return true;
  }
  // The rewriter leaves these packages alone. `planVitestDeclarations` covers the others.
  const pkg = readPackageJsonIfExists(path.join(projectPath, 'package.json'));
  return (
    (pkg?.dependencies?.vitest !== undefined || pkg?.peerDependencies?.vitest !== undefined) &&
    matchesSourceSignal(projectPath, 'vitestDeclaration', sourceScans)
  );
}

function tsconfigListsVitestTypes(
  projectPath: string,
  sourceScans?: PackageSourceScanCache,
): boolean {
  const scan = sourceScans && packageSourceScan(projectPath, sourceScans);
  const listsVitestTypes = () => {
    const files: Array<string> = [];
    // A loop, because the generator has no `some()` on Node.js 20, which `vp migrate` upgrades.
    for (const file of tsconfigFilesOf(projectPath, scan)) {
      if (hasVitestTypesInTsconfig(file)) {
        return true;
      }
      files.push(file);
    }
    return Array.from(withReferencedConfigs(files)).some((file) => {
      const source =
        findPackageDir(path.dirname(file)) === projectPath && findVitestTypesConfig(file);
      return source && !isKeptByWorkspaceRoot(projectPath, source);
    });
  };
  return scan ? (scan.tsconfigListsVitestTypes ??= listsVitestTypes()) : listsVitestTypes();
}

/**
 * Whether the workspace root keeps `vitest` for this config, because the scan of the root reads it.
 * TypeScript then also finds that `vitest` from the packages below.
 */
function isKeptByWorkspaceRoot(projectPath: string, tsconfigPath: string): boolean {
  const { dir, base } = path.parse(tsconfigPath);
  const root = findPackageDir(dir);
  return (
    projectPath.startsWith(root + path.sep) &&
    ANY_TSCONFIG_FILE_RE.test(base) &&
    !path
      .relative(root, dir)
      .split(path.sep)
      .some((name) => VITEST_SCAN_SKIP_DIRS.has(name)) &&
    findMonorepoRoot(projectPath) === root
  );
}

function* tsconfigFilesOf(projectPath: string, scan?: PackageSourceScan): Generator<string> {
  if (scan && !scan.files) {
    yield* scan.tsconfigFiles;
    return;
  }
  // A source scan may have stopped early. Check configs without reading more sources.
  const options = { extensions: new Set<string>(), fileNamePattern: ANY_TSCONFIG_FILE_RE };
  for (const file of scannedSourceFiles(projectPath, options)) {
    yield file.path;
  }
}

export function usesVitestBrowserMode(
  projectPath: string,
  sourceScans?: PackageSourceScanCache,
): boolean {
  return matchesSourceSignal(projectPath, 'browserMode', sourceScans);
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
  return matchesSourceSignal(projectPath, 'webdriverioProvider', sourceScans);
}

// Source-scan signal per opt-in browser provider, used to inject the (opt-in,
// no-longer-bundled) provider + its framework peer even when no dep is declared
// yet (e.g. a `vite.config.ts` importing the provider via a `vite-plus/test`
// shim). Mirrors `usesWebdriverioProvider`'s scan for each provider.
export function collectProviderSourceModes(
  projectPath: string,
  sourceScans?: PackageSourceScanCache,
) {
  const modes: Record<string, boolean> = {};
  for (const provider of OPT_IN_BROWSER_PROVIDERS) {
    modes[provider] = matchesSourceSignal(projectPath, provider, sourceScans);
  }
  return modes;
}

/**
 * The scan of one package that the signal readers of one phase share.
 *
 * A reader asks for one signal. The traversal of the source tree then continues
 * from its last stop until a file matches that signal, and it checks each file
 * that it reads for every signal that has no match. The readers of a phase thus
 * read each file once at most, and no reader reads a file that its own scan
 * would not read.
 */
interface PackageSourceScan {
  /** The files that the traversal has not read. */
  files: Iterator<ScannedSourceFile> | undefined;
  /** Complete only once the source scan finishes. */
  readonly tsconfigFiles: Array<string>;
  /** The signals that have no match, each with its predicate. */
  readonly unmatched: Map<string, ContentPredicate>;
  /** The result of `tsconfigListsVitestTypes`, when a reader has asked for it. */
  tsconfigListsVitestTypes?: boolean;
}

/**
 * The package scans of one phase. Use one cache for a stretch of work that
 * changes no scanned source file.
 */
export type PackageSourceScanCache = Map<string, PackageSourceScan>;

export function createPackageSourceScanCache(): PackageSourceScanCache {
  return new Map();
}

function packageSourceScan(
  projectPath: string,
  sourceScans: PackageSourceScanCache,
): PackageSourceScan {
  let scan = sourceScans.get(projectPath);
  if (!scan) {
    scan = {
      files: scannedSourceFiles(projectPath, { fileNamePattern: ANY_TSCONFIG_FILE_RE }),
      tsconfigFiles: [],
      unmatched: new Map(Object.entries(SOURCE_SIGNAL_PREDICATES)),
    };
    sourceScans.set(projectPath, scan);
  }
  return scan;
}

/**
 * Whether a source file of the package matches `signal`. Without `sourceScans`
 * this is one scan for that signal. With it, the shared scan of the package
 * gives the answer.
 */
function matchesSourceSignal(
  projectPath: string,
  signal: SourceSignal,
  sourceScans?: PackageSourceScanCache,
): boolean {
  if (!sourceScans) {
    return sourceTreeMatches(projectPath, SOURCE_SIGNAL_PREDICATES[signal]);
  }
  const scan = packageSourceScan(projectPath, sourceScans);
  while (scan.unmatched.has(signal)) {
    const next = scan.files?.next();
    if (!next || next.done) {
      scan.files = undefined;
      return false;
    }
    if (ANY_TSCONFIG_FILE_RE.test(next.value.name)) {
      scan.tsconfigFiles.push(next.value.path);
      continue;
    }
    let content: string;
    try {
      content = fs.readFileSync(next.value.path, 'utf8');
    } catch {
      // An unreadable file matches no signal.
      continue;
    }
    for (const [name, matches] of scan.unmatched) {
      if (matches(content)) {
        scan.unmatched.delete(name);
      }
    }
  }
  return true;
}

/**
 * Check final source, build output, aliases, scripts, and dependency peers.
 * A substring scan conservatively retains references the rewriter leaves alone,
 * including require calls, type references, and strings.
 */
export function sourceTreeReferencesOxlintPluginsPackage(
  projectPath: string,
  originalDependencies: ReadonlyMap<string, ReadonlySet<string>> = collectProjectDependencyNames(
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
  for (const name of [VITE_PLUS_NAME, 'vite', 'oxlint', 'oxfmt']) {
    dependencyNames.delete(name);
  }
  for (const name of dependencyNames) {
    if (originalDependencyNames && !originalDependencyNames.has(name)) {
      continue;
    }
    // An unknown peer contract is not evidence that the provider is unused.
    if (
      readRequiredPeers(projectPath, name)?.includes(OXLINT_PLUGINS_PACKAGE) ??
      retainUnknownPeers
    ) {
      return true;
    }
  }
  return false;
}

/** The required peers of an installed package, or `undefined` if its metadata is not available. */
export function readRequiredPeers(projectPath: string, name: string): Array<string> | undefined {
  const metadata = detectPackageMetadata(projectPath, name);
  if (!metadata) {
    return undefined;
  }
  try {
    const { peerDependencies, peerDependenciesMeta } = readJsonFile(
      path.join(metadata.path, 'package.json'),
    ) as {
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    };
    return Object.keys(peerDependencies ?? {}).filter(
      (peer) => peerDependenciesMeta?.[peer]?.optional !== true,
    );
  } catch {
    return undefined;
  }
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
export function collectProjectDependencyNames(
  rootDir: string,
  packages?: ReadonlyArray<{ path: string }>,
): Map<string, ReadonlySet<string>> {
  const names = new Map<string, ReadonlySet<string>>();
  for (const dir of getWorkspaceProjectPaths({ rootDir, packages })) {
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
  originalDependencies: ReadonlyMap<string, ReadonlySet<string>> = collectProjectDependencyNames(
    rootDir,
    packages,
  ),
): boolean {
  let changed = false;
  for (const dir of getWorkspaceProjectPaths({ rootDir, packages })) {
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

const IMPORTED_PACKAGE = new RegExp(
  MODULE_REFERENCE_START + /((?:@[^/'"`]+\/)?[^/'"`]+)/.source,
  'g',
);

/**
 * The devDependencies of a replaced tool that project files still use. Each package directory
 * has the names to keep, each with a file that uses it.
 */
export class RetainedDevDependencies {
  readonly #rootDir: string;
  readonly #kept: ReadonlyMap<string, Map<string, string>>;
  readonly #installed = new Map<string, ReadonlySet<string>>();
  /** The files that import a package of the tool. */
  readonly importers = new Set<string>();

  constructor(workspace: WorkspaceProjects) {
    this.#rootDir = workspace.rootDir;
    this.#kept = new Map(
      getWorkspaceProjectPaths(workspace).map((dir) => [dir, new Map<string, string>()]),
    );
  }

  get(dir: string): ReadonlyMap<string, string> | undefined {
    return this.#kept.get(dir);
  }

  /**
   * Keep the packages that project files import. Call this after the tool's config files are
   * deleted, because their imports do not count. `visitSource` gets each scanned file, so a
   * caller needs no second scan.
   */
  scanImports(
    isReplaced: (name: string) => boolean,
    visitSource?: (content: string, file: string) => void,
  ): void {
    // The callback never reports a match, so the walk visits every file.
    sourceTreeMatches(
      this.#rootDir,
      (content, file) => {
        visitSource?.(content, file);
        for (const [, imported] of content.matchAll(IMPORTED_PACKAGE)) {
          for (const name of [imported, `@types/${imported}`].filter(isReplaced)) {
            this.keepFor(file, name);
            this.importers.add(file);
          }
        }
        return false;
      },
      {
        crossPackageBoundaries: true,
        extensions: CODE_EXTENSIONS,
        includeExtensionless: true,
        skipDirs: RETENTION_SCAN_SKIP_DIRS,
        skipGitignoredDirs: true,
      },
    );
  }

  /** Keep a package in the nearest directory that supplies it to `file`. */
  keepFor(file: string, name: string): void {
    let nearest = path.dirname(file);
    while (nearest.length > this.#rootDir.length && !this.#installs(nearest, name)) {
      nearest = path.dirname(nearest);
    }
    // Hoisting can supply a package that only another workspace package declares.
    const suppliers = this.#installs(nearest, name) ? [nearest] : this.#suppliers(name);
    for (const dir of suppliers) {
      this.#keep(dir, name, file);
    }
  }

  /**
   * Keep a package that the tool loads by a name in `file`. The tool can resolve the name from
   * the working directory, which can be each package around `file` or in `dirs`.
   */
  keepLoadedByName(file: string, name: string, dirs: ReadonlySet<string>): void {
    const suppliers = this.#suppliers(name);
    const nearby = suppliers.filter((dir) => dirs.has(dir) || isInDirectory(file, dir));
    for (const dir of nearby.length > 0 ? nearby : suppliers) {
      this.#keep(dir, name, file);
    }
  }

  report(tool: string, report?: MigrationReport): void {
    for (const [dir, names] of this.#kept) {
      if (names.size > 0) {
        const list = Array.from(names, ([name, file]) => `${name} (${displayRelative(file)})`);
        warnMigration(
          `Kept devDependencies in ${displayRelative(path.join(dir, 'package.json'))} that project files still use: ${list.join(', ')}. Migration removed the ${tool} config, so update any code that reads it.`,
          report,
        );
      }
    }
  }

  #suppliers(name: string): Array<string> {
    return [...this.#kept.keys()].filter((dir) => this.#installs(dir, name));
  }

  #installs(dir: string, name: string): boolean {
    let names = this.#installed.get(dir);
    if (!names) {
      names = collectInstallDependencyNames(
        readPackageJsonIfExists(path.join(dir, 'package.json')),
      );
      this.#installed.set(dir, names);
    }
    return names.has(name);
  }

  #keep(dir: string, name: string, file: string): void {
    // A package outside the workspace has no entry: migration does not change its manifest.
    const names = this.#kept.get(dir);
    if (names && !names.has(name) && !packageDeclaresRuntimeDependency(dir, name)) {
      names.set(name, file);
    }
  }
}

export function isInDirectory(file: string, dir: string): boolean {
  return file.startsWith(dir + path.sep);
}

const DATA_EXTENSIONS = ['.json', '.json5', '.jsonc', '.toml', '.yaml', '.yml'];
const LINKED_EXTENSIONS: ReadonlySet<string> = new Set([...CODE_EXTENSIONS, ...DATA_EXTENSIONS]);
// These files name packages without using them.
const PACKAGE_MANAGER_FILES: ReadonlySet<string> = new Set([
  '.yarnrc.yml',
  'npm-shrinkwrap.json',
  'package-lock.json',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
]);
const MODULE_REFERENCE = new RegExp(MODULE_REFERENCE_START + /([^'"`]+)/.source, 'g');
// The closing quote can start the next match, so an apostrophe in a comment hides no string.
export const QUOTED_STRING = /['"`]([^'"`\n]+)(?=['"`])/g;

/**
 * The files and the packages of a workspace, linked by what they load: a file loads its imports
 * and the files that its strings name, and a package loads its files and what its scripts run.
 * A package also stands for its files that the scan does not read, such as build output.
 */
export class ProjectFileLinks {
  readonly #rootDir: string;
  readonly #projects: ReadonlyArray<string>;
  readonly #files = new Set<string>();
  readonly #loads = new Map<string, Set<string>>();
  readonly #loadedBy = new Map<string, Set<string>>();

  constructor(
    workspace: WorkspaceProjects,
    visitFile: (content: string, file: string) => void,
    visitPackage: (dir: string, pkg: DependencyBag) => void,
  ) {
    const { rootDir } = workspace;
    this.#rootDir = rootDir;
    // A package can contain another one, and the root contains all of them.
    this.#projects = getWorkspaceProjectPaths(workspace).toSorted(
      (left, right) => right.length - left.length,
    );
    const references: Array<{ file: string; modules: Set<string>; paths: Set<string> }> = [];
    sourceTreeMatches(
      rootDir,
      (content, file) => {
        if (PACKAGE_MANAGER_FILES.has(path.basename(file))) {
          return false;
        }
        visitFile(content, file);
        this.#files.add(file);
        if (!DATA_EXTENSIONS.includes(path.extname(file))) {
          const strings = Array.from(content.matchAll(QUOTED_STRING), ([, value]) => value);
          references.push({
            file,
            modules: new Set(Array.from(content.matchAll(MODULE_REFERENCE), ([, name]) => name)),
            paths: new Set(strings.filter((value) => LINKED_EXTENSIONS.has(path.extname(value)))),
          });
        }
        return false;
      },
      {
        crossPackageBoundaries: true,
        extensions: LINKED_EXTENSIONS,
        includeExtensionless: true,
        matchesPackage: (dir, pkg) => {
          visitPackage(dir, pkg);
          return false;
        },
        skipDirs: RETENTION_SCAN_SKIP_DIRS,
        skipGitignoredDirs: true,
      },
    );
    for (const file of this.#files) {
      this.#link(this.projectOf(file), file);
    }

    const options = {
      conditionNames: ['node', 'import', 'require', 'module-sync'],
      extensionAlias: {
        '.js': ['.js', '.ts', '.tsx', '.jsx'],
        '.jsx': ['.jsx', '.tsx'],
        '.mjs': ['.mjs', '.mts'],
        '.cjs': ['.cjs', '.cts'],
      },
      extensions: [...CODE_EXTENSIONS, '.json'],
    };
    const resolver = new ResolverFactory(options);
    const aliasResolver = new ResolverFactory({ ...options, tsconfig: 'auto' });
    // The resolver returns real paths.
    const realRoot = fs.realpathSync(rootDir);
    const linkResolved = (from: string, target: string | undefined) => {
      const file = target && path.relative(realRoot, target);
      // An installed package or a package.json file loads no file of the workspace.
      if (file && !/(?:^|[\\/])(?:node_modules[\\/]|package\.json$)/.test(file)) {
        this.#link(from, this.#nodeOf(path.join(rootDir, file)));
      }
    };

    const packages = new Map<string, string>();
    const commands = new Map<string, string>();
    const scripts = new Map<string, Array<string>>();
    for (const dir of this.#projects) {
      const pkg: DependencyBag & { name?: unknown; bin?: unknown; scripts?: unknown } =
        readPackageJsonIfExists(path.join(dir, 'package.json')) ?? {};
      const name = typeof pkg.name === 'string' ? pkg.name : '';
      packages.set(name, dir);
      const bin = typeof pkg.bin === 'string' ? { [name.replace(/^.*\//, '')]: pkg.bin } : pkg.bin;
      for (const [command, file] of stringEntries(bin)) {
        commands.set(command, path.resolve(dir, file));
      }
      const words = stringEntries(pkg.scripts).flatMap(([, script]) =>
        script.split(/[\s'"`;&|()=]+/),
      );
      scripts.set(dir, words.filter(Boolean));
    }
    for (const [dir, words] of scripts) {
      for (const word of words) {
        const command = commands.get(word);
        if (command) {
          this.#link(dir, this.#nodeOf(command));
        } else {
          linkResolved(dir, resolver.sync(dir, `./${word}`).path);
        }
      }
    }
    for (const { file, modules, paths } of references) {
      const dir = path.dirname(file);
      for (const specifier of modules) {
        const { path: target } = specifier.startsWith('.')
          ? resolver.sync(dir, specifier)
          : aliasResolver.resolveFileSync(file, specifier);
        linkResolved(file, target);
        const [name] = /^(?:@[^/]+\/)?[^/]+/.exec(specifier) ?? [];
        if (!target && name) {
          // The build output of a workspace package can be missing.
          this.#link(file, packages.get(name));
        }
      }
      // As in `readFileSync('options.json')`, a path can start at the working directory.
      for (const base of [dir, this.projectOf(file), rootDir]) {
        for (const value of paths) {
          const target = path.resolve(base, value);
          this.#link(file, this.#files.has(target) ? target : undefined);
        }
      }
    }
  }

  /** The innermost workspace package that contains a file, or the root. */
  projectOf(file: string): string {
    return this.#projects.find((dir) => file === dir || isInDirectory(file, dir)) ?? this.#rootDir;
  }

  /** The files and packages, and everything that they load. */
  loadedFrom(nodes: Iterable<string>): Set<string> {
    return followLinks(nodes, this.#loads);
  }

  /** The files and packages, and everything that loads them. */
  usersOf(nodes: Iterable<string>): Set<string> {
    return followLinks(nodes, this.#loadedBy);
  }

  /** The target, or its workspace package, except the root, if the scan did not read it. */
  #nodeOf(target: string): string | undefined {
    if (this.#files.has(target)) {
      return target;
    }
    const project = this.projectOf(target);
    return project === this.#rootDir ? undefined : project;
  }

  #link(from: string, target: string | undefined): void {
    if (target && target !== from) {
      this.#loads.set(from, (this.#loads.get(from) ?? new Set()).add(target));
      this.#loadedBy.set(target, (this.#loadedBy.get(target) ?? new Set()).add(from));
    }
  }
}

function stringEntries(record: unknown): Array<[string, string]> {
  const entries: Array<[string, unknown]> = isPlainObject(record) ? Object.entries(record) : [];
  return entries.filter((entry): entry is [string, string] => typeof entry[1] === 'string');
}

function followLinks(
  nodes: Iterable<string>,
  links: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const found = new Set(nodes);
  // The loop also visits the nodes that it adds.
  for (const node of found) {
    for (const linked of links.get(node) ?? []) {
      found.add(linked);
    }
  }
  return found;
}

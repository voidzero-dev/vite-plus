import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import type { Context, ESTree } from '@oxlint/plugins';
import { definePlugin, defineRule } from '@oxlint/plugins';

import type { readLiteralConfig } from '../binding/index.js';
import cliPackage from '../package.json' with { type: 'json' };
import {
  PREFER_VITE_PLUS_IMPORTS_RULE_NAME,
  VITE_PLUS_OXLINT_PLUGIN_NAME,
  VITEST_MATCHER_TYPES_RULE_NAME,
} from './oxlint-plugin-config.ts';
import type { JsonObject } from './utils/json-value.ts';
import { isObjectValue, parseJsonObject } from './utils/json-value.ts';
import { hasOwnKey } from './utils/object.ts';
import viteConfigEntryBasenames from './vite-config-entry-basenames.json' with { type: 'json' };
import vitestV5EntryPoints from './vitest-v5-entry-points.json' with { type: 'json' };

// `declare module 'vitest…'` and `declare module '@vitest/browser…'` are
// intentionally preserved by `vp migrate` (see migration's import_rewriter and
// docs/guide/migrate.md) — `vite-plus/test*` is a thin re-export of upstream
// `vitest*`, so type augmentations have to target the upstream module identity
// to merge correctly. Autofixing those module declarations here would split the
// augmentation away from what imports actually resolve through.
function isVitestFamilyDeclareModuleSpecifier(specifier: string): boolean {
  return (
    specifier === 'vitest' ||
    specifier.startsWith('vitest/') ||
    specifier === '@vitest/browser' ||
    specifier.startsWith('@vitest/browser/') ||
    specifier.startsWith('@vitest/browser-')
  );
}

// Issue #2004: `vp migrate` rewrites `vite`/`vite/*` imports only in config entry
// files, so this lint rule (the parallel enforcement of the same rewrite) does
// the same. Every other file keeps its `vite` imports, since vite-plus is not a
// guaranteed superset of vite's exposed surface. The basename whitelist is the
// single source shared with the migrate rewriter, which embeds the same
// `vite-config-entry-basenames.json` at compile time (import_rewriter.rs). The
// lint rule sees one file at a time, so it recognizes the standard basenames only
// (no migrate-resolved custom path). vitest/tsdown/@vitest are unaffected.
const VITE_CONFIG_FILE_BASENAMES = new Set(viteConfigEntryBasenames);

// Keep augmentations on the upstream module whose types the shims re-export.
function isOxlintFamilyDeclareModuleSpecifier(specifier: string): boolean {
  return (
    specifier === OXLINT_PACKAGE ||
    specifier.startsWith(`${OXLINT_PACKAGE}/`) ||
    specifier === OXLINT_PLUGINS_PACKAGE
  );
}

function isViteSpecifier(specifier: string): boolean {
  return specifier === 'vite' || specifier.startsWith('vite/');
}

function isViteConfigFile(filename: string): boolean {
  return VITE_CONFIG_FILE_BASENAMES.has(path.basename(filename));
}

const OXLINT_PACKAGE = 'oxlint';
const OXLINT_PLUGINS_PACKAGE = '@oxlint/plugins';
const OXLINT_PLUGINS_DEV_SUBPATH = 'oxlint/plugins-dev';
const VITE_PLUS_LINT_PLUGINS = 'vite-plus/lint/plugins';
const VITE_PLUS_LINT_PLUGINS_DEV = 'vite-plus/lint/plugins-dev';

// Names outside this config surface use the legacy plugin API. Keep this list
// in sync with the Oxlint rules in crates/vp_migration/src/import_rewriter.rs.
const OXLINT_CONFIG_SURFACE_EXPORTS = new Set([
  'defineConfig',
  'AllowWarnDeny',
  'DummyRule',
  'DummyRuleMap',
  'ExternalPluginEntry',
  'ExternalPluginsConfig',
  'OxlintConfig',
  'OxlintEnv',
  'OxlintGlobals',
  'OxlintOverride',
  'RuleCategories',
]);

function rewriteVitePlusImportSpecifier(specifier: string): string | null {
  if (specifier === 'vite') {
    return 'vite-plus';
  }

  // The two package manifests describe different packages and versions.
  if (specifier === 'vite/package.json') {
    return null;
  }

  // `vite-plus` doesn't export `rolldown` subpaths; they keep resolving through
  // the core alias. Mirrors the migrate rewriter's exclusion in import_rewriter.rs.
  if (specifier === 'vite/rolldown' || specifier.startsWith('vite/rolldown/')) {
    return null;
  }

  if (specifier.startsWith('vite/')) {
    return `vite-plus/${specifier.slice('vite/'.length)}`;
  }

  if (specifier === 'vitest/config') {
    return 'vite-plus';
  }

  if (specifier === 'vitest') {
    return 'vite-plus/test';
  }

  // `vitest/package.json` is a metadata-access pattern (reading the vitest
  // version) and `vite-plus`'s generated exports map deliberately omits
  // `./test/package.json` (see `syncTestPackageExports()` in build.ts, which
  // skips upstream's `./package.json`). Rewriting it would yield
  // `vite-plus/test/package.json`, which fails with ERR_PACKAGE_PATH_NOT_EXPORTED.
  // The original specifier still resolves through the installed `vitest`. This
  // mirrors the migrate rewriter's exclusion in import_rewriter.rs.
  if (specifier === 'vitest/package.json') {
    return null;
  }

  if (hasOwnKey(vitestV5EntryPoints, specifier)) {
    return vitestV5EntryPoints[specifier];
  }

  if (specifier.startsWith('vitest/')) {
    const subpath = `./test/${specifier.slice('vitest/'.length)}`;
    return subpath in cliPackage.exports ? `vite-plus${subpath.slice(1)}` : null;
  }

  if (specifier === '@vitest/browser') {
    return 'vite-plus/test/browser';
  }

  // `@vitest/browser/context` keeps the nested path (vite-plus exports
  // `./test/browser/context`); the remaining subpaths are exposed only at the
  // bare `./test/<name>` surface, so the `/browser/` segment is dropped.
  const browserSubpathRewrites = {
    '@vitest/browser/context': 'vite-plus/test/browser/context',
    '@vitest/browser/client': 'vite-plus/test/client',
    '@vitest/browser/locators': 'vite-plus/test/locators',
    '@vitest/browser/matchers': 'vite-plus/test/matchers',
    '@vitest/browser/utils': 'vite-plus/test/utils',
  };
  if (hasOwnKey(browserSubpathRewrites, specifier)) {
    return browserSubpathRewrites[specifier];
  }

  for (const [prefix, provider] of [
    ['@vitest/browser-playwright', 'playwright'],
    ['@vitest/browser-preview', 'preview'],
  ] as const) {
    if (specifier === prefix) {
      return `vite-plus/test/${prefix.slice('@vitest/'.length)}`;
    }

    if (specifier === `${prefix}/context`) {
      return 'vite-plus/test/browser/context';
    }

    if (specifier === `${prefix}/provider`) {
      return `vite-plus/test/browser/providers/${provider}`;
    }
  }

  // These entry points expose only plugin APIs. Bare `oxlint` also exposes
  // config APIs, so it needs the named-binding checks below.
  if (specifier === OXLINT_PLUGINS_PACKAGE) {
    return VITE_PLUS_LINT_PLUGINS;
  }

  if (specifier === OXLINT_PLUGINS_DEV_SUBPATH) {
    return VITE_PLUS_LINT_PLUGINS_DEV;
  }

  return null;
}

function moduleBindingName(node: ESTree.ImportSpecifier['imported']): string {
  return node.type === 'Identifier' ? node.name : node.value;
}

// Replacing the source affects the whole import. Require named plugin bindings
// only: the shim has neither config exports nor a default export.
function importsOxlintPluginApi(node: ESTree.ImportDeclaration): boolean {
  return (
    node.specifiers.length > 0 &&
    node.specifiers.every(
      (specifier) =>
        specifier.type === 'ImportSpecifier' &&
        !OXLINT_CONFIG_SURFACE_EXPORTS.has(moduleBindingName(specifier.imported)),
    )
  );
}

function quoteSpecifier(literal: ESTree.StringLiteral, replacement: string): string {
  const quote = literal.raw?.startsWith("'") ? "'" : '"';
  return `${quote}${replacement}${quote}`;
}

type PackageMatchCache = Map<string, { mtimeMs: number; matches: boolean }>;

// Separate decisions share the same mtime-based invalidation in editor sessions.
const nuxtTestUtilsPackageCache: PackageMatchCache = new Map();
const oxlintOwnerPackageCache: PackageMatchCache = new Map();
const viteKeeperPackageCache: PackageMatchCache = new Map();
const vitestKeeperPackageCache: PackageMatchCache = new Map();
const vitestBrowserKeeperPackageCache: PackageMatchCache = new Map();
const vitestBrowserPreviewKeeperPackageCache: PackageMatchCache = new Map();

const VITEST_BROWSER_PACKAGE = '@vitest/browser';
const VITEST_BROWSER_PREVIEW_PACKAGE = '@vitest/browser-preview';

function isUpstreamVitestSpecifier(specifier: string): boolean {
  return specifier === 'vitest' || specifier.startsWith('vitest/');
}

// Every specifier the migrator's vitest rules rewrite, including the legacy
// `vite-plus/test/*` entries in the Vitest v5 entry-point map.
function isVitestFamilySpecifier(specifier: string): boolean {
  return (
    isUpstreamVitestSpecifier(specifier) ||
    specifier.startsWith('@vitest/') ||
    hasOwnKey(vitestV5EntryPoints, specifier)
  );
}

// Live entries of a kept browser package stay upstream. Removed provider subpaths and the
// types-only `@vitest/browser-preview/context` still migrate, like `import_rewriter.rs`.
const LIVE_VITEST_BROWSER_ENTRIES = new Set([
  VITEST_BROWSER_PACKAGE,
  ...['context', 'client', 'locators', 'matchers', 'utils'].map(
    (subpath) => `${VITEST_BROWSER_PACKAGE}/${subpath}`,
  ),
]);

function nearestPackageMatches(
  filename: string,
  cache: PackageMatchCache,
  matchesPackage: (pkg: JsonObject) => boolean,
): boolean {
  if (!path.isAbsolute(filename)) {
    return false;
  }
  let directory = path.dirname(filename);
  while (true) {
    const packageJsonPath = path.join(directory, 'package.json');
    if (fs.existsSync(packageJsonPath)) {
      let mtimeMs: number | undefined;
      try {
        mtimeMs = fs.statSync(packageJsonPath).mtimeMs;
      } catch {
        // Bypass the cache when stat fails; a sentinel could reuse stale data.
      }
      const cached = mtimeMs === undefined ? undefined : cache.get(packageJsonPath);
      if (cached !== undefined && cached.mtimeMs === mtimeMs) {
        return cached.matches;
      }
      let matches = false;
      try {
        const pkg = parseJsonObject(fs.readFileSync(packageJsonPath, 'utf8'));
        matches = matchesPackage(pkg);
      } catch {
        // Invalid or unreadable package metadata cannot opt into the exception.
      }
      if (mtimeMs !== undefined) {
        cache.set(packageJsonPath, { mtimeMs, matches });
      }
      return matches;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      return false;
    }
    directory = parent;
  }
}

function nearestPackageUsesNuxtTestUtils(filename: string): boolean {
  return nearestPackageMatches(filename, nuxtTestUtilsPackageCache, (pkg) =>
    [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies].some(
      (dependencies) =>
        isObjectValue(dependencies) && dependencies['@nuxt/test-utils'] !== undefined,
    ),
  );
}

// Match the migrator's per-package skips (`get_package_rewrite_context` in
// import_rewriter.rs). A package that depends on `vite` or `vitest` at runtime
// or as a peer, or a published Vite plugin, runs in projects that may not use
// Vite+, so its imports of that tool are kept. A devDependency alone does not
// keep them.
function dependsOnAtRuntime(pkg: JsonObject, name: string): boolean {
  return [pkg.dependencies, pkg.peerDependencies].some(
    (dependencies) => isObjectValue(dependencies) && dependencies[name] !== undefined,
  );
}

// `vite-plugin-*` or `unplugin-*`, after any `@scope/`, like the migrator's
// `package_name_is_plugin`.
function isPublishedVitePluginName(name: string | undefined): boolean {
  if (name === undefined) {
    return false;
  }
  const unscoped = name.startsWith('@') ? name.split('/')[1] : name;
  return unscoped !== undefined && /^(vite-plugin|unplugin)-/.test(unscoped);
}

function nearestPackageKeepsVite(filename: string): boolean {
  return nearestPackageMatches(
    filename,
    viteKeeperPackageCache,
    (pkg) =>
      dependsOnAtRuntime(pkg, 'vite') ||
      (typeof pkg.name === 'string' && isPublishedVitePluginName(pkg.name)),
  );
}

function nearestPackageKeepsVitest(filename: string): boolean {
  return nearestPackageMatches(filename, vitestKeeperPackageCache, (pkg) =>
    dependsOnAtRuntime(pkg, 'vitest'),
  );
}

const JEST_CONFIG_FILES = ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts', 'json'].map(
  (extension) => `jest.config.${extension}`,
);

interface JestMember {
  dir: string;
  config: string;
  usesVitest: boolean;
}

function jestConfigFile(dir: string): string | undefined {
  return JEST_CONFIG_FILES.map((file) => path.join(dir, file)).find((file) => fs.existsSync(file));
}

// A dependency can be hoisted or left over. Check the package's scripts and
// only inherit a root Jest command that selects this configured project.
function packageRunsJest(filename: string): boolean {
  if (!path.isAbsolute(filename)) {
    return false;
  }
  let member: JestMember | undefined;
  let dir = path.dirname(filename);
  while (true) {
    const manifest = path.join(dir, 'package.json');
    const pnpmWorkspace = fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'));
    if (fs.existsSync(manifest)) {
      let pkg: JsonObject;
      try {
        pkg = parseJsonObject(fs.readFileSync(manifest, 'utf8'));
      } catch {
        return false;
      }
      if (pnpmWorkspace || Object.hasOwn(pkg, 'workspaces')) {
        return hasJestScript(pkg, dir, member);
      }
      if (!member) {
        if (hasJestScript(pkg, dir)) {
          return true;
        }
        const config = isObjectValue(pkg.jest) ? manifest : jestConfigFile(dir);
        if (!config) {
          return false;
        }
        const usesVitest =
          isObjectValue(pkg.scripts) &&
          Object.values(pkg.scripts).some(
            (script) =>
              typeof script === 'string' && /(?:^|[\s;&|])vp\s+test(?:$|[\s;&|])/.test(script),
          );
        member = { dir, config, usesVitest };
      }
    }
    const parent = path.dirname(dir);
    if (pnpmWorkspace || parent === dir) {
      return false;
    }
    dir = parent;
  }
}

function hasJestScript(pkg: JsonObject, dir: string, member?: JestMember): boolean {
  return (
    isObjectValue(pkg.scripts) &&
    Object.values(pkg.scripts).some(
      (script) =>
        typeof script === 'string' &&
        script.split(/[;&|]/).some((command) => runsJest(command, pkg, dir, member)),
    )
  );
}

// Only inspect literals. A config that needs evaluation must not run inside lint.
function readJestConfig(pkg: JsonObject, dir: string): JsonObject | undefined {
  if (isObjectValue(pkg.jest)) {
    return pkg.jest;
  }
  const file = jestConfigFile(dir);
  if (!file) {
    return undefined;
  }
  try {
    if (file.endsWith('.json')) {
      return parseJsonObject(fs.readFileSync(file, 'utf8'));
    }
    // Load the native extractor only for workspace Jest config files.
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- Generated CommonJS binding.
    const binding: { readLiteralConfig: typeof readLiteralConfig } = createRequire(import.meta.url)(
      '../binding/index.cjs',
    );
    const fields = binding.readLiteralConfig(file, ['projects', 'rootDir']);
    return fields === null ? undefined : parseJsonObject(fields);
  } catch {
    return undefined;
  }
}

function matchesJestProject(member: JestMember, root: string, project: string): boolean {
  const target = path.resolve(
    root,
    project.replace(/^<rootDir>(?=[/\\]|$)/, () => root),
  );
  return path.matchesGlob(member.dir, target) || path.matchesGlob(member.config, target);
}

function runsJest(command: string, pkg: JsonObject, dir: string, member?: JestMember): boolean {
  const tokens = command.trim().replaceAll('--projects=', '--projects ').split(/\s+/);
  let index = tokens.findIndex(
    (token) => !/^(?:env|cross-env|\w+=.*|npm|pnpm|yarn|npx|bunx|exec|--)$/.test(token),
  );
  if (tokens[index] === 'vp' && tokens[index + 1] === 'exec') {
    index += tokens[index + 2] === '--' ? 3 : 2;
  }
  const executable = tokens[index];
  const jest =
    executable === 'node'
      ? tokens.some((token) => /(?:^|\/)jest\/bin\/jest(?:\.js)?$/.test(token))
      : executable === 'jest' || executable?.endsWith('/.bin/jest') === true;
  if (!jest || !member) {
    return jest;
  }
  // Command-line projects take precedence over the workspace config.
  if (tokens.includes('--projects')) {
    let projects = false;
    for (const token of tokens) {
      if (token.startsWith('-')) {
        projects = token === '--projects';
      } else if (
        projects &&
        matchesJestProject(member, dir, token.replaceAll(/^['"]|['"]$/g, ''))
      ) {
        return true;
      }
    }
    return false;
  }
  const config = readJestConfig(pkg, dir);
  // A dynamic selector may still run a configured member. Only diagnose its
  // leftover Jest types when the member has a Vitest script of its own.
  if (!Array.isArray(config?.projects)) {
    return !member.usesVitest;
  }
  const root = typeof config.rootDir === 'string' ? path.resolve(dir, config.rootDir) : dir;
  return config.projects.some((project) => {
    const target = isObjectValue(project) ? project.rootDir : project;
    return typeof target === 'string'
      ? matchesJestProject(member, root, target)
      : !member.usesVitest;
  });
}

// Migration keeps a bundled browser package that the package declares at
// runtime, including optional declarations, so its imports stay upstream too.
function declaresAtRuntime(pkg: JsonObject, name: string): boolean {
  return [pkg.dependencies, pkg.optionalDependencies, pkg.peerDependencies].some(
    (dependencies) => isObjectValue(dependencies) && dependencies[name] !== undefined,
  );
}

function nearestPackageKeepsVitestBrowser(filename: string): boolean {
  return nearestPackageMatches(filename, vitestBrowserKeeperPackageCache, (pkg) =>
    declaresAtRuntime(pkg, VITEST_BROWSER_PACKAGE),
  );
}

function nearestPackageKeepsVitestBrowserPreview(filename: string): boolean {
  return nearestPackageMatches(filename, vitestBrowserPreviewKeeperPackageCache, (pkg) =>
    declaresAtRuntime(pkg, VITEST_BROWSER_PREVIEW_PACKAGE),
  );
}

// Match the migrator's published-plugin exemption. Development-only APIs do not
// exempt a package; optional declarations are consumer runtime dependencies.
function nearestPackageOwnsOxlintApi(filename: string): boolean {
  return nearestPackageMatches(filename, oxlintOwnerPackageCache, (pkg) =>
    [pkg.dependencies, pkg.optionalDependencies, pkg.peerDependencies].some(
      (dependencies) =>
        isObjectValue(dependencies) &&
        (dependencies[OXLINT_PACKAGE] !== undefined ||
          dependencies[OXLINT_PLUGINS_PACKAGE] !== undefined),
    ),
  );
}

function reportSpecifier(
  context: Context,
  literal: ESTree.StringLiteral,
  replacement: string,
): void {
  context.report({
    node: literal,
    messageId: 'preferVitePlusImports',
    data: {
      from: literal.value,
      to: replacement,
    },
    fix(fixer) {
      return fixer.replaceText(literal, quoteSpecifier(literal, replacement));
    },
  });
}

function isOxlintApiSpecifier(specifier: string): boolean {
  return specifier === OXLINT_PLUGINS_PACKAGE || specifier === OXLINT_PLUGINS_DEV_SUBPATH;
}

interface ImportRewriteOptions {
  preserveUpstreamVitest: boolean;
  fileIsViteConfig: boolean;
  ownsOxlintApi: boolean;
  keepsVite: boolean;
  keepsVitest: boolean;
  keepsVitestBrowser: boolean;
  keepsVitestBrowserPreview: boolean;
}

function maybeReportLiteral(
  context: Context,
  literal: ESTree.Expression | ESTree.TSModuleDeclaration['id'] | null | undefined,
  {
    preserveUpstreamVitest,
    fileIsViteConfig,
    ownsOxlintApi,
    keepsVite,
    keepsVitest,
    keepsVitestBrowser,
    keepsVitestBrowserPreview,
  }: ImportRewriteOptions,
): void {
  if (!literal || literal.type !== 'Literal' || typeof literal.value !== 'string') {
    return;
  }
  if (preserveUpstreamVitest && isUpstreamVitestSpecifier(literal.value)) {
    return;
  }
  if (keepsVite && isViteSpecifier(literal.value)) {
    return;
  }
  if (keepsVitest && isVitestFamilySpecifier(literal.value)) {
    return;
  }
  if (keepsVitestBrowser && LIVE_VITEST_BROWSER_ENTRIES.has(literal.value)) {
    return;
  }
  if (keepsVitestBrowserPreview && literal.value === VITEST_BROWSER_PREVIEW_PACKAGE) {
    return;
  }
  // Issue #2004: keep `vite`/`vite/*` imports outside config entry files.
  if (!fileIsViteConfig && isViteSpecifier(literal.value)) {
    return;
  }

  const replacement = rewriteVitePlusImportSpecifier(literal.value);
  if (!replacement) {
    return;
  }
  if (ownsOxlintApi && isOxlintApiSpecifier(literal.value)) {
    return;
  }

  reportSpecifier(context, literal, replacement);
}

// Bare `oxlint` needs named-binding checks beyond maybeReportLiteral's mapping.
function reportLegacyOxlintPluginApiExport(
  context: Context,
  node: ESTree.ExportNamedDeclaration,
  ownsOxlintApi: boolean,
): void {
  const literal = node.source;
  if (!literal || literal.value !== OXLINT_PACKAGE || ownsOxlintApi) {
    return;
  }
  if (node.specifiers.length === 0) {
    return;
  }
  const allPluginApi = node.specifiers.every(
    (specifier) => !OXLINT_CONFIG_SURFACE_EXPORTS.has(moduleBindingName(specifier.local)),
  );
  if (!allPluginApi) {
    return;
  }
  reportSpecifier(context, literal, VITE_PLUS_LINT_PLUGINS);
}

function reportLegacyOxlintPluginApiImport(
  context: Context,
  node: ESTree.ImportDeclaration,
  ownsOxlintApi: boolean,
): void {
  const literal = node.source;
  if (literal.value !== OXLINT_PACKAGE || ownsOxlintApi || !importsOxlintPluginApi(node)) {
    return;
  }
  reportSpecifier(context, literal, VITE_PLUS_LINT_PLUGINS);
}

export const preferVitePlusImportsRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description: 'Prefer vite-plus module specifiers over vite and vitest packages.',
      recommended: true,
      url: 'https://github.com/voidzero-dev/vite-plus/issues/1301',
    },
    fixable: 'code',
    messages: {
      preferVitePlusImports: "Use '{{to}}' instead of '{{from}}' in Vite+ projects.",
    },
  },
  createOnce(context: Context) {
    const options: ImportRewriteOptions = {
      preserveUpstreamVitest: false,
      fileIsViteConfig: false,
      ownsOxlintApi: false,
      keepsVite: false,
      keepsVitest: false,
      keepsVitestBrowser: false,
      keepsVitestBrowserPreview: false,
    };
    return {
      Program() {
        options.preserveUpstreamVitest = nearestPackageUsesNuxtTestUtils(context.filename);
        options.fileIsViteConfig = isViteConfigFile(context.filename);
        options.ownsOxlintApi = nearestPackageOwnsOxlintApi(context.filename);
        options.keepsVite = nearestPackageKeepsVite(context.filename);
        options.keepsVitest = nearestPackageKeepsVitest(context.filename);
        options.keepsVitestBrowser = nearestPackageKeepsVitestBrowser(context.filename);
        options.keepsVitestBrowserPreview = nearestPackageKeepsVitestBrowserPreview(
          context.filename,
        );
      },
      ImportDeclaration(node) {
        maybeReportLiteral(context, node.source, options);
        reportLegacyOxlintPluginApiImport(context, node, options.ownsOxlintApi);
      },
      ExportAllDeclaration(node) {
        maybeReportLiteral(context, node.source, options);
      },
      ExportNamedDeclaration(node) {
        maybeReportLiteral(context, node.source, options);
        reportLegacyOxlintPluginApiExport(context, node, options.ownsOxlintApi);
      },
      ImportExpression(node) {
        maybeReportLiteral(context, node.source, options);
      },
      TSImportType(node) {
        maybeReportLiteral(context, node.source, options);
      },
      TSExternalModuleReference(node) {
        // Keep import-equals declarations unchanged, matching the migrator's
        // treatment of require calls.
        if (
          node.expression.type === 'Literal' &&
          typeof node.expression.value === 'string' &&
          isOxlintApiSpecifier(node.expression.value)
        ) {
          return;
        }
        maybeReportLiteral(context, node.expression, options);
      },
      TSModuleDeclaration(node) {
        if (node.global) {
          return;
        }
        const id = node.id;
        if (
          id?.type === 'Literal' &&
          typeof id.value === 'string' &&
          (isVitestFamilyDeclareModuleSpecifier(id.value) ||
            isOxlintFamilyDeclareModuleSpecifier(id.value))
        ) {
          return;
        }
        maybeReportLiteral(context, id, options);
      },
    };
  },
});

const VITEST_MATCHER_MODULES = new Set(['vitest', 'vite-plus/test']);
const VITEST_MATCHER_INTERFACES = new Set(['Assertion', 'Matchers']);
const JEST_MATCHER_INTERFACES = new Set(['Matchers', 'CustomMatchers', 'AsymmetricMatchers']);

function enclosingModule(
  node: ESTree.TSInterfaceDeclaration,
): ESTree.TSModuleDeclaration | ESTree.TSGlobalDeclaration | undefined {
  let current: ESTree.Node | null = node.parent;
  while (current) {
    if (current.type === 'TSModuleDeclaration') {
      return current;
    }
    current = current.parent;
  }
  return undefined;
}

function bareTypeReference(type: ESTree.TSType, name: string): boolean {
  return (
    type.type === 'TSTypeReference' &&
    type.typeName.type === 'Identifier' &&
    type.typeName.name === name &&
    type.typeArguments === null
  );
}

// An async matcher returns a promise even on a plain expect(value), where R is void.
function isPromiseOfVoid(type: ESTree.TSType): boolean {
  return (
    type.type === 'TSTypeReference' &&
    type.typeName.type === 'Identifier' &&
    type.typeName.name === 'Promise' &&
    type.typeArguments?.params.length === 1 &&
    type.typeArguments.params[0]?.type === 'TSVoidKeyword'
  );
}

function matcherReturnType(
  signature: ESTree.TSInterfaceDeclaration['body']['body'][number],
): ESTree.TSType | undefined {
  if (signature.type === 'TSMethodSignature' && signature.kind === 'method') {
    return signature.returnType?.typeAnnotation;
  }
  if (signature.type === 'TSPropertySignature') {
    const annotation = signature.typeAnnotation?.typeAnnotation;
    if (annotation?.type === 'TSFunctionType') {
      return annotation.returnType.typeAnnotation;
    }
  }
  return undefined;
}

function checkVitestMatcherInterface(context: Context, node: ESTree.TSInterfaceDeclaration): void {
  const parameters = node.typeParameters?.params ?? [];
  const [first, second] = parameters;
  // Both Vitest 5 parameters have defaults. An augmentation can omit trailing
  // parameters, but the old Assertion<T> still names only the received type.
  const legacyReceived = parameters.length === 1 && first?.name.name === 'T';
  if (legacyReceived || parameters.length > 2) {
    context.report({ node: node.id, messageId: 'legacyVitestMatcher' });
  }
  const resultName = legacyReceived ? undefined : first?.name.name;
  const receivedName = legacyReceived ? first.name.name : second?.name.name;
  for (const heritage of node.extends) {
    const argument = heritage.typeArguments?.params[0];
    if (
      heritage.expression.type === 'Identifier' &&
      heritage.expression.name === 'CustomMatchers' &&
      heritage.typeArguments?.params.length === 1 &&
      argument &&
      receivedName &&
      bareTypeReference(argument, receivedName)
    ) {
      context.report({ node: heritage, messageId: 'customMatchersBinding' });
    }
  }
  for (const signature of node.body.body) {
    const returnType = matcherReturnType(signature);
    if (
      returnType &&
      !isPromiseOfVoid(returnType) &&
      (!resultName || !bareTypeReference(returnType, resultName))
    ) {
      context.report({ node: returnType, messageId: 'matcherReturn' });
    }
  }
}

export const vitestMatcherTypesRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description: 'Keep custom matcher declarations on Vitest 5 matcher result types.',
      recommended: true,
      url: 'https://viteplus.dev/guide/migrate-jest#custom-matchers-and-testing-library-jest-dom',
    },
    messages: {
      jestMatcher:
        "Jest matcher types do not augment Vitest. Declare this matcher on Matchers<R, T> in declare module 'vite-plus/test'. Return R for sync matchers or Promise<void> for async matchers. See docs/guide/migrate-jest.md.",
      legacyVitestMatcher:
        'Vitest 5 uses the matcher result R first and the received type T second. Use Matchers<R> for sync matchers or Matchers<R, T> when you need the received type. See docs/guide/migrate-jest.md.',
      customMatchersBinding:
        'CustomMatchers<T> binds the received type as the matcher result. Declare matchers on Matchers<R, T> and return R for sync matchers or Promise<void> for async matchers. See docs/guide/migrate-jest.md.',
      matcherReturn:
        'Return the first type parameter for synchronous matchers or Promise<void> for async matchers. The second parameter is the received type. See docs/guide/migrate-jest.md.',
    },
  },
  createOnce(context: Context) {
    let ownsCompatibilityTypes = false;
    let usesJest: boolean | undefined;
    return {
      Program() {
        usesJest = undefined;
        ownsCompatibilityTypes =
          path.relative(context.cwd, context.filename).split(path.sep)[0] === 'node_modules' ||
          nearestPackageKeepsVitest(context.filename);
      },
      TSInterfaceDeclaration(node) {
        if (ownsCompatibilityTypes) {
          return;
        }
        const module = enclosingModule(node);
        const id = module?.id;
        if (id?.type === 'Identifier' && id.name === 'jest') {
          if (
            JEST_MATCHER_INTERFACES.has(node.id.name) &&
            !(usesJest ??= packageRunsJest(context.filename))
          ) {
            context.report({ node: node.id, messageId: 'jestMatcher' });
          }
          return;
        }
        if (
          id?.type === 'Literal' &&
          typeof id.value === 'string' &&
          VITEST_MATCHER_MODULES.has(id.value) &&
          VITEST_MATCHER_INTERFACES.has(node.id.name)
        ) {
          checkVitestMatcherInterface(context, node);
        }
      },
    };
  },
});

const plugin = definePlugin({
  meta: {
    name: VITE_PLUS_OXLINT_PLUGIN_NAME,
  },
  rules: {
    [PREFER_VITE_PLUS_IMPORTS_RULE_NAME]: preferVitePlusImportsRule,
    [VITEST_MATCHER_TYPES_RULE_NAME]: vitestMatcherTypesRule,
  },
});

export default plugin;
export { rewriteVitePlusImportSpecifier };

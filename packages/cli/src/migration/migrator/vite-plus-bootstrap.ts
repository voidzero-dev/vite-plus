import fs from 'node:fs';
import path from 'node:path';

import { readLiteralConfig } from '../../../binding/index.js';
import type { WorkspaceInfo, WorkspacePackage } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import type { CatalogDependencyResolver } from '../../utils/catalog.ts';
import {
  VITEST_VERSION,
  VITE_PLUS_NAME,
  VITE_PLUS_OVERRIDE_PACKAGES,
  VITE_PLUS_VERSION,
  isForceOverrideMode,
} from '../../utils/constants.ts';
import { isObjectValue, parseJsonObject } from '../../utils/json-value.ts';
import type { JsonObject } from '../../utils/json.ts';
import { editJsonFile, readJsonFile } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import type { NpmWorkspaces } from '../../utils/workspace.ts';
import { findPackageJsonFilesFromPatterns } from '../../utils/workspace.ts';
import type { YamlDocument } from '../../utils/yaml.ts';
import { editYamlFile, readYamlFile } from '../../utils/yaml.ts';
import { detectConfigs } from '../detector.ts';
import type { PackageSourceScanCache, PnpmPeerDependencyRuleKeys } from '../migrator.ts';
import {
  alignVitestEcosystemPackages,
  checkIgnoresSettings,
  ensurePnpmVitestVitePeer,
  applyBuildAllowanceToPackageJsonPnpm,
  applyYarnWorkspaceHoistingFix,
  collectFormatterUsage,
  collectProviderSourceModes,
  collectVitestEcosystemInstallDependencyNames,
  createCatalogDependencyResolver,
  createPackageSourceScanCache,
  ensurePackageJsonOverrides,
  ensurePnpmWorkspacePackages,
  findYarnWorkspaceHoisting,
  getAlignedVitestEcosystemDependencySpec,
  getCatalogDependencySpec,
  getWorkspaceProjectPaths,
  isAlignableVitestEcosystemPackage,
  isLegacyWrapperSpec,
  isProtocolPinnedSpec,
  managedOverridePackages,
  mergeManagedPnpmPeerDependencyRules,
  peerDependencyRulesHaveStaleEntry,
  keepVitePress1Vite,
  migratePnpmSettingsToWorkspaceYaml,
  normalizeVitestPeerCatalogSpec,
  oxlintConfigLayers,
  pnpmPackageJsonSettingsPending,
  pnpmSupportsWorkspaceSettings,
  supportsCatalog,
  bunSupportsCatalog,
  projectUsesVitestDirectly,
  pruneLegacyWrapperAliases,
  quoteArgument,
  readPnpmWorkspaceCatalogDependencyResolver,
  readPnpmWorkspaceOverrides,
  readPnpmWorkspacePeerDependencyRules,
  removeManagedVitestEntry,
  rewriteBunCatalog,
  rewritePnpmWorkspaceYaml,
  rewriteReleaseAgeExclusions,
  rewriteYarnrcYml,
  setDirectViteEdge,
  pnpmPeerDependencyRuleKeys,
  takePnpmWorkspaceSettings,
  trackPeerDependencyRuleRemoval,
  vitestEcosystemCatalogReferencesPending,
  workspaceUsesVitestDirectly,
  workspaceUsesWebdriverio,
  workspaceUsesWebdriverioProvider,
  yarnrcSatisfiesVitePlus,
  yarnSupportsPreapprovedPackages,
  scriptsNeedTsdown,
  findFormatterInCommands,
  usesPrettier,
} from '../migrator.ts';
import type { DependencyVersionChange, MigrationReport } from '../report.ts';
import { addManualStep } from '../report.ts';
import type {
  RetainedImportDependencies,
  ManagedOverrideKeyStyle,
  PnpmPackageJsonSettings,
} from './shared.ts';
import {
  BROWSER_PROVIDER_PEER_DEPS,
  hasProviderPeerDependency,
  resolveProviderPeerSpec,
  OPT_IN_BROWSER_PROVIDERS,
  declaresRuntimeDependency,
  REMOVE_PACKAGES,
  removeBundledDevDependencies,
  VITEST_IS_MANAGED_OVERRIDE,
  managedOverrideKey,
  pinnedPackageManagerVersion,
  pnpmMajor,
  pnpmOverrideKey,
} from './shared.ts';

export type BootstrapPackageJson = {
  scripts?: Record<string, string>;
  workspaces?: NpmWorkspaces;
  overrides?: JsonObject;
  resolutions?: Record<string, string>;
  devDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  pnpm?: PnpmPackageJsonSettings;
  packageManager?: string;
  devEngines?: JsonObject;
};

export type VitePlusBootstrapResult = {
  changed: boolean;
  packageJson: boolean;
  packageManagerConfig: boolean;
  packageManagerField: boolean;
};

function isSemanticVitePlusOverrideSpec(dependencyName: string, spec: string | undefined): boolean {
  if (!spec) {
    return false;
  }
  // A spec still pointing at the deleted `@voidzero-dev/vite-plus-test` wrapper
  // is stale, NOT satisfied: this release ships upstream vitest directly, so the
  // wrapper must be rewritten/pruned to the bundled vitest rather than accepted
  // (otherwise `detectVitePlusBootstrapPending` skips writing the new
  // `vitest: VITEST_VERSION` and the override keeps installing the dead wrapper).
  if (isLegacyWrapperSpec(spec)) {
    return false;
  }
  if (spec === VITE_PLUS_OVERRIDE_PACKAGES[dependencyName]) {
    return true;
  }
  if (dependencyName === '@vitest/browser' && spec === VITEST_VERSION) {
    return true;
  }
  return false;
}

function overrideSpecSatisfiesVitePlus(
  dependencyName: string,
  spec: unknown,
  catalogDependencyResolver?: CatalogDependencyResolver,
): boolean {
  if (typeof spec !== 'string') {
    return false;
  }
  if (isSemanticVitePlusOverrideSpec(dependencyName, spec)) {
    return true;
  }
  if (!spec.startsWith('catalog:')) {
    return false;
  }
  return isSemanticVitePlusOverrideSpec(
    dependencyName,
    catalogDependencyResolver?.(spec, dependencyName),
  );
}

export function overridesSatisfyVitePlus(
  overrides: JsonObject | undefined,
  usesVitest: boolean,
  catalogDependencyResolver?: CatalogDependencyResolver,
  keyStyle: ManagedOverrideKeyStyle = 'bare',
  usesWebdriverioProvider = false,
): boolean {
  const managed = managedOverridePackages(usesVitest, usesWebdriverioProvider);
  // Common case: a lingering managed `vitest` override is not satisfied. It
  // must be removed, so the bootstrap stays pending until then. Both key
  // spellings count. A pnpm sink migrated before #2309 still holds the bare
  // one. See `managedOverrideKey`.
  if (
    !usesVitest &&
    VITEST_IS_MANAGED_OVERRIDE &&
    (typeof overrides?.vitest === 'string' ||
      (keyStyle === 'pnpm-ranged' && typeof overrides?.[pnpmOverrideKey('vitest')] === 'string'))
  ) {
    return false;
  }
  // A pnpm sink can hold BOTH spellings, for example after a hand edit or a
  // partial repair. The leftover bare key still matches `catalog:` importer
  // specs. Report unsatisfied, so the rewrite runs and deletes the bare key
  // even when the ranged key is already correct.
  if (
    keyStyle === 'pnpm-ranged' &&
    Object.keys(managed).some((dependencyName) => typeof overrides?.[dependencyName] === 'string')
  ) {
    return false;
  }
  return Object.keys(managed).every((dependencyName) =>
    overrideSpecSatisfiesVitePlus(
      dependencyName,
      overrides?.[managedOverrideKey(dependencyName, keyStyle)],
      catalogDependencyResolver,
    ),
  );
}

function vitePlusDependencyNeedsConcreteVersion(pkg: BootstrapPackageJson): boolean {
  const dependencyGroups = [pkg.devDependencies, pkg.dependencies, pkg.optionalDependencies];
  return dependencyGroups.some(
    (dependencies) => dependencies?.[VITE_PLUS_NAME]?.startsWith('catalog:') ?? false,
  );
}

function catalogVitePlusDependencyPending(
  pkg: BootstrapPackageJson,
  catalogDependencyResolver: CatalogDependencyResolver | undefined,
): boolean {
  const dependencyGroups = [pkg.devDependencies, pkg.dependencies, pkg.optionalDependencies];
  return dependencyGroups.some((dependencies) => {
    const spec = dependencies?.[VITE_PLUS_NAME];
    if (!spec?.startsWith('catalog:')) {
      return false;
    }
    return catalogDependencyResolver?.(spec, VITE_PLUS_NAME) !== VITE_PLUS_VERSION;
  });
}

function pnpmPeerDependencyRulesSatisfyVitePlus(
  peerDependencyRules:
    | { allowAny?: Array<string>; allowedVersions?: Record<string, string> }
    | undefined,
  { managed, stale }: PnpmPeerDependencyRuleKeys,
): boolean {
  // A stale `vite` or `vitest` rule is NOT satisfied.
  if (peerDependencyRulesHaveStaleEntry(peerDependencyRules, stale)) {
    return false;
  }
  const allowAny = new Set(peerDependencyRules?.allowAny ?? []);
  const allowedVersions = peerDependencyRules?.allowedVersions ?? {};
  return managed.every((key) => allowAny.has(key) && allowedVersions[key] === '*');
}

function npmVitePlusManagedDependenciesPending(
  pkg: BootstrapPackageJson,
  usesVitest: boolean,
): boolean {
  const dependencyGroups = [pkg.devDependencies, pkg.dependencies, pkg.optionalDependencies];
  // Common case: a lingering managed `vitest` install dep is pending removal.
  if (
    !usesVitest &&
    VITEST_IS_MANAGED_OVERRIDE &&
    dependencyGroups.some((dependencies) => dependencies?.vitest !== undefined)
  ) {
    return true;
  }
  return Object.keys(managedOverridePackages(usesVitest)).some((dependencyName) =>
    dependencyGroups.some(
      (dependencies) =>
        dependencies?.[dependencyName] !== undefined &&
        !overrideSpecSatisfiesVitePlus(dependencyName, dependencies[dependencyName]),
    ),
  );
}

function forceOverrideUsesExoticPnpmSpec(): boolean {
  if (!isForceOverrideMode()) {
    return false;
  }
  return [VITE_PLUS_VERSION, ...Object.values(VITE_PLUS_OVERRIDE_PACKAGES)].some((spec) =>
    /^(?:file|https?):/.test(spec),
  );
}

function pnpmWorkspaceExoticSubdepsSettingSatisfied(projectPath: string): boolean {
  if (!forceOverrideUsesExoticPnpmSpec()) {
    return true;
  }
  const pnpmWorkspaceYamlPath = path.join(projectPath, 'pnpm-workspace.yaml');
  if (!fs.existsSync(pnpmWorkspaceYamlPath)) {
    return false;
  }
  const doc = readYamlFile(pnpmWorkspaceYamlPath);
  return doc?.blockExoticSubdeps === false;
}

export function ensurePnpmExoticSubdepsSetting(doc: YamlDocument): boolean {
  if (!forceOverrideUsesExoticPnpmSpec() || doc.get('blockExoticSubdeps') === false) {
    return false;
  }
  doc.set('blockExoticSubdeps', false);
  return true;
}

export function ensurePnpmWorkspaceExoticSubdepsSetting(projectPath: string): boolean {
  if (!forceOverrideUsesExoticPnpmSpec()) {
    return false;
  }
  const pnpmWorkspaceYamlPath = path.join(projectPath, 'pnpm-workspace.yaml');
  if (!fs.existsSync(pnpmWorkspaceYamlPath)) {
    fs.writeFileSync(pnpmWorkspaceYamlPath, '');
  }
  let changed = false;
  editYamlFile(pnpmWorkspaceYamlPath, (doc) => {
    changed = ensurePnpmExoticSubdepsSetting(doc);
  });
  return changed;
}

interface BootstrapPackageOptions {
  packageManager: PackageManager;
  packageManagerVersion?: string;
  supportCatalog: boolean;
  ensureVitePlus: boolean;
  catalogDependencyResolver?: CatalogDependencyResolver;
  catalogAdditions: ReadonlySet<string>;
  retainedImportDependencies?: RetainedImportDependencies;
  sourceScans?: PackageSourceScanCache;
}

/**
 * Reconcile the install dependencies in one package during an existing-Vite+
 * bootstrap. Package-manager overrides are intentionally handled separately at
 * the workspace root; this function owns only dependency fields so it can also
 * be applied to every workspace package.
 */
function reconcileVitePlusBootstrapPackage(
  projectPath: string,
  pkg: BootstrapPackageJson,
  {
    packageManager,
    packageManagerVersion,
    supportCatalog,
    ensureVitePlus,
    catalogDependencyResolver,
    catalogAdditions,
    retainedImportDependencies,
    sourceScans,
  }: BootstrapPackageOptions,
): boolean {
  const before = JSON.stringify(pkg);
  const usesVitest =
    retainedImportDependencies?.vitest.has(projectPath) ||
    projectUsesVitestDirectly(projectPath, pkg, undefined, true, sourceScans);
  const canonicalVitePlusSpec = supportCatalog
    ? (catalogDependencyResolver?.preferredCatalogSpec ?? 'catalog:')
    : VITE_PLUS_VERSION;
  ensureVitePlusDependencySpecs(pkg, canonicalVitePlusSpec, ensureVitePlus);

  const installGroups = [pkg.devDependencies, pkg.dependencies, pkg.optionalDependencies];
  const dependencyGroups = [...installGroups, pkg.peerDependencies];

  // Remove every dependency alias to the deleted wrapper before deciding
  // whether this package needs a direct upstream vitest peer provider.
  for (const dependencies of dependencyGroups) {
    pruneLegacyWrapperAliases(dependencies);
  }

  // Normalize direct Vite install entries as well as the shared override. Keep
  // named catalog references intact; plain/behind aliases move to the active
  // default catalog or the current core alias.
  for (const dependencies of installGroups) {
    if (dependencies?.vite !== undefined) {
      dependencies.vite = getCatalogDependencySpec(
        dependencies.vite,
        VITE_PLUS_OVERRIDE_PACKAGES.vite,
        supportCatalog,
        { preferredCatalogSpec: catalogDependencyResolver?.preferredCatalogSpec },
      );
    }
  }

  alignVitestEcosystemPackages(pkg, packageManager, supportCatalog, catalogDependencyResolver);
  normalizeVitestPeerCatalogSpec(pkg.peerDependencies, catalogDependencyResolver);

  const providerSourceModes = collectProviderSourceModes(projectPath, sourceScans);
  let usesAnyOptInProvider = false;
  for (const provider of OPT_IN_BROWSER_PROVIDERS) {
    const usesProvider =
      providerSourceModes[provider] ||
      dependencyGroups.some((dependencies) => dependencies?.[provider] !== undefined);
    if (!usesProvider) {
      continue;
    }
    usesAnyOptInProvider = true;
    const installGroupEntry = [
      { dependencyField: 'devDependencies' as const, dependencies: pkg.devDependencies },
      { dependencyField: 'dependencies' as const, dependencies: pkg.dependencies },
      {
        dependencyField: 'optionalDependencies' as const,
        dependencies: pkg.optionalDependencies,
      },
    ].find(({ dependencies }) => dependencies?.[provider] !== undefined);
    if (installGroupEntry?.dependencies) {
      if (VITEST_IS_MANAGED_OVERRIDE) {
        // When the workspace catalog is gaining this provider (another package
        // uses it source-only), reference the catalog entry — excluding standalone
        // bun, which has no catalog — instead of pinning a concrete version that
        // would leave the entry unused. Otherwise align it normally. See #2005.
        installGroupEntry.dependencies[provider] = getAlignedVitestEcosystemDependencySpec(
          installGroupEntry.dependencies[provider],
          provider,
          installGroupEntry.dependencyField,
          packageManager,
          catalogAdditions.has(provider)
            ? supportCatalog && packageManager !== PackageManager.bun
            : supportCatalog,
          catalogDependencyResolver,
        );
      }
    } else {
      pkg.devDependencies ??= {};
      pkg.devDependencies[provider] = getCatalogDependencySpec(
        undefined,
        VITEST_VERSION,
        supportCatalog && packageManager !== PackageManager.bun,
        { preferredCatalogSpec: catalogDependencyResolver?.preferredCatalogSpec },
      );
    }
    const frameworkPeer = BROWSER_PROVIDER_PEER_DEPS[provider];
    if (!hasProviderPeerDependency(pkg, frameworkPeer)) {
      pkg.devDependencies ??= {};
      pkg.devDependencies[frameworkPeer] = resolveProviderPeerSpec(
        frameworkPeer,
        supportCatalog,
        catalogDependencyResolver,
      );
    }
  }

  // Match the fresh migration and catalog cleanup. A preserved import still
  // needs its declared dependency in this package.
  removeBundledDevDependencies(
    pkg,
    retainedImportDependencies?.bundled.get(projectPath),
    scriptsNeedTsdown(pkg) || (ensureVitePlus && catalogAdditions.has('tsdown')),
  );

  if (usesAnyOptInProvider && packageManager === PackageManager.npm) {
    const viteAlreadyDirect = installGroups.some(
      (dependencies) => dependencies?.vite !== undefined,
    );
    if (!viteAlreadyDirect) {
      // npm has no catalog (supportCatalog=false), so the shared helper resolves
      // the direct edge to the concrete core alias, placed in sorted order.
      setDirectViteEdge(pkg, supportCatalog, catalogDependencyResolver);
    }
  }

  if (packageManager === PackageManager.bun) {
    // Bun resolves vitest's `vite ^6 || ^7 || ^8` peer before applying the
    // override that redirects `vite` to vite-plus-core, and aborts with
    // "vite@... failed to resolve" unless `vite` is a direct dependency. Mirror
    // the full-migration path (rewriteStandaloneProject) so the idempotent
    // bootstrap path also produces an installable bun project. Only the PRESENCE
    // of a direct `vite` edge matters for #8406: a `catalog:` reference satisfies
    // it just as well as a concrete alias because catalog refs resolve during the
    // dependency-graph build (unlike overrides). The shared helper gives
    // catalog-capable bun a `catalog:` edge (matching the catalog/override sinks)
    // and the concrete core alias otherwise. Verified on bun 1.3.11.
    // See https://github.com/oven-sh/bun/issues/8406.
    //
    // Only the vitest peer drags `vite` in, so gate the injection to packages that
    // actually pull vitest — a direct `vite-plus` (bundles vitest), a direct/used
    // vitest, or an opt-in browser provider (a vitest peer) — mirroring the
    // pnpm/npm branches. Injecting `vite` into every workspace package would dirty
    // unrelated workspaces that don't depend on the vitest family.
    const needsDirectVite =
      hasDirectVitePlusInstallEntry(pkg) || usesVitest || usesAnyOptInProvider;
    const viteAlreadyDirect = installGroups.some(
      (dependencies) => dependencies?.vite !== undefined,
    );
    if (needsDirectVite && !viteAlreadyDirect) {
      setDirectViteEdge(pkg, supportCatalog, catalogDependencyResolver);
    }
  }

  if (usesVitest) {
    // A direct @vitest/*/integration dependency with a required vitest peer
    // cannot use the copy nested under its sibling `vite-plus` dependency under
    // Yarn PnP or strict pnpm. Provide the peer from this package and keep it on
    // the same exact version as the Vite+ runner.
    const existingGroup = installGroups.find((dependencies) => dependencies?.vitest !== undefined);
    if (existingGroup) {
      if (VITEST_IS_MANAGED_OVERRIDE) {
        existingGroup.vitest = getCatalogDependencySpec(
          existingGroup.vitest,
          VITEST_VERSION,
          supportCatalog,
          { preferredCatalogSpec: catalogDependencyResolver?.preferredCatalogSpec },
        );
      }
    } else {
      pkg.devDependencies ??= {};
      pkg.devDependencies.vitest = getCatalogDependencySpec(
        undefined,
        VITEST_VERSION,
        supportCatalog,
        { preferredCatalogSpec: catalogDependencyResolver?.preferredCatalogSpec },
      );
    }
  } else {
    // Bare vitest is not itself a usage signal: older migrations injected it
    // into every project. Remove that stale install pin when no remaining peer,
    // source import, or browser-mode signal needs it.
    for (const dependencies of installGroups) {
      removeManagedVitestEntry(dependencies);
    }
  }

  ensurePnpmVitestVitePeer(
    pkg,
    packageManager,
    packageManagerVersion,
    supportCatalog,
    catalogDependencyResolver,
  );
  return before !== JSON.stringify(pkg);
}

export function bootstrapProjectPaths(
  rootDir: string,
  packages: Array<WorkspacePackage> | undefined,
): Array<string> {
  return getWorkspaceProjectPaths({ rootDir, packages });
}

/**
 * Catalog entries needed for retained imports, newly installed providers, and
 * bundled packages that a package declares at runtime.
 */
export function collectCatalogAdditions(
  rootDir: string,
  packages?: Array<WorkspacePackage>,
  retainedBundledPackages?: RetainedImportDependencies['bundled'],
  sourceScans?: PackageSourceScanCache,
): Set<string> {
  const names = new Set<string>();
  for (const packagePath of bootstrapProjectPaths(rootDir, packages)) {
    for (const name of retainedBundledPackages?.get(packagePath) ?? []) {
      names.add(name);
    }
    const packageJsonPath = path.join(packagePath, 'package.json');
    if (!fs.existsSync(packageJsonPath)) {
      continue;
    }
    const pkg = readJsonFile(packageJsonPath) as BootstrapPackageJson;
    // Migration keeps these declarations, and a `catalog:` reference among them still needs its entry.
    for (const name of REMOVE_PACKAGES) {
      if (declaresRuntimeDependency(pkg, name) || (name === 'tsdown' && scriptsNeedTsdown(pkg))) {
        names.add(name);
      }
    }
    const sourceModes = collectProviderSourceModes(packagePath, sourceScans);
    const installGroups = [pkg.devDependencies, pkg.dependencies, pkg.optionalDependencies];
    for (const provider of OPT_IN_BROWSER_PROVIDERS) {
      const needsProvider = sourceModes[provider] || pkg.peerDependencies?.[provider] !== undefined;
      const installed = installGroups.some(
        (dependencies) => dependencies?.[provider] !== undefined,
      );
      if (needsProvider && !installed) {
        names.add(provider);
      }
    }
  }
  return names;
}

// Test a predicate against every bootstrap project package.json (root +
// workspace packages), short-circuiting on the first match. Missing manifests
// are skipped. Shared scaffold for the workspace-wide catalog pending checks: a
// pnpm workspace is only satisfied once EVERY package's catalog reference
// resolves to the target version, not just the root manifest's.
function someBootstrapProjectPackageJson(
  rootDir: string,
  packages: Array<WorkspacePackage> | undefined,
  predicate: (pkg: BootstrapPackageJson) => boolean,
): boolean {
  return bootstrapProjectPaths(rootDir, packages).some((packagePath) => {
    const packageJsonPath = path.join(packagePath, 'package.json');
    if (!fs.existsSync(packageJsonPath)) {
      return false;
    }
    return predicate(readJsonFile(packageJsonPath));
  });
}

function workspaceVitestEcosystemCatalogReferencesPending(
  rootDir: string,
  packages: Array<WorkspacePackage> | undefined,
  catalogDependencyResolver?: CatalogDependencyResolver,
): boolean {
  return someBootstrapProjectPackageJson(rootDir, packages, (pkg) =>
    vitestEcosystemCatalogReferencesPending(pkg, catalogDependencyResolver),
  );
}

// A non-root package can pin a different named catalog (e.g. `catalog:legacy`)
// whose entry still points at an old Vite+, so checking the root alone lets a
// stale workspace slip through the "already on Vite+" early exit.
function workspaceCatalogVitePlusDependencyPending(
  rootDir: string,
  packages: Array<WorkspacePackage> | undefined,
  catalogDependencyResolver?: CatalogDependencyResolver,
): boolean {
  return someBootstrapProjectPackageJson(rootDir, packages, (pkg) =>
    catalogVitePlusDependencyPending(pkg, catalogDependencyResolver),
  );
}

// True when an existing Vite+ Yarn monorepo still needs the workspace-hoisting
// opt-out that `ensureVitePlusBootstrap` writes. Mirrors the silent auto-fix in
// `applyYarnWorkspaceHoistingFix`: under `node-modules` + `nmHoistingLimits:
// workspaces`, a non-root workspace that depends on `vite-plus` (which bundles
// vitest) but lacks an explicit `installConfig.hoistingLimits` keeps its own split
// `@vitest/runner` copy unless opted out to `none`. Only the silently-fixable
// layout is reported pending; the warn-only layouts (root `dependencies`, or an
// explicit per-workspace limit) cannot be fixed from package.json, so flagging
// them would make the bootstrap pending forever.
function yarnWorkspaceHoistingOptOutPending(
  rootDir: string,
  packageManager: PackageManager,
  packages: Array<WorkspacePackage> | undefined,
): boolean {
  if (packageManager !== PackageManager.yarn || !packages?.length) {
    return false;
  }
  const hoisting = findYarnWorkspaceHoisting(rootDir);
  if (!hoisting || hoisting.nodeLinker !== 'node-modules' || hoisting.limit !== 'workspaces') {
    return false;
  }
  return packages.some((workspacePackage) => {
    const packagePath = path.join(rootDir, workspacePackage.path);
    if (path.resolve(packagePath) === hoisting.rootDir) {
      return false;
    }
    const childPackageJsonPath = path.join(packagePath, 'package.json');
    if (!fs.existsSync(childPackageJsonPath)) {
      return false;
    }
    const childPkg = readJsonFile(childPackageJsonPath) as BootstrapPackageJson & {
      installConfig?: { hoistingLimits?: string };
    };
    return (
      hasDirectVitePlusInstallEntry(childPkg) &&
      childPkg.installConfig?.hoistingLimits === undefined
    );
  });
}

/** The version of a package manager that must be downloaded before it can report one. */
export const UNKNOWN_PACKAGE_MANAGER_VERSION = 'unknown';

export function detectVitePlusBootstrapPending(
  projectPath: string,
  packageManager: PackageManager | undefined,
  packages?: Array<WorkspacePackage>,
  packageManagerVersion?: string,
  retainedImportDependencies?: RetainedImportDependencies,
): boolean {
  // This check writes no file, so one scan per package supplies every source
  // signal, also for a second version.
  const sourceScans = createPackageSourceScanCache();
  const pending = (version: string | undefined) =>
    bootstrapPendingForVersion(
      projectPath,
      packageManager,
      packages,
      version,
      retainedImportDependencies,
      sourceScans,
    );
  if (packageManagerVersion === UNKNOWN_PACKAGE_MANAGER_VERSION) {
    // The settings must work in an old release and in the latest one. For Yarn, the
    // settings of an old release work in each one.
    return pending('0.0.0') || (packageManager !== PackageManager.yarn && pending('latest'));
  }
  if (!pending(packageManagerVersion)) {
    return false;
  }
  // `yarnPath` can select an older Yarn than `default`. The settings for a Yarn
  // before catalogs work in every release, so keep them.
  const canBeOlderYarn =
    packageManager === PackageManager.yarn && packageManagerVersion === 'default';
  return !canBeOlderYarn || pending('4.9.0');
}

function bootstrapPendingForVersion(
  projectPath: string,
  packageManager: PackageManager | undefined,
  packages: Array<WorkspacePackage> | undefined,
  packageManagerVersion: string | undefined,
  retainedImportDependencies: RetainedImportDependencies | undefined,
  sourceScans: PackageSourceScanCache,
): boolean {
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return false;
  }
  const pkg = readJsonFile(packageJsonPath) as BootstrapPackageJson;

  // vite-plus counts as installed when it's a direct dependency/devDependency,
  // so a project that declares it in `dependencies` isn't reported as pending a
  // (duplicate) devDependencies entry.
  if (!hasDirectVitePlusInstallEntry(pkg)) {
    return true;
  }

  if (packageManager === undefined) {
    return true;
  }

  const detectedPackageManagerVersion = packageManagerVersion ?? pinnedPackageManagerVersion(pkg);
  // A lockfile-only project deliberately has no exact package-manager pin.
  // Detection reports that source as `default`, and migration resolves the
  // current release before writing package-manager-specific configuration.
  // Model those current capabilities here as well so a completed migration
  // converges without introducing a new exact requirement solely for the
  // bootstrap fast path.
  const resolvedPackageManagerVersion = detectedPackageManagerVersion || 'latest';
  const usePnpmWorkspaceYaml =
    packageManager === PackageManager.pnpm &&
    pnpmSupportsWorkspaceSettings(resolvedPackageManagerVersion);
  if (usePnpmWorkspaceYaml && pnpmPackageJsonSettingsPending(pkg)) {
    return true;
  }
  const supportCatalog =
    !VITE_PLUS_VERSION.startsWith('file:') &&
    supportsCatalog(
      packageManager,
      resolvedPackageManagerVersion,
      packageManager === PackageManager.bun &&
        bunSupportsCatalog(pkg, resolvedPackageManagerVersion),
    );
  const catalogDependencyResolver = createCatalogDependencyResolver(
    projectPath,
    packageManager,
    resolvedPackageManagerVersion,
  );
  if (
    workspaceVitestEcosystemCatalogReferencesPending(
      projectPath,
      packages,
      catalogDependencyResolver,
    )
  ) {
    return true;
  }
  // Match the actual reconcile so an already-installed provider whose catalog
  // entry the migration will add is reported pending (its spec must become
  // `catalog:`). See #2005.
  const catalogAdditions = collectCatalogAdditions(
    projectPath,
    packages,
    retainedImportDependencies?.bundled,
    sourceScans,
  );
  for (const [index, packagePath] of bootstrapProjectPaths(projectPath, packages).entries()) {
    const childPackageJsonPath = path.join(packagePath, 'package.json');
    if (!fs.existsSync(childPackageJsonPath)) {
      continue;
    }
    const childPkg = readJsonFile(childPackageJsonPath) as BootstrapPackageJson;
    const candidate = structuredClone(childPkg);
    if (
      reconcileVitePlusBootstrapPackage(packagePath, candidate, {
        packageManager,
        packageManagerVersion: detectedPackageManagerVersion,
        supportCatalog,
        ensureVitePlus: index === 0,
        catalogDependencyResolver,
        catalogAdditions,
        retainedImportDependencies,
        sourceScans,
      })
    ) {
      return true;
    }
  }

  // Shared override/catalog sinks must keep vitest managed when any package in
  // the workspace needs it. The direct dependency itself is localized above.
  const usesVitest = workspaceUsesVitestDirectly(
    projectPath,
    packages,
    true,
    retainedImportDependencies?.vitest,
    sourceScans,
  );
  const usesWebdriverio = workspaceUsesWebdriverioProvider(projectPath, packages, sourceScans);

  if (
    rewriteReleaseAgeExclusions(projectPath, packageManager, {
      dryRun: true,
      pnpmVersion: detectedPackageManagerVersion,
    }) ||
    keepVitePress1Vite(projectPath, packageManager, resolvedPackageManagerVersion, packages, {
      dryRun: true,
    })
  ) {
    return true;
  }
  if (packageManager === PackageManager.yarn) {
    return (
      !overridesSatisfyVitePlus(pkg.resolutions, usesVitest, undefined, 'bare', usesWebdriverio) ||
      !yarnrcSatisfiesVitePlus(
        projectPath,
        usesVitest,
        supportCatalog,
        yarnSupportsPreapprovedPackages(resolvedPackageManagerVersion),
      ) ||
      yarnWorkspaceHoistingOptOutPending(projectPath, packageManager, packages)
    );
  }
  if (packageManager === PackageManager.npm) {
    return (
      vitePlusDependencyNeedsConcreteVersion(pkg) ||
      ensurePackageJsonOverrides(
        pkg.overrides,
        managedOverridePackages(usesVitest, usesWebdriverio),
      ).changed ||
      npmVitePlusManagedDependenciesPending(pkg, usesVitest)
    );
  }
  if (packageManager === PackageManager.bun) {
    if (
      supportCatalog &&
      workspaceCatalogVitePlusDependencyPending(projectPath, packages, catalogDependencyResolver)
    ) {
      return true;
    }
    // Only a Bun workspace can satisfy an override through its catalog.
    const bunCatalogResolver = supportCatalog ? catalogDependencyResolver : undefined;
    return ensurePackageJsonOverrides(
      pkg.overrides,
      managedOverridePackages(usesVitest, usesWebdriverio),
      (name, current, target) =>
        current && overrideSpecSatisfiesVitePlus(name, current, bunCatalogResolver)
          ? current
          : target,
    ).changed;
  }
  if (packageManager === PackageManager.pnpm) {
    if (!pnpmWorkspaceExoticSubdepsSettingSatisfied(projectPath)) {
      return true;
    }
    if (!usePnpmWorkspaceYaml) {
      // pnpm 9.5–10.6.1: settings stay in package.json but catalogs resolve,
      // and the reconcile deliberately keeps `catalog:` toolchain specs and
      // overrides. Judge them through the workspace catalog instead of
      // flagging every `catalog:` spec, or a fully migrated project would
      // never converge to the "already using Vite+" fast exit.
      if (supportCatalog) {
        return (
          catalogVitePlusDependencyPending(pkg, catalogDependencyResolver) ||
          !overridesSatisfyVitePlus(
            pkg.pnpm?.overrides,
            usesVitest,
            catalogDependencyResolver,
            'pnpm-ranged',
            usesWebdriverio,
          ) ||
          !pnpmPeerDependencyRulesSatisfyVitePlus(
            pkg.pnpm?.peerDependencyRules,
            pnpmPeerDependencyRuleKeys(detectedPackageManagerVersion),
          )
        );
      }
      return (
        vitePlusDependencyNeedsConcreteVersion(pkg) ||
        !overridesSatisfyVitePlus(
          pkg.pnpm?.overrides,
          usesVitest,
          undefined,
          'pnpm-ranged',
          usesWebdriverio,
        ) ||
        !pnpmPeerDependencyRulesSatisfyVitePlus(
          pkg.pnpm?.peerDependencyRules,
          pnpmPeerDependencyRuleKeys(detectedPackageManagerVersion),
        )
      );
    }
    const resolver = readPnpmWorkspaceCatalogDependencyResolver(projectPath);
    return (
      workspaceCatalogVitePlusDependencyPending(projectPath, packages, resolver) ||
      !overridesSatisfyVitePlus(
        readPnpmWorkspaceOverrides(projectPath),
        usesVitest,
        resolver,
        'pnpm-ranged',
        usesWebdriverio,
      ) ||
      !pnpmPeerDependencyRulesSatisfyVitePlus(
        readPnpmWorkspacePeerDependencyRules(projectPath),
        pnpmPeerDependencyRuleKeys(detectedPackageManagerVersion),
      )
    );
  }

  return false;
}

// vite-plus counts as already installed when it lives directly in
// `dependencies` OR `devDependencies`. `optionalDependencies` is deliberately
// excluded: an optional-only entry may be skipped at install time, so the
// package should still receive a guaranteed `devDependencies` entry.
export function hasDirectVitePlusInstallEntry(pkg: {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}): boolean {
  return (
    pkg.dependencies?.[VITE_PLUS_NAME] !== undefined ||
    pkg.devDependencies?.[VITE_PLUS_NAME] !== undefined
  );
}

// `collectToolchainVersionChanges` mirrors this pinning rule (the `vitePlusChanges`
// predicate) to decide whether the summary shows a vite-plus version row; keep the
// two in sync.
function ensureVitePlusDependencySpecs(
  pkg: BootstrapPackageJson,
  version: string,
  ensurePresent = true,
): boolean {
  let changed = false;
  // Re-pin a pre-existing vite-plus spec to the migrating toolchain target so
  // the lockfile moves off an old resolution (e.g. `^0.1.24`). Mirrors the
  // full-migration rule at `shouldNormalizeExistingVitePlus`/`canonicalVitePlusSpec`:
  // only vanilla version ranges are rewritten; deliberate protocol pins
  // (workspace:, link:, file:, npm:, github:, git, http) are preserved.
  const dependencyGroups = [pkg.devDependencies, pkg.dependencies, pkg.optionalDependencies];
  for (const dependencies of dependencyGroups) {
    if (dependencies === undefined) {
      continue;
    }
    const spec = dependencies[VITE_PLUS_NAME];
    if (spec === undefined || spec === version) {
      continue;
    }
    // Catalog writers update every existing managed entry in place. Keep a
    // package's deliberate named/default reference instead of collapsing all
    // packages onto the workspace's preferred catalog, including preview
    // force-override runs.
    if (version.startsWith('catalog:') && spec.startsWith('catalog:')) {
      continue;
    }
    // Concrete target (e.g. `latest`): also rewrite an existing `catalog:`
    // pin onto the concrete version — `isProtocolPinnedSpec` matches
    // `catalog:`, so handle it explicitly before the generic plain-range case.
    if (!version.startsWith('catalog:') && spec.startsWith('catalog:')) {
      dependencies[VITE_PLUS_NAME] = version;
      changed = true;
      continue;
    }
    // Plain (non-protocol-pinned) range like `^0.1.24` → rewrite to the target
    // (`catalog:` for catalog-supporting projects, otherwise the concrete
    // version). Already-`catalog:` / other protocol pins are left untouched,
    // except in force-override mode where ecosystem/preview validation must
    // replace every prior target with the requested artifact.
    if (isForceOverrideMode() || !isProtocolPinnedSpec(spec)) {
      dependencies[VITE_PLUS_NAME] = version;
      changed = true;
    }
  }
  if (hasDirectVitePlusInstallEntry(pkg) || !ensurePresent) {
    return changed;
  }
  pkg.devDependencies = {
    ...pkg.devDependencies,
    [VITE_PLUS_NAME]: version,
  };
  return true;
}

// Raw file contents, or undefined if the file does not exist. Used for
// byte-level before/after change detection on pnpm-workspace.yaml / .yarnrc.yml.
function readTextFileIfExists(filePath: string): string | undefined {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : undefined;
}

function ensureOverrideEntries(
  overrides: Record<string, string> | undefined,
  usesVitest: boolean,
  catalogDependencyResolver?: CatalogDependencyResolver,
  keyStyle: ManagedOverrideKeyStyle = 'bare',
  usesWebdriverioProvider = false,
) {
  const next = { ...overrides };
  let changed = false;
  // Common case: drop a lingering managed `vitest` override.
  if (!usesVitest && removeManagedVitestEntry(next, keyStyle)) {
    changed = true;
  }
  for (const [dependencyName, overrideSpec] of Object.entries(
    managedOverridePackages(usesVitest, usesWebdriverioProvider),
  )) {
    const overrideKey = managedOverrideKey(dependencyName, keyStyle);
    // Move a pre-#2309 bare key's value to the range-qualified key, so the
    // user's own `catalog:<name>` choice survives. Then delete the bare key.
    // Two keys for one package would restore the match that clobbers
    // `catalog:` importers.
    if (overrideKey !== dependencyName && next[dependencyName] !== undefined) {
      next[overrideKey] ??= next[dependencyName];
      delete next[dependencyName];
      changed = true;
    }
    if (
      !overrideSpecSatisfiesVitePlus(dependencyName, next[overrideKey], catalogDependencyResolver)
    ) {
      next[overrideKey] = overrideSpec;
      changed = true;
    }
  }
  return { overrides: next, changed };
}

function ensurePnpmPeerDependencyRules(
  pkg: BootstrapPackageJson,
  peerRuleKeys: PnpmPeerDependencyRuleKeys,
): boolean {
  pkg.pnpm ??= {};
  const peerDependencyRules = mergeManagedPnpmPeerDependencyRules(
    pkg.pnpm.peerDependencyRules,
    peerRuleKeys,
  );
  const changed =
    JSON.stringify(pkg.pnpm.peerDependencyRules ?? {}) !==
    JSON.stringify(peerDependencyRules ?? {});
  if (peerDependencyRules) {
    pkg.pnpm.peerDependencyRules = peerDependencyRules;
  } else {
    delete pkg.pnpm.peerDependencyRules;
  }
  return changed;
}

export function ensureVitePlusBootstrap(
  workspaceInfo: WorkspaceInfo,
  report?: MigrationReport,
  retainedImportDependencies?: RetainedImportDependencies,
): VitePlusBootstrapResult {
  const projectPath = workspaceInfo.rootDir;
  const packageJsonPath = path.join(projectPath, 'package.json');
  const result: VitePlusBootstrapResult = {
    changed: false,
    packageJson: false,
    packageManagerConfig: false,
    packageManagerField: false,
  };
  if (!fs.existsSync(packageJsonPath)) {
    return result;
  }
  const reportPeerDependencyRuleRemoval = trackPeerDependencyRuleRemoval(
    projectPath,
    workspaceInfo.packageManager,
    report,
    workspaceInfo.downloadPackageManager.version,
  );

  // This function writes only package.json files and package-manager config.
  // The source scan reads neither, so one scan per package supplies every
  // source signal below.
  const sourceScans = createPackageSourceScanCache();
  // Shared override/catalog sinks are workspace-wide, so keep vitest managed
  // when any package needs it. Each package's direct vitest dependency is
  // reconciled independently below.
  const usesVitest = workspaceUsesVitestDirectly(
    projectPath,
    workspaceInfo.packages,
    true,
    retainedImportDependencies?.vitest,
    sourceScans,
  );
  const usesWebdriverio = workspaceUsesWebdriverioProvider(
    projectPath,
    workspaceInfo.packages,
    sourceScans,
  );
  const pnpmMajorVersion = pnpmMajor(workspaceInfo.downloadPackageManager.version);
  const shouldAllowBrowserBuilds = workspaceUsesWebdriverio(
    projectPath,
    workspaceInfo.packages,
    sourceScans,
  );
  const usePnpmWorkspaceYaml =
    workspaceInfo.packageManager === PackageManager.pnpm &&
    pnpmSupportsWorkspaceSettings(workspaceInfo.downloadPackageManager.version);
  // Catalogs only resolve inside a bun WORKSPACE (a root package.json with a
  // `workspaces` field, even an empty one). Gate both the catalog edges (`supportCatalog`) and
  // the `rewriteBunCatalog` sink below on this so a standalone bun project keeps
  // concrete specs and writes no catalog field — otherwise `bun install` aborts
  // with "vite@catalog: failed to resolve".
  const isBunWorkspace =
    workspaceInfo.packageManager === PackageManager.bun &&
    bunSupportsCatalog(readJsonFile(packageJsonPath), workspaceInfo.downloadPackageManager.version);
  const supportCatalog =
    !VITE_PLUS_VERSION.startsWith('file:') &&
    supportsCatalog(
      workspaceInfo.packageManager,
      workspaceInfo.downloadPackageManager.version,
      isBunWorkspace,
    );
  const catalogDependencyResolver = createCatalogDependencyResolver(
    projectPath,
    workspaceInfo.packageManager,
    workspaceInfo.downloadPackageManager.version,
  );
  const ecosystemCatalogReferencesPending = workspaceVitestEcosystemCatalogReferencesPending(
    projectPath,
    workspaceInfo.packages,
    catalogDependencyResolver,
  );
  const vitestEcosystemPackages = collectVitestEcosystemInstallDependencyNames(
    projectPath,
    workspaceInfo.packages,
  );
  const catalogAdditions = collectCatalogAdditions(
    projectPath,
    workspaceInfo.packages,
    retainedImportDependencies?.bundled,
    sourceScans,
  );
  let movedPnpmSettings: JsonObject | undefined;

  const pnpmWorkspaceYamlPath = path.join(projectPath, 'pnpm-workspace.yaml');
  // Below pnpm 10.6.2 the pnpm settings (overrides) stay in package.json, so the
  // `usePnpmWorkspaceYaml` block below skips the pnpm-workspace.yaml rewrite. But
  // catalogs work from 9.5.0, so rewrite the catalog NOW — before the package.json
  // overrides are reconciled — so a `catalog:` override resolves to the fresh
  // toolchain value (not the stale vite-plus-test wrapper) and stays `catalog:`,
  // and the catalog itself is rewritten off the wrappers. Catalog only
  // (`writeWorkspaceSettings: false`). A missing pnpm-workspace.yaml is created:
  // `canonicalVitePlusSpec` is already `catalog:` whenever `supportCatalog`, so
  // skipping the write would leave the reconciled specs pointing at a catalog
  // that does not exist and the post-migration install unresolvable (mirrors
  // the standalone fresh-migration path).
  // The snapshot doubles as the change baseline for the `else` branch below.
  let pnpmWorkspaceCatalogBefore: string | undefined;
  if (workspaceInfo.packageManager === PackageManager.pnpm && !usePnpmWorkspaceYaml) {
    pnpmWorkspaceCatalogBefore = readTextFileIfExists(pnpmWorkspaceYamlPath);
    if (supportCatalog) {
      rewritePnpmWorkspaceYaml(
        projectPath,
        pnpmMajorVersion,
        shouldAllowBrowserBuilds,
        usesVitest,
        vitestEcosystemPackages,
        false,
        catalogAdditions,
        usesWebdriverio,
        workspaceInfo.downloadPackageManager.version,
      );
    }
  }

  const bootstrapOptions = {
    packageManager: workspaceInfo.packageManager,
    packageManagerVersion: workspaceInfo.downloadPackageManager.version,
    supportCatalog,
    catalogDependencyResolver,
    catalogAdditions,
    retainedImportDependencies,
    sourceScans,
  };
  editJsonFile<BootstrapPackageJson>(packageJsonPath, (pkg) => {
    let packageJsonChanged = reconcileVitePlusBootstrapPackage(projectPath, pkg, {
      ...bootstrapOptions,
      ensureVitePlus: true,
    });

    if (workspaceInfo.packageManager === PackageManager.yarn) {
      const ensured = ensureOverrideEntries(
        pkg.resolutions,
        usesVitest,
        undefined,
        'bare',
        usesWebdriverio,
      );
      if (ensured.changed) {
        pkg.resolutions = ensured.overrides;
        packageJsonChanged = true;
      }
    } else if (
      workspaceInfo.packageManager === PackageManager.npm ||
      (workspaceInfo.packageManager === PackageManager.bun && !isBunWorkspace)
    ) {
      const ensured = ensurePackageJsonOverrides(
        pkg.overrides,
        managedOverridePackages(usesVitest, usesWebdriverio),
      );
      if (ensured.changed) {
        pkg.overrides = ensured.overrides;
        packageJsonChanged = true;
      }
    } else if (workspaceInfo.packageManager === PackageManager.pnpm && !usePnpmWorkspaceYaml) {
      pkg.pnpm ??= {};
      // Below pnpm 10.6.2 the settings stay here, but catalogs (>= 9.5.0) still
      // work: keep `catalog:` overrides referencing the workspace catalog
      // (rewritten below) instead of inlining them, mirroring the bun branch.
      const ensured = ensureOverrideEntries(
        pkg.pnpm.overrides,
        usesVitest,
        supportCatalog ? readPnpmWorkspaceCatalogDependencyResolver(projectPath) : undefined,
        'pnpm-ranged',
        usesWebdriverio,
      );
      if (ensured.changed) {
        pkg.pnpm.overrides = ensured.overrides;
        packageJsonChanged = true;
      }
      packageJsonChanged =
        ensurePnpmPeerDependencyRules(
          pkg,
          pnpmPeerDependencyRuleKeys(workspaceInfo.downloadPackageManager.version),
        ) || packageJsonChanged;
      if (pnpmMajorVersion !== undefined && pkg.pnpm) {
        const beforePnpm = JSON.stringify(pkg.pnpm);
        applyBuildAllowanceToPackageJsonPnpm(pkg.pnpm, pnpmMajorVersion, shouldAllowBrowserBuilds);
        packageJsonChanged = beforePnpm !== JSON.stringify(pkg.pnpm) || packageJsonChanged;
      }
    } else if (workspaceInfo.packageManager === PackageManager.pnpm) {
      const hadPnpmField = pkg.pnpm !== undefined;
      movedPnpmSettings = takePnpmWorkspaceSettings(pkg);
      packageJsonChanged =
        movedPnpmSettings !== undefined ||
        (hadPnpmField && pkg.pnpm === undefined) ||
        packageJsonChanged;
    }

    result.packageJson = packageJsonChanged;
    return pkg;
  });

  // Existing Vite+ monorepos take this bootstrap path instead of the full
  // migration, so reconcile every workspace manifest as well as the root.
  //
  // Yarn `nmHoistingLimits` isolation (resolved from the root `.yarnrc.yml`
  // chain) splits the bundled vitest family per workspace. Mirror the full
  // migration (`rewriteMonorepoProject`) and opt each vite-plus workspace out so
  // its vitest dedupes to the single shared root copy, or warn when the split
  // cannot be fixed from package.json. The root itself never needs an opt-out (its
  // deps already hoist to the top), so `applyYarnWorkspaceHoistingFix` is gated on
  // a non-root workspace that depends on vite-plus.
  const yarnHoisting =
    workspaceInfo.packageManager === PackageManager.yarn
      ? findYarnWorkspaceHoisting(projectPath)
      : undefined;
  // The root comes first, also when the workspace lists it.
  for (const packagePath of bootstrapProjectPaths(projectPath, workspaceInfo.packages).slice(1)) {
    const childPackageJsonPath = path.join(packagePath, 'package.json');
    if (!fs.existsSync(childPackageJsonPath)) {
      continue;
    }
    let childChanged = false;
    editJsonFile<BootstrapPackageJson & { installConfig?: { hoistingLimits?: string } }>(
      childPackageJsonPath,
      (pkg) => {
        const before = JSON.stringify(pkg);
        reconcileVitePlusBootstrapPackage(packagePath, pkg, {
          ...bootstrapOptions,
          ensureVitePlus: false,
        });
        if (
          yarnHoisting &&
          path.resolve(packagePath) !== yarnHoisting.rootDir &&
          hasDirectVitePlusInstallEntry(pkg)
        ) {
          applyYarnWorkspaceHoistingFix(
            pkg,
            yarnHoisting.limit,
            yarnHoisting.nodeLinker,
            path.relative(yarnHoisting.rootDir, packagePath) || packagePath,
            report,
          );
        }
        childChanged = before !== JSON.stringify(pkg);
        return childChanged ? pkg : undefined;
      },
    );
    result.packageJson = result.packageJson || childChanged;
  }

  if (workspaceInfo.packageManager === PackageManager.pnpm) {
    if (usePnpmWorkspaceYaml) {
      const before = readTextFileIfExists(pnpmWorkspaceYamlPath);
      migratePnpmSettingsToWorkspaceYaml(projectPath, movedPnpmSettings);
      const catalogDependencyResolver = readPnpmWorkspaceCatalogDependencyResolver(projectPath);
      if (
        movedPnpmSettings !== undefined ||
        result.packageJson ||
        ecosystemCatalogReferencesPending ||
        !pnpmWorkspaceExoticSubdepsSettingSatisfied(projectPath) ||
        workspaceCatalogVitePlusDependencyPending(
          projectPath,
          workspaceInfo.packages,
          catalogDependencyResolver,
        ) ||
        !overridesSatisfyVitePlus(
          readPnpmWorkspaceOverrides(projectPath),
          usesVitest,
          catalogDependencyResolver,
          'pnpm-ranged',
          usesWebdriverio,
        ) ||
        !pnpmPeerDependencyRulesSatisfyVitePlus(
          readPnpmWorkspacePeerDependencyRules(projectPath),
          pnpmPeerDependencyRuleKeys(workspaceInfo.downloadPackageManager.version),
        )
      ) {
        rewritePnpmWorkspaceYaml(
          projectPath,
          pnpmMajorVersion,
          shouldAllowBrowserBuilds,
          usesVitest,
          vitestEcosystemPackages,
          true,
          catalogAdditions,
          usesWebdriverio,
          workspaceInfo.downloadPackageManager.version,
        );
      }
      if (fs.existsSync(pnpmWorkspaceYamlPath)) {
        ensurePnpmWorkspacePackages(projectPath, workspaceInfo.workspacePatterns);
      }
      const after = readTextFileIfExists(pnpmWorkspaceYamlPath);
      result.packageManagerConfig = before !== after;
    } else {
      // The catalog was already rewritten before the reconcile (above). Only the
      // exotic-subdeps setting and packages field remain; track the net change
      // against the pre-rewrite snapshot.
      const exoticChanged = ensurePnpmWorkspaceExoticSubdepsSetting(projectPath);
      if (fs.existsSync(pnpmWorkspaceYamlPath)) {
        ensurePnpmWorkspacePackages(projectPath, workspaceInfo.workspacePatterns);
      }
      const after = readTextFileIfExists(pnpmWorkspaceYamlPath);
      result.packageManagerConfig = exoticChanged || pnpmWorkspaceCatalogBefore !== after;
    }
  } else if (workspaceInfo.packageManager === PackageManager.yarn) {
    const yarnrcYmlPath = path.join(projectPath, '.yarnrc.yml');
    const before = readTextFileIfExists(yarnrcYmlPath);
    rewriteYarnrcYml(
      projectPath,
      usesVitest,
      vitestEcosystemPackages,
      catalogAdditions,
      supportCatalog,
      yarnSupportsPreapprovedPackages(workspaceInfo.downloadPackageManager.version),
    );
    const after = fs.readFileSync(yarnrcYmlPath, 'utf8');
    result.packageManagerConfig = before !== after;
  } else if (isBunWorkspace) {
    const before = fs.readFileSync(packageJsonPath, 'utf8');
    rewriteBunCatalog(
      projectPath,
      usesVitest,
      vitestEcosystemPackages,
      usesWebdriverio,
      workspaceInfo.downloadPackageManager.version,
      catalogAdditions,
    );
    const after = fs.readFileSync(packageJsonPath, 'utf8');
    result.packageJson = result.packageJson || before !== after;
  }
  if (
    rewriteReleaseAgeExclusions(projectPath, workspaceInfo.packageManager, {
      report,
      npm: workspaceInfo.downloadPackageManager.binPaths?.npm,
      pnpmVersion: workspaceInfo.downloadPackageManager.version,
    })
  ) {
    result.packageManagerConfig = true;
  }
  if (
    keepVitePress1Vite(
      projectPath,
      workspaceInfo.packageManager,
      workspaceInfo.downloadPackageManager.version,
      workspaceInfo.packages,
      { report },
    )
  ) {
    result.packageManagerConfig = true;
  }

  result.changed = result.packageJson || result.packageManagerConfig;
  if (result.changed && report) {
    report.packageManagerBootstrapConfigured = true;
  }
  reportPeerDependencyRuleRemoval();
  return result;
}

type RawVitePackageJson = {
  name?: string;
  version?: string;
  bundledVersions?: { vite?: string };
};

function declaredRootSpec(pkg: BootstrapPackageJson, dependencyName: string): string | undefined {
  return pkg.dependencies?.[dependencyName] ?? pkg.devDependencies?.[dependencyName];
}

/**
 * Reduce a plain spec to a concrete-ish version string for display: a
 * `npm:@scope/name@<range>` alias (e.g. the legacy `@voidzero-dev/vite-plus-test`
 * vitest wrapper) keeps only its trailing range, then a single leading `^`/`~`/
 * `>=` operator is stripped. Any remaining range text is kept as-is.
 */
function concretizeRange(spec: string): string {
  let value = spec;
  if (value.startsWith('npm:')) {
    const versionAt = value.lastIndexOf('@');
    if (versionAt > 'npm:'.length) {
      value = value.slice(versionAt + 1);
    }
  }
  return value.replace(/^(?:\^|~|>=)\s*/, '');
}

/**
 * Resolve a pre-migration root dependency spec to a concrete version string for
 * display. A `catalog:`/`catalog:<name>` reference resolves through the project
 * catalog (then concretized, since a named catalog may itself hold an alias).
 */
function resolveDisplayFromSpec(
  spec: string,
  dependencyName: string,
  catalogDependencyResolver: CatalogDependencyResolver | undefined,
): string | undefined {
  if (spec.startsWith('catalog:')) {
    const resolved = catalogDependencyResolver?.(spec, dependencyName);
    return resolved === undefined ? undefined : concretizeRange(resolved);
  }
  return concretizeRange(spec);
}

/**
 * Read the RAW upstream Vite version installed under the project's own
 * `node_modules/vite`, best-effort. This is a deliberate project-local read (not
 * an ancestor-walking resolve) so a parent directory's vite cannot leak in as
 * the project's "from". When that copy is the `@voidzero-dev/vite-plus-core`
 * alias (the Vite+ bundle), the raw Vite version lives in its
 * `bundledVersions.vite`; otherwise it is a real upstream vite and `version` is
 * the raw value. Returns undefined when the file is missing (e.g. a cleared
 * install or Yarn PnP) or yields nothing.
 */
function readInstalledRawViteVersion(projectPath: string): string | undefined {
  const vitePackageJsonPath = path.join(projectPath, 'node_modules', 'vite', 'package.json');
  if (!fs.existsSync(vitePackageJsonPath)) {
    return undefined;
  }
  let pkgJson: RawVitePackageJson;
  try {
    pkgJson = readJsonFile(vitePackageJsonPath);
  } catch {
    return undefined;
  }
  if (pkgJson.name === '@voidzero-dev/vite-plus-core') {
    return pkgJson.bundledVersions?.vite;
  }
  return pkgJson.version;
}

/**
 * Capture the toolchain dependency version changes an existing-Vite+ upgrade
 * will apply, for the migrate summary table. Call this BEFORE the bootstrap
 * reconcile mutates the manifest so the `from` values still reflect the
 * pre-migration root package.json.
 *
 * `to` targets: `vite-plus` -> VITE_PLUS_VERSION, `vitest` and every declared
 * `@vitest/*` -> VITEST_VERSION, `vite` -> the RAW bundled upstream Vite version
 * (NOT the `@voidzero-dev/vite-plus-core` alias). An entry is included only when
 * `to` is defined and the version actually changes (or the package is freshly
 * added, i.e. `from` is undefined).
 */
export async function collectToolchainVersionChanges(
  projectPath: string,
  hasProtectedVitestImports = false,
): Promise<Array<DependencyVersionChange>> {
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return [];
  }
  const pkg = readJsonFile(packageJsonPath) as BootstrapPackageJson;

  // The bundled raw Vite version is imported from `./versions.js` (dist root):
  // the tsdown `fix-versions-path` plugin rewrites this specifier and
  // versions.spec.ts guards that it resolves. Mirror migrator/eslint.ts EXACTLY.
  const { versions } = await import('../versions.js');
  const rawViteVersion = versions.vite;

  const catalogDependencyResolver =
    readPnpmWorkspaceCatalogDependencyResolver(projectPath) ??
    createCatalogDependencyResolver(projectPath, PackageManager.yarn) ??
    createCatalogDependencyResolver(projectPath, PackageManager.bun);

  const fromFor = (dependencyName: string): string | undefined => {
    const spec = declaredRootSpec(pkg, dependencyName);
    if (spec === undefined) {
      return undefined;
    }
    return resolveDisplayFromSpec(spec, dependencyName, catalogDependencyResolver);
  };

  const changes: Array<DependencyVersionChange> = [];
  const pushChange = (name: string, to: string | undefined, from: string | undefined): void => {
    if (to === undefined || (from !== undefined && from === to)) {
      return;
    }
    changes.push(from === undefined ? { name, to } : { name, from, to });
  };

  // A deliberate NON-catalog protocol pin (file:/link:/workspace:/npm:/git/http)
  // is preserved by ensureVitePlusDependencySpecs, so it is not a version change
  // unless force-override mode rewrites every spec. A catalog ref or plain range
  // is re-pinned to the toolchain target.
  const vitePlusSpec = declaredRootSpec(pkg, VITE_PLUS_NAME);
  const vitePlusChanges =
    vitePlusSpec === undefined ||
    vitePlusSpec.startsWith('catalog:') ||
    isForceOverrideMode() ||
    !isProtocolPinnedSpec(vitePlusSpec);
  if (vitePlusChanges) {
    pushChange(VITE_PLUS_NAME, VITE_PLUS_VERSION, fromFor(VITE_PLUS_NAME));
  }
  pushChange('vite', rawViteVersion, readInstalledRawViteVersion(projectPath));
  // A declared-but-unused bare `vitest` is removed (not bumped) by the reconcile,
  // so only show it when the root actually uses vitest (the same signal the
  // reconcile uses to keep and align it).
  if (
    declaredRootSpec(pkg, 'vitest') !== undefined &&
    (hasProtectedVitestImports || projectUsesVitestDirectly(projectPath, pkg))
  ) {
    pushChange('vitest', VITEST_VERSION, fromFor('vitest'));
  }
  // Only the `@vitest/*` packages the migrator actually aligns to the bundled
  // vitest version belong here. `@vitest/eslint-plugin` and `@vitest/coverage-c8`
  // version independently and are left untouched, so they are not "changes".
  const scopedVitestNames = new Set<string>();
  for (const group of [pkg.dependencies, pkg.devDependencies]) {
    for (const name of Object.keys(group ?? {})) {
      if (isAlignableVitestEcosystemPackage(name)) {
        scopedVitestNames.add(name);
      }
    }
  }
  for (const name of [...scopedVitestNames].toSorted()) {
    pushChange(name, VITEST_VERSION, fromFor(name));
  }

  return changes;
}

type CheckWorkspace = Pick<WorkspaceInfo, 'rootDir' | 'workspacePatterns'> &
  Partial<Pick<WorkspaceInfo, 'packages'>>;

/**
 * The arguments of the `vp` command that applies the new Oxfmt and Oxlint versions to the project,
 * or `undefined` if that command would run no check or ignore settings.
 */
function getCheckFixArgs(
  { rootDir, workspacePatterns, packages }: CheckWorkspace,
  report: MigrationReport,
): string | undefined {
  if (checkIgnoresSettings({ rootDir, packages })) {
    return undefined;
  }
  const { viteConfig } = detectConfigs(rootDir);
  // Without running the config, unreadable settings count as not set.
  const readSettings = (field: 'check' | 'lint'): JsonObject => {
    const json = viteConfig && readLiteralConfig(path.join(rootDir, viteConfig), [field]);
    const settings = json ? parseJsonObject(json)[field] : undefined;
    return isObjectValue(settings) ? settings : {};
  };
  const check = readSettings('check');
  const lintLayers = oxlintConfigLayers(readSettings('lint'));
  const isLintOptionOn = (name: 'typeAware' | 'typeCheck') =>
    lintLayers.findLast((layer) => layer.options?.[name] !== undefined)?.options?.[name] === true;
  // Type checks still run if `check` turns off lint.
  const lints =
    check.lint !== false || (isLintOptionOn('typeAware') && isLintOptionOn('typeCheck'));

  // `packages` lacks the packages without a name, but `vp check` formats them too.
  const packageJsonPaths = findPackageJsonFilesFromPatterns(workspacePatterns, rootDir);
  const usages = [rootDir, ...packageJsonPaths.map((file) => path.dirname(file))].map(
    collectFormatterUsage,
  );
  const hasPrettier = usages.some((usage) => usage.hasPrettier);
  const migrated = report.prettierMigrated;
  // This counts even if `fmt` settings or the default commit hook make `usesPrettier` false. After
  // the conversion, only a command that still writes with Prettier formats the project.
  const runsPrettier = usages.some(
    (usage) => findFormatterInCommands(usage, migrated) === 'prettier',
  );
  const needsPrettier =
    report.prettierConfigKept ||
    (migrated
      ? hasPrettier && runsPrettier
      : runsPrettier || (hasPrettier && usages.some(usesPrettier)));
  if (needsPrettier) {
    return lints ? 'check --fix --no-fmt' : undefined;
  }
  return lints || check.fmt !== false ? 'check --fix' : undefined;
}

/**
 * Suggest `vp check --fix` when the migration updates `vite-plus`, because the new
 * Oxfmt and Oxlint versions can format or lint unchanged files differently.
 *
 * `shellDir` is the directory in which the user would run the command.
 */
export function suggestCheckAfterVitePlusUpdate(
  workspace: CheckWorkspace,
  report: MigrationReport,
  shellDir?: string,
): void {
  if (!report.dependencyUpgrades.some((change) => change.name === VITE_PLUS_NAME)) {
    return;
  }
  const releaseNotes = 'Release notes: https://github.com/voidzero-dev/vite-plus/releases';
  const args = getCheckFixArgs(workspace, report);
  if (!args) {
    addManualStep(report, `Review the formatting and lint changes.\n${releaseNotes}`);
    return;
  }
  // `vp migrate my-app` and `vp -C my-app migrate` leave the shell in the parent directory, where
  // the command would change files outside the project. `./` keeps shells and `vp` from giving a
  // leading `-` or `@` a meaning.
  const dir = displayRelative(workspace.rootDir, shellDir).replace(/^(?=[-@])/, './');
  const quotedDir = quoteArgument(dir);
  let run = `Run \`vp ${args}\``;
  if (quotedDir) {
    run = `Run \`vp -C ${quotedDir} ${args}\``;
  } else if (dir) {
    run = `In ${dir}, run \`vp ${args}\``;
  }
  const issues = args.includes('--no-fmt') ? 'lint issues' : 'formatting or lint issues';
  addManualStep(report, `${run} for new ${issues}.\n${releaseNotes}`);
}

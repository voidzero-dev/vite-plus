import fs from 'node:fs';
import path from 'node:path';

import type { WorkspaceInfo, WorkspacePackage } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import type { CatalogDependencyResolver } from '../../utils/catalog.ts';
import { VITE_PLUS_NAME, VITE_PLUS_VERSION, isForceOverrideMode } from '../../utils/constants.ts';
import type { JsonObject } from '../../utils/json.ts';
import { editJsonFile } from '../../utils/json.ts';
import {
  applyBuildAllowanceToPackageJsonPnpm,
  applyYarnWorkspaceHoistingFix,
  canMigrateConfigKey,
  canSetStagedConfig,
  cleanupDeprecatedTsconfigOptions,
  replaceNode10ModuleResolution,
  collectCatalogAdditions,
  collectOxlintOwnerDirs,
  collectProjectDependencyNames,
  collectRetainedImportDependencies,
  collectProviderSourceModes,
  collectVitestEcosystemInstallDependencyNames,
  connectOxcConfigs,
  createCatalogDependencyResolver,
  createPackageSourceScanCache,
  dropDeadOxlintPluginsDependency,
  dropRemovePackageOverrideKeys,
  ensurePackageJsonOverrides,
  ensurePnpmWorkspaceExoticSubdepsSetting,
  ensurePnpmWorkspacePackages,
  findYarnWorkspaceHoisting,
  dropDefaultTsdownConfigFlags,
  workspacePackagesNeedTsdown,
  getWorkspaceProjectPaths,
  hasDirectVitePlusInstallEntry,
  hasOwnWebdriverioDependency,
  injectFmtDefaults,
  injectLintTypeCheckDefaults,
  ignoreTanStackRouteTrees,
  keepVitePress1Vite,
  managedOverridePackages,
  mergeManagedPnpmOverrides,
  mergeManagedPnpmPeerDependencyRules,
  pnpmPeerDependencyRuleKeys,
  mergeStagedConfigToViteConfig,
  mergeWorkspaceTsdownConfigs,
  mergeViteConfigFiles,
  migratePnpmOverridesToWorkspaceYaml,
  migratePnpmSettingsToWorkspaceYaml,
  migrateTaskCacheConfigInViteConfig,
  pnpmRequiresWorkspacePackages,
  pnpmSupportsWorkspaceSettings,
  prepareOxlintConfigs,
  supportsCatalog,
  projectListsRequiredVitestPeer,
  projectUsesVitestDirectly,
  pruneLegacyWrapperAliases,
  removeLintStagedFromPackageJson,
  cleanUpMergedOxcConfigs,
  removeManagedVitestEntry,
  rewriteAllImports,
  rewriteBunCatalog,
  rewriteLintStagedConfigFile,
  findKeptOxcTools,
  warnSelectedOxcModules,
  warnKeptOxcModules,
  rewriteOxcConfigArgs,
  rewritePackageJson,
  rewritePnpmWorkspaceYaml,
  rewriteReleaseAgeExclusions,
  rewriteRootWorkspacePackageJson,
  rewriteTsconfigTypes,
  rewriteYarnrcYml,
  setDirectViteEdge,
  sourceTreeReferencesRetainedVitestModule,
  takePnpmWorkspaceSettings,
  trackPeerDependencyRuleRemoval,
  usesVitestBrowserMode,
  usesWebdriverioProvider,
  workspaceUsesVitestDirectly,
  workspaceUsesWebdriverio,
  workspaceSupportsCatalog,
  workspaceUsesWebdriverioProvider,
  yarnScriptsNeedVitePlus,
  yarnSupportsPreapprovedPackages,
  wrapLazyPluginsInViteConfig,
  addVitePlusTypes,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import type {
  MergedOxcConfigs,
  PnpmPackageJsonSettings,
  PreparedOxlintConfigs,
  RetainedImportDependencies,
} from './shared.ts';
import { PROVIDER_OVERRIDE_DROP_NAMES, pnpmMajor, updateInstalledPackageCounts } from './shared.ts';

export function rewriteStandaloneProject(
  projectPath: string,
  workspaceInfo: WorkspaceInfo,
  skipStagedMigration?: boolean,
  silent = false,
  report?: MigrationReport,
  importRuleConfig?: string,
): void {
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return;
  }

  // A connected config no longer needs the standalone tool, so this comes before the reads of
  // the source tree below.
  connectOxcConfigs([projectPath], silent, report);
  dropDefaultTsdownConfigFlags([projectPath]);
  skipStagedMigration ||= !canSetStagedConfig(projectPath);
  const packageManager = workspaceInfo.packageManager;
  const reportPeerDependencyRuleRemoval = trackPeerDependencyRuleRemoval(
    projectPath,
    packageManager,
    report,
    workspaceInfo.downloadPackageManager.version,
  );
  const catalogDependencyResolver = createCatalogDependencyResolver(
    projectPath,
    packageManager,
    workspaceInfo.downloadPackageManager.version,
  );
  const vitestEcosystemPackages = collectVitestEcosystemInstallDependencyNames(projectPath);
  // Captured before `rewritePackageJson` strips `oxlint`; the import rewriter
  // reads the manifests afterwards and would no longer see the signal.
  const oxlintOwnerDirs = collectOxlintOwnerDirs(projectPath, workspaceInfo.packages);
  const originalDependencies = collectProjectDependencyNames(projectPath, workspaceInfo.packages);
  // This function and its helpers read the source signals through one shared
  // scan of the source tree. The signals do not depend on package.json, and no
  // scanned source file changes before the last read.
  const sourceScans = createPackageSourceScanCache();
  const providerSourceModes = collectProviderSourceModes(projectPath, sourceScans);
  const usesWebdriverio = workspaceUsesWebdriverioProvider(projectPath, undefined, sourceScans);
  const browserMode = usesVitestBrowserMode(projectPath, sourceScans);
  const retainedImportDependencies = collectRetainedImportDependencies(
    { rootDir: projectPath },
    importRuleConfig,
    report,
    { keepsHooks: skipStagedMigration },
  );
  const keptTools = findKeptOxcTools({ rootDir: projectPath });
  warnSelectedOxcModules([projectPath], report);
  warnKeptOxcModules({ rootDir: projectPath }, report);
  const retainedVitestModule =
    retainedImportDependencies.vitest.has(projectPath) ||
    sourceTreeReferencesRetainedVitestModule(projectPath, sourceScans);
  const catalogAdditions = collectCatalogAdditions(
    projectPath,
    undefined,
    retainedImportDependencies.bundled,
    sourceScans,
  );
  const pnpmMajorVersion = pnpmMajor(workspaceInfo.downloadPackageManager.version);
  let extractedStagedConfig: Record<string, string | Array<string>> | null = null;
  let movedPnpmSettings: JsonObject | undefined;
  let shouldAddPnpmWorkspaceVitePlusOverride = false;
  let shouldAllowBrowserProviderBuilds = false;
  // Whether the project uses vitest directly (a required-peer consumer, an
  // upstream module reference, or browser mode). Computed inside the callback and
  // hoisted so the post-callback pnpm-workspace.yaml writer sees it too.
  let usesVitest = false;
  // Pure function of the pinned pnpm version, so it is computed up front and
  // reused both inside the callback (the bun direct-`vite` edge and pnpm sinks)
  // and by the post-callback pnpm-workspace.yaml writer.
  const usePnpmWorkspaceYaml =
    packageManager === PackageManager.pnpm &&
    pnpmSupportsWorkspaceSettings(workspaceInfo.downloadPackageManager.version);
  // Whether the active toolchain edges use catalog references (`catalog:`) rather
  // than concrete aliases. Bun standalone projects never manage a catalog
  // (`rewriteBunCatalog` runs only on monorepo roots), so this stays false for
  // bun and the direct `vite` edge resolves to the concrete core alias. Yarn
  // catalogs require Yarn >= 4.10.0 (older Yarn cannot resolve `catalog:`), so a
  // project resolving to an older Yarn falls back to concrete specs.
  const supportCatalog = supportsCatalog(
    packageManager,
    workspaceInfo.downloadPackageManager.version,
  );
  editJsonFile<{
    overrides?: JsonObject;
    resolutions?: Record<string, string>;
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    scripts?: Record<string, string>;
    pnpm?: PnpmPackageJsonSettings;
  }>(packageJsonPath, (pkg) => {
    shouldAllowBrowserProviderBuilds =
      hasOwnWebdriverioDependency(pkg) || usesWebdriverioProvider(projectPath, sourceScans);
    const requiredVitestPeer = projectListsRequiredVitestPeer(projectPath, pkg);
    usesVitest =
      retainedVitestModule ||
      projectUsesVitestDirectly(projectPath, pkg, requiredVitestPeer, true, sourceScans);
    const managed = managedOverridePackages(usesVitest, usesWebdriverio);
    // Strip stale `vite-plus-test` wrapper aliases before injecting new overrides
    // so the deleted wrapper doesn't survive migration in any sink.
    pruneLegacyWrapperAliases(pkg.resolutions);
    pruneLegacyWrapperAliases(pkg.overrides);
    pruneLegacyWrapperAliases(pkg.pnpm?.overrides);
    // Remove stale overrides for bundled and official opt-in providers before
    // aligning them with Vitest. Preserve community-provider overrides.
    dropRemovePackageOverrideKeys(pkg.resolutions);
    dropRemovePackageOverrideKeys(pkg.overrides);
    // Common case (no direct vitest): strip a lingering managed `vitest` from
    // the npm/bun `overrides` and yarn `resolutions` sinks so it isn't re-pinned.
    if (!usesVitest) {
      removeManagedVitestEntry(pkg.resolutions);
      removeManagedVitestEntry(pkg.overrides);
    }
    if (packageManager === PackageManager.yarn) {
      pkg.resolutions = {
        ...pkg.resolutions,
        ...managed,
      };
    } else if (packageManager === PackageManager.npm || packageManager === PackageManager.bun) {
      pkg.overrides = ensurePackageJsonOverrides(pkg.overrides, managed).overrides;
      if (packageManager === PackageManager.bun) {
        // Bun walks transitive peer-deps before resolving overrides; vitest
        // 4.1.9 declares peer `vite ^6 || ^7 || ^8` and aborts with
        // "vite@... failed to resolve" if `vite` isn't a direct dep somewhere
        // in the tree, even when the override would redirect it. Mirror the
        // override as a devDep so bun's resolver sees `vite` immediately. A
        // standalone bun project has no catalog (supportCatalog=false), so the
        // shared helper resolves this to the concrete core alias. Verified on
        // bun 1.3.11. See https://github.com/oven-sh/bun/issues/8406.
        setDirectViteEdge(pkg, supportCatalog, catalogDependencyResolver);
      }
    } else if (packageManager === PackageManager.pnpm) {
      if (usePnpmWorkspaceYaml) {
        shouldAddPnpmWorkspaceVitePlusOverride = isForceOverrideMode();
      }
      const overrideKeys = Object.keys(managedOverridePackages(usesVitest));
      if (!usePnpmWorkspaceYaml) {
        // Strip selector-shaped overrides (e.g. `parent>@vitest/browser-playwright`)
        // whose target is a removed package, before re-merging the user's
        // overrides into the new pnpm config.
        dropRemovePackageOverrideKeys(pkg.pnpm?.overrides);
        // Common case: drop a lingering managed `vitest` override before
        // re-merging.
        if (!usesVitest) {
          removeManagedVitestEntry(pkg.pnpm?.overrides, 'pnpm-ranged');
        }
        // Project already has pnpm config in package.json -- keep using it.
        // `mergeManagedPnpmOverrides` writes the range-qualified keys and drops
        // any pre-#2309 bare key. `peerDependencyRules` below keys on plain
        // package names, so it stays bare.
        pkg.pnpm = {
          ...pkg.pnpm,
          overrides: mergeManagedPnpmOverrides(pkg.pnpm?.overrides, managed),
          peerDependencyRules: mergeManagedPnpmPeerDependencyRules(
            pkg.pnpm?.peerDependencyRules,
            pnpmPeerDependencyRuleKeys(workspaceInfo.downloadPackageManager.version),
          ),
        };
      } else {
        movedPnpmSettings = takePnpmWorkspaceSettings(pkg);
      }
      // remove dependency selectors targeting vite (e.g. "vite-plugin-svgr>vite")
      for (const key in pkg.pnpm?.overrides) {
        if (key.includes('>')) {
          const splits = key.split('>');
          if (splits.at(-1)?.trim() === 'vite') {
            delete pkg.pnpm.overrides[key];
          }
        }
      }
      // remove packages from `resolutions` field if they exist
      // https://pnpm.io/9.x/package_json#resolutions
      for (const key of [...overrideKeys, ...PROVIDER_OVERRIDE_DROP_NAMES]) {
        if (pkg.resolutions?.[key]) {
          delete pkg.resolutions[key];
        }
      }
      if (!usePnpmWorkspaceYaml && pnpmMajorVersion !== undefined && pkg.pnpm) {
        applyBuildAllowanceToPackageJsonPnpm(
          pkg.pnpm,
          pnpmMajorVersion,
          shouldAllowBrowserProviderBuilds,
        );
      }
    }

    extractedStagedConfig = rewritePackageJson(pkg, packageManager, supportCatalog, {
      packageManagerVersion: workspaceInfo.downloadPackageManager.version,
      skipStagedMigration,
      catalogDependencyResolver,
      vitestBrowserMode: browserMode,
      providerSourceModes,
      usesVitestDirectly: usesVitest,
      retainedVitestModule,
      requiredVitestPeer,
      catalogAdditions,
      retainedBundledPackages: retainedImportDependencies.bundled.get(projectPath),
      keptTools,
    });

    // ensure vite-plus is in devDependencies — but only when it isn't already a
    // direct dependency/devDependency, so a project that declares vite-plus in
    // `dependencies` is not duplicated into `devDependencies`. Force-override
    // still re-pins a pre-existing devDependencies entry in place.
    const forceRepinExistingDevEntry =
      isForceOverrideMode() && pkg.devDependencies?.[VITE_PLUS_NAME] !== undefined;
    if (!hasDirectVitePlusInstallEntry(pkg) || forceRepinExistingDevEntry) {
      const existingVitePlusSpec = pkg.devDependencies?.[VITE_PLUS_NAME];
      const version =
        supportCatalog && !VITE_PLUS_VERSION.startsWith('file:')
          ? existingVitePlusSpec?.startsWith('catalog:')
            ? existingVitePlusSpec
            : (catalogDependencyResolver?.preferredCatalogSpec ?? 'catalog:')
          : VITE_PLUS_VERSION;
      pkg.devDependencies = {
        ...pkg.devDependencies,
        [VITE_PLUS_NAME]: version,
      };
    }
    return pkg;
  });

  migratePnpmSettingsToWorkspaceYaml(projectPath, movedPnpmSettings);

  // Catalogs are supported from pnpm 9.5.0, but pnpm settings only move into
  // pnpm-workspace.yaml from 10.6.2. When the toolchain edges were rewritten to
  // `catalog:` (supportCatalog), the catalog entries backing them must be
  // written even below 10.6.2 or the install cannot resolve them; settings then
  // stay in package.json (writeWorkspaceSettings = usePnpmWorkspaceYaml). This
  // mirrors the monorepo orchestrator below.
  if (packageManager === PackageManager.pnpm && (usePnpmWorkspaceYaml || supportCatalog)) {
    rewritePnpmWorkspaceYaml(
      projectPath,
      pnpmMajorVersion,
      shouldAllowBrowserProviderBuilds,
      usesVitest,
      vitestEcosystemPackages,
      usePnpmWorkspaceYaml,
      catalogAdditions,
      usesWebdriverio,
      workspaceInfo.downloadPackageManager.version,
    );
  }

  if (shouldAddPnpmWorkspaceVitePlusOverride) {
    migratePnpmOverridesToWorkspaceYaml(projectPath, {
      [VITE_PLUS_NAME]: VITE_PLUS_VERSION,
    });
  }

  if (packageManager === PackageManager.pnpm) {
    ensurePnpmWorkspaceExoticSubdepsSetting(projectPath);
    if (
      pnpmRequiresWorkspacePackages(workspaceInfo.downloadPackageManager.version) &&
      fs.existsSync(path.join(projectPath, 'pnpm-workspace.yaml'))
    ) {
      ensurePnpmWorkspacePackages(projectPath, ['.']);
    }
  }

  if (packageManager === PackageManager.yarn) {
    rewriteYarnrcYml(
      projectPath,
      usesVitest,
      vitestEcosystemPackages,
      catalogAdditions,
      supportCatalog,
      yarnSupportsPreapprovedPackages(workspaceInfo.downloadPackageManager.version),
    );
  }
  rewriteReleaseAgeExclusions(projectPath, packageManager, {
    report,
    npm: workspaceInfo.downloadPackageManager.binPaths?.npm,
  });
  keepVitePress1Vite(
    projectPath,
    packageManager,
    workspaceInfo.downloadPackageManager.version,
    workspaceInfo.packages,
    { report },
  );

  // Merge extracted staged config into vite.config.ts, then remove lint-staged from package.json
  if (extractedStagedConfig) {
    if (mergeStagedConfigToViteConfig(projectPath, extractedStagedConfig, silent, report)) {
      removeLintStagedFromPackageJson(packageJsonPath);
    }
  }

  if (!skipStagedMigration) {
    rewriteLintStagedConfigFile(projectPath, report, true, keptTools);
  }
  cleanupDeprecatedTsconfigOptions(projectPath, silent, report);
  replaceNode10ModuleResolution({ rootDir: projectPath, packages: [] }, report);
  rewriteTsconfigTypes(projectPath, silent, report, workspaceInfo);
  const merged: MergedOxcConfigs = new Map();
  mergeViteConfigFiles(projectPath, silent, report, workspaceInfo.packages, undefined, undefined, {
    merged,
  });
  cleanUpMergedOxcConfigs(projectPath, workspaceInfo.packages, merged, report, {
    keepsHooks: skipStagedMigration,
  });
  injectLintTypeCheckDefaults(projectPath, silent, report);
  const directDependencies = originalDependencies.get(projectPath);
  injectFmtDefaults(projectPath, silent, report, directDependencies);
  mergeWorkspaceTsdownConfigs({ rootDir: projectPath }, silent, report);
  // rewrite imports in all TypeScript/JavaScript files before lazy plugin import merging
  rewriteAllImports(projectPath, silent, report, {
    oxlintOwnerDirs,
    importRuleConfig,
    projectPaths: getWorkspaceProjectPaths({
      rootDir: projectPath,
      packages: workspaceInfo.packages,
    }),
  });
  dropDeadOxlintPluginsDependency(projectPath, workspaceInfo.packages, originalDependencies);
  rewriteOxcConfigArgs([projectPath], report);
  wrapLazyPluginsInViteConfig(projectPath, silent, report);
  migrateTaskCacheConfigInViteConfig(projectPath, silent, report);
  addVitePlusTypes([projectPath]);
  reportPeerDependencyRuleRemoval();
}

/**
 * Rewrite monorepo to add vite-plus dependencies
 * @param workspaceInfo - The workspace info
 */
export function rewriteMonorepo(
  workspaceInfo: WorkspaceInfo,
  skipStagedMigration?: boolean,
  silent = false,
  report?: MigrationReport,
  importRuleConfig?: string,
): void {
  const projectPaths = getWorkspaceProjectPaths(workspaceInfo);
  // A connected config no longer needs the standalone tool, so this comes before the reads of
  // the source tree below.
  connectOxcConfigs(projectPaths, silent, report);
  dropDefaultTsdownConfigFlags(projectPaths);
  skipStagedMigration ||= !canSetStagedConfig(workspaceInfo.rootDir);
  const stagedProjects = projectPaths.filter((dir) => !canMigrateConfigKey(dir, 'staged'));
  const reportPeerDependencyRuleRemoval = trackPeerDependencyRuleRemoval(
    workspaceInfo.rootDir,
    workspaceInfo.packageManager,
    report,
    workspaceInfo.downloadPackageManager.version,
  );
  const catalogDependencyResolver = createCatalogDependencyResolver(
    workspaceInfo.rootDir,
    workspaceInfo.packageManager,
    workspaceInfo.downloadPackageManager.version,
  );
  // Captured before `rewritePackageJson` strips `oxlint`; the import rewriter
  // reads the manifests afterwards and would no longer see the signal.
  const oxlintOwnerDirs = collectOxlintOwnerDirs(workspaceInfo.rootDir, workspaceInfo.packages);
  const originalDependencies = collectProjectDependencyNames(
    workspaceInfo.rootDir,
    workspaceInfo.packages,
  );
  const pnpmMajorVersion = pnpmMajor(workspaceInfo.downloadPackageManager.version);
  const usePnpmWorkspaceSettings = pnpmSupportsWorkspaceSettings(
    workspaceInfo.downloadPackageManager.version,
  );
  // The workspace-wide decisions below share one scan per package. Every read
  // comes before `rewriteRootWorkspacePackageJson`, the first step that can
  // change a scanned source file. Each package rewrite scans again, after its
  // config merge.
  const sourceScans = createPackageSourceScanCache();
  const workspaceShouldAllowBrowserBuilds = workspaceUsesWebdriverio(
    workspaceInfo.rootDir,
    workspaceInfo.packages,
    sourceScans,
  );
  const usesWebdriverio = workspaceUsesWebdriverioProvider(
    workspaceInfo.rootDir,
    workspaceInfo.packages,
    sourceScans,
  );
  // The SHARED workspace sinks (catalog / overrides / peer rules) keep `vitest`
  // managed iff ANY package in the workspace uses vitest directly.
  const retainedImportDependencies = collectRetainedImportDependencies(
    workspaceInfo,
    importRuleConfig,
    report,
    { keepsHooks: skipStagedMigration, stagedProjects },
  );
  const workspaceUsesVitest = workspaceUsesVitestDirectly(
    workspaceInfo.rootDir,
    workspaceInfo.packages,
    true,
    retainedImportDependencies.vitest,
    sourceScans,
  );
  const vitestEcosystemPackages = collectVitestEcosystemInstallDependencyNames(
    workspaceInfo.rootDir,
    workspaceInfo.packages,
  );
  const catalogAdditions = collectCatalogAdditions(
    workspaceInfo.rootDir,
    workspaceInfo.packages,
    retainedImportDependencies.bundled,
    sourceScans,
  );
  // Catalog support: pnpm >= 9.5.0, Yarn >= 4.10.0, bun per `bunSupportsCatalog`.
  // An older PM falls back to concrete.
  const supportCatalog = workspaceSupportsCatalog(
    workspaceInfo.rootDir,
    workspaceInfo.packageManager,
    workspaceInfo.downloadPackageManager.version,
  );
  const merged: MergedOxcConfigs = new Map();
  const workspaceContext = {
    retainedImportDependencies,
    keptTools: findKeptOxcTools(workspaceInfo),
    rootDir: workspaceInfo.rootDir,
    packages: workspaceInfo.packages,
    oxlintConfigs: { ...prepareOxlintConfigs(projectPaths), merged },
  };
  warnSelectedOxcModules(projectPaths, report);
  warnKeptOxcModules(workspaceInfo, report);
  // rewrite root workspace
  if (workspaceInfo.packageManager === PackageManager.yarn) {
    rewriteYarnrcYml(
      workspaceInfo.rootDir,
      workspaceUsesVitest,
      vitestEcosystemPackages,
      catalogAdditions,
      supportCatalog,
      yarnSupportsPreapprovedPackages(workspaceInfo.downloadPackageManager.version),
    );
  }
  rewriteRootWorkspacePackageJson(
    workspaceInfo.rootDir,
    workspaceInfo.packageManager,
    skipStagedMigration,
    catalogDependencyResolver,
    workspaceInfo.packages,
    pnpmMajorVersion,
    workspaceInfo.downloadPackageManager.version,
    workspaceShouldAllowBrowserBuilds,
    workspaceUsesVitest,
    supportCatalog,
    workspaceContext.oxlintConfigs,
    retainedImportDependencies,
    usesWebdriverio,
    silent,
    report,
    workspaceContext.keptTools,
  );
  if (workspaceInfo.packageManager === PackageManager.pnpm) {
    rewritePnpmWorkspaceYaml(
      workspaceInfo.rootDir,
      pnpmMajorVersion,
      workspaceShouldAllowBrowserBuilds,
      workspaceUsesVitest,
      vitestEcosystemPackages,
      usePnpmWorkspaceSettings,
      catalogAdditions,
      usesWebdriverio,
      workspaceInfo.downloadPackageManager.version,
    );
    ensurePnpmWorkspacePackages(workspaceInfo.rootDir, workspaceInfo.workspacePatterns);
    if (usePnpmWorkspaceSettings && isForceOverrideMode()) {
      migratePnpmOverridesToWorkspaceYaml(workspaceInfo.rootDir, {
        [VITE_PLUS_NAME]: VITE_PLUS_VERSION,
      });
    }
  } else if (workspaceInfo.packageManager === PackageManager.bun && supportCatalog) {
    // Restore managed overrides such as `@vitest/browser` after root cleanup.
    rewriteBunCatalog(
      workspaceInfo.rootDir,
      workspaceUsesVitest,
      vitestEcosystemPackages,
      usesWebdriverio,
      workspaceInfo.downloadPackageManager.version,
      catalogAdditions,
    );
  }
  rewriteReleaseAgeExclusions(workspaceInfo.rootDir, workspaceInfo.packageManager, {
    report,
    npm: workspaceInfo.downloadPackageManager.binPaths?.npm,
  });
  keepVitePress1Vite(
    workspaceInfo.rootDir,
    workspaceInfo.packageManager,
    workspaceInfo.downloadPackageManager.version,
    workspaceInfo.packages,
    { report },
  );
  // (mergeViteConfigFiles below will sanitize the merged lint config
  // against this workspace's full package set.)

  // rewrite packages — pass workspace context so the per-package
  // sanitizer can see hoisted deps that live elsewhere in the
  // workspace, not just this sub-package's own `package.json`.
  // Yarn `node-modules` + an isolating `nmHoistingLimits` would give each
  // vite-plus-receiving workspace its own physical `vitest` copy, splitting the
  // runner across two `@vitest/runner` instances. `rewriteMonorepoProject` detects
  // the layout per workspace (reading the root `.yarnrc.yml` itself) and auto-fixes
  // or warns — see `applyYarnWorkspaceHoistingFix`.
  for (const pkg of workspaceInfo.packages) {
    rewriteMonorepoProject(
      path.join(workspaceInfo.rootDir, pkg.path),
      workspaceInfo.packageManager,
      {
        packageManagerVersion: workspaceInfo.downloadPackageManager.version,
        skipStagedMigration,
        silent,
        report,
        catalogDependencyResolver,
        workspaceContext,
        deferLazyPluginWrapping: true,
        supportCatalog,
        catalogAdditions,
      },
    );
  }

  if (!skipStagedMigration) {
    rewriteLintStagedConfigFile(workspaceInfo.rootDir, report, true, workspaceContext.keptTools);
  }
  cleanupDeprecatedTsconfigOptions(workspaceInfo.rootDir, silent, report);
  replaceNode10ModuleResolution(workspaceInfo, report);
  rewriteTsconfigTypes(workspaceInfo.rootDir, silent, report, workspaceInfo);
  mergeViteConfigFiles(
    workspaceInfo.rootDir,
    silent,
    report,
    workspaceInfo.packages,
    workspaceInfo.rootDir,
    workspaceContext.oxlintConfigs,
  );
  cleanUpMergedOxcConfigs(workspaceInfo.rootDir, workspaceInfo.packages, merged, report, {
    prepared: workspaceContext.oxlintConfigs,
    keepsHooks: skipStagedMigration,
    stagedProjects,
    keptTools: workspaceContext.keptTools,
  });
  injectLintTypeCheckDefaults(workspaceInfo.rootDir, silent, report);
  injectFmtDefaults(workspaceInfo.rootDir, silent, report);
  ignoreTanStackRouteTrees(workspaceInfo, originalDependencies, silent, report);
  mergeWorkspaceTsdownConfigs(workspaceInfo, silent, report);
  // rewrite imports in all TypeScript/JavaScript files before lazy plugin import merging
  rewriteAllImports(workspaceInfo.rootDir, silent, report, {
    oxlintOwnerDirs,
    importRuleConfig,
    projectPaths,
  });
  dropDeadOxlintPluginsDependency(
    workspaceInfo.rootDir,
    workspaceInfo.packages,
    originalDependencies,
  );
  rewriteOxcConfigArgs(projectPaths, report);
  wrapLazyPluginsInViteConfig(workspaceInfo.rootDir, silent, report);
  migrateTaskCacheConfigInViteConfig(workspaceInfo.rootDir, silent, report);
  for (const pkg of workspaceInfo.packages) {
    const projectPath = path.join(workspaceInfo.rootDir, pkg.path);
    wrapLazyPluginsInViteConfig(projectPath, silent, report);
    migrateTaskCacheConfigInViteConfig(projectPath, silent, report);
  }
  addVitePlusTypes(projectPaths);
  reportPeerDependencyRuleRemoval();
}

interface MonorepoProjectOptions {
  packageManagerVersion?: string;
  skipStagedMigration?: boolean;
  silent?: boolean;
  report?: MigrationReport;
  catalogDependencyResolver?: CatalogDependencyResolver;
  // The lint-config sanitizer resolves hoisted dependencies across these packages.
  workspaceContext?: {
    rootDir: string;
    packages: Array<WorkspacePackage>;
    oxlintConfigs?: PreparedOxlintConfigs;
    retainedImportDependencies?: RetainedImportDependencies;
    keptTools?: ReadonlySet<string>;
  };
  deferLazyPluginWrapping?: boolean;
  supportCatalog?: boolean;
  catalogAdditions?: ReadonlySet<string>;
}

/** Rewrite a workspace package to use Vite+. */
export function rewriteMonorepoProject(
  projectPath: string,
  packageManager: PackageManager,
  {
    packageManagerVersion,
    skipStagedMigration,
    silent = false,
    report,
    catalogDependencyResolver,
    workspaceContext,
    deferLazyPluginWrapping = false,
    supportCatalog = true,
    catalogAdditions = new Set(),
  }: MonorepoProjectOptions = {},
): void {
  // `vp create` calls this for one package, without the scan of the whole workspace.
  const isSinglePackage = !workspaceContext?.retainedImportDependencies;
  if (isSinglePackage) {
    connectOxcConfigs([projectPath], silent, report);
  }
  cleanupDeprecatedTsconfigOptions(projectPath, silent, report);
  rewriteTsconfigTypes(projectPath, silent, report);
  mergeViteConfigFiles(
    projectPath,
    silent,
    report,
    workspaceContext?.packages,
    workspaceContext?.rootDir,
    workspaceContext?.oxlintConfigs,
  );

  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return;
  }

  // Yarn `nmHoistingLimits` for this workspace's project, found by walking up to the
  // root `.yarnrc.yml`. Derived here (not threaded as an arg) so EVERY caller — full
  // monorepo migration, a direct `rewriteMonorepoProject` call, and `vp create`
  // integrating a package into an existing monorepo — is covered. undefined for
  // non-Yarn repos.
  const yarnHoisting =
    packageManager === PackageManager.yarn
      ? findYarnWorkspaceHoisting(workspaceContext?.rootDir ?? projectPath)
      : undefined;

  const keepsLintStaged = !!skipStagedMigration || !canMigrateConfigKey(projectPath, 'staged');
  const retainedImportDependencies =
    workspaceContext?.retainedImportDependencies ??
    collectRetainedImportDependencies({ rootDir: projectPath }, undefined, report, {
      keepsHooks: keepsLintStaged,
    });
  let stagedConfig: Record<string, string | Array<string>> | null | undefined;
  editJsonFile<{
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    scripts?: Record<string, string>;
    installConfig?: { hoistingLimits?: string };
    'lint-staged'?: Record<string, string | Array<string>>;
  }>(packageJsonPath, (pkg) => {
    const requiredVitestPeer = projectListsRequiredVitestPeer(projectPath, pkg);
    // The reads below share one scan, which starts after the config merge above.
    // The signals do not depend on package.json, and no scanned source file
    // changes between the reads.
    const sourceScans = createPackageSourceScanCache();
    const browserMode = usesVitestBrowserMode(projectPath, sourceScans);
    const retainedVitestModule =
      retainedImportDependencies.vitest.has(projectPath) ||
      sourceTreeReferencesRetainedVitestModule(projectPath, sourceScans);
    // Later Oxlint merges must see the dependencies left by this rewrite.
    const counts = workspaceContext?.oxlintConfigs?.installedPackageCounts;
    if (counts) {
      updateInstalledPackageCounts(counts, pkg, -1);
    }
    stagedConfig = rewritePackageJson(pkg, packageManager, supportCatalog, {
      packageManagerVersion,
      skipStagedMigration: keepsLintStaged,
      catalogDependencyResolver,
      vitestBrowserMode: browserMode,
      providerSourceModes: collectProviderSourceModes(projectPath, sourceScans),
      usesVitestDirectly:
        retainedVitestModule ||
        projectUsesVitestDirectly(projectPath, pkg, requiredVitestPeer, true, sourceScans),
      retainedVitestModule,
      requiredVitestPeer,
      catalogAdditions,
      retainedBundledPackages: retainedImportDependencies.bundled.get(projectPath),
      keptTools: workspaceContext?.keptTools ?? findKeptOxcTools({ rootDir: projectPath }),
      keepTsdown:
        projectPath === workspaceContext?.rootDir && workspacePackagesNeedTsdown(workspaceContext),
    });
    if (keepsLintStaged && !skipStagedMigration) {
      // The merge below changes nothing and tells the user why the rules stay.
      stagedConfig = pkg['lint-staged'];
    }
    if (counts) {
      updateInstalledPackageCounts(counts, pkg, 1);
    }
    if (
      packageManager === PackageManager.yarn &&
      yarnScriptsNeedVitePlus(pkg, packageManagerVersion, yarnHoisting?.limit)
    ) {
      const canonicalSpec =
        supportCatalog && !VITE_PLUS_VERSION.startsWith('file:')
          ? (catalogDependencyResolver?.preferredCatalogSpec ?? 'catalog:')
          : VITE_PLUS_VERSION;
      pkg.devDependencies = { ...pkg.devDependencies, [VITE_PLUS_NAME]: canonicalSpec };
    }
    // If this SUB-workspace now depends on `vite-plus` and Yarn isolates its
    // hoisting (via the root `nmHoistingLimits` OR the workspace's own
    // `installConfig.hoistingLimits`), dedupe the bundled `vitest` family to the
    // single shared root copy (avoids the dual-`@vitest/runner` "reading 'config'"
    // crash), or warn when the split cannot be fixed from package.json. The monorepo
    // root itself is skipped (`projectPath === yarnHoisting.rootDir`): its deps
    // already hoist to the top level, so it never needs an opt-out.
    if (
      yarnHoisting &&
      path.resolve(projectPath) !== yarnHoisting.rootDir &&
      hasDirectVitePlusInstallEntry(pkg)
    ) {
      applyYarnWorkspaceHoistingFix(
        pkg,
        yarnHoisting.limit,
        yarnHoisting.nodeLinker,
        path.relative(yarnHoisting.rootDir, projectPath) || projectPath,
        report,
      );
    }
    return pkg;
  });

  // Merge extracted staged config into vite.config.ts, then remove lint-staged from package.json
  if (stagedConfig) {
    if (mergeStagedConfigToViteConfig(projectPath, stagedConfig, silent, report)) {
      removeLintStagedFromPackageJson(packageJsonPath);
    }
  }
  if (isSinglePackage) {
    rewriteOxcConfigArgs([projectPath], report);
  }

  if (!deferLazyPluginWrapping) {
    mergeWorkspaceTsdownConfigs({ rootDir: projectPath }, silent, report);
    // Leave configs outside this package unchanged, because other packages can extend them.
    replaceNode10ModuleResolution({ rootDir: projectPath, packages: [] }, report);
    // rewrite imports in all TypeScript/JavaScript files before lazy plugin import merging
    rewriteAllImports(projectPath, silent, report, { projectPaths: [projectPath] });
    wrapLazyPluginsInViteConfig(projectPath, silent, report);
    migrateTaskCacheConfigInViteConfig(projectPath, silent, report);
    addVitePlusTypes([projectPath]);
  }
}

import type { EsbuildMinifierOption } from './compat/esbuild-minify.ts';

/**
 * A single toolchain dependency version change captured before the
 * existing-Vite+ reconcile mutates the manifest. `from` is the pre-migration
 * version (undefined when the package is freshly added); `to` is the version
 * Vite+ migrates it to. Rendered as an aligned table in the migrate summary.
 */
export interface DependencyVersionChange {
  name: string;
  from?: string;
  to: string;
}

/** A devDependency `name` in the package at `dir` that these JS plugins need as a peer. */
export interface EslintPeer {
  dir: string;
  name: string;
  plugins: Array<string>;
}

export interface MigrationReport {
  createdViteConfigCount: number;
  mergedConfigCount: number;
  mergedStagedConfigCount: number;
  inlinedLintStagedConfigCount: number;
  preservedLintStagedConfig?: { configPath: string; viteConfigPath: string };
  removedConfigCount: number;
  tsdownImportCount: number;
  wrappedPluginConfigCount: number;
  migratedTaskCacheConfigCount: number;
  switchedEsbuildMinifierConfigCount: number;
  switchedEsbuildMinifiers: Array<EsbuildMinifierOption>;
  addedEsbuildDependency: boolean;
  rewrittenImportFileCount: number;
  preservedUpstreamVitestImportFileCount: number;
  rewrittenImportErrors: Array<{ path: string; message: string }>;
  eslintMigrated: boolean;
  /** The Oxlint config that the ESLint migration created. The project had none before. */
  generatedOxlintConfig?: string;
  /** The ESLint config that the migration converted but kept. */
  keptEslintConfig?: string;
  /** ESLint packages that stay because Oxlint JS plugins need them as peers. */
  eslintPeers: Array<EslintPeer>;
  prettierMigrated: boolean;
  /** The root Prettier config was not converted, so Oxfmt does not have its options. */
  prettierConfigKept: boolean;
  tsupMigrated: boolean;
  tsxMigrated: boolean;
  oxnodeMigrated: boolean;
  tsNodeMigrated: boolean;
  varlockMigrated: boolean;
  nodeVersionFileMigrated: boolean;
  setupVpVersionUpdatedFileCount: number;
  gitHooksConfigured: boolean;
  frameworkShimAdded: boolean;
  packageManagerBootstrapConfigured: boolean;
  vitePeerDependencyRuleRemoved: boolean;
  vitestPeerDependencyRuleRemoved: boolean;
  dependencyUpgrades: Array<DependencyVersionChange>;
  /**
   * Packages whose build scripts the package manager skipped during the
   * migration's installs, without duplicates. They need an approval decision.
   */
  pendingBuilds: Array<string>;
  warnings: Array<string>;
  manualSteps: Array<string>;
}

export function createMigrationReport(): MigrationReport {
  return {
    createdViteConfigCount: 0,
    mergedConfigCount: 0,
    mergedStagedConfigCount: 0,
    inlinedLintStagedConfigCount: 0,
    removedConfigCount: 0,
    tsdownImportCount: 0,
    wrappedPluginConfigCount: 0,
    migratedTaskCacheConfigCount: 0,
    switchedEsbuildMinifierConfigCount: 0,
    switchedEsbuildMinifiers: [],
    addedEsbuildDependency: false,
    rewrittenImportFileCount: 0,
    preservedUpstreamVitestImportFileCount: 0,
    rewrittenImportErrors: [],
    eslintMigrated: false,
    eslintPeers: [],
    tsupMigrated: false,
    tsxMigrated: false,
    oxnodeMigrated: false,
    tsNodeMigrated: false,
    varlockMigrated: false,
    prettierMigrated: false,
    prettierConfigKept: false,
    nodeVersionFileMigrated: false,
    setupVpVersionUpdatedFileCount: 0,
    gitHooksConfigured: false,
    frameworkShimAdded: false,
    packageManagerBootstrapConfigured: false,
    vitePeerDependencyRuleRemoved: false,
    vitestPeerDependencyRuleRemoved: false,
    dependencyUpgrades: [],
    pendingBuilds: [],
    warnings: [],
    manualSteps: [],
  };
}

export function hasMigrationWarnings(report: MigrationReport): boolean {
  return report.warnings.length > 0 || report.pendingBuilds.length > 0;
}

export function applyMigrationExitCode(report: MigrationReport, strict = false): void {
  if (strict && hasMigrationWarnings(report)) {
    process.exitCode ||= 1;
  }
}

export function addMigrationWarning(report: MigrationReport | undefined, warning: string) {
  if (!report || report.warnings.includes(warning)) {
    return;
  }
  report.warnings.push(warning);
}

export function addManualStep(report: MigrationReport | undefined, step: string) {
  if (!report || report.manualSteps.includes(step)) {
    return;
  }
  report.manualSteps.push(step);
}

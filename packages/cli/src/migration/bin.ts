import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual, styleText } from 'node:util';

import {
  log as promptLog,
  outro as promptOutro,
  spinner as promptSpinner,
} from '@voidzero-dev/vite-plus-prompts';
import { isValid } from 'verkit';

import { parseMigrateArgs } from '../../binding/index.js';
import type { WorkspaceInfo, WorkspaceInfoOptional, WorkspacePackage } from '../types/index.ts';
import { PackageManager } from '../types/index.ts';
import { writeAgentInstructions } from '../utils/agent.ts';
import { unwrapCliParseOutcome } from '../utils/cli-parse.ts';
import { cancelAndExit, confirm as promptConfirm } from '../utils/cli-prompts.ts';
import { isForceOverrideMode, SETUP_VP_VERSION, VITE_PLUS_VERSION } from '../utils/constants.ts';
import { writeEditorConfigs } from '../utils/editor.ts';
import { invocationDir } from '../utils/invocation-dir.ts';
import {
  hasPackageManagerDeclaration,
  hasVitePlusDependency,
  readNearestPackageJson,
} from '../utils/package.ts';
import { displayRelative } from '../utils/path.ts';
import type { CommandRunSummary } from '../utils/prompts.ts';
import { defaultInteractive, runViteInstall, selectPackageManager } from '../utils/prompts.ts';
import { accent, formatDuration, log, muted, printHeader } from '../utils/terminal.ts';
import {
  confirmBaseUrlFix,
  fixBaseUrlInTsconfig,
  hasBaseUrlInTsconfig,
} from '../utils/tsconfig.ts';
import type { PackageDependencies } from '../utils/types.ts';
import { detectWorkspace } from '../utils/workspace.ts';
import { builtInMinifiers } from './compat/esbuild-minify.ts';
import { checkProjects, checkRolldownCompatibility } from './compat/runner.ts';
import { detectMigrationWarnings } from './detector.ts';
import { canFormatWithOxfmt, collectChangedFormatPaths, formatMigratedProject } from './format.ts';
import {
  formatPendingBuildsWarning,
  handleInstallResult,
  reconcilePendingBuilds,
} from './install-result.ts';
import type {
  EsbuildMinifierPlan,
  Framework,
  NodeVersionManagerDetection,
  VitestV5MigrationPlan,
  RetainedImportDependencies,
  ScriptRunnerDetectionOptions,
} from './migrator.ts';
import {
  addFrameworkShim,
  addVitePlusForYarnScripts,
  applyVitestV5Migration,
  applyVitestV5NodeMigration,
  checkElectronViteVersion,
  checkVitestVersion,
  checkViteVersion,
  collectOxlintOwnerDirs,
  collectProjectDependencyNames,
  collectRetainedImportDependencies,
  collectToolchainVersionChanges,
  confirmEsbuildMinifierMigration,
  connectOxcConfigs,
  confirmPrettierMigration,
  confirmTsxMigration,
  confirmVarlockMigration,
  confirmOxnodeMigration,
  confirmTsNodeMigration,
  detectEsbuildMinifiers,
  detectEslintProject,
  detectFramework,
  detectNodeVersionManagerFile,
  detectPendingCoreMigration,
  detectPrettierProject,
  detectTsupProject,
  detectTsxProject,
  detectVarlockProject,
  detectOxnodeProject,
  detectTsNodeProject,
  detectVitePlusBootstrapPending,
  detectYarnPnpMode,
  DISABLED_IMPORT_RULE_CONFIG,
  dropDeadOxlintPluginsDependency,
  ensureVitePlusBootstrap,
  finalizeCoreMigrationForExistingVitePlus,
  findOxcConfigConflicts,
  finalizeExistingVitePlusFullConfigs,
  finishVitestV5Migration,
  formatVitestV5Findings,
  getWorkspaceProjectPaths,
  hasFrameworkShim,
  hasStandaloneOxcConfigs,
  detectLegacyGitHooksMigrationCandidate,
  injectLintTypeCheckDefaults,
  ignoreTanStackRouteTrees,
  installGitHooks,
  keepsEslint,
  keepsOxfmt,
  keepVitePress1Vite,
  migrateEsbuildMinifiers,
  migrateEslintToOxlint,
  migrateNativePreviewPack,
  migrateNodeVersionManagerFile,
  migratePrettierToOxfmt,
  migrateSetupVpVersion,
  migrateTsupToTsdown,
  migrateTsxToVpx,
  migrateVarlockToVitePlus,
  migrateOxnodeToVpx,
  migrateTsNodeToVpx,
  onlyVitePress1UsesOldVite,
  configureYarnNodeModulesMode,
  rewriteAllImports,
  reportEsbuildMinifiers,
  resolveBeforeEsbuildSwitch,
  rewriteMonorepo,
  rewriteOxcConfigArgs,
  rewriteReleaseAgeExclusions,
  rewriteStandaloneProject,
  resolveImportRuleConfig,
  tryResolveImportRuleConfig,
  planVitestV5Migration,
  refreshVitestV5Migration,
  retryPreservedOxlintConfigs,
  shouldSkipStagedMigrationForHooks,
  suggestCheckAfterVitePlusUpdate,
  upgradeTypeScriptPrereleasePins,
  warnPackageLevelPrettier,
  warnRemovedToolUses,
  warnUnresolvedImportRuleConfig,
  vitestV5NeedsMigration,
  wouldPreMigrationInstallPruneRunningCli,
  UNKNOWN_PACKAGE_MANAGER_VERSION,
} from './migrator.ts';
import { prepareNpmReinstall } from './npm-reinstall.ts';
import type { MigrationOptions } from './options.ts';
import {
  downloadSupportedPackageManager,
  withSystemPackageManagerVersion,
  withYarnPathVersion,
} from './package-manager.ts';
import { addVitePlusRenovatePreset, findRenovateConfigToUpdate } from './renovate.ts';
import type { MigrationReport } from './report.ts';
import {
  addMigrationWarning,
  applyMigrationExitCode,
  createMigrationReport,
  hasMigrationWarnings,
} from './report.ts';
import type { MigrationSetupPlan } from './setup-plan.ts';
import { collectMigrationSetupPlan, collectTsupMigrationDecision } from './setup-plan.ts';

async function confirmNodeVersionFileMigration(
  interactive: boolean,
  detection: NodeVersionManagerDetection,
): Promise<boolean> {
  const confirmMessageByFile = {
    'package.json': 'Migrate Volta node version (package.json) to .node-version?',
  } as const satisfies Record<NodeVersionManagerDetection['file'], string>;

  const message = confirmMessageByFile[detection.file];
  if (interactive) {
    return await promptConfirm({
      message,
      initialValue: true,
    });
  }
  return true;
}

async function confirmFrameworkShim(framework: Framework, interactive: boolean): Promise<boolean> {
  const frameworkNames: Record<Framework, string> = { vue: 'Vue', astro: 'Astro' };
  const name = frameworkNames[framework];
  if (interactive) {
    return await promptConfirm({
      message:
        `Add TypeScript shim for ${name} component files (*.${framework})?\n  ` +
        styleText(
          'gray',
          `Lets TypeScript recognize .${framework} files until vp check fully supports them.`,
        ),
      initialValue: true,
    });
  }
  return true;
}

async function confirmRenovatePreset(
  rootDir: string,
  interactive: boolean,
): Promise<string | undefined> {
  const configPath = await findRenovateConfigToUpdate(rootDir);
  if (!configPath || !interactive) {
    return configPath;
  }
  const confirmed = await promptConfirm({
    message:
      'Group Vite+ and Vitest updates in Renovate?\n  ' +
      muted(`Adds group:vitePlus to ${displayRelative(configPath, rootDir)}.`),
    initialValue: true,
    testId: 'renovate',
  });
  return confirmed ? configPath : undefined;
}

async function confirmYarnNodeModulesMode(
  rootDir: string,
  packageManager: PackageManager | undefined,
  packageManagerVersion: string,
  interactive: boolean,
): Promise<boolean> {
  if (packageManager !== PackageManager.yarn) {
    return false;
  }

  const pnp = detectYarnPnpMode(rootDir, packageManagerVersion);
  if (!pnp) {
    return false;
  }

  promptLog.warn(`⚠ Vite+ does not currently support Yarn Plug'n'Play (PnP).`);
  if (pnp.source === 'environment') {
    cancelAndExit(
      'YARN_NODE_LINKER=pnp overrides project configuration. Set it to node-modules or unset it, then re-run `vp migrate`.',
      1,
    );
  }

  if (interactive) {
    const confirmed = await promptConfirm({
      message: 'Switch this project to Yarn node-modules mode and continue?',
      initialValue: true,
    });
    if (!confirmed) {
      cancelAndExit('Migration cancelled. Vite+ requires Yarn node-modules mode.');
    }
  }

  return true;
}

async function fixBaseUrlForWorkspace(
  workspaceInfo: { rootDir: string; packages?: Array<WorkspacePackage> },
  fixBaseUrl: boolean,
  updateProgress?: (message: string) => void,
  report?: MigrationReport,
): Promise<Array<string>> {
  if (!fixBaseUrl) {
    return [];
  }

  const fixedProjectPaths: Array<string> = [];
  for (const projectPath of getWorkspaceProjectPaths(workspaceInfo)) {
    if (!hasBaseUrlInTsconfig(projectPath)) {
      continue;
    }
    updateProgress?.(
      `Fixing tsconfig baseUrl${
        projectPath === workspaceInfo.rootDir
          ? ''
          : ` in ${displayRelative(projectPath, workspaceInfo.rootDir)}`
      }`,
    );
    const status = await fixBaseUrlInTsconfig(projectPath, {
      confirmed: true,
      silent: true,
    });
    if (status === 'failed') {
      const projectLabel = displayRelative(projectPath, workspaceInfo.rootDir) || '.';
      addMigrationWarning(
        report,
        `Failed to remove tsconfig baseUrl in ${projectLabel}. ` +
          'Run `vp dlx @andrewbranch/ts5to6 --fixBaseUrl <tsconfig path>` manually and re-run the migration.',
      );
    }
    if (status === 'fixed') {
      fixedProjectPaths.push(projectPath);
    }
  }
  return fixedProjectPaths;
}

function hasBaseUrlInWorkspace(workspaceInfo: {
  rootDir: string;
  packages?: Array<WorkspacePackage>;
}): boolean {
  return getWorkspaceProjectPaths(workspaceInfo).some(hasBaseUrlInTsconfig);
}

// Check the root and each workspace package for Rolldown-incompatible config
// patterns, reporting per-package progress. Each package spawns its own Vite
// config resolution, so on a large monorepo this is the slowest silent phase;
// the running counter + package path keeps the spinner moving instead of
// stalling on a stale message.
async function checkWorkspaceRolldownCompatibility(
  workspaceInfo: { rootDir: string; packages?: Array<WorkspacePackage> },
  report: MigrationReport,
  updateProgress?: (message: string) => void,
  esbuildMinifierPlan?: EsbuildMinifierPlan,
): Promise<void> {
  const projectPaths = getWorkspaceProjectPaths(workspaceInfo);
  const progress = (message: string, projectPath: string) => {
    const position = projectPaths.indexOf(projectPath) + 1;
    const counter = projectPaths.length > 1 ? ` (${position}/${projectPaths.length})` : '';
    // Empty for the root (displayRelative(rootDir, rootDir) === ''), else the
    // package's relative path.
    const label = displayRelative(projectPath, workspaceInfo.rootDir);
    updateProgress?.(`${message}${counter}${label ? `: ${label}` : ''}`);
  };
  const beforeSwitch = await resolveBeforeEsbuildSwitch(
    projectPaths,
    esbuildMinifierPlan,
    (projectPath) => {
      progress('Checking esbuild minification', projectPath);
      return checkRolldownCompatibility(projectPath);
    },
  );
  // Switch the esbuild minifiers in every project before the worker resolves
  // any config again. A config can import the config of another project, and
  // the worker then reports only the esbuild minification that remains.
  const esbuildMinifierMigrations = new Map(
    projectPaths.map((projectPath) => [
      projectPath,
      esbuildMinifierPlan &&
        migrateEsbuildMinifiers(
          projectPath,
          workspaceInfo.rootDir,
          esbuildMinifierPlan.keepEsbuild,
          report,
        ),
    ]),
  );
  const afterSwitch = await checkProjects(projectPaths, async (projectPath) => {
    // The switch only replaces esbuild minifiers, so a project that resolved
    // without one before the switch resolves the same after it.
    const before = beforeSwitch.get(projectPath);
    if (before?.esbuild.minifiers.length === 0) {
      return before;
    }
    progress('Checking config compatibility', projectPath);
    return checkRolldownCompatibility(projectPath);
  });
  for (const projectPath of projectPaths) {
    const before = beforeSwitch.get(projectPath);
    const after = afterSwitch.get(projectPath);
    for (const warning of after?.warnings ?? []) {
      addMigrationWarning(report, warning);
    }
    reportEsbuildMinifiers(
      projectPath,
      workspaceInfo.rootDir,
      esbuildMinifierMigrations.get(projectPath),
      report,
      { before: before?.esbuild, after: after?.esbuild },
    );
  }
}

function parseArgs() {
  const parsed = unwrapCliParseOutcome(parseMigrateArgs(process.argv.slice(3)));
  const projectPath = parsed.path ? path.resolve(process.cwd(), parsed.path) : process.cwd();

  return {
    projectPath,
    strict: parsed.strict,
    options: {
      interactive: parsed.interactive ?? defaultInteractive(),
      agent: parsed.agent,
      editor: parsed.editor,
      hooks: parsed.hooks,
      full: parsed.full,
    } satisfies MigrationOptions,
  };
}

interface MigrationPlan extends MigrationSetupPlan {
  packageManager: PackageManager;
  renovateConfigPath?: string;
  convertYarnPnp: boolean;
  migratePrettier: boolean;
  hasPrettierDependency: boolean;
  prettierConfigFile?: string;
  migrateTsup: boolean;
  tsupConfigFile?: string;
  migrateTsx: boolean;
  migrateOxnode: boolean;
  migrateTsNode: boolean;
  migrateVarlock: boolean;
  esbuildMinifiers: EsbuildMinifierPlan;
  fixBaseUrl: boolean;
  migrateNodeVersionFile: boolean;
  nodeVersionDetection?: NodeVersionManagerDetection;
  frameworkShimFrameworks?: Array<Framework>;
}

function getFrameworkShimCandidates(
  rootDir: string,
  packages?: Array<WorkspacePackage>,
): Array<Framework> {
  const allDetectedFrameworks = new Set<Framework>(detectFramework(rootDir));
  for (const pkg of packages ?? []) {
    for (const framework of detectFramework(path.join(rootDir, pkg.path))) {
      allDetectedFrameworks.add(framework);
    }
  }

  return [...allDetectedFrameworks].filter((framework) => {
    if (detectFramework(rootDir).includes(framework) && !hasFrameworkShim(rootDir, framework)) {
      return true;
    }
    return (packages ?? []).some((pkg) => {
      const pkgPath = path.join(rootDir, pkg.path);
      return detectFramework(pkgPath).includes(framework) && !hasFrameworkShim(pkgPath, framework);
    });
  });
}

async function collectFrameworkShimFrameworks(
  rootDir: string,
  options: MigrationOptions,
  packages?: Array<WorkspacePackage>,
): Promise<Array<Framework> | undefined> {
  const frameworkShimFrameworks: Array<Framework> = [];
  for (const framework of getFrameworkShimCandidates(rootDir, packages)) {
    const addShim = await confirmFrameworkShim(framework, options.interactive);
    if (addShim) {
      frameworkShimFrameworks.push(framework);
    }
  }
  return frameworkShimFrameworks.length > 0 ? frameworkShimFrameworks : undefined;
}

function addFrameworkShimsForWorkspace(
  rootDir: string,
  frameworks: Array<Framework> | undefined,
  packages: Array<WorkspacePackage> | undefined,
  report: MigrationReport,
  updateMigrationProgress: (message: string) => void,
): boolean {
  if (!frameworks) {
    return false;
  }

  let changed = false;
  updateMigrationProgress('Adding TypeScript shim');
  for (const framework of frameworks) {
    if (detectFramework(rootDir).includes(framework) && !hasFrameworkShim(rootDir, framework)) {
      addFrameworkShim(rootDir, framework, report);
      changed = true;
    }
    for (const pkg of packages ?? []) {
      const pkgPath = path.join(rootDir, pkg.path);
      if (detectFramework(pkgPath).includes(framework) && !hasFrameworkShim(pkgPath, framework)) {
        addFrameworkShim(pkgPath, framework, report);
        changed = true;
      }
    }
  }
  return changed;
}

function cancelOnOxcConfigConflicts(projectPaths: Array<string>): void {
  const conflicts = findOxcConfigConflicts(projectPaths);
  if (conflicts.length === 0) {
    return;
  }
  const directories = conflicts.map(
    ({ projectPath, files }) => `  - ${displayRelative(projectPath) || '.'}: ${files.join(', ')}`,
  );
  promptLog.error(
    `Found more than one config for the same tool in a directory:\n${directories.join('\n')}`,
  );
  cancelAndExit(
    'Keep one config in each directory, then re-run `vp migrate`. No project files were changed.',
    1,
  );
}

function hasEnabledOption(value: string | Array<string> | false | undefined): boolean {
  if (Array.isArray(value)) {
    return value.some(Boolean);
  }
  return value !== undefined && value !== false && value !== '';
}

function hasExplicitExistingVitePlusSetupRequest(options: MigrationOptions): boolean {
  return (
    options.hooks === true || hasEnabledOption(options.agent) || hasEnabledOption(options.editor)
  );
}

function hasExistingVitePlusMigrationCandidates(
  workspaceInfo: WorkspaceInfoOptional,
  options: MigrationOptions,
  runnerDetection?: ScriptRunnerDetectionOptions,
): boolean {
  const eslintProject = detectEslintProject(workspaceInfo.rootDir, workspaceInfo.packages);
  const prettierProject = detectPrettierProject(workspaceInfo.rootDir, workspaceInfo.packages);
  const tsupProject = detectTsupProject(workspaceInfo.rootDir, workspaceInfo.packages);
  // `--full` converts only a root config. The `--full` hint must not count a package that
  // migration kept for project files.
  const includeKeptUses = runnerDetection?.includeKeptUses ?? true;
  return (
    hasExplicitExistingVitePlusSetupRequest(options) ||
    detectLegacyGitHooksMigrationCandidate(workspaceInfo.rootDir) ||
    hasBaseUrlInWorkspace(workspaceInfo) ||
    hasStandaloneOxcConfigs(workspaceInfo, {
      includeConflicts: includeKeptUses,
    }) ||
    (eslintProject.hasDependency &&
      (includeKeptUses || !!(eslintProject.configFile || eslintProject.legacyConfigFile))) ||
    (prettierProject.hasDependency && (includeKeptUses || !!prettierProject.configFile)) ||
    tsupProject.hasDependency ||
    detectTsxProject(workspaceInfo.rootDir, workspaceInfo.packages, runnerDetection) ||
    detectOxnodeProject(workspaceInfo.rootDir, workspaceInfo.packages, runnerDetection) ||
    detectTsNodeProject(workspaceInfo.rootDir, workspaceInfo.packages, runnerDetection) ||
    detectVarlockProject(workspaceInfo.rootDir, workspaceInfo.packages, runnerDetection) ||
    detectNodeVersionManagerFile(workspaceInfo.rootDir) !== undefined ||
    getFrameworkShimCandidates(workspaceInfo.rootDir, workspaceInfo.packages).length > 0
  );
}

function getExistingVitePlusSetupOptions(
  options: MigrationOptions,
  useFullMigrationDefaults = false,
): MigrationOptions {
  if (useFullMigrationDefaults) {
    return options;
  }
  // On a plain version-update, defer all setup (hooks, agent, editor) to
  // `vp migrate --full`; legacy git-hooks migration (husky/lint-staged) is not
  // auto-applied here. Explicit per-action flags (e.g. --hooks) still opt in.
  return {
    ...options,
    hooks: options.hooks ?? false,
    agent: options.agent ?? false,
    editor: options.editor ?? false,
  };
}

async function collectMigrationPlan(
  workspace: WorkspaceInfoOptional,
  options: MigrationOptions,
  includeRenovate: boolean,
): Promise<MigrationPlan> {
  const { rootDir, packages } = workspace;
  // 1. Package manager selection
  const packageManager =
    workspace.packageManager ?? (await selectPackageManager(options.interactive, true, rootDir));
  const convertYarnPnp = await confirmYarnNodeModulesMode(
    rootDir,
    packageManager,
    workspace.packageManager ? workspace.packageManagerVersion : 'latest',
    options.interactive,
  );

  // 2. Shared setup/tooling decisions
  const setupPlan = await collectMigrationSetupPlan(rootDir, packageManager, options, packages);

  // 3. Prettier detection + prompt
  const prettierProject = detectPrettierProject(rootDir, packages);
  let migratePrettier = false;
  if (prettierProject.hasDependency && prettierProject.configFile) {
    migratePrettier = await confirmPrettierMigration(options.interactive);
  } else if (prettierProject.hasDependency) {
    warnPackageLevelPrettier(rootDir, packages);
  }

  // 3b. tsup detection + prompt (after Prettier so Prettier -> Oxfmt is checked first)
  const { migrateTsup, tsupConfigFile } = await collectTsupMigrationDecision(
    rootDir,
    options,
    packages,
  );

  // 3c. tsx detection + prompt
  const migrateTsx =
    detectTsxProject(rootDir, packages) && (await confirmTsxMigration(options.interactive));
  const migrateOxnode =
    detectOxnodeProject(rootDir, packages) && (await confirmOxnodeMigration(options.interactive));
  const migrateTsNode =
    detectTsNodeProject(rootDir, packages) && (await confirmTsNodeMigration(options.interactive));
  // 3d. varlock Vite integration detection + prompt
  const migrateVarlock =
    detectVarlockProject(rootDir, packages) && (await confirmVarlockMigration(options.interactive));

  // 3e. esbuild minifier detection + prompt (Vite 8 no longer installs esbuild)
  const esbuildMinifierProjects = detectEsbuildMinifiers(
    getWorkspaceProjectPaths({ rootDir, packages }),
    rootDir,
  );
  const esbuildMinifiers = {
    projects: esbuildMinifierProjects,
    keepEsbuild: await confirmEsbuildMinifierMigration(
      esbuildMinifierProjects,
      rootDir,
      options.interactive,
    ),
  };

  // 9. tsconfig baseUrl prompt
  const fixBaseUrl = hasBaseUrlInWorkspace({ rootDir, packages })
    ? await confirmBaseUrlFix(options.interactive)
    : false;

  // 10. Node version manager file detection + prompt
  const nodeVersionDetection = detectNodeVersionManagerFile(rootDir);
  let migrateNodeVersionFile = false;
  if (nodeVersionDetection) {
    migrateNodeVersionFile = await confirmNodeVersionFileMigration(
      options.interactive,
      nodeVersionDetection,
    );
  }

  // 11. Framework shim detection + prompt
  const frameworkShimFrameworks = await collectFrameworkShimFrameworks(rootDir, options, packages);
  const renovateConfigPath = includeRenovate
    ? await confirmRenovatePreset(rootDir, options.interactive)
    : undefined;

  return {
    packageManager,
    convertYarnPnp,
    ...setupPlan,
    migratePrettier,
    hasPrettierDependency: prettierProject.hasDependency,
    prettierConfigFile: prettierProject.configFile,
    migrateTsup,
    tsupConfigFile,
    migrateTsx,
    migrateOxnode,
    migrateTsNode,
    migrateVarlock,
    esbuildMinifiers,
    fixBaseUrl,
    migrateNodeVersionFile,
    nodeVersionDetection,
    frameworkShimFrameworks,
    renovateConfigPath,
  };
}

// Shown on a bare existing-Vite+ upgrade that skipped the setup bucket, on both
// the "already using Vite+" early-exit and the post-migration summary.
const FULL_MIGRATION_HINT = `${styleText('gray', '•')} Skipped editor, hooks, and lint setup. Run \`vp migrate --full\` to apply them.`;

function showMigrationSummary(options: {
  projectRoot: string;
  packageManager: string;
  packageManagerVersion: string;
  installDurationMs: number;
  finalInstallOk: boolean;
  report: MigrationReport;
  updatedExistingVitePlus?: boolean;
  suggestFullMigration?: boolean;
}) {
  const {
    projectRoot,
    packageManager,
    packageManagerVersion,
    installDurationMs,
    finalInstallOk,
    report,
    updatedExistingVitePlus,
    suggestFullMigration,
  } = options;
  const projectLabel = displayRelative(projectRoot) || '.';
  const configUpdates =
    report.createdViteConfigCount +
    report.mergedConfigCount +
    report.mergedStagedConfigCount +
    report.inlinedLintStagedConfigCount +
    report.removedConfigCount +
    report.tsdownImportCount +
    report.wrappedPluginConfigCount +
    report.migratedTaskCacheConfigCount +
    report.switchedEsbuildMinifierConfigCount;

  log(
    `${styleText('magenta', '◇')} ${updatedExistingVitePlus ? 'Updated' : 'Migrated'} ${accent(projectLabel)} to Vite+ ${VITE_PLUS_VERSION}`,
  );
  // Without an exact version, such as `default` or `1.x`, this run did not need
  // the package manager.
  const packageManagerLabel = isValid(packageManagerVersion)
    ? `${packageManager} ${packageManagerVersion}`
    : packageManager;
  log(`${styleText('gray', '•')} Node ${process.versions.node}  ${packageManagerLabel}`);
  // Toolchain version-upgrade table (the fresh path lists only TypeScript
  // upgrades). One aligned row per changed dependency:
  // name padded to the longest name, the old `from` padded to the longest from
  // and rendered muted, the new `to` rendered green.
  if (report.dependencyUpgrades.length > 0) {
    const nameWidth = Math.max(...report.dependencyUpgrades.map((change) => change.name.length));
    const fromWidth = Math.max(
      ...report.dependencyUpgrades.map((change) => (change.from ?? '').length),
    );
    log(`${styleText('gray', '•')} Dependencies:`);
    for (const change of report.dependencyUpgrades) {
      const name = change.name.padEnd(nameWidth);
      const from = muted((change.from ?? '').padEnd(fromWidth));
      const to = styleText('green', change.to);
      log(`    ${name}  ${from} → ${to}`);
    }
  }
  // Gate the green success line on the FINAL install actually succeeding.
  // A nonzero duration could come from a successful pre-migration install
  // followed by a failed post-migration reinstall — in that case node_modules
  // is desynced and reporting success would mislead the user.
  if (finalInstallOk && installDurationMs > 0) {
    log(
      `${styleText('green', '✓')} Dependencies installed in ${formatDuration(installDurationMs)}`,
    );
  }
  if (configUpdates > 0 || report.rewrittenImportFileCount > 0) {
    const parts: Array<string> = [];
    if (configUpdates > 0) {
      parts.push(
        `${configUpdates} ${configUpdates === 1 ? 'config update' : 'config updates'} applied`,
      );
    }
    if (report.rewrittenImportFileCount > 0) {
      parts.push(
        `${report.rewrittenImportFileCount} ${
          report.rewrittenImportFileCount === 1 ? 'file had' : 'files had'
        } imports rewritten`,
      );
    }
    log(`${styleText('gray', '•')} ${parts.join(', ')}`);
  }
  if (report.preservedLintStagedConfig) {
    const { configPath, viteConfigPath } = report.preservedLintStagedConfig;
    log(
      `${styleText('gray', '•')} Kept ${displayRelative(configPath)} because ${displayRelative(viteConfigPath)} imports it, and \`vp staged\` uses the copy in \`staged\`.`,
    );
  }
  if (report.preservedUpstreamVitestImportFileCount > 0) {
    log(
      `${styleText('gray', '•')} Kept upstream \`vitest\` imports in ${report.preservedUpstreamVitestImportFileCount} ${
        report.preservedUpstreamVitestImportFileCount === 1 ? 'file' : 'files'
      } for @nuxt/test-utils compatibility`,
    );
  }
  if (report.eslintMigrated) {
    log(`${styleText('gray', '•')} ESLint rules migrated to Oxlint`);
  }
  for (const name of new Set(report.eslintPeers.map((peer) => peer.name))) {
    const plugins = new Set(
      report.eslintPeers.flatMap((peer) => (peer.name === name ? peer.plugins : [])),
    );
    log(
      `${styleText('gray', '•')} Kept ${name} as a peer dependency of Oxlint JS plugins: ${[...plugins].join(', ')}`,
    );
  }
  if (report.prettierMigrated) {
    log(`${styleText('gray', '•')} Prettier migrated to Oxfmt`);
  }
  if (report.tsupMigrated) {
    log(`${styleText('gray', '•')} tsup config migrated to tsdown (\`vp pack\`)`);
  }
  if (report.tsxMigrated) {
    log(`${styleText('gray', '•')} tsx scripts migrated to Vite+`);
  }
  if (report.oxnodeMigrated) {
    log(`${styleText('gray', '•')} oxnode scripts migrated to Vite+`);
  }
  if (report.tsNodeMigrated) {
    log(`${styleText('gray', '•')} ts-node scripts migrated to Vite+`);
  }
  if (report.varlockMigrated) {
    log(
      `${styleText('gray', '•')} varlock setup migrated to Vite+ (\`vp dotenv\`): run \`vp dotenv init\` next to .env.schema to set up its types file`,
    );
  }
  if (report.nodeVersionFileMigrated) {
    log(`${styleText('gray', '•')} Node version manager file migrated to .node-version`);
  }
  const setupVpFileCount = report.setupVpVersionUpdatedFileCount;
  if (setupVpFileCount > 0) {
    const fileLabel = setupVpFileCount === 1 ? 'file' : 'files';
    log(
      `${styleText('gray', '•')} setup-vp updated to ${SETUP_VP_VERSION} in ${setupVpFileCount} GitHub Actions ${fileLabel}`,
    );
  }
  if (report.wrappedPluginConfigCount > 0) {
    log(
      `${styleText('gray', '•')} Inline Vite plugins wrapped with lazyPlugins for check/lint/fmt`,
    );
  }
  if (report.migratedTaskCacheConfigCount > 0) {
    log(`${styleText('gray', '•')} Task cache settings moved under \`cache\``);
  }
  if (report.switchedEsbuildMinifiers.length > 0) {
    log(
      `${styleText('gray', '•')} Minification switched from esbuild to ${builtInMinifiers(report.switchedEsbuildMinifiers)}`,
    );
  }
  if (report.addedEsbuildDependency) {
    log(`${styleText('gray', '•')} esbuild added to devDependencies for esbuild minification`);
  }
  if (report.gitHooksConfigured) {
    log(`${styleText('gray', '•')} Git hooks configured`);
  }
  if (report.frameworkShimAdded) {
    log(`${styleText('gray', '•')} TypeScript shim added for framework component files`);
  }
  if (report.packageManagerBootstrapConfigured) {
    log(`${styleText('gray', '•')} Package manager settings configured`);
  }
  if (report.vitePeerDependencyRuleRemoved) {
    log(
      `${styleText('gray', '•')} Removed \`vite\` from pnpm peerDependencyRules: the core version now matches the bundled Vite`,
    );
  }
  if (report.vitestPeerDependencyRuleRemoved) {
    log(
      `${styleText('gray', '•')} Removed \`vitest\` from pnpm peerDependencyRules: the managed \`vitest\` is pinned to the real bundled Vitest version`,
    );
  }
  if (suggestFullMigration) {
    log(FULL_MIGRATION_HINT);
  }
  const pendingBuildsWarning = formatPendingBuildsWarning(report.pendingBuilds, packageManager);
  showMigrationWarnings(
    pendingBuildsWarning ? [...report.warnings, pendingBuildsWarning] : report.warnings,
  );
  if (report.manualSteps.length > 0) {
    log(`${styleText('blue', '→')} Manual follow-up:`);
    for (const step of report.manualSteps) {
      log(`  - ${step.replaceAll('\n', '\n    ')}`);
    }
  }
}

function showMigrationWarnings(warnings: ReadonlyArray<string>): void {
  if (warnings.length === 0) {
    return;
  }
  log(`${styleText('yellow', '!')} Warnings:`);
  for (const warning of warnings) {
    log(`  - ${warning}`);
  }
}

function completeVitestV5Migration(plan: VitestV5MigrationPlan, report: MigrationReport) {
  const findings = finishVitestV5Migration(plan);
  report.warnings = report.warnings.filter((warning) => !warning.startsWith('Vitest v5:'));
  const summary = formatVitestV5Findings({ rootDir: plan.rootDir, findings });
  if (summary) {
    addMigrationWarning(report, summary);
  }
}

/**
 * Run `vp install` for the migration. Migration applies the hook and agent
 * choices itself, so the project's lifecycle scripts must not set them up.
 * Pass `refreshLockfile` after the migration rewrites overrides, catalogs, or
 * dependencies: the lockfile is then stale, pnpm and Yarn default to a frozen
 * lockfile under CI, and npm and Bun need `--force` to re-resolve.
 */
async function runMigrationInstall(
  workspace: WorkspaceInfoOptional,
  interactive: boolean,
  packageManager: PackageManager | undefined,
  options:
    | { refreshLockfile: false; skip: boolean }
    | { refreshLockfile: true; typeScriptPinDirs: ReadonlyArray<string> },
): Promise<CommandRunSummary> {
  if (!options.refreshLockfile && options.skip) {
    return { status: 'skipped', durationMs: 0 };
  }
  let installArgs: Array<string> | undefined;
  if (options.refreshLockfile) {
    installArgs =
      packageManager === PackageManager.npm || packageManager === PackageManager.bun
        ? ['--force']
        : ['--no-frozen-lockfile'];
  }
  // A skipped install still reconciles the preview registry, but must not move packages or prune the lockfile.
  const preparation =
    options.refreshLockfile && packageManager === PackageManager.npm && !process.env.VP_SKIP_INSTALL
      ? prepareNpmReinstall(
          workspace.rootDir,
          getWorkspaceProjectPaths(workspace),
          options.typeScriptPinDirs,
        )
      : undefined;
  let summary: CommandRunSummary | undefined;
  try {
    summary = await runViteInstall(workspace.rootDir, interactive, installArgs, {
      silent: true,
      packageManager,
      // Migration can change which release `trustPolicy` blocks, so only the last install explains it.
      explainTrustPolicy: options.refreshLockfile && packageManager === PackageManager.pnpm,
      skipLifecycleSetup: true,
    });
    return summary;
  } finally {
    if (summary?.status === 'installed') {
      preparation?.commit();
    } else {
      preparation?.restore();
    }
  }
}

function applyRefreshedVitestV5Migration(plan: VitestV5MigrationPlan): VitestV5MigrationPlan {
  const refreshed = refreshVitestV5Migration(plan);
  if (refreshed.findings.some((finding) => finding.severity === 'block')) {
    promptLog.warn(formatVitestV5Findings(refreshed));
    cancelAndExit(
      'Resolve the blocking Vitest v5 findings, then re-run `vp migrate`. Earlier setup steps may have changed project files; Vitest v5 edits were not applied.',
      1,
    );
  }
  applyVitestV5Migration(refreshed);
  return refreshed;
}

async function executeMigrationPlan(
  workspaceInfoOptional: WorkspaceInfoOptional,
  plan: MigrationPlan,
  interactive: boolean,
  vitestV5Plan: VitestV5MigrationPlan,
  preExistingChangedPaths?: ReadonlySet<string>,
): Promise<{
  installDurationMs: number;
  finalInstallOk: boolean;
  packageManagerVersion: string;
  report: MigrationReport;
}> {
  const report = createMigrationReport();
  report.warnings.push(
    ...detectMigrationWarnings(workspaceInfoOptional.rootDir, workspaceInfoOptional.packages),
  );
  const migrationProgress = interactive ? promptSpinner({ indicator: 'timer' }) : undefined;
  let migrationProgressStarted = false;
  const updateMigrationProgress = (message: string) => {
    if (!migrationProgress) {
      return;
    }
    if (migrationProgressStarted) {
      migrationProgress.message(message);
      return;
    }
    migrationProgress.start(message);
    migrationProgressStarted = true;
  };
  const clearMigrationProgress = () => {
    if (migrationProgress && migrationProgressStarted) {
      migrationProgress.clear();
      migrationProgressStarted = false;
    }
  };
  const failMigrationProgress = (message: string) => {
    if (migrationProgress && migrationProgressStarted) {
      migrationProgress.error(message);
      migrationProgressStarted = false;
    }
  };

  // Runtime pins must be usable before package-manager or tool migration commands.
  applyVitestV5NodeMigration(vitestV5Plan);

  // 1. Download package manager + version validation
  const downloadResult = await downloadSupportedPackageManager({
    workspace: workspaceInfoOptional,
    packageManager: plan.packageManager,
    interactive,
    updateMigrationProgress,
    failMigrationProgress,
  });
  const workspaceInfo: WorkspaceInfo = {
    ...workspaceInfoOptional,
    packageManager: plan.packageManager,
    downloadPackageManager: downloadResult,
  };

  if (plan.convertYarnPnp) {
    updateMigrationProgress('Configuring Yarn node-modules mode');
    report.packageManagerBootstrapConfigured = configureYarnNodeModulesMode(workspaceInfo.rootDir);
    if (report.packageManagerBootstrapConfigured) {
      promptLog.success('✔ Switched Yarn to node-modules mode');
    }
  }

  // 3. Migrate node version manager file → .node-version (independent of vite version)
  if (plan.migrateNodeVersionFile && plan.nodeVersionDetection) {
    updateMigrationProgress('Migrating node version file');
    // The compatibility pass may have upgraded the selected Volta pin.
    const detection = detectNodeVersionManagerFile(workspaceInfo.rootDir);
    if (detection) {
      migrateNodeVersionManagerFile(workspaceInfo.rootDir, detection, report);
    }
  }

  updateMigrationProgress('Updating setup-vp workflows');
  migrateSetupVpVersion(workspaceInfo.rootDir, report);

  // 4. Run vp install to ensure the project is ready, unless installing against
  // the pre-migration package.json would prune the running CLI from node_modules.
  const skipInitialInstall = wouldPreMigrationInstallPruneRunningCli(
    workspaceInfo,
    import.meta.filename,
  );
  if (!skipInitialInstall) {
    updateMigrationProgress('Installing dependencies');
  }
  const initialInstallSummary = await runMigrationInstall(
    workspaceInfo,
    interactive,
    workspaceInfo.packageManager,
    { refreshLockfile: false, skip: skipInitialInstall },
  );

  const importRuleConfig = await resolveImportRuleConfig(workspaceInfo.rootDir, report);

  // 4. Check that migration supports the installed Vite, Vitest and electron-vite
  updateMigrationProgress('Validating toolchain');
  const isViteSupported =
    onlyVitePress1UsesOldVite(
      workspaceInfo.rootDir,
      workspaceInfo.packageManager,
      workspaceInfo.downloadPackageManager.version,
      workspaceInfo.packages,
    ) || checkViteVersion(workspaceInfo.rootDir);
  const isVitestSupported = checkVitestVersion(workspaceInfo.rootDir);
  const isElectronViteSupported = checkElectronViteVersion(getWorkspaceProjectPaths(workspaceInfo));
  if (!isViteSupported || !isVitestSupported || !isElectronViteSupported) {
    failMigrationProgress('Migration failed');
    cancelAndExit('Vite+ cannot automatically migrate this project yet.', 1);
  }

  await fixBaseUrlForWorkspace(workspaceInfo, plan.fixBaseUrl, updateMigrationProgress, report);

  // 6. ESLint → Oxlint migration (before main rewrite so .oxlintrc.json gets picked up)
  if (plan.migrateEslint && !keepsEslint(workspaceInfo, report)) {
    updateMigrationProgress('Migrating ESLint');
    const eslintOk = await migrateEslintToOxlint(
      workspaceInfo.rootDir,
      interactive,
      plan.eslintConfigFile,
      workspaceInfo.packages,
      { silent: true, report },
    );
    if (!eslintOk) {
      failMigrationProgress('Migration failed');
      cancelAndExit('ESLint migration failed. Fix the issue and re-run `vp migrate`.', 1);
    }
  }

  // 5b. Prettier → Oxfmt migration (before main rewrite so .oxfmtrc.json gets picked up)
  if (plan.migratePrettier) {
    updateMigrationProgress('Migrating Prettier');
    const prettierResult = await migratePrettierToOxfmt(
      workspaceInfo.rootDir,
      interactive,
      plan.prettierConfigFile,
      workspaceInfo.packages,
      { silent: true, report },
    );
    if (prettierResult === 'failed') {
      failMigrationProgress('Migration failed');
      cancelAndExit('Prettier migration failed. Fix the issue and re-run `vp migrate`.', 1);
    }
  }
  report.prettierConfigKept =
    plan.hasPrettierDependency && !!plan.prettierConfigFile && !report.prettierMigrated;

  // 6b. tsup → tsdown migration (before main rewrite so tsdown.config.* gets picked up)
  if (plan.migrateTsup) {
    updateMigrationProgress('Migrating tsup');
    const tsupOk = await migrateTsupToTsdown(
      workspaceInfo.rootDir,
      interactive,
      plan.packageManager,
      plan.tsupConfigFile,
      workspaceInfo.packages,
      { silent: true, report },
    );
    if (!tsupOk) {
      failMigrationProgress('Migration failed');
      cancelAndExit('Complete the tsup migration manually, then re-run `vp migrate`.', 1);
    }
  }

  // Preserve lint-staged and the tools that the hooks run whenever hook setup is
  // disabled/unsafe or existing project-owned hooks remain authoritative.
  const skipStagedMigration = shouldSkipStagedMigrationForHooks(
    workspaceInfo.rootDir,
    plan.shouldSetupHooks,
    plan.packageManager,
    workspaceInfo.packages,
  );

  // 6c. tsx → vpx (before main rewrite so rewritten lint-staged tasks get merged)
  const runnerOptions = { keepsHooks: skipStagedMigration };
  if (plan.migrateTsx) {
    updateMigrationProgress('Migrating tsx scripts');
    migrateTsxToVpx(workspaceInfo.rootDir, workspaceInfo.packages, report, runnerOptions);
  }
  if (plan.migrateOxnode) {
    updateMigrationProgress('Migrating oxnode scripts');
    migrateOxnodeToVpx(workspaceInfo.rootDir, workspaceInfo.packages, report, runnerOptions);
  }
  if (plan.migrateTsNode) {
    updateMigrationProgress('Migrating ts-node scripts');
    migrateTsNodeToVpx(workspaceInfo.rootDir, workspaceInfo.packages, report, runnerOptions);
  }

  // Earlier setup and tool migrations can abort or change the preflight inputs.
  // Only now apply Vitest compatibility edits, using the original runner version.
  vitestV5Plan = applyRefreshedVitestV5Migration(vitestV5Plan);

  // 6d. Check for Rolldown-incompatible config patterns (root + workspace
  // packages). The esbuild minifier switch edits Vite configs, so it runs after
  // the last step that can stop the migration: a re-run then still finds the
  // esbuild minifiers. It runs before the rewrite changes the config imports.
  await checkWorkspaceRolldownCompatibility(
    workspaceInfo,
    report,
    updateMigrationProgress,
    plan.esbuildMinifiers,
  );

  // 7. Rewrite configs
  updateMigrationProgress('Rewriting configs');
  report.warnings.push(...migrateNativePreviewPack(workspaceInfo, report).warnings);
  const typeScriptPinDirs = upgradeTypeScriptPrereleasePins(workspaceInfo, report);
  if (workspaceInfo.isMonorepo) {
    rewriteMonorepo(workspaceInfo, skipStagedMigration, true, report, importRuleConfig);
  } else {
    rewriteStandaloneProject(
      workspaceInfo.rootDir,
      workspaceInfo,
      skipStagedMigration,
      true,
      report,
      importRuleConfig,
    );
  }

  // 7b. varlock Vite integration → the integration that Vite+ adds. The rewrite
  // decides which configs get the `defineConfig` of `vite-plus`.
  if (plan.migrateVarlock) {
    updateMigrationProgress('Migrating varlock');
    migrateVarlockToVitePlus(workspaceInfo.rootDir, workspaceInfo.packages, report, workspaceInfo);
  }

  if (plan.renovateConfigPath) {
    await addVitePlusRenovatePreset(plan.renovateConfigPath);
  }

  clearMigrationProgress();

  // 8. Install git hooks
  if (plan.shouldSetupHooks) {
    updateMigrationProgress('Configuring git hooks');
    installGitHooks(
      workspaceInfo.rootDir,
      true,
      report,
      { packageManager: plan.packageManager, packageManagerVersion: downloadResult.version },
      workspaceInfo.packages,
    );
  }

  // 9. Write agent instructions (using pre-resolved decisions)
  updateMigrationProgress('Writing agent instructions');
  await writeAgentInstructions({
    projectRoot: workspaceInfo.rootDir,
    targetPaths: plan.selectedAgentTargetPaths,
    interactive,
    conflictDecisions: plan.agentConflictDecisions,
    silent: true,
  });

  // 10. Write editor configs (using pre-resolved decisions)
  updateMigrationProgress('Writing editor configs');
  await writeEditorConfigs({
    projectRoot: workspaceInfo.rootDir,
    editorId: plan.selectedEditor,
    interactive,
    conflictDecisions: plan.editorConflictDecisions,
    silent: true,
    packageManager: plan.packageManager,
  });

  // 11. Add framework shims if requested
  addFrameworkShimsForWorkspace(
    workspaceInfo.rootDir,
    plan.frameworkShimFrameworks,
    workspaceInfo.packages,
    report,
    updateMigrationProgress,
  );

  // 12. Reinstall after migration
  updateMigrationProgress('Installing dependencies');
  const finalInstallSummary = await runMigrationInstall(
    workspaceInfo,
    interactive,
    workspaceInfo.packageManager,
    { refreshLockfile: true, typeScriptPinDirs },
  );

  clearMigrationProgress();
  // Summarize Vitest v5 findings after installing dependencies so the report can
  // point to the project's local node_modules/vite-plus/docs/... guide offline.
  completeVitestV5Migration(vitestV5Plan, report);
  // Process the initial install first so the final install's exit code "wins":
  // if the initial install failed but the final install succeeded, the
  // migration should still report success (exit 0). The initial call opts out
  // of exitCode propagation; only the final call may flip process.exitCode.
  const initialInstallDurationMs = handleInstallResult(
    initialInstallSummary,
    workspaceInfo.rootDir,
    report,
    { propagateExitCode: false },
  );
  const finalInstallDurationMs = handleInstallResult(
    finalInstallSummary,
    workspaceInfo.rootDir,
    report,
  );
  await reconcilePendingBuilds(
    finalInstallSummary,
    report,
    workspaceInfo.packageManager,
    workspaceInfo.rootDir,
  );
  if (
    finalInstallSummary.status === 'installed' &&
    canFormatWithOxfmt(plan.hasPrettierDependency, report.prettierMigrated) &&
    !keepsOxfmt(workspaceInfo)
  ) {
    await formatMigratedProject(workspaceInfo.rootDir, interactive, report, {
      excludedPaths: preExistingChangedPaths,
    });
  }
  return {
    installDurationMs: initialInstallDurationMs + finalInstallDurationMs,
    finalInstallOk: finalInstallSummary.status === 'installed',
    packageManagerVersion: downloadResult.version,
    report,
  };
}

async function main(projectPath: string, options: MigrationOptions): Promise<MigrationReport> {
  printHeader();

  if (!fs.existsSync(path.join(projectPath, 'package.json'))) {
    const target = displayRelative(projectPath) || '.';
    cancelAndExit(
      `Cannot migrate ${target}: no package.json found. Run vp migrate from a project root or pass its path explicitly.`,
      1,
    );
  }

  let workspaceInfoOptional = await detectWorkspace(projectPath);
  if (
    workspaceInfoOptional.isMonorepo &&
    path.resolve(projectPath) !== path.resolve(workspaceInfoOptional.rootDir)
  ) {
    cancelAndExit(
      `Vite+ cannot migrate a workspace member. Run \`vp migrate\` from the workspace root at ${workspaceInfoOptional.rootDir}.`,
      1,
    );
  }
  const initialDependencies = collectProjectDependencyNames(
    workspaceInfoOptional.rootDir,
    workspaceInfoOptional.packages,
  );
  const initialChangedPaths = await collectChangedFormatPaths(workspaceInfoOptional.rootDir);
  const preExistingChangedPaths = initialChangedPaths ? new Set(initialChangedPaths) : undefined;
  const resolvedPackageManager = workspaceInfoOptional.packageManager ?? 'unknown';
  let vitestV5Plan = planVitestV5Migration(workspaceInfoOptional);
  const vitestV5Preflight = formatVitestV5Findings(vitestV5Plan);
  if (vitestV5Plan.findings.some((finding) => finding.severity === 'block')) {
    promptLog.warn(vitestV5Preflight);
    cancelAndExit(
      'Resolve the blocking Vitest v5 findings, then re-run `vp migrate`. No project files were changed.',
      1,
    );
  }

  // Early return if already using Vite+ (only finalization/setup migrations may be needed)
  // In force-override mode (file: tgz overrides), skip this check and run full migration
  const rootPkg = readNearestPackageJson(workspaceInfoOptional.rootDir) as
    | (PackageDependencies & { packageManager?: unknown; devEngines?: unknown })
    | null;
  if (workspaceInfoOptional.packageManager && !hasPackageManagerDeclaration(rootPkg)) {
    promptLog.warn(
      `No package manager is declared in package.json; using ${workspaceInfoOptional.packageManager} for this migration without adding a pin. Run \`vp env pin\` to declare it explicitly.`,
    );
  }
  const alreadyUsesVitePlus = hasVitePlusDependency(rootPkg);
  const fullSetup = !alreadyUsesVitePlus || options.full === true;
  const isUpgrade = alreadyUsesVitePlus && !isForceOverrideMode();
  // An upgrade leaves these configs alone, and `--full` moves only the root ones.
  if (!isUpgrade || fullSetup) {
    cancelOnOxcConfigConflicts(
      isUpgrade ? [workspaceInfoOptional.rootDir] : getWorkspaceProjectPaths(workspaceInfoOptional),
    );
  }
  if (isUpgrade) {
    // An up-to-date project must not need a Yarn launcher. Ask it for the `yarnPath`
    // release here only if the release decides on Plug'n'Play, the default since
    // Yarn 2, or if the project files change next.
    if (
      vitestV5NeedsMigration(vitestV5Plan) ||
      detectYarnPnpMode(workspaceInfoOptional.rootDir, 'latest')
    ) {
      workspaceInfoOptional = await withYarnPathVersion(workspaceInfoOptional, options.interactive);
    }
    // Runs with the detected package manager, which may be undefined for an
    // existing Vite+ project that has no lockfile/`packageManager` pin. In that
    // case `confirmYarnNodeModulesMode` no-ops here and the guard is re-run
    // below once the package manager is actually resolved.
    let convertYarnPnp = await confirmYarnNodeModulesMode(
      workspaceInfoOptional.rootDir,
      workspaceInfoOptional.packageManager,
      workspaceInfoOptional.packageManagerVersion,
      options.interactive,
    );
    let didMigrate = vitestV5NeedsMigration(vitestV5Plan);
    const nodeUpgrades = applyVitestV5NodeMigration(vitestV5Plan);
    let installDurationMs = 0;
    let finalInstallOk = true;
    let canFormatMigratedProject = !process.env.VP_SKIP_INSTALL;
    const report = createMigrationReport();
    // Only --full opts existing projects into tool migration advice.
    const migrationWarnings = options.full
      ? detectMigrationWarnings(workspaceInfoOptional.rootDir, workspaceInfoOptional.packages)
      : [];
    // Report reviews at the end with updated locations. Keep them out of the
    // report until then so review-only items do not force an up-to-date project
    // through dependency reconciliation on every run.
    const migrationProgress = options.interactive
      ? promptSpinner({ indicator: 'timer' })
      : undefined;
    let migrationProgressStarted = false;
    const updateMigrationProgress = (message: string) => {
      if (!migrationProgress) {
        return;
      }
      if (migrationProgressStarted) {
        migrationProgress.message(message);
        return;
      }
      migrationProgress.start(message);
      migrationProgressStarted = true;
    };
    const clearMigrationProgress = () => {
      if (migrationProgress && migrationProgressStarted) {
        migrationProgress.clear();
        migrationProgressStarted = false;
      }
    };
    const failMigrationProgress = (message: string) => {
      if (migrationProgress && migrationProgressStarted) {
        migrationProgress.error(message);
        migrationProgressStarted = false;
      }
    };

    // The type checks in the lint block depend on `baseUrl`, so repair it before a config is
    // connected.
    const hasBaseUrl = fullSetup && hasBaseUrlInWorkspace(workspaceInfoOptional);
    const baseUrlFixes = hasBaseUrl
      ? await fixBaseUrlForWorkspace(
          workspaceInfoOptional,
          await confirmBaseUrlFix(options.interactive),
          updateMigrationProgress,
          report,
        )
      : [];
    didMigrate ||= baseUrlFixes.length > 0;
    // A connected config no longer needs the standalone tool, so this comes before the scan for
    // preserved imports.
    if (fullSetup && connectOxcConfigs([workspaceInfoOptional.rootDir], true, report)) {
      didMigrate = true;
    }
    // A cancelled prompt must not leave a repaired project without these defaults.
    for (const projectPath of baseUrlFixes) {
      injectLintTypeCheckDefaults(projectPath, true, report);
    }

    updateMigrationProgress('Reading lint configuration');
    // Find the packages that supply preserved imports before bootstrap changes their
    // manifests. If the config needs missing dependencies, retry after the normal install.
    const importRuleConfig = await tryResolveImportRuleConfig(workspaceInfoOptional.rootDir);
    let retainedImportDependencies = collectRetainedImportDependencies(
      workspaceInfoOptional,
      importRuleConfig,
      report,
      { merges: fullSetup ? 'root' : 'pending' },
    );
    const { keptTools } = retainedImportDependencies;
    const pendingCoreMigration = detectPendingCoreMigration(workspaceInfoOptional, keptTools);
    // The system package manager can be older than the latest release, and then
    // need other settings.
    workspaceInfoOptional = await withSystemPackageManagerVersion(workspaceInfoOptional);
    let packageManager = workspaceInfoOptional.packageManager;
    let downloadedPackageManager: WorkspaceInfo['downloadPackageManager'] | undefined;
    let packageManagerVersion = workspaceInfoOptional.hasUnknownPackageManagerVersion
      ? UNKNOWN_PACKAGE_MANAGER_VERSION
      : workspaceInfoOptional.packageManagerVersion;
    const bootstrapPending = (dependencies: RetainedImportDependencies) =>
      detectVitePlusBootstrapPending(
        workspaceInfoOptional.rootDir,
        packageManager,
        workspaceInfoOptional.packages,
        packageManagerVersion,
        dependencies,
      );
    let vitePlusBootstrapPending = bootstrapPending(retainedImportDependencies);
    if (vitePlusBootstrapPending) {
      workspaceInfoOptional = await withYarnPathVersion(workspaceInfoOptional, options.interactive);
      if (workspaceInfoOptional.downloadPackageManager) {
        // The `yarnPath` release can need other settings than the recorded Yarn.
        packageManagerVersion = workspaceInfoOptional.packageManagerVersion;
        vitePlusBootstrapPending = bootstrapPending(retainedImportDependencies);
      }
    }
    async function ensureExistingPackageManager() {
      packageManager ??= await selectPackageManager(
        options.interactive,
        true,
        workspaceInfoOptional.rootDir,
      );
      downloadedPackageManager ??= await downloadSupportedPackageManager({
        workspace: workspaceInfoOptional,
        packageManager,
        interactive: options.interactive,
        updateMigrationProgress,
        failMigrationProgress,
      });
      packageManagerVersion = downloadedPackageManager.version;
      return { packageManager, downloadPackageManager: downloadedPackageManager };
    }

    if (vitePlusBootstrapPending) {
      await ensureExistingPackageManager();
    }
    const checkedPackageManagerVersion = packageManagerVersion;

    updateMigrationProgress('Updating setup-vp workflows');
    if (migrateSetupVpVersion(workspaceInfoOptional.rootDir, report).length > 0) {
      didMigrate = true;
    }

    // The package-manager download above starts the "Preparing migration"
    // spinner. Stop it before gathering interactive decisions below: a live
    // spinner keeps re-rendering its timer line over the prompts and corrupts
    // them (the spinner is restarted for the bootstrap/install phase).
    clearMigrationProgress();

    // The early guard ran before the package manager was resolved. If it was
    // only determined to be Yarn afterwards (e.g. selected because the project
    // had no detectable manager), re-run the guard so a `YARN_NODE_LINKER=pnp`
    // override is still rejected instead of silently writing config for an
    // unsupported PnP layout.
    if (
      !convertYarnPnp &&
      workspaceInfoOptional.packageManager === undefined &&
      packageManager === PackageManager.yarn
    ) {
      convertYarnPnp = await confirmYarnNodeModulesMode(
        workspaceInfoOptional.rootDir,
        packageManager,
        packageManagerVersion,
        options.interactive,
      );
    }

    // Capture the toolchain version changes BEFORE the reconcile mutates the
    // manifest, so the `from` values still reflect the pre-migration versions
    // (raw vite is read from the untouched node_modules).
    report.dependencyUpgrades = await collectToolchainVersionChanges(
      workspaceInfoOptional.rootDir,
      retainedImportDependencies.vitest.has(workspaceInfoOptional.rootDir),
    );
    const oxlintOwnerDirs = collectOxlintOwnerDirs(
      workspaceInfoOptional.rootDir,
      workspaceInfoOptional.packages,
    );

    // finalizeCoreMigrationForExistingVitePlus rewrites Vite/Vitest imports across
    // every workspace package via a synchronous native directory walk; on a large
    // monorepo it is the slowest phase (several seconds) and blocks the event loop,
    // so surface it first instead of leaving the spinner silent. The spinner paints
    // this message synchronously on start(), before the walk begins.
    updateMigrationProgress('Rewriting toolchain imports across the workspace');
    // A clean checkout has no installed tool manifests. Decide after the install.
    let nativePreview = migrateNativePreviewPack(workspaceInfoOptional, report, {
      deferUnchecked: true,
      convertYarnPnp,
    });
    const typeScriptPinDirs = upgradeTypeScriptPrereleasePins(workspaceInfoOptional, report);
    const coreMigrationResult = finalizeCoreMigrationForExistingVitePlus(
      workspaceInfoOptional,
      true,
      report,
      pendingCoreMigration,
      importRuleConfig,
      keptTools,
    );
    if (packageManagerVersion !== UNKNOWN_PACKAGE_MANAGER_VERSION) {
      keepVitePress1Vite(
        workspaceInfoOptional.rootDir,
        packageManager,
        packageManagerVersion,
        workspaceInfoOptional.packages,
        { dryRun: true, manualWarnings: coreMigrationResult.manualWarnings },
      );
    }
    if (
      nativePreview.changed ||
      nativePreview.deferred ||
      typeScriptPinDirs.length > 0 ||
      coreMigrationResult.dependencies ||
      coreMigrationResult.scripts ||
      coreMigrationResult.tsconfigTypes ||
      coreMigrationResult.imports ||
      coreMigrationResult.tsdownConfig ||
      coreMigrationResult.taskCacheConfig
    ) {
      didMigrate = true;
    }

    if (
      retryPreservedOxlintConfigs(
        workspaceInfoOptional.rootDir,
        true,
        report,
        workspaceInfoOptional.packages,
      )
    ) {
      didMigrate = true;
    }

    function updateRouteTreeIgnores(): void {
      if (!fullSetup || !workspaceInfoOptional.isMonorepo) {
        return;
      }
      const { rootDir, packages } = workspaceInfoOptional;
      const dependencies = collectProjectDependencyNames(rootDir, packages);
      if (ignoreTanStackRouteTrees(workspaceInfoOptional, dependencies, true, report)) {
        didMigrate = true;
      }
    }

    // Route trees can be the only pending change. A baseUrl repair already
    // prevents the early return and can create root or package lint settings.
    if (!hasBaseUrl) {
      updateRouteTreeIgnores();
    }

    // finalizeCore has finished; stop the spinner before the interactive setup
    // prompts below (collectMigrationSetupPlan / framework shims, in --full mode)
    // so they don't render on top of the still-running progress line.
    clearMigrationProgress();

    // On an existing Vite+ project, `vp migrate` only upgrades the toolchain
    // version. The full setup bucket (hooks, editor, agent files, ESLint/Prettier
    // migration, framework shims, tsconfig baseUrl, .node-version) runs only with
    // `--full`; the per-action flags (--hooks/--agent/--editor) still opt into a
    // single action without `--full`.
    const renovateConfigPath = fullSetup
      ? await confirmRenovatePreset(workspaceInfoOptional.rootDir, options.interactive)
      : undefined;
    // Hint at `--full` only on a bare upgrade that left setup actions on the
    // table. Suppress it when the user passed an explicit per-action flag
    // (--hooks/--agent/--editor): that ran the action they asked for, so a
    // "Skipped ... hooks ... setup" line would contradict the action above it.
    // Count only runner uses that `--full` changes: a use that it keeps with a
    // warning would print the hint on every run.
    const skippedSetupCandidates =
      !fullSetup &&
      !hasExplicitExistingVitePlusSetupRequest(options) &&
      hasExistingVitePlusMigrationCandidates(workspaceInfoOptional, options, {
        includeKeptUses: false,
      });

    const configArgs = createMigrationReport();
    if (fullSetup) {
      // An earlier run that stopped can have connected a config and left these arguments.
      const projectPaths = getWorkspaceProjectPaths(workspaceInfoOptional);
      didMigrate = rewriteOxcConfigArgs(projectPaths, configArgs) || didMigrate;
    }

    const alreadyUpToDate =
      !didMigrate &&
      importRuleConfig !== null &&
      !convertYarnPnp &&
      !renovateConfigPath &&
      report.warnings.length === 0 &&
      !vitePlusBootstrapPending &&
      !(fullSetup
        ? hasExistingVitePlusMigrationCandidates(workspaceInfoOptional, options)
        : hasExplicitExistingVitePlusSetupRequest(options));
    report.warnings.push(...migrationWarnings, ...nativePreview.warnings, ...configArgs.warnings);
    for (const warning of coreMigrationResult.manualWarnings) {
      addMigrationWarning(report, warning);
    }
    if (alreadyUpToDate && packageManager === PackageManager.pnpm) {
      const previous = report.warnings.length;
      rewriteReleaseAgeExclusions(workspaceInfoOptional.rootDir, packageManager, {
        dryRun: true,
        report,
        pnpmVersion: packageManagerVersion,
      });
      report.warnings.slice(previous).forEach((warning) => promptLog.warn(warning));
    }
    if (alreadyUpToDate) {
      showMigrationWarnings(migrationWarnings);
      if (vitestV5Preflight) {
        addMigrationWarning(report, vitestV5Preflight);
        promptLog.warn(vitestV5Preflight);
      }
      for (const warning of [
        ...coreMigrationResult.manualWarnings,
        ...nativePreview.warnings,
        ...configArgs.warnings,
      ]) {
        promptLog.warn(warning);
      }
      if (skippedSetupCandidates) {
        log(FULL_MIGRATION_HINT);
      }
      promptOutro(`This project is already using Vite+! ${accent('Happy coding!')}`);
      return report;
    }

    const setupOptions = getExistingVitePlusSetupOptions(options, fullSetup);
    const plan = await collectMigrationSetupPlan(
      workspaceInfoOptional.rootDir,
      packageManager,
      setupOptions,
      workspaceInfoOptional.packages,
      fullSetup,
    );
    const frameworkShimFrameworks = fullSetup
      ? await collectFrameworkShimFrameworks(
          workspaceInfoOptional.rootDir,
          options,
          workspaceInfoOptional.packages,
        )
      : undefined;

    // Runtime metadata can participate in the package manager's lockfile.
    let needsInstall =
      nativePreview.changed ||
      !!nativePreview.deferred ||
      typeScriptPinDirs.length > 0 ||
      coreMigrationResult.dependencies ||
      nodeUpgrades > 0;
    async function reconcileBootstrap(dependencies: RetainedImportDependencies): Promise<boolean> {
      const resolved = await ensureExistingPackageManager();
      updateMigrationProgress('Configuring package manager');
      return ensureVitePlusBootstrap(
        { ...workspaceInfoOptional, ...resolved },
        report,
        dependencies,
      ).changed;
    }
    if (vitePlusBootstrapPending && (await reconcileBootstrap(retainedImportDependencies))) {
      didMigrate = true;
      needsInstall = true;
    }

    if (hasBaseUrl) {
      updateRouteTreeIgnores();
    }
    clearMigrationProgress();

    let eslintMigrated = false;
    if (plan.migrateEslint && !keepsEslint(workspaceInfoOptional, report, keptTools)) {
      await ensureExistingPackageManager();
      updateMigrationProgress('Migrating ESLint');
      const eslintOk = await migrateEslintToOxlint(
        workspaceInfoOptional.rootDir,
        options.interactive,
        plan.eslintConfigFile,
        workspaceInfoOptional.packages,
        { silent: true, report },
      );
      if (!eslintOk) {
        clearMigrationProgress();
        cancelAndExit('ESLint migration failed. Fix the issue and re-run `vp migrate`.', 1);
      }
      eslintMigrated = true;
    }

    // Detect Prettier unconditionally so the formatting gate below skips Oxfmt on
    // a project that still uses Prettier, even on a bare (non-`--full`) upgrade
    // that rewrites imports/scripts. The Prettier MIGRATION itself stays in the
    // full-setup bucket.
    const prettierProject = detectPrettierProject(
      workspaceInfoOptional.rootDir,
      workspaceInfoOptional.packages,
    );
    let prettierMigrated = false;
    if (fullSetup) {
      if (prettierProject.hasDependency && prettierProject.configFile) {
        // Interactive only: stop any active spinner (e.g. "Migrating ESLint") so
        // it does not animate beneath the confirm prompt.
        if (options.interactive) {
          clearMigrationProgress();
        }
        const migratePrettier = await confirmPrettierMigration(options.interactive);
        if (migratePrettier) {
          await ensureExistingPackageManager();
          updateMigrationProgress('Migrating Prettier');
          const prettierResult = await migratePrettierToOxfmt(
            workspaceInfoOptional.rootDir,
            options.interactive,
            prettierProject.configFile,
            workspaceInfoOptional.packages,
            { silent: true, report },
          );
          if (prettierResult === 'failed') {
            clearMigrationProgress();
            cancelAndExit('Prettier migration failed. Fix the issue and re-run `vp migrate`.', 1);
          }
          prettierMigrated = prettierResult === 'migrated';
        }
        report.prettierConfigKept = !prettierMigrated;
      } else if (prettierProject.hasDependency) {
        warnPackageLevelPrettier(workspaceInfoOptional.rootDir, workspaceInfoOptional.packages);
      }
    }

    let tsupMigrated = false;
    if (fullSetup) {
      // Interactive only: stop any active spinner (e.g. "Migrating Prettier") so
      // it does not animate beneath the confirm prompt.
      if (options.interactive) {
        clearMigrationProgress();
      }
      const { migrateTsup, tsupConfigFile } = await collectTsupMigrationDecision(
        workspaceInfoOptional.rootDir,
        setupOptions,
        workspaceInfoOptional.packages,
      );
      if (migrateTsup) {
        const resolved = await ensureExistingPackageManager();
        updateMigrationProgress('Migrating tsup');
        const tsupOk = await migrateTsupToTsdown(
          workspaceInfoOptional.rootDir,
          options.interactive,
          resolved.packageManager,
          tsupConfigFile,
          workspaceInfoOptional.packages,
          { silent: true, report },
        );
        if (!tsupOk) {
          clearMigrationProgress();
          cancelAndExit('Complete the tsup migration manually, then re-run `vp migrate`.', 1);
        }
        tsupMigrated = true;
      }
    }

    const keepsHooks = shouldSkipStagedMigrationForHooks(
      workspaceInfoOptional.rootDir,
      plan.shouldSetupHooks,
      packageManager,
      workspaceInfoOptional.packages,
      keptTools,
    );
    if (
      fullSetup &&
      detectTsxProject(workspaceInfoOptional.rootDir, workspaceInfoOptional.packages)
    ) {
      // Interactive only: stop any active spinner so it does not animate beneath
      // the confirm prompt.
      if (options.interactive) {
        clearMigrationProgress();
      }
      if (await confirmTsxMigration(options.interactive)) {
        updateMigrationProgress('Migrating tsx scripts');
        const tsxResult = migrateTsxToVpx(
          workspaceInfoOptional.rootDir,
          workspaceInfoOptional.packages,
          report,
          { keepsHooks },
        );
        didMigrate ||= tsxResult.changed;
        needsInstall ||= tsxResult.dependencyRemoved;
      }
    }

    if (
      fullSetup &&
      detectOxnodeProject(workspaceInfoOptional.rootDir, workspaceInfoOptional.packages)
    ) {
      if (options.interactive) {
        clearMigrationProgress();
      }
      if (await confirmOxnodeMigration(options.interactive)) {
        updateMigrationProgress('Migrating oxnode scripts');
        const oxnodeResult = migrateOxnodeToVpx(
          workspaceInfoOptional.rootDir,
          workspaceInfoOptional.packages,
          report,
          { keepsHooks },
        );
        didMigrate ||= oxnodeResult.changed;
        needsInstall ||= oxnodeResult.dependencyRemoved;
      }
    }

    if (
      fullSetup &&
      detectTsNodeProject(workspaceInfoOptional.rootDir, workspaceInfoOptional.packages)
    ) {
      if (options.interactive) {
        clearMigrationProgress();
      }
      if (await confirmTsNodeMigration(options.interactive)) {
        updateMigrationProgress('Migrating ts-node scripts');
        const tsNodeResult = migrateTsNodeToVpx(
          workspaceInfoOptional.rootDir,
          workspaceInfoOptional.packages,
          report,
          { keepsHooks },
        );
        didMigrate ||= tsNodeResult.changed;
        needsInstall ||= tsNodeResult.dependencyRemoved;
      }
    }

    if (
      fullSetup &&
      detectVarlockProject(workspaceInfoOptional.rootDir, workspaceInfoOptional.packages)
    ) {
      if (options.interactive) {
        clearMigrationProgress();
      }
      if (await confirmVarlockMigration(options.interactive)) {
        updateMigrationProgress('Migrating varlock');
        const varlockResult = migrateVarlockToVitePlus(
          workspaceInfoOptional.rootDir,
          workspaceInfoOptional.packages,
          report,
          workspaceInfoOptional,
        );
        didMigrate ||= varlockResult.changed;
        needsInstall ||= varlockResult.dependencyChanged;
      }
    }

    // Check if node version manager file migration is needed (full setup only)
    if (fullSetup) {
      const nodeVersionDetection = detectNodeVersionManagerFile(workspaceInfoOptional.rootDir);
      if (nodeVersionDetection) {
        // Interactive only: stop any active spinner so it does not animate beneath
        // the confirm prompt.
        if (options.interactive) {
          clearMigrationProgress();
        }
        const confirmed = await confirmNodeVersionFileMigration(
          options.interactive,
          nodeVersionDetection,
        );
        if (
          confirmed &&
          migrateNodeVersionManagerFile(workspaceInfoOptional.rootDir, nodeVersionDetection, report)
        ) {
          didMigrate = true;
        }
      }
    }

    if (convertYarnPnp) {
      updateMigrationProgress('Configuring Yarn node-modules mode');
      const yarnPnpConverted = configureYarnNodeModulesMode(workspaceInfoOptional.rootDir);
      if (yarnPnpConverted) {
        promptLog.success('✔ Switched Yarn to node-modules mode');
        report.packageManagerBootstrapConfigured = true;
        didMigrate = true;
        needsInstall = true;
      }
    }

    if (
      addFrameworkShimsForWorkspace(
        workspaceInfoOptional.rootDir,
        frameworkShimFrameworks,
        workspaceInfoOptional.packages,
        report,
        updateMigrationProgress,
      )
    ) {
      didMigrate = true;
    }

    // As in the full migration, defer Vitest writes until tool migration gates pass.
    vitestV5Plan = applyRefreshedVitestV5Migration(vitestV5Plan);
    // A versioned dependency migration can be needed even when the generic
    // Vite+ bootstrap is already satisfied (for example a v4 community provider).
    needsInstall ||= vitestV5Plan.changes.some(({ file }) =>
      ['package.json', 'pnpm-workspace.yaml', '.yarnrc.yml'].includes(path.basename(file)),
    );

    // Merge configs and finalize newly migrated tools before formatting/reinstall.
    const hasStandaloneOxc =
      fullSetup && hasStandaloneOxcConfigs(workspaceInfoOptional, { includeConflicts: true });
    if (eslintMigrated || prettierMigrated || tsupMigrated || hasStandaloneOxc) {
      updateMigrationProgress('Rewriting configs');
      const fullConfigResult = finalizeExistingVitePlusFullConfigs(workspaceInfoOptional, {
        eslintMigrated,
        prettierMigrated,
        tsupMigrated,
        mergeStandaloneOxc: fullSetup,
        keepsHooks,
        report,
        importRuleConfig,
        oxlintOwnerDirs,
        keptTools,
      });
      if (fullConfigResult.changed) {
        didMigrate = true;
      }
      if (fullConfigResult.needsInstall) {
        needsInstall = true;
      }
      if (tsupMigrated) {
        // A script that ran tsup can now need tsdown.
        retainedImportDependencies = collectRetainedImportDependencies(
          workspaceInfoOptional,
          importRuleConfig,
          report,
          { rewritesScripts: false },
        );
      }
    }

    if (plan.shouldSetupHooks) {
      const manager = await ensureExistingPackageManager();
      updateMigrationProgress('Configuring git hooks');
      if (
        installGitHooks(
          workspaceInfoOptional.rootDir,
          true,
          report,
          {
            packageManager: manager.packageManager,
            packageManagerVersion: manager.downloadPackageManager.version,
          },
          workspaceInfoOptional.packages,
        )
      ) {
        didMigrate = true;
        needsInstall = true;
        // Only the replaced hooks and lint-staged commands can have needed a tool.
        retainedImportDependencies = collectRetainedImportDependencies(
          workspaceInfoOptional,
          importRuleConfig,
          report,
          { rewritesScripts: false },
        );
        if (bootstrapPending(retainedImportDependencies)) {
          await reconcileBootstrap(retainedImportDependencies);
        }
      }
    }

    // A step above, or the install, can be the first to resolve the package manager.
    // That also upgrades Yarn, and the new release needs its own settings.
    if (needsInstall) {
      await ensureExistingPackageManager();
    }
    if (
      packageManagerVersion !== checkedPackageManagerVersion &&
      bootstrapPending(retainedImportDependencies) &&
      (await reconcileBootstrap(retainedImportDependencies))
    ) {
      didMigrate = true;
      needsInstall = true;
    }
    if (
      didMigrate &&
      packageManager === PackageManager.yarn &&
      packageManagerVersion !== UNKNOWN_PACKAGE_MANAGER_VERSION &&
      addVitePlusForYarnScripts(
        workspaceInfoOptional.rootDir,
        workspaceInfoOptional.packages,
        packageManagerVersion,
      )
    ) {
      needsInstall = true;
    }

    let installedAfterPnpConversion = false;
    async function installExistingDependencies(): Promise<CommandRunSummary> {
      await ensureExistingPackageManager();
      updateMigrationProgress('Installing dependencies');
      const installSummary = await runMigrationInstall(
        workspaceInfoOptional,
        options.interactive,
        packageManager,
        { refreshLockfile: true, typeScriptPinDirs },
      );
      if (installSummary.status === 'failed') {
        clearMigrationProgress();
      }
      finalInstallOk = installSummary.status !== 'failed';
      installedAfterPnpConversion = convertYarnPnp && installSummary.status === 'installed';
      canFormatMigratedProject = finalInstallOk && canFormatMigratedProject;
      installDurationMs += handleInstallResult(
        installSummary,
        workspaceInfoOptional.rootDir,
        report,
      );
      await reconcilePendingBuilds(
        installSummary,
        report,
        packageManager,
        workspaceInfoOptional.rootDir,
      );
      return installSummary;
    }
    if (needsInstall) {
      clearMigrationProgress();
      completeVitestV5Migration(vitestV5Plan, report);
      const { status } = await installExistingDependencies();
      if (nativePreview.deferred && status === 'installed') {
        nativePreview = migrateNativePreviewPack(workspaceInfoOptional, report, {
          deferUnchecked: true,
        });
        report.warnings.push(...nativePreview.warnings);
        if (nativePreview.changed) {
          await installExistingDependencies();
        }
      }
    }
    if (nativePreview.deferred) {
      report.warnings.push(
        'Install dependencies, then run vp migrate again to migrate declaration builds that use @typescript/native-preview. Migration checks the TypeScript peer ranges of installed tools first.',
      );
    }

    let resolvedDependencies = retainedImportDependencies;
    if (importRuleConfig === null) {
      let resolvedImportRuleConfig: string | null = null;
      if (needsInstall && finalInstallOk) {
        updateMigrationProgress('Reading lint configuration');
        resolvedImportRuleConfig = await tryResolveImportRuleConfig(workspaceInfoOptional.rootDir);
      }
      if (resolvedImportRuleConfig === null) {
        warnUnresolvedImportRuleConfig(report);
      } else {
        resolvedDependencies = collectRetainedImportDependencies(
          workspaceInfoOptional,
          resolvedImportRuleConfig,
          report,
          { rewritesScripts: false },
        );
      }
      updateMigrationProgress('Rewriting toolchain imports across the workspace');
      didMigrate =
        rewriteAllImports(workspaceInfoOptional.rootDir, true, report, {
          oxlintOwnerDirs,
          importRuleConfig: resolvedImportRuleConfig ?? DISABLED_IMPORT_RULE_CONFIG,
          projectPaths: getWorkspaceProjectPaths(workspaceInfoOptional),
        }) || didMigrate;
    }

    // After PnP conversion the installed manifests reveal which peers are
    // required. Apply both dependency updates before a single reinstall.
    const removedOxlintPlugins =
      installedAfterPnpConversion &&
      dropDeadOxlintPluginsDependency(
        workspaceInfoOptional.rootDir,
        workspaceInfoOptional.packages,
      );
    const shouldRecheckBootstrap =
      installedAfterPnpConversion ||
      !isDeepStrictEqual(resolvedDependencies, retainedImportDependencies);
    const bootstrapChanged =
      shouldRecheckBootstrap &&
      bootstrapPending(resolvedDependencies) &&
      (await reconcileBootstrap(resolvedDependencies));
    if (removedOxlintPlugins || bootstrapChanged) {
      didMigrate = true;
      await installExistingDependencies();
    }

    if (plan.selectedAgentTargetPaths && plan.selectedAgentTargetPaths.length > 0) {
      updateMigrationProgress('Writing agent instructions');
      await writeAgentInstructions({
        projectRoot: workspaceInfoOptional.rootDir,
        targetPaths: plan.selectedAgentTargetPaths,
        interactive: options.interactive,
        conflictDecisions: plan.agentConflictDecisions,
        silent: true,
      });
      didMigrate = true;
    }

    if (plan.selectedEditor) {
      updateMigrationProgress('Writing editor configs');
      await writeEditorConfigs({
        projectRoot: workspaceInfoOptional.rootDir,
        editorId: plan.selectedEditor,
        interactive: options.interactive,
        conflictDecisions: plan.editorConflictDecisions,
        silent: true,
        packageManager,
      });
      didMigrate = true;
    }

    // Check for Rolldown-incompatible config patterns (root + workspace packages)
    if (!needsInstall) {
      clearMigrationProgress();
      completeVitestV5Migration(vitestV5Plan, report);
    }
    await checkWorkspaceRolldownCompatibility(
      workspaceInfoOptional,
      report,
      updateMigrationProgress,
    );

    if (
      didMigrate &&
      finalInstallOk &&
      canFormatMigratedProject &&
      canFormatWithOxfmt(prettierProject.hasDependency, prettierMigrated) &&
      !keepsOxfmt(workspaceInfoOptional)
    ) {
      clearMigrationProgress();
      await formatMigratedProject(workspaceInfoOptional.rootDir, options.interactive, report, {
        excludedPaths: preExistingChangedPaths,
      });
    }

    // The preset edit alone needs neither a dependency install nor a formatting pass.
    if (renovateConfigPath && (await addVitePlusRenovatePreset(renovateConfigPath))) {
      didMigrate = true;
    }
    warnRemovedToolUses(initialDependencies, report);
    if (didMigrate || hasMigrationWarnings(report)) {
      clearMigrationProgress();
      suggestCheckAfterVitePlusUpdate(workspaceInfoOptional, report, invocationDir);
      showMigrationSummary({
        projectRoot: workspaceInfoOptional.rootDir,
        packageManager: packageManager ?? resolvedPackageManager,
        packageManagerVersion,
        installDurationMs,
        finalInstallOk,
        report,
        // The existing-Vite+ branch always updates an existing project, so the
        // headline reads "Updated <project> to Vite+ <version>".
        updatedExistingVitePlus: true,
        suggestFullMigration: skippedSetupCandidates,
      });
    } else {
      // Stop the "Checking config compatibility" spinner that
      // checkWorkspaceRolldownCompatibility left running before printing the
      // hint and outro; the sibling branches above already clear it, and
      // without this its timer line keeps re-rendering underneath them.
      clearMigrationProgress();
      if (skippedSetupCandidates) {
        log(FULL_MIGRATION_HINT);
      }
      promptOutro(`This project is already using Vite+! ${accent('Happy coding!')}`);
    }
    return report;
  }

  workspaceInfoOptional = await withYarnPathVersion(workspaceInfoOptional, options.interactive);

  // Phase 1: Collect all user decisions upfront
  const plan = await collectMigrationPlan(workspaceInfoOptional, options, fullSetup);

  // Phase 2: Execute without prompts
  const result = await executeMigrationPlan(
    workspaceInfoOptional,
    plan,
    options.interactive,
    vitestV5Plan,
    preExistingChangedPaths,
  );
  warnRemovedToolUses(initialDependencies, result.report);
  showMigrationSummary({
    projectRoot: workspaceInfoOptional.rootDir,
    packageManager: plan.packageManager,
    packageManagerVersion: result.packageManagerVersion,
    installDurationMs: result.installDurationMs,
    finalInstallOk: result.finalInstallOk,
    report: result.report,
  });
  return result.report;
}

try {
  const { projectPath, options, strict } = parseArgs();
  const report = await main(projectPath, options);
  applyMigrationExitCode(report, strict);
} catch (error) {
  promptLog.error(error instanceof Error ? error.message : String(error));
  console.error(error);
  process.exit(1);
}

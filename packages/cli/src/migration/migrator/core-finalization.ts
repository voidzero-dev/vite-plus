import fs from 'node:fs';
import path from 'node:path';

import { rewriteScripts } from '../../../binding/index.js';
import type { WorkspacePackage } from '../../types/index.ts';
import { VITE_PLUS_NAME } from '../../utils/constants.ts';
import { editJsonFile, readJsonFile } from '../../utils/json.ts';
import { rulesDir } from '../../utils/path.ts';
import { detectConfigs } from '../detector.ts';
import {
  dropDeadOxlintPluginsDependency,
  getExistingOxcConfigPreserveReason,
  getWorkspaceProjectPaths,
  hasTsconfigTypesToRewrite,
  mergeTsdownConfigFile,
  mergeViteConfigFiles,
  migrateTaskCacheConfigInViteConfig,
  prepareOxlintConfigs,
  removeMigratedOxlintConfigs,
  rewriteAllImports,
  rewriteTsconfigTypes,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import type { DependencyBag } from './shared.ts';
import {
  DISABLED_IMPORT_RULE_CONFIG,
  collectOxlintOwnerDirs,
  declaresRuntimeDependency,
  packageDeclaresRuntimeDependency,
  readPackageJsonIfExists,
  removeReplacedDevDependency,
  rewriteScriptMap,
} from './shared.ts';

const RULES_YAML_PATH = path.join(rulesDir, 'vite-tools.yml');

const PREPARE_RULES_YAML_PATH = path.join(rulesDir, 'vite-prepare.yml');

function readYamlIfExists(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

// Eagerly read and cache YAML rules at module load time to avoid repeated disk
// reads in monorepos and prevent ENOENT if node_modules/vite-plus changes on disk.
let cachedRulesYaml: string | undefined = readYamlIfExists(RULES_YAML_PATH);
let cachedRulesYamlNoLintStaged: string | undefined;
let cachedPrepareRulesYaml: string | undefined = readYamlIfExists(PREPARE_RULES_YAML_PATH);

export function readRulesYaml(): string {
  cachedRulesYaml ??= fs.readFileSync(RULES_YAML_PATH, 'utf8');
  return cachedRulesYaml;
}

// Each rule is one YAML document introduced by a `---` separator line. Split on the
// separators instead of on blank lines, which a formatter is free to collapse. Comment
// lines directly above a separator describe the rule below it, so they move with it.
function splitRuleDocuments(yaml: string): Array<string> {
  const lines = yaml.split('\n');
  const documents: Array<string> = [];
  let start = 0;
  for (const [index, line] of lines.entries()) {
    if (line.trimEnd() !== '---') {
      continue;
    }
    let documentStart = index;
    while (documentStart > start && lines[documentStart - 1].trimStart().startsWith('#')) {
      documentStart--;
    }
    if (documentStart > start) {
      documents.push(lines.slice(start, documentStart).join('\n'));
      start = documentStart;
    }
  }
  documents.push(lines.slice(start).join('\n'));
  return documents;
}

export function getScriptRulesYaml(skipStagedMigration?: boolean): string {
  const yaml = readRulesYaml();
  if (!skipStagedMigration) {
    return yaml;
  }
  cachedRulesYamlNoLintStaged ??= splitRuleDocuments(yaml)
    .filter((document) => !document.includes('id: replace-lint-staged'))
    .join('\n');
  return cachedRulesYamlNoLintStaged;
}

// Script rules that replace a tool's command. A package that still declares the tool
// at runtime should keep calling it. Consumers of that package may not have Vite+ on PATH.
const RUNTIME_TOOL_SCRIPT_RULES = [
  ['tsdown', 'id: replace-tsdown'],
  ['oxlint', 'id: replace-oxlint'],
  ['oxfmt', 'id: replace-oxfmt'],
] as const;

export function scriptRulesYamlForPackage(
  pkg: DependencyBag,
  skipStagedMigration?: boolean,
): string {
  const yaml = getScriptRulesYaml(skipStagedMigration);
  const keptRules = RUNTIME_TOOL_SCRIPT_RULES.flatMap(([name, rule]) =>
    declaresRuntimeDependency(pkg, name) ? [rule] : [],
  );
  if (keptRules.length === 0) {
    return yaml;
  }
  return splitRuleDocuments(yaml)
    .filter((document) => !keptRules.some((rule) => document.includes(rule)))
    .join('\n');
}

export function readPrepareRulesYaml(): string {
  cachedPrepareRulesYaml ??= fs.readFileSync(PREPARE_RULES_YAML_PATH, 'utf8');
  return cachedPrepareRulesYaml;
}

type CoreMigrationWorkspace = {
  rootDir: string;
  isMonorepo?: boolean;
  workspacePatterns?: Array<string>;
  packages?: Array<WorkspacePackage>;
};

export type PendingCoreMigration = {
  scripts: boolean;
  tsconfigTypes: boolean;
};

export type CoreMigrationFinalizationResult = {
  dependencies: boolean;
  scripts: boolean;
  tsconfigTypes: boolean;
  imports: boolean;
  tsdownConfig: boolean;
  taskCacheConfig: boolean;
  // Kept out of the report so that review items alone do not make an
  // up-to-date project run the rest of the migration.
  taskCacheWarnings: Array<string>;
};

function hasCorePackageScriptRewrites(projectPath: string): boolean {
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return false;
  }
  const pkg = readJsonFile(packageJsonPath) as DependencyBag & { scripts?: Record<string, string> };
  if (!pkg.scripts) {
    return false;
  }
  return !!rewriteScripts(JSON.stringify(pkg.scripts), scriptRulesYamlForPackage(pkg, true));
}

function rewriteCorePackageScripts(projectPath: string): boolean {
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return false;
  }

  let changed = false;
  editJsonFile<DependencyBag & { scripts?: Record<string, string> }>(packageJsonPath, (pkg) => {
    if (!pkg.scripts) {
      return undefined;
    }
    const updated = rewriteScriptMap(pkg.scripts, (serialized) =>
      rewriteScripts(serialized, scriptRulesYamlForPackage(pkg, true)),
    );
    if (!updated) {
      return undefined;
    }
    pkg.scripts = updated;
    changed = true;
    return pkg;
  });
  return changed;
}

export function detectPendingCoreMigration(
  workspaceInfo: CoreMigrationWorkspace,
): PendingCoreMigration {
  const projectPaths = getWorkspaceProjectPaths(workspaceInfo);
  return {
    scripts: projectPaths.some((projectPath) => hasCorePackageScriptRewrites(projectPath)),
    tsconfigTypes: projectPaths.some((projectPath) =>
      hasTsconfigTypesToRewrite(projectPath, workspaceInfo),
    ),
  };
}

export function finalizeCoreMigrationForExistingVitePlus(
  workspaceInfo: CoreMigrationWorkspace,
  silent = false,
  report?: MigrationReport,
  pending = detectPendingCoreMigration(workspaceInfo),
  // null defers import rewriting until dynamic lint settings can be resolved.
  importRuleConfig?: string | null,
): CoreMigrationFinalizationResult {
  const projectPaths = getWorkspaceProjectPaths(workspaceInfo);
  const result: CoreMigrationFinalizationResult = {
    dependencies: false,
    scripts: false,
    tsconfigTypes: false,
    imports: false,
    tsdownConfig: false,
    taskCacheConfig: false,
    taskCacheWarnings: [],
  };

  if (pending.scripts) {
    for (const projectPath of projectPaths) {
      result.scripts = rewriteCorePackageScripts(projectPath) || result.scripts;
    }
  }

  if (pending.tsconfigTypes) {
    for (const projectPath of projectPaths) {
      result.tsconfigTypes =
        rewriteTsconfigTypes(projectPath, silent, report, workspaceInfo) || result.tsconfigTypes;
    }
  }

  if (importRuleConfig !== null) {
    result.imports = rewriteAllImports(workspaceInfo.rootDir, silent, report, { importRuleConfig });
  }
  result.dependencies = dropDeadOxlintPluginsDependency(
    workspaceInfo.rootDir,
    workspaceInfo.packages,
  );

  // Partial migrations can already have a Vite+ dependency while leaving
  // tsdown.config.* undiscoverable by vp pack. Finalize those configs on the
  // existing-Vite+ path just as the fresh migration path does.
  for (const projectPath of projectPaths) {
    result.tsdownConfig = mergeTsdownConfigFile(projectPath, silent, report) || result.tsdownConfig;
  }

  for (const projectPath of projectPaths) {
    result.taskCacheConfig =
      migrateTaskCacheConfigInViteConfig(projectPath, silent, report, result.taskCacheWarnings) ||
      result.taskCacheConfig;
  }

  return result;
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isPathInside(targetPath: string, parentDir: string): boolean {
  const rel = path.relative(parentDir, targetPath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function workspaceListsVitePlusDependency(workspaceInfo: CoreMigrationWorkspace): boolean {
  for (const projectPath of getWorkspaceProjectPaths(workspaceInfo)) {
    const pkg = readPackageJsonIfExists(path.join(projectPath, 'package.json'));
    if (
      pkg &&
      (pkg.dependencies?.[VITE_PLUS_NAME] !== undefined ||
        pkg.devDependencies?.[VITE_PLUS_NAME] !== undefined ||
        pkg.optionalDependencies?.[VITE_PLUS_NAME] !== undefined)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Detect whether a pre-migration install against the current workspace manifests
 * would delete the currently running `vite-plus` CLI from `node_modules/`.
 */
export function wouldPreMigrationInstallPruneRunningCli(
  workspaceInfo: CoreMigrationWorkspace,
  runningCliPath: string,
): boolean {
  if (workspaceListsVitePlusDependency(workspaceInfo)) {
    return false;
  }
  const realCliPath = safeRealpath(runningCliPath);
  for (const projectPath of getWorkspaceProjectPaths(workspaceInfo)) {
    const nodeModulesDir = path.join(safeRealpath(projectPath), 'node_modules');
    if (!isPathInside(realCliPath, nodeModulesDir)) {
      continue;
    }
    const relFromNodeModules = path.relative(nodeModulesDir, realCliPath);
    if (relFromNodeModules.split(path.sep).includes(VITE_PLUS_NAME)) {
      return true;
    }
  }
  return false;
}

export interface StandaloneOxcDetectionOptions {
  /**
   * Include standalone configs that conflict with an existing `lint` or `fmt`
   * block so explicit `--full` runs can still report the manual-merge warning.
   */
  includeConflicts?: boolean;
}

function collectStandaloneOxcConfigFiles(
  rootDir: string,
  mode: 'all' | 'mergeable' | 'actionable' = 'all',
): Array<string> {
  const files: Array<string> = [];
  const configs = detectConfigs(rootDir);
  const fullViteConfigPath = configs.viteConfig
    ? path.join(rootDir, configs.viteConfig)
    : undefined;
  const candidates: Array<{
    file: string | undefined;
    tool: 'oxlint' | 'oxfmt';
    configKey: 'lint' | 'fmt';
  }> = [
    { file: configs.oxlintConfig, tool: 'oxlint', configKey: 'lint' },
    { file: configs.oxfmtConfig, tool: 'oxfmt', configKey: 'fmt' },
  ];
  for (const { file, tool, configKey } of candidates) {
    if (!file || packageDeclaresRuntimeDependency(rootDir, tool)) {
      continue;
    }
    if (mode !== 'all' && fullViteConfigPath) {
      const reason = getExistingOxcConfigPreserveReason(fullViteConfigPath, file, configKey);
      if (mode === 'mergeable' && reason !== undefined) {
        continue;
      }
      if (mode === 'actionable' && reason !== undefined && reason !== 'existing-config') {
        continue;
      }
    }
    files.push(path.join(rootDir, file));
  }
  return files;
}

/**
 * Whether the workspace root has a standalone `.oxlintrc.json(c)` or
 * `.oxfmtrc.json(c)` file that can be merged into `vite.config.*` (or, with
 * `includeConflicts`, needs a manual-merge warning on `--full`).
 */
export function hasStandaloneOxcConfigs(
  workspaceInfo: CoreMigrationWorkspace,
  options?: StandaloneOxcDetectionOptions,
): boolean {
  const mode = options?.includeConflicts ? 'actionable' : 'mergeable';
  return collectStandaloneOxcConfigFiles(workspaceInfo.rootDir, mode).length > 0;
}

function finalizeMigratedTsdownPackageJson(projectPath: string): boolean {
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return false;
  }
  let changed = false;
  editJsonFile<DependencyBag & { scripts?: Record<string, string> }>(packageJsonPath, (pkg) => {
    if (pkg.scripts) {
      const updated = rewriteScriptMap(pkg.scripts, (serialized) =>
        rewriteScripts(serialized, scriptRulesYamlForPackage(pkg, true)),
      );
      if (updated) {
        pkg.scripts = updated;
        changed = true;
      }
    }
    if (removeReplacedDevDependency(pkg, 'tsdown')) {
      changed = true;
    }
    return changed ? pkg : undefined;
  });
  return changed;
}

/**
 * Rewrite `'tsdown'` imports only inside the generated `tsdown.config.*` files
 * whose targets were wired into `vite.config.*` and do not declare `tsdown` as
 * a runtime dependency, avoiding any directory walk that could touch conflicted
 * or runtime-tsdown packages.
 */
function rewriteConnectedTsdownConfigFiles(
  tsdownConfigFiles: ReadonlyArray<string>,
  silent: boolean,
  report: MigrationReport | undefined,
  oxlintOwnerDirs: Array<string>,
): void {
  for (const configFile of tsdownConfigFiles) {
    if (!fs.existsSync(configFile)) {
      continue;
    }
    rewriteAllImports(configFile, silent, report, {
      oxlintOwnerDirs,
      importRuleConfig: DISABLED_IMPORT_RULE_CONFIG,
    });
  }
}

export interface ExistingVitePlusFullConfigOptions {
  eslintMigrated: boolean;
  prettierMigrated: boolean;
  tsupMigrated: boolean;
  mergeStandaloneOxc?: boolean;
  report?: MigrationReport;
  // null defers import rewriting until dynamic lint settings can be resolved.
  importRuleConfig?: string | null;
  oxlintOwnerDirs?: Array<string>;
  silent?: boolean;
}

export interface ExistingVitePlusFullConfigResult {
  changed: boolean;
  needsInstall: boolean;
}

/**
 * Merge newly migrated or pre-existing standalone Oxlint/Oxfmt configs into
 * `vite.config.*` and finalize `tsup` -> `vp pack` migrations on the
 * existing-Vite+ `--full` path.
 */
export function finalizeExistingVitePlusFullConfigs(
  workspaceInfo: CoreMigrationWorkspace,
  options: ExistingVitePlusFullConfigOptions,
): ExistingVitePlusFullConfigResult {
  const {
    eslintMigrated,
    prettierMigrated,
    tsupMigrated,
    mergeStandaloneOxc = false,
    report,
    importRuleConfig,
    oxlintOwnerDirs,
    silent = true,
  } = options;
  const rootDir = workspaceInfo.rootDir;
  const projectPaths = getWorkspaceProjectPaths(workspaceInfo);
  const beforeOxcFiles = collectStandaloneOxcConfigFiles(rootDir);
  const toolMigrated = eslintMigrated || prettierMigrated || tsupMigrated;
  const hasStandaloneOxc = mergeStandaloneOxc && beforeOxcFiles.length > 0;
  if (!toolMigrated && !hasStandaloneOxc) {
    return { changed: false, needsInstall: false };
  }

  let oxcConfigChanged = false;
  if (eslintMigrated || prettierMigrated || hasStandaloneOxc) {
    const beforeConfigCount =
      (report?.mergedConfigCount ?? 0) + (report?.createdViteConfigCount ?? 0);
    // Full setup only merges the root here; untouched workspace packages still
    // need their JSON dependencies, so prepareOxlintConfigs still inspects the
    // full workspace graph to preserve shared root JSON files.
    const usePreparedOxlint =
      workspaceInfo.isMonorepo === true || (workspaceInfo.packages?.length ?? 0) > 0;
    const oxlintConfigs = usePreparedOxlint ? prepareOxlintConfigs(projectPaths) : undefined;
    const mergeOptions = {
      preserveExistingLint: !eslintMigrated,
      preserveExistingFmt: true,
      eslintMigrated,
    };
    mergeViteConfigFiles(
      rootDir,
      silent,
      report,
      workspaceInfo.packages,
      rootDir,
      oxlintConfigs,
      mergeOptions,
    );
    const removedOxlintConfigs = oxlintConfigs ? removeMigratedOxlintConfigs(oxlintConfigs) : false;
    const migratedPreparedOxlint = oxlintConfigs
      ? Array.from(oxlintConfigs.configs.values()).some(
          (entry) => !(entry instanceof Error) && entry.migrated === true,
        )
      : false;

    const afterConfigCount =
      (report?.mergedConfigCount ?? 0) + (report?.createdViteConfigCount ?? 0);
    oxcConfigChanged =
      afterConfigCount > beforeConfigCount ||
      removedOxlintConfigs ||
      migratedPreparedOxlint ||
      beforeOxcFiles.some((filePath) => !fs.existsSync(filePath));
  }

  if (tsupMigrated) {
    const connectedTsdownConfigFiles: Array<string> = [];
    const connectedTsdownTargets: Array<string> = [];
    const conflictedTsdownTargets: Array<string> = [];
    for (const projectPath of projectPaths) {
      const configs = detectConfigs(projectPath);
      const hasRuntimeTsdown = packageDeclaresRuntimeDependency(projectPath, 'tsdown');
      const hasMigratableTsdown = !!configs.tsdownConfig && !hasRuntimeTsdown;
      const connected = mergeTsdownConfigFile(projectPath, silent, report, {
        preserveExisting: true,
      });
      if (connected) {
        connectedTsdownTargets.push(projectPath);
        if (configs.tsdownConfig && !hasRuntimeTsdown) {
          connectedTsdownConfigFiles.push(path.join(projectPath, configs.tsdownConfig));
        }
        finalizeMigratedTsdownPackageJson(projectPath);
      } else if (hasMigratableTsdown) {
        conflictedTsdownTargets.push(projectPath);
      }
    }
    if (connectedTsdownTargets.length > 0) {
      const resolvedOxlintOwnerDirs =
        oxlintOwnerDirs ?? collectOxlintOwnerDirs(rootDir, workspaceInfo.packages);
      if (conflictedTsdownTargets.length === 0 && importRuleConfig !== null) {
        rewriteAllImports(rootDir, silent, report, {
          oxlintOwnerDirs: resolvedOxlintOwnerDirs,
          importRuleConfig,
        });
      } else {
        rewriteConnectedTsdownConfigFiles(
          connectedTsdownConfigFiles,
          silent,
          report,
          resolvedOxlintOwnerDirs,
        );
      }
    }
  }

  if (report) {
    if (eslintMigrated) {
      report.eslintMigrated = true;
    }
    if (prettierMigrated) {
      report.prettierMigrated = true;
    }
    if (tsupMigrated) {
      report.tsupMigrated = true;
    }
  }

  return {
    changed: toolMigrated || oxcConfigChanged,
    needsInstall: toolMigrated,
  };
}

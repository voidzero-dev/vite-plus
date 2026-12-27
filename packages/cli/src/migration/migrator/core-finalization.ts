import fs from 'node:fs';
import path from 'node:path';

import type { LiteralCommandToken } from '../../../binding/index.js';
import {
  analyzeMigrationSource,
  canPickAnotherPackage,
  listShellCommands,
  parseLiteralCommands,
  rewriteScripts,
} from '../../../binding/index.js';
import type { WorkspacePackage } from '../../types/index.ts';
import { VITE_CONFIG_FILES, VITE_PLUS_NAME } from '../../utils/constants.ts';
import type { JsonValue } from '../../utils/json-value.ts';
import { isObjectValue, parseJsonValue } from '../../utils/json-value.ts';
import type { JsonObject } from '../../utils/json.ts';
import { editJsonFile, readJsonFile } from '../../utils/json.ts';
import { rulesDir } from '../../utils/path.ts';
import { findPackageJsonFilesFromPatterns } from '../../utils/workspace.ts';
import { hasConfigBlock } from '../config-spread.ts';
import { detectConfigs } from '../detector.ts';
import {
  cleanUpMergedOxcConfigs,
  dropDeadOxlintPluginsDependency,
  findKeptOxcTools,
  getExistingOxcConfigPreserveReason,
  getWorkspaceProjectPaths,
  hasPendingOxcModuleConfig,
  hasTsconfigTypesToRewrite,
  isAfterSpread,
  mergeTsdownConfigFile,
  mergeViteConfigFiles,
  migrateTaskCacheConfigInViteConfig,
  prepareOxlintConfigs,
  rewriteAllImports,
  rewriteTsconfigTypes,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import type { DependencyBag, KeptOxcTools, MergedOxcConfigs } from './shared.ts';
import {
  DISABLED_IMPORT_RULE_CONFIG,
  SHELL_STATE_COMMANDS,
  collectOxlintOwnerDirs,
  declaresRuntimeDependency,
  packageDeclaresRuntimeDependency,
  readPackageJsonIfExists,
  removeReplacedDevDependency,
  rewriteScriptMap,
} from './shared.ts';

const RULES_YAML_PATH = path.join(rulesDir, 'vite-tools.yml');

const PREPARE_RULES_YAML_PATH = path.join(rulesDir, 'vite-prepare.yml');

const WORKSPACE_ROOT_RULES_YAML_PATH = path.join(rulesDir, 'vite-workspace-root.yml');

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
let cachedWorkspaceRootRulesYaml: string | undefined = readYamlIfExists(
  WORKSPACE_ROOT_RULES_YAML_PATH,
);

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
// `keptTools` adds the tools whose config the Vite config does not have.
const RUNTIME_TOOL_SCRIPT_RULES = [
  ['tsdown', 'id: replace-tsdown'],
  ['oxlint', 'id: replace-oxlint'],
  ['oxfmt', 'id: replace-oxfmt'],
] as const;

const OXC_TOOL_NAMES: ReadonlySet<string> = new Set(['oxlint', 'oxfmt']);

function isOxcRule(document: string): boolean {
  return RUNTIME_TOOL_SCRIPT_RULES.some(
    ([name, rule]) => OXC_TOOL_NAMES.has(name) && document.includes(rule),
  );
}

export function scriptRulesYamlForPackage(
  pkg: DependencyBag,
  skipStagedMigration?: boolean,
  keptTools?: ReadonlySet<string>,
): string {
  const yaml = getScriptRulesYaml(skipStagedMigration);
  const keptRules = RUNTIME_TOOL_SCRIPT_RULES.flatMap(([name, rule]) =>
    keptTools?.has(name) || declaresRuntimeDependency(pkg, name) ? [rule] : [],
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

/** The rules that name the root in Vite commands, if a bare `vp build` there picks another package. */
function readWorkspaceRootRulesYaml(scripts: Record<string, string>, projectPath: string): string {
  const runsVite = Object.values(scripts).some((script) => /\bvite\b/.test(script));
  if (!runsVite || !canPickAnotherPackage(projectPath)) {
    return '';
  }
  cachedWorkspaceRootRulesYaml ??= fs.readFileSync(WORKSPACE_ROOT_RULES_YAML_PATH, 'utf8');
  return cachedWorkspaceRootRulesYaml;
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
  manualWarnings: Array<string>;
};

interface ScriptRewriteOptions {
  keepsLintStaged?: boolean;
  kept?: KeptOxcTools;
  /** Replace only `oxlint` and `oxfmt`. */
  onlyOxc?: boolean;
}

/** The scripts of a `package.json` after the migration, or `undefined` if it changes none. */
export function rewriteCoreScriptsObject(
  pkg: DependencyBag & { scripts?: Record<string, string> },
  projectPath: string,
  { keepsLintStaged = true, kept, onlyOxc }: ScriptRewriteOptions = {},
): Record<string, string> | undefined {
  if (!pkg.scripts) {
    return undefined;
  }
  const yaml = scriptRulesYamlForPackage(pkg, keepsLintStaged);
  const rules = onlyOxc
    ? splitRuleDocuments(yaml).filter(isOxcRule).join('\n')
    : readWorkspaceRootRulesYaml(pkg.scripts, projectPath) + yaml;
  const rewrite = (scripts: Record<string, string>) =>
    rewriteScriptMap(scripts, (serialized) => rewriteScripts(serialized, rules));
  if (!kept?.byProject.size) {
    return rewrite(pkg.scripts);
  }
  // The rules do not know the name of a hidden tool, so they leave its command alone.
  const hidden = Object.fromEntries(
    Object.entries(pkg.scripts).map(([name, script]) => [
      name,
      hideKeptTools(script, projectPath, kept),
    ]),
  );
  const updated = rewrite(hidden);
  return (
    updated &&
    Object.fromEntries(
      Object.entries(updated).map(([name, script]) => [name, showKeptTools(script)]),
    )
  );
}

const OXC_TOOL_WORD = /(?<![\w./@-])(?:oxlint|oxfmt)(?![\w./@-])/g;
const HIDDEN_PREFIX = '__vp_kept_';

/**
 * The names `oxlint` and `oxfmt` in a script, in source order, with the directory in which the
 * command runs. The directory is `undefined` after a `cd` that migration cannot follow.
 */
function listOxcToolWords(
  script: string,
  projectPath: string,
): Array<{ name: string; dir: string | undefined }> {
  const words: Array<{ name: string; dir: string | undefined }> = [];
  // Number the names, because `listShellCommands` returns no positions.
  const numbered = script.replaceAll(OXC_TOOL_WORD, (name) => {
    words.push({ name, dir: projectPath });
    return `${name}__${words.length - 1}`;
  });
  if (words.length === 0 || !/\b(?:cd|pushd|popd)\b/.test(script)) {
    return words;
  }
  let dir: string | undefined = projectPath;
  const outer: Array<string | undefined> = [];
  for (const command of listShellCommands(numbered)) {
    if (command[0] === '(') {
      outer.push(dir);
    } else if (command[0] === ')') {
      dir = outer.pop();
    } else {
      const values = command.map((word) =>
        word.replaceAll(/(oxlint|oxfmt)__(\d+)/g, (_match, name: string, index: string) => {
          words[Number(index)].dir = dir;
          return name;
        }),
      );
      if (!NON_CWD_SHELL_STATE_COMMANDS.has(values[0])) {
        dir = advanceScriptCwd(values, dir).nextCwd;
      }
    }
  }
  return words;
}

/** Hide the tools that must stay. A command after `cd` reads the config in that directory. */
function hideKeptTools(script: string, projectPath: string, kept: KeptOxcTools): string {
  if (typeof script !== 'string') {
    return script;
  }
  const words = listOxcToolWords(script, projectPath);
  let index = 0;
  return script.replaceAll(OXC_TOOL_WORD, (name) => {
    const { dir = projectPath } = words[index++];
    return kept.inDirectory(dir)?.has(name) ? `${HIDDEN_PREFIX}${name}` : name;
  });
}

const showKeptTools = (script: string): string =>
  typeof script === 'string' ? script.replaceAll(HIDDEN_PREFIX, '') : script;

/** The kept tools that the scripts of a package run, also in another package after `cd`. */
export function collectKeptScriptTools(projectPath: string, kept: KeptOxcTools): Set<string> {
  const pkg: PackageManifestWithScripts | undefined = readPackageJsonIfExists(
    path.join(projectPath, 'package.json'),
  );
  return new Set(
    Object.values(pkg?.scripts ?? {})
      .filter((script) => typeof script === 'string')
      .flatMap((script) => listOxcToolWords(script, projectPath))
      .filter(({ name, dir = projectPath }) => kept.inDirectory(dir)?.has(name))
      .map(({ name }) => name),
  );
}

/** Whether a script runs tsdown with a config file, which `vp pack` cannot take. */
export function scriptsNeedTsdown(
  pkg: DependencyBag & { scripts?: Record<string, string> },
): boolean {
  return Object.values(pkg.scripts ?? {}).some(
    (script) => typeof script === 'string' && scriptHasTsdownConfigFlag(script),
  );
}

/** Whether a workspace package has such a script. It can use the tsdown of the root. */
export function workspacePackagesNeedTsdown(workspace: {
  rootDir: string;
  packages: ReadonlyArray<WorkspacePackage>;
}): boolean {
  return workspace.packages.some((pkg) =>
    scriptsNeedTsdown(
      readPackageJsonIfExists(path.join(workspace.rootDir, pkg.path, 'package.json')) ?? {},
    ),
  );
}

// Only the commands that become `vp pack`. Behind `env` or `pnpm exec`, or in quotes, tsdown keeps running with its flag.
const DEFAULT_TSDOWN_CONFIG_FLAG =
  /((?:^|[;&|(])\s*(?:\w+=\S*\s+)*(?:cross-env\s+(?:\w+=\S*\s+)+)?(?:bunx\s+)?tsdown(?=\s)[^;&|]*?)\s+(?:-c\s+|--config(?:=|\s+))(["']?)(?:\.\/)?tsdown\.config\.(?:[cm]?[jt]s|json)\2(?=[\s;&|)]|$)/g;

/**
 * Remove a flag that names the default config file, before scripts and dependencies are migrated.
 * Migration connects that file to `pack` in vite.config.ts, and `vp pack` has no such flag.
 */
export function dropDefaultTsdownConfigFlags(projectPaths: ReadonlyArray<string>): void {
  for (const projectPath of projectPaths) {
    const packageJsonPath = path.join(projectPath, 'package.json');
    if (!fs.existsSync(packageJsonPath)) {
      continue;
    }
    editJsonFile<DependencyBag & { scripts?: Record<string, string> }>(packageJsonPath, (pkg) => {
      if (declaresRuntimeDependency(pkg, 'tsdown')) {
        return undefined;
      }
      const scripts = pkg.scripts ?? {};
      let changed = false;
      for (const [name, script] of Object.entries(scripts)) {
        if (typeof script !== 'string') {
          continue;
        }
        const rewritten = script.replaceAll(
          DEFAULT_TSDOWN_CONFIG_FLAG,
          (match: string, command: string, _quote: string, offset: number) =>
            /^(?:[^"']|"[^"]*"|'[^']*')*$/.test(script.slice(0, offset)) ? command : match,
        );
        if (rewritten !== script) {
          scripts[name] = rewritten;
          changed = true;
        }
      }
      return changed ? pkg : undefined;
    });
  }
}

function hasCorePackageScriptRewrites(projectPath: string, kept?: KeptOxcTools): boolean {
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return false;
  }
  const pkg = readJsonFile(packageJsonPath) as DependencyBag & { scripts?: Record<string, string> };
  return rewriteCoreScriptsObject(pkg, projectPath, { kept }) !== undefined;
}

function rewriteCorePackageScripts(
  projectPath: string,
  options: { kept?: KeptOxcTools; onlyOxc?: boolean },
): boolean {
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return false;
  }

  let changed = false;
  editJsonFile<DependencyBag & { scripts?: Record<string, string> }>(packageJsonPath, (pkg) => {
    const updated = rewriteCoreScriptsObject(pkg, projectPath, options);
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
  keptTools?: KeptOxcTools,
): PendingCoreMigration {
  const projectPaths = getWorkspaceProjectPaths(workspaceInfo);
  return {
    scripts: projectPaths.some((projectPath) =>
      hasCorePackageScriptRewrites(projectPath, keptTools),
    ),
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
  keptTools?: KeptOxcTools,
): CoreMigrationFinalizationResult {
  const projectPaths = getWorkspaceProjectPaths(workspaceInfo);
  const result: CoreMigrationFinalizationResult = {
    dependencies: false,
    scripts: false,
    tsconfigTypes: false,
    imports: false,
    tsdownConfig: false,
    taskCacheConfig: false,
    manualWarnings: [...(keptTools?.warnings ?? [])],
  };

  if (pending.scripts) {
    for (const projectPath of projectPaths) {
      result.scripts =
        rewriteCorePackageScripts(projectPath, { kept: keptTools }) || result.scripts;
    }
  }

  if (pending.tsconfigTypes) {
    for (const projectPath of projectPaths) {
      result.tsconfigTypes =
        rewriteTsconfigTypes(projectPath, silent, report, workspaceInfo) || result.tsconfigTypes;
    }
  }

  if (importRuleConfig !== null) {
    result.imports = rewriteAllImports(workspaceInfo.rootDir, silent, report, {
      importRuleConfig,
      projectPaths,
      manualWarnings: result.manualWarnings,
    });
  }
  result.dependencies = dropDeadOxlintPluginsDependency(
    workspaceInfo.rootDir,
    workspaceInfo.packages,
  );

  // Partial migrations can already have a Vite+ dependency while leaving
  // tsdown.config.* undiscoverable by vp pack. Finalize those configs on the
  // existing-Vite+ path just as the fresh migration path does, without unlinking
  // JSON configs still used by surviving standalone tsdown commands.
  result.tsdownConfig = mergeWorkspaceTsdownConfigs(workspaceInfo, silent, report);

  for (const projectPath of projectPaths) {
    result.taskCacheConfig =
      migrateTaskCacheConfigInViteConfig(projectPath, silent, report, result.manualWarnings) ||
      result.taskCacheConfig;
  }

  return result;
}

/**
 * Connect the tsdown config of each package to `pack`. The scripts must be migrated first,
 * because a JSON config that a remaining tsdown command reads is kept.
 */
export function mergeWorkspaceTsdownConfigs(
  workspaceInfo: CoreMigrationWorkspace,
  silent = false,
  report?: MigrationReport,
): boolean {
  const projectPaths = getWorkspaceProjectPaths(workspaceInfo);
  let changed = false;
  const hasJsonTsdownConfig = projectPaths.some(
    (projectPath) => detectConfigs(projectPath).tsdownConfig?.endsWith('.json') === true,
  );
  const existingTsdownUsage = hasJsonTsdownConfig
    ? collectWorkspaceTsdownUsage(
        workspaceInfo,
        safeRealpath(workspaceInfo.rootDir),
        collectTsdownWorkspaceDirs(workspaceInfo),
      )
    : undefined;
  for (const projectPath of projectPaths) {
    const configs = detectConfigs(projectPath);
    const fullTsdownConfigPath = configs.tsdownConfig
      ? path.join(projectPath, configs.tsdownConfig)
      : undefined;
    const keepJsonTsdown =
      configs.tsdownConfig?.endsWith('.json') === true &&
      fullTsdownConfigPath !== undefined &&
      (existingTsdownUsage?.targetedDirs.has(safeRealpath(projectPath)) === true ||
        existingTsdownUsage?.referencedConfigFiles.has(safeRealpath(fullTsdownConfigPath)) ===
          true ||
        packageDirRequiresTsdown(projectPath));
    if (
      keepJsonTsdown &&
      configs.viteConfig &&
      hasConfigBlock(path.join(projectPath, configs.viteConfig), 'pack')
    ) {
      continue;
    }
    changed =
      mergeTsdownConfigFile(
        projectPath,
        silent,
        report,
        keepJsonTsdown ? { deferJsonRemoval: true } : undefined,
      ) || changed;
  }
  return changed;
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync.native(targetPath);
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

function hasStandaloneOxcConfigFile(
  workspaceInfo: CoreMigrationWorkspace,
  mode: 'all' | 'mergeable' | 'actionable' = 'all',
): boolean {
  const { rootDir, packages, workspacePatterns } = workspaceInfo;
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
  const referenceContext = {
    workspaceRoot: rootDir,
    packages,
    workspacePatterns,
  };
  return candidates.some(({ file, tool, configKey }) => {
    if (!file || packageDeclaresRuntimeDependency(rootDir, tool)) {
      return false;
    }
    if (mode === 'all') {
      return true;
    }
    const reason = getExistingOxcConfigPreserveReason(
      rootDir,
      fullViteConfigPath,
      file,
      configKey,
      referenceContext,
    );
    return reason === undefined || (mode === 'actionable' && reason === 'existing-config');
  });
}

/**
 * Whether the workspace root has a standalone Oxlint or Oxfmt config that can be merged into
 * `vite.config.*`, or imported there for `oxlint.config.ts` and `oxfmt.config.ts` (or, with
 * `includeConflicts`, needs a manual-merge warning on `--full`).
 */
export function hasStandaloneOxcConfigs(
  workspaceInfo: CoreMigrationWorkspace,
  options?: StandaloneOxcDetectionOptions,
): boolean {
  const mode = options?.includeConflicts ? 'actionable' : 'mergeable';
  return (
    hasStandaloneOxcConfigFile(workspaceInfo, mode) ||
    hasPendingOxcModuleConfig(workspaceInfo.rootDir, options?.includeConflicts)
  );
}

type PackageManifestWithScripts = DependencyBag & {
  name?: string;
  scripts?: Record<string, string>;
  'lint-staged'?: Record<string, string | Array<string>>;
};

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isEnvAssignment(token: string): boolean {
  const eqIndex = token.indexOf('=');
  if (eqIndex <= 0) {
    return false;
  }
  const first = token.charCodeAt(0);
  if (!isAsciiLetter(first) && first !== 95) {
    return false;
  }
  for (let i = 1; i < eqIndex; i++) {
    const code = token.charCodeAt(i);
    if (!isAsciiLetter(code) && !isAsciiDigit(code) && code !== 95) {
      return false;
    }
  }
  return true;
}

function isShellCommandFlag(arg: string): boolean {
  if (arg.length < 2 || arg[0] !== '-' || !arg.endsWith('c')) {
    return false;
  }
  for (let i = 1; i < arg.length; i++) {
    const code = arg.charCodeAt(i);
    if (code < 97 || code > 122) {
      return false;
    }
  }
  return true;
}

function commandBaseName(command: string): string {
  const normalized = command.replaceAll('\\', '/');
  const slashIndex = normalized.lastIndexOf('/');
  return slashIndex === -1 ? normalized : normalized.slice(slashIndex + 1);
}

function matchesCommandName(token: string, name: string): boolean {
  const base = commandBaseName(token);
  return base === name || base === `${name}.cmd` || base === `${name}.exe`;
}

function extractTsdownConfigArgs(args: ReadonlyArray<string>): Array<string> {
  const paths: Array<string> = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      break;
    }
    if (arg === '-c' || arg === '--config') {
      if (i + 1 < args.length) {
        paths.push(args[++i]);
      }
    } else if (arg.startsWith('--config=')) {
      paths.push(arg.slice('--config='.length));
    } else if (arg.startsWith('-c=')) {
      paths.push(arg.slice('-c='.length));
    } else if (arg.startsWith('-c') && arg.length > 2) {
      paths.push(arg.slice(2));
    }
  }
  return paths;
}

function hasUnsupportedTsdownConfigFlag(args: ReadonlyArray<string>): boolean {
  for (const arg of args) {
    if (arg === '--') {
      break;
    }
    if (
      arg === '-c' ||
      arg === '--config' ||
      arg.startsWith('--config=') ||
      arg.startsWith('-c=') ||
      (arg.startsWith('-c') && arg.length > 2)
    ) {
      return true;
    }
  }
  return false;
}

const NPX_OPTION_FLAGS = new Set([
  '-w',
  '--workspace',
  '--workspaces',
  '-ws',
  '--include-workspace-root',
  '-p',
  '--package',
  '-c',
  '--call',
  '--prefix',
  '-C',
  '--no',
  '--offline',
  '--prefer-offline',
  '--prefer-online',
  '-y',
  '--yes',
  '-q',
  '--quiet',
]);

function hasNpxTrailingOption(args: ReadonlyArray<string>): boolean {
  for (const arg of args) {
    if (arg === '--') {
      break;
    }
    if (
      NPX_OPTION_FLAGS.has(arg) ||
      arg.startsWith('--workspace=') ||
      arg.startsWith('--package=') ||
      arg.startsWith('--call=') ||
      arg.startsWith('--prefix=') ||
      arg.startsWith('-w=') ||
      arg.startsWith('-p=') ||
      arg.startsWith('-c=')
    ) {
      return true;
    }
  }
  return false;
}
interface WrappedTsdownMatch {
  wrapperStart: number;
  tsdownIndex: number;
}

function findSupportedWrappedTsdownMatch(
  values: ReadonlyArray<string>,
  hasTsdownScript: boolean,
): WrappedTsdownMatch | undefined {
  let wrapperStart = 0;
  const skipAssignments = () => {
    while (wrapperStart < values.length && isEnvAssignment(values[wrapperStart])) {
      wrapperStart++;
    }
  };
  skipAssignments();
  if (values[wrapperStart] === 'cross-env') {
    wrapperStart++;
    skipAssignments();
  }
  while (wrapperStart < values.length && values[wrapperStart] === 'env') {
    wrapperStart++;
    if (values[wrapperStart] === '--') {
      wrapperStart++;
    }
    if (values[wrapperStart]?.startsWith('-')) {
      return undefined;
    }
    skipAssignments();
  }
  if (wrapperStart >= values.length) {
    return undefined;
  }

  const pm = values[wrapperStart];
  let tsdownIndex: number | undefined;
  let hadSeparator = false;

  if (pm === 'pnpm' || pm === 'yarn') {
    if (values[wrapperStart + 1] === 'exec') {
      let next = wrapperStart + 2;
      if (values[next] === '--') {
        next++;
      }
      if (values[next] === 'tsdown') {
        tsdownIndex = next;
      }
    } else if (values[wrapperStart + 1] === 'tsdown' && !hasTsdownScript) {
      tsdownIndex = wrapperStart + 1;
    }
  } else if (pm === 'npm') {
    if (values[wrapperStart + 1] === 'exec') {
      let next = wrapperStart + 2;
      if (values[next] === '--') {
        hadSeparator = true;
        next++;
      }
      if (values[next] === 'tsdown') {
        // Without `--`, npm parses trailing flags (e.g. `-w app`) as npm options,
        // not as tsdown flags. Only rewrite unseparated `npm exec tsdown` with no trailing args.
        if (hadSeparator || next === values.length - 1) {
          tsdownIndex = next;
        }
      }
    }
  } else if (pm === 'bun') {
    if (values[wrapperStart + 1] === 'x') {
      let next = wrapperStart + 2;
      if (values[next] === '--') {
        next++;
      }
      if (values[next] === 'tsdown') {
        tsdownIndex = next;
      }
    } else if (values[wrapperStart + 1] === 'tsdown' && !hasTsdownScript) {
      tsdownIndex = wrapperStart + 1;
    }
  } else if (pm === 'npx' || pm === 'pnpx') {
    let next = wrapperStart + 1;
    if (values[next] === '-y' || values[next] === '--yes') {
      next++;
    }
    if (values[next] === '--') {
      hadSeparator = true;
      next++;
    }
    if (values[next] === 'tsdown') {
      if (pm === 'npx' && !hadSeparator && hasNpxTrailingOption(values.slice(next + 1))) {
        return undefined;
      }
      tsdownIndex = next;
    }
  }

  if (tsdownIndex === undefined) {
    return undefined;
  }
  if (hasUnsupportedTsdownConfigFlag(values.slice(tsdownIndex + 1))) {
    return undefined;
  }
  return { wrapperStart, tsdownIndex };
}

function applyTextEdits(
  source: string,
  edits: ReadonlyArray<{ start: number; end: number; text: string }>,
): string {
  if (edits.length === 0) {
    return source;
  }
  let updated = source;
  for (const edit of edits.toSorted((a, b) => b.start - a.start || b.end - a.end)) {
    updated = updated.slice(0, edit.start) + edit.text + updated.slice(edit.end);
  }
  return updated;
}

function isDynamicShellPath(value: string): boolean {
  return value.includes('$') || value.includes('`') || value.includes('%');
}

interface ScriptCwdTransition {
  nextCwd: string | undefined;
  changedState: boolean;
}

interface SegmentCwdsResult {
  cwds: Array<string | undefined>;
  hasDirectoryChange: boolean;
}

function advanceScriptCwd(
  values: ReadonlyArray<string>,
  currentCwd: string | undefined,
): ScriptCwdTransition {
  let start = 0;
  while (start < values.length && isEnvAssignment(values[start])) {
    start++;
  }
  const command = values[start];
  if (!command) {
    return { nextCwd: currentCwd, changedState: false };
  }
  if (command === 'cd') {
    const args = values.slice(start + 1);
    let i = 0;
    while (i < args.length) {
      const arg = args[i];
      if (arg === '--') {
        i++;
        break;
      }
      if (arg === '-L' || arg === '-P') {
        i++;
        continue;
      }
      break;
    }
    const dirArg = args[i];
    if (
      dirArg === undefined ||
      i + 1 < args.length ||
      dirArg === '-' ||
      dirArg.startsWith('~') ||
      isDynamicShellPath(dirArg) ||
      currentCwd === undefined
    ) {
      return { nextCwd: undefined, changedState: true };
    }
    return {
      nextCwd: path.resolve(currentCwd, dirArg.replaceAll('\\', '/')),
      changedState: true,
    };
  }
  if (SHELL_STATE_COMMANDS.includes(command)) {
    return { nextCwd: undefined, changedState: true };
  }
  return { nextCwd: currentCwd, changedState: false };
}

function computeSegmentCwds(
  script: string,
  segments: ReadonlyArray<ReadonlyArray<LiteralCommandToken>>,
  initialDir: string,
): SegmentCwdsResult {
  const cwds: Array<string | undefined> = [];
  let currentCwd: string | undefined = initialDir;
  let hasDirectoryChange = false;
  let prevEnd: number | undefined;
  for (const tokens of segments) {
    const firstToken = tokens[0];
    const lastToken = tokens.at(-1);
    if (prevEnd !== undefined && firstToken && hasDirectoryChange) {
      // Only unconditional `&&` chaining guarantees prior `cd` transitions ran;
      // `;`, `||`, or newlines after a directory change can leave cwd ambiguous.
      const separator = script.slice(prevEnd, firstToken.start).trim();
      if (separator !== '&&') {
        currentCwd = undefined;
      }
    }
    cwds.push(currentCwd);
    const values = tokens.map((token) => token.value);
    const { nextCwd, changedState } = advanceScriptCwd(values, currentCwd);
    if (changedState) {
      hasDirectoryChange = true;
    }
    currentCwd = nextCwd;
    prevEnd = lastToken?.end;
  }
  return { cwds, hasDirectoryChange };
}

function rewriteWrappedTsdownSegments(
  script: string,
  segments: ReadonlyArray<ReadonlyArray<LiteralCommandToken>>,
  hasTsdownScript: boolean,
): string {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const tokens of segments) {
    const values = tokens.map((token) => token.value);
    const match = findSupportedWrappedTsdownMatch(values, hasTsdownScript);
    if (!match) {
      continue;
    }
    edits.push({
      start: tokens[match.wrapperStart].start,
      end: tokens[match.tsdownIndex].end,
      text: 'vp pack',
    });
  }
  return applyTextEdits(script, edits);
}

function manifestHasTsdownScript(
  cwd: string,
  projectPath: string,
  rootHasTsdownScript: boolean,
): boolean {
  if (safeRealpath(cwd) === safeRealpath(projectPath)) {
    return rootHasTsdownScript;
  }
  const targetPkg: PackageManifestWithScripts | undefined = readPackageJsonIfExists(
    path.join(cwd, 'package.json'),
  );
  if (!targetPkg) {
    return true;
  }
  return targetPkg.scripts !== undefined && Object.hasOwn(targetPkg.scripts, 'tsdown');
}

function rewriteSegmentsWithTsdownGuards(
  script: string,
  projectPath: string,
  segments: ReadonlyArray<ReadonlyArray<LiteralCommandToken>>,
  segmentCwds: ReadonlyArray<string | undefined>,
  connectedTargetRealPaths: ReadonlySet<string>,
  hasTsdownScript: boolean,
  rulesYaml: string,
  rulesWithoutTsdown: string,
): string {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const [index, tokens] of segments.entries()) {
    const lastToken = tokens.at(-1);
    if (!lastToken) {
      continue;
    }
    const cwd = segmentCwds[index];
    const inConnectedTarget = cwd !== undefined && connectedTargetRealPaths.has(safeRealpath(cwd));
    const effectiveHasTsdownScript =
      cwd !== undefined ? manifestHasTsdownScript(cwd, projectPath, hasTsdownScript) : true;
    const segStart = tokens[0].start;
    const segEnd = lastToken.end;
    const originalSegment = script.slice(segStart, segEnd);
    const values = tokens.map((token) => token.value);
    const match = inConnectedTarget
      ? findSupportedWrappedTsdownMatch(values, effectiveHasTsdownScript)
      : undefined;
    const afterWrapped = match
      ? originalSegment.slice(0, tokens[match.wrapperStart].start - segStart) +
        'vp pack' +
        originalSegment.slice(tokens[match.tsdownIndex].end - segStart)
      : originalSegment;
    const segmentRules = inConnectedTarget ? rulesYaml : rulesWithoutTsdown;
    const rewrittenMap = rewriteScriptMap({ s: afterWrapped }, (serialized) =>
      rewriteScripts(serialized, segmentRules),
    );
    const finalSegment = rewrittenMap?.s ?? afterWrapped;
    if (finalSegment !== originalSegment) {
      edits.push({ start: segStart, end: segEnd, text: finalSegment });
    }
  }
  return applyTextEdits(script, edits);
}

function isTsdownLeftBoundary(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === ';' ||
    ch === '&' ||
    ch === '|' ||
    ch === '(' ||
    ch === ')' ||
    ch === '{' ||
    ch === '}' ||
    ch === '"' ||
    ch === "'" ||
    ch === '`' ||
    ch === '/' ||
    ch === '\\'
  );
}

function isTsdownRightBoundary(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === ';' ||
    ch === '&' ||
    ch === '|' ||
    ch === '(' ||
    ch === ')' ||
    ch === '{' ||
    ch === '}' ||
    ch === '"' ||
    ch === "'" ||
    ch === '`' ||
    ch === '>' ||
    ch === '<'
  );
}

function isPrecededByDlxWord(script: string, index: number): boolean {
  let cursor = index - 1;
  while (cursor >= 0 && (script[cursor] === ' ' || script[cursor] === '\t')) {
    cursor--;
  }
  if (cursor < 2) {
    return false;
  }
  const wordStart = cursor - 2;
  if (script.slice(wordStart, cursor + 1) !== 'dlx') {
    return false;
  }
  const beforeDlx = wordStart > 0 ? script[wordStart - 1] : undefined;
  return beforeDlx === undefined || beforeDlx === ' ' || beforeDlx === '\t';
}

function containsStandaloneTsdownToken(script: string): boolean {
  const target = 'tsdown';
  let searchFrom = 0;
  while (searchFrom < script.length) {
    const idx = script.indexOf(target, searchFrom);
    if (idx === -1) {
      return false;
    }
    searchFrom = idx + target.length;
    const left = idx > 0 ? script[idx - 1] : undefined;
    if (!isTsdownLeftBoundary(left)) {
      continue;
    }
    let end = idx + target.length;
    if (script.startsWith('.cmd', end) || script.startsWith('.exe', end)) {
      end += 4;
    }
    const right = end < script.length ? script[end] : undefined;
    if (!isTsdownRightBoundary(right)) {
      continue;
    }
    if (left !== '/' && left !== '\\' && isPrecededByDlxWord(script, idx)) {
      continue;
    }
    return true;
  }
  return false;
}

function scriptHasTsdownConfigFlag(script: string): boolean {
  if (!containsStandaloneTsdownToken(script)) {
    return false;
  }
  const target = 'tsdown';
  let searchFrom = 0;
  while (searchFrom < script.length) {
    const idx = script.indexOf(target, searchFrom);
    if (idx === -1) {
      return false;
    }
    searchFrom = idx + target.length;
    const left = idx > 0 ? script[idx - 1] : undefined;
    if (!isTsdownLeftBoundary(left)) {
      continue;
    }
    let end = idx + target.length;
    if (script.startsWith('.cmd', end) || script.startsWith('.exe', end)) {
      end += 4;
    }
    const right = end < script.length ? script[end] : undefined;
    if (!isTsdownRightBoundary(right)) {
      continue;
    }
    // Scan following tokens in the same command segment up to a separator or `--`.
    let cursor = end;
    let quote: "'" | '"' | undefined;
    let token = '';
    const args: Array<string> = [];
    const flush = () => {
      if (token.length > 0) {
        args.push(token);
        token = '';
      }
    };
    while (cursor < script.length) {
      const ch = script[cursor];
      if (quote !== undefined) {
        if (ch === quote) {
          quote = undefined;
        } else {
          token += ch;
        }
        cursor++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        cursor++;
        continue;
      }
      if (ch === '|' || ch === '&' || ch === ';' || ch === '\n' || ch === '\r') {
        break;
      }
      if (ch === ' ' || ch === '\t') {
        flush();
      } else {
        token += ch;
      }
      cursor++;
    }
    flush();
    if (hasUnsupportedTsdownConfigFlag(args)) {
      return true;
    }
  }
  return false;
}

const FALLBACK_DIR_CHANGE_COMMANDS = new Set([
  'cd',
  'pushd',
  'popd',
  'chdir',
  '.',
  'source',
  'eval',
]);

const FALLBACK_SHELL_PREFIX_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', '!']);

interface FallbackScanToken {
  value: string;
  quoted: boolean;
  assignmentPrefixQuoted: boolean;
}

interface FallbackScanFrame {
  kind: 'root' | 'cmdsub' | 'backtick';
  inDoubleQuote: boolean;
  parenDepth: number;
  sawDirChange: boolean;
  tokens: Array<FallbackScanToken>;
  currentToken: string;
  hasToken: boolean;
  tokenQuoted: boolean;
  assignmentPrefixQuoted: boolean;
  seenEquals: boolean;
}

function createFallbackScanFrame(
  kind: 'root' | 'cmdsub' | 'backtick',
  sawDirChange = false,
): FallbackScanFrame {
  return {
    kind,
    inDoubleQuote: false,
    parenDepth: kind === 'cmdsub' ? 1 : 0,
    sawDirChange,
    tokens: [],
    currentToken: '',
    hasToken: false,
    tokenQuoted: false,
    assignmentPrefixQuoted: false,
    seenEquals: false,
  };
}

function flushFallbackToken(frame: FallbackScanFrame): void {
  if (!frame.hasToken) {
    return;
  }
  frame.tokens.push({
    value: frame.currentToken,
    quoted: frame.tokenQuoted,
    assignmentPrefixQuoted: frame.assignmentPrefixQuoted,
  });
  frame.currentToken = '';
  frame.hasToken = false;
  frame.tokenQuoted = false;
  frame.assignmentPrefixQuoted = false;
  frame.seenEquals = false;
}

function segmentMayChangeDirectory(tokens: ReadonlyArray<FallbackScanToken>): boolean {
  let idx = 0;
  while (
    idx < tokens.length &&
    !tokens[idx].quoted &&
    FALLBACK_SHELL_PREFIX_KEYWORDS.has(tokens[idx].value)
  ) {
    idx++;
  }
  while (
    idx < tokens.length &&
    !tokens[idx].assignmentPrefixQuoted &&
    isEnvAssignment(tokens[idx].value)
  ) {
    idx++;
  }
  if (idx >= tokens.length) {
    return false;
  }
  return FALLBACK_DIR_CHANGE_COMMANDS.has(tokens[idx].value);
}

function segmentContainsTsdown(tokens: ReadonlyArray<FallbackScanToken>): boolean {
  return tokens.some((token) => containsStandaloneTsdownToken(token.value));
}

function finishFallbackSegment(frame: FallbackScanFrame): boolean {
  flushFallbackToken(frame);
  if (frame.tokens.length === 0) {
    return false;
  }
  const tokens = frame.tokens;
  frame.tokens = [];
  if (segmentMayChangeDirectory(tokens)) {
    frame.sawDirChange = true;
  }
  return frame.sawDirChange && segmentContainsTsdown(tokens);
}

function markFallbackTokenQuoted(frame: FallbackScanFrame): void {
  frame.hasToken = true;
  frame.tokenQuoted = true;
  if (!frame.seenEquals) {
    frame.assignmentPrefixQuoted = true;
  }
}

function appendFallbackChar(frame: FallbackScanFrame, ch: string): void {
  frame.currentToken += ch;
  frame.hasToken = true;
  if (ch === '=') {
    frame.seenEquals = true;
  }
}

function fallbackScriptMayChangeDirectory(script: string): boolean {
  if (!containsStandaloneTsdownToken(script)) {
    return false;
  }

  const stack: Array<FallbackScanFrame> = [createFallbackScanFrame('root')];
  let i = 0;

  while (i < script.length) {
    const frame = stack.at(-1);
    if (!frame) {
      break;
    }
    const ch = script[i];

    if (frame.inDoubleQuote) {
      if (ch === '\\' && i + 1 < script.length) {
        const next = script[i + 1];
        if (next === '\n') {
          i += 2;
          continue;
        }
        if (next === '\r' && script[i + 2] === '\n') {
          i += 3;
          continue;
        }
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          appendFallbackChar(frame, next);
          i += 2;
          continue;
        }
        appendFallbackChar(frame, '\\');
        appendFallbackChar(frame, next);
        i += 2;
        continue;
      }
      if (ch === '$' && script[i + 1] === '(') {
        frame.hasToken = true;
        stack.push(createFallbackScanFrame('cmdsub', frame.sawDirChange));
        i += 2;
        continue;
      }
      if (ch === '`') {
        frame.hasToken = true;
        stack.push(createFallbackScanFrame('backtick', frame.sawDirChange));
        i++;
        continue;
      }
      if (ch === '"') {
        frame.inDoubleQuote = false;
        i++;
        continue;
      }
      appendFallbackChar(frame, ch);
      i++;
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      flushFallbackToken(frame);
      i++;
      continue;
    }

    if (ch === '#' && !frame.hasToken) {
      while (i < script.length && script[i] !== '\n' && script[i] !== '\r') {
        i++;
      }
      continue;
    }

    if (ch === "'") {
      markFallbackTokenQuoted(frame);
      i++;
      while (i < script.length && script[i] !== "'") {
        appendFallbackChar(frame, script[i]);
        i++;
      }
      if (i < script.length) {
        i++;
      }
      continue;
    }

    if (ch === '"') {
      markFallbackTokenQuoted(frame);
      frame.inDoubleQuote = true;
      i++;
      continue;
    }

    if (ch === '\\' && i + 1 < script.length) {
      const next = script[i + 1];
      if (next === '\n') {
        i += 2;
        continue;
      }
      if (next === '\r' && script[i + 2] === '\n') {
        i += 3;
        continue;
      }
      markFallbackTokenQuoted(frame);
      appendFallbackChar(frame, next);
      i += 2;
      continue;
    }

    if (ch === '$' && script[i + 1] === '(') {
      frame.hasToken = true;
      stack.push(createFallbackScanFrame('cmdsub', frame.sawDirChange));
      i += 2;
      continue;
    }

    if (ch === '$' && script[i + 1] === '{') {
      appendFallbackChar(frame, '$');
      appendFallbackChar(frame, '{');
      i += 2;
      continue;
    }

    if (ch === '`') {
      if (frame.kind === 'backtick') {
        if (finishFallbackSegment(frame)) {
          return true;
        }
        stack.pop();
        i++;
        continue;
      }
      frame.hasToken = true;
      stack.push(createFallbackScanFrame('backtick', frame.sawDirChange));
      i++;
      continue;
    }

    if (ch === '(') {
      if (finishFallbackSegment(frame)) {
        return true;
      }
      if (frame.kind === 'cmdsub') {
        frame.parenDepth++;
      }
      i++;
      continue;
    }

    if (ch === ')') {
      if (finishFallbackSegment(frame)) {
        return true;
      }
      if (frame.kind === 'cmdsub') {
        frame.parenDepth--;
        if (frame.parenDepth === 0) {
          stack.pop();
        }
      }
      i++;
      continue;
    }

    if (
      ch === ';' ||
      ch === '\n' ||
      ch === '\r' ||
      ch === '|' ||
      ch === '&' ||
      ((ch === '{' || ch === '}') && !frame.hasToken)
    ) {
      if (finishFallbackSegment(frame)) {
        return true;
      }
      if ((ch === '|' && script[i + 1] === '|') || (ch === '&' && script[i + 1] === '&')) {
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    appendFallbackChar(frame, ch);
    i++;
  }

  for (let s = stack.length - 1; s >= 0; s--) {
    if (finishFallbackSegment(stack[s])) {
      return true;
    }
  }
  return false;
}

const PNPM_DIR_FLAGS = new Set(['-C', '--dir', '--prefix']);
const PNPM_FILTER_FLAGS = new Set(['-F', '--filter', '--filter-prod']);
const PNPM_OTHER_VALUE_FLAGS = new Set([
  '--test-pattern',
  '--changed-files-ignore-pattern',
  '--workspace-concurrency',
  '--loglevel',
  '--reporter',
]);
const PNPM_VALUE_FLAGS = new Set([
  ...PNPM_DIR_FLAGS,
  ...PNPM_FILTER_FLAGS,
  ...PNPM_OTHER_VALUE_FLAGS,
]);

const NPM_DIR_FLAGS = new Set(['-C', '--prefix']);
const NPM_WORKSPACE_FLAGS = new Set(['-w', '--workspace']);
const NPM_VALUE_FLAGS = new Set([...NPM_WORKSPACE_FLAGS, ...NPM_DIR_FLAGS]);
const NPM_EXEC_OTHER_VALUE_FLAGS = new Set([
  '-p',
  '--package',
  '--registry',
  '--userconfig',
  '--cache',
  '--loglevel',
]);
const YARN_FOREACH_VALUE_FLAGS = new Set([
  '--from',
  '--include',
  '--exclude',
  '-j',
  '--jobs',
  '--since',
]);
const CONCURRENTLY_VALUE_FLAGS = new Set([
  '-n',
  '--names',
  '--name-separator',
  '-c',
  '--prefix-colors',
  '-p',
  '--prefix',
  '-l',
  '--prefix-length',
  '-t',
  '--timestamp-format',
  '-m',
  '--max-processes',
  '-s',
  '--success',
  '--restart-tries',
  '--restart-after',
  '--default-input-target',
  '--kill-signal',
  '--kill-timeout',
  '--hide',
]);
const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']);
const BUN_SCOPE_VALUE_FLAGS = new Set(['--cwd', '--filter', '-F']);
const VP_EXEC_BOOL_FLAGS = new Set([
  '--parallel',
  '--reverse',
  '--report-summary',
  '--fail-if-no-match',
]);
const BUN_VALUE_FLAGS = new Set([
  '--env-file',
  '-c',
  '--config',
  '-r',
  '--preload',
  '--conditions',
  '--shell',
  '--elide-lines',
]);
const DOTENV_VALUE_FLAGS = new Set(['-e', '--env', '-v', '--variable', '-p', '--pick']);
const EXEC_VALUE_FLAGS = new Set(['-a']);
const TIME_VALUE_FLAGS = new Set(['-f', '--format', '-o', '--output']);
const CAFFEINATE_VALUE_FLAGS = new Set(['-t', '-w']);
const NICE_VALUE_FLAGS = new Set(['-n', '--adjustment']);
const TIMEOUT_VALUE_FLAGS = new Set(['-k', '--kill-after', '-s', '--signal']);
const NON_CWD_SHELL_STATE_COMMANDS = new Set(['export', 'set', 'unset']);
const TSDOWN_FALLBACK_PREFIX_KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'do',
  'done',
  'fi',
  '!',
]);
const EMPTY_SCRIPT_NAMES: ReadonlySet<string> = new Set();
const MAX_TSDOWN_SCRIPT_RECURSION_DEPTH = 8;
const MAX_STATIC_AST_STRING_LENGTH = 4096;

interface BunFlagsScanResult {
  next: number;
  hasScopeFlag: boolean;
}

function skipBunFlags(values: ReadonlyArray<string>, startIndex: number): BunFlagsScanResult {
  let next = startIndex;
  let hasScopeFlag = false;
  while (next < values.length) {
    const arg = values[next];
    if (arg === '--') {
      next++;
      break;
    }
    if (BUN_SCOPE_VALUE_FLAGS.has(arg)) {
      hasScopeFlag = true;
      next += 2;
      continue;
    }
    if (BUN_VALUE_FLAGS.has(arg)) {
      next += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      if (
        arg === '--workspaces' ||
        arg.startsWith('--cwd=') ||
        arg.startsWith('--filter=') ||
        arg.startsWith('-F=')
      ) {
        hasScopeFlag = true;
      }
      next++;
      continue;
    }
    break;
  }
  return { next, hasScopeFlag };
}

function skipWrapperFlags(
  values: ReadonlyArray<string>,
  startIndex: number,
  valueFlags?: ReadonlySet<string>,
): number {
  let next = startIndex;
  while (next < values.length) {
    const arg = values[next];
    if (arg === '--') {
      next++;
      break;
    }
    if (valueFlags?.has(arg)) {
      next += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      next++;
      continue;
    }
    break;
  }
  return next;
}

interface VpExecInvocation {
  dirArgs: Array<string | undefined>;
  filters: Array<string>;
  recursive: boolean;
  workspaceRoot: boolean;
  transitive: boolean;
  shellMode: boolean;
  uncertain: boolean;
  commandIndex: number;
}

function splitAsciiWhitespace(value: string): Array<string> {
  const tokens: Array<string> = [];
  let start = -1;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    const isSpace = ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
    if (isSpace) {
      if (start !== -1) {
        tokens.push(value.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) {
    tokens.push(value.slice(start));
  }
  return tokens;
}

function pushVpExecFilters(filters: Array<string>, rawValue: string | undefined): void {
  if (rawValue === undefined) {
    filters.push('');
    return;
  }
  const tokens = splitAsciiWhitespace(rawValue);
  if (tokens.length === 0) {
    filters.push('');
    return;
  }
  for (const token of tokens) {
    filters.push(token);
  }
}

function parseVpExecInvocation(
  values: ReadonlyArray<string>,
  startIndex: number,
): VpExecInvocation | undefined {
  let next = startIndex;
  const dirArgs: Array<string | undefined> = [];
  let uncertain = false;

  while (next < values.length) {
    const arg = values[next];
    if (arg === '--') {
      next++;
      break;
    }
    if (arg === '-C' || arg === '--cwd') {
      dirArgs.push(values[next + 1]);
      next += next + 1 < values.length ? 2 : 1;
      continue;
    }
    if (arg.startsWith('-C=')) {
      dirArgs.push(arg.slice(3));
      next++;
      continue;
    }
    if (arg.startsWith('--cwd=')) {
      dirArgs.push(arg.slice('--cwd='.length));
      next++;
      continue;
    }
    if (arg.startsWith('-C') && arg.length > 2) {
      dirArgs.push(arg.slice(2));
      next++;
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      uncertain = true;
      next++;
      continue;
    }
    break;
  }

  if (values[next] !== 'exec') {
    return undefined;
  }
  next++;

  const filters: Array<string> = [];
  let recursive = false;
  let workspaceRoot = false;
  let transitive = false;
  let shellMode = false;

  while (next < values.length) {
    const arg = values[next];
    if (arg === '--') {
      next++;
      break;
    }
    if (arg === '--shell-mode') {
      shellMode = true;
      next++;
      continue;
    }
    if (arg === '--recursive') {
      recursive = true;
      next++;
      continue;
    }
    if (arg === '--workspace-root') {
      workspaceRoot = true;
      next++;
      continue;
    }
    if (arg === '--transitive') {
      transitive = true;
      next++;
      continue;
    }
    if (arg === '--filter') {
      pushVpExecFilters(filters, values[next + 1]);
      next += next + 1 < values.length ? 2 : 1;
      continue;
    }
    if (arg.startsWith('--filter=')) {
      pushVpExecFilters(filters, arg.slice('--filter='.length));
      next++;
      continue;
    }
    if (arg === '--resume-from') {
      next += next + 1 < values.length ? 2 : 1;
      continue;
    }
    if (arg.startsWith('--resume-from=')) {
      next++;
      continue;
    }
    if (VP_EXEC_BOOL_FLAGS.has(arg)) {
      next++;
      continue;
    }
    if (arg.startsWith('--')) {
      uncertain = true;
      next++;
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      let consumedNext = false;
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j];
        if (ch === 'c') {
          shellMode = true;
        } else if (ch === 'r') {
          recursive = true;
        } else if (ch === 'w') {
          workspaceRoot = true;
        } else if (ch === 't') {
          transitive = true;
        } else if (ch === 'F') {
          if (j + 1 < arg.length) {
            const rawFilter = arg.slice(j + 1);
            pushVpExecFilters(filters, rawFilter.startsWith('=') ? rawFilter.slice(1) : rawFilter);
          } else {
            pushVpExecFilters(filters, values[next + 1]);
            consumedNext = next + 1 < values.length;
          }
          break;
        } else {
          uncertain = true;
          break;
        }
      }
      next += consumedNext ? 2 : 1;
      continue;
    }
    break;
  }

  return {
    dirArgs,
    filters,
    recursive,
    workspaceRoot,
    transitive,
    shellMode,
    uncertain,
    commandIndex: next,
  };
}

function segmentRequiresTsdown(
  values: ReadonlyArray<string>,
  scriptNames: ReadonlySet<string>,
  depth: number,
): boolean {
  let index = 0;
  let effectiveScriptNames = scriptNames;

  while (index < values.length) {
    const startIndex = index;

    while (index < values.length && isEnvAssignment(values[index])) {
      index++;
    }
    if (index >= values.length) {
      return false;
    }

    const token = values[index];
    const baseName = commandBaseName(token);

    if (baseName === 'cross-env-shell') {
      index++;
      while (index < values.length && isEnvAssignment(values[index])) {
        index++;
      }
      const remaining = values.slice(index);
      return (
        remaining.some((cmd) => scriptRequiresTsdown(cmd, effectiveScriptNames, depth + 1)) ||
        (remaining.length > 1 &&
          scriptRequiresTsdown(remaining.join(' '), effectiveScriptNames, depth + 1))
      );
    }

    if (baseName === 'cross-env') {
      index++;
      continue;
    }

    if (baseName === 'env') {
      index++;
      while (index < values.length) {
        const arg = values[index];
        if (arg === '--') {
          index++;
          break;
        }
        if (ENV_VALUE_FLAGS.has(arg)) {
          if (arg === '-C' || arg === '--chdir') {
            effectiveScriptNames = EMPTY_SCRIPT_NAMES;
          }
          index += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          if (arg.startsWith('--chdir=')) {
            effectiveScriptNames = EMPTY_SCRIPT_NAMES;
          }
          index++;
          continue;
        }
        break;
      }
      continue;
    }

    if (baseName === 'pnpm') {
      let next = index + 1;
      let hasScopeFlag = false;
      while (next < values.length) {
        const arg = values[next];
        if (arg === '--') {
          next++;
          break;
        }
        if (PNPM_VALUE_FLAGS.has(arg)) {
          hasScopeFlag = true;
          next += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          if (
            arg === '-r' ||
            arg === '--recursive' ||
            arg.startsWith('--filter=') ||
            arg.startsWith('-F=') ||
            arg.startsWith('--dir=') ||
            arg.startsWith('-C=')
          ) {
            hasScopeFlag = true;
          }
          next++;
          continue;
        }
        break;
      }
      const sub = values[next];
      if (sub === undefined || sub === 'dlx' || sub === 'run' || sub === 'run-script') {
        return false;
      }
      if (sub === 'exec') {
        next++;
        let shellMode = false;
        while (next < values.length) {
          const arg = values[next];
          if (arg === '--') {
            next++;
            break;
          }
          if (arg === '-c' || arg === '--shell-mode') {
            shellMode = true;
            next++;
            continue;
          }
          if (arg.startsWith('-')) {
            next++;
            continue;
          }
          break;
        }
        if (shellMode) {
          const remaining = values.slice(next);
          return (
            remaining.some((cmd) => scriptRequiresTsdown(cmd, effectiveScriptNames, depth + 1)) ||
            (remaining.length > 1 &&
              scriptRequiresTsdown(remaining.join(' '), effectiveScriptNames, depth + 1))
          );
        }
        index = next;
        continue;
      }
      if (matchesCommandName(sub, 'tsdown')) {
        return hasScopeFlag || !effectiveScriptNames.has('tsdown');
      }
      return false;
    }

    if (baseName === 'npm') {
      let next = index + 1;
      while (next < values.length) {
        const arg = values[next];
        if (arg === '--') {
          next++;
          break;
        }
        if (NPM_VALUE_FLAGS.has(arg)) {
          next += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          next++;
          continue;
        }
        break;
      }
      if (values[next] !== 'exec') {
        return false;
      }
      next++;
      while (next < values.length) {
        const arg = values[next];
        if (arg === '--') {
          next++;
          break;
        }
        if ((arg === '-c' || arg === '--call') && next + 1 < values.length) {
          return scriptRequiresTsdown(values[next + 1], effectiveScriptNames, depth + 1);
        }
        if (arg.startsWith('--call=')) {
          return scriptRequiresTsdown(arg.slice('--call='.length), effectiveScriptNames, depth + 1);
        }
        if (arg === '-p' || arg === '--package' || NPM_VALUE_FLAGS.has(arg)) {
          next += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          next++;
          continue;
        }
        break;
      }
      index = next;
      continue;
    }

    if (baseName === 'yarn') {
      let next = index + 1;
      let hasScopeFlag = false;
      while (next < values.length) {
        const arg = values[next];
        if (arg === '--') {
          next++;
          break;
        }
        if (arg === '--cwd') {
          hasScopeFlag = true;
          next += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          if (arg.startsWith('--cwd=')) {
            hasScopeFlag = true;
          }
          next++;
          continue;
        }
        break;
      }
      if (values[next] === 'workspace' && next + 2 < values.length) {
        hasScopeFlag = true;
        next += 2;
      } else if (values[next] === 'workspaces' && values[next + 1] === 'foreach') {
        hasScopeFlag = true;
        next += 2;
        while (next < values.length) {
          const arg = values[next];
          if (arg === '--') {
            next++;
            break;
          }
          if (YARN_FOREACH_VALUE_FLAGS.has(arg)) {
            next += 2;
            continue;
          }
          if (arg.startsWith('-')) {
            next++;
            continue;
          }
          break;
        }
      }
      const sub = values[next];
      if (sub === undefined || sub === 'dlx') {
        return false;
      }
      if (sub === 'run') {
        next++;
        let forceBinary = false;
        while (next < values.length) {
          const arg = values[next];
          if (arg === '--') {
            next++;
            break;
          }
          if (arg === '--cwd') {
            hasScopeFlag = true;
            next += 2;
            continue;
          }
          if (
            arg === '-B' ||
            arg === '--binaries-only' ||
            arg === '-T' ||
            arg === '--top-level' ||
            arg === '-BT' ||
            arg === '-TB'
          ) {
            forceBinary = true;
            next++;
            continue;
          }
          if (arg.startsWith('-')) {
            if (arg.startsWith('--cwd=')) {
              hasScopeFlag = true;
            }
            next++;
            continue;
          }
          break;
        }
        const target = values[next];
        if (target !== undefined && matchesCommandName(target, 'tsdown')) {
          return forceBinary || hasScopeFlag || !effectiveScriptNames.has('tsdown');
        }
        return false;
      }
      if (sub === 'exec') {
        next++;
        if (values[next] === '--') {
          next++;
        }
        index = next;
        continue;
      }
      if (matchesCommandName(sub, 'tsdown')) {
        return hasScopeFlag || !effectiveScriptNames.has('tsdown');
      }
      return false;
    }

    if (baseName === 'bun') {
      const beforeSub = skipBunFlags(values, index + 1);
      let next = beforeSub.next;
      let hasScopeFlag = beforeSub.hasScopeFlag;
      const sub = values[next];
      if (sub === undefined) {
        return false;
      }
      if (sub === 'run') {
        const afterRun = skipBunFlags(values, next + 1);
        next = afterRun.next;
        hasScopeFlag = hasScopeFlag || afterRun.hasScopeFlag;
        const target = values[next];
        if (target !== undefined && matchesCommandName(target, 'tsdown')) {
          return hasScopeFlag || !effectiveScriptNames.has('tsdown');
        }
        return false;
      }
      if (sub === 'x') {
        next++;
        while (values[next] === '--bun' || values[next] === '-b') {
          next++;
        }
        if (values[next] === '--') {
          next++;
        }
        index = next;
        continue;
      }
      if (matchesCommandName(sub, 'tsdown')) {
        return hasScopeFlag || !effectiveScriptNames.has('tsdown');
      }
      return false;
    }

    if (baseName === 'npx' || baseName === 'pnpx' || baseName === 'bunx') {
      let next = index + 1;
      while (next < values.length) {
        const arg = values[next];
        if (arg === '--') {
          next++;
          break;
        }
        if ((arg === '-c' || arg === '--call') && next + 1 < values.length) {
          return scriptRequiresTsdown(values[next + 1], effectiveScriptNames, depth + 1);
        }
        if (arg.startsWith('--call=')) {
          return scriptRequiresTsdown(arg.slice('--call='.length), effectiveScriptNames, depth + 1);
        }
        if (arg === '-p' || arg === '--package' || NPM_VALUE_FLAGS.has(arg)) {
          next += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          next++;
          continue;
        }
        break;
      }
      index = next;
      continue;
    }

    if (matchesCommandName(token, 'vp')) {
      const invocation = parseVpExecInvocation(values, index + 1);
      if (!invocation) {
        return false;
      }
      if (
        invocation.dirArgs.length > 0 ||
        invocation.filters.length > 0 ||
        invocation.recursive ||
        invocation.workspaceRoot ||
        invocation.transitive ||
        invocation.uncertain
      ) {
        effectiveScriptNames = EMPTY_SCRIPT_NAMES;
      }
      if (invocation.shellMode) {
        const remaining = values.slice(invocation.commandIndex);
        return (
          remaining.length > 0 &&
          scriptRequiresTsdown(remaining.join(' '), effectiveScriptNames, depth + 1)
        );
      }
      index = invocation.commandIndex;
      continue;
    }

    if (baseName === 'sh' || baseName === 'bash' || baseName === 'zsh') {
      for (let i = index + 1; i < values.length; i++) {
        if (values[i] === '--') {
          break;
        }
        if (isShellCommandFlag(values[i]) && i + 1 < values.length) {
          return scriptRequiresTsdown(values[i + 1], effectiveScriptNames, depth + 1);
        }
      }
      return false;
    }

    if (baseName === 'concurrently') {
      for (let i = index + 1; i < values.length; i++) {
        if (scriptRequiresTsdown(values[i], effectiveScriptNames, depth + 1)) {
          return true;
        }
      }
      return false;
    }

    if (baseName === 'nodemon') {
      for (let i = index + 1; i < values.length; i++) {
        const arg = values[i];
        if ((arg === '-x' || arg === '--exec') && i + 1 < values.length) {
          if (scriptRequiresTsdown(values[i + 1], effectiveScriptNames, depth + 1)) {
            return true;
          }
          i++;
        } else if (arg.startsWith('--exec=')) {
          if (scriptRequiresTsdown(arg.slice('--exec='.length), effectiveScriptNames, depth + 1)) {
            return true;
          }
        }
      }
      return false;
    }

    if (matchesCommandName(token, 'tsdown')) {
      return true;
    }

    if (matchesCommandName(token, 'dotenv') || matchesCommandName(token, 'dotenv-cli')) {
      const next = skipWrapperFlags(values, index + 1, DOTENV_VALUE_FLAGS);
      if (next < values.length) {
        index = next;
        continue;
      }
      return false;
    }

    if (baseName === 'command') {
      let next = index + 1;
      while (next < values.length) {
        const arg = values[next];
        if (arg === '--') {
          next++;
          break;
        }
        if (
          arg === '-v' ||
          arg === '-V' ||
          arg === '-pv' ||
          arg === '-vp' ||
          arg === '-pV' ||
          arg === '-Vp'
        ) {
          return false;
        }
        if (arg.startsWith('-')) {
          next++;
          continue;
        }
        break;
      }
      if (next < values.length) {
        index = next;
        continue;
      }
      return false;
    }

    if (baseName === 'exec') {
      const next = skipWrapperFlags(values, index + 1, EXEC_VALUE_FLAGS);
      if (next < values.length) {
        index = next;
        continue;
      }
      return false;
    }

    if (baseName === 'nohup') {
      const next = skipWrapperFlags(values, index + 1);
      if (next < values.length) {
        index = next;
        continue;
      }
      return false;
    }

    if (baseName === 'time') {
      const next = skipWrapperFlags(values, index + 1, TIME_VALUE_FLAGS);
      if (next < values.length) {
        index = next;
        continue;
      }
      return false;
    }

    if (baseName === 'caffeinate') {
      const next = skipWrapperFlags(values, index + 1, CAFFEINATE_VALUE_FLAGS);
      if (next < values.length) {
        index = next;
        continue;
      }
      return false;
    }

    if (baseName === 'nice') {
      const next = skipWrapperFlags(values, index + 1, NICE_VALUE_FLAGS);
      if (next < values.length) {
        index = next;
        continue;
      }
      return false;
    }

    if (baseName === 'timeout') {
      const durationIndex = skipWrapperFlags(values, index + 1, TIMEOUT_VALUE_FLAGS);
      const next = durationIndex + 1;
      if (next < values.length) {
        index = next;
        continue;
      }
      return false;
    }

    if (baseName !== 'echo' && baseName !== 'printf') {
      const sep = values.indexOf('--', index + 1);
      if (sep !== -1 && sep + 1 < values.length) {
        index = sep + 1;
        continue;
      }
    }

    if (index === startIndex) {
      break;
    }
  }

  return false;
}

function segmentChangesShellState(values: ReadonlyArray<string>): boolean {
  let start = 0;
  while (start < values.length && isEnvAssignment(values[start])) {
    start++;
  }
  const command = values[start];
  return command !== undefined && (SHELL_STATE_COMMANDS.includes(command) || command === 'chdir');
}

function scriptRequiresTsdown(
  script: string,
  scriptNames: ReadonlySet<string>,
  depth = 0,
): boolean {
  if (depth > MAX_TSDOWN_SCRIPT_RECURSION_DEPTH || !script.includes('tsdown')) {
    return false;
  }
  const segments = parseLiteralCommands(script, true);
  if (!segments) {
    return containsStandaloneTsdownToken(script);
  }
  let effectiveScriptNames = scriptNames;
  for (const tokens of segments) {
    const values = tokens.map((token) => token.value);
    if (segmentRequiresTsdown(values, effectiveScriptNames, depth)) {
      return true;
    }
    if (segmentChangesShellState(values)) {
      effectiveScriptNames = EMPTY_SCRIPT_NAMES;
    }
  }
  return false;
}

function extractLintStagedCommands(
  lintStaged: PackageManifestWithScripts['lint-staged'],
): Array<string> {
  if (!isObjectValue(lintStaged)) {
    return [];
  }
  const commands: Array<string> = [];
  for (const entry of Object.values(lintStaged)) {
    if (typeof entry === 'string') {
      commands.push(entry);
    } else if (Array.isArray(entry)) {
      for (const item of entry) {
        if (typeof item === 'string') {
          commands.push(item);
        }
      }
    }
  }
  return commands;
}

function packageRequiresTsdown(pkg: PackageManifestWithScripts): boolean {
  const scriptNames = new Set(isObjectValue(pkg.scripts) ? Object.keys(pkg.scripts) : []);
  if (isObjectValue(pkg.scripts)) {
    for (const script of Object.values(pkg.scripts)) {
      if (typeof script === 'string' && scriptRequiresTsdown(script, scriptNames)) {
        return true;
      }
    }
  }
  for (const command of extractLintStagedCommands(pkg['lint-staged'])) {
    if (scriptRequiresTsdown(command, scriptNames)) {
      return true;
    }
  }
  return false;
}

function packageDeclaresAnyTsdownDependency(pkg: DependencyBag): boolean {
  return (
    pkg.dependencies?.tsdown !== undefined ||
    pkg.devDependencies?.tsdown !== undefined ||
    pkg.optionalDependencies?.tsdown !== undefined ||
    pkg.peerDependencies?.tsdown !== undefined
  );
}

function collectTsdownWorkspaceDirs(workspaceInfo: CoreMigrationWorkspace): Array<string> {
  const candidates: Array<string> = [
    workspaceInfo.rootDir,
    ...(workspaceInfo.packages ?? []).map((pkg) => path.join(workspaceInfo.rootDir, pkg.path)),
  ];
  if (workspaceInfo.workspacePatterns?.length) {
    try {
      for (const manifest of findPackageJsonFilesFromPatterns(
        [...workspaceInfo.workspacePatterns],
        workspaceInfo.rootDir,
      )) {
        candidates.push(path.dirname(manifest));
      }
    } catch {
      // Ignore invalid or unreadable workspace patterns.
    }
  }
  const dirs: Array<string> = [];
  const seen = new Set<string>();
  for (const dir of candidates) {
    const realDir = safeRealpath(dir);
    if (seen.has(realDir)) {
      continue;
    }
    seen.add(realDir);
    dirs.push(dir);
  }
  return dirs;
}

interface TsdownWorkspaceIndex {
  rootRealPath: string;
  allDirs: ReadonlySet<string>;
  memberDirs: ReadonlyArray<string>;
  dirByPackageName: ReadonlyMap<string, ReadonlySet<string>>;
  dirByUnscopedName: ReadonlyMap<string, ReadonlySet<string>>;
  scriptNamesByDir: ReadonlyMap<string, ReadonlySet<string>>;
  declaresTsdownByDir: ReadonlyMap<string, boolean>;
}

type TsdownExecScope =
  | { kind: 'all' }
  | { kind: 'dirs'; dirs: ReadonlyArray<string>; preserveRoot?: boolean };

interface TsdownTargetSet {
  all: boolean;
  dirs: Set<string>;
  configFiles: Set<string>;
}

type WorkspaceFilterResolution =
  | { kind: 'all' }
  | { kind: 'dirs'; dirs: ReadonlyArray<string> }
  | { kind: 'none' };

interface ViteConfigRunTaskCommand {
  command: string;
  cwd: string | undefined;
}

function isExistingDirectory(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function isAllAsciiDigits(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    if (!isAsciiDigit(value.charCodeAt(i))) {
      return false;
    }
  }
  return true;
}

function unwrapStaticAstExpression(node: JsonValue | undefined): JsonValue | undefined {
  let current = node;
  while (
    isObjectValue(current) &&
    (current.type === 'TSAsExpression' ||
      current.type === 'TSSatisfiesExpression' ||
      current.type === 'TSNonNullExpression' ||
      current.type === 'TSTypeAssertion' ||
      current.type === 'ParenthesizedExpression')
  ) {
    current = current.expression;
  }
  return current;
}

function getAstTemplateQuasiText(quasi: JsonValue | undefined): string | undefined {
  if (!isObjectValue(quasi) || !isObjectValue(quasi.value)) {
    return undefined;
  }
  if (typeof quasi.value.cooked === 'string') {
    return quasi.value.cooked;
  }
  if (typeof quasi.value.raw === 'string') {
    return quasi.value.raw;
  }
  return undefined;
}

function getStaticAstStringValue(
  node: JsonValue | undefined,
  stringBindings?: ReadonlyMap<string, string>,
): string | undefined {
  const current = unwrapStaticAstExpression(node);
  if (!isObjectValue(current)) {
    return undefined;
  }
  if (current.type === 'Literal' && typeof current.value === 'string') {
    return current.value;
  }
  if (current.type === 'Identifier' && typeof current.name === 'string') {
    return stringBindings?.get(current.name);
  }
  if (current.type === 'BinaryExpression' && current.operator === '+') {
    const left = getStaticAstStringValue(current.left, stringBindings);
    if (left === undefined) {
      return undefined;
    }
    const right = getStaticAstStringValue(current.right, stringBindings);
    if (right === undefined || left.length + right.length > MAX_STATIC_AST_STRING_LENGTH) {
      return undefined;
    }
    return left + right;
  }
  if (
    current.type === 'TemplateLiteral' &&
    Array.isArray(current.quasis) &&
    Array.isArray(current.expressions) &&
    current.quasis.length === current.expressions.length + 1
  ) {
    let result = '';
    for (let i = 0; i < current.quasis.length; i++) {
      const quasiText = getAstTemplateQuasiText(current.quasis[i]);
      if (quasiText === undefined) {
        return undefined;
      }
      result += quasiText;
      if (i < current.expressions.length) {
        const exprText = getStaticAstStringValue(current.expressions[i], stringBindings);
        if (exprText === undefined) {
          return undefined;
        }
        result += exprText;
      }
      if (result.length > MAX_STATIC_AST_STRING_LENGTH) {
        return undefined;
      }
    }
    return result;
  }
  return undefined;
}

function getStaticAstCommandValue(
  node: JsonValue | undefined,
  stringBindings: ReadonlyMap<string, string>,
): string | undefined {
  const direct = getStaticAstStringValue(node, stringBindings);
  if (direct !== undefined) {
    return direct;
  }
  const unwrapped = unwrapStaticAstExpression(node);
  if (
    !isObjectValue(unwrapped) ||
    unwrapped.type !== 'ArrayExpression' ||
    !Array.isArray(unwrapped.elements)
  ) {
    return undefined;
  }
  const parts: Array<string> = [];
  for (const element of unwrapped.elements) {
    const value = getStaticAstStringValue(element, stringBindings);
    if (value === undefined) {
      return undefined;
    }
    parts.push(value);
  }
  return parts.length > 0 ? parts.join(' && ') : undefined;
}

function getStaticAstPropertyKeyName(prop: JsonObject): string | undefined {
  if (prop.computed === true || !isObjectValue(prop.key)) {
    return undefined;
  }
  if (prop.key.type === 'Identifier' && typeof prop.key.name === 'string') {
    return prop.key.name;
  }
  if (prop.key.type === 'Literal' && typeof prop.key.value === 'string') {
    return prop.key.value;
  }
  return undefined;
}

function findObjectAstPropValue(obj: JsonObject, key: string): JsonValue | undefined {
  if (!Array.isArray(obj.properties)) {
    return undefined;
  }
  for (let i = obj.properties.length - 1; i >= 0; i--) {
    const prop = obj.properties[i];
    if (
      isObjectValue(prop) &&
      prop.type === 'Property' &&
      getStaticAstPropertyKeyName(prop) === key
    ) {
      return prop.value;
    }
  }
  return undefined;
}

function collectAstPatternIdentifierNames(node: JsonValue | undefined, target: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectAstPatternIdentifierNames(item, target);
    }
    return;
  }
  if (!isObjectValue(node)) {
    return;
  }
  switch (node.type) {
    case 'Identifier': {
      if (typeof node.name === 'string') {
        target.add(node.name);
      }
      return;
    }
    case 'AssignmentPattern': {
      collectAstPatternIdentifierNames(node.left, target);
      return;
    }
    case 'RestElement': {
      collectAstPatternIdentifierNames(node.argument, target);
      return;
    }
    case 'ArrayPattern': {
      collectAstPatternIdentifierNames(node.elements, target);
      return;
    }
    case 'ObjectPattern': {
      if (Array.isArray(node.properties)) {
        for (const prop of node.properties) {
          if (!isObjectValue(prop)) {
            continue;
          }
          if (prop.type === 'RestElement') {
            collectAstPatternIdentifierNames(prop.argument, target);
          } else if (prop.type === 'Property') {
            collectAstPatternIdentifierNames(prop.value, target);
          }
        }
      }
      return;
    }
    default:
      return;
  }
}

interface StaticAstBindings {
  stringBindings: Map<string, string>;
  objectBindings: Map<string, JsonObject>;
}

function collectStaticAstBindings(rootNode: JsonValue | undefined): StaticAstBindings {
  const candidates: Array<{ name: string; init: JsonValue }> = [];
  const seenDeclarators = new Set<string>();
  const disqualified = new Set<string>();
  const objectBindings = new Map<string, JsonObject>();

  const visit = (node: JsonValue | undefined): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }
    if (!isObjectValue(node)) {
      return;
    }
    switch (node.type) {
      case 'VariableDeclarator': {
        if (
          isObjectValue(node.id) &&
          node.id.type === 'Identifier' &&
          typeof node.id.name === 'string'
        ) {
          const name = node.id.name;
          if (seenDeclarators.has(name)) {
            disqualified.add(name);
            objectBindings.delete(name);
          } else {
            seenDeclarators.add(name);
            if (node.init !== undefined && node.init !== null) {
              candidates.push({ name, init: node.init });
              const initObj = unwrapStaticAstExpression(node.init);
              if (isObjectValue(initObj) && initObj.type === 'ObjectExpression') {
                objectBindings.set(name, initObj);
              }
            } else {
              disqualified.add(name);
            }
          }
        } else {
          collectAstPatternIdentifierNames(node.id, disqualified);
        }
        visit(node.init);
        return;
      }
      case 'AssignmentExpression': {
        collectAstPatternIdentifierNames(node.left, disqualified);
        visit(node.left);
        visit(node.right);
        return;
      }
      case 'UpdateExpression': {
        collectAstPatternIdentifierNames(node.argument, disqualified);
        visit(node.argument);
        return;
      }
      case 'ForInStatement':
      case 'ForOfStatement': {
        collectAstPatternIdentifierNames(node.left, disqualified);
        visit(node.left);
        visit(node.right);
        visit(node.body);
        return;
      }
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        if (
          isObjectValue(node.id) &&
          node.id.type === 'Identifier' &&
          typeof node.id.name === 'string'
        ) {
          disqualified.add(node.id.name);
        }
        if (Array.isArray(node.params)) {
          for (const param of node.params) {
            collectAstPatternIdentifierNames(param, disqualified);
            visit(param);
          }
        }
        visit(node.body);
        return;
      }
      case 'CatchClause': {
        collectAstPatternIdentifierNames(node.param, disqualified);
        visit(node.body);
        return;
      }
      case 'ImportDefaultSpecifier':
      case 'ImportSpecifier':
      case 'ImportNamespaceSpecifier': {
        if (
          isObjectValue(node.local) &&
          node.local.type === 'Identifier' &&
          typeof node.local.name === 'string'
        ) {
          disqualified.add(node.local.name);
        }
        return;
      }
      default: {
        for (const [key, value] of Object.entries(node)) {
          if (
            key === 'type' ||
            key === 'start' ||
            key === 'end' ||
            key === 'loc' ||
            key === 'raw'
          ) {
            continue;
          }
          visit(value);
        }
      }
    }
  };

  visit(rootNode);

  for (const name of disqualified) {
    objectBindings.delete(name);
  }

  const stringBindings = new Map<string, string>();
  let changed = true;
  let passes = 0;
  while (changed && passes < 8) {
    changed = false;
    passes++;
    for (const candidate of candidates) {
      if (disqualified.has(candidate.name) || stringBindings.has(candidate.name)) {
        continue;
      }
      const value = getStaticAstStringValue(candidate.init, stringBindings);
      if (value !== undefined) {
        stringBindings.set(candidate.name, value);
        changed = true;
      }
    }
  }
  return { stringBindings, objectBindings };
}

function extractViteConfigRunTaskCommands(dir: string): Array<ViteConfigRunTaskCommand> {
  let viteConfigPath: string | undefined;
  for (const filename of VITE_CONFIG_FILES) {
    const candidate = path.join(dir, filename);
    if (fs.existsSync(candidate)) {
      viteConfigPath = candidate;
      break;
    }
  }
  if (!viteConfigPath) {
    return [];
  }
  let source: string;
  try {
    source = fs.readFileSync(viteConfigPath, 'utf8');
  } catch {
    return [];
  }
  if (!source.includes('tasks')) {
    return [];
  }
  let astNode: JsonValue | undefined;
  try {
    const analysis = parseJsonValue(analyzeMigrationSource(viteConfigPath, source));
    astNode =
      isObjectValue(analysis) && isObjectValue(analysis.ast) ? analysis.ast.node : undefined;
  } catch {
    return [];
  }

  const baseDir = safeRealpath(dir);
  const { stringBindings, objectBindings } = collectStaticAstBindings(astNode);

  const resolveObjectExpr = (node: JsonValue | undefined): JsonObject | undefined => {
    const unwrapped = unwrapStaticAstExpression(node);
    if (!isObjectValue(unwrapped)) {
      return undefined;
    }
    if (unwrapped.type === 'ObjectExpression') {
      return unwrapped;
    }
    if (unwrapped.type === 'Identifier' && typeof unwrapped.name === 'string') {
      return objectBindings.get(unwrapped.name);
    }
    return undefined;
  };

  const results: Array<ViteConfigRunTaskCommand> = [];

  const collectTasksFromObject = (tasksObj: JsonObject, visited: Set<JsonObject>): void => {
    if (visited.has(tasksObj) || !Array.isArray(tasksObj.properties)) {
      return;
    }
    visited.add(tasksObj);
    for (const prop of tasksObj.properties) {
      if (!isObjectValue(prop)) {
        continue;
      }
      if (prop.type === 'SpreadElement') {
        const spreadObj = resolveObjectExpr(prop.argument);
        if (spreadObj) {
          collectTasksFromObject(spreadObj, visited);
        }
        continue;
      }
      if (prop.type !== 'Property') {
        continue;
      }
      const directCommand = getStaticAstCommandValue(prop.value, stringBindings);
      if (directCommand !== undefined) {
        results.push({ command: directCommand, cwd: baseDir });
        continue;
      }
      const taskObj = resolveObjectExpr(prop.value);
      if (!taskObj) {
        continue;
      }
      const command = getStaticAstCommandValue(
        findObjectAstPropValue(taskObj, 'command'),
        stringBindings,
      );
      if (command === undefined) {
        continue;
      }
      const cwdProp = findObjectAstPropValue(taskObj, 'cwd');
      let taskCwd: string | undefined = baseDir;
      if (cwdProp !== undefined) {
        const cwdUnwrapped = unwrapStaticAstExpression(cwdProp);
        const isExplicitNullish =
          isObjectValue(cwdUnwrapped) &&
          ((cwdUnwrapped.type === 'Identifier' && cwdUnwrapped.name === 'undefined') ||
            (cwdUnwrapped.type === 'Literal' && cwdUnwrapped.value === null));
        if (!isExplicitNullish) {
          const cwdStr = getStaticAstStringValue(cwdUnwrapped, stringBindings);
          if (cwdStr === undefined) {
            taskCwd = undefined;
          } else {
            const trimmed = cwdStr.trim();
            if (trimmed.length === 0) {
              taskCwd = baseDir;
            } else if (trimmed.startsWith('~') || isDynamicShellPath(trimmed)) {
              taskCwd = undefined;
            } else {
              taskCwd = path.resolve(baseDir, trimmed.replaceAll('\\', '/'));
            }
          }
        }
      }
      results.push({ command, cwd: taskCwd });
    }
  };

  const visit = (node: JsonValue | undefined): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }
    if (!isObjectValue(node)) {
      return;
    }
    if (node.type === 'ObjectExpression') {
      const runObj = resolveObjectExpr(findObjectAstPropValue(node, 'run'));
      const tasksObj = runObj
        ? resolveObjectExpr(findObjectAstPropValue(runObj, 'tasks'))
        : undefined;
      if (tasksObj) {
        collectTasksFromObject(tasksObj, new Set());
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'raw') {
        continue;
      }
      visit(value);
    }
  };

  visit(astNode);
  return results;
}

function findOwningWorkspaceDir(
  targetDir: string,
  wsIndex: TsdownWorkspaceIndex,
): string | undefined {
  let current = targetDir;
  while (true) {
    const canonical = safeRealpath(current);
    if (wsIndex.allDirs.has(canonical)) {
      return canonical;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function dirHasTsdownScript(dir: string, wsIndex: TsdownWorkspaceIndex): boolean {
  const realDir = safeRealpath(dir);
  const known = wsIndex.scriptNamesByDir.get(realDir);
  if (known !== undefined) {
    return known.has('tsdown');
  }
  const pkg: PackageManifestWithScripts | undefined = readPackageJsonIfExists(
    path.join(dir, 'package.json'),
  );
  if (pkg && isObjectValue(pkg.scripts)) {
    return Object.hasOwn(pkg.scripts, 'tsdown');
  }
  const owner = findOwningWorkspaceDir(realDir, wsIndex);
  if (owner !== undefined) {
    return wsIndex.scriptNamesByDir.get(owner)?.has('tsdown') ?? false;
  }
  return false;
}

function resolveScopeDirArg(scope: TsdownExecScope, dirArg: string | undefined): TsdownExecScope {
  if (
    dirArg === undefined ||
    dirArg.length === 0 ||
    dirArg.startsWith('~') ||
    isDynamicShellPath(dirArg)
  ) {
    return { kind: 'all' };
  }
  const normalized = dirArg.replaceAll('\\', '/');
  if (path.isAbsolute(normalized) || path.isAbsolute(dirArg)) {
    return { kind: 'dirs', dirs: [path.resolve(normalized)] };
  }
  if (scope.kind === 'all') {
    return { kind: 'all' };
  }
  const resolved: Array<string> = [];
  const seen = new Set<string>();
  for (const dir of scope.dirs) {
    const next = path.resolve(dir, normalized);
    const canonical = safeRealpath(next);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      resolved.push(next);
    }
  }
  return scope.preserveRoot
    ? { kind: 'dirs', dirs: resolved, preserveRoot: true }
    : { kind: 'dirs', dirs: resolved };
}

function resolveWorkspaceFilterSelector(
  rawFilter: string | undefined,
  baseScope: TsdownExecScope,
  wsIndex: TsdownWorkspaceIndex,
  allowUnscopedShorthand: boolean,
): WorkspaceFilterResolution {
  const filter = rawFilter?.trim() ?? '';
  if (filter.length === 0) {
    return { kind: 'none' };
  }
  if (isDynamicShellPath(filter)) {
    return { kind: 'all' };
  }
  if (
    filter.includes('...') ||
    filter.includes('*') ||
    filter.includes('?') ||
    filter.includes('!') ||
    filter.includes('^') ||
    filter.includes('[') ||
    filter.includes(']')
  ) {
    return { kind: 'all' };
  }
  if (filter.startsWith('{') && filter.endsWith('}') && filter.length > 2) {
    const inner = filter.slice(1, -1);
    if (inner.includes('{') || inner.includes('}') || inner.includes(',')) {
      return { kind: 'all' };
    }
    const normalizedInner = inner.replaceAll('\\', '/');
    if (path.isAbsolute(normalizedInner) || path.isAbsolute(inner)) {
      return { kind: 'dirs', dirs: [safeRealpath(path.resolve(normalizedInner))] };
    }
    if (baseScope.kind === 'all') {
      return { kind: 'all' };
    }
    const matched: Array<string> = [];
    const seen = new Set<string>();
    const addDir = (d: string) => {
      if (!seen.has(d)) {
        seen.add(d);
        matched.push(d);
      }
    };
    const isExplicitRelative =
      normalizedInner === '.' ||
      normalizedInner === '..' ||
      normalizedInner.startsWith('./') ||
      normalizedInner.startsWith('../');
    for (const baseDir of baseScope.dirs) {
      const resolved = safeRealpath(path.resolve(baseDir, normalizedInner));
      if (wsIndex.allDirs.has(resolved)) {
        addDir(resolved);
        continue;
      }
      if (!isExplicitRelative) {
        const fromRoot = safeRealpath(path.resolve(wsIndex.rootRealPath, normalizedInner));
        if (wsIndex.allDirs.has(fromRoot)) {
          addDir(fromRoot);
          continue;
        }
      }
      const owner = findOwningWorkspaceDir(resolved, wsIndex);
      if (
        (owner !== undefined && owner !== wsIndex.rootRealPath) ||
        isExistingDirectory(resolved)
      ) {
        addDir(resolved);
      }
    }
    if (matched.length === 0 && !isExplicitRelative) {
      const fromRoot = safeRealpath(path.resolve(wsIndex.rootRealPath, normalizedInner));
      if (wsIndex.allDirs.has(fromRoot)) {
        addDir(fromRoot);
      }
    }
    return matched.length > 0 ? { kind: 'dirs', dirs: matched } : { kind: 'none' };
  }
  if (filter.includes('{') || filter.includes('}')) {
    return { kind: 'all' };
  }

  const byName = wsIndex.dirByPackageName.get(filter);
  if (byName && byName.size > 0) {
    return { kind: 'dirs', dirs: [...byName] };
  }

  if (
    allowUnscopedShorthand &&
    filter !== '.' &&
    filter !== '..' &&
    !filter.startsWith('@') &&
    !filter.includes('/') &&
    !filter.includes('\\')
  ) {
    const byUnscoped = wsIndex.dirByUnscopedName.get(filter);
    if (byUnscoped && byUnscoped.size === 1) {
      return { kind: 'dirs', dirs: [...byUnscoped] };
    }
  }

  const normalized = filter.replaceAll('\\', '/');
  const isExplicitPath =
    filter === '.' ||
    filter === '..' ||
    normalized.startsWith('./') ||
    normalized.startsWith('../') ||
    path.isAbsolute(normalized) ||
    path.isAbsolute(filter);
  if (baseScope.kind === 'all') {
    if (path.isAbsolute(normalized) || path.isAbsolute(filter)) {
      return { kind: 'dirs', dirs: [safeRealpath(path.resolve(normalized))] };
    }
    if (isExplicitPath || (!normalized.startsWith('@') && normalized.includes('/'))) {
      return { kind: 'all' };
    }
    return { kind: 'none' };
  }

  const matched: Array<string> = [];
  const seen = new Set<string>();
  const addDir = (d: string) => {
    if (!seen.has(d)) {
      seen.add(d);
      matched.push(d);
    }
  };
  for (const baseDir of baseScope.dirs) {
    const resolved = safeRealpath(path.resolve(baseDir, normalized));
    if (wsIndex.allDirs.has(resolved)) {
      addDir(resolved);
      continue;
    }
    if (!isExplicitPath && !normalized.startsWith('@')) {
      const fromRoot = safeRealpath(path.resolve(wsIndex.rootRealPath, normalized));
      if (wsIndex.allDirs.has(fromRoot)) {
        addDir(fromRoot);
        continue;
      }
    }
    if (isExplicitPath) {
      const owner = findOwningWorkspaceDir(resolved, wsIndex);
      if (
        (owner !== undefined && owner !== wsIndex.rootRealPath) ||
        isExistingDirectory(resolved)
      ) {
        addDir(resolved);
      }
      continue;
    }
    if (!normalized.startsWith('@') && normalized.includes('/')) {
      const owner = findOwningWorkspaceDir(resolved, wsIndex);
      if (
        (owner !== undefined && owner !== wsIndex.rootRealPath) ||
        isExistingDirectory(resolved)
      ) {
        addDir(resolved);
        continue;
      }
      const fromRoot = safeRealpath(path.resolve(wsIndex.rootRealPath, normalized));
      const rootOwner = findOwningWorkspaceDir(fromRoot, wsIndex);
      if (
        (rootOwner !== undefined && rootOwner !== wsIndex.rootRealPath) ||
        isExistingDirectory(fromRoot)
      ) {
        addDir(fromRoot);
      }
    }
  }
  if (matched.length === 0 && !isExplicitPath && !normalized.startsWith('@')) {
    const fromRoot = safeRealpath(path.resolve(wsIndex.rootRealPath, normalized));
    if (wsIndex.allDirs.has(fromRoot)) {
      addDir(fromRoot);
    } else if (normalized.includes('/')) {
      const rootOwner = findOwningWorkspaceDir(fromRoot, wsIndex);
      if (
        (rootOwner !== undefined && rootOwner !== wsIndex.rootRealPath) ||
        isExistingDirectory(fromRoot)
      ) {
        addDir(fromRoot);
      }
    }
  }
  return matched.length > 0 ? { kind: 'dirs', dirs: matched } : { kind: 'none' };
}

function resolveNpmWorkspaceSelector(
  rawValue: string | undefined,
  baseScope: TsdownExecScope,
  wsIndex: TsdownWorkspaceIndex,
): WorkspaceFilterResolution {
  const selector = rawValue?.trim() ?? '';
  if (selector.length === 0) {
    return { kind: 'none' };
  }
  if (isDynamicShellPath(selector)) {
    return { kind: 'all' };
  }
  const byName = wsIndex.dirByPackageName.get(selector);
  if (byName && byName.size > 0) {
    return { kind: 'dirs', dirs: [...byName] };
  }

  const normalized = selector.replaceAll('\\', '/');
  if (path.isAbsolute(normalized) || path.isAbsolute(selector)) {
    const resolved = safeRealpath(path.resolve(normalized));
    if (wsIndex.allDirs.has(resolved)) {
      return { kind: 'dirs', dirs: [resolved] };
    }
    const children = wsIndex.memberDirs.filter((memberDir) => isPathInside(memberDir, resolved));
    if (children.length > 0) {
      return { kind: 'dirs', dirs: children };
    }
    return isExistingDirectory(resolved) ? { kind: 'dirs', dirs: [resolved] } : { kind: 'none' };
  }

  const candidateBases: Array<string> = [];
  const seenBases = new Set<string>();
  const addBase = (dir: string) => {
    const canonical = safeRealpath(dir);
    if (!seenBases.has(canonical)) {
      seenBases.add(canonical);
      candidateBases.push(canonical);
    }
  };
  if (baseScope.kind === 'dirs') {
    for (const dir of baseScope.dirs) {
      addBase(dir);
    }
  }
  addBase(wsIndex.rootRealPath);

  const matched: Array<string> = [];
  const seenMatched = new Set<string>();
  const addMatched = (dir: string) => {
    if (!seenMatched.has(dir)) {
      seenMatched.add(dir);
      matched.push(dir);
    }
  };
  for (const baseDir of candidateBases) {
    const resolved = safeRealpath(path.resolve(baseDir, normalized));
    if (wsIndex.allDirs.has(resolved)) {
      addMatched(resolved);
      continue;
    }
    const children = wsIndex.memberDirs.filter((memberDir) => isPathInside(memberDir, resolved));
    if (children.length > 0) {
      for (const child of children) {
        addMatched(child);
      }
      continue;
    }
    if (!selector.startsWith('@') && isExistingDirectory(resolved)) {
      addMatched(resolved);
    }
  }
  if (matched.length > 0) {
    return { kind: 'dirs', dirs: matched };
  }
  if (
    baseScope.kind === 'all' &&
    (selector === '.' ||
      selector === '..' ||
      normalized.startsWith('./') ||
      normalized.startsWith('../'))
  ) {
    return { kind: 'all' };
  }
  return { kind: 'none' };
}

function resolveExplicitNodeModulesBinOwnerDir(
  token: string,
  scope: TsdownExecScope,
): TsdownExecScope | undefined {
  const normalized = token.replaceAll('\\', '/');
  const marker = '/node_modules/.bin/';
  let binOwnerRelative: string | undefined;
  if (normalized.startsWith('node_modules/.bin/')) {
    binOwnerRelative = '.';
  } else {
    const idx = normalized.lastIndexOf(marker);
    if (idx !== -1) {
      binOwnerRelative = idx === 0 ? '/' : normalized.slice(0, idx);
    }
  }
  if (binOwnerRelative === undefined) {
    return undefined;
  }
  return resolveScopeDirArg(scope, binOwnerRelative);
}

function recordTsdownConfigArgs(
  configScope: TsdownExecScope,
  targets: TsdownTargetSet,
  wsIndex: TsdownWorkspaceIndex,
  tsdownArgs: ReadonlyArray<string> | undefined,
): void {
  if (!tsdownArgs || tsdownArgs.length === 0) {
    return;
  }
  const configArgs = extractTsdownConfigArgs(tsdownArgs);
  if (configArgs.length === 0) {
    return;
  }
  const baseDirs: Iterable<string> =
    configScope.kind === 'all' || (configScope.dirs.length === 0 && configScope.preserveRoot)
      ? wsIndex.allDirs
      : configScope.dirs;
  for (const rawConfigArg of configArgs) {
    if (!rawConfigArg) {
      continue;
    }
    if (
      rawConfigArg.includes('$') ||
      rawConfigArg.includes('*') ||
      rawConfigArg.includes('?') ||
      rawConfigArg.includes('`')
    ) {
      targets.all = true;
      return;
    }
    if (path.isAbsolute(rawConfigArg)) {
      targets.configFiles.add(safeRealpath(rawConfigArg));
      continue;
    }
    for (const baseDir of baseDirs) {
      targets.configFiles.add(safeRealpath(path.resolve(baseDir, rawConfigArg)));
    }
  }
}

function addScopeTsdownTargets(
  scope: TsdownExecScope,
  targets: TsdownTargetSet,
  wsIndex: TsdownWorkspaceIndex,
  checkScriptShadowing: boolean,
  tsdownArgs?: ReadonlyArray<string>,
  configScope?: TsdownExecScope,
): void {
  if (targets.all) {
    return;
  }
  if (!checkScriptShadowing) {
    if (scope.kind === 'all') {
      targets.all = true;
      return;
    }
    for (const dir of scope.dirs) {
      targets.dirs.add(safeRealpath(dir));
    }
    if (scope.preserveRoot) {
      targets.dirs.add(wsIndex.rootRealPath);
    }
    recordTsdownConfigArgs(configScope ?? scope, targets, wsIndex, tsdownArgs);
    return;
  }
  if (scope.kind === 'all') {
    let matchedAny = false;
    for (const dir of wsIndex.allDirs) {
      if (!dirHasTsdownScript(dir, wsIndex)) {
        targets.dirs.add(dir);
        matchedAny = true;
      }
    }
    if (matchedAny) {
      recordTsdownConfigArgs(configScope ?? scope, targets, wsIndex, tsdownArgs);
    }
    return;
  }
  const matchedDirs: Array<string> = [];
  for (const dir of scope.dirs) {
    if (!dirHasTsdownScript(dir, wsIndex)) {
      const realDir = safeRealpath(dir);
      targets.dirs.add(realDir);
      matchedDirs.push(realDir);
    }
  }
  if (scope.preserveRoot) {
    targets.dirs.add(wsIndex.rootRealPath);
  }
  if (matchedDirs.length > 0 || scope.preserveRoot) {
    recordTsdownConfigArgs(
      configScope ?? { kind: 'dirs', dirs: matchedDirs, preserveRoot: scope.preserveRoot },
      targets,
      wsIndex,
      tsdownArgs,
    );
  }
}

interface PnpmFlagState {
  baseScope: TsdownExecScope;
  filters: Array<string>;
  recursive: boolean;
  workspaceRoot: boolean;
}

function consumeSinglePnpmFlag(
  values: ReadonlyArray<string>,
  i: number,
  state: PnpmFlagState,
): number {
  const arg = values[i];
  if (PNPM_DIR_FLAGS.has(arg)) {
    state.baseScope = resolveScopeDirArg(state.baseScope, values[i + 1]);
    return i + 1 < values.length ? 2 : 1;
  }
  if (arg.startsWith('-C=') || arg.startsWith('--dir=') || arg.startsWith('--prefix=')) {
    state.baseScope = resolveScopeDirArg(state.baseScope, arg.slice(arg.indexOf('=') + 1));
    return 1;
  }
  if (PNPM_FILTER_FLAGS.has(arg)) {
    if (i + 1 < values.length) {
      state.filters.push(values[i + 1]);
      return 2;
    }
    return 1;
  }
  if (arg.startsWith('-F=') || arg.startsWith('--filter=') || arg.startsWith('--filter-prod=')) {
    state.filters.push(arg.slice(arg.indexOf('=') + 1));
    return 1;
  }
  if (arg === '-r' || arg === '--recursive') {
    state.recursive = true;
    return 1;
  }
  if (arg === '-w' || arg === '--workspace-root') {
    state.workspaceRoot = true;
    return 1;
  }
  if (arg === '-rw' || arg === '-wr') {
    state.recursive = true;
    state.workspaceRoot = true;
    return 1;
  }
  if (PNPM_OTHER_VALUE_FLAGS.has(arg)) {
    return i + 1 < values.length ? 2 : 1;
  }
  return 0;
}

function resolvePnpmExecScope(
  state: PnpmFlagState,
  wsIndex: TsdownWorkspaceIndex,
): TsdownExecScope {
  if (state.filters.length > 0) {
    const dirs: Array<string> = [];
    const seen = new Set<string>();
    let hasUnresolvedFilter = false;
    const addDir = (dir: string) => {
      const canonical = safeRealpath(dir);
      if (!seen.has(canonical)) {
        seen.add(canonical);
        dirs.push(canonical);
      }
    };
    for (const filter of state.filters) {
      const resolved = resolveWorkspaceFilterSelector(filter, state.baseScope, wsIndex, true);
      if (resolved.kind === 'all') {
        return { kind: 'all' };
      }
      if (resolved.kind === 'dirs') {
        for (const dir of resolved.dirs) {
          addDir(dir);
        }
      } else {
        hasUnresolvedFilter = true;
      }
    }
    if (state.workspaceRoot) {
      addDir(wsIndex.rootRealPath);
    }
    return hasUnresolvedFilter
      ? { kind: 'dirs', dirs, preserveRoot: true }
      : { kind: 'dirs', dirs };
  }
  if (state.recursive) {
    return { kind: 'all' };
  }
  if (state.workspaceRoot) {
    return { kind: 'dirs', dirs: [wsIndex.rootRealPath] };
  }
  return state.baseScope;
}

interface NpmExecFlagState {
  baseScope: TsdownExecScope;
  workspaces: Array<string>;
  allWorkspaces: boolean;
  includeWorkspaceRoot: boolean;
  callScripts: Array<string>;
}

function consumeSingleNpmFlag(
  values: ReadonlyArray<string>,
  i: number,
  state: NpmExecFlagState,
  allowCall: boolean,
  trailingUnseparated: boolean,
): number {
  const arg = values[i];
  if (NPM_DIR_FLAGS.has(arg)) {
    const nextVal = values[i + 1];
    if (nextVal !== undefined && (!trailingUnseparated || !nextVal.startsWith('-'))) {
      state.baseScope = resolveScopeDirArg(state.baseScope, nextVal);
      return 2;
    }
    if (!trailingUnseparated) {
      state.baseScope = resolveScopeDirArg(state.baseScope, undefined);
    }
    return 1;
  }
  if (arg.startsWith('-C=') || arg.startsWith('--prefix=')) {
    state.baseScope = resolveScopeDirArg(state.baseScope, arg.slice(arg.indexOf('=') + 1));
    return 1;
  }
  if (NPM_WORKSPACE_FLAGS.has(arg)) {
    const nextVal = values[i + 1];
    if (nextVal !== undefined && (!trailingUnseparated || !nextVal.startsWith('-'))) {
      state.workspaces.push(nextVal);
      return 2;
    }
    return 1;
  }
  if (arg.startsWith('-w=') || arg.startsWith('--workspace=')) {
    state.workspaces.push(arg.slice(arg.indexOf('=') + 1));
    return 1;
  }
  if (arg === '--workspaces' || arg === '-ws' || arg === '--workspaces=true') {
    state.allWorkspaces = true;
    return 1;
  }
  if (arg === '--workspaces=false' || arg === '--no-workspaces') {
    state.allWorkspaces = false;
    return 1;
  }
  if (arg === '--include-workspace-root' || arg === '--include-workspace-root=true') {
    state.includeWorkspaceRoot = true;
    return 1;
  }
  if (arg === '--include-workspace-root=false' || arg === '--no-include-workspace-root') {
    state.includeWorkspaceRoot = false;
    return 1;
  }
  if (allowCall) {
    if (arg === '-c' || arg === '--call') {
      const nextVal = values[i + 1];
      if (nextVal !== undefined && (!trailingUnseparated || !nextVal.startsWith('-'))) {
        state.callScripts.push(nextVal);
        return 2;
      }
      return 1;
    }
    if (arg.startsWith('--call=') || arg.startsWith('-c=')) {
      state.callScripts.push(arg.slice(arg.indexOf('=') + 1));
      return 1;
    }
  }
  if (NPM_EXEC_OTHER_VALUE_FLAGS.has(arg)) {
    const nextVal = values[i + 1];
    if (nextVal !== undefined && (!trailingUnseparated || !nextVal.startsWith('-'))) {
      return 2;
    }
    return 1;
  }
  return 0;
}

function resolveNpmExecScope(
  state: NpmExecFlagState,
  wsIndex: TsdownWorkspaceIndex,
): TsdownExecScope {
  if (state.allWorkspaces) {
    if (state.includeWorkspaceRoot) {
      return { kind: 'all' };
    }
    return wsIndex.memberDirs.length > 0
      ? { kind: 'dirs', dirs: wsIndex.memberDirs }
      : { kind: 'dirs', dirs: [], preserveRoot: true };
  }
  if (state.workspaces.length > 0) {
    const dirs: Array<string> = [];
    const seen = new Set<string>();
    let hasUnresolvedWorkspace = false;
    const addDir = (dir: string) => {
      const canonical = safeRealpath(dir);
      if (!seen.has(canonical)) {
        seen.add(canonical);
        dirs.push(canonical);
      }
    };
    for (const selector of state.workspaces) {
      const resolved = resolveNpmWorkspaceSelector(selector, state.baseScope, wsIndex);
      if (resolved.kind === 'all') {
        return { kind: 'all' };
      }
      if (resolved.kind === 'dirs') {
        for (const dir of resolved.dirs) {
          addDir(dir);
        }
      } else {
        hasUnresolvedWorkspace = true;
      }
    }
    if (state.includeWorkspaceRoot) {
      addDir(wsIndex.rootRealPath);
    }
    return hasUnresolvedWorkspace
      ? { kind: 'dirs', dirs, preserveRoot: true }
      : { kind: 'dirs', dirs };
  }
  return state.baseScope;
}

interface BunFlagState {
  baseScope: TsdownExecScope;
  filters: Array<string>;
  allWorkspaces: boolean;
}

function consumeBunTargetFlags(
  values: ReadonlyArray<string>,
  startIndex: number,
  state: BunFlagState,
): number {
  let next = startIndex;
  while (next < values.length) {
    const arg = values[next];
    if (arg === '--') {
      next++;
      break;
    }
    if (arg === '--cwd') {
      state.baseScope = resolveScopeDirArg(state.baseScope, values[next + 1]);
      next += next + 1 < values.length ? 2 : 1;
      continue;
    }
    if (arg.startsWith('--cwd=')) {
      state.baseScope = resolveScopeDirArg(state.baseScope, arg.slice('--cwd='.length));
      next++;
      continue;
    }
    if (arg === '--filter' || arg === '-F') {
      if (next + 1 < values.length) {
        state.filters.push(values[next + 1]);
        next += 2;
      } else {
        next++;
      }
      continue;
    }
    if (arg.startsWith('--filter=') || arg.startsWith('-F=')) {
      state.filters.push(arg.slice(arg.indexOf('=') + 1));
      next++;
      continue;
    }
    if (arg === '--workspaces') {
      state.allWorkspaces = true;
      next++;
      continue;
    }
    if (BUN_VALUE_FLAGS.has(arg)) {
      next += next + 1 < values.length ? 2 : 1;
      continue;
    }
    if (arg.startsWith('-')) {
      next++;
      continue;
    }
    break;
  }
  return next;
}

function resolveBunExecScope(state: BunFlagState, wsIndex: TsdownWorkspaceIndex): TsdownExecScope {
  if (state.filters.length > 0) {
    const dirs: Array<string> = [];
    const seen = new Set<string>();
    let hasUnresolvedFilter = false;
    const addDir = (dir: string) => {
      const canonical = safeRealpath(dir);
      if (!seen.has(canonical)) {
        seen.add(canonical);
        dirs.push(canonical);
      }
    };
    for (const filter of state.filters) {
      const resolved = resolveWorkspaceFilterSelector(filter, state.baseScope, wsIndex, false);
      if (resolved.kind === 'all') {
        return { kind: 'all' };
      }
      if (resolved.kind === 'dirs') {
        for (const dir of resolved.dirs) {
          addDir(dir);
        }
      } else {
        hasUnresolvedFilter = true;
      }
    }
    return hasUnresolvedFilter
      ? { kind: 'dirs', dirs, preserveRoot: true }
      : { kind: 'dirs', dirs };
  }
  if (state.allWorkspaces) {
    return wsIndex.memberDirs.length > 0
      ? { kind: 'dirs', dirs: wsIndex.memberDirs }
      : { kind: 'dirs', dirs: [], preserveRoot: true };
  }
  return state.baseScope;
}

function resolveVpExecScope(
  invocation: VpExecInvocation,
  initialScope: TsdownExecScope,
  wsIndex: TsdownWorkspaceIndex,
): TsdownExecScope {
  let baseScope = initialScope;
  for (const dirArg of invocation.dirArgs) {
    baseScope = resolveScopeDirArg(baseScope, dirArg);
  }
  if (invocation.uncertain || invocation.recursive || invocation.transitive) {
    return { kind: 'all' };
  }
  if (invocation.filters.length > 0) {
    const dirs: Array<string> = [];
    const seen = new Set<string>();
    let hasUnresolvedFilter = false;
    const addDir = (dir: string) => {
      const canonical = safeRealpath(dir);
      if (!seen.has(canonical)) {
        seen.add(canonical);
        dirs.push(canonical);
      }
    };
    for (const filter of invocation.filters) {
      const resolved = resolveWorkspaceFilterSelector(filter, baseScope, wsIndex, true);
      if (resolved.kind === 'all') {
        return { kind: 'all' };
      }
      if (resolved.kind === 'dirs') {
        for (const dir of resolved.dirs) {
          addDir(dir);
        }
      } else {
        hasUnresolvedFilter = true;
      }
    }
    if (invocation.workspaceRoot) {
      addDir(wsIndex.rootRealPath);
    }
    return hasUnresolvedFilter
      ? { kind: 'dirs', dirs, preserveRoot: true }
      : { kind: 'dirs', dirs };
  }
  if (invocation.workspaceRoot) {
    return { kind: 'dirs', dirs: [wsIndex.rootRealPath] };
  }
  return baseScope;
}

function advanceTsdownScriptCwd(
  rawValues: ReadonlyArray<string>,
  currentCwd: string | undefined,
): ScriptCwdTransition {
  let start = 0;
  while (start < rawValues.length && TSDOWN_FALLBACK_PREFIX_KEYWORDS.has(rawValues[start])) {
    start++;
  }
  while (start < rawValues.length && isEnvAssignment(rawValues[start])) {
    start++;
  }
  const command = rawValues[start];
  if (!command) {
    return { nextCwd: currentCwd, changedState: false };
  }
  if (command === 'cd') {
    const args = rawValues.slice(start + 1);
    let i = 0;
    while (i < args.length) {
      const arg = args[i];
      if (arg === '--') {
        i++;
        break;
      }
      if (arg === '-L' || arg === '-P') {
        i++;
        continue;
      }
      break;
    }
    const dirArg = args[i];
    if (
      dirArg === undefined ||
      i + 1 < args.length ||
      dirArg === '-' ||
      dirArg.startsWith('~') ||
      isDynamicShellPath(dirArg)
    ) {
      return { nextCwd: undefined, changedState: true };
    }
    const normalized = dirArg.replaceAll('\\', '/');
    if (path.isAbsolute(normalized) || path.isAbsolute(dirArg)) {
      return { nextCwd: path.resolve(normalized), changedState: true };
    }
    if (currentCwd === undefined) {
      return { nextCwd: undefined, changedState: true };
    }
    return { nextCwd: path.resolve(currentCwd, normalized), changedState: true };
  }
  if (NON_CWD_SHELL_STATE_COMMANDS.has(command)) {
    return { nextCwd: currentCwd, changedState: false };
  }
  if (SHELL_STATE_COMMANDS.includes(command) || command === 'chdir') {
    return { nextCwd: undefined, changedState: true };
  }
  return { nextCwd: currentCwd, changedState: false };
}

interface FallbackTsdownSegment {
  values: Array<string>;
  cwd: string | undefined;
}

interface FallbackTsdownFrame {
  kind: 'root' | 'cmdsub' | 'backtick' | 'subshell';
  inDoubleQuote: boolean;
  paramBraceDepth: number;
  currentCwd: string | undefined;
  hasDirectoryChange: boolean;
  lastSeparator: string | undefined;
  tokens: Array<string>;
  currentToken: string;
  hasToken: boolean;
  tokenQuoted: boolean;
  skipRedirectTarget: boolean;
}

function createFallbackTsdownFrame(
  kind: FallbackTsdownFrame['kind'],
  initialCwd: string | undefined,
): FallbackTsdownFrame {
  return {
    kind,
    inDoubleQuote: false,
    paramBraceDepth: 0,
    currentCwd: initialCwd,
    hasDirectoryChange: false,
    lastSeparator: undefined,
    tokens: [],
    currentToken: '',
    hasToken: false,
    tokenQuoted: false,
    skipRedirectTarget: false,
  };
}

function effectiveFallbackFrameCwd(frame: FallbackTsdownFrame): string | undefined {
  if (
    frame.hasDirectoryChange &&
    frame.lastSeparator !== undefined &&
    frame.lastSeparator !== '&&'
  ) {
    return undefined;
  }
  return frame.currentCwd;
}

function scanFallbackTsdownSegments(
  script: string,
  initialCwd: string | undefined,
): Array<FallbackTsdownSegment> {
  const segments: Array<FallbackTsdownSegment> = [];
  const stack: Array<FallbackTsdownFrame> = [createFallbackTsdownFrame('root', initialCwd)];

  const flushToken = (frame: FallbackTsdownFrame) => {
    if (!frame.hasToken) {
      return;
    }
    if (frame.skipRedirectTarget) {
      frame.skipRedirectTarget = false;
    } else {
      frame.tokens.push(frame.currentToken);
    }
    frame.currentToken = '';
    frame.hasToken = false;
    frame.tokenQuoted = false;
  };

  const finishSegment = (frame: FallbackTsdownFrame, nextSeparator: string | undefined) => {
    flushToken(frame);
    frame.skipRedirectTarget = false;
    if (frame.tokens.length > 0) {
      const cwd = effectiveFallbackFrameCwd(frame);
      const values = frame.tokens;
      frame.tokens = [];
      segments.push({ values, cwd });
      const transition = advanceTsdownScriptCwd(values, cwd);
      if (transition.changedState) {
        frame.hasDirectoryChange = true;
      }
      frame.currentCwd = transition.nextCwd;
      frame.lastSeparator = nextSeparator;
    } else if (nextSeparator !== undefined && frame.hasDirectoryChange && nextSeparator !== '&&') {
      frame.currentCwd = undefined;
      frame.lastSeparator = nextSeparator;
    }
  };

  let i = 0;
  while (i < script.length) {
    const frame = stack.at(-1);
    if (!frame) {
      break;
    }
    const ch = script[i];

    if (frame.inDoubleQuote) {
      if (ch === '\\' && i + 1 < script.length) {
        const next = script[i + 1];
        if (next === '\n') {
          i += 2;
          continue;
        }
        if (next === '\r' && script[i + 2] === '\n') {
          i += 3;
          continue;
        }
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          frame.currentToken += next;
          frame.hasToken = true;
          i += 2;
          continue;
        }
        frame.currentToken += `\\${next}`;
        frame.hasToken = true;
        i += 2;
        continue;
      }
      if (ch === '$' && script[i + 1] === '(') {
        frame.hasToken = true;
        stack.push(createFallbackTsdownFrame('cmdsub', effectiveFallbackFrameCwd(frame)));
        i += 2;
        continue;
      }
      if (ch === '`') {
        frame.hasToken = true;
        stack.push(createFallbackTsdownFrame('backtick', effectiveFallbackFrameCwd(frame)));
        i++;
        continue;
      }
      if (ch === '"') {
        frame.inDoubleQuote = false;
        i++;
        continue;
      }
      frame.currentToken += ch;
      frame.hasToken = true;
      i++;
      continue;
    }

    if (ch === '$' && script[i + 1] === '(') {
      frame.hasToken = true;
      stack.push(createFallbackTsdownFrame('cmdsub', effectiveFallbackFrameCwd(frame)));
      i += 2;
      continue;
    }

    if (ch === '$' && script[i + 1] === '{') {
      frame.paramBraceDepth++;
      frame.currentToken += '${';
      frame.hasToken = true;
      i += 2;
      continue;
    }

    if (ch === '}' && frame.paramBraceDepth > 0) {
      frame.paramBraceDepth--;
      frame.currentToken += '}';
      frame.hasToken = true;
      i++;
      continue;
    }

    if (ch === "'") {
      frame.hasToken = true;
      frame.tokenQuoted = true;
      i++;
      while (i < script.length && script[i] !== "'") {
        frame.currentToken += script[i];
        i++;
      }
      if (i < script.length) {
        i++;
      }
      continue;
    }

    if (ch === '"') {
      frame.hasToken = true;
      frame.tokenQuoted = true;
      frame.inDoubleQuote = true;
      i++;
      continue;
    }

    if (ch === '\\' && i + 1 < script.length) {
      const next = script[i + 1];
      if (next === '\n') {
        i += 2;
        continue;
      }
      if (next === '\r' && script[i + 2] === '\n') {
        i += 3;
        continue;
      }
      frame.hasToken = true;
      frame.tokenQuoted = true;
      frame.currentToken += next;
      i += 2;
      continue;
    }

    if (ch === '`') {
      if (frame.kind === 'backtick') {
        finishSegment(frame, undefined);
        stack.pop();
        i++;
        continue;
      }
      frame.hasToken = true;
      stack.push(createFallbackTsdownFrame('backtick', effectiveFallbackFrameCwd(frame)));
      i++;
      continue;
    }

    if (frame.paramBraceDepth > 0) {
      frame.currentToken += ch;
      frame.hasToken = true;
      i++;
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      flushToken(frame);
      i++;
      continue;
    }

    if (ch === '#' && !frame.hasToken) {
      while (i < script.length && script[i] !== '\n' && script[i] !== '\r') {
        i++;
      }
      continue;
    }

    if (ch === '&' && script[i + 1] === '>') {
      flushToken(frame);
      i += script[i + 2] === '>' ? 3 : 2;
      frame.skipRedirectTarget = true;
      continue;
    }

    if ((ch === '<' || ch === '>') && script[i + 1] === '(') {
      flushToken(frame);
      stack.push(createFallbackTsdownFrame('subshell', effectiveFallbackFrameCwd(frame)));
      i += 2;
      continue;
    }

    if (ch === '>' || ch === '<') {
      if (frame.hasToken && !frame.tokenQuoted && isAllAsciiDigits(frame.currentToken)) {
        frame.currentToken = '';
        frame.hasToken = false;
      } else {
        flushToken(frame);
      }
      if (ch === '<' && script[i + 1] === '<' && script[i + 2] === '<') {
        i += 3;
      } else if (
        script[i + 1] === ch ||
        script[i + 1] === '&' ||
        (ch === '>' && script[i + 1] === '|')
      ) {
        i += 2;
      } else {
        i++;
      }
      frame.skipRedirectTarget = true;
      continue;
    }

    if (ch === '(') {
      finishSegment(frame, undefined);
      stack.push(createFallbackTsdownFrame('subshell', effectiveFallbackFrameCwd(frame)));
      i++;
      continue;
    }

    if (ch === ')') {
      finishSegment(frame, undefined);
      if (frame.kind === 'cmdsub' || frame.kind === 'subshell') {
        stack.pop();
      }
      i++;
      continue;
    }

    if (
      ch === ';' ||
      ch === '\n' ||
      ch === '\r' ||
      ch === '|' ||
      ch === '&' ||
      ((ch === '{' || ch === '}') && !frame.hasToken)
    ) {
      let sep: string = ch;
      if ((ch === '|' && script[i + 1] === '|') || (ch === '&' && script[i + 1] === '&')) {
        sep = ch + ch;
        i += 2;
      } else {
        i++;
      }
      finishSegment(frame, sep);
      continue;
    }

    frame.currentToken += ch;
    frame.hasToken = true;
    i++;
  }

  for (let s = stack.length - 1; s >= 0; s--) {
    finishSegment(stack[s], undefined);
  }
  return segments;
}

function collectTsdownTargetsFromScriptInScope(
  script: string,
  scope: TsdownExecScope,
  wsIndex: TsdownWorkspaceIndex,
  targets: TsdownTargetSet,
  depth: number,
): void {
  if (depth > MAX_TSDOWN_SCRIPT_RECURSION_DEPTH || targets.all || !script.includes('tsdown')) {
    return;
  }
  if (scope.kind === 'all') {
    collectTsdownTargetsFromScript(script, undefined, wsIndex, targets, depth);
    return;
  }
  for (const dir of scope.dirs) {
    if (targets.all) {
      return;
    }
    collectTsdownTargetsFromScript(script, dir, wsIndex, targets, depth);
  }
  if (scope.preserveRoot && !targets.all) {
    collectTsdownTargetsFromScript(script, undefined, wsIndex, targets, depth, true);
  }
}

function evaluateNpmExecTargets(
  values: ReadonlyArray<string>,
  startIndex: number,
  state: NpmExecFlagState,
  wsIndex: TsdownWorkspaceIndex,
  targets: TsdownTargetSet,
  depth: number,
): void {
  let i = startIndex;
  let sawSeparator = false;
  while (i < values.length) {
    const arg = values[i];
    if (arg === '--') {
      sawSeparator = true;
      i++;
      break;
    }
    const consumed = consumeSingleNpmFlag(values, i, state, true, false);
    if (consumed > 0) {
      i += consumed;
      continue;
    }
    if (arg.startsWith('-')) {
      i++;
      continue;
    }
    break;
  }

  const cmdIndex = i;
  if (!sawSeparator && cmdIndex < values.length) {
    let j = cmdIndex + 1;
    while (j < values.length) {
      const arg = values[j];
      if (arg === '--') {
        break;
      }
      const consumed = consumeSingleNpmFlag(values, j, state, true, true);
      if (consumed > 0) {
        j += consumed;
        continue;
      }
      j++;
    }
  }

  const execScope = resolveNpmExecScope(state, wsIndex);
  for (const callScript of state.callScripts) {
    collectTsdownTargetsFromScriptInScope(callScript, execScope, wsIndex, targets, depth + 1);
    if (targets.all) {
      return;
    }
  }
  if (cmdIndex < values.length) {
    segmentCollectTsdownTargets(values.slice(cmdIndex), execScope, wsIndex, targets, depth);
  }
}

function segmentCollectTsdownTargets(
  values: ReadonlyArray<string>,
  initialScope: TsdownExecScope,
  wsIndex: TsdownWorkspaceIndex,
  targets: TsdownTargetSet,
  depth: number,
): void {
  let index = 0;
  let scope = initialScope;

  while (index < values.length && TSDOWN_FALLBACK_PREFIX_KEYWORDS.has(values[index])) {
    index++;
  }

  while (index < values.length) {
    if (targets.all) {
      return;
    }
    const startIndex = index;

    while (index < values.length && isEnvAssignment(values[index])) {
      index++;
    }
    if (index >= values.length) {
      return;
    }

    const token = values[index];
    const baseName = commandBaseName(token);

    if (baseName === 'cross-env-shell') {
      index++;
      while (index < values.length && isEnvAssignment(values[index])) {
        index++;
      }
      const remaining = values.slice(index);
      if (remaining.length === 1) {
        collectTsdownTargetsFromScriptInScope(remaining[0], scope, wsIndex, targets, depth + 1);
      } else if (remaining.length > 1) {
        collectTsdownTargetsFromScriptInScope(
          remaining.join(' '),
          scope,
          wsIndex,
          targets,
          depth + 1,
        );
      }
      return;
    }

    if (baseName === 'cross-env') {
      index++;
      continue;
    }

    if (baseName === 'eval') {
      const remaining = values.slice(index + 1);
      if (remaining.length === 1) {
        collectTsdownTargetsFromScriptInScope(remaining[0], scope, wsIndex, targets, depth + 1);
      } else if (remaining.length > 1) {
        collectTsdownTargetsFromScriptInScope(
          remaining.join(' '),
          scope,
          wsIndex,
          targets,
          depth + 1,
        );
      }
      return;
    }

    if (baseName === 'env') {
      index++;
      let envScope = scope;
      while (index < values.length) {
        const arg = values[index];
        if (arg === '--') {
          index++;
          break;
        }
        if (arg === '-C' || arg === '--chdir') {
          envScope = resolveScopeDirArg(envScope, values[index + 1]);
          index += index + 1 < values.length ? 2 : 1;
          continue;
        }
        if (arg.startsWith('--chdir=') || arg.startsWith('-C=')) {
          envScope = resolveScopeDirArg(envScope, arg.slice(arg.indexOf('=') + 1));
          index++;
          continue;
        }
        if (arg === '-S' || arg === '--split-string') {
          const splitArg = values[index + 1];
          if (splitArg !== undefined) {
            const rest = values.slice(index + 2);
            const combined = rest.length > 0 ? `${splitArg} ${rest.join(' ')}` : splitArg;
            collectTsdownTargetsFromScriptInScope(combined, envScope, wsIndex, targets, depth + 1);
          }
          return;
        }
        if (arg.startsWith('--split-string=')) {
          const splitArg = arg.slice('--split-string='.length);
          const rest = values.slice(index + 1);
          const combined = rest.length > 0 ? `${splitArg} ${rest.join(' ')}` : splitArg;
          collectTsdownTargetsFromScriptInScope(combined, envScope, wsIndex, targets, depth + 1);
          return;
        }
        if (ENV_VALUE_FLAGS.has(arg)) {
          index += index + 1 < values.length ? 2 : 1;
          continue;
        }
        if (arg.startsWith('-')) {
          index++;
          continue;
        }
        break;
      }
      scope = envScope;
      continue;
    }

    if (baseName === 'pnpm') {
      const state: PnpmFlagState = {
        baseScope: scope,
        filters: [],
        recursive: false,
        workspaceRoot: false,
      };
      let next = index + 1;
      while (next < values.length) {
        const arg = values[next];
        if (arg === '--') {
          next++;
          break;
        }
        const consumed = consumeSinglePnpmFlag(values, next, state);
        if (consumed > 0) {
          next += consumed;
          continue;
        }
        if (arg.startsWith('-')) {
          next++;
          continue;
        }
        break;
      }
      const sub = values[next];
      if (sub === undefined || sub === 'dlx' || sub === 'run' || sub === 'run-script') {
        return;
      }
      if (sub === 'exec') {
        next++;
        let shellMode = false;
        while (next < values.length) {
          const arg = values[next];
          if (arg === '--') {
            next++;
            break;
          }
          if (arg === '-c' || arg === '--shell-mode') {
            shellMode = true;
            next++;
            continue;
          }
          const consumed = consumeSinglePnpmFlag(values, next, state);
          if (consumed > 0) {
            next += consumed;
            continue;
          }
          if (arg.startsWith('-')) {
            next++;
            continue;
          }
          break;
        }
        const execScope = resolvePnpmExecScope(state, wsIndex);
        if (shellMode) {
          const remaining = values.slice(next);
          if (remaining.length === 1) {
            collectTsdownTargetsFromScriptInScope(
              remaining[0],
              execScope,
              wsIndex,
              targets,
              depth + 1,
            );
          } else if (remaining.length > 1) {
            collectTsdownTargetsFromScriptInScope(
              remaining.join(' '),
              execScope,
              wsIndex,
              targets,
              depth + 1,
            );
          }
          return;
        }
        scope = execScope;
        index = next;
        continue;
      }
      if (matchesCommandName(sub, 'tsdown')) {
        const execScope = resolvePnpmExecScope(state, wsIndex);
        addScopeTsdownTargets(execScope, targets, wsIndex, true, values.slice(next + 1));
      }
      return;
    }

    if (baseName === 'npm') {
      const state: NpmExecFlagState = {
        baseScope: scope,
        workspaces: [],
        allWorkspaces: false,
        includeWorkspaceRoot: false,
        callScripts: [],
      };
      let next = index + 1;
      while (next < values.length) {
        const arg = values[next];
        if (arg === '--') {
          next++;
          break;
        }
        const consumed = consumeSingleNpmFlag(values, next, state, false, false);
        if (consumed > 0) {
          next += consumed;
          continue;
        }
        if (arg.startsWith('-')) {
          next++;
          continue;
        }
        break;
      }
      if (values[next] !== 'exec' && values[next] !== 'x') {
        return;
      }
      evaluateNpmExecTargets(values, next + 1, state, wsIndex, targets, depth);
      return;
    }

    if (baseName === 'npx') {
      const state: NpmExecFlagState = {
        baseScope: scope,
        workspaces: [],
        allWorkspaces: false,
        includeWorkspaceRoot: false,
        callScripts: [],
      };
      evaluateNpmExecTargets(values, index + 1, state, wsIndex, targets, depth);
      return;
    }

    if (baseName === 'pnpx' || baseName === 'bunx') {
      let next = index + 1;
      while (next < values.length) {
        const arg = values[next];
        if (arg === '--') {
          next++;
          break;
        }
        if ((arg === '-c' || arg === '--call') && next + 1 < values.length) {
          collectTsdownTargetsFromScriptInScope(
            values[next + 1],
            scope,
            wsIndex,
            targets,
            depth + 1,
          );
          return;
        }
        if (arg.startsWith('--call=')) {
          collectTsdownTargetsFromScriptInScope(
            arg.slice('--call='.length),
            scope,
            wsIndex,
            targets,
            depth + 1,
          );
          return;
        }
        if (arg === '-p' || arg === '--package') {
          next += next + 1 < values.length ? 2 : 1;
          continue;
        }
        if (arg.startsWith('-')) {
          next++;
          continue;
        }
        break;
      }
      index = next;
      continue;
    }

    if (baseName === 'yarn') {
      let next = index + 1;
      let execScope = scope;
      while (next < values.length) {
        const arg = values[next];
        if (arg === '--') {
          next++;
          break;
        }
        if (arg === '--cwd') {
          execScope = resolveScopeDirArg(execScope, values[next + 1]);
          next += next + 1 < values.length ? 2 : 1;
          continue;
        }
        if (arg.startsWith('--cwd=')) {
          execScope = resolveScopeDirArg(execScope, arg.slice('--cwd='.length));
          next++;
          continue;
        }
        if (arg.startsWith('-')) {
          next++;
          continue;
        }
        break;
      }
      if (values[next] === 'workspace' && next + 2 < values.length) {
        const wsName = values[next + 1];
        if (isDynamicShellPath(wsName)) {
          execScope = { kind: 'all' };
        } else {
          const matchedDirs = wsIndex.dirByPackageName.get(wsName);
          execScope =
            matchedDirs && matchedDirs.size > 0
              ? { kind: 'dirs', dirs: [...matchedDirs] }
              : { kind: 'dirs', dirs: [], preserveRoot: true };
        }
        next += 2;
        while (next < values.length) {
          const arg = values[next];
          if (arg === '--') {
            next++;
            break;
          }
          if (arg === '--cwd') {
            execScope = resolveScopeDirArg(execScope, values[next + 1]);
            next += next + 1 < values.length ? 2 : 1;
            continue;
          }
          if (arg.startsWith('--cwd=')) {
            execScope = resolveScopeDirArg(execScope, arg.slice('--cwd='.length));
            next++;
            continue;
          }
          if (arg.startsWith('-')) {
            next++;
            continue;
          }
          break;
        }
      } else if (values[next] === 'workspaces' && values[next + 1] === 'foreach') {
        execScope = { kind: 'all' };
        next += 2;
        while (next < values.length) {
          const arg = values[next];
          if (arg === '--') {
            next++;
            break;
          }
          if (YARN_FOREACH_VALUE_FLAGS.has(arg)) {
            next += next + 1 < values.length ? 2 : 1;
            continue;
          }
          if (arg.startsWith('-')) {
            next++;
            continue;
          }
          break;
        }
      }
      const sub = values[next];
      if (sub === undefined || sub === 'dlx') {
        return;
      }
      if (sub === 'run') {
        next++;
        let forceBinary = false;
        while (next < values.length) {
          const arg = values[next];
          if (arg === '--') {
            next++;
            break;
          }
          if (arg === '--cwd') {
            execScope = resolveScopeDirArg(execScope, values[next + 1]);
            next += next + 1 < values.length ? 2 : 1;
            continue;
          }
          if (arg.startsWith('--cwd=')) {
            execScope = resolveScopeDirArg(execScope, arg.slice('--cwd='.length));
            next++;
            continue;
          }
          if (arg === '-B' || arg === '--binaries-only') {
            forceBinary = true;
            next++;
            continue;
          }
          if (arg === '-T' || arg === '--top-level') {
            execScope = { kind: 'dirs', dirs: [wsIndex.rootRealPath] };
            next++;
            continue;
          }
          if (arg === '-BT' || arg === '-TB') {
            forceBinary = true;
            execScope = { kind: 'dirs', dirs: [wsIndex.rootRealPath] };
            next++;
            continue;
          }
          if (arg.startsWith('-')) {
            next++;
            continue;
          }
          break;
        }
        const target = values[next];
        if (target !== undefined && matchesCommandName(target, 'tsdown')) {
          addScopeTsdownTargets(execScope, targets, wsIndex, !forceBinary, values.slice(next + 1));
        }
        return;
      }
      if (sub === 'exec') {
        next++;
        if (values[next] === '--') {
          next++;
        }
        scope = execScope;
        index = next;
        continue;
      }
      if (matchesCommandName(sub, 'tsdown')) {
        addScopeTsdownTargets(execScope, targets, wsIndex, true, values.slice(next + 1));
      }
      return;
    }

    if (baseName === 'bun') {
      const state: BunFlagState = {
        baseScope: scope,
        filters: [],
        allWorkspaces: false,
      };
      let next = consumeBunTargetFlags(values, index + 1, state);
      const sub = values[next];
      if (sub === undefined) {
        return;
      }
      if (sub === 'run') {
        next = consumeBunTargetFlags(values, next + 1, state);
        const target = values[next];
        if (target !== undefined && matchesCommandName(target, 'tsdown')) {
          const execScope = resolveBunExecScope(state, wsIndex);
          addScopeTsdownTargets(execScope, targets, wsIndex, true, values.slice(next + 1));
        }
        return;
      }
      if (sub === 'x') {
        next++;
        while (values[next] === '--bun' || values[next] === '-b') {
          next++;
        }
        if (values[next] === '--') {
          next++;
        }
        scope = resolveBunExecScope(state, wsIndex);
        index = next;
        continue;
      }
      if (matchesCommandName(sub, 'tsdown')) {
        const execScope = resolveBunExecScope(state, wsIndex);
        addScopeTsdownTargets(execScope, targets, wsIndex, true, values.slice(next + 1));
      }
      return;
    }

    if (matchesCommandName(token, 'vp')) {
      const invocation = parseVpExecInvocation(values, index + 1);
      if (!invocation) {
        return;
      }
      const execScope = resolveVpExecScope(invocation, scope, wsIndex);
      if (invocation.shellMode) {
        const remaining = values.slice(invocation.commandIndex);
        if (remaining.length === 1) {
          collectTsdownTargetsFromScriptInScope(
            remaining[0],
            execScope,
            wsIndex,
            targets,
            depth + 1,
          );
        } else if (remaining.length > 1) {
          collectTsdownTargetsFromScriptInScope(
            remaining.join(' '),
            execScope,
            wsIndex,
            targets,
            depth + 1,
          );
        }
        return;
      }
      scope = execScope;
      index = invocation.commandIndex;
      continue;
    }

    if (baseName === 'sh' || baseName === 'bash' || baseName === 'zsh') {
      for (let i = index + 1; i < values.length; i++) {
        if (values[i] === '--') {
          break;
        }
        if (isShellCommandFlag(values[i]) && i + 1 < values.length) {
          collectTsdownTargetsFromScriptInScope(values[i + 1], scope, wsIndex, targets, depth + 1);
          return;
        }
      }
      return;
    }

    if (baseName === 'concurrently') {
      let concurrentlyScope = scope;
      const commandArgs: Array<string> = [];
      let afterDoubleDash = false;
      for (let i = index + 1; i < values.length; i++) {
        const arg = values[i];
        if (!afterDoubleDash) {
          if (arg === '--') {
            afterDoubleDash = true;
            continue;
          }
          if (arg === '--cwd') {
            concurrentlyScope = resolveScopeDirArg(concurrentlyScope, values[i + 1]);
            i++;
            continue;
          }
          if (arg.startsWith('--cwd=')) {
            concurrentlyScope = resolveScopeDirArg(concurrentlyScope, arg.slice('--cwd='.length));
            continue;
          }
          if (CONCURRENTLY_VALUE_FLAGS.has(arg)) {
            i++;
            continue;
          }
          if (arg.startsWith('-')) {
            continue;
          }
        }
        commandArgs.push(arg);
      }
      for (const cmd of commandArgs) {
        collectTsdownTargetsFromScriptInScope(cmd, concurrentlyScope, wsIndex, targets, depth + 1);
        if (targets.all) {
          return;
        }
      }
      return;
    }

    if (baseName === 'nodemon') {
      for (let i = index + 1; i < values.length; i++) {
        const arg = values[i];
        if ((arg === '-x' || arg === '--exec') && i + 1 < values.length) {
          collectTsdownTargetsFromScriptInScope(values[i + 1], scope, wsIndex, targets, depth + 1);
          i++;
        } else if (arg.startsWith('--exec=')) {
          collectTsdownTargetsFromScriptInScope(
            arg.slice('--exec='.length),
            scope,
            wsIndex,
            targets,
            depth + 1,
          );
        }
        if (targets.all) {
          return;
        }
      }
      return;
    }

    if (matchesCommandName(token, 'tsdown')) {
      const explicitOwnerScope = resolveExplicitNodeModulesBinOwnerDir(token, scope);
      addScopeTsdownTargets(
        explicitOwnerScope ?? scope,
        targets,
        wsIndex,
        false,
        values.slice(index + 1),
        scope,
      );
      return;
    }

    if (matchesCommandName(token, 'dotenv') || matchesCommandName(token, 'dotenv-cli')) {
      const next = skipWrapperFlags(values, index + 1, DOTENV_VALUE_FLAGS);
      if (next < values.length) {
        index = next;
        continue;
      }
      return;
    }

    if (baseName === 'command') {
      let next = index + 1;
      while (next < values.length) {
        const arg = values[next];
        if (arg === '--') {
          next++;
          break;
        }
        if (
          arg === '-v' ||
          arg === '-V' ||
          arg === '-pv' ||
          arg === '-vp' ||
          arg === '-pV' ||
          arg === '-Vp'
        ) {
          return;
        }
        if (arg.startsWith('-')) {
          next++;
          continue;
        }
        break;
      }
      if (next < values.length) {
        index = next;
        continue;
      }
      return;
    }

    if (baseName === 'exec') {
      const next = skipWrapperFlags(values, index + 1, EXEC_VALUE_FLAGS);
      if (next < values.length) {
        index = next;
        continue;
      }
      return;
    }

    if (baseName === 'nohup') {
      const next = skipWrapperFlags(values, index + 1);
      if (next < values.length) {
        index = next;
        continue;
      }
      return;
    }

    if (baseName === 'time') {
      const next = skipWrapperFlags(values, index + 1, TIME_VALUE_FLAGS);
      if (next < values.length) {
        index = next;
        continue;
      }
      return;
    }

    if (baseName === 'caffeinate') {
      const next = skipWrapperFlags(values, index + 1, CAFFEINATE_VALUE_FLAGS);
      if (next < values.length) {
        index = next;
        continue;
      }
      return;
    }

    if (baseName === 'nice') {
      const next = skipWrapperFlags(values, index + 1, NICE_VALUE_FLAGS);
      if (next < values.length) {
        index = next;
        continue;
      }
      return;
    }

    if (baseName === 'timeout') {
      const durationIndex = skipWrapperFlags(values, index + 1, TIMEOUT_VALUE_FLAGS);
      const next = durationIndex + 1;
      if (next < values.length) {
        index = next;
        continue;
      }
      return;
    }

    if (baseName !== 'echo' && baseName !== 'printf') {
      const sep = values.indexOf('--', index + 1);
      if (sep !== -1 && sep + 1 < values.length) {
        index = sep + 1;
        continue;
      }
    }

    if (index <= startIndex) {
      break;
    }
  }
}

function collectTsdownTargetsFromScript(
  script: string,
  initialCwd: string | undefined,
  wsIndex: TsdownWorkspaceIndex,
  targets: TsdownTargetSet,
  depth = 0,
  unknownCwdPreservesRootOnly = false,
): void {
  if (depth > MAX_TSDOWN_SCRIPT_RECURSION_DEPTH || targets.all || !script.includes('tsdown')) {
    return;
  }
  const unknownCwdScope: TsdownExecScope = unknownCwdPreservesRootOnly
    ? { kind: 'dirs', dirs: [], preserveRoot: true }
    : { kind: 'all' };
  const parsedSegments = parseLiteralCommands(script, true);
  if (parsedSegments) {
    let currentCwd = initialCwd;
    let hasDirectoryChange = false;
    let prevEnd: number | undefined;
    for (const tokens of parsedSegments) {
      if (targets.all) {
        return;
      }
      const firstToken = tokens[0];
      const lastToken = tokens.at(-1);
      if (prevEnd !== undefined && firstToken && hasDirectoryChange) {
        const separator = script.slice(prevEnd, firstToken.start).trim();
        if (separator !== '&&') {
          currentCwd = undefined;
        }
      }
      const values = tokens.map((token) => token.value);
      const segmentScope: TsdownExecScope =
        currentCwd !== undefined ? { kind: 'dirs', dirs: [currentCwd] } : unknownCwdScope;
      segmentCollectTsdownTargets(values, segmentScope, wsIndex, targets, depth);
      const transition = advanceTsdownScriptCwd(values, currentCwd);
      if (transition.changedState) {
        hasDirectoryChange = true;
      }
      currentCwd = transition.nextCwd;
      prevEnd = lastToken?.end;
    }
    return;
  }

  const fallbackSegments = scanFallbackTsdownSegments(script, initialCwd);
  for (const segment of fallbackSegments) {
    if (targets.all) {
      return;
    }
    const segmentScope: TsdownExecScope =
      segment.cwd !== undefined ? { kind: 'dirs', dirs: [segment.cwd] } : unknownCwdScope;
    segmentCollectTsdownTargets(segment.values, segmentScope, wsIndex, targets, depth);
  }
}

interface BuiltTsdownWorkspaceIndex {
  index: TsdownWorkspaceIndex;
  manifestsByDir: Map<string, PackageManifestWithScripts>;
}

function buildTsdownWorkspaceIndex(
  workspaceInfo: CoreMigrationWorkspace,
  rootRealPath: string,
  allWorkspaceDirs: ReadonlyArray<string>,
): BuiltTsdownWorkspaceIndex {
  const allDirs = new Set<string>([rootRealPath]);
  const dirByPackageName = new Map<string, Set<string>>();
  const dirByUnscopedName = new Map<string, Set<string>>();
  const scriptNamesByDir = new Map<string, ReadonlySet<string>>();
  const declaresTsdownByDir = new Map<string, boolean>();
  const manifestsByDir = new Map<string, PackageManifestWithScripts>();

  const addPackageName = (name: string | undefined, realDir: string) => {
    if (!name || name.length === 0) {
      return;
    }
    let dirs = dirByPackageName.get(name);
    if (!dirs) {
      dirs = new Set<string>();
      dirByPackageName.set(name, dirs);
    }
    dirs.add(realDir);
    if (name.startsWith('@')) {
      const slashIndex = name.indexOf('/');
      if (slashIndex > 1 && slashIndex + 1 < name.length && !name.includes('/', slashIndex + 1)) {
        const unscopedName = name.slice(slashIndex + 1);
        let unscopedDirs = dirByUnscopedName.get(unscopedName);
        if (!unscopedDirs) {
          unscopedDirs = new Set<string>();
          dirByUnscopedName.set(unscopedName, unscopedDirs);
        }
        unscopedDirs.add(realDir);
      }
    }
  };

  for (const pkg of workspaceInfo.packages ?? []) {
    const realDir = safeRealpath(path.join(workspaceInfo.rootDir, pkg.path));
    allDirs.add(realDir);
    addPackageName(pkg.name, realDir);
  }

  for (const dir of allWorkspaceDirs) {
    const realDir = safeRealpath(dir);
    allDirs.add(realDir);
    const pkg: PackageManifestWithScripts | undefined = readPackageJsonIfExists(
      path.join(dir, 'package.json'),
    );
    if (pkg) {
      manifestsByDir.set(realDir, pkg);
      if (typeof pkg.name === 'string') {
        addPackageName(pkg.name, realDir);
      }
      scriptNamesByDir.set(
        realDir,
        isObjectValue(pkg.scripts) ? new Set(Object.keys(pkg.scripts)) : EMPTY_SCRIPT_NAMES,
      );
      declaresTsdownByDir.set(realDir, packageDeclaresAnyTsdownDependency(pkg));
    } else {
      if (!scriptNamesByDir.has(realDir)) {
        scriptNamesByDir.set(realDir, EMPTY_SCRIPT_NAMES);
      }
      if (!declaresTsdownByDir.has(realDir)) {
        declaresTsdownByDir.set(realDir, false);
      }
    }
  }

  const memberDirs = [...allDirs].filter((dir) => dir !== rootRealPath);

  return {
    index: {
      rootRealPath,
      allDirs,
      memberDirs,
      dirByPackageName,
      dirByUnscopedName,
      scriptNamesByDir,
      declaresTsdownByDir,
    },
    manifestsByDir,
  };
}

interface WorkspaceTsdownUsage {
  requiredDepDirs: ReadonlySet<string>;
  targetedDirs: ReadonlySet<string>;
  referencedConfigFiles: ReadonlySet<string>;
}

function collectScriptTargetsWithFallback(
  script: string,
  sourceRealDir: string | undefined,
  scriptNames: ReadonlySet<string>,
  index: TsdownWorkspaceIndex,
  targets: TsdownTargetSet,
): void {
  const scriptTargets: TsdownTargetSet = {
    all: false,
    dirs: new Set<string>(),
    configFiles: new Set<string>(),
  };
  collectTsdownTargetsFromScript(script, sourceRealDir, index, scriptTargets, 0);
  if (scriptTargets.all) {
    targets.all = true;
    return;
  }
  if (scriptTargets.dirs.size > 0 || scriptTargets.configFiles.size > 0) {
    for (const dir of scriptTargets.dirs) {
      targets.dirs.add(dir);
    }
    for (const configFile of scriptTargets.configFiles) {
      targets.configFiles.add(configFile);
    }
    return;
  }
  if (scriptRequiresTsdown(script, scriptNames)) {
    if (sourceRealDir === undefined) {
      targets.all = true;
    } else {
      targets.dirs.add(sourceRealDir);
    }
  }
}

function collectWorkspaceTsdownUsage(
  workspaceInfo: CoreMigrationWorkspace,
  rootRealPath: string,
  allWorkspaceDirs: ReadonlyArray<string>,
): WorkspaceTsdownUsage {
  const { index, manifestsByDir } = buildTsdownWorkspaceIndex(
    workspaceInfo,
    rootRealPath,
    allWorkspaceDirs,
  );
  const targets: TsdownTargetSet = {
    all: false,
    dirs: new Set<string>(),
    configFiles: new Set<string>(),
  };

  for (const dir of allWorkspaceDirs) {
    if (targets.all) {
      break;
    }
    const realDir = safeRealpath(dir);
    const pkg = manifestsByDir.get(realDir);
    const scriptNames = index.scriptNamesByDir.get(realDir) ?? EMPTY_SCRIPT_NAMES;
    if (pkg) {
      if (isObjectValue(pkg.scripts)) {
        for (const script of Object.values(pkg.scripts)) {
          if (typeof script === 'string') {
            collectScriptTargetsWithFallback(script, realDir, scriptNames, index, targets);
          }
          if (targets.all) {
            break;
          }
        }
      }
      if (!targets.all) {
        for (const command of extractLintStagedCommands(pkg['lint-staged'])) {
          collectScriptTargetsWithFallback(command, realDir, scriptNames, index, targets);
          if (targets.all) {
            break;
          }
        }
      }
    }
    if (!targets.all) {
      for (const task of extractViteConfigRunTaskCommands(dir)) {
        const taskScriptNames =
          task.cwd !== undefined
            ? (index.scriptNamesByDir.get(task.cwd) ?? EMPTY_SCRIPT_NAMES)
            : EMPTY_SCRIPT_NAMES;
        collectScriptTargetsWithFallback(task.command, task.cwd, taskScriptNames, index, targets);
        if (targets.all) {
          break;
        }
      }
    }
  }

  const requiredDepDirs = new Set<string>();
  const targetedDirs = new Set<string>();
  if (targets.all) {
    for (const dir of index.allDirs) {
      requiredDepDirs.add(dir);
      targetedDirs.add(dir);
    }
    return { requiredDepDirs, targetedDirs, referencedConfigFiles: targets.configFiles };
  }

  for (const targetRealDir of targets.dirs) {
    const ownerDir = findOwningWorkspaceDir(targetRealDir, index);
    if (ownerDir !== undefined) {
      targetedDirs.add(ownerDir);
    }
    if (ownerDir !== undefined && index.declaresTsdownByDir.get(ownerDir) === true) {
      requiredDepDirs.add(ownerDir);
    } else {
      requiredDepDirs.add(rootRealPath);
    }
  }

  return { requiredDepDirs, targetedDirs, referencedConfigFiles: targets.configFiles };
}

function packageDirRequiresTsdown(projectPath: string): boolean {
  const pkg: PackageManifestWithScripts | undefined = readPackageJsonIfExists(
    path.join(projectPath, 'package.json'),
  );
  return pkg !== undefined && (packageRequiresTsdown(pkg) || scriptsNeedTsdown(pkg));
}

function rewriteTsdownPackageScripts(
  pkg: PackageManifestWithScripts,
  projectPath: string,
  connectedTargetRealPaths: ReadonlySet<string>,
  keptTools?: ReadonlySet<string>,
): boolean {
  if (!pkg.scripts || declaresRuntimeDependency(pkg, 'tsdown')) {
    return false;
  }
  const hasTsdownScript = Object.hasOwn(pkg.scripts, 'tsdown');
  const fullRulesYaml = scriptRulesYamlForPackage(pkg, true, keptTools);
  let rulesWithoutTsdown: string | undefined;
  const getRulesWithoutTsdown = () => {
    rulesWithoutTsdown ??= splitRuleDocuments(fullRulesYaml)
      .filter((document) => !document.includes('id: replace-tsdown'))
      .join('\n');
    return rulesWithoutTsdown;
  };

  let changed = false;
  const updatedScripts: Record<string, string> = {};
  const bulkCandidates: Record<string, string> = {};
  let hasBulkCandidates = false;

  for (const [name, original] of Object.entries(pkg.scripts)) {
    if (typeof original !== 'string') {
      continue;
    }
    const segments = parseLiteralCommands(original, true);
    if (segments) {
      const { cwds, hasDirectoryChange } = computeSegmentCwds(original, segments, projectPath);
      if (hasDirectoryChange) {
        const rewritten = rewriteSegmentsWithTsdownGuards(
          original,
          projectPath,
          segments,
          cwds,
          connectedTargetRealPaths,
          hasTsdownScript,
          fullRulesYaml,
          getRulesWithoutTsdown(),
        );
        updatedScripts[name] = rewritten;
        if (rewritten !== original) {
          changed = true;
        }
      } else {
        const rewritten = rewriteWrappedTsdownSegments(original, segments, hasTsdownScript);
        if (rewritten !== original) {
          changed = true;
        }
        updatedScripts[name] = rewritten;
        bulkCandidates[name] = rewritten;
        hasBulkCandidates = true;
      }
    } else if (fallbackScriptMayChangeDirectory(original)) {
      const rewrittenMap = rewriteScriptMap({ [name]: original }, (serialized) =>
        rewriteScripts(serialized, getRulesWithoutTsdown()),
      );
      const rewritten = rewrittenMap?.[name] ?? original;
      updatedScripts[name] = rewritten;
      if (rewritten !== original) {
        changed = true;
      }
    } else {
      updatedScripts[name] = original;
      bulkCandidates[name] = original;
      hasBulkCandidates = true;
    }
  }

  if (hasBulkCandidates) {
    const rewrittenBulk = rewriteScriptMap(bulkCandidates, (serialized) =>
      rewriteScripts(serialized, fullRulesYaml),
    );
    if (rewrittenBulk) {
      for (const [name, value] of Object.entries(rewrittenBulk)) {
        if (typeof value === 'string' && value !== updatedScripts[name]) {
          updatedScripts[name] = value;
          changed = true;
        }
      }
    }
  }

  if (changed) {
    pkg.scripts = { ...pkg.scripts, ...updatedScripts };
  }
  return changed;
}

function rewriteMigratedTsdownScripts(
  projectPath: string,
  connectedTargetRealPaths: ReadonlySet<string>,
  keptTools?: ReadonlySet<string>,
): boolean {
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return false;
  }
  let changed = false;
  editJsonFile<PackageManifestWithScripts>(packageJsonPath, (pkg) => {
    if (rewriteTsdownPackageScripts(pkg, projectPath, connectedTargetRealPaths, keptTools)) {
      changed = true;
      return pkg;
    }
    return undefined;
  });
  return changed;
}

function finalizeMigratedTsdownDevDependency(
  projectPath: string,
  keepTsdownForWorkspace = false,
): boolean {
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return false;
  }
  let changed = false;
  editJsonFile<PackageManifestWithScripts>(packageJsonPath, (pkg) => {
    if (keepTsdownForWorkspace || packageRequiresTsdown(pkg)) {
      return undefined;
    }
    if (removeReplacedDevDependency(pkg, 'tsdown')) {
      changed = true;
      return pkg;
    }
    return undefined;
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
  /** Set to `false` when Vite+ hooks replace the current Git hooks. */
  keepsHooks?: boolean;
  report?: MigrationReport;
  // null defers import rewriting until dynamic lint settings can be resolved.
  importRuleConfig?: string | null;
  oxlintOwnerDirs?: Array<string>;
  keptTools?: KeptOxcTools;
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
    keepsHooks,
    report,
    importRuleConfig,
    oxlintOwnerDirs,
    keptTools,
    silent = true,
  } = options;
  const rootDir = workspaceInfo.rootDir;
  const projectPaths = getWorkspaceProjectPaths(workspaceInfo);
  const toolMigrated = eslintMigrated || prettierMigrated || tsupMigrated;
  const hasStandaloneOxc = mergeStandaloneOxc && hasStandaloneOxcConfigFile(workspaceInfo);
  if (!toolMigrated && !hasStandaloneOxc) {
    return { changed: false, needsInstall: false };
  }

  let oxcConfigChanged = false;
  if (eslintMigrated || prettierMigrated || hasStandaloneOxc) {
    const createdBefore = report?.createdViteConfigCount ?? 0;
    // Full setup only merges the root here; untouched workspace packages still
    // need their JSON dependencies, so prepareOxlintConfigs still inspects the
    // full workspace graph to preserve shared root JSON files.
    const usePreparedOxlint =
      workspaceInfo.isMonorepo === true || (workspaceInfo.packages?.length ?? 0) > 0;
    const oxlintConfigs = usePreparedOxlint ? prepareOxlintConfigs(projectPaths) : undefined;
    const merged: MergedOxcConfigs = new Map();
    const mergeOptions = {
      preserveExistingLint: !eslintMigrated,
      preserveExistingFmt: true,
      eslintMigrated,
      workspacePatterns: workspaceInfo.workspacePatterns,
      merged,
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
    cleanUpMergedOxcConfigs(rootDir, workspaceInfo.packages, merged, report, {
      prepared: oxlintConfigs,
      keepsHooks,
    });
    if (keptTools) {
      // After the config of a package merges, the root config that it extends can merge too.
      const kept = findKeptOxcTools(workspaceInfo);
      for (const projectPath of projectPaths) {
        rewriteCorePackageScripts(projectPath, { kept, onlyOxc: true });
      }
    }
    // A merged config can stay on disk, so a missing file does not show each merge.
    oxcConfigChanged = merged.size > 0 || (report?.createdViteConfigCount ?? 0) > createdBefore;
  }

  if (tsupMigrated) {
    const connectedTsdownConfigFiles: Array<string> = [];
    const deferredJsonTsdownConfigs: Array<{ projectPath: string; filePath: string }> = [];
    const connectedTsdownTargets: Array<string> = [];
    const conflictedTsdownTargets: Array<string> = [];
    for (const projectPath of projectPaths) {
      const configs = detectConfigs(projectPath);
      const hasRuntimeTsdown = packageDeclaresRuntimeDependency(projectPath, 'tsdown');
      const hasMigratableTsdown = !!configs.tsdownConfig && !hasRuntimeTsdown;
      const connected = mergeTsdownConfigFile(projectPath, silent, report, {
        preserveExisting: true,
        deferJsonRemoval: true,
      });
      if (connected) {
        connectedTsdownTargets.push(projectPath);
        if (configs.tsdownConfig && !hasRuntimeTsdown) {
          const fullConfigPath = path.join(projectPath, configs.tsdownConfig);
          connectedTsdownConfigFiles.push(fullConfigPath);
          if (configs.tsdownConfig.endsWith('.json')) {
            deferredJsonTsdownConfigs.push({ projectPath, filePath: fullConfigPath });
          }
        }
      } else if (hasMigratableTsdown) {
        conflictedTsdownTargets.push(projectPath);
      }
    }
    if (connectedTsdownTargets.length > 0) {
      const connectedTargetRealPaths = new Set(connectedTsdownTargets.map(safeRealpath));
      for (const projectPath of connectedTsdownTargets) {
        rewriteMigratedTsdownScripts(
          projectPath,
          connectedTargetRealPaths,
          // The steps before this one replaced the commands of Oxlint and Oxfmt.
          keptTools && OXC_TOOL_NAMES,
        );
      }
      const allWorkspaceDirs = collectTsdownWorkspaceDirs(workspaceInfo);
      const rootRealPath = safeRealpath(rootDir);
      const tsdownUsage = collectWorkspaceTsdownUsage(
        workspaceInfo,
        rootRealPath,
        allWorkspaceDirs,
      );
      for (const projectPath of connectedTsdownTargets) {
        const keepForWorkspace = tsdownUsage.requiredDepDirs.has(safeRealpath(projectPath));
        finalizeMigratedTsdownDevDependency(projectPath, keepForWorkspace);
      }
      for (const { projectPath, filePath } of deferredJsonTsdownConfigs) {
        const projectRealPath = safeRealpath(projectPath);
        if (
          !tsdownUsage.targetedDirs.has(projectRealPath) &&
          !tsdownUsage.referencedConfigFiles.has(safeRealpath(filePath)) &&
          !packageDirRequiresTsdown(projectPath) &&
          !isAfterSpread(projectPath, 'pack') &&
          fs.existsSync(filePath)
        ) {
          fs.unlinkSync(filePath);
        }
      }
      const resolvedOxlintOwnerDirs =
        oxlintOwnerDirs ?? collectOxlintOwnerDirs(rootDir, workspaceInfo.packages);
      if (conflictedTsdownTargets.length === 0 && importRuleConfig !== null) {
        rewriteAllImports(rootDir, silent, report, {
          oxlintOwnerDirs: resolvedOxlintOwnerDirs,
          importRuleConfig,
          projectPaths,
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

import fs from 'node:fs';
import path from 'node:path';

import type { LiteralCommandToken } from '../../../binding/index.js';
import { parseLiteralCommands, rewriteScripts } from '../../../binding/index.js';
import type { WorkspacePackage } from '../../types/index.ts';
import { VITE_PLUS_NAME } from '../../utils/constants.ts';
import { isObjectValue } from '../../utils/json-value.ts';
import { editJsonFile, readJsonFile } from '../../utils/json.ts';
import { rulesDir } from '../../utils/path.ts';
import { findPackageJsonFilesFromPatterns } from '../../utils/workspace.ts';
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
  workspaceInfo: CoreMigrationWorkspace,
  mode: 'all' | 'mergeable' | 'actionable' = 'all',
): Array<string> {
  const { rootDir, packages, workspacePatterns } = workspaceInfo;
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
  const referenceContext = {
    workspaceRoot: rootDir,
    packages,
    workspacePatterns,
  };
  for (const { file, tool, configKey } of candidates) {
    if (!file || packageDeclaresRuntimeDependency(rootDir, tool)) {
      continue;
    }
    if (mode !== 'all') {
      const reason = getExistingOxcConfigPreserveReason(
        rootDir,
        fullViteConfigPath,
        file,
        configKey,
        referenceContext,
      );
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
  return collectStandaloneOxcConfigFiles(workspaceInfo, mode).length > 0;
}

type PackageManifestWithScripts = DependencyBag & {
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

function segmentHasTsdownConfigFlag(
  tokens: ReadonlyArray<LiteralCommandToken>,
  hasTsdownScript: boolean,
): boolean {
  const values = tokens.map((token) => token.value);
  let start = 0;
  const skipAssignments = () => {
    while (start < values.length && isEnvAssignment(values[start])) {
      start++;
    }
  };
  skipAssignments();
  if (values[start] === 'cross-env') {
    start++;
    skipAssignments();
  }
  while (start < values.length && values[start] === 'env') {
    start++;
    if (values[start] === '--') {
      start++;
    }
    if (values[start]?.startsWith('-')) {
      return false;
    }
    skipAssignments();
  }
  if (start >= values.length) {
    return false;
  }

  const cmd = values[start];
  let tsdownIndex: number | undefined;
  if (cmd === 'tsdown') {
    tsdownIndex = start;
  } else if (cmd === 'bunx') {
    let next = start + 1;
    while (values[next] === '--bun') {
      next++;
    }
    if (values[next] === 'tsdown') {
      tsdownIndex = next;
    }
  } else if (cmd === 'pnpm' || cmd === 'yarn') {
    if (values[start + 1] === 'exec') {
      let next = start + 2;
      if (values[next] === '--') {
        next++;
      }
      if (values[next] === 'tsdown') {
        tsdownIndex = next;
      }
    } else if (values[start + 1] === 'tsdown' && !hasTsdownScript) {
      tsdownIndex = start + 1;
    }
  } else if (cmd === 'npm' && values[start + 1] === 'exec') {
    let next = start + 2;
    if (values[next] === '--') {
      next++;
    }
    if (values[next] === 'tsdown') {
      tsdownIndex = next;
    }
  } else if (cmd === 'bun') {
    if (values[start + 1] === 'x') {
      let next = start + 2;
      if (values[next] === '--') {
        next++;
      }
      if (values[next] === 'tsdown') {
        tsdownIndex = next;
      }
    } else if (values[start + 1] === 'tsdown' && !hasTsdownScript) {
      tsdownIndex = start + 1;
    }
  } else if (cmd === 'npx' || cmd === 'pnpx') {
    let next = start + 1;
    if (values[next] === '-y' || values[next] === '--yes') {
      next++;
    }
    if (values[next] === '--') {
      next++;
    }
    if (values[next] === 'tsdown') {
      tsdownIndex = next;
    }
  }

  return tsdownIndex !== undefined && hasUnsupportedTsdownConfigFlag(values.slice(tsdownIndex + 1));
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
    const allowTsdownRewrite =
      inConnectedTarget && !segmentHasTsdownConfigFlag(tokens, effectiveHasTsdownScript);
    const segStart = tokens[0].start;
    const segEnd = lastToken.end;
    const originalSegment = script.slice(segStart, segEnd);
    const values = tokens.map((token) => token.value);
    const match = allowTsdownRewrite
      ? findSupportedWrappedTsdownMatch(values, effectiveHasTsdownScript)
      : undefined;
    const afterWrapped = match
      ? originalSegment.slice(0, tokens[match.wrapperStart].start - segStart) +
        'vp pack' +
        originalSegment.slice(tokens[match.tsdownIndex].end - segStart)
      : originalSegment;
    const segmentRules = allowTsdownRewrite ? rulesYaml : rulesWithoutTsdown;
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

function fallbackScriptHasTsdownConfigFlag(script: string): boolean {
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

const PNPM_VALUE_FLAGS = new Set([
  '-C',
  '--dir',
  '-F',
  '--filter',
  '--filter-prod',
  '--test-pattern',
  '--changed-files-ignore-pattern',
  '--workspace-concurrency',
  '--loglevel',
  '--reporter',
]);

const NPM_VALUE_FLAGS = new Set(['-w', '--workspace', '--prefix', '-C']);
const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']);
const MAX_TSDOWN_SCRIPT_RECURSION_DEPTH = 8;

function segmentRequiresTsdown(
  values: ReadonlyArray<string>,
  scriptNames: ReadonlySet<string>,
  depth: number,
): boolean {
  let index = 0;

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
        remaining.some((cmd) => scriptRequiresTsdown(cmd, scriptNames, depth + 1)) ||
        (remaining.length > 1 && scriptRequiresTsdown(remaining.join(' '), scriptNames, depth + 1))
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
          index += 2;
          continue;
        }
        if (arg.startsWith('-')) {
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
            remaining.some((cmd) => scriptRequiresTsdown(cmd, scriptNames, depth + 1)) ||
            (remaining.length > 1 &&
              scriptRequiresTsdown(remaining.join(' '), scriptNames, depth + 1))
          );
        }
        index = next;
        continue;
      }
      if (matchesCommandName(sub, 'tsdown')) {
        return hasScopeFlag || !scriptNames.has('tsdown');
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
          return scriptRequiresTsdown(values[next + 1], scriptNames, depth + 1);
        }
        if (arg.startsWith('--call=')) {
          return scriptRequiresTsdown(arg.slice('--call='.length), scriptNames, depth + 1);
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
        while (next < values.length && values[next].startsWith('-')) {
          next++;
        }
      }
      const sub = values[next];
      if (sub === undefined || sub === 'dlx' || sub === 'run') {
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
        return hasScopeFlag || !scriptNames.has('tsdown');
      }
      return false;
    }

    if (baseName === 'bun') {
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
      const sub = values[next];
      if (sub === undefined || sub === 'run') {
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
        return hasScopeFlag || !scriptNames.has('tsdown');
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
          return scriptRequiresTsdown(values[next + 1], scriptNames, depth + 1);
        }
        if (arg.startsWith('--call=')) {
          return scriptRequiresTsdown(arg.slice('--call='.length), scriptNames, depth + 1);
        }
        if (arg === '-p' || arg === '--package') {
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

    if (baseName === 'sh' || baseName === 'bash' || baseName === 'zsh') {
      for (let i = index + 1; i < values.length; i++) {
        if (values[i] === '--') {
          break;
        }
        if (isShellCommandFlag(values[i]) && i + 1 < values.length) {
          return scriptRequiresTsdown(values[i + 1], scriptNames, depth + 1);
        }
      }
      return false;
    }

    if (baseName === 'concurrently') {
      for (let i = index + 1; i < values.length; i++) {
        if (scriptRequiresTsdown(values[i], scriptNames, depth + 1)) {
          return true;
        }
      }
      return false;
    }

    if (baseName === 'nodemon') {
      for (let i = index + 1; i < values.length; i++) {
        const arg = values[i];
        if ((arg === '-x' || arg === '--exec') && i + 1 < values.length) {
          if (scriptRequiresTsdown(values[i + 1], scriptNames, depth + 1)) {
            return true;
          }
          i++;
        } else if (arg.startsWith('--exec=')) {
          if (scriptRequiresTsdown(arg.slice('--exec='.length), scriptNames, depth + 1)) {
            return true;
          }
        }
      }
      return false;
    }

    if (matchesCommandName(token, 'tsdown')) {
      return true;
    }

    if (index === startIndex) {
      break;
    }
  }

  return false;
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
  return segments.some((tokens) =>
    segmentRequiresTsdown(
      tokens.map((token) => token.value),
      scriptNames,
      depth,
    ),
  );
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
  if (isObjectValue(pkg['lint-staged'])) {
    for (const entry of Object.values(pkg['lint-staged'])) {
      if (typeof entry === 'string') {
        if (scriptRequiresTsdown(entry, scriptNames)) {
          return true;
        }
      } else if (Array.isArray(entry)) {
        for (const item of entry) {
          if (typeof item === 'string' && scriptRequiresTsdown(item, scriptNames)) {
            return true;
          }
        }
      }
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

function workspaceMembersNeedHoistedTsdown(
  rootRealPath: string,
  workspaceDirs: ReadonlyArray<string>,
): boolean {
  for (const dir of workspaceDirs) {
    if (safeRealpath(dir) === rootRealPath) {
      continue;
    }
    const pkg = readPackageJsonIfExists(path.join(dir, 'package.json'));
    if (!pkg || packageDeclaresAnyTsdownDependency(pkg)) {
      continue;
    }
    if (packageRequiresTsdown(pkg)) {
      return true;
    }
  }
  return false;
}

function rewriteTsdownPackageScripts(
  pkg: PackageManifestWithScripts,
  projectPath: string,
  connectedTargetRealPaths: ReadonlySet<string>,
): boolean {
  if (!pkg.scripts || declaresRuntimeDependency(pkg, 'tsdown')) {
    return false;
  }
  const hasTsdownScript = Object.hasOwn(pkg.scripts, 'tsdown');
  const fullRulesYaml = scriptRulesYamlForPackage(pkg, true);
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
      const hasConfigFlagSegment = segments.some((tokens) =>
        segmentHasTsdownConfigFlag(tokens, hasTsdownScript),
      );
      if (hasConfigFlagSegment || hasDirectoryChange) {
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
    } else if (fallbackScriptHasTsdownConfigFlag(original)) {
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
): boolean {
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return false;
  }
  let changed = false;
  editJsonFile<PackageManifestWithScripts>(packageJsonPath, (pkg) => {
    if (rewriteTsdownPackageScripts(pkg, projectPath, connectedTargetRealPaths)) {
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
  const beforeOxcFiles = collectStandaloneOxcConfigFiles(workspaceInfo);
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
      workspacePatterns: workspaceInfo.workspacePatterns,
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
      } else if (hasMigratableTsdown) {
        conflictedTsdownTargets.push(projectPath);
      }
    }
    if (connectedTsdownTargets.length > 0) {
      const connectedTargetRealPaths = new Set(connectedTsdownTargets.map(safeRealpath));
      for (const projectPath of connectedTsdownTargets) {
        rewriteMigratedTsdownScripts(projectPath, connectedTargetRealPaths);
      }
      const allWorkspaceDirs = collectTsdownWorkspaceDirs(workspaceInfo);
      const rootRealPath = safeRealpath(rootDir);
      const rootMustKeepTsdown = workspaceMembersNeedHoistedTsdown(rootRealPath, allWorkspaceDirs);
      for (const projectPath of connectedTsdownTargets) {
        const keepForWorkspace = safeRealpath(projectPath) === rootRealPath && rootMustKeepTsdown;
        finalizeMigratedTsdownDevDependency(projectPath, keepForWorkspace);
      }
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

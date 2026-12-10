import fs from 'node:fs';
import path from 'node:path';

import { rewriteScripts } from '../../../binding/index.js';
import type { WorkspacePackage } from '../../types/index.ts';
import { editJsonFile, readJsonFile } from '../../utils/json.ts';
import { rulesDir } from '../../utils/path.ts';
import {
  dropDeadOxlintPluginsDependency,
  getWorkspaceProjectPaths,
  hasTsconfigTypesToRewrite,
  mergeTsdownConfigFile,
  migrateTaskCacheConfigInViteConfig,
  rewriteAllImports,
  rewriteTsconfigTypes,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import type { DependencyBag } from './shared.ts';
import { declaresRuntimeDependency, rewriteScriptMap } from './shared.ts';

const RULES_YAML_PATH = path.join(rulesDir, 'vite-tools.yml');

const PREPARE_RULES_YAML_PATH = path.join(rulesDir, 'vite-prepare.yml');

// Cache YAML content to avoid repeated disk reads (called once per package in monorepos)
let cachedRulesYaml: string | undefined;
let cachedRulesYamlNoLintStaged: string | undefined;
let cachedLintStagedRuleYaml: string | undefined;
let cachedPrepareRulesYaml: string | undefined;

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

// Only the rule that rewrites `lint-staged` commands to `vp staged`.
export function lintStagedScriptRulesYaml(): string {
  cachedLintStagedRuleYaml ??= splitRuleDocuments(readRulesYaml())
    .filter((document) => document.includes('id: replace-lint-staged'))
    .join('\n');
  return cachedLintStagedRuleYaml;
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

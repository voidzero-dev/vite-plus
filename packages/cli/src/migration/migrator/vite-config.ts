import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  Directive,
  ImportDeclaration,
  ModuleDeclaration,
  Node,
  ObjectExpression,
  Statement,
} from '@oxc-project/types';
import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import type { ParseError } from 'jsonc-parser';
import { parse as parseJsonc, stripComments } from 'jsonc-parser';
import { braceExpand, minimatch } from 'minimatch';
import type { OxlintConfig } from 'oxlint';

import type { LiteralCommandToken } from '../../../binding/index.js';
import {
  analyzeMigrationSource,
  mergeJsonConfig,
  mergeTsdownConfig,
  migrateTaskCacheConfig,
  parseLiteralCommands,
  readStaticLintConfig,
  ResolverFactory,
  rewriteImportsInDirectory,
  rewriteScripts,
  upsertJsonConfig,
  wrapLazyPlugins,
} from '../../../binding/index.js';
import { generatedOutputs } from '../../dotenv/schema-header.ts';
import { DOTENV_SCHEMA_FILE, readSchemas } from '../../dotenv/varlock.ts';
import {
  createDefaultVitePlusLintConfig,
  ensureVitePlusImportRuleDefaults,
  PREFER_VITE_PLUS_IMPORTS_RULE,
  VITE_PLUS_LINT_RULES,
  VITEST_MATCHER_TYPES_RULE,
} from '../../oxlint-plugin-config.ts';
import type { WorkspaceInfo, WorkspacePackage } from '../../types/index.ts';
import {
  BASEURL_TSCONFIG_WARNING,
  VITE_CONFIG_FILES,
  VITE_PLUS_NAME,
} from '../../utils/constants.ts';
import { documentationUrl } from '../../utils/documentation.ts';
import type { JsonValue } from '../../utils/json-value.ts';
import { isJsonObject, isObjectValue, parseJsonValue } from '../../utils/json-value.ts';
import type { JsonObject } from '../../utils/json.ts';
import { editJsonFile, isJsonFile, readJsonFile } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import { hasBaseUrlInTsconfig } from '../../utils/tsconfig.ts';
import { findViteConfigUp } from '../../utils/vite-config-lookup.ts';
import { findPackageJsonFilesFromPatterns } from '../../utils/workspace.ts';
import type { YamlMapping } from '../../utils/yaml.ts';
import { readYamlFile } from '../../utils/yaml.ts';
import {
  isString,
  lookupProperty,
  objectProperty,
  parseSource,
  propertyName,
  sameStaticValue,
  unwrapTypeExpression,
} from '../ast-utils.ts';
import { readLintConfigInWorker } from '../compat/runner.ts';
import {
  followsSpread,
  hasConfigBlock,
  placeMergedBlock,
  returnsBlock,
  spreadNote,
} from '../config-spread.ts';
import type { ConfigFiles } from '../detector.ts';
import { detectConfigs, detectOxlintConfig } from '../detector.ts';
import {
  cleanUpMergedOxcConfigs,
  collectInstalledPackageCounts,
  hasDirectVitePlusInstallEntry,
  hasMergedConfigMarker,
  mergedConfigMarker,
  oxlintMigrationMarker,
  planVitestDeclarations,
  prepareOxlintConfigs,
  rewriteViteConfigArgs,
  resolveOxlintConfigExtends,
  prepareOxlintConfigModules,
  sanitizeMigratedOxlintConfig,
  scriptRulesYamlForPackage,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import { createMigrationReport } from '../report.ts';
import { importedName, SourceEditor } from '../vitest-v5/ast.ts';
import { exportedConfigObjects } from '../vitest-v5/config-object.ts';
import type {
  MergedOxcConfigs,
  OxlintConfigFile,
  OxlintConfigMigration,
  OxlintModulePlan,
  PreparedOxlintConfigs,
} from './shared.ts';
import {
  getCommandStartIndex,
  packageDeclaresRuntimeDependency,
  readPackageJsonIfExists,
  rewriteScriptMap,
  SHELL_STATE_COMMANDS,
} from './shared.ts';
import {
  DISABLED_IMPORT_RULE_CONFIG,
  LINT_STAGED_ALL_CONFIG_FILES,
  OXLINT_OWNER_CONFIG_KEYS,
  LINT_STAGED_JSON_CONFIG_FILES,
  LINT_STAGED_OTHER_CONFIG_FILES,
  infoMigration,
  warnMigration,
} from './shared.ts';

const SVELTE_RUNE_GLOBALS = {
  $state: 'readonly',
  $derived: 'readonly',
  $effect: 'readonly',
  $props: 'readonly',
  $bindable: 'readonly',
  $inspect: 'readonly',
  $host: 'readonly',
} satisfies Record<string, 'readonly'>;

/** The configs in `extends` and `config` itself. Later entries win. */
export function oxlintConfigLayers(config: OxlintConfig): Array<OxlintConfig> {
  return [...(config.extends ?? []).flatMap(oxlintConfigLayers), config];
}

// Add Svelte's built-in rune globals to migrated Svelte overrides.
// https://github.com/oxc-project/oxc/issues/20191
export function ensureSvelteRuneGlobals(config: OxlintConfig): void {
  for (const override of config.overrides ?? []) {
    const targetsSvelte = override.files.some(
      (file: string) =>
        !file.startsWith('!') && braceExpand(file).some((pattern) => pattern.includes('.svelte')),
    );
    if (!targetsSvelte) {
      continue;
    }
    override.globals = {
      ...SVELTE_RUNE_GLOBALS,
      ...override.globals,
    };
  }
}

/** Whether the `configKey` block of the project follows a spread that can also set the key. */
export function isAfterSpread(projectPath: string, configKey: string): boolean {
  const { viteConfig } = detectConfigs(projectPath);
  return !!viteConfig && followsSpread(path.join(projectPath, viteConfig), configKey);
}

/** Ask for a check of a merged block that follows a spread. `source` is the file that stays. */
export function warnSpread(
  viteConfigPath: string,
  configKey: string,
  report?: MigrationReport,
  source?: string,
): void {
  if (followsSpread(viteConfigPath, configKey)) {
    warnMigration(
      spreadNote(displayRelative(viteConfigPath), configKey, source && displayRelative(source)),
      report,
    );
  }
}

// Remove the "lint-staged" key from package.json after config has been
// successfully merged into vite.config.ts.
export function removeLintStagedFromPackageJson(packageJsonPath: string): void {
  editJsonFile<{ 'lint-staged'?: Record<string, string | Array<string>> }>(
    packageJsonPath,
    (pkg) => {
      if (pkg['lint-staged']) {
        delete pkg['lint-staged'];
        return pkg;
      }
      return undefined;
    },
  );
}

// Migrate standalone lint-staged config files into staged in vite.config.ts.
// JSON-parseable files are inlined automatically; non-JSON files get a warning.
export function rewriteLintStagedConfigFile(
  projectPath: string,
  report?: MigrationReport,
  silent = true,
): void {
  let hasUnsupported = false;

  for (const filename of LINT_STAGED_JSON_CONFIG_FILES) {
    const configPath = path.join(projectPath, filename);
    if (!fs.existsSync(configPath)) {
      continue;
    }
    if (filename === '.lintstagedrc' && !isJsonFile(configPath)) {
      warnMigration(
        `${displayRelative(configPath)} is not JSON format — please migrate to "staged" in vite.config.ts manually`,
        report,
      );
      hasUnsupported = true;
      continue;
    }
    const { viteConfig } = detectConfigs(projectPath);
    const viteConfigPath = viteConfig && path.join(projectPath, viteConfig);
    if (!viteConfigPath || !hasConfigBlock(viteConfigPath, 'staged')) {
      let importingConfigPath: string | undefined;
      if (filename === '.lintstagedrc.json' && viteConfigPath !== undefined) {
        const source = fs.readFileSync(viteConfigPath, 'utf8');
        try {
          if (configImports(viteConfigPath, source, [`./${filename}`]).length > 0) {
            importingConfigPath = viteConfigPath;
          }
        } catch {
          // CommonJS allows a top-level return that the import scan rejects.
        }
      }
      const config = readJsonFile(configPath);
      // Keep the commands of tools the package still declares at runtime, as in its scripts.
      const pkg = readPackageJsonIfExists(path.join(projectPath, 'package.json')) ?? {};
      const updated = rewriteScriptMap(config, (serialized) =>
        rewriteScripts(serialized, scriptRulesYamlForPackage(pkg)),
      );
      const finalConfig = updated ?? config;
      if (!mergeStagedConfigToViteConfig(projectPath, finalConfig, true, report, { filename })) {
        // Merge failed — preserve the original config file so the user doesn't lose their rules
        continue;
      }
      if (!importingConfigPath) {
        if (!isAfterSpread(projectPath, 'staged')) {
          fs.unlinkSync(configPath);
        }
      } else if (report) {
        report.preservedLintStagedConfig = { configPath, viteConfigPath: importingConfigPath };
      } else if (!silent) {
        promptLog.info(`Preserved ${displayRelative(configPath)} because ${viteConfig} imports it`);
      }
      if (report) {
        report.inlinedLintStagedConfigCount++;
      }
    } else {
      warnMigration(
        `${displayRelative(configPath)} found but "staged" already exists in vite.config.ts — please merge manually`,
        report,
      );
    }
  }
  // Non-JSON standalone files — warn
  for (const filename of LINT_STAGED_OTHER_CONFIG_FILES) {
    const configPath = path.join(projectPath, filename);
    if (!fs.existsSync(configPath)) {
      continue;
    }
    warnMigration(
      `${displayRelative(configPath)} — please migrate to "staged" in vite.config.ts manually`,
      report,
    );
    hasUnsupported = true;
  }
  if (hasUnsupported) {
    infoMigration(
      `Only "staged" in vite.config.ts is supported. See ${documentationUrl('/guide/migrate#lint-staged')}`,
      report,
    );
  }
}

/**
 * Ensure vite.config.ts exists, create it if not
 * @returns The vite config filename
 */
export function ensureViteConfig(
  projectPath: string,
  configs: ConfigFiles,
  silent = false,
  report?: MigrationReport,
  { useDefineConfig = true, filename = 'vite.config.ts' } = {},
): string {
  if (!configs.viteConfig) {
    configs.viteConfig = filename;
    const viteConfigPath = path.join(projectPath, configs.viteConfig);
    const source = useDefineConfig
      ? `import { defineConfig } from '${VITE_PLUS_NAME}';\n\nexport default defineConfig({});\n`
      : 'export default {};\n';
    fs.writeFileSync(viteConfigPath, source);
    if (report) {
      report.createdViteConfigCount++;
    }
    if (!silent) {
      promptLog.success(`✔ Created ${filename} in ${displayRelative(viteConfigPath)}`);
    }
  }
  return configs.viteConfig;
}

function configImports(
  filename: string,
  source: string,
  importPaths: ReadonlyArray<string>,
): Array<ImportDeclaration> {
  return parseSource(filename, source).program.body.filter(
    (statement): statement is ImportDeclaration =>
      statement.type === 'ImportDeclaration' && importPaths.includes(statement.source.value),
  );
}

export function tryConfigImports(
  filename: string,
  source: string,
  importPaths: ReadonlyArray<string>,
): Array<ImportDeclaration> {
  try {
    return configImports(filename, source, importPaths);
  } catch {
    // CommonJS allows a top-level return that the import scan rejects.
    return [];
  }
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export interface ExistingOxcConfigReferenceContext {
  workspaceRoot?: string;
  packages?: ReadonlyArray<{ path: string; name?: string }>;
  workspacePatterns?: ReadonlyArray<string>;
}

function readWorkspacePatternsFromRoot(rootDir: string): Array<string> {
  const pnpmWorkspaceFile = path.join(rootDir, 'pnpm-workspace.yaml');
  if (fs.existsSync(pnpmWorkspaceFile)) {
    try {
      const workspaceConfig = readYamlFile(pnpmWorkspaceFile);
      if (Array.isArray(workspaceConfig?.packages)) {
        const patterns = workspaceConfig.packages.filter(
          (pattern): pattern is string => typeof pattern === 'string',
        );
        if (patterns.length > 0) {
          return patterns;
        }
      }
    } catch {
      // Ignore malformed pnpm-workspace.yaml.
    }
  }
  const packageJsonFile = path.join(rootDir, 'package.json');
  const pkg = readPackageJsonIfExists(packageJsonFile) as JsonObject | undefined;
  if (pkg) {
    if (Array.isArray(pkg.workspaces)) {
      return pkg.workspaces.filter((pattern): pattern is string => typeof pattern === 'string');
    }
    if (isObjectValue(pkg.workspaces) && Array.isArray(pkg.workspaces.packages)) {
      return pkg.workspaces.packages.filter(
        (pattern): pattern is string => typeof pattern === 'string',
      );
    }
  }
  return [];
}

export function collectWorkspaceDirs(
  projectPath: string,
  context?: ExistingOxcConfigReferenceContext,
): Array<string> {
  const rootDir = context?.workspaceRoot ?? projectPath;
  const candidates: Array<string> = [projectPath];
  if (rootDir !== projectPath) {
    candidates.push(rootDir);
  }
  for (const pkg of context?.packages ?? []) {
    candidates.push(path.join(rootDir, pkg.path));
  }
  const workspacePatterns = context?.workspacePatterns?.length
    ? [...context.workspacePatterns]
    : readWorkspacePatternsFromRoot(rootDir);
  if (workspacePatterns.length > 0) {
    try {
      for (const manifest of findPackageJsonFilesFromPatterns(workspacePatterns, rootDir)) {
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

function stripSpecifierQueryAndHash(specifier: string): string {
  let start = 0;
  while (start < specifier.length && isAsciiWhitespaceChar(specifier[start])) {
    start++;
  }
  if (start >= specifier.length) {
    return '';
  }
  let end = specifier.length;
  const queryIndex = specifier.indexOf('?', start);
  if (queryIndex !== -1 && queryIndex < end) {
    end = queryIndex;
  }
  const hashSearchStart = specifier[start] === '#' ? start + 1 : start;
  const hashIndex = specifier.indexOf('#', hashSearchStart);
  if (hashIndex !== -1 && hashIndex < end) {
    end = hashIndex;
  }
  return specifier.slice(start, end);
}

function matchesResolvedConfigPath(
  baseDir: string,
  specifier: string,
  targetRealPath: string,
): boolean {
  const stripped = stripSpecifierQueryAndHash(specifier).trim();
  if (!stripped) {
    return false;
  }
  if (stripped.startsWith('file://')) {
    try {
      return safeRealpath(fileURLToPath(stripped)) === targetRealPath;
    } catch {
      return false;
    }
  }
  const normalized = stripped.replaceAll('\\', '/');
  if (safeRealpath(path.resolve(baseDir, normalized)) === targetRealPath) {
    return true;
  }
  const realBaseDir = safeRealpath(baseDir);
  return (
    realBaseDir !== baseDir &&
    safeRealpath(path.resolve(realBaseDir, normalized)) === targetRealPath
  );
}

function matchesJoinedConfigPath(
  baseDir: string,
  segments: ReadonlyArray<string>,
  targetRealPath: string,
  kind: 'join' | 'resolve' = 'resolve',
): boolean {
  if (segments.length === 0) {
    return false;
  }
  const normalizedSegments = segments.map((segment, index) => {
    const cleaned = index === segments.length - 1 ? stripSpecifierQueryAndHash(segment) : segment;
    return cleaned.replaceAll('\\', '/');
  });
  const combine =
    kind === 'join'
      ? (dir: string) => path.join(dir, ...normalizedSegments)
      : (dir: string) => path.resolve(dir, ...normalizedSegments);
  if (safeRealpath(combine(baseDir)) === targetRealPath) {
    return true;
  }
  const realBaseDir = safeRealpath(baseDir);
  return realBaseDir !== baseDir && safeRealpath(combine(realBaseDir)) === targetRealPath;
}

const MAX_STATIC_STRING_LENGTH = 8192;
const MAX_LOCAL_IMPORT_DEPTH = 10;
const LOCAL_MODULE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.jsx',
  '.tsx',
]);
const DYNAMIC_PLACEHOLDER = '$__DYNAMIC__';

function unwrapStaticExpression(node: JsonValue | undefined): JsonValue | undefined {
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

function getTemplateQuasiText(quasi: JsonValue | undefined): string | undefined {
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

function getStaticStringValue(
  node: JsonValue | undefined,
  stringBindings?: ReadonlyMap<string, string>,
): string | undefined {
  const current = unwrapStaticExpression(node);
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
    const left = getStaticStringValue(current.left, stringBindings);
    if (left === undefined) {
      return undefined;
    }
    const right = getStaticStringValue(current.right, stringBindings);
    if (right === undefined || left.length + right.length > MAX_STATIC_STRING_LENGTH) {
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
      const quasiText = getTemplateQuasiText(current.quasis[i]);
      if (quasiText === undefined) {
        return undefined;
      }
      result += quasiText;
      if (i < current.expressions.length) {
        const exprValue = getStaticStringValue(current.expressions[i], stringBindings);
        if (exprValue === undefined) {
          return undefined;
        }
        result += exprValue;
      }
      if (result.length > MAX_STATIC_STRING_LENGTH) {
        return undefined;
      }
    }
    return result;
  }
  return undefined;
}

function isAsciiWhitespaceChar(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function containsAsciiWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (isAsciiWhitespaceChar(value[i])) {
      return true;
    }
  }
  return false;
}

function flattenAdditiveOperands(node: JsonValue | undefined, out: Array<JsonValue>): void {
  const current = unwrapStaticExpression(node);
  if (isObjectValue(current) && current.type === 'BinaryExpression' && current.operator === '+') {
    flattenAdditiveOperands(current.left, out);
    flattenAdditiveOperands(current.right, out);
    return;
  }
  if (current !== undefined) {
    out.push(current);
  }
}

function synthesizeDynamicString(
  node: JsonValue | undefined,
  stringBindings?: ReadonlyMap<string, string>,
): string | undefined {
  const current = unwrapStaticExpression(node);
  if (!isObjectValue(current)) {
    return undefined;
  }
  if (
    current.type === 'TemplateLiteral' &&
    Array.isArray(current.quasis) &&
    Array.isArray(current.expressions) &&
    current.quasis.length === current.expressions.length + 1
  ) {
    let result = '';
    for (let i = 0; i < current.quasis.length; i++) {
      const quasiText = getTemplateQuasiText(current.quasis[i]);
      if (quasiText === undefined) {
        return undefined;
      }
      result += quasiText;
      if (i < current.expressions.length) {
        const exprValue = getStaticStringValue(current.expressions[i], stringBindings);
        result += exprValue ?? DYNAMIC_PLACEHOLDER;
      }
      if (result.length > MAX_STATIC_STRING_LENGTH) {
        return undefined;
      }
    }
    return result;
  }
  if (current.type === 'BinaryExpression' && current.operator === '+') {
    const operands: Array<JsonValue> = [];
    flattenAdditiveOperands(current, operands);
    let result = '';
    let hasStaticString = false;
    for (const operand of operands) {
      const staticVal = getStaticStringValue(operand, stringBindings);
      if (staticVal !== undefined) {
        hasStaticString = true;
        result += staticVal;
      } else if (isObjectValue(operand) && operand.type === 'TemplateLiteral') {
        const nested = synthesizeDynamicString(operand, stringBindings);
        if (nested !== undefined) {
          hasStaticString = true;
          result += nested;
        } else {
          result += DYNAMIC_PLACEHOLDER;
        }
      } else {
        result += DYNAMIC_PLACEHOLDER;
      }
      if (result.length > MAX_STATIC_STRING_LENGTH) {
        return undefined;
      }
    }
    return hasStaticString ? result : undefined;
  }
  return undefined;
}

function hasDynamicBasenameReference(
  node: JsonValue | undefined,
  stringBindings: ReadonlyMap<string, string>,
  targetBasename: string,
): boolean {
  const current = unwrapStaticExpression(node);
  if (!isObjectValue(current)) {
    return false;
  }
  if (current.type === 'TemplateLiteral' && Array.isArray(current.quasis)) {
    for (const quasi of current.quasis) {
      const text = getTemplateQuasiText(quasi);
      if (
        text !== undefined &&
        text.includes(targetBasename) &&
        matchesConfigBasename(text, targetBasename)
      ) {
        return true;
      }
    }
  }
  const synthesized = synthesizeDynamicString(current, stringBindings);
  if (synthesized !== undefined && synthesized.includes(targetBasename)) {
    return matchesConfigBasename(synthesized.trim(), targetBasename);
  }
  return false;
}

function collectPatternIdentifierNames(pattern: JsonValue | undefined, out: Set<string>): void {
  if (!isObjectValue(pattern)) {
    return;
  }
  switch (pattern.type) {
    case 'Identifier': {
      if (typeof pattern.name === 'string') {
        out.add(pattern.name);
      }
      return;
    }
    case 'AssignmentPattern': {
      collectPatternIdentifierNames(pattern.left, out);
      return;
    }
    case 'RestElement': {
      collectPatternIdentifierNames(pattern.argument, out);
      return;
    }
    case 'ArrayPattern': {
      if (Array.isArray(pattern.elements)) {
        for (const element of pattern.elements) {
          collectPatternIdentifierNames(element, out);
        }
      }
      return;
    }
    case 'ObjectPattern': {
      if (Array.isArray(pattern.properties)) {
        for (const prop of pattern.properties) {
          if (!isObjectValue(prop)) {
            continue;
          }
          if (prop.type === 'RestElement') {
            collectPatternIdentifierNames(prop.argument, out);
          } else if (prop.type === 'Property') {
            collectPatternIdentifierNames(prop.value, out);
          }
        }
      }
      return;
    }
    case 'VariableDeclaration': {
      if (Array.isArray(pattern.declarations)) {
        for (const declarator of pattern.declarations) {
          if (isObjectValue(declarator)) {
            collectPatternIdentifierNames(declarator.id, out);
          }
        }
      }
      return;
    }
    default:
      return;
  }
}

function collectStaticStringBindings(rootNode: JsonValue | undefined): Map<string, string> {
  const candidates: Array<{ name: string; init: JsonValue }> = [];
  const seenDeclarators = new Set<string>();
  const disqualified = new Set<string>();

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
          } else {
            seenDeclarators.add(name);
            if (node.init !== undefined && node.init !== null) {
              candidates.push({ name, init: node.init });
            } else {
              disqualified.add(name);
            }
          }
        } else {
          collectPatternIdentifierNames(node.id, disqualified);
        }
        visit(node.init);
        return;
      }
      case 'AssignmentExpression': {
        collectPatternIdentifierNames(node.left, disqualified);
        visit(node.left);
        visit(node.right);
        return;
      }
      case 'UpdateExpression': {
        collectPatternIdentifierNames(node.argument, disqualified);
        visit(node.argument);
        return;
      }
      case 'ForInStatement':
      case 'ForOfStatement': {
        collectPatternIdentifierNames(node.left, disqualified);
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
            collectPatternIdentifierNames(param, disqualified);
            visit(param);
          }
        }
        visit(node.body);
        return;
      }
      case 'CatchClause': {
        collectPatternIdentifierNames(node.param, disqualified);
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

  const bindings = new Map<string, string>();
  let changed = true;
  let passes = 0;
  while (changed && passes < 8) {
    changed = false;
    passes++;
    for (const candidate of candidates) {
      if (disqualified.has(candidate.name) || bindings.has(candidate.name)) {
        continue;
      }
      const value = getStaticStringValue(candidate.init, bindings);
      if (value !== undefined) {
        bindings.set(candidate.name, value);
        changed = true;
      }
    }
  }
  return bindings;
}

function getStaticPropertyKeyName(prop: JsonObject): string | undefined {
  if (prop.computed === true) {
    return undefined;
  }
  if (!isObjectValue(prop.key)) {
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

function isTypeOnlyImport(node: JsonObject): boolean {
  if (node.importKind === 'type') {
    return true;
  }
  if (!Array.isArray(node.specifiers) || node.specifiers.length === 0) {
    return false;
  }
  return node.specifiers.every(
    (spec) => isObjectValue(spec) && spec.type === 'ImportSpecifier' && spec.importKind === 'type',
  );
}

function isTypeOnlyExportNamed(node: JsonObject): boolean {
  if (node.exportKind === 'type') {
    return true;
  }
  if (!Array.isArray(node.specifiers) || node.specifiers.length === 0) {
    return false;
  }
  return node.specifiers.every((spec) => isObjectValue(spec) && spec.exportKind === 'type');
}

function isRequireCallCallee(callee: JsonValue | undefined): boolean {
  const current = unwrapStaticExpression(callee);
  if (!isObjectValue(current)) {
    return false;
  }
  if (current.type === 'Identifier' && current.name === 'require') {
    return true;
  }
  return (
    current.type === 'MemberExpression' &&
    current.computed === false &&
    isObjectValue(current.object) &&
    current.object.type === 'Identifier' &&
    current.object.name === 'require' &&
    isObjectValue(current.property) &&
    current.property.type === 'Identifier' &&
    current.property.name === 'resolve'
  );
}

function getPathCallKind(callee: JsonValue | undefined): 'join' | 'resolve' | undefined {
  const current = unwrapStaticExpression(callee);
  if (!isObjectValue(current)) {
    return undefined;
  }
  if (current.type === 'Identifier') {
    if (current.name === 'join' || current.name === 'resolve') {
      return current.name;
    }
    return undefined;
  }
  if (
    current.type === 'MemberExpression' &&
    current.computed === false &&
    isObjectValue(current.property) &&
    current.property.type === 'Identifier'
  ) {
    if (current.property.name === 'join' || current.property.name === 'resolve') {
      return current.property.name;
    }
  }
  return undefined;
}

function isCurrentDirExpression(node: JsonValue | undefined): boolean {
  const current = unwrapStaticExpression(node);
  if (!isObjectValue(current)) {
    return false;
  }
  if (current.type === 'Identifier') {
    return current.name === '__dirname';
  }
  if (
    current.type === 'MemberExpression' &&
    current.computed === false &&
    isObjectValue(current.object) &&
    current.object.type === 'MetaProperty' &&
    isObjectValue(current.property) &&
    current.property.type === 'Identifier' &&
    current.property.name === 'dirname'
  ) {
    return true;
  }
  return false;
}

function collectPathCallSegments(
  args: ReadonlyArray<JsonValue>,
  stringBindings?: ReadonlyMap<string, string>,
): Array<string> | undefined {
  if (args.length === 0) {
    return undefined;
  }
  const first = getStaticStringValue(args[0], stringBindings);
  let start = 0;
  if (first === undefined) {
    if (!isCurrentDirExpression(args[0])) {
      return undefined;
    }
    start = 1;
  }
  if (start >= args.length) {
    return undefined;
  }
  const segments: Array<string> = [];
  for (let i = start; i < args.length; i++) {
    const value = getStaticStringValue(args[i], stringBindings);
    if (value === undefined) {
      return undefined;
    }
    segments.push(value);
  }
  return segments;
}

function matchesConfigBasename(specifier: string, targetBaseName: string): boolean {
  const cleaned = stripSpecifierQueryAndHash(specifier).replaceAll('\\', '/');
  if (!cleaned) {
    return false;
  }
  return path.posix.basename(cleaned) === targetBaseName;
}

interface WorkspaceTaskInfo {
  command: string;
  cwd?: string;
}

interface SpecifierResolvers {
  importResolver: ResolverFactory;
  getRequireResolver: () => ResolverFactory;
  getModuleResolver: () => ResolverFactory;
}

interface WorkspaceScriptContext {
  workspaceRootDir: string;
  scriptsByDir: Map<string, Record<string, string>>;
  dirByPackageName: Map<string, Array<string>>;
  tasksByDir: Map<string, Map<string, WorkspaceTaskInfo>>;
  getResolvers: () => SpecifierResolvers;
  packageJsonByDir: Map<string, JsonObject>;
  missingPackageJsonDirs: Set<string>;
  selectedConfigCache: Map<string, boolean>;
  activeSelectedConfigs: Set<string>;
}

interface ModuleScanContext {
  fileDir: string;
  ownerDir: string;
  configKey: 'lint' | 'fmt';
  targetRealPath: string;
  targetBasename: string;
  stringBindings: ReadonlyMap<string, string>;
  scriptContext: WorkspaceScriptContext;
  localSpecifiers: Array<string>;
}

function matchesPathInFileOrOwnerDir(value: string, ctx: ModuleScanContext): boolean {
  if (matchesResolvedConfigPath(ctx.fileDir, value, ctx.targetRealPath)) {
    return true;
  }
  return (
    ctx.ownerDir !== ctx.fileDir &&
    matchesResolvedConfigPath(ctx.ownerDir, value, ctx.targetRealPath)
  );
}

function stringValueReferencesConfig(
  value: string,
  commandCwd: string,
  ctx: ModuleScanContext,
): boolean {
  if (
    (value.includes('.') || value.includes('/') || value.includes('\\')) &&
    matchesPathInFileOrOwnerDir(value, ctx)
  ) {
    return true;
  }
  if (
    scriptMightReferenceOxcConfig(value, ctx.targetBasename) &&
    scriptReferencesOxcConfig(
      value,
      commandCwd,
      ctx.configKey,
      ctx.targetRealPath,
      ctx.targetBasename,
      0,
      ctx.scriptContext,
    )
  ) {
    return true;
  }
  return false;
}

function astPatternDefaultsReferenceConfig(
  pattern: JsonValue | undefined,
  commandCwd: string,
  ctx: ModuleScanContext,
): boolean {
  if (!isObjectValue(pattern)) {
    return false;
  }
  switch (pattern.type) {
    case 'AssignmentPattern':
      return (
        astPatternDefaultsReferenceConfig(pattern.left, commandCwd, ctx) ||
        astReferencesJsonConfig(pattern.right, commandCwd, ctx)
      );
    case 'RestElement':
      return astPatternDefaultsReferenceConfig(pattern.argument, commandCwd, ctx);
    case 'ArrayPattern':
      return (
        Array.isArray(pattern.elements) &&
        pattern.elements.some((el) => astPatternDefaultsReferenceConfig(el, commandCwd, ctx))
      );
    case 'ObjectPattern':
      if (!Array.isArray(pattern.properties)) {
        return false;
      }
      for (const prop of pattern.properties) {
        if (!isObjectValue(prop)) {
          continue;
        }
        if (prop.type === 'RestElement') {
          if (astPatternDefaultsReferenceConfig(prop.argument, commandCwd, ctx)) {
            return true;
          }
        } else if (prop.type === 'Property') {
          if (prop.computed === true && astReferencesJsonConfig(prop.key, commandCwd, ctx)) {
            return true;
          }
          if (astPatternDefaultsReferenceConfig(prop.value, commandCwd, ctx)) {
            return true;
          }
        }
      }
      return false;
    default:
      return false;
  }
}

function astIgnorePatternsValueReferencesConfig(
  value: JsonValue | undefined,
  commandCwd: string,
  ctx: ModuleScanContext,
): boolean {
  if (!isObjectValue(value)) {
    return false;
  }
  if (value.type === 'Literal' && typeof value.value === 'string') {
    return false;
  }
  if (
    value.type === 'TemplateLiteral' &&
    Array.isArray(value.expressions) &&
    value.expressions.length === 0
  ) {
    return false;
  }
  if (value.type === 'ArrayExpression' && Array.isArray(value.elements)) {
    return value.elements.some((element) =>
      astIgnorePatternsValueReferencesConfig(element, commandCwd, ctx),
    );
  }
  return astReferencesJsonConfig(value, commandCwd, ctx);
}

function astReferencesJsonConfig(
  node: JsonValue | undefined,
  commandCwd: string,
  ctx: ModuleScanContext,
): boolean {
  if (Array.isArray(node)) {
    return node.some((item) => astReferencesJsonConfig(item, commandCwd, ctx));
  }
  if (!isObjectValue(node)) {
    return false;
  }
  const type = node.type;
  if (type === 'ImportDeclaration') {
    if (isTypeOnlyImport(node)) {
      return false;
    }
    const sourceValue = getStaticStringValue(node.source, ctx.stringBindings);
    if (sourceValue !== undefined) {
      if (matchesResolvedConfigPath(ctx.fileDir, sourceValue, ctx.targetRealPath)) {
        return true;
      }
      ctx.localSpecifiers.push(sourceValue);
    }
    return false;
  }
  if (type === 'ExportAllDeclaration') {
    if (node.exportKind === 'type') {
      return false;
    }
    const sourceValue = getStaticStringValue(node.source, ctx.stringBindings);
    if (sourceValue !== undefined) {
      if (matchesResolvedConfigPath(ctx.fileDir, sourceValue, ctx.targetRealPath)) {
        return true;
      }
      ctx.localSpecifiers.push(sourceValue);
    }
    return false;
  }
  if (type === 'ExportNamedDeclaration') {
    if (node.source !== undefined && node.source !== null) {
      if (isTypeOnlyExportNamed(node)) {
        return false;
      }
      const sourceValue = getStaticStringValue(node.source, ctx.stringBindings);
      if (sourceValue !== undefined) {
        if (matchesResolvedConfigPath(ctx.fileDir, sourceValue, ctx.targetRealPath)) {
          return true;
        }
        ctx.localSpecifiers.push(sourceValue);
      }
      return false;
    }
    if (node.exportKind === 'type') {
      return false;
    }
    return astReferencesJsonConfig(node.declaration, commandCwd, ctx);
  }
  if (type === 'ImportExpression') {
    const sourceValue = getStaticStringValue(node.source, ctx.stringBindings);
    if (sourceValue !== undefined) {
      if (matchesResolvedConfigPath(ctx.fileDir, sourceValue, ctx.targetRealPath)) {
        return true;
      }
      ctx.localSpecifiers.push(sourceValue);
      return false;
    }
    if (hasDynamicBasenameReference(node.source, ctx.stringBindings, ctx.targetBasename)) {
      return true;
    }
    return astReferencesJsonConfig(node.source, commandCwd, ctx);
  }
  if (type === 'Property') {
    const keyName = getStaticPropertyKeyName(node);
    if (node.computed === true && astReferencesJsonConfig(node.key, commandCwd, ctx)) {
      return true;
    }
    if (keyName === 'ignorePatterns') {
      return astIgnorePatternsValueReferencesConfig(node.value, commandCwd, ctx);
    }
    return astReferencesJsonConfig(node.value, commandCwd, ctx);
  }
  if (type === 'MethodDefinition' || type === 'PropertyDefinition') {
    if (node.computed === true && astReferencesJsonConfig(node.key, commandCwd, ctx)) {
      return true;
    }
    return astReferencesJsonConfig(node.value, commandCwd, ctx);
  }
  if (type === 'ObjectExpression' && Array.isArray(node.properties)) {
    let cwdPropValue: JsonValue | undefined;
    let commandProp: JsonObject | undefined;
    for (const prop of node.properties) {
      if (!isObjectValue(prop) || prop.type !== 'Property') {
        continue;
      }
      const keyName = getStaticPropertyKeyName(prop);
      if (keyName === 'cwd') {
        cwdPropValue = prop.value;
      } else if (keyName === 'command') {
        commandProp = prop;
      }
    }
    const staticTaskCwd =
      cwdPropValue !== undefined && commandProp !== undefined
        ? getStaticStringValue(cwdPropValue, ctx.stringBindings)
        : undefined;
    const taskCwd =
      staticTaskCwd !== undefined
        ? path.resolve(ctx.ownerDir, staticTaskCwd.replaceAll('\\', '/'))
        : undefined;
    for (const prop of node.properties) {
      if (taskCwd !== undefined && prop === commandProp && isObjectValue(prop)) {
        if (astReferencesJsonConfig(prop.value, taskCwd, ctx)) {
          return true;
        }
        continue;
      }
      if (astReferencesJsonConfig(prop, commandCwd, ctx)) {
        return true;
      }
    }
    return false;
  }
  if (type === 'VariableDeclarator') {
    if (
      isObjectValue(node.id) &&
      node.id.type !== 'Identifier' &&
      astPatternDefaultsReferenceConfig(node.id, commandCwd, ctx)
    ) {
      return true;
    }
    return astReferencesJsonConfig(node.init, commandCwd, ctx);
  }
  if (type === 'MemberExpression') {
    if (astReferencesJsonConfig(node.object, commandCwd, ctx)) {
      return true;
    }
    return node.computed === true && astReferencesJsonConfig(node.property, commandCwd, ctx);
  }
  if (type === 'LabeledStatement') {
    return astReferencesJsonConfig(node.body, commandCwd, ctx);
  }
  if (type === 'BreakStatement' || type === 'ContinueStatement') {
    return false;
  }
  if (
    type === 'FunctionDeclaration' ||
    type === 'FunctionExpression' ||
    type === 'ArrowFunctionExpression'
  ) {
    if (Array.isArray(node.params)) {
      for (const param of node.params) {
        if (astPatternDefaultsReferenceConfig(param, commandCwd, ctx)) {
          return true;
        }
      }
    }
    return astReferencesJsonConfig(node.body, commandCwd, ctx);
  }
  if (type === 'ClassDeclaration' || type === 'ClassExpression') {
    return (
      astReferencesJsonConfig(node.superClass, commandCwd, ctx) ||
      astReferencesJsonConfig(node.body, commandCwd, ctx)
    );
  }
  if (type === 'CatchClause') {
    return astReferencesJsonConfig(node.body, commandCwd, ctx);
  }
  if (type === 'AssignmentExpression') {
    if (
      isObjectValue(node.left) &&
      node.left.type === 'MemberExpression' &&
      astReferencesJsonConfig(node.left, commandCwd, ctx)
    ) {
      return true;
    }
    return astReferencesJsonConfig(node.right, commandCwd, ctx);
  }
  if (type === 'UpdateExpression') {
    return (
      isObjectValue(node.argument) &&
      node.argument.type === 'MemberExpression' &&
      astReferencesJsonConfig(node.argument, commandCwd, ctx)
    );
  }
  if (type === 'AssignmentPattern') {
    return astReferencesJsonConfig(node.right, commandCwd, ctx);
  }
  if ((type === 'CallExpression' || type === 'NewExpression') && Array.isArray(node.arguments)) {
    if (
      type === 'CallExpression' &&
      isRequireCallCallee(node.callee) &&
      node.arguments.length > 0
    ) {
      const firstArg = node.arguments[0];
      const argValue = getStaticStringValue(firstArg, ctx.stringBindings);
      if (argValue !== undefined) {
        if (matchesResolvedConfigPath(ctx.fileDir, argValue, ctx.targetRealPath)) {
          return true;
        }
        ctx.localSpecifiers.push(argValue);
        for (let i = 1; i < node.arguments.length; i++) {
          if (astReferencesJsonConfig(node.arguments[i], commandCwd, ctx)) {
            return true;
          }
        }
        return false;
      }
      if (hasDynamicBasenameReference(firstArg, ctx.stringBindings, ctx.targetBasename)) {
        return true;
      }
    }
    const pathCallKind = getPathCallKind(node.callee);
    if (pathCallKind !== undefined) {
      const segments = collectPathCallSegments(node.arguments, ctx.stringBindings);
      if (segments !== undefined) {
        if (matchesJoinedConfigPath(ctx.fileDir, segments, ctx.targetRealPath, pathCallKind)) {
          return true;
        }
        if (
          ctx.ownerDir !== ctx.fileDir &&
          !isCurrentDirExpression(node.arguments[0]) &&
          matchesJoinedConfigPath(ctx.ownerDir, segments, ctx.targetRealPath, pathCallKind)
        ) {
          return true;
        }
      } else {
        // Dynamic segments (e.g. `path.resolve(import.meta.dirname, dir, './.oxfmtrc.json')`)
        // cannot be statically resolved, so conservatively preserve when an argument names the file.
        for (const arg of node.arguments) {
          const argValue = getStaticStringValue(arg, ctx.stringBindings);
          if (
            argValue !== undefined &&
            (matchesPathInFileOrOwnerDir(argValue, ctx) ||
              matchesConfigBasename(argValue, ctx.targetBasename))
          ) {
            return true;
          }
          if (
            argValue === undefined &&
            hasDynamicBasenameReference(arg, ctx.stringBindings, ctx.targetBasename)
          ) {
            return true;
          }
        }
      }
    } else {
      for (const arg of node.arguments) {
        const argValue = getStaticStringValue(arg, ctx.stringBindings);
        if (argValue !== undefined && matchesPathInFileOrOwnerDir(argValue, ctx)) {
          return true;
        }
      }
      const segments = collectPathCallSegments(node.arguments, ctx.stringBindings);
      if (segments && segments.length > 1) {
        if (matchesJoinedConfigPath(ctx.fileDir, segments, ctx.targetRealPath)) {
          return true;
        }
        if (
          ctx.ownerDir !== ctx.fileDir &&
          !isCurrentDirExpression(node.arguments[0]) &&
          matchesJoinedConfigPath(ctx.ownerDir, segments, ctx.targetRealPath)
        ) {
          return true;
        }
      }
    }
    return (
      astReferencesJsonConfig(node.callee, commandCwd, ctx) ||
      astReferencesJsonConfig(node.arguments, commandCwd, ctx)
    );
  }
  if (
    type === 'Literal' ||
    type === 'Identifier' ||
    type === 'TemplateLiteral' ||
    (type === 'BinaryExpression' && node.operator === '+')
  ) {
    const staticValue = getStaticStringValue(node, ctx.stringBindings);
    if (staticValue !== undefined) {
      return stringValueReferencesConfig(staticValue, commandCwd, ctx);
    }
    if (type === 'TemplateLiteral' || (type === 'BinaryExpression' && node.operator === '+')) {
      const dynamicStr = synthesizeDynamicString(node, ctx.stringBindings);
      if (dynamicStr !== undefined) {
        if (dynamicStr.includes(ctx.targetBasename)) {
          const trimmed = dynamicStr.trim();
          if (
            !containsAsciiWhitespace(trimmed) &&
            matchesConfigBasename(trimmed, ctx.targetBasename)
          ) {
            return true;
          }
        }
        if (
          scriptMightReferenceOxcConfig(dynamicStr, ctx.targetBasename) &&
          scriptReferencesOxcConfig(
            dynamicStr,
            commandCwd,
            ctx.configKey,
            ctx.targetRealPath,
            ctx.targetBasename,
            0,
            ctx.scriptContext,
          )
        ) {
          return true;
        }
      }
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (
      key === 'type' ||
      key === 'start' ||
      key === 'end' ||
      key === 'loc' ||
      key === 'raw' ||
      key === 'typeAnnotation' ||
      key === 'typeParameters' ||
      key === 'returnType'
    ) {
      continue;
    }
    if (astReferencesJsonConfig(value, commandCwd, ctx)) {
      return true;
    }
  }
  return false;
}

function isBareModuleSpecifier(specifier: string): boolean {
  if (
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('#') ||
    specifier.startsWith('file://')
  ) {
    return false;
  }
  if (
    specifier.length >= 3 &&
    isAsciiLetter(specifier.charCodeAt(0)) &&
    specifier[1] === ':' &&
    (specifier[2] === '/' || specifier[2] === '\\')
  ) {
    return false;
  }
  return true;
}

function isPathWithinDir(targetPath: string, dirPath: string): boolean {
  const rel = path.relative(dirPath, targetPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isPathInsideNodeModules(filePath: string): boolean {
  return filePath.replaceAll('\\', '/').split('/').includes('node_modules');
}

interface ResolvedLocalSpecifier {
  path: string;
  allowOutsideWorkspace: boolean;
}

const PACKAGE_CONDITION_PRIORITY = ['node', 'import', 'require', 'module-sync', 'default'] as const;
const PACKAGE_DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function getPackageJsonForDir(
  dir: string,
  scriptContext?: WorkspaceScriptContext,
): JsonObject | undefined {
  const realDir = safeRealpath(dir);
  if (scriptContext) {
    const cached = scriptContext.packageJsonByDir.get(realDir);
    if (cached !== undefined) {
      return cached;
    }
    if (scriptContext.missingPackageJsonDirs.has(realDir)) {
      return undefined;
    }
  }
  const pkg = readPackageJsonIfExists(path.join(dir, 'package.json')) as JsonObject | undefined;
  if (scriptContext) {
    if (pkg) {
      scriptContext.packageJsonByDir.set(realDir, pkg);
    } else {
      scriptContext.missingPackageJsonDirs.add(realDir);
    }
  }
  return pkg;
}

function parseBarePackageSpecifier(
  specifier: string,
): { packageName: string; subpath: string } | undefined {
  if (!isBareModuleSpecifier(specifier)) {
    return undefined;
  }
  if (specifier.startsWith('@')) {
    const firstSlash = specifier.indexOf('/');
    if (firstSlash <= 1 || firstSlash === specifier.length - 1) {
      return undefined;
    }
    const secondSlash = specifier.indexOf('/', firstSlash + 1);
    if (secondSlash === -1) {
      return { packageName: specifier, subpath: '.' };
    }
    if (secondSlash === firstSlash + 1) {
      return undefined;
    }
    return {
      packageName: specifier.slice(0, secondSlash),
      subpath: `./${specifier.slice(secondSlash + 1)}`,
    };
  }
  const firstSlash = specifier.indexOf('/');
  if (firstSlash === -1) {
    return { packageName: specifier, subpath: '.' };
  }
  if (firstSlash === 0) {
    return undefined;
  }
  return {
    packageName: specifier.slice(0, firstSlash),
    subpath: `./${specifier.slice(firstSlash + 1)}`,
  };
}

function collectConditionTargets(
  value: JsonValue | undefined,
  out: Array<string>,
  depth = 0,
): void {
  if (depth > 12 || value === undefined || value === null) {
    return;
  }
  if (typeof value === 'string') {
    if (value.length > 0 && !out.includes(value)) {
      out.push(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectConditionTargets(item, out, depth + 1);
    }
    return;
  }
  if (!isObjectValue(value)) {
    return;
  }
  const visitedKeys = new Set<string>();
  for (const key of PACKAGE_CONDITION_PRIORITY) {
    if (Object.hasOwn(value, key)) {
      visitedKeys.add(key);
      collectConditionTargets(value[key], out, depth + 1);
    }
  }
  for (const [key, nested] of Object.entries(value)) {
    if (visitedKeys.has(key) || key === 'types') {
      continue;
    }
    collectConditionTargets(nested, out, depth + 1);
  }
}

/** The targets of all conditions for a key of `imports` or `exports` in package.json. */
export function matchSubpathMapTargets(map: JsonObject, request: string): Array<string> {
  if (Object.hasOwn(map, request)) {
    const exact = map[request];
    if (exact === null) {
      return [];
    }
    const targets: Array<string> = [];
    collectConditionTargets(exact, targets);
    return targets;
  }
  let bestKey: string | undefined;
  let bestPrefixLen = -1;
  let bestSuffixLen = -1;
  let bestMatchedStar = '';
  for (const key of Object.keys(map)) {
    const starIndex = key.indexOf('*');
    if (starIndex === -1 || key.includes('*', starIndex + 1)) {
      continue;
    }
    const prefix = key.slice(0, starIndex);
    const suffix = key.slice(starIndex + 1);
    if (
      request.length >= prefix.length + suffix.length &&
      request.startsWith(prefix) &&
      request.endsWith(suffix)
    ) {
      if (
        prefix.length > bestPrefixLen ||
        (prefix.length === bestPrefixLen && suffix.length > bestSuffixLen)
      ) {
        bestKey = key;
        bestPrefixLen = prefix.length;
        bestSuffixLen = suffix.length;
        bestMatchedStar = request.slice(prefix.length, request.length - suffix.length);
      }
    }
  }
  if (bestKey === undefined) {
    return [];
  }
  const matchedValue = map[bestKey];
  if (matchedValue === null) {
    return [];
  }
  const rawTargets: Array<string> = [];
  collectConditionTargets(matchedValue, rawTargets);
  return rawTargets.map((target) => target.replaceAll('*', bestMatchedStar));
}

function extractPackageExportTargets(
  exportsField: JsonValue | undefined,
  subpath: string,
): Array<string> {
  if (exportsField === undefined || exportsField === null) {
    return [];
  }
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
    if (subpath !== '.') {
      return [];
    }
    const targets: Array<string> = [];
    collectConditionTargets(exportsField, targets);
    return targets;
  }
  if (!isObjectValue(exportsField)) {
    return [];
  }
  const keys = Object.keys(exportsField);
  const isSubpathMap = keys.some((key) => key.startsWith('.'));
  if (isSubpathMap) {
    return matchSubpathMapTargets(exportsField, subpath);
  }
  if (subpath !== '.') {
    return [];
  }
  const targets: Array<string> = [];
  collectConditionTargets(exportsField, targets);
  return targets;
}

function walkEnclosingDirsWithinWorkspace(
  startDir: string,
  workspaceRootDir: string | undefined,
): Array<string> {
  const dirs: Array<string> = [];
  const seen = new Set<string>();
  let current = path.resolve(startDir);
  while (true) {
    const realCurrent = safeRealpath(current);
    if (!seen.has(realCurrent)) {
      seen.add(realCurrent);
      dirs.push(current);
    }
    if (workspaceRootDir !== undefined && realCurrent === workspaceRootDir) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    if (
      workspaceRootDir !== undefined &&
      !isPathWithinDir(safeRealpath(parent), workspaceRootDir)
    ) {
      break;
    }
    current = parent;
  }
  return dirs;
}

function resolveRelativeTargetsInDir(
  baseDir: string,
  target: string,
  getResolvers: () => SpecifierResolvers,
): Array<string> {
  const cleaned = stripSpecifierQueryAndHash(target).trim();
  if (!cleaned) {
    return [];
  }
  const resolvers = getResolvers();
  const paths: Array<string> = [];
  const seen = new Set<string>();
  const addPath = (filePath: string): void => {
    const realPath = safeRealpath(filePath);
    if (!seen.has(realPath)) {
      seen.add(realPath);
      paths.push(filePath);
    }
  };
  for (const resolver of [resolvers.importResolver, resolvers.getModuleResolver()]) {
    try {
      const result = resolver.sync(baseDir, cleaned);
      if (result.path) {
        addPath(result.path);
      }
    } catch {
      // Fall back to direct path resolution below.
    }
  }
  if (paths.length === 0) {
    const direct = path.resolve(baseDir, cleaned.replaceAll('\\', '/'));
    if (isExistingFile(direct)) {
      addPath(direct);
    }
  }
  return paths;
}

function parseAliasedPackageName(specRest: string): string | undefined {
  if (!specRest) {
    return undefined;
  }
  const searchStart = specRest.startsWith('@') ? 1 : 0;
  const atIndex = specRest.indexOf('@', searchStart);
  const name = atIndex > 0 ? specRest.slice(0, atIndex) : specRest;
  if (!name || name === '*' || name === '^' || name === '~') {
    return undefined;
  }
  return name;
}

function collectCandidatePackageDirsFromManifest(
  manifestDir: string,
  pkg: JsonObject,
  packageName: string,
  scriptContext: WorkspaceScriptContext | undefined,
  addCandidate: (dir: string, explicitLocal: boolean) => void,
): void {
  for (const field of PACKAGE_DEPENDENCY_FIELDS) {
    const deps = pkg[field];
    if (!isObjectValue(deps) || !Object.hasOwn(deps, packageName)) {
      continue;
    }
    const rawSpec = deps[packageName];
    if (typeof rawSpec !== 'string') {
      continue;
    }
    const spec = rawSpec.trim();
    for (const prefix of ['file:', 'link:', 'portal:'] as const) {
      if (spec.startsWith(prefix)) {
        const relPath = spec.slice(prefix.length).trim();
        if (relPath.length > 0) {
          addCandidate(path.resolve(manifestDir, relPath.replaceAll('\\', '/')), true);
        }
      }
    }
    if (spec.startsWith('workspace:')) {
      const rest = spec.slice('workspace:'.length).trim();
      if (
        rest === '.' ||
        rest === '..' ||
        rest.startsWith('./') ||
        rest.startsWith('../') ||
        path.isAbsolute(rest)
      ) {
        addCandidate(path.resolve(manifestDir, rest.replaceAll('\\', '/')), true);
      } else {
        const aliasedName = parseAliasedPackageName(rest);
        if (aliasedName && scriptContext) {
          for (const dir of scriptContext.dirByPackageName.get(aliasedName) ?? []) {
            addCandidate(dir, false);
          }
        }
      }
    } else if (spec.startsWith('npm:')) {
      const aliasedName = parseAliasedPackageName(spec.slice('npm:'.length).trim());
      if (aliasedName && scriptContext) {
        for (const dir of scriptContext.dirByPackageName.get(aliasedName) ?? []) {
          addCandidate(dir, false);
        }
      }
    }
  }
}

function resolveWorkspacePackageSpecifier(
  fileDir: string,
  specifier: string,
  scriptContext: WorkspaceScriptContext | undefined,
  getResolvers: () => SpecifierResolvers,
): Array<ResolvedLocalSpecifier> {
  const parsed = parseBarePackageSpecifier(specifier);
  if (!parsed) {
    return [];
  }
  const { packageName, subpath } = parsed;
  const candidateDirs: Array<{ dir: string; explicitLocal: boolean }> = [];
  const seenDirs = new Set<string>();
  const addCandidate = (dir: string, explicitLocal: boolean): void => {
    const realDir = safeRealpath(dir);
    if (seenDirs.has(realDir)) {
      return;
    }
    seenDirs.add(realDir);
    candidateDirs.push({ dir, explicitLocal });
  };

  if (scriptContext) {
    for (const dir of scriptContext.dirByPackageName.get(packageName) ?? []) {
      addCandidate(dir, false);
    }
  }

  const enclosingDirs = walkEnclosingDirsWithinWorkspace(fileDir, scriptContext?.workspaceRootDir);
  let checkedNearestPkg = false;
  for (const dir of enclosingDirs) {
    const pkg = getPackageJsonForDir(dir, scriptContext);
    if (!pkg) {
      continue;
    }
    collectCandidatePackageDirsFromManifest(dir, pkg, packageName, scriptContext, addCandidate);
    checkedNearestPkg = true;
    break;
  }
  if (scriptContext) {
    const rootPkg = getPackageJsonForDir(scriptContext.workspaceRootDir, scriptContext);
    if (
      rootPkg &&
      (!checkedNearestPkg || safeRealpath(fileDir) !== scriptContext.workspaceRootDir)
    ) {
      collectCandidatePackageDirsFromManifest(
        scriptContext.workspaceRootDir,
        rootPkg,
        packageName,
        scriptContext,
        addCandidate,
      );
    }
  }

  const resolved: Array<ResolvedLocalSpecifier> = [];
  const seenPaths = new Set<string>();
  const addResolved = (resolvedPath: string, allowOutsideWorkspace: boolean): void => {
    const realPath = safeRealpath(resolvedPath);
    if (seenPaths.has(realPath)) {
      return;
    }
    seenPaths.add(realPath);
    resolved.push({ path: resolvedPath, allowOutsideWorkspace });
  };

  for (const { dir: pkgDir, explicitLocal } of candidateDirs) {
    const realPkgDir = safeRealpath(pkgDir);
    if (
      !explicitLocal &&
      scriptContext &&
      !isPathWithinDir(realPkgDir, scriptContext.workspaceRootDir)
    ) {
      continue;
    }
    if (!isExistingDirectory(pkgDir)) {
      continue;
    }
    const workspacePkgJson = getPackageJsonForDir(pkgDir, scriptContext);
    if (workspacePkgJson && workspacePkgJson.exports !== undefined) {
      let resolvedViaSelf = false;
      if (typeof workspacePkgJson.name === 'string' && workspacePkgJson.name.length > 0) {
        const selfRequest =
          subpath === '.' ? workspacePkgJson.name : `${workspacePkgJson.name}/${subpath.slice(2)}`;
        const resolvers = getResolvers();
        for (const resolver of [
          resolvers.importResolver,
          resolvers.getRequireResolver(),
          resolvers.getModuleResolver(),
        ]) {
          try {
            const selfResult = resolver.sync(pkgDir, selfRequest);
            if (selfResult.path) {
              addResolved(selfResult.path, explicitLocal);
              resolvedViaSelf = true;
            }
          } catch {
            // Fall through to manifest export target scanning.
          }
        }
      }
      if (!resolvedViaSelf) {
        for (const target of extractPackageExportTargets(workspacePkgJson.exports, subpath)) {
          if (!target.startsWith('./') && !target.startsWith('../')) {
            continue;
          }
          for (const targetPath of resolveRelativeTargetsInDir(pkgDir, target, getResolvers)) {
            addResolved(targetPath, explicitLocal);
          }
        }
      }
    } else {
      for (const targetPath of resolveRelativeTargetsInDir(pkgDir, subpath, getResolvers)) {
        addResolved(targetPath, explicitLocal);
      }
    }
  }
  return resolved;
}

function resolveHashImportSpecifier(
  fileDir: string,
  specifier: string,
  scriptContext: WorkspaceScriptContext | undefined,
  getResolvers: () => SpecifierResolvers,
): Array<ResolvedLocalSpecifier> {
  const resolved: Array<ResolvedLocalSpecifier> = [];
  const seenPaths = new Set<string>();
  const addResolved = (item: ResolvedLocalSpecifier): void => {
    const realPath = safeRealpath(item.path);
    if (seenPaths.has(realPath)) {
      return;
    }
    seenPaths.add(realPath);
    resolved.push(item);
  };

  for (const dir of walkEnclosingDirsWithinWorkspace(fileDir, scriptContext?.workspaceRootDir)) {
    const pkg = getPackageJsonForDir(dir, scriptContext);
    if (!pkg || !isObjectValue(pkg.imports)) {
      continue;
    }
    const targets = matchSubpathMapTargets(pkg.imports, specifier);
    for (const target of targets) {
      if (target.startsWith('./') || target.startsWith('../')) {
        for (const targetPath of resolveRelativeTargetsInDir(dir, target, getResolvers)) {
          addResolved({ path: targetPath, allowOutsideWorkspace: false });
        }
      } else if (isBareModuleSpecifier(target)) {
        for (const nested of resolveWorkspacePackageSpecifier(
          dir,
          target,
          scriptContext,
          getResolvers,
        )) {
          addResolved(nested);
        }
      }
    }
    break;
  }
  return resolved;
}

function resolveLocalSpecifierPaths(
  fileDir: string,
  specifier: string,
  scriptContext: WorkspaceScriptContext | undefined,
  getResolvers: () => SpecifierResolvers,
): Array<ResolvedLocalSpecifier> {
  const stripped = stripSpecifierQueryAndHash(specifier).trim();
  if (
    !stripped ||
    stripped.startsWith('node:') ||
    stripped === 'vite-plus' ||
    stripped.startsWith('vite-plus/')
  ) {
    return [];
  }
  if (stripped.startsWith('file://')) {
    try {
      return [{ path: fileURLToPath(stripped), allowOutsideWorkspace: false }];
    } catch {
      return [];
    }
  }
  const resolvers = getResolvers();
  const isBareOrHash = stripped.startsWith('#') || isBareModuleSpecifier(stripped);
  const resolved: Array<ResolvedLocalSpecifier> = [];
  const seenRealPaths = new Set<string>();
  const tryResolveWith = (resolver: ResolverFactory): 'node_modules' | 'local' | 'none' => {
    try {
      const result = resolver.sync(fileDir, stripped);
      if (!result.path) {
        return 'none';
      }
      const realPath = safeRealpath(result.path);
      if (isPathInsideNodeModules(realPath)) {
        if (resolved.length === 0) {
          resolved.push({ path: result.path, allowOutsideWorkspace: false });
        }
        return 'node_modules';
      }
      if (!seenRealPaths.has(realPath)) {
        seenRealPaths.add(realPath);
        resolved.push({ path: realPath, allowOutsideWorkspace: false });
      }
      return 'local';
    } catch {
      return 'none';
    }
  };

  // Start with Node's default `main`/ESM resolution. Regular third-party
  // dependencies resolve inside `node_modules`, so stop early for those.
  // For linked local workspace packages and `#imports`, also probe `require`
  // and `module` entries so dual CJS/ESM packages scan every active entry.
  const importOutcome = tryResolveWith(resolvers.importResolver);
  if (importOutcome === 'node_modules') {
    return resolved;
  }
  if (isBareOrHash) {
    const requireOutcome = tryResolveWith(resolvers.getRequireResolver());
    if (requireOutcome === 'node_modules' && seenRealPaths.size === 0) {
      return resolved;
    }
  }
  const moduleOutcome = tryResolveWith(resolvers.getModuleResolver());
  if (moduleOutcome === 'node_modules' && seenRealPaths.size === 0) {
    return resolved;
  }
  if (resolved.length > 0) {
    return resolved;
  }
  if (stripped.startsWith('#')) {
    return resolveHashImportSpecifier(fileDir, stripped, scriptContext, getResolvers);
  }
  if (isBareModuleSpecifier(stripped)) {
    return resolveWorkspacePackageSpecifier(fileDir, stripped, scriptContext, getResolvers);
  }
  return [];
}

function moduleReferencesJsonFile(
  filePath: string,
  source: string,
  ownerDir: string,
  configKey: 'lint' | 'fmt',
  targetRealPath: string,
  targetBasename: string,
  scriptContext: WorkspaceScriptContext,
  getResolvers: () => SpecifierResolvers,
  visited: Set<string>,
  depth = 0,
): boolean {
  let astNode: JsonValue | undefined;
  try {
    const analysis = parseJsonValue(analyzeMigrationSource(filePath, source));
    astNode =
      isObjectValue(analysis) && isObjectValue(analysis.ast) ? analysis.ast.node : undefined;
  } catch {
    // CommonJS configs with top-level `return` cannot be parsed as modules;
    // conservatively preserve the JSON file if its filename appears in source.
    return source.includes(targetBasename);
  }
  const fileDir = path.dirname(filePath);
  const stringBindings = collectStaticStringBindings(astNode);
  const localSpecifiers: Array<string> = [];
  const scanCtx: ModuleScanContext = {
    fileDir,
    ownerDir,
    configKey,
    targetRealPath,
    targetBasename,
    stringBindings,
    scriptContext,
    localSpecifiers,
  };
  if (astReferencesJsonConfig(astNode, ownerDir, scanCtx)) {
    return true;
  }
  for (const specifier of localSpecifiers) {
    const resolvedItems = resolveLocalSpecifierPaths(
      fileDir,
      specifier,
      scriptContext,
      getResolvers,
    );
    const strippedSpecifier = stripSpecifierQueryAndHash(specifier).trim();
    for (const resolved of resolvedItems) {
      const resolvedPath = resolved.path;
      const resolvedRealPath = safeRealpath(resolvedPath);
      if (resolvedRealPath === targetRealPath) {
        return true;
      }
      if (
        depth >= MAX_LOCAL_IMPORT_DEPTH ||
        visited.has(resolvedRealPath) ||
        !LOCAL_MODULE_EXTENSIONS.has(path.extname(resolvedRealPath).toLowerCase()) ||
        isPathInsideNodeModules(resolvedRealPath) ||
        (!resolved.allowOutsideWorkspace &&
          isBareModuleSpecifier(strippedSpecifier) &&
          !isPathWithinDir(resolvedRealPath, scriptContext.workspaceRootDir))
      ) {
        continue;
      }
      visited.add(resolvedRealPath);
      let nestedSource: string;
      try {
        nestedSource = fs.readFileSync(resolvedRealPath, 'utf8');
      } catch {
        continue;
      }
      if (
        moduleReferencesJsonFile(
          resolvedRealPath,
          nestedSource,
          ownerDir,
          configKey,
          targetRealPath,
          targetBasename,
          scriptContext,
          getResolvers,
          visited,
          depth + 1,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function viteConfigReferencesJsonFile(
  configFilePath: string,
  source: string,
  ownerDir: string,
  configKey: 'lint' | 'fmt',
  targetRealPath: string,
  targetBasename: string,
  scriptContext: WorkspaceScriptContext,
  getResolvers: () => SpecifierResolvers,
): boolean {
  const visited = new Set<string>([safeRealpath(configFilePath)]);
  return moduleReferencesJsonFile(
    configFilePath,
    source,
    ownerDir,
    configKey,
    targetRealPath,
    targetBasename,
    scriptContext,
    getResolvers,
    visited,
    0,
  );
}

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

function isDynamicShellPath(value: string): boolean {
  return value.includes('$') || value.includes('%') || value.includes('`');
}

function configArgMatchesTarget(
  configArg: string,
  effectiveCwd: string | undefined,
  targetRealPath: string,
  targetBasename: string,
): boolean {
  const normalized = configArg.replaceAll('\\', '/');
  if (normalized.length === 0) {
    return false;
  }
  if (effectiveCwd === undefined || isDynamicShellPath(normalized)) {
    return commandBaseName(normalized) === targetBasename;
  }
  return matchesResolvedConfigPath(effectiveCwd, normalized, targetRealPath);
}

/** Find the config paths in the arguments, and the index of the argument that holds each path. */
export function findConfigArgs(
  args: ReadonlyArray<string>,
): Array<{ index: number; value: string }> {
  const configArgs: Array<{ index: number; value: string }> = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      break;
    }
    if (arg === '-c' || arg === '--config') {
      if (i + 1 < args.length) {
        i++;
        configArgs.push({ index: i, value: args[i] });
      }
      continue;
    }
    if (arg.startsWith('--config=')) {
      const value = arg.slice('--config='.length);
      if (value.length > 0) {
        configArgs.push({ index: i, value });
      }
      continue;
    }
    if (arg.startsWith('-c=')) {
      const value = arg.slice('-c='.length);
      if (value.length > 0) {
        configArgs.push({ index: i, value });
      }
      continue;
    }
    // `-c<path>` short attached value: `arg.startsWith('-c')` never matches long flags like `--check`.
    if (arg.startsWith('-c') && arg.length > 2) {
      configArgs.push({ index: i, value: arg.slice(2) });
    }
  }
  return configArgs;
}

function extractConfigPaths(args: ReadonlyArray<string>): Array<string> {
  return findConfigArgs(args).map(({ value }) => value);
}

function applyCdDirectory(
  args: ReadonlyArray<string>,
  currentCwd: string | undefined,
): string | undefined {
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
    return undefined;
  }
  if (currentCwd === undefined) {
    return undefined;
  }
  return path.resolve(currentCwd, dirArg.replaceAll('\\', '/'));
}

interface PackageManagerWrapperResult {
  start: number;
  cwd: string | undefined;
}

const PM_SCOPE_FLAGS_WITH_VALUE = new Set(['-F', '--filter', '--filter-prod', '--workspace', '-w']);

const PM_DIR_FLAGS_WITH_VALUE = new Set(['-C', '--dir', '--prefix', '--cwd']);

// `pnpm --parallel` also implies `--recursive`.
const PM_ALL_WORKSPACES_FLAGS = new Set(['-r', '--recursive', '--parallel', '-ws', '--workspaces']);

const NPM_VALUE_FLAGS = new Set([
  '--loglevel',
  '--script-shell',
  '--userconfig',
  '--cache',
  '--registry',
]);

const NON_CWD_SHELL_STATE_COMMANDS = new Set(['export', 'set', 'unset']);
const HOOK_DIRS = ['.vite-hooks', '.husky'] as const;

function normalizeCommandName(token: string): string {
  const base = commandBaseName(token);
  if (base.endsWith('.cmd') || base.endsWith('.exe')) {
    return base.slice(0, -4);
  }
  return base;
}

/** Split a flag and its attached value, such as in `--dir=a`, `-C=a`, or `-Ca`. */
function splitPmFlag(option: string): { flag: string; value?: string } {
  const match = /^(-[CF])=?(.+)$/.exec(option) ?? /^(--?[^=]+)=(.*)$/.exec(option);
  return match ? { flag: match[1], value: match[2] } : { flag: option };
}

function resolvePmDirArg(
  dirArg: string | undefined,
  currentCwd: string | undefined,
): string | undefined {
  if (
    dirArg === undefined ||
    dirArg.length === 0 ||
    dirArg.startsWith('~') ||
    isDynamicShellPath(dirArg) ||
    currentCwd === undefined
  ) {
    return undefined;
  }
  return path.resolve(currentCwd, dirArg.replaceAll('\\', '/'));
}

type WorkspaceFilterResolution = { kind: 'dir'; dir: string } | { kind: 'all' } | { kind: 'none' };

function resolveWorkspaceFilter(
  rawFilter: string | undefined,
  currentCwd: string | undefined,
  scriptContext: WorkspaceScriptContext,
): WorkspaceFilterResolution {
  if (!rawFilter) {
    return { kind: 'none' };
  }
  const filter = rawFilter.trim();
  if (!filter) {
    return { kind: 'none' };
  }
  if (filter.startsWith('{') && filter.endsWith('}') && filter.length > 2) {
    const inner = filter.slice(1, -1);
    const resolved = resolvePmDirArg(inner, currentCwd);
    if (resolved !== undefined) {
      const realDir = safeRealpath(resolved);
      if (scriptContext.scriptsByDir.has(realDir) || scriptContext.tasksByDir.has(realDir)) {
        return { kind: 'dir', dir: realDir };
      }
    }
  }
  const byName = scriptContext.dirByPackageName.get(filter);
  if (byName && byName.length === 1) {
    return { kind: 'dir', dir: byName[0] };
  }
  if (byName && byName.length > 1) {
    return { kind: 'all' };
  }
  const byPath = resolvePmDirArg(filter, currentCwd);
  if (byPath !== undefined) {
    const realDir = safeRealpath(byPath);
    if (scriptContext.scriptsByDir.has(realDir) || scriptContext.tasksByDir.has(realDir)) {
      return { kind: 'dir', dir: realDir };
    }
  }
  if (
    filter.includes('*') ||
    filter.includes('...') ||
    filter.includes('!') ||
    filter.includes('^')
  ) {
    return { kind: 'all' };
  }
  return { kind: 'none' };
}

/** Skip the options before the command of `vp`, such as in `vp -C packages/a fmt`. */
function skipVpOptions(
  values: ReadonlyArray<string>,
  startIndex: number,
  currentCwd: string | undefined,
): PackageManagerWrapperResult {
  let start = startIndex;
  let cwd = currentCwd;
  while (start < values.length && values[start].startsWith('-')) {
    const option = values[start++];
    if (option === '--') {
      break;
    }
    if (option === '-C' || option === '--cwd') {
      cwd = resolvePmDirArg(values[start++], cwd);
      continue;
    }
    const inline = /^(?:-C=?|--cwd=)(.*)$/.exec(option)?.[1];
    if (inline !== undefined) {
      cwd = resolvePmDirArg(inline, cwd);
    }
  }
  return { start, cwd };
}

function skipLeadingPackageManagerWrapper(
  values: ReadonlyArray<string>,
  startIndex: number,
  currentCwd: string | undefined,
  scriptContext?: WorkspaceScriptContext,
): PackageManagerWrapperResult {
  const name = normalizeCommandName(values[startIndex]);
  const pm = name === 'pnpx' || name === 'vpx' ? 'npx' : name;
  // Skip `exec`, `--yes`, and `--` at `index`.
  const skipExec = (index: number) =>
    index - 1 + getCommandStartIndex(['npx', ...values.slice(index)]);
  if (pm === 'vp') {
    const { start, cwd } = skipVpOptions(values, startIndex + 1, currentCwd);
    return values[start] === 'exec' || values[start] === 'dlx'
      ? { start: skipExec(start), cwd }
      : { start: startIndex, cwd: currentCwd };
  }
  if (pm === 'pnpm' || pm === 'npm' || pm === 'yarn' || pm === 'bun') {
    let i = startIndex + 1;
    let cwd = currentCwd;
    let sawFlags = false;
    let hasDirFlag = false;
    let isWorkspaceRoot = false;
    let scopeFilterCount = 0;
    while (i < values.length && values[i].startsWith('-')) {
      sawFlags = true;
      const option = values[i++];
      if (option === '--') {
        break;
      }
      const { flag, value } = splitPmFlag(option);
      if (PM_DIR_FLAGS_WITH_VALUE.has(flag)) {
        hasDirFlag = true;
        const directory = value ?? values[i++];
        // `npm --prefix a exec` finds the packages in `a`, but runs in the current directory.
        if (pm !== 'npm') {
          cwd = scopeFilterCount > 0 ? undefined : resolvePmDirArg(directory, cwd);
        }
      } else if (pm === 'pnpm' && (flag === '-w' || flag === '--workspace-root')) {
        isWorkspaceRoot = true;
      } else if (PM_SCOPE_FLAGS_WITH_VALUE.has(flag)) {
        scopeFilterCount++;
        const filter = value ?? values[i++];
        const resolved =
          scopeFilterCount === 1 && scriptContext
            ? resolveWorkspaceFilter(filter, cwd, scriptContext)
            : undefined;
        cwd = resolved?.kind === 'dir' ? resolved.dir : undefined;
      } else if (
        PM_ALL_WORKSPACES_FLAGS.has(flag) ||
        // Combined short options, such as `-rw` or `-wC../..`, can also select a directory.
        (pm === 'pnpm' && /^-[^-]./.test(flag))
      ) {
        scopeFilterCount++;
        cwd = undefined;
      }
    }
    if (pm === 'yarn' && values[i] === 'exec' && hasDirFlag) {
      // Yarn 1 runs the command in the current directory, and later versions in the given one.
      cwd = undefined;
    }
    if (pm === 'yarn' && values[i] === 'workspace' && i + 1 < values.length) {
      sawFlags = true;
      if (scriptContext) {
        const resolved = resolveWorkspaceFilter(values[i + 1], cwd, scriptContext);
        cwd = resolved.kind === 'dir' ? resolved.dir : undefined;
      } else {
        cwd = undefined;
      }
      i += 2;
    }
    if (isWorkspaceRoot) {
      // This also overrides `-C`.
      cwd = scopeFilterCount > 0 ? undefined : scriptContext?.workspaceRootDir;
    }
    if (sawFlags && i < values.length && values[i] !== 'run' && values[i] !== 'run-script') {
      return { start: skipExec(i), cwd };
    }
  }
  const normalizedStart = [pm, ...values.slice(startIndex + 1)];
  return {
    start: startIndex + getCommandStartIndex(normalizedStart),
    cwd: currentCwd,
  };
}

const ENVIRONMENT_COMMANDS = new Set(['exec', 'env', 'cross-env']);

/** Skip the environment variables before a command, such as in `FOO=1 cross-env CI=1 oxfmt`. */
function skipEnvironment(values: ReadonlyArray<string>, startIndex: number): number {
  let start = startIndex;
  while (start < values.length) {
    if (ENVIRONMENT_COMMANDS.has(normalizeCommandName(values[start]))) {
      start++;
      if (values[start] === '--') {
        start++;
      }
    } else if (isEnvAssignment(values[start])) {
      start++;
    } else {
      break;
    }
  }
  return start;
}

/** Find the program that a command runs, such as `oxfmt` in `CI=1 pnpm -C a exec vp exec oxfmt`. */
function skipCommandRunners(
  values: ReadonlyArray<string>,
  startIndex: number,
  currentCwd: string | undefined,
  scriptContext?: WorkspaceScriptContext,
): PackageManagerWrapperResult {
  let start = skipEnvironment(values, startIndex);
  let cwd = currentCwd;
  while (start < values.length) {
    const wrapper = skipLeadingPackageManagerWrapper(values, start, cwd, scriptContext);
    if (wrapper.start === start) {
      break;
    }
    start = skipEnvironment(values, wrapper.start);
    cwd = wrapper.cwd;
  }
  return { start, cwd };
}

interface PackageScriptInvocation {
  scriptName: string;
  forwardedArgs: Array<string>;
  targetDir: string | undefined;
  workspaceFilters: Array<string>;
  targetAllWorkspaces: boolean;
  explicitRun: boolean;
}

function consumeNpmScriptFlags(
  values: ReadonlyArray<string>,
  startIndex: number,
  state: {
    targetDir: string | undefined;
    workspaceFilters: Array<string>;
    targetAllWorkspaces: boolean;
  },
): number {
  let i = startIndex;
  while (i < values.length && values[i].startsWith('-')) {
    const flag = values[i];
    if (flag === '--') {
      i++;
      break;
    }
    if (flag === '-C' || flag === '--prefix') {
      state.targetDir = resolvePmDirArg(values[i + 1], state.targetDir);
      i += 2;
      continue;
    }
    if (flag.startsWith('-C=') || flag.startsWith('--prefix=')) {
      state.targetDir = resolvePmDirArg(flag.slice(flag.indexOf('=') + 1), state.targetDir);
      i++;
      continue;
    }
    if (flag === '-w' || flag === '--workspace') {
      state.workspaceFilters.push(values[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (flag.startsWith('-w=') || flag.startsWith('--workspace=')) {
      state.workspaceFilters.push(flag.slice(flag.indexOf('=') + 1));
      i++;
      continue;
    }
    if (flag === '--workspaces' || flag === '-ws') {
      state.targetAllWorkspaces = true;
      i++;
      continue;
    }
    if (NPM_VALUE_FLAGS.has(flag)) {
      i += 2;
      continue;
    }
    i++;
  }
  return i;
}

function consumePnpmScriptFlags(
  values: ReadonlyArray<string>,
  startIndex: number,
  state: {
    targetDir: string | undefined;
    workspaceFilters: Array<string>;
    targetAllWorkspaces: boolean;
  },
): number {
  let i = startIndex;
  while (i < values.length && values[i].startsWith('-')) {
    const flag = values[i];
    if (flag === '--') {
      i++;
      break;
    }
    if (flag === '-C' || flag === '--dir' || flag === '--prefix') {
      state.targetDir = resolvePmDirArg(values[i + 1], state.targetDir);
      i += 2;
      continue;
    }
    if (flag.startsWith('-C=') || flag.startsWith('--dir=') || flag.startsWith('--prefix=')) {
      state.targetDir = resolvePmDirArg(flag.slice(flag.indexOf('=') + 1), state.targetDir);
      i++;
      continue;
    }
    if (flag === '-F' || flag === '--filter' || flag === '--filter-prod') {
      state.workspaceFilters.push(values[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (
      flag.startsWith('-F=') ||
      flag.startsWith('--filter=') ||
      flag.startsWith('--filter-prod=')
    ) {
      state.workspaceFilters.push(flag.slice(flag.indexOf('=') + 1));
      i++;
      continue;
    }
    if (flag === '-r' || flag === '--recursive') {
      state.targetAllWorkspaces = true;
      i++;
      continue;
    }
    i++;
  }
  return i;
}

function consumeBunScriptFlags(
  values: ReadonlyArray<string>,
  startIndex: number,
  state: {
    targetDir: string | undefined;
    workspaceFilters: Array<string>;
    targetAllWorkspaces: boolean;
  },
): number {
  let i = startIndex;
  while (i < values.length && values[i].startsWith('-')) {
    const flag = values[i];
    if (flag === '--') {
      i++;
      break;
    }
    if (flag === '--cwd') {
      state.targetDir = resolvePmDirArg(values[i + 1], state.targetDir);
      i += 2;
      continue;
    }
    if (flag.startsWith('--cwd=')) {
      state.targetDir = resolvePmDirArg(flag.slice('--cwd='.length), state.targetDir);
      i++;
      continue;
    }
    if (flag === '--filter' || flag === '-F') {
      state.workspaceFilters.push(values[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (flag.startsWith('--filter=') || flag.startsWith('-F=')) {
      state.workspaceFilters.push(flag.slice(flag.indexOf('=') + 1));
      i++;
      continue;
    }
    i++;
  }
  return i;
}

function parsePackageScriptInvocation(
  values: ReadonlyArray<string>,
  startIndex: number,
  currentCwd: string | undefined,
): PackageScriptInvocation | undefined {
  const pm = normalizeCommandName(values[startIndex]);
  const state = {
    targetDir: currentCwd,
    workspaceFilters: [] as Array<string>,
    targetAllWorkspaces: false,
  };
  if (pm === 'npm') {
    let i = consumeNpmScriptFlags(values, startIndex + 1, state);
    const sub = values[i];
    let scriptName: string | undefined;
    let rest: Array<string>;
    if (sub === 'run' || sub === 'run-script') {
      i = consumeNpmScriptFlags(values, i + 1, state);
      scriptName = values[i];
      if (!scriptName) {
        return undefined;
      }
      rest = values.slice(i + 1);
    } else if (sub === 'test' || sub === 't' || sub === 'tst' || sub === 'start') {
      scriptName = sub === 'start' ? 'start' : 'test';
      rest = values.slice(i + 1);
    } else {
      return undefined;
    }
    const ddIndex = rest.indexOf('--');
    let forwardedArgs: Array<string>;
    if (ddIndex !== -1) {
      consumeNpmScriptFlags(rest.slice(0, ddIndex), 0, state);
      forwardedArgs = rest.slice(ddIndex + 1);
    } else {
      forwardedArgs = rest;
    }
    return {
      scriptName,
      forwardedArgs,
      ...state,
      explicitRun: true,
    };
  }
  if (pm === 'pnpm') {
    let i = consumePnpmScriptFlags(values, startIndex + 1, state);
    const sub = values[i];
    if (!sub || sub === 'exec' || sub === 'dlx' || sub === 'x') {
      return undefined;
    }
    const explicitRun = sub === 'run' || sub === 'run-script';
    if (explicitRun) {
      i = consumePnpmScriptFlags(values, i + 1, state);
    }
    const scriptName = values[i];
    if (!scriptName) {
      return undefined;
    }
    const rest = values.slice(i + 1);
    const forwardedArgs = rest[0] === '--' ? rest.slice(1) : rest;
    return {
      scriptName,
      forwardedArgs,
      ...state,
      explicitRun,
    };
  }
  if (pm === 'yarn') {
    let i = startIndex + 1;
    while (i < values.length && values[i].startsWith('-')) {
      const flag = values[i];
      if (flag === '--') {
        i++;
        break;
      }
      if (flag === '--cwd') {
        state.targetDir = resolvePmDirArg(values[i + 1], state.targetDir);
        i += 2;
        continue;
      }
      if (flag.startsWith('--cwd=')) {
        state.targetDir = resolvePmDirArg(flag.slice('--cwd='.length), state.targetDir);
        i++;
        continue;
      }
      i++;
    }
    if (values[i] === 'workspace' && i + 1 < values.length) {
      state.workspaceFilters.push(values[i + 1]);
      i += 2;
      while (i < values.length && values[i].startsWith('-')) {
        if (values[i] === '--') {
          i++;
          break;
        }
        i++;
      }
    }
    const sub = values[i];
    if (!sub || sub === 'exec' || sub === 'dlx') {
      return undefined;
    }
    const explicitRun = sub === 'run';
    if (explicitRun) {
      i++;
      while (i < values.length && values[i].startsWith('-')) {
        if (values[i] === '--') {
          i++;
          break;
        }
        i++;
      }
    }
    const scriptName = values[i];
    if (!scriptName) {
      return undefined;
    }
    const rest = values.slice(i + 1);
    const forwardedArgs = rest[0] === '--' ? rest.slice(1) : rest;
    return {
      scriptName,
      forwardedArgs,
      ...state,
      explicitRun,
    };
  }
  if (pm === 'bun') {
    let i = consumeBunScriptFlags(values, startIndex + 1, state);
    const sub = values[i];
    if (!sub || sub === 'x' || sub === 'exec') {
      return undefined;
    }
    const explicitRun = sub === 'run';
    if (explicitRun) {
      i = consumeBunScriptFlags(values, i + 1, state);
    }
    const scriptName = values[i];
    if (!scriptName) {
      return undefined;
    }
    const rest = values.slice(i + 1);
    const forwardedArgs = rest[0] === '--' ? rest.slice(1) : rest;
    return {
      scriptName,
      forwardedArgs,
      ...state,
      explicitRun,
    };
  }
  return undefined;
}

function collectAllWorkspaceContextDirs(scriptContext: WorkspaceScriptContext): Array<string> {
  const dirs = new Set<string>([scriptContext.workspaceRootDir]);
  for (const dir of scriptContext.packageJsonByDir.keys()) {
    dirs.add(dir);
  }
  for (const dir of scriptContext.scriptsByDir.keys()) {
    dirs.add(dir);
  }
  for (const dir of scriptContext.tasksByDir.keys()) {
    dirs.add(dir);
  }
  return [...dirs];
}

function resolveTargetDirsForInvocation(
  targetDir: string | undefined,
  workspaceFilters: ReadonlyArray<string>,
  targetAllWorkspaces: boolean,
  scriptContext: WorkspaceScriptContext,
): Array<{ realDir: string; evalCwd: string | undefined }> {
  if (targetAllWorkspaces) {
    return collectAllWorkspaceContextDirs(scriptContext).map((realDir) => ({
      realDir,
      evalCwd: realDir,
    }));
  }
  if (workspaceFilters.length > 0) {
    const resolved: Array<{ realDir: string; evalCwd: string | undefined }> = [];
    const seen = new Set<string>();
    for (const filter of workspaceFilters) {
      const match = resolveWorkspaceFilter(filter, targetDir, scriptContext);
      if (match.kind === 'all') {
        return collectAllWorkspaceContextDirs(scriptContext).map((realDir) => ({
          realDir,
          evalCwd: realDir,
        }));
      }
      if (match.kind === 'dir' && !seen.has(match.dir)) {
        seen.add(match.dir);
        resolved.push({ realDir: match.dir, evalCwd: match.dir });
      }
    }
    return resolved;
  }
  if (targetDir !== undefined) {
    return [{ realDir: safeRealpath(targetDir), evalCwd: targetDir }];
  }
  return collectAllWorkspaceContextDirs(scriptContext).map((realDir) => ({
    realDir,
    evalCwd: undefined,
  }));
}

function tryEvaluatePackageScriptInvocation(
  values: ReadonlyArray<string>,
  startIndex: number,
  currentCwd: string | undefined,
  configKey: 'lint' | 'fmt',
  targetRealPath: string,
  targetBasename: string,
  depth: number,
  scriptContext: WorkspaceScriptContext | undefined,
): 'matched' | 'ran-false' | 'not-a-script' {
  if (!scriptContext) {
    return 'not-a-script';
  }
  const invocation = parsePackageScriptInvocation(values, startIndex, currentCwd);
  if (!invocation) {
    return 'not-a-script';
  }
  const targets = resolveTargetDirsForInvocation(
    invocation.targetDir,
    invocation.workspaceFilters,
    invocation.targetAllWorkspaces,
    scriptContext,
  );
  let foundAnyScript = false;
  for (const { realDir, evalCwd } of targets) {
    const scripts = scriptContext.scriptsByDir.get(realDir);
    const targetScript =
      scripts !== undefined && Object.hasOwn(scripts, invocation.scriptName)
        ? scripts[invocation.scriptName]
        : undefined;
    if (targetScript === undefined) {
      continue;
    }
    foundAnyScript = true;
    if (
      scriptReferencesOxcConfig(
        targetScript,
        evalCwd,
        configKey,
        targetRealPath,
        targetBasename,
        depth + 1,
        scriptContext,
        invocation.forwardedArgs,
      )
    ) {
      return 'matched';
    }
  }
  if (foundAnyScript || invocation.explicitRun) {
    return 'ran-false';
  }
  return 'not-a-script';
}

function evaluateVpRunInvocation(
  args: ReadonlyArray<string>,
  initialCwd: string | undefined,
  configKey: 'lint' | 'fmt',
  targetRealPath: string,
  targetBasename: string,
  depth: number,
  scriptContext: WorkspaceScriptContext | undefined,
): boolean {
  if (!scriptContext) {
    return false;
  }
  let effectiveCwd = initialCwd;
  const workspaceFilters: Array<string> = [];
  let targetAllWorkspaces = false;
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const flag = args[i];
    if (flag === '--') {
      i++;
      break;
    }
    if (flag === '-C' || flag === '--cwd') {
      effectiveCwd = resolvePmDirArg(args[i + 1], effectiveCwd);
      i += 2;
      continue;
    }
    if (flag.startsWith('-C=') || flag.startsWith('--cwd=')) {
      effectiveCwd = resolvePmDirArg(flag.slice(flag.indexOf('=') + 1), effectiveCwd);
      i++;
      continue;
    }
    if (flag.startsWith('-C') && flag.length > 2) {
      effectiveCwd = resolvePmDirArg(flag.slice(2), effectiveCwd);
      i++;
      continue;
    }
    if (flag === '-F' || flag === '--filter') {
      workspaceFilters.push(args[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (flag.startsWith('-F=') || flag.startsWith('--filter=')) {
      workspaceFilters.push(flag.slice(flag.indexOf('=') + 1));
      i++;
      continue;
    }
    if (flag === '-r' || flag === '--recursive') {
      targetAllWorkspaces = true;
      i++;
      continue;
    }
    if (flag === '--remote-cache') {
      i += 2;
      continue;
    }
    i++;
  }
  const taskSpec = args[i];
  if (!taskSpec) {
    return false;
  }
  const rest = args.slice(i + 1);
  const forwardedArgs = rest[0] === '--' ? rest.slice(1) : rest;

  let taskName = taskSpec;
  const hashIndex = taskSpec.indexOf('#');
  if (hashIndex !== -1) {
    const pkgSpec = taskSpec.slice(0, hashIndex);
    taskName = taskSpec.slice(hashIndex + 1);
    if (!taskName) {
      return false;
    }
    if (pkgSpec === '//') {
      effectiveCwd = scriptContext.workspaceRootDir;
      workspaceFilters.length = 0;
      targetAllWorkspaces = false;
    } else if (pkgSpec.length > 0) {
      workspaceFilters.push(pkgSpec);
    }
  }

  const targets = resolveTargetDirsForInvocation(
    effectiveCwd,
    workspaceFilters,
    targetAllWorkspaces,
    scriptContext,
  );
  for (const { realDir, evalCwd } of targets) {
    const task = scriptContext.tasksByDir.get(realDir)?.get(taskName);
    if (task !== undefined) {
      const taskCwd = task.cwd ?? evalCwd;
      if (
        scriptReferencesOxcConfig(
          task.command,
          taskCwd,
          configKey,
          targetRealPath,
          targetBasename,
          depth + 1,
          scriptContext,
          forwardedArgs,
        )
      ) {
        return true;
      }
    }
    const scripts = scriptContext.scriptsByDir.get(realDir);
    const targetScript =
      scripts !== undefined && Object.hasOwn(scripts, taskName) ? scripts[taskName] : undefined;
    if (
      targetScript !== undefined &&
      scriptReferencesOxcConfig(
        targetScript,
        evalCwd,
        configKey,
        targetRealPath,
        targetBasename,
        depth + 1,
        scriptContext,
        forwardedArgs,
      )
    ) {
      return true;
    }
  }
  return false;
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

function scanFallbackShellSegments(script: string): Array<Array<string>> {
  const segments: Array<Array<string>> = [];
  let current: Array<string> = [];
  let token = '';
  let hasToken = false;
  let skipRedirectTarget = false;
  let quote: "'" | '"' | undefined;
  let braceDepth = 0;
  let parenDepth = 0;

  const flushToken = () => {
    if (!hasToken) {
      return;
    }
    if (skipRedirectTarget) {
      skipRedirectTarget = false;
    } else {
      current.push(token);
    }
    token = '';
    hasToken = false;
  };

  const flushSegment = () => {
    flushToken();
    skipRedirectTarget = false;
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  };

  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    if (quote !== "'" && ch === '\\') {
      if (script[i + 1] === '\n') {
        i++;
        continue;
      }
      if (script[i + 1] === '\r' && script[i + 2] === '\n') {
        i += 2;
        continue;
      }
    }
    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined;
      } else {
        token += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (braceDepth > 0) {
      if (ch === '{') {
        braceDepth++;
      } else if (ch === '}') {
        braceDepth--;
      }
      token += ch;
      hasToken = true;
      continue;
    }
    if (parenDepth > 0) {
      if (ch === '(') {
        parenDepth++;
      } else if (ch === ')') {
        parenDepth--;
      }
      token += ch;
      hasToken = true;
      continue;
    }
    if (ch === '#' && !hasToken) {
      while (i + 1 < script.length && script[i + 1] !== '\n' && script[i + 1] !== '\r') {
        i++;
      }
      continue;
    }
    if (ch === '{' && token.endsWith('$')) {
      braceDepth = 1;
      token += ch;
      hasToken = true;
      continue;
    }
    if (ch === '(' && token.endsWith('$')) {
      parenDepth = 1;
      token += ch;
      hasToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      flushToken();
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&') {
      flushSegment();
      if ((ch === '|' || ch === '&') && script[i + 1] === ch) {
        i++;
      }
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      flushSegment();
      continue;
    }
    if (ch === '>' || ch === '<') {
      if (hasToken && isAllAsciiDigits(token)) {
        token = '';
        hasToken = false;
      } else {
        flushToken();
      }
      if (script[i + 1] === ch || script[i + 1] === '&') {
        i++;
      }
      skipRedirectTarget = true;
      continue;
    }
    token += ch;
    hasToken = true;
  }

  flushSegment();
  return segments;
}

const SHELL_PREFIX_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', '!']);
const MAX_SCRIPT_RECURSION_DEPTH = 8;

function isHuskyInitSource(values: ReadonlyArray<string>, headIndex: number): boolean {
  const cmd = values[headIndex];
  if (cmd !== '.' && cmd !== 'source') {
    return false;
  }
  const target = values[headIndex + 1];
  return (
    target !== undefined &&
    (target.endsWith('/husky.sh') ||
      target.endsWith(String.raw`\husky.sh`) ||
      target === 'husky.sh')
  );
}

interface ScriptCommand {
  values: Array<string>;
  /** The source ranges of `values`, if the shell parser supports the script. */
  tokens?: Array<LiteralCommandToken>;
  /** The directory of the command, or `undefined` when an earlier command can have changed it. */
  cwd: string | undefined;
}

/** Split a script into commands and follow their directory changes. */
function readScriptCommands(script: string, directory: string | undefined): Array<ScriptCommand> {
  const parsed = parseLiteralCommands(script, true);
  const commands: Array<Omit<ScriptCommand, 'cwd'>> = parsed
    ? parsed.map((tokens) => ({ values: tokens.map(({ value }) => value), tokens }))
    : scanFallbackShellSegments(script).map((values) => ({ values }));
  let cwd = directory;
  let hasDirectoryChange = false;
  return commands.map(({ values, tokens }, index) => {
    const operator =
      index > 0 && tokens
        ? script.slice(commands[index - 1].tokens?.at(-1)?.end, tokens[0].start).trim()
        : undefined;
    // Only a command after `&&` runs in the new directory for sure.
    if (hasDirectoryChange && operator !== '&&') {
      cwd = undefined;
    }
    const command = { values, tokens, cwd };
    const start = values.findIndex(
      (value) => !SHELL_PREFIX_KEYWORDS.has(value) && !isEnvAssignment(value),
    );
    const name = values[start];
    if (name === 'cd') {
      hasDirectoryChange = true;
      // After `||`, the command does not always run.
      cwd = operator === '||' ? undefined : applyCdDirectory(values.slice(start + 1), cwd);
    } else if (
      // `command cd a` and `builtin cd a` also change the directory.
      values.some((value) => value === 'cd' || value === 'chdir') ||
      (SHELL_STATE_COMMANDS.includes(name) &&
        !NON_CWD_SHELL_STATE_COMMANDS.has(name) &&
        !isHuskyInitSource(values, start))
    ) {
      hasDirectoryChange = true;
      cwd = undefined;
    }
    return command;
  });
}

interface OxcCommand {
  tool: 'oxlint' | 'oxfmt';
  /** The index of the first argument. */
  index: number;
  cwd: string | undefined;
}

/** Read the Oxlint or Oxfmt command that `skipCommandRunners` found. */
function readOxcCommand(
  values: ReadonlyArray<string>,
  { start, cwd }: PackageManagerWrapperResult,
): OxcCommand | undefined {
  if (start >= values.length) {
    return undefined;
  }
  const name = normalizeCommandName(values[start]);
  if (name === 'vp') {
    const command = skipVpOptions(values, start + 1, cwd);
    const index = command.start + 1;
    switch (values[command.start]) {
      case 'lint':
        return { tool: 'oxlint', index, cwd: command.cwd };
      case 'fmt':
      case 'format':
        return { tool: 'oxfmt', index, cwd: command.cwd };
      default:
        return undefined;
    }
  }
  // `npx oxfmt@latest`
  const tool = name.split('@')[0];
  return tool === 'oxlint' || tool === 'oxfmt' ? { tool, index: start + 1, cwd } : undefined;
}

/**
 * Whether a script of the package at `directory` runs Oxfmt or `vp check` with formatting, also in
 * an argument, such as in `concurrently "vp fmt"`. `vp -C docs fmt` leaves the package out.
 */
export function runsOxfmt(script: string, directory: string): boolean {
  return readScriptCommands(script, undefined).some(({ values }) =>
    values.some((value, index) => {
      let command = readOxcCommand(values, { start: index, cwd: directory });
      if (!command && normalizeCommandName(value) === 'vp') {
        const { start, cwd } = skipVpOptions(values, index + 1, directory);
        if (values[start] === 'check' && !values.includes('--no-fmt', start)) {
          command = { tool: 'oxfmt', index: start + 1, cwd };
        }
      }
      if (command?.tool === 'oxfmt') {
        const { cwd } = command;
        return cwd === undefined || !path.relative(cwd, directory).startsWith('..');
      }
      return value !== script && /\s/.test(value) && runsOxfmt(value, directory);
    }),
  );
}

interface SelectedOxcConfig {
  file: string;
  /** The range of the path in the script. */
  start: number;
  end: number;
}

/**
 * Find the config paths that the Oxlint and Oxfmt commands in a script select. The result leaves out
 * a command whose directory is not clear, such as one behind `pnpm --filter`.
 */
export function findSelectedOxcConfigs(
  script: string,
  directory: string,
): Array<SelectedOxcConfig> {
  return readScriptCommands(script, directory).flatMap(({ values, tokens, cwd }) => {
    const command = readOxcCommand(values, skipCommandRunners(values, 0, cwd));
    const commandCwd = command?.cwd;
    if (!tokens || !command || commandCwd === undefined) {
      return [];
    }
    return findConfigArgs(values.slice(command.index)).map(({ index, value }) => {
      const { start, end } = tokens[command.index + index];
      return { file: path.resolve(commandCwd, value.replaceAll('\\', '/')), start, end };
    });
  });
}

/**
 * Make the `-c` and `--config` arguments of a script that name the file `from` name `to`, a file in
 * the same directory. A command whose directory is not clear does not change.
 */
export function replaceConfigInScript(
  script: string,
  directory: string,
  from: string,
  to: string,
): string {
  const oldName = path.basename(from);
  if (!script.includes(oldName)) {
    return script;
  }
  let result = '';
  let copied = 0;
  for (const { values, tokens, cwd } of readScriptCommands(script, directory)) {
    if (!tokens && script.includes('\\')) {
      // The fallback parser does not support escaped quotes.
      return script;
    }
    const commandCwd = configDirectory(values, cwd);
    const configArgs = new Map(findConfigArgs(values).map(({ index, value }) => [index, value]));
    for (const [index, value] of values.entries()) {
      // The fallback parser has no ranges, but it keeps the order of the source.
      const start = tokens?.[index].start ?? script.indexOf(value, copied);
      if (start === -1) {
        continue;
      }
      const end = tokens?.[index].end ?? start + value.length;
      const text = script.slice(start, end);
      const config = configArgs.get(index)?.replaceAll('\\', '/');
      let updated = text;
      if (commandCwd !== undefined && /\s/.test(value) && value !== script) {
        // A quoted command, such as an argument of `concurrently`.
        updated = text.replace(value, () => replaceConfigInScript(value, commandCwd, from, to));
      } else if (commandCwd !== undefined && config && path.resolve(commandCwd, config) === from) {
        const position = text.lastIndexOf(oldName);
        if (position !== -1) {
          updated =
            text.slice(0, position) + path.basename(to) + text.slice(position + oldName.length);
        }
      }
      result += script.slice(copied, start) + updated;
      copied = end;
    }
  }
  return result + script.slice(copied);
}

/** The directory from which a command resolves its config path, or `undefined` if it is not clear. */
function configDirectory(
  values: ReadonlyArray<string>,
  cwd: string | undefined,
): string | undefined {
  const runner = skipCommandRunners(values, 0, cwd);
  const name = normalizeCommandName(values[runner.start] ?? '');
  const isVp = name === 'vp';
  const command = isVp ? skipVpOptions(values, runner.start + 1, runner.cwd) : runner;
  // A script runner can forward the argument to another package. Vitest resolves it from `--root`.
  return SCRIPT_RUNNER_NAMES.some((runnerName) => runnerName === name) ||
    (isVp && values[command.start] === 'run') ||
    values.slice(command.start).some((value) => /^(?:--root|-r)(?:=|$)/.test(value))
    ? undefined
    : command.cwd;
}

const MAX_OXLINT_EXTENDS_DEPTH = 32;
const SCRIPT_RUNNER_NAMES = ['pnpm', 'npm', 'yarn', 'bun', 'vpr'] as const;

type SelectedConfigToolKind = 'oxlint' | 'oxfmt' | 'module';

function isShellTokenBoundaryBefore(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    isAsciiWhitespaceChar(ch) ||
    ch === '"' ||
    ch === "'" ||
    ch === ';' ||
    ch === '&' ||
    ch === '|' ||
    ch === '(' ||
    ch === '`'
  );
}

function isShellTokenBoundaryAfter(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    isAsciiWhitespaceChar(ch) ||
    ch === '"' ||
    ch === "'" ||
    ch === ';' ||
    ch === '&' ||
    ch === '|' ||
    ch === ')' ||
    ch === '`'
  );
}

function hasConfigFlagPrefix(script: string): boolean {
  for (let i = 0; i < script.length; i++) {
    if (script[i] !== '-' || !isShellTokenBoundaryBefore(script[i - 1])) {
      continue;
    }
    if (script.startsWith('--config', i)) {
      const next = script[i + 8];
      if (
        next === undefined ||
        next === '=' ||
        isAsciiWhitespaceChar(next) ||
        next === '"' ||
        next === "'"
      ) {
        return true;
      }
      continue;
    }
    if (script[i + 1] === 'c') {
      const next = script[i + 2];
      if (
        next === undefined ||
        next === '=' ||
        isAsciiWhitespaceChar(next) ||
        next === '"' ||
        next === "'" ||
        next === '.' ||
        next === '/' ||
        next === '\\'
      ) {
        return true;
      }
      for (let j = i + 2; j < script.length; j++) {
        const ch = script[j];
        if (isShellTokenBoundaryAfter(ch)) {
          break;
        }
        if (ch === '.' || ch === '/' || ch === '\\') {
          return true;
        }
      }
    }
  }
  return false;
}

function hasBoundedWord(
  text: string,
  word: string,
  allowPathPrefix: boolean,
  allowWindowsExeSuffix: boolean,
): boolean {
  let index = text.indexOf(word);
  while (index !== -1) {
    const prev = text[index - 1];
    const validBefore =
      isShellTokenBoundaryBefore(prev) || (allowPathPrefix && (prev === '/' || prev === '\\'));
    if (validBefore) {
      let afterIndex = index + word.length;
      if (
        allowWindowsExeSuffix &&
        (text.startsWith('.cmd', afterIndex) || text.startsWith('.exe', afterIndex))
      ) {
        afterIndex += 4;
      }
      if (isShellTokenBoundaryAfter(text[afterIndex])) {
        return true;
      }
    }
    index = text.indexOf(word, index + 1);
  }
  return false;
}

function mentionsScriptRunner(script: string): boolean {
  for (const runner of SCRIPT_RUNNER_NAMES) {
    if (hasBoundedWord(script, runner, true, true)) {
      return true;
    }
  }
  return hasBoundedWord(script, 'vp', true, true) && hasBoundedWord(script, 'run', false, false);
}

function scriptMightReferenceOxcConfig(
  script: string,
  targetBasename: string,
  extraArgs: ReadonlyArray<string> = [],
): boolean {
  if (extraArgs.length > 0 || script.includes(targetBasename)) {
    return true;
  }
  if (!containsAsciiWhitespace(script)) {
    return false;
  }
  return hasConfigFlagPrefix(script) || mentionsScriptRunner(script);
}

function stripMatchingQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value[0] === '"' && value.at(-1) === '"') || (value[0] === "'" && value.at(-1) === "'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function applyTestRootOption(
  args: ReadonlyArray<string>,
  initialCwd: string | undefined,
): string | undefined {
  let cwd = initialCwd;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      break;
    }
    if (arg === '-c' || arg === '--config') {
      i++;
      continue;
    }
    if (arg === '-r' || arg === '--root') {
      cwd = resolvePmDirArg(args[i + 1], initialCwd);
      i++;
      continue;
    }
    if (arg.startsWith('--root=')) {
      cwd = resolvePmDirArg(arg.slice('--root='.length), initialCwd);
      continue;
    }
    if (arg.startsWith('-r=')) {
      cwd = resolvePmDirArg(arg.slice('-r='.length), initialCwd);
      continue;
    }
    if (arg.startsWith('-r') && arg.length > 2) {
      cwd = resolvePmDirArg(arg.slice(2), initialCwd);
    }
  }
  return cwd;
}

function oxlintJsonConfigReferencesTarget(
  configPath: string,
  targetRealPath: string,
  visited: Set<string>,
  depth: number,
): boolean {
  if (depth > MAX_OXLINT_EXTENDS_DEPTH) {
    return false;
  }
  const resolvedPath = path.resolve(configPath);
  const realPath = safeRealpath(resolvedPath);
  if (realPath === targetRealPath) {
    return true;
  }
  const visitKey = `${resolvedPath}\0${realPath}`;
  if (visited.has(visitKey)) {
    return false;
  }
  visited.add(visitKey);

  if (!isExistingFile(resolvedPath)) {
    return false;
  }
  let content: string;
  try {
    content = fs.readFileSync(resolvedPath, 'utf8');
  } catch {
    return false;
  }
  const errors: Array<ParseError> = [];
  const parsed: unknown = parseJsonc(content, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !isJsonObject(parsed)) {
    return false;
  }
  const rawExtends = parsed.extends;
  const entries: Array<string> = [];
  if (Array.isArray(rawExtends)) {
    for (const item of rawExtends) {
      if (typeof item === 'string') {
        entries.push(item);
      }
    }
  } else if (typeof rawExtends === 'string') {
    entries.push(rawExtends);
  }
  if (entries.length === 0) {
    return false;
  }

  const baseDirs = [path.dirname(resolvedPath)];
  const realDir = path.dirname(realPath);
  if (realDir !== baseDirs[0]) {
    baseDirs.push(realDir);
  }
  for (const entry of entries) {
    const trimmed = entry.trim();
    if (!trimmed || isDynamicShellPath(trimmed)) {
      continue;
    }
    const normalized = trimmed.replaceAll('\\', '/');
    if (normalized.split('/').includes('node_modules')) {
      continue;
    }
    for (const baseDir of baseDirs) {
      const nextPath = path.resolve(baseDir, normalized);
      if (oxlintJsonConfigReferencesTarget(nextPath, targetRealPath, visited, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

function selectedConfigArgReferencesTarget(
  configArg: string,
  effectiveCwd: string | undefined,
  toolKind: SelectedConfigToolKind,
  configKey: 'lint' | 'fmt',
  targetRealPath: string,
  targetBasename: string,
  scriptContext?: WorkspaceScriptContext,
): boolean {
  const unquoted = stripMatchingQuotes(configArg.trim());
  if (!unquoted) {
    return false;
  }
  const matchesToolConfigKey =
    (toolKind === 'oxlint' && configKey === 'lint') ||
    (toolKind === 'oxfmt' && configKey === 'fmt');
  if (
    matchesToolConfigKey &&
    configArgMatchesTarget(unquoted, effectiveCwd, targetRealPath, targetBasename)
  ) {
    return true;
  }
  if (isDynamicShellPath(unquoted)) {
    return false;
  }

  const normalized = unquoted.replaceAll('\\', '/');
  const candidates: Array<{ filePath: string; ownerDir: string }> = [];
  const seenCandidates = new Set<string>();
  const addCandidate = (filePath: string, ownerDir: string): void => {
    const resolved = path.resolve(filePath);
    const key = `${resolved}\0${ownerDir}`;
    if (seenCandidates.has(key)) {
      return;
    }
    seenCandidates.add(key);
    candidates.push({ filePath: resolved, ownerDir });
  };

  if (path.isAbsolute(normalized)) {
    const ownerDir = effectiveCwd ?? path.dirname(normalized);
    if (isExistingFile(normalized)) {
      addCandidate(normalized, ownerDir);
    } else if (toolKind === 'module' && scriptContext) {
      for (const resolved of resolveLocalSpecifierPaths(
        path.dirname(normalized),
        `./${path.basename(normalized)}`,
        scriptContext,
        scriptContext.getResolvers,
      )) {
        addCandidate(resolved.path, ownerDir);
      }
    }
  } else {
    const baseDirs =
      effectiveCwd !== undefined
        ? [effectiveCwd]
        : scriptContext
          ? collectAllWorkspaceContextDirs(scriptContext)
          : [];
    for (const baseDir of baseDirs) {
      const directPath = path.resolve(baseDir, normalized);
      if (isExistingFile(directPath)) {
        addCandidate(directPath, baseDir);
        continue;
      }
      if (toolKind === 'module' && scriptContext) {
        const specifiersToTry =
          normalized.startsWith('./') ||
          normalized.startsWith('../') ||
          normalized.startsWith('#') ||
          normalized.startsWith('file://')
            ? [normalized]
            : [`./${normalized}`, normalized];
        for (const spec of specifiersToTry) {
          for (const resolved of resolveLocalSpecifierPaths(
            baseDir,
            spec,
            scriptContext,
            scriptContext.getResolvers,
          )) {
            const resolvedReal = safeRealpath(resolved.path);
            if (isPathInsideNodeModules(resolvedReal)) {
              continue;
            }
            if (
              !resolved.allowOutsideWorkspace &&
              isBareModuleSpecifier(spec) &&
              !isPathWithinDir(resolvedReal, scriptContext.workspaceRootDir)
            ) {
              continue;
            }
            addCandidate(resolved.path, baseDir);
          }
        }
      }
    }
  }

  for (const { filePath, ownerDir } of candidates) {
    const realPath = safeRealpath(filePath);
    if (matchesToolConfigKey && realPath === targetRealPath) {
      return true;
    }
    if (!isExistingFile(filePath)) {
      continue;
    }
    const fileExt = path.extname(filePath).toLowerCase();
    const realExt = path.extname(realPath).toLowerCase();
    const isModuleFile =
      LOCAL_MODULE_EXTENSIONS.has(fileExt) || LOCAL_MODULE_EXTENSIONS.has(realExt);
    const isOxlintJson = !isModuleFile && toolKind === 'oxlint' && configKey === 'lint';
    if (!isModuleFile && !isOxlintJson) {
      continue;
    }
    if (isModuleFile && !scriptContext) {
      continue;
    }
    const cacheKey = `${realPath}\0${safeRealpath(ownerDir)}\0${toolKind}`;
    if (scriptContext) {
      const cached = scriptContext.selectedConfigCache.get(cacheKey);
      if (cached !== undefined) {
        if (cached) {
          return true;
        }
        continue;
      }
      if (scriptContext.activeSelectedConfigs.has(cacheKey)) {
        continue;
      }
      scriptContext.activeSelectedConfigs.add(cacheKey);
    }
    let matched = false;
    try {
      if (isModuleFile && scriptContext) {
        try {
          const source = fs.readFileSync(filePath, 'utf8');
          const parsePath = LOCAL_MODULE_EXTENSIONS.has(fileExt) ? filePath : realPath;
          matched = viteConfigReferencesJsonFile(
            parsePath,
            source,
            ownerDir,
            configKey,
            targetRealPath,
            targetBasename,
            scriptContext,
            scriptContext.getResolvers,
          );
        } catch {
          matched = false;
        }
      } else if (isOxlintJson) {
        matched = oxlintJsonConfigReferencesTarget(filePath, targetRealPath, new Set(), 0);
      }
    } finally {
      scriptContext?.activeSelectedConfigs.delete(cacheKey);
    }
    if (scriptContext && (matched || scriptContext.activeSelectedConfigs.size === 0)) {
      scriptContext.selectedConfigCache.set(cacheKey, matched);
    }
    if (matched) {
      return true;
    }
  }
  return false;
}

function segmentReferencesOxcConfig(
  rawValues: ReadonlyArray<string>,
  currentCwd: string | undefined,
  configKey: 'lint' | 'fmt',
  targetRealPath: string,
  targetBasename: string,
  depth: number,
  scriptContext?: WorkspaceScriptContext,
): boolean {
  let index = 0;
  while (index < rawValues.length && SHELL_PREFIX_KEYWORDS.has(rawValues[index])) {
    index++;
  }
  const values = index > 0 ? rawValues.slice(index) : rawValues;
  if (values.length === 0) {
    return false;
  }

  let start = skipEnvironment(values, 0);
  if (start >= values.length) {
    return false;
  }

  const scriptInvocationResult = tryEvaluatePackageScriptInvocation(
    values,
    start,
    currentCwd,
    configKey,
    targetRealPath,
    targetBasename,
    depth,
    scriptContext,
  );
  if (scriptInvocationResult === 'matched') {
    return true;
  }
  if (scriptInvocationResult === 'ran-false') {
    return false;
  }

  ({ start, cwd: currentCwd } = skipCommandRunners(values, start, currentCwd, scriptContext));
  if (start >= values.length) {
    return false;
  }

  if (values[start] === 'cross-env-shell') {
    const remaining = values.slice(skipEnvironment(values, start + 1));
    return (
      remaining.some((cmd) =>
        scriptReferencesOxcConfig(
          cmd,
          currentCwd,
          configKey,
          targetRealPath,
          targetBasename,
          depth + 1,
          scriptContext,
        ),
      ) ||
      (remaining.length > 1 &&
        scriptReferencesOxcConfig(
          remaining.join(' '),
          currentCwd,
          configKey,
          targetRealPath,
          targetBasename,
          depth + 1,
          scriptContext,
        ))
    );
  }

  const oxcCommand = readOxcCommand(values, { start, cwd: currentCwd });
  if (oxcCommand) {
    return extractConfigPaths(values.slice(oxcCommand.index)).some((configArg) =>
      selectedConfigArgReferencesTarget(
        configArg,
        oxcCommand.cwd,
        oxcCommand.tool,
        configKey,
        targetRealPath,
        targetBasename,
        scriptContext,
      ),
    );
  }

  const executable = values[start];
  const baseName = commandBaseName(executable);

  if (baseName === 'sh' || baseName === 'bash' || baseName === 'zsh') {
    for (let i = start + 1; i < values.length; i++) {
      if (values[i] === '--') {
        break;
      }
      if (isShellCommandFlag(values[i]) && i + 1 < values.length) {
        return scriptReferencesOxcConfig(
          values[i + 1],
          currentCwd,
          configKey,
          targetRealPath,
          targetBasename,
          depth + 1,
          scriptContext,
        );
      }
    }
    return false;
  }
  if (baseName === 'concurrently') {
    for (let i = start + 1; i < values.length; i++) {
      if (
        scriptReferencesOxcConfig(
          values[i],
          currentCwd,
          configKey,
          targetRealPath,
          targetBasename,
          depth + 1,
          scriptContext,
        )
      ) {
        return true;
      }
    }
    return false;
  }
  if (baseName === 'nodemon') {
    for (let i = start + 1; i < values.length; i++) {
      const arg = values[i];
      if ((arg === '-x' || arg === '--exec') && i + 1 < values.length) {
        if (
          scriptReferencesOxcConfig(
            values[i + 1],
            currentCwd,
            configKey,
            targetRealPath,
            targetBasename,
            depth + 1,
            scriptContext,
          )
        ) {
          return true;
        }
        i++;
      } else if (arg.startsWith('--exec=')) {
        if (
          scriptReferencesOxcConfig(
            arg.slice('--exec='.length),
            currentCwd,
            configKey,
            targetRealPath,
            targetBasename,
            depth + 1,
            scriptContext,
          )
        ) {
          return true;
        }
      }
    }
    return false;
  }

  const subArgs = values.slice(start + 1);
  if (matchesCommandName(executable, 'vite') || matchesCommandName(executable, 'tsdown')) {
    return extractConfigPaths(subArgs).some((configArg) =>
      selectedConfigArgReferencesTarget(
        configArg,
        currentCwd,
        'module',
        configKey,
        targetRealPath,
        targetBasename,
        scriptContext,
      ),
    );
  }
  if (matchesCommandName(executable, 'vitest')) {
    const testCwd = applyTestRootOption(subArgs, currentCwd);
    return extractConfigPaths(subArgs).some((configArg) =>
      selectedConfigArgReferencesTarget(
        configArg,
        testCwd,
        'module',
        configKey,
        targetRealPath,
        targetBasename,
        scriptContext,
      ),
    );
  }

  if (matchesCommandName(executable, 'vpr')) {
    return evaluateVpRunInvocation(
      subArgs,
      currentCwd,
      configKey,
      targetRealPath,
      targetBasename,
      depth,
      scriptContext,
    );
  }

  if (matchesCommandName(executable, 'vp')) {
    const { start: argIndex, cwd: effectiveCwd } = skipVpOptions(values, start + 1, currentCwd);
    const subcommand = values[argIndex];
    const vpSubArgs = values.slice(argIndex + 1);
    if (
      subcommand === 'build' ||
      subcommand === 'dev' ||
      subcommand === 'preview' ||
      subcommand === 'pack'
    ) {
      return extractConfigPaths(vpSubArgs).some((configArg) =>
        selectedConfigArgReferencesTarget(
          configArg,
          effectiveCwd,
          'module',
          configKey,
          targetRealPath,
          targetBasename,
          scriptContext,
        ),
      );
    }
    if (subcommand === 'test') {
      const testCwd = applyTestRootOption(vpSubArgs, effectiveCwd);
      return extractConfigPaths(vpSubArgs).some((configArg) =>
        selectedConfigArgReferencesTarget(
          configArg,
          testCwd,
          'module',
          configKey,
          targetRealPath,
          targetBasename,
          scriptContext,
        ),
      );
    }
    if (subcommand === 'run') {
      return evaluateVpRunInvocation(
        vpSubArgs,
        effectiveCwd,
        configKey,
        targetRealPath,
        targetBasename,
        depth,
        scriptContext,
      );
    }
  }

  return false;
}

function scriptReferencesOxcConfig(
  script: string,
  cwd: string | undefined,
  configKey: 'lint' | 'fmt',
  targetRealPath: string,
  targetBasename: string,
  depth = 0,
  scriptContext?: WorkspaceScriptContext,
  extraArgs: ReadonlyArray<string> = [],
): boolean {
  if (
    depth > MAX_SCRIPT_RECURSION_DEPTH ||
    !scriptMightReferenceOxcConfig(script, targetBasename, extraArgs)
  ) {
    return false;
  }
  const commands = readScriptCommands(script, cwd);
  return commands.some(({ values, cwd: commandCwd }, index) =>
    segmentReferencesOxcConfig(
      index === commands.length - 1 ? [...values, ...extraArgs] : values,
      commandCwd,
      configKey,
      targetRealPath,
      targetBasename,
      depth,
      scriptContext,
    ),
  );
}

function collectRecordCommandStrings(record: JsonObject | YamlMapping): Array<string> {
  const commands: Array<string> = [];
  for (const value of Object.values(record)) {
    if (typeof value === 'string') {
      commands.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') {
          commands.push(item);
        }
      }
    }
  }
  return commands;
}

function collectPackageCommandStrings(pkg: JsonObject): Array<string> {
  const commands: Array<string> = [];
  if (isObjectValue(pkg.scripts)) {
    for (const value of Object.values(pkg.scripts)) {
      if (typeof value === 'string') {
        commands.push(value);
      }
    }
  }
  if (isObjectValue(pkg['lint-staged'])) {
    commands.push(...collectRecordCommandStrings(pkg['lint-staged']));
  }
  return commands;
}

function getStaticCommandValue(
  node: JsonValue | undefined,
  stringBindings: ReadonlyMap<string, string>,
): string | undefined {
  const direct = getStaticStringValue(node, stringBindings);
  if (direct !== undefined) {
    return direct;
  }
  const unwrapped = unwrapStaticExpression(node);
  if (
    !isObjectValue(unwrapped) ||
    unwrapped.type !== 'ArrayExpression' ||
    !Array.isArray(unwrapped.elements)
  ) {
    return undefined;
  }
  const parts: Array<string> = [];
  for (const element of unwrapped.elements) {
    const value = getStaticStringValue(element, stringBindings);
    if (value === undefined) {
      return undefined;
    }
    parts.push(value);
  }
  return parts.length > 0 ? parts.join(' && ') : undefined;
}

function findObjectExpressionPropValue(obj: JsonObject, key: string): JsonValue | undefined {
  if (!Array.isArray(obj.properties)) {
    return undefined;
  }
  for (const prop of obj.properties) {
    if (isObjectValue(prop) && prop.type === 'Property' && getStaticPropertyKeyName(prop) === key) {
      return prop.value;
    }
  }
  return undefined;
}

function extractViteConfigTasks(
  viteConfigPath: string,
  dir: string,
): Map<string, WorkspaceTaskInfo> {
  const tasks = new Map<string, WorkspaceTaskInfo>();
  let source: string;
  try {
    source = fs.readFileSync(viteConfigPath, 'utf8');
  } catch {
    return tasks;
  }
  if (!source.includes('tasks')) {
    return tasks;
  }
  let astNode: JsonValue | undefined;
  try {
    const analysis = parseJsonValue(analyzeMigrationSource(viteConfigPath, source));
    astNode =
      isObjectValue(analysis) && isObjectValue(analysis.ast) ? analysis.ast.node : undefined;
  } catch {
    return tasks;
  }
  const stringBindings = collectStaticStringBindings(astNode);
  const objectBindings = new Map<string, JsonObject>();
  const duplicateObjects = new Set<string>();
  const collectObjectBindings = (node: JsonValue | undefined): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        collectObjectBindings(item);
      }
      return;
    }
    if (!isObjectValue(node)) {
      return;
    }
    if (
      node.type === 'VariableDeclarator' &&
      isObjectValue(node.id) &&
      node.id.type === 'Identifier' &&
      typeof node.id.name === 'string'
    ) {
      const name = node.id.name;
      const init = unwrapStaticExpression(node.init);
      if (isObjectValue(init) && init.type === 'ObjectExpression') {
        if (objectBindings.has(name) || duplicateObjects.has(name)) {
          objectBindings.delete(name);
          duplicateObjects.add(name);
        } else {
          objectBindings.set(name, init);
        }
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'raw') {
        continue;
      }
      collectObjectBindings(value);
    }
  };
  collectObjectBindings(astNode);

  const resolveObjectExpr = (node: JsonValue | undefined): JsonObject | undefined => {
    const unwrapped = unwrapStaticExpression(node);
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
      const runObj = resolveObjectExpr(findObjectExpressionPropValue(node, 'run'));
      const tasksObj = runObj
        ? resolveObjectExpr(findObjectExpressionPropValue(runObj, 'tasks'))
        : undefined;
      if (tasksObj && Array.isArray(tasksObj.properties)) {
        for (const prop of tasksObj.properties) {
          if (!isObjectValue(prop) || prop.type !== 'Property') {
            continue;
          }
          const taskName = getStaticPropertyKeyName(prop);
          if (!taskName) {
            continue;
          }
          const directCommand = getStaticCommandValue(prop.value, stringBindings);
          if (directCommand !== undefined) {
            tasks.set(taskName, { command: directCommand });
            continue;
          }
          const taskObj = resolveObjectExpr(prop.value);
          if (!taskObj) {
            continue;
          }
          const command = getStaticCommandValue(
            findObjectExpressionPropValue(taskObj, 'command'),
            stringBindings,
          );
          if (command === undefined) {
            continue;
          }
          const cwdStr = getStaticStringValue(
            findObjectExpressionPropValue(taskObj, 'cwd'),
            stringBindings,
          );
          const cwd =
            cwdStr !== undefined ? path.resolve(dir, cwdStr.replaceAll('\\', '/')) : undefined;
          tasks.set(taskName, cwd !== undefined ? { command, cwd } : { command });
        }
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
  return tasks;
}

function buildWorkspaceScriptContext(
  workspaceDirs: ReadonlyArray<string>,
  workspaceRootDir: string,
  getResolvers: () => SpecifierResolvers,
  context?: ExistingOxcConfigReferenceContext,
): WorkspaceScriptContext {
  const scriptsByDir = new Map<string, Record<string, string>>();
  const dirByPackageName = new Map<string, Array<string>>();
  const tasksByDir = new Map<string, Map<string, WorkspaceTaskInfo>>();
  const packageJsonByDir = new Map<string, JsonObject>();
  const missingPackageJsonDirs = new Set<string>();
  const registerPackageDir = (name: string, realDir: string): void => {
    const existing = dirByPackageName.get(name);
    if (!existing) {
      dirByPackageName.set(name, [realDir]);
    } else if (!existing.includes(realDir)) {
      existing.push(realDir);
    }
  };

  for (const pkg of context?.packages ?? []) {
    if (pkg.name) {
      registerPackageDir(pkg.name, safeRealpath(path.join(workspaceRootDir, pkg.path)));
    }
  }

  for (const dir of workspaceDirs) {
    const realDir = safeRealpath(dir);
    const pkg = readPackageJsonIfExists(path.join(dir, 'package.json')) as JsonObject | undefined;
    if (pkg) {
      packageJsonByDir.set(realDir, pkg);
      if (typeof pkg.name === 'string' && pkg.name.length > 0) {
        registerPackageDir(pkg.name, realDir);
      }
      if (isObjectValue(pkg.scripts)) {
        const scripts: Record<string, string> = {};
        for (const [name, value] of Object.entries(pkg.scripts)) {
          if (typeof value === 'string') {
            scripts[name] = value;
          }
        }
        scriptsByDir.set(realDir, scripts);
      }
    } else {
      missingPackageJsonDirs.add(realDir);
    }
    for (const filename of VITE_CONFIG_FILES) {
      const configPath = path.join(dir, filename);
      if (!fs.existsSync(configPath)) {
        continue;
      }
      const extracted = extractViteConfigTasks(configPath, dir);
      if (extracted.size > 0) {
        const existing = tasksByDir.get(realDir);
        if (existing) {
          for (const [name, info] of extracted) {
            if (!existing.has(name)) {
              existing.set(name, info);
            }
          }
        } else {
          tasksByDir.set(realDir, extracted);
        }
      }
      break;
    }
  }

  return {
    workspaceRootDir,
    scriptsByDir,
    dirByPackageName,
    tasksByDir,
    getResolvers,
    packageJsonByDir,
    missingPackageJsonDirs,
    selectedConfigCache: new Map<string, boolean>(),
    activeSelectedConfigs: new Set<string>(),
  };
}

function findReferencingViteConfig(
  fullViteConfigPath: string | undefined,
  workspaceDirs: ReadonlyArray<string>,
  configKey: 'lint' | 'fmt',
  targetRealPath: string,
  targetBasename: string,
  scriptContext: WorkspaceScriptContext,
  getResolvers: () => SpecifierResolvers,
): string | undefined {
  const checked = new Set<string>();
  const checkFile = (configPath: string): boolean => {
    const realPath = safeRealpath(configPath);
    if (checked.has(realPath) || !fs.existsSync(configPath)) {
      return false;
    }
    checked.add(realPath);
    try {
      const source = fs.readFileSync(configPath, 'utf8');
      return viteConfigReferencesJsonFile(
        configPath,
        source,
        path.dirname(configPath),
        configKey,
        targetRealPath,
        targetBasename,
        scriptContext,
        getResolvers,
      );
    } catch {
      return false;
    }
  };

  if (fullViteConfigPath && checkFile(fullViteConfigPath)) {
    return fullViteConfigPath;
  }
  for (const dir of workspaceDirs) {
    for (const filename of VITE_CONFIG_FILES) {
      const configPath = path.join(dir, filename);
      if (checkFile(configPath)) {
        return configPath;
      }
    }
  }
  return undefined;
}

function findReferencingPackageJson(
  workspaceDirs: ReadonlyArray<string>,
  configKey: 'lint' | 'fmt',
  targetRealPath: string,
  targetBasename: string,
  scriptContext: WorkspaceScriptContext,
): string | undefined {
  for (const dir of workspaceDirs) {
    const packageJsonPath = path.join(dir, 'package.json');
    const pkg = readPackageJsonIfExists(packageJsonPath) as JsonObject | undefined;
    if (!pkg) {
      continue;
    }
    for (const command of collectPackageCommandStrings(pkg)) {
      if (
        scriptReferencesOxcConfig(
          command,
          dir,
          configKey,
          targetRealPath,
          targetBasename,
          0,
          scriptContext,
        )
      ) {
        return packageJsonPath;
      }
    }
  }
  return undefined;
}

function findReferencingLintStagedConfig(
  workspaceDirs: ReadonlyArray<string>,
  configKey: 'lint' | 'fmt',
  targetRealPath: string,
  targetBasename: string,
  scriptContext: WorkspaceScriptContext,
  getResolvers: () => SpecifierResolvers,
): string | undefined {
  for (const dir of workspaceDirs) {
    for (const filename of LINT_STAGED_ALL_CONFIG_FILES) {
      const configPath = path.join(dir, filename);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(configPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) {
        continue;
      }
      if (filename === '.lintstagedrc.json') {
        try {
          const config = readJsonFile(configPath);
          for (const command of collectRecordCommandStrings(config)) {
            if (
              scriptReferencesOxcConfig(
                command,
                dir,
                configKey,
                targetRealPath,
                targetBasename,
                0,
                scriptContext,
              )
            ) {
              return configPath;
            }
          }
        } catch {
          // Ignore malformed standalone lint-staged JSON configs.
        }
        continue;
      }
      if (filename === '.lintstagedrc') {
        try {
          const config = isJsonFile(configPath)
            ? readJsonFile(configPath)
            : readYamlFile(configPath);
          if (config) {
            for (const command of collectRecordCommandStrings(config)) {
              if (
                scriptReferencesOxcConfig(
                  command,
                  dir,
                  configKey,
                  targetRealPath,
                  targetBasename,
                  0,
                  scriptContext,
                )
              ) {
                return configPath;
              }
            }
          }
        } catch {
          // Ignore unreadable or non-mapping `.lintstagedrc` files.
        }
        continue;
      }
      if (filename === '.lintstagedrc.yaml' || filename === '.lintstagedrc.yml') {
        try {
          const config = readYamlFile(configPath);
          if (config) {
            for (const command of collectRecordCommandStrings(config)) {
              if (
                scriptReferencesOxcConfig(
                  command,
                  dir,
                  configKey,
                  targetRealPath,
                  targetBasename,
                  0,
                  scriptContext,
                )
              ) {
                return configPath;
              }
            }
          }
        } catch {
          // Ignore malformed YAML lint-staged configs.
        }
        continue;
      }
      try {
        const source = fs.readFileSync(configPath, 'utf8');
        if (
          viteConfigReferencesJsonFile(
            configPath,
            source,
            dir,
            configKey,
            targetRealPath,
            targetBasename,
            scriptContext,
            getResolvers,
          )
        ) {
          return configPath;
        }
      } catch {
        // Ignore unreadable JS/TS lint-staged configs.
      }
    }
  }
  return undefined;
}

function findReferencingHookFile(
  workspaceDirs: ReadonlyArray<string>,
  configKey: 'lint' | 'fmt',
  targetRealPath: string,
  targetBasename: string,
  scriptContext: WorkspaceScriptContext,
): string | undefined {
  for (const dir of workspaceDirs) {
    for (const hooksDirName of HOOK_DIRS) {
      const hooksDir = path.join(dir, hooksDirName);
      let entries: Array<string>;
      try {
        entries = fs.readdirSync(hooksDir).toSorted();
      } catch {
        continue;
      }
      for (const entryName of entries) {
        if (entryName === 'husky.sh') {
          continue;
        }
        const hookPath = path.join(hooksDir, entryName);
        let stat: fs.Stats;
        try {
          stat = fs.statSync(hookPath);
        } catch {
          continue;
        }
        if (!stat.isFile()) {
          continue;
        }
        let content: string;
        try {
          content = fs.readFileSync(hookPath, 'utf8');
        } catch {
          continue;
        }
        if (!scriptMightReferenceOxcConfig(content, targetBasename)) {
          continue;
        }
        if (
          scriptReferencesOxcConfig(
            content,
            dir,
            configKey,
            targetRealPath,
            targetBasename,
            0,
            scriptContext,
          )
        ) {
          return hookPath;
        }
      }
    }
  }
  return undefined;
}

export type ExistingOxcConfigPreserveReason = 'referenced' | 'migrated' | 'existing-config';

type ExistingOxcConfigReference =
  | { kind: 'vite-config'; filePath: string }
  | { kind: 'script'; filePath: string }
  | { kind: 'lint-staged'; filePath: string }
  | { kind: 'hook'; filePath: string };

type ExistingOxcConfigPreserveDetails =
  | {
      reason: 'referenced';
      reference: ExistingOxcConfigReference;
    }
  | { reason: 'migrated' }
  | { reason: 'existing-config' };

function hasMigratedOxlintMarker(
  viteConfigSource: string,
  fullJsonConfigPath: string,
  projectPath: string,
): boolean {
  try {
    const file = resolveOxlintConfigExtends(fullJsonConfigPath);
    const marker = oxlintMigrationMarker(fullJsonConfigPath, file, projectPath);
    return viteConfigSource.split('\n').some((line) => line.trim() === marker);
  } catch {
    return false;
  }
}

function tryReadInjectedDefaults(
  viteConfigPath: string,
  configKey: 'lint' | 'fmt',
): { ignorePatterns: Array<string> } | undefined {
  try {
    return readInjectedDefaults(viteConfigPath, configKey);
  } catch {
    return undefined;
  }
}

function withoutSchema(config: ObjectExpression): ObjectExpression {
  return {
    ...config,
    properties: config.properties.filter(
      (property) => property.type !== 'Property' || propertyName(property.key) !== '$schema',
    ),
  };
}

/**
 * Whether each `fmt` block has exactly the settings of the Oxfmt JSON config. An earlier run can have
 * merged the file and kept it for a CI workflow or an editor. A config function has one block for each
 * `return`. A block can have more generated files in its ignores than the file, because the merge keeps
 * those of the default block, and Vite+ also adds them later.
 */
function hasMergedOxfmtConfig(viteConfigPath: string, jsonConfigPath: string): boolean {
  try {
    const json = fs.readFileSync(jsonConfigPath, 'utf8');
    const existing = existingConfigValues(viteConfigPath, 'fmt');
    return !!existing?.values.every(({ text }) => {
      const block = parseConfigObject(`(${text}\n)`);
      if (!block) {
        return false;
      }
      const patterns = objectProperty(block, 'ignorePatterns')?.value;
      const elements = patterns?.type === 'ArrayExpression' ? patterns.elements : [];
      const generated = new Set(
        elements
          .filter(isString)
          .map(({ value }) => value)
          .filter((file) => isDefaultIgnore(file, 'fmt', path.dirname(viteConfigPath))),
      );
      // The merge into a default block adds some paths that a later edit does not add.
      return [true, false].some((replacesDefaults) => {
        const text = withRouteTreeIgnores(json, [...generated], { replacesDefaults }) ?? json;
        const config = parseConfigObject(`(${text}\n)`);
        return !!config && sameStaticValue(withoutSchema(block), withoutSchema(config));
      });
    });
  } catch {
    return false;
  }
}

function inspectExistingOxcConfigPreserve(
  projectPath: string,
  fullViteConfigPath: string | undefined,
  jsonConfig: string,
  configKey: 'lint' | 'fmt',
  context?: ExistingOxcConfigReferenceContext,
): ExistingOxcConfigPreserveDetails | undefined {
  // Check live imports, require(), `new URL()`, workspace Vite configs,
  // package scripts, lint-staged configs, and git hooks passing `-c`/`--config`
  // before `hasConfigBlock` so standalone configs are never deleted while still
  // actively referenced.
  const fullJsonConfigPath = path.join(projectPath, jsonConfig);
  const targetRealPath = safeRealpath(fullJsonConfigPath);
  const targetBasename = path.basename(fullJsonConfigPath);
  const workspaceDirs = collectWorkspaceDirs(projectPath, context);
  const workspaceRootDir = safeRealpath(context?.workspaceRoot ?? projectPath);
  const baseResolverOptions = {
    extensions: ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'],
    extensionAlias: {
      '.js': ['.ts', '.js'],
      '.mjs': ['.mts', '.mjs'],
      '.cjs': ['.cts', '.cjs'],
    },
    nodePath: false,
  };
  let resolvers: SpecifierResolvers | undefined;
  const getResolvers = (): SpecifierResolvers => {
    if (!resolvers) {
      const importResolver = new ResolverFactory({
        ...baseResolverOptions,
        conditionNames: ['node', 'import', 'module-sync', 'default'],
      });
      let requireResolver: ResolverFactory | undefined;
      let moduleResolver: ResolverFactory | undefined;
      resolvers = {
        importResolver,
        getRequireResolver: () => {
          requireResolver ??= importResolver.cloneWithOptions({
            ...baseResolverOptions,
            conditionNames: ['node', 'require', 'module-sync', 'default'],
          });
          return requireResolver;
        },
        getModuleResolver: () => {
          moduleResolver ??= importResolver.cloneWithOptions({
            ...baseResolverOptions,
            conditionNames: ['node', 'import', 'module', 'module-sync', 'default'],
            mainFields: ['module', 'main'],
          });
          return moduleResolver;
        },
      };
    }
    return resolvers;
  };
  const scriptContext = buildWorkspaceScriptContext(
    workspaceDirs,
    workspaceRootDir,
    getResolvers,
    context,
  );
  const referencingViteConfig = findReferencingViteConfig(
    fullViteConfigPath,
    workspaceDirs,
    configKey,
    targetRealPath,
    targetBasename,
    scriptContext,
    getResolvers,
  );
  if (referencingViteConfig) {
    return {
      reason: 'referenced',
      reference: { kind: 'vite-config', filePath: referencingViteConfig },
    };
  }
  const referencingPackageJson = findReferencingPackageJson(
    workspaceDirs,
    configKey,
    targetRealPath,
    targetBasename,
    scriptContext,
  );
  if (referencingPackageJson) {
    return {
      reason: 'referenced',
      reference: { kind: 'script', filePath: referencingPackageJson },
    };
  }
  const referencingLintStaged = findReferencingLintStagedConfig(
    workspaceDirs,
    configKey,
    targetRealPath,
    targetBasename,
    scriptContext,
    getResolvers,
  );
  if (referencingLintStaged) {
    return {
      reason: 'referenced',
      reference: { kind: 'lint-staged', filePath: referencingLintStaged },
    };
  }
  const referencingHook = findReferencingHookFile(
    workspaceDirs,
    configKey,
    targetRealPath,
    targetBasename,
    scriptContext,
  );
  if (referencingHook) {
    return {
      reason: 'referenced',
      reference: { kind: 'hook', filePath: referencingHook },
    };
  }
  if (!fullViteConfigPath || !hasConfigBlock(fullViteConfigPath, configKey)) {
    return undefined;
  }
  const viteConfigSource = fs.readFileSync(fullViteConfigPath, 'utf8');
  const isMigrated =
    configKey === 'lint'
      ? hasMigratedOxlintMarker(viteConfigSource, fullJsonConfigPath, projectPath)
      : hasMergedOxfmtConfig(fullViteConfigPath, fullJsonConfigPath);
  if (isMigrated) {
    return { reason: 'migrated' };
  }
  // A new config replaces the default block. The merged settings of a kept config can look the same,
  // but another merge would apply later edits of that config without a question.
  if (
    !hasMergedConfigMarker(viteConfigSource, fullJsonConfigPath, projectPath) &&
    tryReadInjectedDefaults(fullViteConfigPath, configKey)
  ) {
    return undefined;
  }
  return { reason: 'existing-config' };
}

export function getExistingOxcConfigPreserveReason(
  projectPath: string,
  fullViteConfigPath: string | undefined,
  jsonConfig: string,
  configKey: 'lint' | 'fmt',
  context?: ExistingOxcConfigReferenceContext,
): ExistingOxcConfigPreserveReason | undefined {
  return inspectExistingOxcConfigPreserve(
    projectPath,
    fullViteConfigPath,
    jsonConfig,
    configKey,
    context,
  )?.reason;
}

function shouldPreserveExistingOxcConfig(
  projectPath: string,
  fullViteConfigPath: string | undefined,
  viteConfig: string | undefined,
  fullJsonConfigPath: string,
  jsonConfig: string,
  configKey: 'lint' | 'fmt',
  silent: boolean,
  report?: MigrationReport,
  context?: ExistingOxcConfigReferenceContext,
): boolean {
  const details = inspectExistingOxcConfigPreserve(
    projectPath,
    fullViteConfigPath,
    jsonConfig,
    configKey,
    context,
  );
  if (!details) {
    return false;
  }
  if (details.reason === 'referenced') {
    if (!silent) {
      if (details.reference.kind === 'vite-config') {
        const refDisplay =
          fullViteConfigPath &&
          viteConfig &&
          safeRealpath(details.reference.filePath) === safeRealpath(fullViteConfigPath)
            ? viteConfig
            : displayRelative(details.reference.filePath, projectPath);
        promptLog.info(
          `Preserved ${displayRelative(fullJsonConfigPath)} because ${refDisplay} references it`,
        );
      } else if (details.reference.kind === 'script') {
        promptLog.info(
          `Preserved ${displayRelative(fullJsonConfigPath)} because scripts in ${displayRelative(details.reference.filePath, projectPath)} reference it`,
        );
      } else {
        promptLog.info(
          `Preserved ${displayRelative(fullJsonConfigPath)} because ${displayRelative(details.reference.filePath, projectPath)} references it`,
        );
      }
    }
    return true;
  }
  if (details.reason === 'migrated') {
    return true;
  }
  warnMigration(
    `Preserved ${displayRelative(fullJsonConfigPath)} because ${viteConfig ?? 'vite.config'} already has a ${configKey} config. Merge it manually.`,
    report,
  );
  return true;
}

/** Whether the `configKey` value is the default binding of one of `imports`, so it reads the whole file. */
function readsWholeImport(
  viteConfigPath: string,
  configKey: string,
  imports: ReadonlyArray<ImportDeclaration>,
): boolean {
  const bindings = imports.flatMap((declaration) =>
    declaration.specifiers.flatMap((specifier) =>
      specifier.type === 'ImportDefaultSpecifier' ? [specifier.local.name] : [],
    ),
  );
  if (bindings.length === 0) {
    return false;
  }
  const value = existingConfigValue(viteConfigPath, configKey);
  return value !== undefined && bindings.includes(value.text.trim());
}

function isAstNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'type' in value && 'start' in value;
}

function isConfigTypeWrapper(node: Node): node is Extract<
  Node,
  {
    type:
      | 'TSAsExpression'
      | 'TSSatisfiesExpression'
      | 'TSNonNullExpression'
      | 'TSTypeAssertion'
      | 'ParenthesizedExpression';
  }
> {
  return (
    node.type === 'TSAsExpression' ||
    node.type === 'TSSatisfiesExpression' ||
    node.type === 'TSNonNullExpression' ||
    node.type === 'TSTypeAssertion' ||
    node.type === 'ParenthesizedExpression'
  );
}

function unwrapConfigExpression(node: Node): Node {
  let current = node;
  while (
    current.type === 'TSAsExpression' ||
    current.type === 'TSSatisfiesExpression' ||
    current.type === 'TSNonNullExpression' ||
    current.type === 'TSTypeAssertion' ||
    current.type === 'ParenthesizedExpression'
  ) {
    current = current.expression;
  }
  return current;
}

function isDefineConfigCallee(callee: Node): boolean {
  const current = unwrapConfigExpression(callee);
  if (current.type === 'Identifier') {
    return current.name === 'defineConfig';
  }
  if (current.type === 'MemberExpression' && !current.computed && !current.optional) {
    return propertyName(current.property) === 'defineConfig';
  }
  return false;
}

function unwrapSingleDefineConfigCall(node: Node): Node {
  const unwrapped = unwrapConfigExpression(node);
  if (
    unwrapped.type === 'CallExpression' &&
    !unwrapped.optional &&
    isDefineConfigCallee(unwrapped.callee) &&
    unwrapped.arguments.length === 1 &&
    unwrapped.arguments[0].type !== 'SpreadElement'
  ) {
    return unwrapConfigExpression(unwrapped.arguments[0]);
  }
  return unwrapped;
}

export function walkAstNodes(
  node: Node,
  parent: Node | undefined,
  visit: (node: Node, parent: Node | undefined) => void,
): void {
  visit(node, parent);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || key === 'loc') {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isAstNode(item)) {
          walkAstNodes(item, node, visit);
        }
      }
    } else if (isAstNode(value)) {
      walkAstNodes(value, node, visit);
    }
  }
}

/**
 * The values of the string and template literals in a JS or TS file, which can be commands.
 * Comments, imports, and property names do not count.
 */
export function readStringValues(file: string, source: string): Array<string> {
  const values: Array<string> = [];
  let program: Node;
  try {
    ({ program } = parseSource(file, source));
  } catch {
    return values;
  }
  walkAstNodes(program, undefined, (node, parent) => {
    if (node.type === 'TemplateLiteral') {
      values.push(node.quasis.map(({ value }) => value.cooked ?? value.raw).join('${}'));
    } else if (
      isString(node) &&
      !(parent && 'source' in parent && parent.source === node) &&
      !(parent?.type === 'Property' && parent.key === node)
    ) {
      values.push(node.value);
    }
  });
  return values;
}

function collectFunctionOwnReturnStatements(
  stmts: ReadonlyArray<Directive | Statement | ModuleDeclaration>,
  out: Array<{ argument: Node | null }>,
): void {
  const visitStatement = (
    stmt: Directive | Statement | ModuleDeclaration | null | undefined,
  ): void => {
    if (!stmt) {
      return;
    }
    switch (stmt.type) {
      case 'ReturnStatement':
        out.push({ argument: stmt.argument });
        return;
      case 'BlockStatement':
        collectFunctionOwnReturnStatements(stmt.body, out);
        return;
      case 'IfStatement':
        visitStatement(stmt.consequent);
        visitStatement(stmt.alternate);
        return;
      case 'SwitchStatement':
        for (const switchCase of stmt.cases) {
          collectFunctionOwnReturnStatements(switchCase.consequent, out);
        }
        return;
      case 'TryStatement':
        visitStatement(stmt.block);
        visitStatement(stmt.handler?.body);
        visitStatement(stmt.finalizer);
        return;
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
      case 'LabeledStatement':
      case 'WithStatement':
        visitStatement(stmt.body);
        return;
      default:
        // Never descend into nested functions, classes, or expressions.
        return;
    }
  };
  for (const stmt of stmts) {
    visitStatement(stmt);
  }
}

interface ControlFlowResult {
  fallsThrough: boolean;
  escapesUnlabeled: boolean;
  escapesLabeled: boolean;
}

function analyzeStatementControlFlow(
  stmt: Directive | Statement | ModuleDeclaration,
): ControlFlowResult {
  switch (stmt.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
      return { fallsThrough: false, escapesUnlabeled: false, escapesLabeled: false };
    case 'BreakStatement':
    case 'ContinueStatement':
      return {
        fallsThrough: false,
        escapesUnlabeled: stmt.label === null,
        escapesLabeled: stmt.label !== null,
      };
    case 'BlockStatement':
      return analyzeStatementListControlFlow(stmt.body);
    case 'IfStatement': {
      const consequent = analyzeStatementControlFlow(stmt.consequent);
      const alternate = stmt.alternate
        ? analyzeStatementControlFlow(stmt.alternate)
        : { fallsThrough: true, escapesUnlabeled: false, escapesLabeled: false };
      return {
        fallsThrough: consequent.fallsThrough || alternate.fallsThrough,
        escapesUnlabeled: consequent.escapesUnlabeled || alternate.escapesUnlabeled,
        escapesLabeled: consequent.escapesLabeled || alternate.escapesLabeled,
      };
    }
    case 'TryStatement': {
      const block = analyzeStatementControlFlow(stmt.block);
      const handler = stmt.handler
        ? analyzeStatementControlFlow(stmt.handler.body)
        : { fallsThrough: false, escapesUnlabeled: false, escapesLabeled: false };
      const finalizer = stmt.finalizer
        ? analyzeStatementControlFlow(stmt.finalizer)
        : { fallsThrough: true, escapesUnlabeled: false, escapesLabeled: false };
      if (!finalizer.fallsThrough && !finalizer.escapesUnlabeled && !finalizer.escapesLabeled) {
        return { fallsThrough: false, escapesUnlabeled: false, escapesLabeled: false };
      }
      return {
        fallsThrough: block.fallsThrough || handler.fallsThrough,
        escapesUnlabeled:
          block.escapesUnlabeled || handler.escapesUnlabeled || finalizer.escapesUnlabeled,
        escapesLabeled: block.escapesLabeled || handler.escapesLabeled || finalizer.escapesLabeled,
      };
    }
    case 'SwitchStatement': {
      const hasDefault = stmt.cases.some((switchCase) => switchCase.test === null);
      const caseResults = stmt.cases.map((switchCase) =>
        analyzeStatementListControlFlow(switchCase.consequent),
      );
      let escapesLabeled = false;
      let anyBreaksOut = false;
      for (const result of caseResults) {
        if (result.escapesLabeled) {
          escapesLabeled = true;
        }
        if (result.escapesUnlabeled) {
          anyBreaksOut = true;
        }
      }
      let tailFallsThrough = true;
      let anyCaseFallsOffEnd = false;
      for (let i = caseResults.length - 1; i >= 0; i--) {
        if (!caseResults[i].fallsThrough) {
          tailFallsThrough = false;
        } else if (tailFallsThrough) {
          anyCaseFallsOffEnd = true;
        }
      }
      return {
        fallsThrough: !hasDefault || anyBreaksOut || anyCaseFallsOffEnd,
        escapesUnlabeled: false,
        escapesLabeled,
      };
    }
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement':
    case 'WhileStatement':
    case 'DoWhileStatement': {
      const body = analyzeStatementControlFlow(stmt.body);
      return {
        fallsThrough: true,
        escapesUnlabeled: false,
        escapesLabeled: body.escapesLabeled,
      };
    }
    case 'LabeledStatement': {
      const body = analyzeStatementControlFlow(stmt.body);
      return {
        fallsThrough: true,
        escapesUnlabeled: body.escapesUnlabeled,
        escapesLabeled: body.escapesLabeled,
      };
    }
    case 'WithStatement':
      return analyzeStatementControlFlow(stmt.body);
    default:
      return { fallsThrough: true, escapesUnlabeled: false, escapesLabeled: false };
  }
}

function analyzeStatementListControlFlow(
  stmts: ReadonlyArray<Directive | Statement | ModuleDeclaration>,
): ControlFlowResult {
  let fallsThrough = true;
  let escapesUnlabeled = false;
  let escapesLabeled = false;
  for (const stmt of stmts) {
    if (!fallsThrough) {
      break;
    }
    const result = analyzeStatementControlFlow(stmt);
    escapesUnlabeled ||= result.escapesUnlabeled;
    escapesLabeled ||= result.escapesLabeled;
    fallsThrough = result.fallsThrough;
  }
  return { fallsThrough, escapesUnlabeled, escapesLabeled };
}

function exportedConfigGuaranteesPack(
  filePath: string,
  content: string,
  expectedIdentifier?: string,
): boolean {
  if (expectedIdentifier !== undefined && filePath.toLowerCase().endsWith('.cjs')) {
    return false;
  }
  let parsed: ReturnType<typeof parseSource>;
  try {
    parsed = parseSource(filePath, content);
  } catch {
    return false;
  }

  const bindingByDeclStart = new Map<
    number,
    { start: number; references: Array<number>; constant: boolean }
  >();
  const bindingDeclStartByRefOffset = new Map<number, number>();
  for (const binding of parsed.bindings) {
    bindingByDeclStart.set(binding.start, binding);
    for (const refStart of binding.references) {
      bindingDeclStartByRefOffset.set(refStart, binding.start);
    }
  }

  const isUnboundIdentifier = (node: Node, name: string): boolean =>
    node.type === 'Identifier' &&
    node.name === name &&
    !bindingDeclStartByRefOffset.has(node.start);

  const isCjsExportsTarget = (node: Node): boolean =>
    node.type === 'MemberExpression' &&
    !node.computed &&
    !node.optional &&
    ((isUnboundIdentifier(node.object, 'module') && propertyName(node.property) === 'exports') ||
      (isUnboundIdentifier(node.object, 'exports') && propertyName(node.property) === 'default'));

  const touchesCjsExports = (node: Node): boolean => {
    let current: Node = unwrapConfigExpression(node);
    while (current.type === 'MemberExpression') {
      if (
        !current.computed &&
        !current.optional &&
        isUnboundIdentifier(current.object, 'module') &&
        propertyName(current.property) === 'exports'
      ) {
        return true;
      }
      current = unwrapConfigExpression(current.object);
    }
    return isUnboundIdentifier(current, 'exports');
  };

  let expectedImportStart: number | undefined;
  if (expectedIdentifier !== undefined) {
    for (const stmt of parsed.program.body) {
      if (stmt.type !== 'ImportDeclaration' || stmt.importKind === 'type') {
        continue;
      }
      for (const spec of stmt.specifiers) {
        if (spec.type === 'ImportDefaultSpecifier' && spec.local.name === expectedIdentifier) {
          if (bindingByDeclStart.get(spec.local.start)?.constant === true) {
            expectedImportStart = spec.local.start;
          }
          break;
        }
      }
    }
    if (expectedImportStart === undefined) {
      return false;
    }
  }

  const parentByNode = new Map<Node, Node>();
  const constantDecls = new Map<number, Node>();
  const refIdentifiers: Array<{ node: Node; declStart: number }> = [];
  let totalExportsMutationCount = 0;

  walkAstNodes(parsed.program, undefined, (node, parent) => {
    if (parent) {
      parentByNode.set(node, parent);
    }
    if (
      node.type === 'VariableDeclarator' &&
      node.id.type === 'Identifier' &&
      node.init !== null &&
      bindingByDeclStart.get(node.id.start)?.constant === true
    ) {
      constantDecls.set(node.id.start, node.init);
    } else if (
      node.type === 'FunctionDeclaration' &&
      node.id !== null &&
      (parent === parsed.program || parent?.type === 'ExportNamedDeclaration') &&
      bindingByDeclStart.get(node.id.start)?.constant === true
    ) {
      constantDecls.set(node.id.start, node);
    } else if (node.type === 'Identifier') {
      const declStart = bindingDeclStartByRefOffset.get(node.start);
      if (declStart !== undefined) {
        refIdentifiers.push({ node, declStart });
      }
    } else if (node.type === 'AssignmentExpression' && touchesCjsExports(node.left)) {
      totalExportsMutationCount++;
    } else if (
      node.type === 'UnaryExpression' &&
      node.operator === 'delete' &&
      touchesCjsExports(node.argument)
    ) {
      totalExportsMutationCount++;
    } else if (
      node.type === 'CallExpression' &&
      node.arguments.length > 0 &&
      node.arguments[0].type !== 'SpreadElement' &&
      touchesCjsExports(node.arguments[0])
    ) {
      totalExportsMutationCount++;
    }
  });

  let esmExport: Node | undefined;
  let cjsExport: Node | undefined;
  let cjsExportCount = 0;

  for (const stmt of parsed.program.body) {
    if (stmt.type === 'ExportDefaultDeclaration') {
      esmExport = stmt.declaration;
    } else if (
      stmt.type === 'ExportNamedDeclaration' &&
      stmt.source === null &&
      stmt.exportKind !== 'type'
    ) {
      for (const spec of stmt.specifiers) {
        if (spec.exportKind !== 'type' && propertyName(spec.exported) === 'default') {
          esmExport = spec.local;
        }
      }
    } else if (
      expectedIdentifier === undefined &&
      stmt.type === 'ExpressionStatement' &&
      stmt.expression.type === 'AssignmentExpression' &&
      stmt.expression.operator === '=' &&
      isCjsExportsTarget(stmt.expression.left)
    ) {
      cjsExport = stmt.expression.right;
      cjsExportCount++;
    }
  }

  let rootExport: Node | undefined;
  const hasSingleCjsExport =
    expectedIdentifier === undefined &&
    esmExport === undefined &&
    cjsExport !== undefined &&
    cjsExportCount === 1 &&
    totalExportsMutationCount === 1;
  if (esmExport !== undefined) {
    rootExport = esmExport;
  } else if (hasSingleCjsExport) {
    rootExport = cjsExport;
  }
  if (rootExport === undefined) {
    return false;
  }

  const findEnclosingFunction = (returnStmt: Node): Node | undefined => {
    let current = parentByNode.get(returnStmt);
    while (current) {
      switch (current.type) {
        case 'ArrowFunctionExpression':
        case 'FunctionExpression':
        case 'FunctionDeclaration':
          return current;
        case 'BlockStatement':
        case 'IfStatement':
        case 'SwitchStatement':
        case 'SwitchCase':
        case 'TryStatement':
        case 'CatchClause':
        case 'ForStatement':
        case 'ForInStatement':
        case 'ForOfStatement':
        case 'WhileStatement':
        case 'DoWhileStatement':
        case 'LabeledStatement':
        case 'WithStatement':
          current = parentByNode.get(current);
          break;
        default:
          return undefined;
      }
    }
    return undefined;
  };

  const unsafeBindingDecls = new Set<number>();
  // Reverse alias/flow edges: if binding `target` becomes unsafe, every binding
  // flowing into `target` (e.g. `const alias = base; alias.pack = undefined;`)
  // also becomes unsafe.
  const reverseFlowDeps = new Map<number, Set<number>>();
  const addFlowDep = (sourceDeclStart: number, targetDeclStart: number): void => {
    let deps = reverseFlowDeps.get(targetDeclStart);
    if (!deps) {
      deps = new Set<number>();
      reverseFlowDeps.set(targetDeclStart, deps);
    }
    deps.add(sourceDeclStart);
  };

  const classifyReferenceFlow = (refNode: Node, declStart: number): boolean => {
    let child: Node = refNode;
    let parent = parentByNode.get(child);
    while (parent) {
      if (isConfigTypeWrapper(parent) && parent.expression === child) {
        child = parent;
        parent = parentByNode.get(child);
        continue;
      }
      if (
        parent.type === 'ConditionalExpression' &&
        (parent.consequent === child || parent.alternate === child)
      ) {
        child = parent;
        parent = parentByNode.get(child);
        continue;
      }
      if (
        parent.type === 'LogicalExpression' &&
        parent.operator === '&&' &&
        parent.right === child
      ) {
        child = parent;
        parent = parentByNode.get(child);
        continue;
      }
      if (
        parent.type === 'CallExpression' &&
        !parent.optional &&
        isDefineConfigCallee(parent.callee) &&
        parent.arguments.length === 1 &&
        parent.arguments[0] === child
      ) {
        child = parent;
        parent = parentByNode.get(child);
        continue;
      }
      if (parent.type === 'ArrowFunctionExpression' && parent.body === child) {
        child = parent;
        parent = parentByNode.get(child);
        continue;
      }
      if (parent.type === 'ReturnStatement' && parent.argument === child) {
        const enclosingFn = findEnclosingFunction(parent);
        if (!enclosingFn) {
          return false;
        }
        if (enclosingFn.type === 'FunctionDeclaration') {
          const fnParent = parentByNode.get(enclosingFn);
          if (
            fnParent?.type === 'ExportDefaultDeclaration' &&
            fnParent.declaration === enclosingFn
          ) {
            return (
              enclosingFn.id === null ||
              (bindingByDeclStart.get(enclosingFn.id.start)?.references.length ?? 0) === 0
            );
          }
          if (
            fnParent === parsed.program &&
            enclosingFn.id !== null &&
            constantDecls.has(enclosingFn.id.start)
          ) {
            addFlowDep(declStart, enclosingFn.id.start);
            return true;
          }
          return false;
        }
        if (
          enclosingFn.type === 'FunctionExpression' &&
          enclosingFn.id !== null &&
          (bindingByDeclStart.get(enclosingFn.id.start)?.references.length ?? 0) > 0
        ) {
          return false;
        }
        child = enclosingFn;
        parent = parentByNode.get(child);
        continue;
      }
      if (parent.type === 'SpreadElement' && parent.argument === child) {
        return parentByNode.get(parent)?.type === 'ObjectExpression';
      }
      if (parent.type === 'ExportDefaultDeclaration' && parent.declaration === child) {
        return true;
      }
      if (
        parent.type === 'ExportSpecifier' &&
        parent.local === child &&
        propertyName(parent.exported) === 'default'
      ) {
        const exportDecl = parentByNode.get(parent);
        return (
          exportDecl?.type === 'ExportNamedDeclaration' &&
          exportDecl.source === null &&
          exportDecl.exportKind !== 'type'
        );
      }
      if (
        hasSingleCjsExport &&
        parent.type === 'AssignmentExpression' &&
        parent.operator === '=' &&
        parent.right === child &&
        isCjsExportsTarget(parent.left)
      ) {
        const stmt = parentByNode.get(parent);
        return stmt?.type === 'ExpressionStatement' && parentByNode.get(stmt) === parsed.program;
      }
      if (
        parent.type === 'VariableDeclarator' &&
        parent.id.type === 'Identifier' &&
        parent.init === child &&
        constantDecls.has(parent.id.start)
      ) {
        const varDecl = parentByNode.get(parent);
        if (varDecl && parentByNode.get(varDecl)?.type === 'ExportNamedDeclaration') {
          return false;
        }
        addFlowDep(declStart, parent.id.start);
        return true;
      }
      return false;
    }
    return false;
  };

  for (const { node: refNode, declStart } of refIdentifiers) {
    if (!constantDecls.has(declStart)) {
      continue;
    }
    if (!classifyReferenceFlow(refNode, declStart)) {
      unsafeBindingDecls.add(declStart);
    }
  }

  const unsafeQueue = [...unsafeBindingDecls];
  for (let i = 0; i < unsafeQueue.length; i++) {
    const unsafeDecl = unsafeQueue[i];
    const sources = reverseFlowDeps.get(unsafeDecl);
    if (!sources) {
      continue;
    }
    for (const sourceDecl of sources) {
      if (!unsafeBindingDecls.has(sourceDecl)) {
        unsafeBindingDecls.add(sourceDecl);
        unsafeQueue.push(sourceDecl);
      }
    }
  }

  const resolveSafeConstantBinding = (
    ident: Node,
    visitedBindings: ReadonlySet<number>,
  ): { declStart: number; target: Node } | undefined => {
    if (ident.type !== 'Identifier') {
      return undefined;
    }
    const declStart = bindingDeclStartByRefOffset.get(ident.start);
    if (
      declStart === undefined ||
      visitedBindings.has(declStart) ||
      unsafeBindingDecls.has(declStart)
    ) {
      return undefined;
    }
    const target = constantDecls.get(declStart);
    return target ? { declStart, target } : undefined;
  };

  const spreadObjectOmitsPack = (node: Node, visitedBindings: ReadonlySet<number>): boolean => {
    const current = unwrapSingleDefineConfigCall(node);
    if (current.type === 'Identifier') {
      const resolved = resolveSafeConstantBinding(current, visitedBindings);
      if (!resolved) {
        return false;
      }
      const nextVisited = new Set(visitedBindings);
      nextVisited.add(resolved.declStart);
      return spreadObjectOmitsPack(resolved.target, nextVisited);
    }
    if (current.type === 'ConditionalExpression') {
      return (
        spreadObjectOmitsPack(current.consequent, visitedBindings) &&
        spreadObjectOmitsPack(current.alternate, visitedBindings)
      );
    }
    if (current.type === 'LogicalExpression' && current.operator === '&&') {
      return spreadObjectOmitsPack(current.right, visitedBindings);
    }
    if (current.type !== 'ObjectExpression') {
      return false;
    }
    for (const prop of current.properties) {
      if (prop.type === 'SpreadElement') {
        if (!spreadObjectOmitsPack(prop.argument, visitedBindings)) {
          return false;
        }
        continue;
      }
      if (prop.computed || propertyName(prop.key) === 'pack') {
        return false;
      }
    }
    return true;
  };

  const exprGuaranteesPack = (
    node: Node,
    insideFunction: boolean,
    visitedBindings: ReadonlySet<number>,
  ): boolean => {
    const current = unwrapSingleDefineConfigCall(node);
    if (current.type === 'ObjectExpression') {
      for (let i = current.properties.length - 1; i >= 0; i--) {
        const prop = current.properties[i];
        if (prop.type === 'SpreadElement') {
          if (!spreadObjectOmitsPack(prop.argument, visitedBindings)) {
            return false;
          }
          continue;
        }
        if (prop.computed) {
          return false;
        }
        if (propertyName(prop.key) === 'pack') {
          if (prop.kind !== 'init' || prop.method) {
            return false;
          }
          const value = unwrapConfigExpression(prop.value);
          if (expectedIdentifier !== undefined) {
            return (
              value.type === 'Identifier' &&
              value.name === expectedIdentifier &&
              bindingDeclStartByRefOffset.get(value.start) === expectedImportStart
            );
          }
          if (
            (value.type === 'Identifier' && value.name === 'undefined') ||
            (value.type === 'UnaryExpression' && value.operator === 'void')
          ) {
            return false;
          }
          return true;
        }
      }
      return false;
    }
    if (current.type === 'ConditionalExpression') {
      return (
        exprGuaranteesPack(current.consequent, insideFunction, visitedBindings) &&
        exprGuaranteesPack(current.alternate, insideFunction, visitedBindings)
      );
    }
    if (
      current.type === 'ArrowFunctionExpression' ||
      current.type === 'FunctionExpression' ||
      current.type === 'FunctionDeclaration'
    ) {
      if (insideFunction || current.generator || !current.body) {
        return false;
      }
      if (current.body.type !== 'BlockStatement') {
        return exprGuaranteesPack(current.body, true, visitedBindings);
      }
      const returns: Array<{ argument: Node | null }> = [];
      collectFunctionOwnReturnStatements(current.body.body, returns);
      if (returns.length === 0) {
        return false;
      }
      for (const ret of returns) {
        if (ret.argument === null || !exprGuaranteesPack(ret.argument, true, visitedBindings)) {
          return false;
        }
      }
      const flow = analyzeStatementListControlFlow(current.body.body);
      return !flow.fallsThrough && !flow.escapesUnlabeled && !flow.escapesLabeled;
    }
    if (current.type === 'Identifier') {
      const resolved = resolveSafeConstantBinding(current, visitedBindings);
      if (!resolved) {
        return false;
      }
      const nextVisited = new Set(visitedBindings);
      nextVisited.add(resolved.declStart);
      return exprGuaranteesPack(resolved.target, insideFunction, nextVisited);
    }
    return false;
  };

  return exprGuaranteesPack(rootExport, false, new Set());
}

// Named exports may be helpers shared by package configs. Files without ESM exports may use CommonJS.
export function hasOnlyNamedTsdownExports(filePath: string): boolean {
  if (filePath.endsWith('.json')) {
    return false;
  }
  try {
    const { program } = parseSource(filePath, fs.readFileSync(filePath, 'utf8'));
    const exportStatements = program.body.filter(
      (stmt) =>
        stmt.type === 'ExportDefaultDeclaration' ||
        stmt.type === 'ExportNamedDeclaration' ||
        stmt.type === 'ExportAllDeclaration',
    );
    return (
      exportStatements.length > 0 &&
      exportStatements.every((stmt) =>
        stmt.type === 'ExportNamedDeclaration'
          ? stmt.specifiers.every((spec) => propertyName(spec.exported) !== 'default')
          : stmt.type === 'ExportAllDeclaration' && propertyName(stmt.exported) !== 'default',
      )
    );
  } catch {
    return false;
  }
}

/**
 * Merge tsdown.config.* into vite.config.ts
 * - For JSON files: merge content directly into `pack` field and delete the JSON file
 * - For TS/JS files: import the config file
 *
 * A package that declares tsdown at runtime keeps running `tsdown`, which still reads
 * its standalone config.
 */
export function mergeTsdownConfigFile(
  projectPath: string,
  silent = false,
  report?: MigrationReport,
  options?: { preserveExisting?: boolean; deferJsonRemoval?: boolean },
): boolean {
  const configs = detectConfigs(projectPath);
  if (!configs.tsdownConfig || packageDeclaresRuntimeDependency(projectPath, 'tsdown')) {
    return false;
  }
  if (
    !options?.preserveExisting &&
    hasOnlyNamedTsdownExports(path.join(projectPath, configs.tsdownConfig))
  ) {
    return false;
  }
  const preserveExisting = options?.preserveExisting === true;
  const deferJsonRemoval = options?.deferJsonRemoval === true;
  const createdViteConfig = !configs.viteConfig;
  const viteConfig = ensureViteConfig(projectPath, configs, silent, report);

  const fullViteConfigPath = path.join(projectPath, viteConfig);
  const fullTsdownConfigPath = path.join(projectPath, configs.tsdownConfig);

  // For JSON files, merge content directly and delete the file unless deferred
  if (configs.tsdownConfig.endsWith('.json')) {
    const merged = mergeAndRemoveJsonConfig(
      projectPath,
      viteConfig,
      configs.tsdownConfig,
      'pack',
      silent,
      report,
      undefined,
      deferJsonRemoval,
      preserveExisting,
    );
    return merged || (createdViteConfig && !preserveExisting && !deferJsonRemoval);
  }

  // For TS/JS files, import the config file
  const tsdownRelativePath = `./${configs.tsdownConfig}`;
  // Do not prepend a second `pack` key when the config is already wired under
  // a different local import name. If a pack config exists but does not import
  // this tsdown config, leave both files untouched and keep the manual follow-up.
  if (hasConfigBlock(fullViteConfigPath, 'pack')) {
    const viteConfigContent = fs.readFileSync(fullViteConfigPath, 'utf8');
    const runtimeImportPath = tsdownRelativePath
      .replace(/\.mts$/, '.mjs')
      .replace(/\.cts$/, '.cjs')
      .replace(/\.ts$/, '.js');
    if (
      tryConfigImports(fullViteConfigPath, viteConfigContent, [
        tsdownRelativePath,
        runtimeImportPath,
      ]).length === 0
    ) {
      infoMigration(
        `Please manually merge ${displayRelative(fullTsdownConfigPath)} into ${displayRelative(fullViteConfigPath)}, see ${documentationUrl('/guide/migrate#tsdown')}`,
        report,
      );
    }
    return false;
  }

  const result = mergeTsdownConfig(fullViteConfigPath, tsdownRelativePath);
  const content = placeMergedBlock(fullViteConfigPath, result.content, 'pack');
  // Native `mergeTsdownConfig` prepends the import even when the config's export
  // shape is not recognized (e.g. `const options = ...; export default options;`).
  // On the preserveExisting path (which gates script/dep rewrites on this return
  // value), require proof that the effective exported config guarantees `pack`.
  const wiredPackConfig =
    result.updated &&
    (!preserveExisting ||
      exportedConfigGuaranteesPack(fullViteConfigPath, content, 'tsdownConfig'));
  if (wiredPackConfig) {
    fs.writeFileSync(fullViteConfigPath, content);
    warnSpread(fullViteConfigPath, 'pack', report);
    if (report) {
      report.tsdownImportCount++;
    }
    if (!silent) {
      promptLog.success(
        `✔ Added import for ${displayRelative(fullTsdownConfigPath)} in ${displayRelative(fullViteConfigPath)}`,
      );
    }
  }
  // Show documentation link for manual merging since we only added the import
  // (or could not automatically wire `pack` into an unrecognized export shape).
  infoMigration(
    `Please manually merge ${displayRelative(fullTsdownConfigPath)} into ${displayRelative(fullViteConfigPath)}, see ${documentationUrl('/guide/migrate#tsdown')}`,
    report,
  );
  return preserveExisting ? wiredPackConfig : createdViteConfig || wiredPackConfig;
}

export interface MergeViteConfigOptions {
  /** Skip merging/deleting standalone `.oxlintrc.*` when `vite.config.*` already has a user `lint` block. */
  preserveExistingLint?: boolean;
  /** Skip merging/deleting standalone `.oxfmtrc.*` when `vite.config.*` already has a user `fmt` block. */
  preserveExistingFmt?: boolean;
  /** Preserve converted `.oxlintrc.*` on conflict even when no `MigrationReport` is passed. */
  eslintMigrated?: boolean;
  /** Workspace glob patterns for discovering member directories whose Vite configs or scripts may reference root Oxc configs. */
  workspacePatterns?: ReadonlyArray<string>;
  /** Record merged JSON configs here and leave their removal to the caller. */
  merged?: MergedOxcConfigs;
}

/**
 * Merge oxlint and oxfmt config into vite.config.ts
 */
export function mergeViteConfigFiles(
  projectPath: string,
  silent = false,
  report?: MigrationReport,
  packages?: Array<WorkspacePackage>,
  // For per-sub-package callers: the workspace root that `packages[].path`
  // is relative to. When undefined we resolve relative to `projectPath`
  // (correct for the top-level standalone/monorepo callers, where
  // projectPath IS the workspace root).
  workspaceRoot?: string,
  preparedOxlintConfigs?: PreparedOxlintConfigs,
  options?: MergeViteConfigOptions,
): void {
  const merged = options?.merged ?? preparedOxlintConfigs?.merged;
  const configs = detectConfigs(projectPath);
  // A package that declares oxlint or oxfmt at runtime keeps running that tool, which
  // still reads its standalone config.
  const oxlintConfig = packageDeclaresRuntimeDependency(projectPath, 'oxlint')
    ? undefined
    : configs.oxlintConfig;
  const oxfmtConfig = packageDeclaresRuntimeDependency(projectPath, 'oxfmt')
    ? undefined
    : configs.oxfmtConfig;
  if (!oxfmtConfig && !oxlintConfig) {
    return;
  }
  const existingViteConfig = configs.viteConfig;
  const existingViteConfigPath = existingViteConfig
    ? path.join(projectPath, existingViteConfig)
    : undefined;
  const referenceContext: ExistingOxcConfigReferenceContext = {
    workspaceRoot,
    packages,
    workspacePatterns: options?.workspacePatterns,
  };
  const skipOxlint =
    !!oxlintConfig &&
    options?.preserveExistingLint === true &&
    shouldPreserveExistingOxcConfig(
      projectPath,
      existingViteConfigPath,
      existingViteConfig,
      path.join(projectPath, oxlintConfig),
      oxlintConfig,
      'lint',
      silent,
      report,
      referenceContext,
    );
  const skipOxfmt =
    !!oxfmtConfig &&
    options?.preserveExistingFmt === true &&
    shouldPreserveExistingOxcConfig(
      projectPath,
      existingViteConfigPath,
      existingViteConfig,
      path.join(projectPath, oxfmtConfig),
      oxfmtConfig,
      'fmt',
      silent,
      report,
      referenceContext,
    );
  if ((!oxlintConfig || skipOxlint) && (!oxfmtConfig || skipOxfmt)) {
    return;
  }
  const viteConfig = ensureViteConfig(projectPath, configs, silent, report);
  if (oxlintConfig && !skipOxlint) {
    mergeOxlintConfigFile(
      projectPath,
      viteConfig,
      oxlintConfig,
      silent,
      report,
      packages,
      workspaceRoot,
      preparedOxlintConfigs,
      options?.eslintMigrated === true,
      merged,
    );
  }
  if (oxfmtConfig && !skipOxfmt) {
    // merge oxfmt config into vite.config.ts
    mergeAndRemoveJsonConfig(
      projectPath,
      viteConfig,
      oxfmtConfig,
      'fmt',
      silent,
      report,
      undefined,
      merged !== undefined,
      false,
      merged,
    );
  }
}

function pendingOxlintMigrationMarker(filename: string): string {
  return `// vp migrate: pending ${encodeURIComponent(path.basename(filename))}.`;
}

/** Whether each later run of the migration tries to merge this Oxlint config. */
export function hasPendingOxlintMarker(viteConfigPath: string, oxlintConfig: string): boolean {
  return fs
    .readFileSync(viteConfigPath, 'utf8')
    .split(/\r?\n/)
    .includes(pendingOxlintMigrationMarker(oxlintConfig));
}

/**
 * Whether migration can move the JSON config into the Vite config. This changes no file.
 * `oxlintConfigs` tells which Oxlint configs other packages extend, because those become modules.
 */
export function canMergeOxcConfig(
  projectPath: string,
  configKey: 'lint' | 'fmt',
  jsonConfig: string,
  workspaceRoot: string,
  oxlintConfigs: PreparedOxlintConfigs,
): boolean {
  const { viteConfig } = detectConfigs(projectPath);
  const viteConfigPath = path.join(projectPath, viteConfig ?? 'vite.config.ts');
  const jsonConfigPath = path.join(projectPath, jsonConfig);
  try {
    if (!parseConfigObject(`(${fs.readFileSync(jsonConfigPath, 'utf8')}\n)`)) {
      return false;
    }
    if (configKey === 'lint') {
      const migration = oxlintConfigs.configs.get(jsonConfigPath);
      if (!migration || migration instanceof Error) {
        return false;
      }
      const { file } = migration;
      if (file.shared || file.extends.length > 0) {
        if (viteConfig && hasConfigBlock(viteConfigPath, 'lint')) {
          return false;
        }
        prepareOxlintConfigModules(file, file.config, viteConfigPath, workspaceRoot, () => {});
      }
    }
    if (!viteConfig) {
      return true;
    }
    const hasBlock = hasConfigBlock(viteConfigPath, configKey);
    return (
      (!hasBlock || !!readInjectedDefaults(viteConfigPath, configKey)) &&
      canAddConfigBlock(viteConfigPath, configKey, hasBlock)
    );
  } catch {
    return false;
  }
}

/** Resume partial migrations without applying lint setup to other existing Vite+ projects. */
export function retryPreservedOxlintConfigs(
  workspaceRoot: string,
  silent = false,
  report?: MigrationReport,
  packages?: Array<WorkspacePackage>,
): boolean {
  const prepared = prepareOxlintConfigs([
    workspaceRoot,
    ...(packages ?? []).map((pkg) => path.join(workspaceRoot, pkg.path)),
  ]);
  const mergedBefore: MergedOxcConfigs = new Map();
  const merged: MergedOxcConfigs = new Map();
  let updated = false;
  for (const [filename, migration] of prepared.configs) {
    const projectPath = path.dirname(filename);
    const configs = detectConfigs(projectPath);
    const existingViteConfig = configs.viteConfig && path.join(projectPath, configs.viteConfig);
    const source = existingViteConfig ? fs.readFileSync(existingViteConfig, 'utf8') : '';
    const lines = source.split(/\r?\n/);
    if (existingViteConfig && hasConfigBlock(existingViteConfig, 'lint')) {
      if (!(migration instanceof Error)) {
        const marker = oxlintMigrationMarker(filename, migration.file, workspaceRoot);
        migration.migrated = lines.includes(marker);
        if (migration.migrated) {
          mergedBefore.set(filename, existingViteConfig);
        }
      }
      continue;
    }
    if (!lines.includes(pendingOxlintMigrationMarker(filename))) {
      continue;
    }
    const viteConfig = ensureViteConfig(projectPath, configs, silent, report);
    mergeOxlintConfigFile(
      projectPath,
      viteConfig,
      path.basename(filename),
      silent,
      report,
      packages,
      workspaceRoot,
      prepared,
      undefined,
      merged,
    );
    updated ||= !(migration instanceof Error) && migration.migrated === true;
  }
  const removed = cleanUpMergedOxcConfigs(workspaceRoot, packages, merged, report, {
    prepared,
    mergedBefore,
  });
  return removed || updated;
}

/**
 * npm, Yarn and Bun link all workspace packages into the root node_modules. pnpm and the
 * isolated installs of Bun link only the packages that a package.json lists.
 */
function linksAllWorkspacePackages(rootDir: string): boolean {
  const exists = (file: string) => fs.existsSync(path.join(rootDir, file));
  // Isolated installs are the default for new Bun workspaces. Only node_modules shows
  // which layout the project uses.
  if (exists('node_modules/.bun') || (exists('bun.lock') && !exists('node_modules'))) {
    return false;
  }
  return !exists('pnpm-workspace.yaml');
}

function mergeOxlintConfigFile(
  projectPath: string,
  viteConfig: string,
  oxlintConfig: string,
  silent: boolean,
  report?: MigrationReport,
  packages?: Array<WorkspacePackage>,
  workspaceRoot?: string,
  preparedOxlintConfigs?: PreparedOxlintConfigs,
  preserveExisting = false,
  merged?: MergedOxcConfigs,
): void {
  const fullOxlintPath = path.join(projectPath, oxlintConfig);
  function recordPendingMigration(): void {
    const filename = path.join(projectPath, viteConfig);
    const marker = pendingOxlintMigrationMarker(oxlintConfig);
    try {
      const source = fs.readFileSync(filename, 'utf8');
      if (!source.split(/\r?\n/).includes(marker)) {
        fs.appendFileSync(filename, `${source.endsWith('\n') ? '' : '\n'}${marker}\n`);
      }
    } catch (error) {
      warnMigration(
        `Could not record pending migration in ${displayRelative(filename)}: ${String(error)}`,
        report,
      );
    }
  }
  function warnPreservedConfig(error: unknown): void {
    recordPendingMigration();
    warnMigration(
      `Could not migrate ${displayRelative(fullOxlintPath)}: ${String(error)}. The original config was preserved; use vp lint -c ${displayRelative(fullOxlintPath)} until it is migrated manually.`,
      report,
    );
  }
  let migration: OxlintConfigMigration;
  try {
    const prepared = preparedOxlintConfigs?.configs.get(fullOxlintPath);
    if (prepared instanceof Error) {
      throw prepared;
    }
    migration = prepared ?? { file: resolveOxlintConfigExtends(fullOxlintPath) };
  } catch (error) {
    warnPreservedConfig(error);
    return;
  }
  if (migration.migrated) {
    return;
  }
  const { file } = migration;
  // Keep shared rules in one module, including for the workspace that owns it.
  // Fields that Oxlint does not inherit must also remain in the owner's local block.
  const sourceConfig: OxlintConfig = structuredClone(file.config);
  let oxlintJson = sourceConfig;
  if (file.shared) {
    oxlintJson = {
      extends: [oxlintJson],
      ...Object.fromEntries(
        Object.entries(file.config).filter(
          ([key, value]) => OXLINT_OWNER_CONFIG_KEYS.has(key) && value !== undefined,
        ),
      ),
    };
  }
  // Never discard an inheritance tree when a lint block already exists.
  if (oxlintJson.extends?.length && hasConfigBlock(path.join(projectPath, viteConfig), 'lint')) {
    recordPendingMigration();
    warnMigration(
      `Preserved ${displayRelative(fullOxlintPath)} because ${viteConfig} already has a lint config. Merge its inherited rules manually.`,
      report,
    );
    return;
  }
  const layers = oxlintConfigLayers(oxlintJson);
  const inheritedOptions: NonNullable<OxlintConfig['options']> = {};
  for (const layer of layers) {
    Object.assign(inheritedOptions, layer.options);
  }
  oxlintJson.options ||= {};
  // Skip typeAware/typeCheck when tsconfig.json has baseUrl (unsupported by TypeScript 7)
  if (!hasBaseUrlInTsconfig(projectPath)) {
    if (inheritedOptions.typeAware === undefined) {
      oxlintJson.options.typeAware = true;
    }
    if (inheritedOptions.typeCheck === undefined) {
      oxlintJson.options.typeCheck = true;
    }
  } else {
    warnMigration(BASEURL_TSCONFIG_WARNING, report);
  }
  // Only scan for hoisted plugins when a config actually needs sanitizing.
  const availablePackages =
    preparedOxlintConfigs?.installedPackageCounts ??
    collectInstalledPackageCounts(workspaceRoot ?? projectPath, packages);
  if (preparedOxlintConfigs) {
    preparedOxlintConfigs.installedPackageCounts = availablePackages;
  }
  // A failed merge keeps the original config, so report the removed names only
  // after a successful merge.
  const sanitizerReport = createMigrationReport();
  const workspacePackages = new Set(packages?.map((pkg) => pkg.name));
  const linksWorkspacePackages = linksAllWorkspacePackages(workspaceRoot ?? projectPath);
  // `@oxlint/migrate` writes only this config, always as a regular file.
  const rootConfig = path.join(fs.realpathSync(workspaceRoot ?? projectPath), '.oxlintrc.json');
  function sanitize(
    { filename, shared, extends: inherited }: OxlintConfigFile,
    config: OxlintConfig,
  ) {
    sanitizeMigratedOxlintConfig(
      config,
      availablePackages,
      path.dirname(filename),
      sanitizerReport,
      {
        usesExtends: shared || inherited.length > 0,
        isBaseConfig: shared && fs.realpathSync(filename) !== rootConfig,
        workspacePackages,
        linksWorkspacePackages,
      },
    );
  }
  try {
    // A shared config moves into a module. Another workspace package can write the
    // module first, so it is sanitized when it is written.
    if (!file.shared) {
      sanitize(file, sourceConfig);
    }
    for (const layer of layers) {
      ensureSvelteRuneGlobals(layer);
    }
    const normalizedOxlintConfig = ensureVitePlusImportRuleDefaults(oxlintJson);
    for (const rule of VITE_PLUS_LINT_RULES) {
      const hasInheritedRule = layers.some((layer) => layer.rules?.[rule] !== undefined);
      if (hasInheritedRule && oxlintJson.rules?.[rule] === undefined) {
        // Keep the shared rule live: copying its value into the root would mask later edits.
        delete normalizedOxlintConfig.rules?.[rule];
      }
    }
    const plan: OxlintModulePlan =
      file.shared || file.extends.length > 0
        ? prepareOxlintConfigModules(
            file,
            normalizedOxlintConfig,
            path.join(projectPath, viteConfig),
            workspaceRoot ?? projectPath,
            sanitize,
          )
        : {
            configContent: JSON.stringify(normalizedOxlintConfig, null, 2),
            imports: [],
            modules: new Map(),
          };
    migration.migrated = mergeAndRemoveJsonConfig(
      projectPath,
      viteConfig,
      oxlintConfig,
      'lint',
      silent,
      report,
      plan,
      preparedOxlintConfigs !== undefined || merged !== undefined,
      preserveExisting,
      merged,
    );
    if (!migration.migrated) {
      recordPendingMigration();
      return;
    }
    for (const warning of sanitizerReport.warnings) {
      warnMigration(warning, report);
    }
  } catch (error) {
    warnPreservedConfig(error);
  }
}

/**
 * Inject typeAware and typeCheck defaults into vite.config.ts lint config.
 * Called after mergeViteConfigFiles() to handle the case where no .oxlintrc.json exists
 * (e.g., newly created projects from create-vite templates).
 */
export function injectLintTypeCheckDefaults(
  projectPath: string,
  silent = false,
  report?: MigrationReport,
): void {
  // An unresolved JSON inheritance tree or a TypeScript config that migration could not
  // import needs manual attention. Do not mask it with a new lint block, which would also
  // prevent a later migration retry.
  const configs = detectConfigs(projectPath);
  if (configs.oxlintConfig || configs.oxlintModuleConfig) {
    return;
  }
  if (hasBaseUrlInTsconfig(projectPath)) {
    warnMigration(BASEURL_TSCONFIG_WARNING, report);
    return;
  }
  injectConfigDefaults(
    projectPath,
    'lint',
    createDefaultVitePlusLintConfig({ includeTypeAwareDefaults: true }),
    { tempFileName: '.vite-plus-lint-init.oxlintrc.json', configs, silent, report },
  );
}

const TANSTACK_ROUTE_TREE = 'src/routeTree.gen.ts';
const TOOL_KEYS = ['fmt', 'lint'] as const;
type ToolKey = (typeof TOOL_KEYS)[number];

// Only plain paths can be Vite+ defaults. Keep globs and negations user-owned.
function isRouteTreePath(file: string): boolean {
  return (
    !/^[!#/]|[*?[{]/.test(file) &&
    !file.startsWith('../') &&
    (file === TANSTACK_ROUTE_TREE || file.endsWith('/' + TANSTACK_ROUTE_TREE))
  );
}

/**
 * Whether varlock writes types to `file`, a path from `rootDir`, for a schema in
 * the same directory or above it. `vp dotenv init` adds such a file to `fmt`.
 */
function isVarlockTypesFile(file: string, rootDir: string): boolean {
  const segments = file.split('/');
  const schemas = segments.map((_, index) =>
    path.join(rootDir, ...segments.slice(0, index), DOTENV_SCHEMA_FILE),
  );
  return readSchemas(schemas).some(({ file: schemaFile, schema }) =>
    generatedOutputs(schema).some(
      ({ types, path: output }) =>
        types &&
        output !== undefined &&
        path.resolve(path.dirname(schemaFile), output) === path.resolve(rootDir, file),
    ),
  );
}

/** Whether Vite+ itself adds `file` to the ignores of `configKey` in a config in `rootDir`. */
function isDefaultIgnore(file: string, configKey: ToolKey, rootDir: string): boolean {
  return isRouteTreePath(file) || (configKey === 'fmt' && isVarlockTypesFile(file, rootDir));
}

function usesTanStackRouter(dependencies?: ReadonlySet<string>): boolean {
  return ['@tanstack/react-start', '@tanstack/solid-start', '@tanstack/router-plugin'].some(
    (name) => dependencies?.has(name),
  );
}

/** The generated files that a new `fmt` block ignores. */
export function defaultFmtIgnorePatterns(dependencies?: ReadonlySet<string>): Array<string> {
  return usesTanStackRouter(dependencies) ? [TANSTACK_ROUTE_TREE] : [];
}

export function injectFmtDefaults(
  projectPath: string,
  silent = false,
  report?: MigrationReport,
  directDependencies?: ReadonlySet<string>,
): void {
  const configs = detectConfigs(projectPath);
  if (configs.oxfmtModuleConfig) {
    return;
  }
  const ignorePatterns = defaultFmtIgnorePatterns(directDependencies);
  const defaults = ignorePatterns.length ? { ignorePatterns } : {};
  injectConfigDefaults(projectPath, 'fmt', defaults, {
    configs,
    tempFileName: '.vite-plus-fmt-init.oxfmtrc.json',
    silent,
    report,
  });
}

// Inspect the export without running config code. An unresolved export can
// supply either block, so keep the user's settings in that case.
function readToolConfig(
  file: string,
): { editor: SourceEditor; config: ObjectExpression } | undefined {
  try {
    const editor = new SourceEditor(file, fs.readFileSync(file, 'utf8'));
    const objects = exportedConfigObjects(editor);
    if (objects.length === 1) {
      return { editor, config: objects[0] };
    }
  } catch {
    // The config may use syntax the static parser does not support.
  }
  return undefined;
}

// Upstream Vite's defineConfig rejects Vite+ options. Only add new blocks
// to a plain export or a config whose wrapper accepts those options.
function acceptsToolBlocks(editor: SourceEditor, config: ObjectExpression): boolean {
  let parent = editor.parent(config);
  if (parent?.type === 'ExportDefaultDeclaration' || parent?.type === 'AssignmentExpression') {
    return true;
  }
  while (parent && parent.type !== 'CallExpression') {
    parent = editor.parent(parent);
  }
  return importedName(editor, parent?.callee, new Set([VITE_PLUS_NAME])) === 'defineConfig';
}

// A private workspace package can have a Vite config without a package name.
// Check the same directories that the tools search when no root block exists.
function memberToolConfigs(
  rootDir: string,
  workspacePatterns: Array<string>,
): Map<ToolKey, string> {
  const owners = new Map<ToolKey, string>();
  const seen = new Set<string>();
  for (const manifest of findPackageJsonFilesFromPatterns(workspacePatterns, rootDir)) {
    let dir = path.dirname(manifest);
    while (true) {
      const file = findViteConfigUp(dir, rootDir);
      if (!file || path.dirname(file) === rootDir || seen.has(file)) {
        break;
      }
      seen.add(file);
      dir = path.dirname(path.dirname(file));
      const member = readToolConfig(file);
      for (const key of TOOL_KEYS) {
        const field = member && lookupProperty(member.config, key);
        if (!field || field.unknown || field.property) {
          owners.set(key, displayRelative(file, rootDir));
        }
      }
      if (owners.size === TOOL_KEYS.length) {
        return owners;
      }
    }
  }
  return owners;
}

function routeTreePaths(
  rootDir: string,
  dependencies: ReadonlyMap<string, ReadonlySet<string>>,
): Array<string> {
  const routes: Array<string> = [];
  for (const [project, names] of dependencies) {
    if (!usesTanStackRouter(names)) {
      continue;
    }
    const route = displayRelative(path.join(project, TANSTACK_ROUTE_TREE), rootDir);
    if (isRouteTreePath(route)) {
      routes.push(route);
    }
  }
  return routes;
}

/**
 * `vp check` reads the root config. Exclude each app's default route tree
 * before its first build and return the changed config for `vp create` to format.
 */
export function ignoreTanStackRouteTrees(
  { rootDir, workspacePatterns }: Pick<WorkspaceInfo, 'rootDir' | 'workspacePatterns'>,
  dependencies: ReadonlyMap<string, ReadonlySet<string>>,
  silent = false,
  report?: MigrationReport,
): string | undefined {
  const routes = routeTreePaths(rootDir, dependencies);
  if (!routes.length) {
    return undefined;
  }

  const configs = detectConfigs(rootDir);
  const viteConfigPath = configs.viteConfig && path.join(rootDir, configs.viteConfig);
  const root = viteConfigPath ? readToolConfig(viteConfigPath) : undefined;
  const canAdd = !root || acceptsToolBlocks(root.editor, root.config);
  const manual: Array<string> = [];
  let memberConfigs: Map<ToolKey, string> | undefined;
  let changed: string | undefined;
  for (const key of TOOL_KEYS) {
    const field = root && lookupProperty(root.config, key);
    if (viteConfigPath && field?.property) {
      if (appendRouteTreeIgnores(viteConfigPath, key, routes)) {
        changed = viteConfigPath;
      }
      continue;
    }
    if (viteConfigPath && (!field || field.unknown || !canAdd)) {
      manual.push(`${key}.ignorePatterns`);
      continue;
    }
    // Do not shadow a separate config or undo the lint defaults' baseUrl guard.
    if (
      key === 'fmt'
        ? configs.oxfmtConfig || configs.oxfmtModuleConfig
        : configs.oxlintConfig || configs.oxlintModuleConfig || hasBaseUrlInTsconfig(rootDir)
    ) {
      continue;
    }
    memberConfigs ??= memberToolConfigs(rootDir, workspacePatterns);
    const member = memberConfigs.get(key);
    if (member) {
      warnMigration(
        `A root ${key} block could override settings in ${member}. ` +
          `For checks from each TanStack app, add ${TANSTACK_ROUTE_TREE} to the app's ${key}.ignorePatterns.`,
        report,
      );
      continue;
    }
    if (!configs.viteConfig) {
      // An isolated workspace root cannot import the app's copy of vite-plus.
      const pkg = readPackageJsonIfExists(path.join(rootDir, 'package.json')) ?? {};
      ensureViteConfig(rootDir, configs, silent, report, {
        useDefineConfig: hasDirectVitePlusInstallEntry(pkg),
      });
    }
    changed =
      injectConfigDefaults(rootDir, key, { ignorePatterns: routes }, { configs, silent, report }) ??
      changed;
  }
  if (manual.length) {
    const reason = canAdd
      ? `Could not determine which settings apply in ${configs.viteConfig}.`
      : `${configs.viteConfig} may not accept Vite+ options. Use a plain object export or install vite-plus at the root and use its defineConfig.`;
    warnMigration(
      `${reason} Add ${routes.join(', ')} to ${manual.join(' and ')} in the config that defines these settings.`,
      report,
    );
  }
  return changed;
}

/**
 * Wire `create.defaultTemplate: '<scope>'` into the new monorepo's
 * `vite.config.ts`. The caller is `bin.ts`, only when scaffolding a
 * monorepo from a bundled `@org` manifest entry — that's the case where
 * the user just picked a template from a specific org and naturally
 * wants subsequent `vp create` invocations from the workspace to default
 * to that same org's picker.
 */
export function injectCreateDefaultTemplate(
  projectPath: string,
  scope: string,
  silent = false,
  report?: MigrationReport,
): void {
  if (!scope) {
    return;
  }
  injectConfigDefaults(
    projectPath,
    'create',
    { defaultTemplate: scope },
    {
      tempFileName: '.vite-plus-create-init.json',
      silent,
      report,
    },
  );
}

function injectConfigDefaults(
  projectPath: string,
  configKey: string,
  defaults: JsonObject | OxlintConfig,
  {
    configs = detectConfigs(projectPath),
    tempFileName = `.vite-plus-${configKey}-${randomUUID()}.json`,
    silent,
    report,
  }: { configs?: ConfigFiles; tempFileName?: string; silent: boolean; report?: MigrationReport },
): string | undefined {
  if (configs.viteConfig && hasConfigBlock(path.join(projectPath, configs.viteConfig), configKey)) {
    return undefined;
  }

  const viteConfig = ensureViteConfig(projectPath, configs, silent, report);
  const tempConfigPath = path.join(projectPath, tempFileName);
  fs.writeFileSync(tempConfigPath, JSON.stringify(defaults));
  const fullViteConfigPath = path.join(projectPath, viteConfig);
  let result;
  try {
    result = mergeJsonConfig(fullViteConfigPath, tempConfigPath, configKey);
  } finally {
    fs.rmSync(tempConfigPath, { force: true });
  }
  if (result.updated) {
    fs.writeFileSync(fullViteConfigPath, result.content);
    return fullViteConfigPath;
  }
  return undefined;
}

function configImportOffset(filename: string, source: string): number {
  const { program, comments } = parseSource(filename, source);
  let offset = program.hashbang?.end ?? 0;
  for (const statement of program.body) {
    if (statement.type !== 'ExpressionStatement' || typeof statement.directive !== 'string') {
      break;
    }
    offset = statement.end;
  }
  const firstStatement = program.body[0]?.start ?? source.length;
  for (const comment of comments) {
    if (comment.end > firstStatement) {
      break;
    }
    const text = source.slice(comment.start, comment.end);
    // File pragmas must precede imports; next-statement directives must stay in place.
    if (
      /^\/\/\/\s*</.test(text) ||
      /@(?:ts-(?:no)?check|jsx(?:Frag|Runtime|ImportSource)?)\b/.test(text)
    ) {
      offset = Math.max(offset, comment.end);
    }
  }
  return offset;
}

/** Insert lines, such as imports, above the first statement and below directives and pragmas. */
export function prependConfigLines(
  filename: string,
  source: string,
  lines: ReadonlyArray<string>,
): string {
  const offset = configImportOffset(filename, source);
  const header = source.slice(0, offset);
  const separator = offset && !header.endsWith('\n') ? '\n' : '';
  return `${header}${separator}${lines.join('\n')}\n${source.slice(offset)}`;
}

// The native writer identifies the exact property it would replace. A block
// after a spread is a user override: moving it before the spread could hide it.
function findInjectedBlock(
  file: string,
  source: string,
  offset: number,
): ObjectExpression | undefined {
  const editor = new SourceEditor(file, source);
  let block: ObjectExpression | undefined;
  editor.visit({
    ObjectExpression({ properties }) {
      for (const property of properties) {
        if (property.type === 'SpreadElement') {
          break;
        }
        if (property.value.start === offset && property.value.type === 'ObjectExpression') {
          block = property.value;
          break;
        }
      }
    },
  });
  return block;
}

function parseConfigObject(source: string): ObjectExpression | undefined {
  const statement = parseSource('config.ts', source).program.body[0];
  const value = statement?.type === 'ExpressionStatement' ? statement.expression : undefined;
  return value?.type === 'ObjectExpression' ? value : undefined;
}

/**
 * Only Vite+ defaults can be replaced during a later tool migration.
 * Keep the paths of generated files so the new settings can inherit them.
 */
export function readInjectedDefaults(
  viteConfigPath: string,
  configKey: string,
): { ignorePatterns: Array<string> } | undefined {
  // The block of a returned variable replaces the defaults.
  if ((configKey !== 'fmt' && configKey !== 'lint') || returnsBlock(viteConfigPath, configKey)) {
    return undefined;
  }
  const value = existingConfigValue(viteConfigPath, configKey);
  return value && parseInjectedDefaults(viteConfigPath, value.source, value.start, configKey);
}

/**
 * Whether each `configKey` value has only Vite+ defaults. A config that returns different objects
 * has one value in each.
 */
export function hasOnlyInjectedDefaults(viteConfigPath: string, configKey: ToolKey): boolean {
  if (returnsBlock(viteConfigPath, configKey)) {
    return false;
  }
  const existing = existingConfigValues(viteConfigPath, configKey);
  return !!existing?.values.every(({ start }) =>
    parseInjectedDefaults(viteConfigPath, existing.source, start, configKey),
  );
}

function parseInjectedDefaults(
  viteConfigPath: string,
  source: string,
  start: number,
  configKey: ToolKey,
): { ignorePatterns: Array<string> } | undefined {
  try {
    const existing = findInjectedBlock(viteConfigPath, source, start);
    if (!existing) {
      return undefined;
    }
    const patterns = objectProperty(existing, 'ignorePatterns')?.value;
    const ignorePatterns: Array<string> = [];
    if (patterns) {
      if (patterns.type !== 'ArrayExpression' || !patterns.elements.length) {
        return undefined;
      }
      const rootDir = path.dirname(viteConfigPath);
      for (const entry of patterns.elements) {
        if (!isString(entry) || !isDefaultIgnore(entry.value, configKey, rootDir)) {
          return undefined;
        }
        ignorePatterns.push(entry.value);
      }
    }
    // Adding an app can create a block with just the ignores. A fresh
    // migration also installs the default lint rules and type checks.
    const onlyIgnores = patterns && existing.properties.length === 1;
    const defaults =
      configKey === 'lint' && !onlyIgnores
        ? createDefaultVitePlusLintConfig({ includeTypeAwareDefaults: true })
        : {};
    if (defaults.rules) {
      // Older generated lint configs predate the matcher rule. Compare them
      // against those defaults without treating an explicit override as generated.
      const rules = objectProperty(existing, 'rules')?.value;
      if (rules?.type === 'ObjectExpression' && !objectProperty(rules, VITEST_MATCHER_TYPES_RULE)) {
        delete defaults.rules[VITEST_MATCHER_TYPES_RULE];
      }
    }
    const expected = parseConfigObject(
      `(${JSON.stringify(patterns ? { ...defaults, ignorePatterns } : defaults)})`,
    );
    return expected && sameStaticValue(existing, expected) ? { ignorePatterns } : undefined;
  } catch {
    return undefined;
  }
}

/** The source text of each existing `configKey` value and where it starts in the file. */
function existingConfigValues(
  viteConfigPath: string,
  configKey: string,
): { source: string; values: Array<{ start: number; text: string }> } | undefined {
  // Use the native writer to locate exactly the values it would replace.
  const placeholder = `"${randomUUID()}"`;
  const placeholderPath = path.join(os.tmpdir(), `vite-plus-config-${randomUUID()}.json`);
  fs.writeFileSync(placeholderPath, placeholder);
  let marked: Array<string>;
  try {
    marked = upsertJsonConfig(viteConfigPath, placeholderPath, configKey).content.split(
      placeholder,
    );
  } finally {
    fs.rmSync(placeholderPath, { force: true });
  }
  const source = fs.readFileSync(viteConfigPath, 'utf8');
  const [before, ...rest] = marked;
  if (rest.length === 0 || !source.startsWith(before)) {
    return undefined;
  }
  const values: Array<{ start: number; text: string }> = [];
  let start = before.length;
  for (const [index, after] of rest.entries()) {
    const isLast = index === rest.length - 1;
    const end = isLast ? source.length - after.length : source.indexOf(after, start);
    // An inserted key or a shorthand property changes more than the value.
    if (end < start || !source.startsWith(after, end)) {
      return undefined;
    }
    values.push({ start, text: source.slice(start, end) });
    start = end + after.length;
  }
  return { source, values };
}

/** The `configKey` value of a Vite config that has only one. */
function existingConfigValue(
  viteConfigPath: string,
  configKey: string,
): { source: string; start: number; text: string } | undefined {
  const existing = existingConfigValues(viteConfigPath, configKey);
  return existing?.values.length === 1
    ? { source: existing.source, ...existing.values[0] }
    : undefined;
}

// Both an exclusion and an explicit exception take precedence over our defaults.
function matchesRouteTree(route: string, pattern: string): boolean {
  return minimatch(route, pattern.replace(/^!?\/?/, ''), {
    dot: true,
    nonegate: true,
    matchBase: !pattern.includes('/'),
  });
}

/**
 * Whether `file` needs an entry after `patterns`, the list that replaces the one
 * of Vite+. The last match decides: `!src/**` after `*` brings the file back.
 * But a negation that matches no other file of the directory, such as
 * `!**\/routeTree.gen.*`, is an exception that the user made for this file.
 */
function needsIgnore(file: string, patterns: ReadonlyArray<string>): boolean {
  const matches = patterns.filter((pattern) => matchesRouteTree(file, pattern));
  const { dir, base } = path.posix.parse(file);
  // `other.d.ts` for `env.d.ts`
  const neighbor = path.posix.join(dir, base.replace(/^[^.]*/, 'other'));
  const isException = matches.some(
    (pattern) => pattern.startsWith('!') && !matchesRouteTree(neighbor, pattern),
  );
  const last = matches.at(-1);
  return last === undefined || (last.startsWith('!') && !isException);
}

interface SharedConfig {
  name: string;
  /** Reads `ignorePatterns`, which the type of an imported config can lack. */
  ignorePatterns: string;
}

/** The texts in the `ignorePatterns` of a config module, without those that it imports. */
export function readIgnorePatterns(file: string): Array<string> {
  const patterns: Array<string> = [];
  try {
    const editor = new SourceEditor(file, fs.readFileSync(file, 'utf8'));
    editor.visit({
      // The config can be the argument of a call, or a constant.
      Property(node) {
        if (propertyName(node.key) === 'ignorePatterns') {
          patterns.push(...readTexts(editor, node.value));
        }
      },
    });
  } catch {
    // The config may use syntax the static parser does not support.
  }
  return patterns;
}

function readTexts(editor: SourceEditor, node: Node): Array<string> {
  const binding = editor.binding(node);
  const value =
    binding?.constant && binding.declaration.type === 'VariableDeclarator'
      ? binding.declaration.init
      : node;
  const list = value && unwrapTypeExpression(value);
  return list?.type === 'ArrayExpression'
    ? list.elements.flatMap((entry) => {
        if (entry?.type === 'SpreadElement') {
          return readTexts(editor, entry.argument);
        }
        return isString(entry) ? [entry.value] : [];
      })
    : [];
}

/** The names that hold `oxlint.config.ts` or `oxfmt.config.ts` in a Vite config. */
function sharedConfigs(file: string, source: string, configKey: ToolKey): Array<SharedConfig> {
  const [tool, type] = configKey === 'lint' ? ['oxlint', 'OxlintConfig'] : ['oxfmt', 'OxfmtConfig'];
  const typed = new RegExp(String.raw`^const (\w+)\b.*\b_?${type}\b`, 'm').exec(source)?.[1];
  const imported = new RegExp(
    String.raw`^import (\w+) from ['"]\./${tool}\.config(?:\.m?[jt]s)?['"]`,
    'm',
  ).exec(source)?.[1];
  const configs: Array<SharedConfig> = [];
  if (typed) {
    configs.push({ name: typed, ignorePatterns: `${typed}.ignorePatterns` });
  }
  if (imported) {
    const reference = file.endsWith('ts')
      ? `(${imported} as { ignorePatterns?: Array<string> })`
      : imported;
    configs.push({ name: imported, ignorePatterns: `${reference}.ignorePatterns` });
  }
  return configs;
}

const printTexts = (texts: ReadonlyArray<string>) => texts.map((text) => JSON.stringify(text));

interface IgnoreOptions {
  /** Whether the object replaces a block of Vite+ that has the same patterns. */
  replacesDefaults?: boolean;
  /** The known patterns of the shared config, when it replaces such a block. */
  sharedPatterns?: ReadonlyArray<string>;
}

function withRouteTreeIgnores(
  text: string,
  routes: ReadonlyArray<string>,
  {
    shared = [],
    replacesDefaults = false,
    sharedPatterns = [],
  }: IgnoreOptions & { shared?: ReadonlyArray<SharedConfig> } = {},
): string | undefined {
  // A shared pattern such as `!**/*.d.ts` brings these files back.
  const included = routes.filter(
    (route) =>
      sharedPatterns.some((pattern) => matchesRouteTree(route, pattern)) &&
      needsIgnore(route, sharedPatterns),
  );
  const printIgnores = ({ ignorePatterns }: SharedConfig) => {
    const others = routes.filter((route) => !included.includes(route));
    const list = [...printTexts(others), `...(${ignorePatterns} ?? [])`, ...printTexts(included)];
    return `ignorePatterns: [${list.join(', ')}]`;
  };
  const whole = shared.find(({ name }) => name === text);
  if (whole) {
    return `{ ...${whole.name}, ${printIgnores(whole)} }`;
  }
  const source = `(${text}\n)`;
  const config = parseConfigObject(source);
  if (!config) {
    return undefined;
  }
  const { property, unknown } = lookupProperty(config, 'ignorePatterns');
  if (unknown) {
    const { start, end } = config.properties[0];
    const spread = shared.find(({ name }) => source.slice(start, end) === `...${name}`);
    return spread
      ? `${text.slice(0, end - 1)}, ${printIgnores(spread)}${text.slice(end - 1)}`
      : undefined;
  }

  const patterns = property?.value;
  const existing = patterns?.type === 'ArrayExpression' ? patterns.elements.filter(isString) : [];
  const values = existing.map(({ value }) => value);
  const additions = routes.filter((route) =>
    replacesDefaults
      ? needsIgnore(route, values)
      : !values.some((pattern) => matchesRouteTree(route, pattern)),
  );
  if (!additions.length) {
    return undefined;
  }
  const list = additions.map((route) => JSON.stringify(route)).join(', ');

  // AST offsets include the opening parenthesis used to parse the object.
  function replace(start: number, end: number, replacement: string): string {
    return text.slice(0, start - 1) + replacement + text.slice(end - 1);
  }

  if (!patterns) {
    const offset = config.start + 1;
    return replace(offset, offset, `"ignorePatterns": [${list}], `);
  }
  if (patterns.type === 'Literal' && patterns.value === null) {
    return replace(patterns.start, patterns.end, `[${list}]`);
  }
  if (
    patterns.type === 'Identifier' ||
    patterns.type === 'MemberExpression' ||
    patterns.type === 'ChainExpression'
  ) {
    // A shared list may be optional or use object shorthand.
    const reference = source.slice(patterns.start, patterns.end);
    const key = property.shorthand ? 'ignorePatterns: ' : '';
    return replace(patterns.start, patterns.end, `${key}[${list}, ...(${reference} ?? [])]`);
  }
  if (patterns.type !== 'ArrayExpression') {
    return undefined;
  }

  // Insert before shared entries so their exceptions still win. An expression
  // other than a spread can start inside parentheses, so prepend in that case.
  const dynamic = patterns.elements.find((entry) => entry && !isString(entry));
  if (dynamic) {
    const offset = dynamic.type === 'SpreadElement' ? dynamic.start : patterns.start + 1;
    return replace(offset, offset, `${list}, `);
  }

  // Keep trailing comments and avoid adding a second comma.
  const end = patterns.end - 1;
  const start = patterns.elements.at(-1)?.end ?? end;
  const tail = source.slice(start, end);
  const tokens = stripComments(tail.replaceAll(/[\u2028\u2029]/g, '\n'));
  const comma = patterns.elements.length && !tokens.includes(',') ? ',' : '';
  return replace(start, end, `${comma}${tail.trimEnd()}\n${list}`);
}

export function appendRouteTreeIgnores(
  viteConfigPath: string,
  configKey: ToolKey,
  routes: ReadonlyArray<string>,
  options: IgnoreOptions = {},
): boolean {
  const existing = existingConfigValue(viteConfigPath, configKey);
  if (!existing) {
    return false;
  }
  const { source, start, text } = existing;
  const shared = sharedConfigs(viteConfigPath, source, configKey);
  const updated = withRouteTreeIgnores(text, routes, { ...options, shared });
  if (updated === undefined) {
    return false;
  }
  const content = source.slice(0, start) + updated + source.slice(start + text.length);
  fs.writeFileSync(viteConfigPath, content);
  return true;
}

/** Merge an object literal, or another expression, as the `configKey` block of a Vite config. */
export function mergeConfigExpression(
  projectPath: string,
  viteConfigPath: string,
  expression: string,
  configKey: string,
  { replace }: { replace: boolean },
): ReturnType<typeof mergeJsonConfig> {
  const tempDir = fs.mkdtempSync(path.join(projectPath, `.vite-plus-${configKey}-`));
  try {
    const tempConfig = path.join(tempDir, 'config.json');
    fs.writeFileSync(tempConfig, expression);
    return (replace ? upsertJsonConfig : mergeJsonConfig)(viteConfigPath, tempConfig, configKey);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Whether a block can be added to a Vite config, or replaced in it. This does not change it. */
export function canAddConfigBlock(
  viteConfigPath: string,
  configKey: string,
  replace = false,
): boolean {
  try {
    const { updated, content } = mergeConfigExpression(
      path.dirname(viteConfigPath),
      viteConfigPath,
      '{}',
      configKey,
      { replace },
    );
    if (updated) {
      // The merge matches text, and its result can have a syntax error.
      parseSource(viteConfigPath, content);
    }
    return updated;
  } catch {
    return false;
  }
}

function mergeAndRemoveJsonConfig(
  projectPath: string,
  viteConfigPath: string,
  jsonConfigPath: string,
  configKey: string,
  silent = false,
  report?: MigrationReport,
  modulePlan?: OxlintModulePlan,
  deferRemoval = false,
  preserveExisting = false,
  merged?: MergedOxcConfigs,
): boolean {
  const fullViteConfigPath = path.join(projectPath, viteConfigPath);
  const fullJsonConfigPath = path.join(projectPath, jsonConfigPath);
  // The workspace root merges twice. Keep the result of the first merge.
  if (merged?.has(fullJsonConfigPath)) {
    return true;
  }
  // Skip merge when the key is already present in vite.config.ts — the Rust
  // merge step always prepends, so without this guard a template that ships
  // both an inline `${configKey}:` block and a standalone JSON file (e.g.
  // create-fate's vite.config.ts + .oxfmtrc.jsonc) ends up with two of them.
  // AST-based check ignores comments, string-literal occurrences, and nested
  // keys (e.g. `plugins: [{ fmt: ... }]`).
  const keyExists = hasConfigBlock(fullViteConfigPath, configKey);
  // A block of injected defaults is not a second copy of the JSON config. The
  // first `vp migrate` writes one even when ESLint stays, so a later `--full`
  // run must replace it with the converted config instead. Prettier takes the
  // same decision before its conversion, see `migratePrettierToOxfmt`.
  const defaults = keyExists ? readInjectedDefaults(fullViteConfigPath, configKey) : undefined;
  if (keyExists && !defaults) {
    const viteConfigSource = fs.readFileSync(fullViteConfigPath, 'utf8');
    if (
      configKey === 'pack' &&
      hasMergedConfigMarker(viteConfigSource, fullJsonConfigPath, projectPath)
    ) {
      // The caller that preserves other blocks asks whether the Vite config has these settings.
      return preserveExisting;
    }
    const imports = tryConfigImports(fullViteConfigPath, viteConfigSource, [`./${jsonConfigPath}`]);
    // This run converted the JSON from ESLint and already removed the ESLint
    // config, so the JSON is the only copy of those rules. The pending marker
    // keeps that true for later runs, until the user merges the rules.
    if (
      configKey === 'lint' &&
      (report?.eslintMigrated ||
        preserveExisting ||
        viteConfigSource.split(/\r?\n/).includes(pendingOxlintMigrationMarker(jsonConfigPath))) &&
      !readsWholeImport(fullViteConfigPath, configKey, imports)
    ) {
      warnMigration(
        `Preserved ${displayRelative(fullJsonConfigPath)} because ${viteConfigPath} already has a ${configKey} config. Merge it manually.`,
        report,
      );
      return false;
    }
    if (imports.length > 0) {
      if (!silent) {
        promptLog.info(
          `Preserved ${displayRelative(fullJsonConfigPath)} because ${viteConfigPath} imports it`,
        );
      }
      return false;
    }
    if (preserveExisting) {
      warnMigration(
        `Preserved ${displayRelative(fullJsonConfigPath)} because ${viteConfigPath} already has a ${configKey} config. Merge it manually.`,
        report,
      );
      return false;
    }
    // `vp fmt --migrate` can have merged this file and kept it.
    if (configKey === 'fmt' && followsSpread(fullViteConfigPath, configKey)) {
      warnSpread(fullViteConfigPath, configKey, report, fullJsonConfigPath);
      return false;
    }
    if (!deferRemoval) {
      fs.unlinkSync(fullJsonConfigPath);
    }
    merged?.set(fullJsonConfigPath, undefined);
    if (!silent) {
      promptLog.info(
        `${configKey} config already present in ${displayRelative(fullViteConfigPath)} — ${deferRemoval ? 'did not merge' : 'removed redundant'} ${displayRelative(fullJsonConfigPath)}`,
      );
    }
    return true;
  }
  // Only delete the original JSON after a successful merge. Resolved lint
  // configs contain object extends, which JSON Oxlint configs do not accept.
  const mergeConfig = defaults ? upsertJsonConfig : mergeJsonConfig;
  let input = modulePlan?.configContent;
  if (defaults?.ignorePatterns.length) {
    input =
      withRouteTreeIgnores(
        input ?? fs.readFileSync(fullJsonConfigPath, 'utf8'),
        defaults.ignorePatterns,
        { replacesDefaults: true },
      ) ?? input;
  }
  let result;
  if (input === undefined) {
    result = mergeConfig(fullViteConfigPath, fullJsonConfigPath, configKey);
  } else {
    result = mergeConfigExpression(projectPath, fullViteConfigPath, input, configKey, {
      replace: defaults !== undefined,
    });
  }
  if (!result.updated) {
    warnMigration(
      `Failed to merge ${displayRelative(fullJsonConfigPath)} into ${displayRelative(fullViteConfigPath)}`,
      report,
    );
    infoMigration(
      `Please complete the merge manually and follow the instructions in the documentation: ${documentationUrl('/config/')}`,
      report,
    );
    return false;
  }

  let content = placeMergedBlock(fullViteConfigPath, result.content, configKey);
  try {
    if (configKey === 'lint') {
      const pendingMarker = pendingOxlintMigrationMarker(jsonConfigPath);
      content = content
        .split(/\r?\n/)
        .filter((line) => line !== pendingMarker)
        .join('\n');
    }
    if (modulePlan?.imports.length) {
      content = prependConfigLines(fullViteConfigPath, content, modulePlan.imports);
    }
    parseSource(fullViteConfigPath, content);
  } catch (error) {
    warnMigration(
      `Failed to merge ${displayRelative(fullJsonConfigPath)} into ${displayRelative(fullViteConfigPath)}: ${String(error)}`,
      report,
    );
    return false;
  }

  if (
    preserveExisting &&
    configKey === 'pack' &&
    !exportedConfigGuaranteesPack(fullViteConfigPath, content)
  ) {
    warnMigration(
      `Failed to merge ${displayRelative(fullJsonConfigPath)} into ${displayRelative(fullViteConfigPath)}`,
      report,
    );
    infoMigration(
      `Please complete the merge manually and follow the instructions in the documentation: ${documentationUrl('/config/')}`,
      report,
    );
    return false;
  }

  const originalViteConfig = fs.readFileSync(fullViteConfigPath, 'utf8');
  const writtenModules: Array<string> = [];
  try {
    for (const [filename, module] of modulePlan?.modules ?? []) {
      const descriptor = fs.openSync(filename, 'wx');
      writtenModules.push(filename);
      try {
        fs.writeFileSync(descriptor, module.content);
      } finally {
        fs.closeSync(descriptor);
      }
    }
    fs.writeFileSync(fullViteConfigPath, content);
    const keepsJsonConfig = followsSpread(fullViteConfigPath, configKey);
    if (keepsJsonConfig && configKey === 'pack') {
      // Later runs must not merge the file again.
      const marker = mergedConfigMarker(fullJsonConfigPath, projectPath);
      content = prependConfigLines(fullViteConfigPath, content, [marker]);
      fs.writeFileSync(fullViteConfigPath, content);
    }
    // The caller of a deferred removal does the same check.
    if (!deferRemoval && !keepsJsonConfig) {
      fs.unlinkSync(fullJsonConfigPath);
    }
  } catch (error) {
    for (const filename of writtenModules) {
      fs.unlinkSync(filename);
    }
    fs.writeFileSync(fullViteConfigPath, originalViteConfig);
    throw error;
  }
  for (const [filename, module] of modulePlan?.modules ?? []) {
    module.file.modulePath = filename;
  }
  merged?.set(fullJsonConfigPath, fullViteConfigPath);
  warnSpread(fullViteConfigPath, configKey, report, fullJsonConfigPath);
  if (report) {
    report.mergedConfigCount++;
  }
  if (!silent) {
    promptLog.success(
      `✔ Merged ${displayRelative(fullJsonConfigPath)} into ${displayRelative(fullViteConfigPath)}`,
    );
  }
  return true;
}

/**
 * Merge a staged config object into vite.config.ts as `staged: { ... }`.
 * Writes the config to a temp JSON file, calls mergeJsonConfig NAPI, then cleans up.
 * `isDefault` is `true` for the Vite+ rules, which must not replace the rules of a shared config.
 * `filename` is the file of the rules, which stays if a spread can also set `staged`.
 */
export function mergeStagedConfigToViteConfig(
  projectPath: string,
  stagedConfig: JsonObject,
  silent = false,
  report?: MigrationReport,
  { isDefault = false, filename }: { isDefault?: boolean; filename?: string } = {},
): boolean {
  const configs = detectConfigs(projectPath);
  const viteConfig = ensureViteConfig(projectPath, configs, silent, report);
  const fullViteConfigPath = path.join(projectPath, viteConfig);

  // Write staged config to a temp JSON file for mergeJsonConfig NAPI
  const tempJsonPath = path.join(projectPath, '.staged-config-temp.json');
  fs.writeFileSync(tempJsonPath, JSON.stringify(stagedConfig, null, 2));

  let result;
  try {
    result = mergeJsonConfig(fullViteConfigPath, tempJsonPath, 'staged');
  } finally {
    fs.unlinkSync(tempJsonPath);
  }

  if (result.updated) {
    if (isDefault) {
      fs.writeFileSync(fullViteConfigPath, result.content);
    } else {
      fs.writeFileSync(
        fullViteConfigPath,
        placeMergedBlock(fullViteConfigPath, result.content, 'staged'),
      );
      warnSpread(
        fullViteConfigPath,
        'staged',
        report,
        filename && path.join(projectPath, filename),
      );
    }
    rewriteViteConfigArgs(projectPath, report);
    if (report) {
      report.mergedStagedConfigCount++;
    }
    if (!silent) {
      promptLog.success(`✔ Merged staged config into ${displayRelative(fullViteConfigPath)}`);
    }
    return true;
  } else {
    warnMigration(
      `Failed to merge staged config into ${displayRelative(fullViteConfigPath)}`,
      report,
    );
    infoMigration(
      `Please add staged config to ${displayRelative(fullViteConfigPath)} manually, see ${documentationUrl('/guide/migrate#lint-staged')}`,
      report,
    );
    return false;
  }
}

/**
 * Check if vite.config.ts already has a `staged` config key.
 */
export function hasStagedConfigInViteConfig(projectPath: string): boolean {
  const configs = detectConfigs(projectPath);
  if (!configs.viteConfig) {
    return false;
  }
  return hasConfigBlock(path.join(projectPath, configs.viteConfig), 'staged');
}

/**
 * Return the Vite config if it sets `staged` to a value that is not written in place, such as a
 * variable, a call, or a condition. Such a value can be `undefined`, and then `vp staged` fails.
 */
export function findUncertainStagedConfig(projectPath: string): string | undefined {
  const { viteConfig } = detectConfigs(projectPath);
  if (!viteConfig || !hasStagedConfigInViteConfig(projectPath)) {
    return undefined;
  }
  const viteConfigPath = path.join(projectPath, viteConfig);
  let isUncertain = false;
  try {
    const editor = new SourceEditor(viteConfigPath, fs.readFileSync(viteConfigPath, 'utf8'));
    editor.visit({
      Property(property) {
        if (propertyName(property.key) === 'staged' && isConfigProperty(editor, property)) {
          isUncertain ||= !hasStagedRules(unwrapTypeExpression(property.value));
        }
      },
    });
  } catch {
    // The config may use syntax the static parser does not support.
  }
  return isUncertain ? viteConfig : undefined;
}

function hasStagedRules(value: Node): boolean {
  return value.type === 'ObjectExpression'
    ? value.properties.length > 0
    : value.type === 'ArrowFunctionExpression' || value.type === 'FunctionExpression';
}

/** Whether the property belongs to an exported object or one that `defineConfig` gets or returns. */
function isConfigProperty(editor: SourceEditor, property: Node): boolean {
  let node = editor.parent(property);
  while (node) {
    switch (node.type) {
      case 'ExportDefaultDeclaration':
        return true;
      case 'CallExpression':
        return node.callee.type === 'Identifier' && node.callee.name === 'defineConfig';
      // The object is a part of another value, such as a plugin.
      case 'Property':
      case 'ArrayExpression':
      case 'SpreadElement':
      case 'VariableDeclarator':
        return false;
      default:
        node = editor.parent(node);
    }
  }
  return false;
}

/**
 * Wrap safe inline Vite plugin arrays with lazyPlugins so check/lint/fmt do not
 * eagerly execute plugin factories while loading vite.config.ts.
 */
export function wrapLazyPluginsInViteConfig(
  projectPath: string,
  silent = false,
  report?: MigrationReport,
): void {
  const configs = detectConfigs(projectPath);
  if (!configs.viteConfig) {
    return;
  }

  const viteConfigPath = path.join(projectPath, configs.viteConfig);
  const result = wrapLazyPlugins(viteConfigPath);
  if (!result.updated) {
    return;
  }

  fs.writeFileSync(viteConfigPath, result.content);
  if (report) {
    report.wrappedPluginConfigCount++;
  }
  if (!silent) {
    promptLog.success(
      `✔ Wrapped inline Vite plugins with lazyPlugins in ${displayRelative(viteConfigPath)}`,
    );
  }
}

/**
 * Move `env`, `untrackedEnv`, `input`, and `output` from the top level of
 * each `run.tasks` entry into its `cache` object, as Vite Task requires.
 * Tasks that need manual changes are warned about, or collected into
 * `manualWarnings` when the caller reports them later.
 */
export function migrateTaskCacheConfigInViteConfig(
  projectPath: string,
  silent = false,
  report?: MigrationReport,
  manualWarnings?: Array<string>,
): boolean {
  const configs = detectConfigs(projectPath);
  if (!configs.viteConfig) {
    return false;
  }

  const viteConfigPath = path.join(projectPath, configs.viteConfig);
  const result = migrateTaskCacheConfig(viteConfigPath);
  if (result.manualTasks.length > 0) {
    const tasks = result.manualTasks.map((task) => `\`${task}\``).join(', ');
    const warning = `${displayRelative(viteConfigPath)}: Move \`env\`, \`untrackedEnv\`, \`input\`, and \`output\` under \`cache\` manually in ${
      result.manualTasks.length === 1 ? 'task' : 'tasks'
    } ${tasks}; ${result.manualTasks.length === 1 ? 'it was' : 'they were'} left unchanged. See ${documentationUrl('/config/run#cache')}`;
    if (manualWarnings) {
      manualWarnings.push(warning);
    } else {
      warnMigration(warning, report);
    }
  }
  if (!result.updated) {
    return false;
  }

  fs.writeFileSync(viteConfigPath, result.content);
  if (report) {
    report.migratedTaskCacheConfigCount++;
  }
  if (!silent) {
    promptLog.success(
      `✔ Moved task cache settings under \`cache\` in ${displayRelative(viteConfigPath)}`,
    );
  }
  return true;
}

function importRuleEnabled(rules: OxlintConfig['rules']): boolean | undefined {
  const rule = rules?.[PREFER_VITE_PLUS_IMPORTS_RULE];
  const severity = Array.isArray(rule) ? rule[0] : rule;
  switch (severity) {
    case undefined:
      return undefined;
    case 0:
    case 'off':
    case 'allow':
      return false;
    case 1:
    case 2:
    case 'warn':
    case 'error':
    case 'deny':
      return true;
    default:
      throw new Error(
        `Invalid severity for ${PREFER_VITE_PLUS_IMPORTS_RULE}: ${JSON.stringify(rule)}`,
      );
  }
}

export function warnUnresolvedImportRuleConfig(report?: MigrationReport): void {
  warnMigration(
    'Could not load lint configuration in an isolated process. Skipped Vite/Vitest import rewrites; fix the config and re-run `vp migrate`.',
    report,
  );
}

/**
 * Read the import rule before migration merges or removes lint configs.
 * Return null if the worker cannot load the project config.
 */
export async function tryResolveImportRuleConfig(projectPath: string): Promise<string | null> {
  const extracted = readStaticLintConfig(projectPath);
  let lint: OxlintConfig | undefined;
  if (typeof extracted === 'string') {
    const parsed = parseJsonValue(extracted);
    if (isObjectValue(parsed)) {
      lint = parsed;
    }
  } else {
    try {
      lint = await readLintConfigInWorker(projectPath);
    } catch {
      return null;
    }
  }
  if (!lint) {
    const filename = detectOxlintConfig(projectPath);
    if (filename) {
      try {
        lint = resolveOxlintConfigExtends(path.join(projectPath, filename)).config;
      } catch {
        // The config migration reports and preserves unresolved JSON configs.
      }
    }
  }

  const layers = lint ? oxlintConfigLayers(lint) : [];
  const enabled = layers.reduce(
    (previous, layer) => importRuleEnabled(layer.rules) ?? previous,
    true,
  );
  const overrides = [];
  for (const layer of layers) {
    for (const override of layer.overrides ?? []) {
      const overrideEnabled = importRuleEnabled(override.rules);
      if (overrideEnabled !== undefined) {
        overrides.push({
          files: override.files,
          excludeFiles: override.excludeFiles ?? [],
          enabled: overrideEnabled,
        });
      }
    }
  }
  return JSON.stringify({ enabled, overrides });
}

/** Preserve imports if the last attempt to read the rule fails. */
export async function resolveImportRuleConfig(
  projectPath: string,
  report?: MigrationReport,
): Promise<string> {
  const config = await tryResolveImportRuleConfig(projectPath);
  if (config !== null) {
    return config;
  }
  warnUnresolvedImportRuleConfig(report);
  return DISABLED_IMPORT_RULE_CONFIG;
}

/** Rewrite toolchain imports throughout the project and record the results. */
export function rewriteAllImports(
  projectPath: string,
  silent = false,
  report?: MigrationReport,
  options: {
    preserveNuxtVitestImports?: boolean;
    // Capture package owners before migration removes oxlint from their manifests.
    oxlintOwnerDirs?: Array<string>;
    importRuleConfig?: string;
    // Packages that migration covers. Others keep their `oxfmt` dependency and imports.
    projectPaths?: Array<string>;
    // Collects pack options to migrate by hand instead of adding them to the report.
    manualWarnings?: Array<string>;
  } = {},
): boolean {
  const declarationPlan = planVitestDeclarations(projectPath, options);
  const result = rewriteImportsInDirectory(
    projectPath,
    options.preserveNuxtVitestImports ?? true,
    options.oxlintOwnerDirs ?? [],
    options.importRuleConfig,
    options.projectPaths,
    declarationPlan.kept,
  );
  const modified = result.modifiedFiles.length;
  const preserved = result.preservedVitestFiles.length;
  const errors = result.errors.length;

  const warnings = [
    ...declarationPlan.warnings,
    ...result.warnings.map(
      ({ path: filePath, message }) => `${displayRelative(filePath)}: ${message}`,
    ),
  ];
  for (const warning of warnings) {
    if (options.manualWarnings) {
      options.manualWarnings.push(warning);
    } else {
      warnMigration(warning, report);
    }
  }

  if (report) {
    report.rewrittenImportFileCount += modified;
    report.preservedUpstreamVitestImportFileCount += preserved;
    report.rewrittenImportErrors.push(
      ...result.errors.map((error) => ({
        path: displayRelative(error.path),
        message: error.message,
      })),
    );
  }

  if (!silent && modified > 0) {
    promptLog.success(`Rewrote imports in ${modified === 1 ? 'one file' : `${modified} files`}`);
    promptLog.info(result.modifiedFiles.map((file) => `  ${displayRelative(file)}`).join('\n'));
  }

  if (errors > 0) {
    if (report) {
      warnMigration(
        `${errors === 1 ? 'one file had an error' : `${errors} files had errors`} while rewriting imports`,
        report,
      );
    } else {
      promptLog.warn(`⚠ ${errors === 1 ? 'one file had an error' : `${errors} files had errors`}:`);
      for (const error of result.errors) {
        promptLog.error(`  ${displayRelative(error.path)}: ${error.message}`);
      }
    }
  }
  return modified > 0;
}

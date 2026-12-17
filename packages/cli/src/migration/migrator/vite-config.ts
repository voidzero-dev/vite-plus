import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ImportDeclaration, ObjectExpression } from '@oxc-project/types';
import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import { stripComments } from 'jsonc-parser';
import { braceExpand, minimatch } from 'minimatch';
import type { OxlintConfig } from 'oxlint';

import {
  analyzeMigrationSource,
  hasConfigKey,
  mergeJsonConfig,
  mergeTsdownConfig,
  migrateTaskCacheConfig,
  readStaticLintConfig,
  rewriteImportsInDirectory,
  rewriteScripts,
  upsertJsonConfig,
  wrapLazyPlugins,
} from '../../../binding/index.js';
import {
  createDefaultVitePlusLintConfig,
  ensureVitePlusImportRuleDefaults,
  PREFER_VITE_PLUS_IMPORTS_RULE,
} from '../../oxlint-plugin-config.ts';
import type { WorkspaceInfo, WorkspacePackage } from '../../types/index.ts';
import { BASEURL_TSCONFIG_WARNING, VITE_PLUS_NAME } from '../../utils/constants.ts';
import { documentationUrl } from '../../utils/documentation.ts';
import type { JsonValue } from '../../utils/json-value.ts';
import { parseJsonValue, isObjectValue } from '../../utils/json-value.ts';
import type { JsonObject } from '../../utils/json.ts';
import { editJsonFile, isJsonFile, readJsonFile } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import { hasBaseUrlInTsconfig } from '../../utils/tsconfig.ts';
import { findViteConfigUp } from '../../utils/vite-config-lookup.ts';
import { findPackageJsonFilesFromPatterns } from '../../utils/workspace.ts';
import {
  isString,
  lookupProperty,
  objectProperty,
  parseSource,
  sameStaticValue,
} from '../ast-utils.ts';
import { readLintConfigInWorker } from '../compat/runner.ts';
import type { ConfigFiles } from '../detector.ts';
import { detectConfigs, detectOxlintConfig } from '../detector.ts';
import {
  collectInstalledPackageCounts,
  hasDirectVitePlusInstallEntry,
  oxlintMigrationMarker,
  prepareOxlintConfigs,
  removeMigratedOxlintConfigs,
  resolveOxlintConfigExtends,
  prepareOxlintConfigModules,
  sanitizeMigratedOxlintConfig,
  sanitizeInheritedJsPlugins,
  scriptRulesYamlForPackage,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import { importedName, SourceEditor } from '../vitest-v5/ast.ts';
import { exportedConfigObjects } from '../vitest-v5/config-object.ts';
import type { OxlintConfigMigration, OxlintModulePlan, PreparedOxlintConfigs } from './shared.ts';
import {
  packageDeclaresRuntimeDependency,
  readPackageJsonIfExists,
  rewriteScriptMap,
} from './shared.ts';
import {
  DISABLED_IMPORT_RULE_CONFIG,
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

function oxlintConfigLayers(config: OxlintConfig): Array<OxlintConfig> {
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
    if (!viteConfigPath || !hasConfigKey(viteConfigPath, 'staged')) {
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
      if (!mergeStagedConfigToViteConfig(projectPath, finalConfig, true, report)) {
        // Merge failed — preserve the original config file so the user doesn't lose their rules
        continue;
      }
      if (!importingConfigPath) {
        fs.unlinkSync(configPath);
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
function ensureViteConfig(
  projectPath: string,
  configs: ConfigFiles,
  silent = false,
  report?: MigrationReport,
  useDefineConfig = true,
): string {
  if (!configs.viteConfig) {
    configs.viteConfig = 'vite.config.ts';
    const viteConfigPath = path.join(projectPath, configs.viteConfig);
    const source = useDefineConfig
      ? `import { defineConfig } from '${VITE_PLUS_NAME}';\n\nexport default defineConfig({});\n`
      : 'export default {};\n';
    fs.writeFileSync(viteConfigPath, source);
    if (report) {
      report.createdViteConfigCount++;
    }
    if (!silent) {
      promptLog.success(`✔ Created vite.config.ts in ${displayRelative(viteConfigPath)}`);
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

function tryConfigImports(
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

function matchesRelativeConfigPath(specifier: string, jsonConfig: string): boolean {
  let trimmed = specifier.replaceAll('\\', '/');
  while (trimmed.startsWith('./')) {
    trimmed = trimmed.slice(2);
  }
  return trimmed === jsonConfig;
}

function isStringLiteralNode(
  node: JsonValue | undefined,
): node is { type: 'Literal'; value: string } {
  return isObjectValue(node) && node.type === 'Literal' && typeof node.value === 'string';
}

function astReferencesJsonConfig(node: JsonValue | undefined, jsonConfig: string): boolean {
  if (Array.isArray(node)) {
    return node.some((item) => astReferencesJsonConfig(item, jsonConfig));
  }
  if (!isObjectValue(node)) {
    return false;
  }
  const type = node.type;
  if (
    (type === 'ImportDeclaration' || type === 'ImportExpression') &&
    isStringLiteralNode(node.source) &&
    matchesRelativeConfigPath(node.source.value, jsonConfig)
  ) {
    return true;
  }
  if (type === 'CallExpression' && Array.isArray(node.arguments)) {
    for (const arg of node.arguments) {
      if (isStringLiteralNode(arg) && matchesRelativeConfigPath(arg.value, jsonConfig)) {
        return true;
      }
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') {
      continue;
    }
    if (astReferencesJsonConfig(value, jsonConfig)) {
      return true;
    }
  }
  return false;
}

function viteConfigReferencesJsonFile(
  filename: string,
  source: string,
  jsonConfig: string,
): boolean {
  try {
    const analysis = parseJsonValue(analyzeMigrationSource(filename, source));
    const astNode =
      isObjectValue(analysis) && isObjectValue(analysis.ast) ? analysis.ast.node : undefined;
    return astReferencesJsonConfig(astNode, jsonConfig);
  } catch {
    // CommonJS configs with top-level `return` cannot be parsed as modules;
    // conservatively preserve the JSON file if its filename appears in source.
    return source.includes(jsonConfig);
  }
}

export type ExistingOxcConfigPreserveReason = 'referenced' | 'migrated' | 'existing-config';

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

export function getExistingOxcConfigPreserveReason(
  fullViteConfigPath: string,
  jsonConfig: string,
  configKey: 'lint' | 'fmt',
): ExistingOxcConfigPreserveReason | undefined {
  // Check live imports, require(), and file-read references before `hasConfigKey`
  // so standalone configs loaded via CommonJS `require('./.oxfmtrc.json')`,
  // `createRequire`, or opaque callback variables are never deleted out from
  // under `vite.config.*`.
  const viteConfigSource = fs.readFileSync(fullViteConfigPath, 'utf8');
  if (viteConfigReferencesJsonFile(fullViteConfigPath, viteConfigSource, jsonConfig)) {
    return 'referenced';
  }
  if (!hasConfigKey(fullViteConfigPath, configKey)) {
    return undefined;
  }
  const projectPath = path.dirname(fullViteConfigPath);
  if (
    configKey === 'lint' &&
    hasMigratedOxlintMarker(viteConfigSource, path.join(projectPath, jsonConfig), projectPath)
  ) {
    return 'migrated';
  }
  if (tryReadInjectedDefaults(fullViteConfigPath, configKey)) {
    return undefined;
  }
  return 'existing-config';
}

function shouldPreserveExistingOxcConfig(
  fullViteConfigPath: string,
  viteConfig: string,
  fullJsonConfigPath: string,
  jsonConfig: string,
  configKey: 'lint' | 'fmt',
  silent: boolean,
  report?: MigrationReport,
): boolean {
  const reason = getExistingOxcConfigPreserveReason(fullViteConfigPath, jsonConfig, configKey);
  if (reason === 'referenced') {
    if (!silent) {
      promptLog.info(
        `Preserved ${displayRelative(fullJsonConfigPath)} because ${viteConfig} imports it`,
      );
    }
    return true;
  }
  if (reason === 'migrated') {
    return true;
  }
  if (reason === 'existing-config') {
    warnMigration(
      `Preserved ${displayRelative(fullJsonConfigPath)} because ${viteConfig} already has a ${configKey} config. Merge it manually.`,
      report,
    );
    return true;
  }
  return false;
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

function hasConfigKeyInContent(content: string, configKey: string): boolean {
  const tempPath = path.join(os.tmpdir(), `vite-plus-config-${randomUUID()}.ts`);
  fs.writeFileSync(tempPath, content);
  try {
    return hasConfigKey(tempPath, configKey);
  } finally {
    fs.rmSync(tempPath, { force: true });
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
  options?: { preserveExisting?: boolean },
): boolean {
  const configs = detectConfigs(projectPath);
  if (!configs.tsdownConfig || packageDeclaresRuntimeDependency(projectPath, 'tsdown')) {
    return false;
  }
  const preserveExisting = options?.preserveExisting === true;
  const createdViteConfig = !configs.viteConfig;
  const viteConfig = ensureViteConfig(projectPath, configs, silent, report);

  const fullViteConfigPath = path.join(projectPath, viteConfig);
  const fullTsdownConfigPath = path.join(projectPath, configs.tsdownConfig);

  // For JSON files, merge content directly and delete the file
  if (configs.tsdownConfig.endsWith('.json')) {
    const merged = mergeAndRemoveJsonConfig(
      projectPath,
      viteConfig,
      configs.tsdownConfig,
      'pack',
      silent,
      report,
      undefined,
      false,
      preserveExisting,
    );
    return preserveExisting ? merged : createdViteConfig || !fs.existsSync(fullTsdownConfigPath);
  }

  // For TS/JS files, import the config file
  const tsdownRelativePath = `./${configs.tsdownConfig}`;
  // Do not prepend a second `pack` key when the config is already wired under
  // a different local import name. If a pack config exists but does not import
  // this tsdown config, leave both files untouched and keep the manual follow-up.
  if (hasConfigKey(fullViteConfigPath, 'pack')) {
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
  // Native `mergeTsdownConfig` prepends the import even when the config's export
  // shape is not recognized (e.g. `const options = ...; export default options;`).
  // Only write the file when `pack` was actually wired into the exported config.
  const wiredPackConfig = result.updated && hasConfigKeyInContent(result.content, 'pack');
  if (wiredPackConfig) {
    fs.writeFileSync(fullViteConfigPath, result.content);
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
  const skipOxlint =
    !!oxlintConfig &&
    !!existingViteConfig &&
    !!existingViteConfigPath &&
    options?.preserveExistingLint === true &&
    shouldPreserveExistingOxcConfig(
      existingViteConfigPath,
      existingViteConfig,
      path.join(projectPath, oxlintConfig),
      oxlintConfig,
      'lint',
      silent,
      report,
    );
  const skipOxfmt =
    !!oxfmtConfig &&
    !!existingViteConfig &&
    !!existingViteConfigPath &&
    options?.preserveExistingFmt === true &&
    shouldPreserveExistingOxcConfig(
      existingViteConfigPath,
      existingViteConfig,
      path.join(projectPath, oxfmtConfig),
      oxfmtConfig,
      'fmt',
      silent,
      report,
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
    );
  }
  if (oxfmtConfig && !skipOxfmt) {
    // merge oxfmt config into vite.config.ts
    mergeAndRemoveJsonConfig(projectPath, viteConfig, oxfmtConfig, 'fmt', silent, report);
  }
}

function pendingOxlintMigrationMarker(filename: string): string {
  return `// vp migrate: pending ${encodeURIComponent(path.basename(filename))}.`;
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
  let updated = false;
  for (const [filename, migration] of prepared.configs) {
    const projectPath = path.dirname(filename);
    const configs = detectConfigs(projectPath);
    const existingViteConfig = configs.viteConfig && path.join(projectPath, configs.viteConfig);
    const source = existingViteConfig ? fs.readFileSync(existingViteConfig, 'utf8') : '';
    const lines = source.split(/\r?\n/);
    if (existingViteConfig && hasConfigKey(existingViteConfig, 'lint')) {
      if (!(migration instanceof Error)) {
        const marker = oxlintMigrationMarker(filename, migration.file, workspaceRoot);
        migration.migrated = lines.includes(marker);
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
    );
    updated ||= !(migration instanceof Error) && migration.migrated === true;
  }
  return removeMigratedOxlintConfigs(prepared) || updated;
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
  if (oxlintJson.extends?.length && hasConfigKey(path.join(projectPath, viteConfig), 'lint')) {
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
  // A pre-existing inheritance tree can declare JS plugins in another layer,
  // including local plugins whose namespace is only known at runtime. The
  // ESLint migration sanitizer cannot validate these rules independently.
  if (!oxlintJson.extends?.length) {
    sanitizeMigratedOxlintConfig(oxlintJson, availablePackages, report);
  } else {
    sanitizeInheritedJsPlugins(
      sourceConfig,
      availablePackages,
      path.dirname(file.filename),
      report,
    );
  }
  for (const layer of layers) {
    ensureSvelteRuneGlobals(layer);
  }
  const hasInheritedImportRule = layers.some(
    (layer) => layer.rules?.[PREFER_VITE_PLUS_IMPORTS_RULE] !== undefined,
  );
  const normalizedOxlintConfig = ensureVitePlusImportRuleDefaults(oxlintJson);
  if (hasInheritedImportRule && oxlintJson.rules?.[PREFER_VITE_PLUS_IMPORTS_RULE] === undefined) {
    // Keep the shared rule live: copying its value into the root would mask later edits.
    delete normalizedOxlintConfig.rules?.[PREFER_VITE_PLUS_IMPORTS_RULE];
  }
  try {
    const plan: OxlintModulePlan =
      file.shared || file.extends.length > 0
        ? prepareOxlintConfigModules(
            file,
            normalizedOxlintConfig,
            path.join(projectPath, viteConfig),
            workspaceRoot ?? projectPath,
          )
        : {
            configContent: JSON.stringify(normalizedOxlintConfig, null, 2),
            imports: [],
            modules: new Map(),
          };
    if (preparedOxlintConfigs) {
      plan.completionMarker = oxlintMigrationMarker(
        fullOxlintPath,
        file,
        workspaceRoot ?? projectPath,
      );
    }
    migration.migrated = mergeAndRemoveJsonConfig(
      projectPath,
      viteConfig,
      oxlintConfig,
      'lint',
      silent,
      report,
      plan,
      preparedOxlintConfigs !== undefined,
      preserveExisting,
    );
    if (!migration.migrated) {
      recordPendingMigration();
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
  // An unresolved JSON inheritance tree needs manual attention. Do not mask it
  // with a new lint block, which would also prevent a later migration retry.
  const configs = detectConfigs(projectPath);
  if (configs.oxlintConfig) {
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

function usesTanStackRouter(dependencies?: ReadonlySet<string>): boolean {
  return ['@tanstack/react-start', '@tanstack/solid-start', '@tanstack/router-plugin'].some(
    (name) => dependencies?.has(name),
  );
}

export function injectFmtDefaults(
  projectPath: string,
  silent = false,
  report?: MigrationReport,
  directDependencies?: ReadonlySet<string>,
): void {
  const defaults = usesTanStackRouter(directDependencies)
    ? { ignorePatterns: [TANSTACK_ROUTE_TREE] }
    : {};
  injectConfigDefaults(projectPath, 'fmt', defaults, {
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
      key === 'fmt' ? configs.oxfmtConfig : configs.oxlintConfig || hasBaseUrlInTsconfig(rootDir)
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
      ensureViteConfig(rootDir, configs, silent, report, hasDirectVitePlusInstallEntry(pkg));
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
  if (configs.viteConfig && hasConfigKey(path.join(projectPath, configs.viteConfig), configKey)) {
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
 * Keep the generated route tree paths so the new settings can inherit them.
 */
export function readInjectedDefaults(
  viteConfigPath: string,
  configKey: string,
): { ignorePatterns: Array<string> } | undefined {
  if (configKey !== 'fmt' && configKey !== 'lint') {
    return undefined;
  }
  const value = existingConfigValue(viteConfigPath, configKey);
  if (!value) {
    return undefined;
  }
  try {
    const existing = findInjectedBlock(viteConfigPath, value.source, value.start);
    if (!existing) {
      return undefined;
    }
    const patterns = objectProperty(existing, 'ignorePatterns')?.value;
    const ignorePatterns: Array<string> = [];
    if (patterns) {
      if (patterns.type !== 'ArrayExpression' || !patterns.elements.length) {
        return undefined;
      }
      for (const entry of patterns.elements) {
        if (!isString(entry) || !isRouteTreePath(entry.value)) {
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
    const expected = parseConfigObject(
      `(${JSON.stringify(patterns ? { ...defaults, ignorePatterns } : defaults)})`,
    );
    return expected && sameStaticValue(existing, expected) ? { ignorePatterns } : undefined;
  } catch {
    return undefined;
  }
}

/** The source text of the existing `configKey` value and where it starts in the file. */
function existingConfigValue(
  viteConfigPath: string,
  configKey: string,
): { source: string; start: number; text: string } | undefined {
  // Use the native writer to locate exactly the value it would replace.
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
  const [before, after] = marked;
  // Several config objects, an inserted key, or a shorthand property do not
  // yield one replaced value.
  if (
    marked.length !== 2 ||
    before.length + after.length > source.length ||
    !source.startsWith(before) ||
    !source.endsWith(after)
  ) {
    return undefined;
  }
  return {
    source,
    start: before.length,
    text: source.slice(before.length, source.length - after.length),
  };
}

// Both an exclusion and an explicit exception take precedence over our defaults.
function matchesRouteTree(route: string, pattern: string): boolean {
  return minimatch(route, pattern.replace(/^!?\/?/, ''), {
    dot: true,
    nonegate: true,
    matchBase: !pattern.includes('/'),
  });
}

function withRouteTreeIgnores(text: string, routes: ReadonlyArray<string>): string | undefined {
  const source = `(${text}\n)`;
  const config = parseConfigObject(source);
  if (!config) {
    return undefined;
  }
  const { property, unknown } = lookupProperty(config, 'ignorePatterns');
  if (unknown) {
    return undefined;
  }

  const patterns = property?.value;
  const existing = patterns?.type === 'ArrayExpression' ? patterns.elements.filter(isString) : [];
  const additions = routes.filter(
    (route) => !existing.some(({ value }) => matchesRouteTree(route, value)),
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
): boolean {
  const existing = existingConfigValue(viteConfigPath, configKey);
  if (!existing) {
    return false;
  }
  const updated = withRouteTreeIgnores(existing.text, routes);
  if (updated === undefined) {
    return false;
  }
  const { source, start, text } = existing;
  const content = source.slice(0, start) + updated + source.slice(start + text.length);
  fs.writeFileSync(viteConfigPath, content);
  return true;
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
): boolean {
  const fullViteConfigPath = path.join(projectPath, viteConfigPath);
  const fullJsonConfigPath = path.join(projectPath, jsonConfigPath);
  // Skip merge when the key is already present in vite.config.ts — the Rust
  // merge step always prepends, so without this guard a template that ships
  // both an inline `${configKey}:` block and a standalone JSON file (e.g.
  // create-fate's vite.config.ts + .oxfmtrc.jsonc) ends up with two of them.
  // AST-based check ignores comments, string-literal occurrences, and nested
  // keys (e.g. `plugins: [{ fmt: ... }]`).
  const keyExists = hasConfigKey(fullViteConfigPath, configKey);
  // A block of injected defaults is not a second copy of the JSON config. The
  // first `vp migrate` writes one even when ESLint stays, so a later `--full`
  // run must replace it with the converted config instead. Prettier takes the
  // same decision before its conversion, see `migratePrettierToOxfmt`.
  const defaults = keyExists ? readInjectedDefaults(fullViteConfigPath, configKey) : undefined;
  if (keyExists && !defaults) {
    const viteConfigSource = fs.readFileSync(fullViteConfigPath, 'utf8');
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
    if (!deferRemoval) {
      fs.unlinkSync(fullJsonConfigPath);
    }
    if (!silent) {
      promptLog.info(
        `${configKey} config already present in ${displayRelative(fullViteConfigPath)} — ${deferRemoval ? 'deferred removal of' : 'removed redundant'} ${displayRelative(fullJsonConfigPath)}`,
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
      ) ?? input;
  }
  let result;
  if (input === undefined) {
    result = mergeConfig(fullViteConfigPath, fullJsonConfigPath, configKey);
  } else {
    const tempDir = fs.mkdtempSync(path.join(projectPath, `.vite-plus-${configKey}-`));
    try {
      const tempConfig = path.join(tempDir, 'config.json');
      fs.writeFileSync(tempConfig, input);
      result = mergeConfig(fullViteConfigPath, tempConfig, configKey);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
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

  let content = result.content;
  try {
    if (configKey === 'lint') {
      const pendingMarker = pendingOxlintMigrationMarker(jsonConfigPath);
      content = content
        .split(/\r?\n/)
        .filter((line) => line !== pendingMarker)
        .join('\n');
    }
    if (modulePlan && (modulePlan.imports.length || modulePlan.completionMarker)) {
      const offset = configImportOffset(fullViteConfigPath, content);
      const prefix = [modulePlan.completionMarker, ...modulePlan.imports]
        .filter(Boolean)
        .join('\n');
      const header = content.slice(0, offset);
      content =
        header +
        (offset && !header.endsWith('\n') ? '\n' : '') +
        prefix +
        '\n' +
        content.slice(offset);
    }
    parseSource(fullViteConfigPath, content);
  } catch (error) {
    warnMigration(
      `Failed to merge ${displayRelative(fullJsonConfigPath)} into ${displayRelative(fullViteConfigPath)}: ${String(error)}`,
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
    if (!deferRemoval) {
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
 */
export function mergeStagedConfigToViteConfig(
  projectPath: string,
  stagedConfig: JsonObject,
  silent = false,
  report?: MigrationReport,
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
    fs.writeFileSync(fullViteConfigPath, result.content);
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
  return hasConfigKey(path.join(projectPath, configs.viteConfig), 'staged');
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
  } = {},
): boolean {
  const result = rewriteImportsInDirectory(
    projectPath,
    options.preserveNuxtVitestImports ?? true,
    options.oxlintOwnerDirs ?? [],
    options.importRuleConfig,
  );
  const modified = result.modifiedFiles.length;
  const preserved = result.preservedVitestFiles.length;
  const errors = result.errors.length;

  for (const warning of result.warnings) {
    warnMigration(`${displayRelative(warning.path)}: ${warning.message}`, report);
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

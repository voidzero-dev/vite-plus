import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { styleText } from 'node:util';

import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import type { ExternalPluginEntry, OxlintConfig } from 'oxlint';

import {
  hasConfigKey,
  keepsPrettier,
  readLiteralConfig,
  removeConfigKey,
  rewritePrettier,
} from '../../../binding/index.js';
import type { WorkspacePackage } from '../../types/index.ts';
import { cancelAndExit, confirm as promptConfirm } from '../../utils/cli-prompts.ts';
import { getVpCommand, runCommandSilently } from '../../utils/command.ts';
import type { JsonValue } from '../../utils/json-value.ts';
import { isObjectValue, isPlainObject } from '../../utils/json-value.ts';
import { editJsonFile, isJsonFile, readJsonFile, writeJsonFile } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import { getSilentSpinner, getSpinner } from '../../utils/spinner.ts';
import { findViteConfig } from '../../utils/vite-config-lookup.ts';
import { detectWorkspace } from '../../utils/workspace.ts';
import {
  PRETTIER_CONFIG_FILES,
  PRETTIER_PACKAGE_JSON_CONFIG,
  detectConfigs,
  detectOxlintConfig,
} from '../detector.ts';
import {
  appendRouteTreeIgnores,
  collectInstalledPackageCounts,
  collectWorkspaceDirs,
  createEsmViteConfig,
  getWorkspaceProjectPaths,
  keepImportedDevDependencies,
  readInjectedDefaults,
  removeEslintPeers,
  rewriteToolLintStagedConfigFiles,
  sourceTreeMatches,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import type { DependencyBag } from './shared.ts';
import {
  CODE_EXTENSIONS,
  LINT_STAGED_JSON_CONFIG_FILES,
  PRETTIER_ESLINT_PLUGIN,
  removeMigratedConfigFile,
  removeReplacedDevDependency,
  RETENTION_SCAN_SKIP_DIRS,
  rewritePackageScriptFields,
  warnMigration,
} from './shared.ts';

// `prettier`, the official scope, and plugins and shareable configs with or without a scope.
const PRETTIER_PACKAGE_RE =
  /^(?:prettier$|@prettier\/|(?:@[^/]+\/)?prettier-(?:plugin|config)-|@[^/]+\/prettier-(?:plugin|config)$)/;

/**
 * Whether a package only supports Prettier, so that it has no use without it. `@types/<X>` counts as `<X>`.
 * Tools that run Prettier themselves, such as `eslint-plugin-prettier` and `pretty-quick`, do not match.
 */
function isPrettierEcosystemDep(name: string): boolean {
  return PRETTIER_PACKAGE_RE.test(name.replace(/^@types\//, ''));
}

const PRETTIER_RULE_DISABLE_RE =
  /\b(?:eslint|oxlint)-disable(?:(?!--|\*\/)[^\n])*?[\s,]prettier\/prettier\b/;

export function detectPrettierProject(projectPath: string, packages?: Array<WorkspacePackage>) {
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return { hasDependency: false };
  }
  const pkg = readJsonFile(packageJsonPath) as {
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  let hasDependency = !!(pkg.devDependencies?.prettier || pkg.dependencies?.prettier);
  const configs = detectConfigs(projectPath);
  const configFile = configs.prettierConfig;

  // If root doesn't have prettier dependency, check workspace packages
  if (!hasDependency && packages) {
    for (const wp of packages) {
      const pkgJsonPath = path.join(projectPath, wp.path, 'package.json');
      if (!fs.existsSync(pkgJsonPath)) {
        continue;
      }
      const wpPkg = readJsonFile(pkgJsonPath) as {
        devDependencies?: Record<string, string>;
        dependencies?: Record<string, string>;
      };
      if (wpPkg.devDependencies?.prettier || wpPkg.dependencies?.prettier) {
        hasDependency = true;
        break;
      }
    }
  }

  return { hasDependency, configFile };
}

/**
 * Oxfmt lists conversion notes under "Please review:" on stderr after a successful migration.
 * The `printWidth` note reports a default that Oxfmt kept, so it can be omitted.
 */
function extractReviewNotes(output: Buffer): string | undefined {
  const lines = output.toString().replaceAll('\r\n', '\n').split('\n');
  const start = lines.findIndex((line) => line.trim() === 'Please review:');
  if (start === -1) {
    return undefined;
  }
  const listIndent = lines[start + 1]?.search(/\S/) ?? 0;
  const notes: Array<string> = [];
  let isStaticEvaluationNote = false;
  let hasUnmigratedSettings = false;
  for (const line of lines.slice(start + 1)) {
    // The list ends at the first line not indented under it. A JS Prettier
    // config that Oxfmt evaluated can print its own output after the list.
    const indent = line.search(/\S/);
    if (indent <= 0) {
      break;
    }
    const note = line.trimEnd();
    const noteText = note.slice(indent);
    if (indent <= listIndent) {
      isStaticEvaluationNote = /^- `[^`]+` was evaluated and migrated as static values,/.test(
        noteText,
      );
      if (
        /^- "printWidth" is not set in Prettier config, defaulting to \d+ \(Oxfmt default: \d+\)$/.test(
          noteText,
        )
      ) {
        continue;
      }
    }
    hasUnmigratedSettings ||= !isStaticEvaluationNote;

    const summaryLine =
      isStaticEvaluationNote && noteText === 'port it to `oxfmt.config.ts` manually if needed'
        ? note.replace('`oxfmt.config.ts`', 'the `fmt` block in `vite.config.*`')
        : note;
    notes.push(`  ${summaryLine}`);
  }
  if (notes.length === 0) {
    return undefined;
  }
  const heading = hasUnmigratedSettings
    ? 'Oxfmt did not migrate some Prettier settings:'
    : 'Review the migrated Prettier configuration:';
  return [heading, ...notes].join('\n');
}

/**
 * Run `vp fmt --migrate=prettier` step with graceful error handling.
 * Unsupported config formats are skipped; other errors still fail migration.
 */
async function runPrettierMigrateStep(
  cwd: string,
  spinner: ReturnType<typeof getSpinner>,
  failMessage: string,
  manualHint: string,
): Promise<{ status: 'migrated' | 'skipped' | 'failed'; reviewNotes?: string }> {
  try {
    const result = await runCommandSilently({
      ...getVpCommand(['fmt', '--migrate=prettier']),
      cwd,
      envs: process.env,
    });
    if (result.exitCode !== 0) {
      const stderr = result.stderr.toString().trim();
      // Oxfmt owns config loading. Keep Prettier when its config format is unsupported.
      const unsupportedConfig =
        stderr.includes('Failed to load Prettier config at:') &&
        (stderr.includes('YAML, JSON5 and TOML formats are not supported.') ||
          stderr.includes('Only JSON format is supported for `.prettierrc`.'));
      const existingOxfmtConfig = stderr.includes('Oxfmt config file already exists.');
      spinner.stop(
        unsupportedConfig || existingOxfmtConfig ? 'Prettier migration skipped' : failMessage,
      );
      if (stderr) {
        promptLog.warn(`⚠ ${stderr}`);
      }
      if (unsupportedConfig) {
        promptLog.info(
          'Keeping Prettier. Convert its config to JSON or JS and run `vp migrate --full` to migrate it later.',
        );
        return { status: 'skipped' };
      }
      if (existingOxfmtConfig) {
        promptLog.info(
          'Keeping Prettier. Move its options into the existing Oxfmt config manually, then remove Prettier.',
        );
        return { status: 'skipped' };
      }
      promptLog.info(manualHint);
      return { status: 'failed' };
    }
    return { status: 'migrated', reviewNotes: extractReviewNotes(result.stderr) };
  } catch {
    spinner.stop(failMessage);
    promptLog.info(manualHint);
    return { status: 'failed' };
  }
}

export async function migratePrettierToOxfmt(
  projectPath: string,
  interactive: boolean,
  prettierConfigFile?: string,
  packages?: Array<WorkspacePackage>,
  options?: { silent?: boolean; report?: MigrationReport; eslintMigrated?: boolean },
): Promise<'migrated' | 'skipped' | 'failed'> {
  const spinner = options?.silent ? getSilentSpinner() : getSpinner(interactive);

  // Step 1: Generate .oxfmtrc.json from Prettier config
  if (prettierConfigFile) {
    // `vp fmt --migrate` skips conversion if `fmt` exists. Remove recognized defaults first.
    const { viteConfig } = detectConfigs(projectPath);
    const viteConfigPath = viteConfig && path.join(projectPath, viteConfig);
    let originalViteConfig: string | undefined;
    let ignorePatterns: Array<string> | undefined;
    if (viteConfigPath && hasConfigKey(viteConfigPath, 'fmt')) {
      ignorePatterns = readInjectedDefaults(viteConfigPath, 'fmt')?.ignorePatterns;
      const withoutDefaults = ignorePatterns && removeConfigKey(viteConfigPath, 'fmt');
      if (!withoutDefaults?.updated) {
        const hasPlugin = collectInstalledPackageCounts(projectPath, packages).has(
          PRETTIER_ESLINT_PLUGIN,
        );
        warnMigration(
          `Kept Prettier because ${viteConfig} already has a fmt config. Move the Prettier options into it manually, then remove Prettier${hasPlugin ? `, the prettier/prettier lint rule, and ${PRETTIER_ESLINT_PLUGIN}, also from jsPlugins` : ''}.`,
          options?.report,
        );
        return 'skipped';
      }
      originalViteConfig = fs.readFileSync(viteConfigPath, 'utf8');
      fs.writeFileSync(viteConfigPath, withoutDefaults.content);
    }

    let tempPrettierConfig: string | undefined;

    // If config is in package.json, extract it to a temporary .prettierrc.json
    // so that `vp fmt --migrate=prettier` can read it
    if (prettierConfigFile === PRETTIER_PACKAGE_JSON_CONFIG) {
      const packageJsonPath = path.join(projectPath, 'package.json');
      const pkg = readJsonFile(packageJsonPath) as { prettier?: unknown };
      if (pkg.prettier) {
        tempPrettierConfig = path.join(projectPath, '.prettierrc.json');
        fs.writeFileSync(tempPrettierConfig, JSON.stringify(pkg.prettier, null, 2));
      } else {
        // Config disappeared between detection and migration — nothing to migrate
        return 'skipped';
      }
    }

    // `vp fmt --migrate` creates `vite.config.ts`.
    createEsmViteConfig(projectPath, true, options?.report);
    try {
      spinner.start('Migrating Prettier config to Oxfmt...');
      const result = await runPrettierMigrateStep(
        projectPath,
        spinner,
        'Prettier migration failed',
        'You can run `vp fmt --migrate=prettier` manually later',
      );
      if (result.status !== 'migrated') {
        if (viteConfigPath && originalViteConfig !== undefined) {
          fs.writeFileSync(viteConfigPath, originalViteConfig);
        }
        return result.status;
      }
      if (viteConfigPath && ignorePatterns?.length) {
        appendRouteTreeIgnores(viteConfigPath, 'fmt', ignorePatterns);
      }
      // The commit hook of an earlier migration that kept Prettier.
      if (
        viteConfigPath &&
        fs.readFileSync(viteConfigPath, 'utf8').includes('vp check --fix --no-fmt')
      ) {
        warnMigration(
          `${viteConfig} still runs vp check --fix --no-fmt. Remove --no-fmt to format staged files with Oxfmt.`,
          options?.report,
        );
      }
      spinner.stop('Prettier config migrated to .oxfmtrc.json');
      if (result.reviewNotes) {
        warnMigration(result.reviewNotes, options?.report);
      }
    } finally {
      if (tempPrettierConfig) {
        try {
          fs.unlinkSync(tempPrettierConfig);
        } catch {
          // A failed conversion may already have removed its temporary config.
        }
      }
    }
  }

  if (options?.report) {
    options.report.prettierMigrated = true;
  }

  // Step 2: Delete all prettier config files at root, unless ESLint or a kept command still uses them
  const workspace = { rootDir: projectPath, packages };
  const keptCommands = findKeptPrettierCommands(workspace);
  for (const { name, reason } of keptCommands) {
    warnMigration(
      `Kept prettier and its config for ${name}, because vp fmt ${reason}.`,
      options?.report,
    );
  }
  const eslintMigrated = options?.eslintMigrated ?? options?.report?.eslintMigrated;
  const eslintUsesPrettier = !eslintMigrated && isPrettierUsedByEslint(projectPath, packages);
  const keepPrettier = eslintUsesPrettier || keptCommands.length > 0;
  const sharedConfigs = keepPrettier
    ? new Set<string>()
    : removeSharedConfigCopies(
        workspace,
        prettierConfigFile === PRETTIER_PACKAGE_JSON_CONFIG,
        options?.report,
      );
  let pluginReplaced = false;
  if (eslintUsesPrettier) {
    warnMigration(
      `Kept prettier and its config because ESLint still uses them through ${PRETTIER_ESLINT_PLUGIN}. Oxfmt formats the code now, so turn off the prettier/prettier rule in the ESLint config, then remove them.`,
      options?.report,
    );
  } else {
    if (!keepPrettier) {
      deletePrettierConfigFiles(projectPath, options?.report, options?.silent);
    }
    pluginReplaced =
      !!eslintMigrated && removePrettierLintRule(projectPath, packages, options?.report);
  }

  // Step 3: Remove prettier dependencies that no file imports and rewrite prettier scripts
  const isReplaced = (dep: string) =>
    (!keepPrettier && isPrettierEcosystemDep(dep) && !sharedConfigs.has(dep)) ||
    (pluginReplaced && dep === PRETTIER_ESLINT_PLUGIN);
  const imported = keepImportedDevDependencies(
    workspace,
    'Prettier',
    isReplaced,
    options?.report,
    undefined,
    (names) => findPackagesLoadedByName(projectPath, names),
  );
  for (const dir of getWorkspaceProjectPaths(workspace)) {
    rewritePrettierPackageJson(path.join(dir, 'package.json'), isReplaced, imported.get(dir));
  }

  if (!collectInstalledPackageCounts(projectPath, packages).has(PRETTIER_ESLINT_PLUGIN)) {
    if (options?.report) {
      removeEslintPeers(PRETTIER_ESLINT_PLUGIN, options.report);
    }
  } else if (!eslintUsesPrettier) {
    warnMigration(
      `${PRETTIER_ESLINT_PLUGIN} is still installed. If a lint config turns on its prettier/prettier rule, turn it off, because the rule no longer finds the project's Prettier config.`,
      options?.report,
    );
  }

  // Step 4: Rewrite prettier references in lint-staged config files
  rewritePrettierLintStagedConfigFiles(projectPath, options?.report);

  // Step 5: Warn about .prettierignore if it exists
  const prettierIgnorePath = path.join(projectPath, '.prettierignore');
  if (fs.existsSync(prettierIgnorePath)) {
    warnMigration(
      `${displayRelative(prettierIgnorePath)} found — Oxfmt supports .prettierignore, but using the \`ignorePatterns\` option is recommended.`,
      options?.report,
    );
  }

  return 'migrated';
}

/** The file that a shared config in `package.json#prettier` loads, as Oxfmt resolves it. */
function resolveSharedConfig(dir: string, config: string): string | undefined {
  try {
    return createRequire(path.join(dir, 'package.json')).resolve(config);
  } catch {
    return undefined;
  }
}

/**
 * Workspace packages often repeat the shared config of the root in `package.json#prettier`.
 * The root `fmt` block replaces a copy that loads the same file, so remove it. Migration does
 * not convert other configs of workspace packages. Report the shared ones, and return their
 * packages to keep them.
 */
function removeSharedConfigCopies(
  workspace: { rootDir: string; packages?: Array<WorkspacePackage> },
  convertedPackageJson: boolean,
  report?: MigrationReport,
): Set<string> {
  const { rootDir } = workspace;
  const rootConfig =
    convertedPackageJson && readJsonFile(path.join(rootDir, 'package.json')).prettier;
  const rootConfigFile =
    typeof rootConfig === 'string' ? resolveSharedConfig(rootDir, rootConfig) : undefined;
  const users = new Map<string, Array<string>>();
  for (const dir of getWorkspaceProjectPaths(workspace)) {
    const packageJsonPath = path.join(dir, 'package.json');
    if (dir === rootDir || !fs.existsSync(packageJsonPath)) {
      continue;
    }
    editJsonFile<{ prettier?: unknown }>(packageJsonPath, (pkg) => {
      const config = pkg.prettier;
      if (typeof config !== 'string') {
        return undefined;
      }
      if (rootConfigFile && resolveSharedConfig(dir, config) === rootConfigFile) {
        delete pkg.prettier;
        return pkg;
      }
      users.set(config, [...(users.get(config) ?? []), displayRelative(packageJsonPath, rootDir)]);
      return undefined;
    });
  }
  for (const [config, files] of users) {
    warnMigration(
      `Kept the Prettier config ${config} of ${files.join(', ')}. Migration converts only the Prettier config in the workspace root.`,
      report,
    );
  }
  return new Set(
    Array.from(users.keys(), (config) => /^(?:@[^/]+\/)?[^/]+/.exec(config)?.[0] ?? config),
  );
}

const PRETTIER_CONFIG_FILE_RE = /^(?:\.prettierrc|prettier\.config)(?:\.\w+)?$/;
const NPM_LOCKFILE_RE = /^(?:package-lock|npm-shrinkwrap)\.json$/;

/**
 * Find the plugins and shared configs that code can make Prettier load by name:
 * - `format()` takes `plugins`, and the options can come from another module or a JSON file.
 * - `resolveConfig()` reads the configs that migration leaves in workspace packages. A shared
 *   config or a JS config can load any plugin, so keep them all.
 */
function findPackagesLoadedByName(
  rootDir: string,
  names: ReadonlyArray<string>,
): Array<readonly [string, string]> {
  const candidates = new Map<string, RegExp>();
  for (const name of names) {
    // Imports decide which package.json keeps Prettier itself.
    if (name !== 'prettier' && name !== '@types/prettier') {
      const escaped = name.replaceAll('.', String.raw`\.`);
      // A subpath such as `@acme/prettier-plugin/entry` counts too.
      candidates.set(name, new RegExp(`(?<![\\w.-]|@[\\w.-]+/)${escaped}(?![\\w.-])`));
    }
  }
  const found: Array<readonly [string, string]> = [];
  const collect = (content: string, file: string, isOpaque = false): void => {
    for (const [name, pattern] of candidates) {
      if (isOpaque || pattern.test(content)) {
        found.push([name, file]);
      }
    }
  };
  if (candidates.size > 0) {
    sourceTreeMatches(
      rootDir,
      (content, file) => {
        const fileName = path.basename(file);
        if (PRETTIER_CONFIG_FILE_RE.test(fileName)) {
          const isSharedConfig = /^\s*(["'])[^"']+\1\s*$/.test(content);
          collect(content, file, isSharedConfig || /\.[cm]?[jt]s$/.test(fileName));
        } else if (/plugins\b/i.test(content) && !NPM_LOCKFILE_RE.test(fileName)) {
          collect(content, file);
        }
        return false;
      },
      {
        crossPackageBoundaries: true,
        extensions: new Set([...CODE_EXTENSIONS, '.json']),
        fileNamePattern: PRETTIER_CONFIG_FILE_RE,
        includeExtensionless: true,
        matchesPackage: (dir, pkg: DependencyBag & { prettier?: JsonValue }) => {
          if (pkg.prettier) {
            const isSharedConfig = typeof pkg.prettier === 'string';
            collect(JSON.stringify(pkg.prettier), path.join(dir, 'package.json'), isSharedConfig);
          }
          return false;
        },
        skipDirs: RETENTION_SCAN_SKIP_DIRS,
        skipGitignoredDirs: true,
      },
    );
  }
  return found;
}

/** The package.json and lint-staged commands that stay on Prettier after the script rewrite. */
function findKeptPrettierCommands(workspace: {
  rootDir: string;
  packages?: Array<WorkspacePackage>;
}): Array<{ name: string; reason: string }> {
  const records: Array<[string, JsonValue | undefined]> = [];
  for (const dir of getWorkspaceProjectPaths(workspace)) {
    const packageJsonPath = path.join(dir, 'package.json');
    const pkg = fs.existsSync(packageJsonPath) ? readJsonFile(packageJsonPath) : undefined;
    for (const field of ['scripts', 'lint-staged']) {
      records.push([
        `${displayRelative(packageJsonPath, workspace.rootDir)} ${field}`,
        pkg?.[field],
      ]);
    }
  }
  for (const file of LINT_STAGED_JSON_CONFIG_FILES) {
    const configPath = path.join(workspace.rootDir, file);
    if (fs.existsSync(configPath) && isJsonFile(configPath)) {
      records.push([file, readJsonFile(configPath)]);
    }
  }
  const kept: Array<{ name: string; reason: string }> = [];
  for (const [label, record] of records) {
    if (!isObjectValue(record)) {
      continue;
    }
    for (const [key, value] of Object.entries(record)) {
      const command = (Array.isArray(value) ? value : [value]).find(
        (item) => typeof item === 'string' && keepsPrettier(item),
      );
      if (typeof command === 'string') {
        const reason = command.includes('--check-ignore-pragma')
          ? 'has no --check-ignore-pragma and would format files marked @noformat or @noprettier'
          : 'does not support how it uses stdin or stdout';
        kept.push({ name: `${label} "${key}"`, reason });
      }
    }
  }
  return kept;
}

function deletePrettierConfigFiles(
  basePath: string,
  report?: MigrationReport,
  silent = false,
): void {
  for (const file of PRETTIER_CONFIG_FILES) {
    removeMigratedConfigFile(path.join(basePath, file), report, silent);
  }
  // Remove "prettier" key from package.json if present
  editJsonFile<{ prettier?: unknown }>(path.join(basePath, 'package.json'), (pkg) => {
    if (pkg.prettier) {
      delete pkg.prettier;
      return pkg;
    }
    return undefined;
  });
}

function isPrettierUsedByEslint(projectPath: string, packages?: Array<WorkspacePackage>): boolean {
  const installed = collectInstalledPackageCounts(projectPath, packages);
  if (!installed.has(PRETTIER_ESLINT_PLUGIN)) {
    return false;
  }
  // npm also installs ESLint as a peer dependency of its plugins.
  return (
    installed.has('eslint') ||
    getWorkspaceProjectPaths({ rootDir: projectPath, packages }).some((dir) => {
      const { eslintConfig, eslintLegacyConfig } = detectConfigs(dir);
      return !!eslintConfig || !!eslintLegacyConfig;
    })
  );
}

function isPrettierPlugin(entry: ExternalPluginEntry): boolean {
  return (typeof entry === 'string' ? entry : entry.specifier) === PRETTIER_ESLINT_PLUGIN;
}

/**
 * `@oxlint/migrate` keeps `eslint-plugin-prettier` as an Oxlint JS plugin.
 * Without the Prettier config, its rule reports all code that differs from Prettier's defaults, and `vp lint --fix` undoes `vp fmt`.
 *
 * Returns whether the plugin package can be removed too.
 */
function removePrettierLintRule(
  projectPath: string,
  packages?: Array<WorkspacePackage>,
  report?: MigrationReport,
): boolean {
  const oxlintConfigPath = path.join(projectPath, '.oxlintrc.json');
  const config: OxlintConfig = readJsonFile(oxlintConfigPath, true);
  const layers = [config, ...(config.overrides ?? [])];
  const hasPlugin = () => layers.some((layer) => layer.jsPlugins?.some(isPrettierPlugin));
  // An extended config can turn the rule on again or need the plugin.
  if (config.extends?.length || !hasPlugin()) {
    return false;
  }
  let removedRule = false;
  for (const layer of layers) {
    const rule = layer.rules?.['prettier/prettier'];
    delete layer.rules?.['prettier/prettier'];
    removedRule ||= rule !== undefined;
    if (!Array.isArray(rule) || rule[0] === 'off' || rule[0] === 0) {
      continue;
    }
    const scope =
      'files' in layer
        ? ` for files ${JSON.stringify(layer.files)}${layer.excludeFiles ? `, excludeFiles ${JSON.stringify(layer.excludeFiles)}` : ''}`
        : '';
    const ruleOptions: unknown = rule[1];
    if (isPlainObject(ruleOptions) && Object.keys(ruleOptions).length > 0) {
      warnMigration(
        scope
          ? `Move prettier/prettier options${scope} to fmt.overrides: ${JSON.stringify(ruleOptions)}`
          : `Oxfmt did not migrate the options of the prettier/prettier lint rule. Move the ones you need to the fmt config: ${JSON.stringify(ruleOptions)}`,
        report,
      );
    }
    const pluginOptions: unknown = rule[2];
    if (isPlainObject(pluginOptions) && Object.keys(pluginOptions).length > 0) {
      warnMigration(
        `Check whether you still need these prettier/prettier plugin options${scope}, which fmt does not have: ${JSON.stringify(pluginOptions)}`,
        report,
      );
    }
  }
  const hasOtherConfig = hasOtherLintConfig(projectPath, packages);
  if (!hasOtherConfig) {
    for (const layer of layers) {
      // Rules of a plugin with another name still need its entry.
      const jsPlugins = layer.jsPlugins?.filter(
        (plugin) =>
          !isPrettierPlugin(plugin) || (typeof plugin !== 'string' && plugin.name !== 'prettier'),
      );
      layer.jsPlugins = jsPlugins?.length ? jsPlugins : undefined;
    }
  }
  writeJsonFile(oxlintConfigPath, config);
  if (removedRule) {
    let example = '';
    const found = sourceTreeMatches(
      projectPath,
      (source, file) => {
        if (!PRETTIER_RULE_DISABLE_RE.test(source)) {
          return false;
        }
        example = displayRelative(file, projectPath);
        return true;
      },
      { crossPackageBoundaries: true, skipGitignoredDirs: true },
    );
    if (found) {
      warnMigration(
        `Migration removed the prettier/prettier lint rule, but source comments still disable it, for example in ${example}. Remove the rule from those comments, unless another lint config uses it.`,
        report,
      );
    }
  }
  return !hasOtherConfig && !hasPlugin();
}

/** Whether a config other than the root `.oxlintrc.json` can use its plugins. */
function hasOtherLintConfig(projectPath: string, packages?: Array<WorkspacePackage>): boolean {
  const rootDir = path.resolve(projectPath);
  const seen = new Set([path.dirname(rootDir)]);
  return collectWorkspaceDirs(rootDir, { packages }).some((start) => {
    for (let dir = path.resolve(start); !seen.has(dir); dir = path.dirname(dir)) {
      seen.add(dir);
      if ((dir !== rootDir && detectOxlintConfig(dir)) || detectConfigs(dir).oxlintModuleConfig) {
        return true;
      }
      const file = findViteConfig(dir);
      if (file) {
        const lint = readLiteralConfig(file, ['lint']);
        if (lint === null || (lint !== '{}' && !readInjectedDefaults(file, 'lint'))) {
          return true;
        }
      }
    }
    return false;
  });
}

function rewritePrettierPackageJson(
  packageJsonPath: string,
  isReplaced: (dep: string) => boolean,
  imported?: ReadonlyMap<string, string>,
): void {
  if (!fs.existsSync(packageJsonPath)) {
    return;
  }
  editJsonFile<
    DependencyBag & {
      scripts?: Record<string, string>;
      'lint-staged'?: Record<string, string | Array<string>>;
    }
  >(packageJsonPath, (pkg) => {
    let changed = false;
    for (const dep of Object.keys(pkg.devDependencies ?? {})) {
      if (isReplaced(dep) && !imported?.has(dep) && removeReplacedDevDependency(pkg, dep)) {
        changed = true;
      }
    }
    const scriptsChanged = rewritePackageScriptFields(pkg, rewritePrettier);
    return changed || scriptsChanged ? pkg : undefined;
  });
}

function rewritePrettierLintStagedConfigFiles(projectPath: string, report?: MigrationReport): void {
  rewriteToolLintStagedConfigFiles(projectPath, rewritePrettier, 'prettier', report);
}

export function warnPackageLevelPrettier(rootDir: string, packages?: Array<WorkspacePackage>) {
  if (!packages?.some((pkg) => detectConfigs(path.join(rootDir, pkg.path)).prettierConfig)) {
    return;
  }
  promptLog.warn(
    'Prettier detected in workspace packages but no root config found. Package-level Prettier must be migrated manually.',
  );
}

export async function confirmPrettierMigration(interactive: boolean): Promise<boolean> {
  if (interactive) {
    return await promptConfirm({
      message:
        'Migrate Prettier to Oxfmt?\n  ' +
        styleText(
          'gray',
          "Oxfmt is Vite+'s built-in formatter that replaces Prettier with faster performance. Your configuration will be converted automatically.",
        ),
      initialValue: true,
    });
  }
  promptLog.info('Prettier configuration detected. Auto-migrating to Oxfmt...');
  return true;
}

export async function promptPrettierMigration(
  projectPath: string,
  interactive: boolean,
  packages?: Array<WorkspacePackage>,
  eslintMigrated?: boolean,
): Promise<boolean> {
  const prettierProject = detectPrettierProject(projectPath, packages);
  if (!prettierProject.hasDependency) {
    return false;
  }
  if (!prettierProject.configFile) {
    // Packages have prettier but no root config → warn and skip
    warnPackageLevelPrettier(
      projectPath,
      packages ?? (await detectWorkspace(projectPath)).packages,
    );
    return false;
  }
  const confirmed = await confirmPrettierMigration(interactive);
  if (!confirmed) {
    return false;
  }
  const result = await migratePrettierToOxfmt(
    projectPath,
    interactive,
    prettierProject.configFile,
    packages,
    { eslintMigrated },
  );
  if (result === 'failed') {
    cancelAndExit('Prettier migration failed.', 1);
  }
  return result === 'migrated';
}

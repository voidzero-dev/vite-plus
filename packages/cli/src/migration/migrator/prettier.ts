import fs from 'node:fs';
import path from 'node:path';
import { styleText } from 'node:util';

import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import type { ExternalPluginEntry, OxlintConfig } from 'oxlint';

import {
  keepsPrettier,
  readLiteralConfig,
  removeConfigKey,
  rewritePrettier,
} from '../../../binding/index.js';
import type { WorkspacePackage } from '../../types/index.ts';
import { cancelAndExit, confirm as promptConfirm } from '../../utils/cli-prompts.ts';
import { getVpCommand, runCommandSilently } from '../../utils/command.ts';
import { resolveOxcBin } from '../../utils/constants.ts';
import type { JsonValue } from '../../utils/json-value.ts';
import { isPlainObject, parseJsonObject } from '../../utils/json-value.ts';
import { editJsonFile, readJsonFile, readJsonValue, writeJsonFile } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import { getSilentSpinner, getSpinner } from '../../utils/spinner.ts';
import { findViteConfig } from '../../utils/vite-config-lookup.ts';
import { detectWorkspace } from '../../utils/workspace.ts';
import { hasConfigBlock } from '../config-spread.ts';
import {
  PRETTIER_CONFIG_FILES,
  PRETTIER_PACKAGE_JSON_CONFIG,
  detectConfigs,
  detectOxlintConfig,
} from '../detector.ts';
import {
  appendRouteTreeIgnores,
  appendsFiles,
  collectFormatterUsage,
  collectInstalledPackageCounts,
  collectWorkspaceDirs,
  createEsmViteConfig,
  createToolRunCheck,
  findFormatDifference,
  findUnsupportedTypes,
  getWorkspaceProjectPaths,
  hasKeptEslintUses,
  keepPackagesLoadedByName,
  readInjectedDefaults,
  removeEslintPeers,
  removeSharedConfigCopies,
  resolveSharedConfig,
  RetainedDevDependencies,
  rewriteToolLintStagedConfigFiles,
  scanPrettierUsage,
  sourceTreeMatches,
  warnSpread,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import type { CommandSource, ConvertedConfig } from './prettier-options.ts';
import type { CommandRecord, DependencyBag } from './shared.ts';
import {
  commandName,
  isPlainRecord,
  lintStagedJsonFiles,
  PRETTIER_ESLINT_PLUGIN,
  readCommandRecords,
  recordCommands,
  removeMigratedConfigFile,
  removeReplacedDevDependency,
  rewritePackageScriptFields,
  rewriteScriptMap,
  warnMigration,
} from './shared.ts';

// `prettier`, the official scope, and plugins and shareable configs with or without a scope.
const PRETTIER_PACKAGE_RE =
  /^(?:prettier$|@prettier\/|(?:@[^/]+\/)?prettier-(?:plugin|config)-|@[^/]+\/prettier-(?:plugin|config)$)/;

/**
 * Whether a package only supports Prettier, so that it has no use without it. `@types/<X>` counts as `<X>`.
 * Tools that run Prettier themselves, such as `eslint-plugin-prettier` and `pretty-quick`, do not match.
 */
export function isPrettierEcosystemDep(name: string): boolean {
  return PRETTIER_PACKAGE_RE.test(name.replace(/^@types\//, ''));
}

const PRETTIER_RULE_DISABLE_RE =
  /\b(?:eslint|oxlint)-disable(?:(?!--|\*\/)[^\n])*?[\s,]prettier\/prettier\b/;

export function detectPrettierProject(projectPath: string, packages?: Array<WorkspacePackage>) {
  if (!fs.existsSync(path.join(projectPath, 'package.json'))) {
    return { hasDependency: false };
  }
  const { hasPrettier, prettierConfig } = collectFormatterUsage(projectPath);
  return {
    // A workspace package can have the dependency instead of the root.
    hasDependency:
      hasPrettier ||
      !!packages?.some(
        (pkg) => collectFormatterUsage(path.join(projectPath, pkg.path)).hasPrettier,
      ),
    configFile: prettierConfig,
  };
}

/** Whether Oxfmt formats a file that matches the glob, after `.gitignore` and `.prettierignore`. */
async function hasFormattedFiles(projectPath: string, glob: string): Promise<boolean> {
  const { stderr } = await runCommandSilently({
    command: process.execPath,
    args: [resolveOxcBin('oxfmt'), '--check', glob],
    cwd: projectPath,
    envs: process.env,
  });
  return !stderr.includes('Expected at least one target file.');
}

/**
 * Oxfmt lists conversion notes under "Please review:" on stderr after a successful migration.
 * The `printWidth` note reports a default that Oxfmt kept, so it can be omitted.
 * Oxfmt also lists each file type that Prettier needs a plugin for, so omit the types that it formats no files of.
 */
async function extractReviewNotes(
  output: Buffer,
  projectPath: string,
): Promise<string | undefined> {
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
      const [, globs] =
        /^- Oxfmt also formats ("\*\*\/\*\.\w+"(?:, "\*\*\/\*\.\w+")*) by default,/.exec(
          noteText,
        ) ?? [];
      if (globs) {
        const quotedGlobs = globs.split(', ');
        const formatted = await Promise.all(
          quotedGlobs.map((glob) => hasFormattedFiles(projectPath, glob.slice(1, -1))),
        );
        const used = quotedGlobs.filter((_, index) => formatted[index]);
        if (used.length > 0) {
          notes.push(`  ${note.replace(globs, used.join(', '))}`);
        }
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
): Promise<{ status: 'migrated' | 'unmerged' | 'skipped' | 'failed'; reviewNotes?: string }> {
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
      if (stderr.includes('Failed to merge .oxfmtrc.json into ')) {
        spinner.stop('Prettier migration skipped');
        return { status: 'unmerged', reviewNotes: await extractReviewNotes(result.stderr, cwd) };
      }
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
    return { status: 'migrated', reviewNotes: await extractReviewNotes(result.stderr, cwd) };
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
    const warnKeptPrettier = (reason: string) => {
      const hasPlugin = collectInstalledPackageCounts(projectPath, packages).has(
        PRETTIER_ESLINT_PLUGIN,
      );
      warnMigration(
        `Kept Prettier because ${viteConfig} ${reason}, then remove Prettier${hasPlugin ? `, the prettier/prettier lint rule, and ${PRETTIER_ESLINT_PLUGIN}, also from jsPlugins` : ''}.`,
        options?.report,
      );
    };
    let originalViteConfig: string | undefined;
    let ignorePatterns: Array<string> | undefined;
    if (viteConfigPath && hasConfigBlock(viteConfigPath, 'fmt')) {
      ignorePatterns = readInjectedDefaults(viteConfigPath, 'fmt')?.ignorePatterns;
      const withoutDefaults = ignorePatterns && removeConfigKey(viteConfigPath, 'fmt');
      if (!withoutDefaults?.updated) {
        warnKeptPrettier('already has a fmt config. Move the Prettier options into it manually');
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
        if (result.status !== 'unmerged') {
          return result.status;
        }
        warnKeptPrettier('could not be changed. Add .oxfmtrc.json to it as `fmt` manually');
        if (result.reviewNotes) {
          warnMigration(result.reviewNotes, options?.report);
        }
        return 'skipped';
      }
      if (viteConfigPath && ignorePatterns?.length) {
        appendRouteTreeIgnores(viteConfigPath, 'fmt', ignorePatterns, { replacesDefaults: true });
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
      const { oxfmtConfig } = detectConfigs(projectPath);
      if (viteConfigPath && oxfmtConfig) {
        warnSpread(viteConfigPath, 'fmt', options?.report, path.join(projectPath, oxfmtConfig));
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
  const convertedSharedConfig =
    prettierConfigFile === PRETTIER_PACKAGE_JSON_CONFIG
      ? resolveSharedConfig(projectPath, readJsonFile(path.join(projectPath, 'package.json')))
      : undefined;
  const stagedPatterns = getWorkspaceProjectPaths(workspace)
    .flatMap(readCommandRecords)
    .flatMap(({ field, record }) => (field === 'scripts' ? [] : Object.keys(record)));
  const converted: ConvertedConfig = {
    rootDir: projectPath,
    file: prettierConfigFile,
    sharedConfig: convertedSharedConfig,
    unsupportedTypes: await findUnsupportedTypes(stagedPatterns),
  };
  const keptCommands = findKeptPrettierCommands(workspace, converted);
  for (const { name, reason } of keptCommands) {
    warnMigration(
      `Kept prettier and its config for ${name}, because vp fmt ${reason}.`,
      options?.report,
    );
  }
  const eslintMigrated = options?.eslintMigrated ?? options?.report?.eslintMigrated;
  const keepsEslint = !eslintMigrated || hasKeptEslintUses(workspace);
  const eslintUsesPrettier = keepsEslint && isPrettierUsedByEslint(projectPath, packages);
  const keepPrettier = eslintUsesPrettier || keptCommands.length > 0;
  if (eslintUsesPrettier) {
    warnMigration(
      `Kept prettier and its config because ESLint still uses them through ${PRETTIER_ESLINT_PLUGIN}. Oxfmt formats the code now, so turn off the prettier/prettier rule in the ESLint config, then remove them.`,
      options?.report,
    );
  } else if (!keepPrettier) {
    deletePrettierConfigFiles(projectPath, options?.report, options?.silent);
  }
  // A kept ESLint still needs the plugin, but Oxlint does not.
  const pluginReplaced =
    !!eslintMigrated &&
    removePrettierLintRule(projectPath, packages, options?.report) &&
    !eslintUsesPrettier;

  // Step 3: Remove prettier dependencies that no file uses and rewrite prettier scripts
  const isReplaced = (dep: string) =>
    (!keepPrettier && isPrettierEcosystemDep(dep)) ||
    (pluginReplaced && dep === PRETTIER_ESLINT_PLUGIN);
  const retained = new RetainedDevDependencies(workspace);
  retained.scanImports(isReplaced);
  const usage =
    !keepPrettier && retained.importers.size > 0
      ? scanPrettierUsage(workspace, retained.importers)
      : undefined;
  const sharedConfigs = keepPrettier
    ? []
    : removeSharedConfigCopies(workspace, convertedSharedConfig, usage, options?.report);
  if (usage) {
    keepPackagesLoadedByName(usage, retained);
  }
  retained.report('Prettier', options?.report);
  const rewriteIn = (file: string, field?: CommandRecord['field']) => (serialized: string) =>
    rewritePrettierCommands(serialized, { file, field }, converted);
  // The warning about a shared config that stays already names its package.
  for (const { file, name } of sharedConfigs) {
    retained.keepFor(file, name);
  }
  for (const dir of getWorkspaceProjectPaths(workspace)) {
    const packageJsonPath = path.join(dir, 'package.json');
    rewritePrettierPackageJson(
      packageJsonPath,
      (field) => rewriteIn(packageJsonPath, field),
      isReplaced,
      retained.get(dir),
    );
  }

  if (!collectInstalledPackageCounts(projectPath, packages).has(PRETTIER_ESLINT_PLUGIN)) {
    if (options?.report) {
      removeEslintPeers(PRETTIER_ESLINT_PLUGIN, options.report);
    }
  } else if (!keepPrettier) {
    warnMigration(
      `${PRETTIER_ESLINT_PLUGIN} is still installed. If a lint config turns on its prettier/prettier rule, turn it off, because the rule no longer finds the project's Prettier config.`,
      options?.report,
    );
  }

  // Step 4: Rewrite prettier references in lint-staged config files
  rewriteToolLintStagedConfigFiles(
    projectPath,
    rewriteIn(path.join(projectPath, '.lintstagedrc')),
    'prettier',
    options?.report,
  );
  for (const pkg of packages ?? []) {
    // `warnRemovedToolUses` reports the other formats if they run Prettier.
    for (const file of lintStagedJsonFiles(path.join(projectPath, pkg.path))) {
      const rules = readJsonValue(file);
      const updated = isPlainRecord(rules) && rewriteScriptMap(rules, rewriteIn(file));
      if (updated) {
        writeJsonFile(file, updated);
      }
    }
  }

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

/** The package.json and lint-staged commands that stay on Prettier after the script rewrite. */
function findKeptPrettierCommands(
  workspace: { rootDir: string; packages?: Array<WorkspacePackage> },
  converted: ConvertedConfig,
): Array<{ name: string; reason: string }> {
  const kept: Array<{ name: string; reason: string }> = [];
  const projectPaths = getWorkspaceProjectPaths(workspace);
  const runsPrettier = createToolRunCheck(projectPaths, 'prettier');
  for (const { record, ...source } of projectPaths.flatMap(readCommandRecords)) {
    for (const key of Object.keys(record)) {
      const place = commandSource(source, key);
      const reason = recordCommands({ [key]: record[key] })
        .map(
          (command) =>
            findKeepReason(command, place, converted) ??
            (runsPrettier(rewriteCommand(command, place), source.file)
              ? 'does not automatically replace prettier in this command'
              : undefined),
        )
        .find(Boolean);
      if (reason) {
        kept.push({ name: commandName(source, key, workspace.rootDir), reason });
      }
    }
  }
  return kept;
}

/** The key of a lint-staged rule is the pattern of its files. */
const commandSource = (
  { file, field }: Omit<CommandRecord, 'record'>,
  key: string,
): CommandSource => ({ file, pattern: field === 'scripts' ? undefined : key });

function findKeepReason(
  command: string,
  source: CommandSource,
  converted: ConvertedConfig,
): string | undefined {
  const difference = findFormatDifference(command, source, converted);
  if (difference || !keepsPrettier(command, appendsFiles(source))) {
    return difference;
  }
  if (!keepsPrettier(command, true)) {
    return 'would format the whole project if it gets no files';
  }
  return command.includes('--check-ignore-pragma')
    ? 'has no --check-ignore-pragma and would format files marked @noformat or @noprettier'
    : 'does not support how it uses stdin or stdout';
}

function rewriteCommand(command: string, source: CommandSource): string {
  const rewrite = (serialized: string) => rewritePrettier(serialized, appendsFiles(source));
  return rewriteScriptMap({ command }, rewrite)?.command ?? command;
}

/** Rewrite the commands in a scripts or lint-staged record that `vp fmt` can replace. */
function rewritePrettierCommands(
  serialized: string,
  source: Omit<CommandRecord, 'record'>,
  converted: ConvertedConfig,
): string | null {
  const record = parseJsonObject(serialized);
  let changed = false;
  const rewrite = (command: JsonValue, key: string): JsonValue => {
    const place = commandSource(source, key);
    if (typeof command !== 'string' || findFormatDifference(command, place, converted)) {
      return command;
    }
    const updated = rewriteCommand(command, place);
    changed ||= updated !== command;
    return updated;
  };
  for (const [key, value = null] of Object.entries(record)) {
    record[key] = Array.isArray(value)
      ? value.map((command) => rewrite(command, key))
      : rewrite(value, key);
  }
  return changed ? JSON.stringify(record) : null;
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
  rewriteCommands: (field: CommandRecord['field']) => (serialized: string) => string | null,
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
    const scriptsChanged = rewritePackageScriptFields(
      pkg,
      rewriteCommands('scripts'),
      rewriteCommands('lint-staged'),
    );
    return changed || scriptsChanged ? pkg : undefined;
  });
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

import fs from 'node:fs';
import path from 'node:path';
import { styleText } from 'node:util';

import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import type { OxlintConfig } from 'oxlint';

import { hasConfigKey, removeConfigKey, rewritePrettier } from '../../../binding/index.js';
import type { WorkspacePackage } from '../../types/index.ts';
import { cancelAndExit, confirm as promptConfirm } from '../../utils/cli-prompts.ts';
import { getVpCommand, runCommandSilently } from '../../utils/command.ts';
import { isPlainObject } from '../../utils/json-value.ts';
import { editJsonFile, readJsonFile, writeJsonFile } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import { getSilentSpinner, getSpinner } from '../../utils/spinner.ts';
import { PRETTIER_CONFIG_FILES, PRETTIER_PACKAGE_JSON_CONFIG, detectConfigs } from '../detector.ts';
import {
  appendRouteTreeIgnores,
  collectInstalledPackageCounts,
  getWorkspaceProjectPaths,
  readInjectedDefaults,
  rewriteToolLintStagedConfigFiles,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import type { DependencyBag } from './shared.ts';
import {
  removeMigratedConfigFile,
  removeReplacedDevDependency,
  rewritePackageScriptFields,
  warnMigration,
} from './shared.ts';

const PRETTIER_ESLINT_PLUGIN = 'eslint-plugin-prettier';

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

  // Step 2: Delete all prettier config files at root, unless ESLint still uses them
  const eslintMigrated = options?.eslintMigrated ?? options?.report?.eslintMigrated;
  const eslintUsesPrettier = !eslintMigrated && isPrettierUsedByEslint(projectPath, packages);
  let pluginReplaced = false;
  if (eslintUsesPrettier) {
    warnMigration(
      `Kept prettier and its config because ESLint still uses them through ${PRETTIER_ESLINT_PLUGIN}. Oxfmt formats the code now, so turn off the prettier/prettier rule in the ESLint config, then remove them.`,
      options?.report,
    );
  } else {
    deletePrettierConfigFiles(projectPath, options?.report, options?.silent);
    pluginReplaced =
      !!eslintMigrated && removePrettierLintRule(projectPath, packages, options?.report);
  }

  // Step 3: Remove prettier dependency and rewrite prettier scripts (root)
  const isReplaced = (dep: string) =>
    !eslintUsesPrettier &&
    (dep === 'prettier' ||
      dep.startsWith('prettier-plugin-') ||
      (pluginReplaced && dep === PRETTIER_ESLINT_PLUGIN));
  rewritePrettierPackageJson(path.join(projectPath, 'package.json'), isReplaced);

  // Step 3b: Rewrite prettier scripts in workspace packages
  if (packages) {
    for (const pkg of packages) {
      rewritePrettierPackageJson(path.join(projectPath, pkg.path, 'package.json'), isReplaced);
    }
  }

  if (
    !eslintUsesPrettier &&
    collectInstalledPackageCounts(projectPath, packages).has(PRETTIER_ESLINT_PLUGIN)
  ) {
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
  // An extended config can turn the rule on again or need the plugin.
  if (
    config.extends?.length ||
    !layers.some((layer) => layer.jsPlugins?.includes(PRETTIER_ESLINT_PLUGIN))
  ) {
    return false;
  }
  for (const layer of layers) {
    const rule = layer.rules?.['prettier/prettier'];
    delete layer.rules?.['prettier/prettier'];
    const ruleOptions: unknown =
      Array.isArray(rule) && rule[0] !== 'off' && rule[0] !== 0 ? rule[1] : undefined;
    if (isPlainObject(ruleOptions) && Object.keys(ruleOptions).length > 0) {
      warnMigration(
        `Oxfmt did not migrate the options of the prettier/prettier lint rule. Move the ones you need to the fmt config: ${JSON.stringify(ruleOptions)}`,
        report,
      );
    }
  }
  const isPluginUnused = !hasOtherLintConfig(projectPath, packages);
  if (isPluginUnused) {
    for (const layer of layers) {
      const jsPlugins = layer.jsPlugins?.filter((plugin) => plugin !== PRETTIER_ESLINT_PLUGIN);
      layer.jsPlugins = jsPlugins?.length ? jsPlugins : undefined;
    }
  }
  writeJsonFile(oxlintConfigPath, config);
  return isPluginUnused;
}

/** Whether a config other than the root `.oxlintrc.json` can use its plugins. */
function hasOtherLintConfig(projectPath: string, packages?: Array<WorkspacePackage>): boolean {
  return getWorkspaceProjectPaths({ rootDir: projectPath, packages }).some((dir) => {
    const { oxlintConfig, viteConfig } = detectConfigs(dir);
    const viteConfigPath = viteConfig && path.join(dir, viteConfig);
    return (
      (dir !== projectPath && !!oxlintConfig) ||
      (viteConfigPath &&
        hasConfigKey(viteConfigPath, 'lint') &&
        !readInjectedDefaults(viteConfigPath, 'lint'))
    );
  });
}

function rewritePrettierPackageJson(
  packageJsonPath: string,
  isReplaced: (dep: string) => boolean,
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
      if (isReplaced(dep) && removeReplacedDevDependency(pkg, dep)) {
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

export function warnPackageLevelPrettier() {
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
    warnPackageLevelPrettier();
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

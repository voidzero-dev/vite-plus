import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, styleText } from 'node:util';

import type { Node, Program } from '@oxc-project/types';
import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import type { OxlintConfig } from 'oxlint';

import { readLiteralConfig, ResolverFactory, rewriteEslint } from '../../../binding/index.js';
import type { WorkspacePackage } from '../../types/index.ts';
import { cancelAndExit, confirm as promptConfirm } from '../../utils/cli-prompts.ts';
import { runCommandSilently } from '../../utils/command.ts';
import { VITE_PLUS_NAME } from '../../utils/constants.ts';
import { isObjectValue, parseJsonObject } from '../../utils/json-value.ts';
import type { JsonObject } from '../../utils/json.ts';
import { editJsonFile, isJsonFile, readJsonFile } from '../../utils/json.ts';
import { detectPackageMetadata } from '../../utils/package.ts';
import { displayRelative } from '../../utils/path.ts';
import { getSilentSpinner, getSpinner } from '../../utils/spinner.ts';
import { hasBaseUrlInTsconfig } from '../../utils/tsconfig.ts';
import { detectWorkspace } from '../../utils/workspace.ts';
import {
  isString,
  lookupProperty,
  memberName,
  parseSource,
  propertyName,
  unwrapTypeExpression,
} from '../ast-utils.ts';
import { hasConfigBlock } from '../config-spread.ts';
import { detectConfigs } from '../detector.ts';
import {
  canAddConfigBlock,
  collectConfigFiles,
  collectInstallDependencyNames,
  createToolRunCheck,
  findKeptOxcTools,
  getWorkspaceProjectPaths,
  hasMergedConfigMarker,
  matchSubpathMapTargets,
  prepareOxlintConfigs,
  readRequiredPeers,
  resolveOxlintConfigExtends,
  RetainedDevDependencies,
  walkAstNodes,
} from '../migrator.ts';
import type { EslintPeer, MigrationReport } from '../report.ts';
import type { DependencyBag, KeptOxcTools, OxlintConfigFile } from './shared.ts';
import {
  CODE_EXTENSIONS,
  commandName,
  findPackageDir,
  isPlainRecord,
  LINT_STAGED_JSON_CONFIG_FILES,
  LINT_STAGED_OTHER_CONFIG_FILES,
  listFileTypes,
  packageDeclaresRuntimeDependency,
  PRETTIER_ESLINT_PLUGIN,
  getMigrationToolCommand,
  readCommandRecords,
  readPackageJsonIfExists,
  recordCommands,
  removeMigratedConfigFile,
  removeReplacedDevDependency,
  resolveMigrationToolSpec,
  rewritePackageScriptFields,
  rewriteScriptMap,
  updateInstalledPackageCounts,
  warnMigration,
} from './shared.ts';

// Plugins Oxlint resolves natively (no JS import). Source:
// `LintPluginOptionsSchema` in `node_modules/oxlint/dist/index.d.ts`.
const OXLINT_NATIVE_PLUGINS = new Set<string>([
  'eslint',
  'react',
  'unicorn',
  'typescript',
  'oxc',
  'import',
  'jsdoc',
  'jest',
  'vitest',
  'jsx-a11y',
  'nextjs',
  'react-perf',
  'promise',
  'node',
  'vue',
]);

const OXLINT_SCHEMA_PATH = fileURLToPath(
  new URL('configuration_schema.json', import.meta.resolve('oxlint/package.json')),
);

const schemaDefinitions = readJsonFile(OXLINT_SCHEMA_PATH).definitions;
const ruleMap = isObjectValue(schemaDefinitions) ? schemaDefinitions.DummyRuleMap : undefined;
if (!isObjectValue(ruleMap) || !isObjectValue(ruleMap.properties)) {
  throw new Error('The Oxlint schema is missing its built-in rules');
}

// Oxlint generates `DummyRuleMap.properties` from its built-in `RULES` table.
// Defined in `oxc_linter/src/generated/rules_enum.rs`;
// schema generation is in `oxc_linter/src/config/rules.rs`.
const OXLINT_BUILTIN_RULES = new Set<string>(Object.keys(ruleMap.properties));

// Oxlint accepts these TypeScript rule names as aliases for the corresponding
// built-in ESLint rules. Keep this list aligned with
// `TYPESCRIPT_COMPATIBLE_ESLINT_RULES` in `oxc_linter/src/utils/mod.rs`.
const TYPESCRIPT_COMPATIBLE_ESLINT_RULES = new Set([
  'class-methods-use-this',
  'default-param-last',
  'init-declarations',
  'max-params',
  'no-array-constructor',
  'no-dupe-class-members',
  'no-empty-function',
  'no-invalid-this',
  'no-loop-func',
  'no-loss-of-precision',
  'no-magic-numbers',
  'no-redeclare',
  'no-restricted-imports',
  'no-shadow',
  'no-unused-expressions',
  'no-unused-private-class-members',
  'no-unused-vars',
  'no-use-before-define',
  'no-useless-constructor',
]);

export function detectEslintProject(projectPath: string, packages?: Array<WorkspacePackage>) {
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return { hasDependency: false };
  }
  const pkg = readJsonFile(packageJsonPath) as {
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
    eslintConfig?: unknown;
  };
  let hasDependency = !!(pkg.devDependencies?.eslint || pkg.dependencies?.eslint);
  const configs = detectConfigs(projectPath);
  const configFile = configs.eslintConfig;
  const legacyConfigFile =
    configs.eslintLegacyConfig ?? (pkg.eslintConfig ? 'package.json' : undefined);

  // If root doesn't have eslint dependency, check workspace packages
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
      if (wpPkg.devDependencies?.eslint || wpPkg.dependencies?.eslint) {
        hasDependency = true;
        break;
      }
    }
  }

  return { hasDependency, configFile, legacyConfigFile };
}

function extractSkippedRules(output: Buffer): string | undefined {
  const lines = output.toString().replaceAll('\r\n', '\n').split('\n');
  const start = lines.findIndex((line) => /^\s*Skipped \d+ rules:/.test(line));
  if (start === -1) {
    return undefined;
  }
  const indentation = lines[start].search(/\S/);
  const block = [lines[start].trim()];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '' || line.search(/\S/) <= indentation) {
      break;
    }
    block.push(`  ${line.slice(indentation)}`);
  }
  return block.join('\n');
}

/**
 * Run a `vp dlx @oxlint/migrate` step with graceful error handling.
 * Returns true on success, false on failure (spawn error or non-zero exit).
 */
async function runOxlintMigrateStep(
  cwd: string,
  migratePackage: string,
  args: Array<string>,
  spinner: ReturnType<typeof getSpinner>,
  failMessage: string,
  manualHint: string,
): Promise<{ ok: boolean; skippedRules?: string }> {
  try {
    const result = await runCommandSilently({
      ...getMigrationToolCommand(migratePackage, args),
      cwd,
    });
    if (result.exitCode !== 0) {
      spinner.stop(failMessage);
      const stderr = result.stderr.toString().trim();
      if (stderr) {
        promptLog.warn(`⚠ ${stderr}`);
      }
      promptLog.info(manualHint);
      return { ok: false };
    }
    return { ok: true, skippedRules: extractSkippedRules(result.stdout) };
  } catch {
    spinner.stop(failMessage);
    promptLog.info(manualHint);
    return { ok: false };
  }
}

/** Whether ESLint must stay, because `vp lint` would not read the converted rules. */
export function keepsEslint(
  workspace: { rootDir: string; packages?: ReadonlyArray<{ path: string }> },
  report?: MigrationReport,
  keptTools: KeptOxcTools = findKeptOxcTools(workspace, {
    merges: 'all',
    connected: false,
  }),
): boolean {
  if (keptTools.byProject.get(workspace.rootDir)?.has('oxlint')) {
    warnMigration(
      'Kept ESLint because migration also keeps oxlint. After you move its settings, run `vp migrate --full`.',
      report,
    );
    return true;
  }
  const { rootDir } = workspace;
  const { eslintConfig, viteConfig } = detectConfigs(rootDir);
  const viteConfigPath = viteConfig && path.join(rootDir, viteConfig);
  if (!viteConfigPath) {
    return false;
  }
  if (hasConfigBlock(viteConfigPath, 'lint')) {
    const source = fs.readFileSync(viteConfigPath, 'utf8');
    const isConverted =
      eslintConfig && hasMergedConfigMarker(source, path.join(rootDir, eslintConfig), rootDir);
    if (!isConverted) {
      return false;
    }
    // An earlier run kept ESLint for these rules and commands.
    const rules = findRulesBeyondOxlint(workspace);
    for (const { name, types } of rules) {
      warnUnsupportedTypes(name, types, report);
    }
    const commands = findKeptEslintCommands(workspace);
    warnKeptCommands(commands, report);
    return rules.length > 0 || commands.length > 0;
  }
  if (canAddConfigBlock(viteConfigPath, 'lint')) {
    return false;
  }
  warnMigration(
    `Kept ESLint because migration cannot add a \`lint\` block to ${viteConfig}. Export the config object directly, for example with \`defineConfig({ ... })\`, then run \`vp migrate --full\`.`,
    report,
  );
  return true;
}

export async function migrateEslintToOxlint(
  projectPath: string,
  interactive: boolean,
  eslintConfigFile?: string,
  packages?: Array<WorkspacePackage>,
  options?: { silent?: boolean; report?: MigrationReport },
): Promise<boolean> {
  const spinner = options?.silent ? getSilentSpinner() : getSpinner(interactive);
  const workspace = { rootDir: projectPath, packages };
  const stagedRules = findRulesBeyondOxlint(workspace);
  const keptTypes = await findTypesInEslintConfig(stagedRules, workspace);
  const keptCommands = findKeptEslintCommands(workspace);
  const keepEslint = keptTypes.size > 0 || keptCommands.length > 0;

  // Steps 1-2: Only run @oxlint/migrate if there's an eslint config at root
  if (eslintConfigFile) {
    // Step 1: Generate .oxlintrc.json from ESLint config
    spinner.start('Migrating ESLint config to Oxlint...');
    const { versions } = await import('../versions.js');
    const migratePackage = await resolveMigrationToolSpec(
      '@oxlint/migrate',
      // Oxlint rejects some configs that older releases write: `null` in `files` before 1.96.0,
      // and `import/consistent-type-specifier-style` options before 1.97.0.
      { bundled: versions.oxlint, oldest: '1.97.0' },
      projectPath,
    );
    const migrateArgs = [
      '--merge',
      ...(!hasBaseUrlInTsconfig(projectPath) ? ['--type-aware'] : []),
      '--with-nursery',
      '--details',
    ];

    const existingConfig = readOxlintConfig(projectPath);
    const isNew = !detectConfigs(projectPath).oxlintConfig;
    const migrateResult = await runOxlintMigrateStep(
      projectPath,
      migratePackage,
      migrateArgs,
      spinner,
      'ESLint migration failed',
      `You can run \`vp dlx "${migratePackage}" ${migrateArgs.join(' ')}\` manually later`,
    );
    if (!migrateResult.ok) {
      return false;
    }
    if (isNew && options?.report) {
      options.report.generatedOxlintConfig = path.join(projectPath, '.oxlintrc.json');
    }
    restoreJsPlugins(projectPath, existingConfig, packages, options?.report);
    reportRemovedExtends(projectPath, existingConfig, options?.report);
    spinner.stop('ESLint config migrated to .oxlintrc.json');
    if (migrateResult.skippedRules) {
      warnMigration(migrateResult.skippedRules, options?.report);
    }

    if (keepEslint && options?.report) {
      options.report.keptEslintConfig = path.join(projectPath, eslintConfigFile);
    }

    // Step 2: Replace eslint-disable comments with oxlint-disable. Oxlint also reads the
    // ESLint comments, so a kept ESLint can still use them.
    if (!keepEslint) {
      spinner.start('Replacing ESLint comments with Oxlint equivalents...');
      const replaceResult = await runOxlintMigrateStep(
        projectPath,
        migratePackage,
        ['--replace-eslint-comments'],
        spinner,
        'ESLint comment replacement failed',
        `You can run \`vp dlx "${migratePackage}" --replace-eslint-comments\` manually later`,
      );
      if (replaceResult.ok) {
        spinner.stop('ESLint comments replaced');
      }
    }
    // Continue with cleanup regardless — .oxlintrc.json was generated successfully
  }

  if (options?.report) {
    options.report.eslintMigrated = true;
  }

  // Step 3-5: Cleanup runs uniformly across the root and every workspace
  // package — delete eslint config files, scrub ESLint-ecosystem deps from
  // package.json, and rewrite eslint references in any local lint-staged
  // config. A monorepo running `vp migrate` is treated as adopted as a
  // whole; there's no per-package opt-out today. If a workspace package
  // publishes a shared ESLint preset that you want to keep intact, exclude
  // it from your `pnpm-workspace.yaml` / `workspaces` before running
  // `vp migrate`, then add it back afterwards.
  const cleanupTargets = [
    projectPath,
    ...(packages ?? []).map((p) => path.join(projectPath, p.path)),
  ].filter((target) => fs.existsSync(path.join(target, 'package.json')));
  // Oxlint imports the packages in `jsPlugins` at lint time, so the cleanup must
  // not remove them. Every target keeps them, because hoisting can supply a
  // plugin that only another workspace package declares.
  const resolver = createJsPluginResolver();
  const preserveJsPlugins = collectJsPluginPackageNames(resolver, cleanupTargets);
  for (const rule of stagedRules) {
    const types = rule.types.filter((type) => keptTypes.has(type));
    if (types.length > 0) {
      warnUnsupportedTypes(rule.name, types, options?.report);
    }
  }
  warnKeptCommands(keptCommands, options?.report);
  if (!keepEslint) {
    for (const target of cleanupTargets) {
      deleteEslintConfigFiles(target, options?.report, options?.silent);
    }
  }
  const sourceJsPlugins = new Set<string>();
  const imported = new RetainedDevDependencies({ rootDir: projectPath, packages });
  imported.scanImports(
    (name) => !keepEslint && isEslintEcosystemDep(name) && !preserveJsPlugins.has(name),
    (source, file) =>
      addSourceJsPluginNames(resolver, cleanupTargets, file, source, sourceJsPlugins),
  );
  imported.report('ESLint', options?.report);
  const jsPlugins = new Set([...preserveJsPlugins, ...sourceJsPlugins]);
  const eslintPeers = collectEslintPeers(cleanupTargets, preserveJsPlugins, sourceJsPlugins).filter(
    ({ dir, name }) =>
      !keepEslint &&
      !jsPlugins.has(name) &&
      !imported.get(dir)?.has(name) &&
      !packageDeclaresRuntimeDependency(dir, name),
  );
  if (options?.report) {
    options.report.eslintPeers = eslintPeers;
  }
  for (const target of cleanupTargets) {
    const packageJsonPath = path.join(target, 'package.json');
    rewriteEslintPackageJson(
      packageJsonPath,
      new Set([
        ...(keepEslint
          ? collectInstallDependencyNames(readPackageJsonIfExists(packageJsonPath))
          : []),
        ...jsPlugins,
        ...(imported.get(target)?.keys() ?? []),
        ...eslintPeers.flatMap(({ dir, name }) => (dir === target ? [name] : [])),
      ]),
      keptTypes,
    );
    rewriteToolLintStagedConfigFiles(
      target,
      (rules) => rewriteStagedEslint(rules, keptTypes),
      'eslint',
      options?.report,
    );
  }

  return true;
}

type OxlintJsonConfig = Omit<OxlintConfig, 'extends'> & { extends?: Array<string> };
type JsPluginEntry = NonNullable<OxlintConfig['jsPlugins']>[number];

function readOxlintConfig(projectPath: string): OxlintJsonConfig {
  try {
    return readJsonFile(path.join(projectPath, '.oxlintrc.json'), true);
  } catch {
    return {};
  }
}

/** The config itself and its overrides. */
function configLayers(
  config: Pick<OxlintConfig, 'jsPlugins' | 'overrides' | 'rules'>,
): Array<Pick<OxlintConfig, 'jsPlugins' | 'rules'>> {
  return [config, ...(Array.isArray(config.overrides) ? config.overrides : [])];
}

function jsPluginEntries(config: Parameters<typeof configLayers>[0]): Array<JsPluginEntry> {
  return configLayers(config).flatMap(({ jsPlugins }) =>
    Array.isArray(jsPlugins) ? jsPlugins : [],
  );
}

function rulePluginNames(config: Parameters<typeof configLayers>[0]): Array<string> {
  return configLayers(config)
    .flatMap(({ rules }) => Object.keys(rules ?? {}).map((key) => parseRuleKey(key).plugin))
    .filter((plugin) => plugin !== undefined);
}

function jsPluginSpecifier(entry: JsPluginEntry): string {
  return typeof entry === 'string' ? entry : entry.specifier;
}

function includesEntry(entries: Array<JsPluginEntry>, entry: JsPluginEntry): boolean {
  return entries.some((other) => isDeepStrictEqual(other, entry));
}

/** The `names` can also be the names that the package of the entry suggests. */
interface JsPluginNames extends LocalJsPlugin {
  /** The code shows the name. */
  certain: boolean;
}

function readJsPluginNames(
  resolver: ResolverFactory,
  configDir: string,
  entry: JsPluginEntry,
): JsPluginNames {
  if (typeof entry !== 'string') {
    return { names: [entry.name], certain: true, final: true, packages: [] };
  }
  const local = readLocalJsPlugin(resolver, configDir, entry);
  if (local && local.names.length > 0) {
    return { ...local, certain: true };
  }
  return {
    names: resolveImportMapEntry(resolver, configDir, entry).flatMap(suggestedPluginNames),
    certain: false,
    final: false,
    // If the code has no name, Oxlint uses the name in the package.json of the entry, so an entry
    // for the re-exported package has another name. Only a relative path needs a name in the code.
    packages: /^\.{1,2}(?:[/\\]|$)/.test(entry) ? (local?.packages ?? []) : [],
  };
}

/** The JS plugins that the files in `extends` load and the config itself does not load. */
function readExtendedJsPlugins(
  resolver: ResolverFactory,
  projectPath: string,
  existing: OxlintJsonConfig,
): Array<JsPluginNames> {
  function loadedFile(dir: string, entry: JsPluginEntry): string {
    return realModulePath(resolveJsPluginModule(resolver, dir, jsPluginSpecifier(entry)));
  }
  const own = new Set(jsPluginEntries(existing).map((entry) => loadedFile(projectPath, entry)));
  return (Array.isArray(existing.extends) ? existing.extends : []).flatMap((entry) => {
    try {
      const files = new Set<OxlintConfigFile>();
      collectConfigFiles(resolveOxlintConfigExtends(path.resolve(projectPath, entry)), files);
      // The rules of these files show the names that the code of a plugin does not show.
      const ruleNames = [...files].flatMap(({ config }) => rulePluginNames(config));
      const plugins = [...files].flatMap(({ filename, config }) => {
        const dir = path.dirname(filename);
        return jsPluginEntries(config)
          .filter((plugin) => !own.has(loadedFile(dir, plugin)))
          .map((plugin) => {
            const result = readJsPluginNames(resolver, dir, plugin);
            const name = result.names.find((item) => ruleNames.includes(item));
            return name
              ? { names: [name], certain: true, final: true, packages: result.packages }
              : result;
          });
      });
      if (plugins.some(({ final }) => !final)) {
        plugins.push({
          names: ruleNames,
          certain: plugins.some(({ certain }) => !certain),
          final: true,
          packages: [],
        });
      }
      return plugins;
    } catch {
      // Oxlint cannot read this file either.
      return [];
    }
  });
}

/**
 * `@oxlint/migrate --merge` keeps the rules of an existing config, but removes the
 * `jsPlugins` entries whose specifier does not show the plugin name, such as a local file.
 */
export function restoreJsPlugins(
  projectPath: string,
  existing: OxlintJsonConfig,
  packages?: Array<WorkspacePackage>,
  report?: MigrationReport,
): void {
  const existingEntries = jsPluginEntries(existing);
  if (existingEntries.length === 0) {
    return;
  }
  const resolver = createJsPluginResolver();
  const plugins = existingEntries.map((entry) => readJsPluginNames(resolver, projectPath, entry));
  // Oxlint does not start if a rule has no plugin, so the rules of the existing config also show
  // the names of its plugins, unless a plugin of an extended file can provide the rule.
  const extended = readExtendedJsPlugins(resolver, projectPath, existing);
  const names = new Set([
    ...plugins.map((plugin) => plugin.names[0]),
    ...rulePluginNames(existing).filter((name) =>
      extended.every((plugin) => plugin.final && !plugin.names.includes(name)),
    ),
  ]);
  // Oxlint loads a file under one name only, and a name only once, so it cannot load these
  // modules again.
  const reExported = plugins.flatMap((plugin) => plugin.packages);
  const aliased = existingEntries.flatMap((entry) =>
    typeof entry === 'string'
      ? []
      : [resolveJsPluginModule(resolver, projectPath, entry.specifier)],
  );
  const loaded = new Set([...aliased, ...reExported].map(realModulePath));
  const listed = collectInstalledPackageCounts(projectPath, packages);
  const replaced = new Set<string>();
  editJsonFile<OxlintConfig>(path.join(projectPath, '.oxlintrc.json'), (config) => {
    // Oxlint does not load two plugins with the same name, and the tool guesses a package
    // name for each plugin of the ESLint config.
    for (const layer of configLayers(config)) {
      if (!Array.isArray(layer.jsPlugins)) {
        continue;
      }
      layer.jsPlugins = layer.jsPlugins.filter((entry) => {
        if (
          includesEntry(existingEntries, entry) ||
          typeof entry !== 'string' ||
          isLocalJsPluginPath(entry)
        ) {
          return true;
        }
        if (loaded.has(realModulePath(resolveJsPluginModule(resolver, projectPath, entry)))) {
          return false;
        }
        const keep = !names.has(suggestedPluginNames(entry)[0]);
        const packageName = jsPluginPackageName(entry);
        if (
          !keep &&
          listed.has(packageName) &&
          // A workspace package can have its own copy of the same package.
          !reExported.some((module) => installedPackageName(projectPath, module) === packageName)
        ) {
          replaced.add(entry);
        }
        return keep;
      });
    }
    const kept = config.jsPlugins ?? [];
    const removed = (existing.jsPlugins ?? []).filter((entry) => !includesEntry(kept, entry));
    if (removed.length > 0) {
      config.jsPlugins = [...kept, ...removed];
    }
    return config;
  });
  if (replaced.size > 0) {
    warnMigration(
      `Removed ${[...replaced].join(', ')} from the generated lint config, because another JS plugin in .oxlintrc.json has the same name. ` +
        'Oxlint does not load two plugins with the same name, and it does not start if a rule is not in the plugin. ' +
        'Remove the rules that the other plugin does not provide.',
      report,
    );
  }
  const unlisted = new Set(
    existingEntries
      // The cleanup of the generated config reports a missing package that an entry names.
      .filter((entry) => typeof entry !== 'string' || isLocalJsPluginPath(entry))
      .flatMap((entry) => jsPluginDependencies(resolver, projectPath, jsPluginSpecifier(entry)))
      .filter(
        (name) =>
          !listed.has(name) &&
          !packages?.some((workspacePackage) => workspacePackage.name === name) &&
          !isSelfReference(projectPath, name),
      ),
  );
  if (unlisted.size > 0) {
    warnMigration(
      `JS plugins in .oxlintrc.json load ${[...unlisted].join(', ')}, but no package.json in this workspace lists it. ` +
        'Oxlint does not start if the next install removes the package. Install each package (e.g. `vp install <name>`).',
      report,
    );
  }
}

/**
 * `@oxlint/migrate --merge` also removes `extends`. It removes the `off` rules of the config
 * too, so an extended file would turn these rules on again if this function restored only
 * `extends`. Report the loss instead, and remove the rules that need a JS plugin of an
 * extended file, because Oxlint does not start without the plugin.
 */
export function reportRemovedExtends(
  projectPath: string,
  existing: OxlintJsonConfig,
  report?: MigrationReport,
): void {
  const removed = Array.isArray(existing.extends) ? existing.extends : [];
  if (removed.length === 0 || readOxlintConfig(projectPath).extends) {
    return;
  }
  const resolver = createJsPluginResolver();
  const removedPlugins = readExtendedJsPlugins(resolver, projectPath, existing);
  const rules = new Set<string>();
  editJsonFile<OxlintConfig>(path.join(projectPath, '.oxlintrc.json'), (config) => {
    const remainingPlugins = jsPluginEntries(config).map((entry) =>
      readJsPluginNames(resolver, projectPath, entry),
    );
    const rulePlugins = new Set(rulePluginNames(config));
    // A remaining plugin has one name: the first suggested name that a rule uses.
    const remainingNames = new Set(
      remainingPlugins.map(({ names }) => names.find((name) => rulePlugins.has(name))),
    );
    // A remaining plugin without a readable name can own the rule if the extended file
    // does not show the name of its plugin either.
    const hasUnknownPlugin = remainingPlugins.some(({ names }) => names.length === 0);
    for (const layer of configLayers(config)) {
      for (const [key, value] of Object.entries(layer.rules ?? {})) {
        const { plugin } = parseRuleKey(key);
        if (
          plugin === undefined ||
          OXLINT_NATIVE_PLUGINS.has(plugin) ||
          remainingNames.has(plugin) ||
          !removedPlugins.some(
            ({ names, certain }) => names.includes(plugin) && (certain || !hasUnknownPlugin),
          )
        ) {
          continue;
        }
        if (!isDisabledRule(value)) {
          rules.add(key);
        }
        delete layer.rules?.[key];
      }
    }
    return config;
  });
  warnMigration(
    `\`@oxlint/migrate\` removed \`extends\` from .oxlintrc.json: ${removed.join(', ')}. ` +
      'The config no longer uses the rules of these files. ' +
      (rules.size > 0
        ? `The migration also removed the rules that need their JS plugins: ${[...rules].join(', ')}. `
        : '') +
      'Merge the rules that you need into `lint` in vite.config.ts.',
    report,
  );
}

/**
 * Collect the package names in the `jsPlugins` of the Oxlint config of each project,
 * and of the files that it extends. Files of the project have no `package.json` entry.
 */
function collectJsPluginPackageNames(
  resolver: ResolverFactory,
  projectPaths: Array<string>,
): Set<string> {
  const names = new Set<string>();
  function collect(filename: string, config: OxlintConfig): void {
    // Oxlint resolves a specifier from the file that declares it.
    const configDir = path.dirname(filename);
    for (const entry of jsPluginEntries(config)) {
      for (const dependency of jsPluginDependencies(
        resolver,
        configDir,
        jsPluginSpecifier(entry),
      )) {
        names.add(dependency);
      }
    }
  }
  for (const [configPath, prepared] of prepareOxlintConfigs(projectPaths).configs) {
    try {
      if (prepared instanceof Error) {
        collect(configPath, readJsonFile(configPath, true));
        continue;
      }
      const files = new Set<OxlintConfigFile>();
      collectConfigFiles(prepared.file, files);
      for (const file of files) {
        collect(file.filename, file.config);
      }
    } catch {
      // The config merge reports and preserves an invalid config.
    }
  }
  return names;
}

/**
 * Collect the packages that a source file with `jsPlugins` can name, such as the `lint`
 * block of `vite.config.ts` or a module that it imports. Values can be dynamic, so each
 * string counts, except where Oxlint reads the npm name of a native plugin: in `plugins`
 * and in the keys of rules.
 */
function addSourceJsPluginNames(
  resolver: ResolverFactory,
  projectPaths: Array<string>,
  file: string,
  source: string,
  names: Set<string>,
): void {
  if (!source.includes('jsPlugins')) {
    return;
  }
  let program: Program;
  try {
    ({ program } = parseSource(file, source));
  } catch {
    // Vite cannot load this file as a config either.
    return;
  }
  const pluginEntries = new Set<Node | null>();
  walkAstNodes(program, undefined, (node, parent) => {
    if (node.type === 'Property' && propertyName(node.key) === 'plugins') {
      const value = unwrapTypeExpression(node.value);
      for (const element of value.type === 'ArrayExpression' ? value.elements : []) {
        pluginEntries.add(element);
      }
    }
    let specifier: string | null | undefined;
    if (isString(node)) {
      specifier = node.value;
    } else if (node.type === 'TemplateLiteral') {
      specifier = node.quasis[0].value.cooked;
    }
    if (!specifier) {
      return;
    }
    const name = jsPluginPackageName(specifier);
    const isRuleKey = parent?.type === 'Property' && parent.key === node && name !== specifier;
    if (
      isNativePluginName(name) ||
      OXLINT_PLUGIN_ALIASES.has(name) ||
      ((isRuleKey || pluginEntries.has(node)) &&
        isNativePluginName(normalizeOxlintPluginName(name)))
    ) {
      return;
    }
    // Oxlint resolves the entry from the package that uses the module, not from this file.
    for (const projectPath of projectPaths) {
      for (const dependency of jsPluginDependencies(resolver, projectPath, specifier)) {
        names.add(dependency);
      }
    }
  });
}

/**
 * Find the ESLint packages that the JS plugins in the workspace need as required peers.
 * Without them a strict install fails, or Oxlint cannot load the plugin.
 */
function collectEslintPeers(
  [rootDir, ...packageDirs]: Array<string>,
  configPlugins: ReadonlySet<string>,
  sourcePlugins: ReadonlySet<string>,
): Array<EslintPeer> {
  const installed = new Map(
    [rootDir, ...packageDirs].map((dir) => [
      dir,
      collectInstallDependencyNames(readPackageJsonIfExists(path.join(dir, 'package.json'))),
    ]),
  );
  const peers = new Map<string, EslintPeer>();

  function readEslintPeers(dir: string, name: string): Array<string> {
    const required = readRequiredPeers(dir, name);
    if (required) {
      return required.filter(isEslintEcosystemDep);
    }
    // An unknown peer contract is not evidence that the plugin works without ESLint.
    // A string in a source file does not have to be a plugin.
    const isPlugin =
      isEslintEcosystemDep(name) || (configPlugins.has(name) && name !== VITE_PLUS_NAME);
    return isPlugin ? ['eslint'] : [];
  }

  function addPeers(dir: string, name: string, plugin: string): void {
    for (const peer of readEslintPeers(dir, name)) {
      const nearest = [dir, rootDir].find((candidate) => installed.get(candidate)?.has(peer));
      // Hoisting can supply a package that only another workspace package declares.
      const suppliers = nearest
        ? [nearest]
        : packageDirs.filter((candidate) => installed.get(candidate)?.has(peer));
      for (const supplier of suppliers) {
        const key = `${supplier}\0${peer}`;
        const entry = peers.get(key) ?? { dir: supplier, name: peer, plugins: [] };
        peers.set(key, entry);
        // Two packages can be peers of each other.
        if (!entry.plugins.includes(plugin)) {
          entry.plugins.push(plugin);
          addPeers(supplier, peer, plugin);
        }
      }
    }
  }

  for (const [dir, names] of installed) {
    for (const plugin of new Set([...configPlugins, ...sourcePlugins])) {
      if (names.has(plugin)) {
        addPeers(dir, plugin, plugin);
      }
    }
  }
  return [...peers.values()];
}

/** Remove the ESLint packages that stay only as peers of a plugin that another step removed. */
export function removeEslintPeers(plugin: string, report: MigrationReport): void {
  report.eslintPeers = report.eslintPeers.flatMap((peer) => {
    const plugins = peer.plugins.filter((name) => name !== plugin);
    if (plugins.length > 0) {
      return [{ ...peer, plugins }];
    }
    editJsonFile<DependencyBag>(path.join(peer.dir, 'package.json'), (pkg) => {
      if (!removeReplacedDevDependency(pkg, peer.name)) {
        return undefined;
      }
      if (Object.keys(pkg.devDependencies ?? {}).length === 0) {
        delete pkg.devDependencies;
      }
      return pkg;
    });
    return [];
  });
}

function deleteEslintConfigFiles(basePath: string, report?: MigrationReport, silent = false): void {
  const configs = detectConfigs(basePath);
  for (const file of [configs.eslintConfig, configs.eslintLegacyConfig]) {
    if (file) {
      removeMigratedConfigFile(path.join(basePath, file), report, silent);
    }
  }
}

// Bare names of packages whose sole purpose is to support ESLint. Removed
// at root cleanup. Reusable AST libraries published under
// `@typescript-eslint/*` (`utils`, `typescript-estree`, `scope-manager`,
// `types`) are deliberately absent so codemods and doc generators that
// import them directly keep working after migration.
const ESLINT_ECOSYSTEM_NAMES = new Set<string>([
  'eslint',
  'typescript-eslint',
  'eslintrc',
  'eslint-utils',
  'eslint-visitor-keys',
  'eslint-scope',
  'eslint-define-config',
  'eslint-doc-generator',
  // ESLint-only typescript-eslint entry points:
  '@typescript-eslint/eslint-plugin',
  '@typescript-eslint/parser',
  '@typescript-eslint/rule-tester',
  // Note: framework-ESLint integration modules (e.g. `@nuxt/eslint`)
  // are NOT listed here. They short-circuit the entire ESLint
  // migration via `INCOMPATIBLE_ESLINT_INTEGRATIONS`, so this list is
  // never consulted for them. Keeping them out avoids duplicating the
  // "what to do about Nuxt" decision in two places.
]);

// Flat name prefixes that mark an ESLint-only package.
const ESLINT_ECOSYSTEM_PREFIXES = ['eslint-plugin-', 'eslint-config-', 'eslint-formatter-'];

// Scopes whose every package is part of the ESLint ecosystem.
//   @eslint/*           — official ESLint scope (e.g. @eslint/js, @eslint/eslintrc)
//   @eslint-community/* — community-maintained ESLint dependencies
//   @angular-eslint/*   — Angular's ESLint integration family
const ESLINT_ECOSYSTEM_SCOPES = ['@eslint/', '@eslint-community/', '@angular-eslint/'];

/**
 * Decide whether a dependency entry should be removed alongside `eslint`
 * itself. The set is intentionally broad: anything whose only purpose is
 * to extend, configure, format, or wire ESLint becomes dead weight after
 * migration. `@types/<X>` packages are checked symmetrically with `<X>`
 * so type-only counterparts of removed runtime packages also go.
 */
function isEslintEcosystemDep(name: string): boolean {
  const stripped = name.startsWith('@types/') ? name.slice('@types/'.length) : name;
  if (ESLINT_ECOSYSTEM_NAMES.has(stripped)) {
    return true;
  }
  if (ESLINT_ECOSYSTEM_PREFIXES.some((p) => stripped.startsWith(p))) {
    return true;
  }
  if (ESLINT_ECOSYSTEM_SCOPES.some((s) => stripped.startsWith(s))) {
    return true;
  }
  // Scoped plugins/configs/formatters, e.g.:
  //   @vue/eslint-config-typescript
  //   @stylistic/eslint-plugin-ts
  //   @vitest/eslint-plugin
  if (/^@[^/]+\/eslint-(plugin|config|formatter)(-.+)?$/.test(stripped)) {
    return true;
  }
  return false;
}

/**
 * Rewrite a project's `package.json` after ESLint has been migrated to
 * Oxlint: drop every ESLint-ecosystem dependency (see
 * `isEslintEcosystemDep`), strip empty containers, and rewrite eslint
 * tokens in scripts / lint-staged. Applied uniformly to the root and to
 * every workspace package — the migration treats the whole workspace as
 * in scope for adoption, so a half-cleanup at the workspace level would
 * be inconsistent with the rest of the flow (which already replaces
 * vite-related overrides and adds vite-plus across all packages).
 *
 * `preserved` names packages in the `jsPlugins` of an Oxlint config, which
 * Oxlint will need to `import()` at lint time, the required peers of those
 * packages, packages that project files still import, and all packages if ESLint stays. They override
 * `isEslintEcosystemDep` so the cleanup step doesn't break either.
 *
 * `keptTypes` is the result of `findTypesInEslintConfig`.
 */
export function rewriteEslintPackageJson(
  packageJsonPath: string,
  preserved: ReadonlySet<string> = new Set(),
  keptTypes: ReadonlySet<string> = new Set(),
): void {
  editJsonFile<{
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    scripts?: Record<string, string>;
    'lint-staged'?: Record<string, string | Array<string>>;
  }>(packageJsonPath, (pkg) => {
    let changed = false;
    for (const name of Object.keys(pkg.devDependencies ?? {})) {
      if (
        !preserved.has(name) &&
        isEslintEcosystemDep(name) &&
        removeReplacedDevDependency(pkg, name)
      ) {
        changed = true;
      }
    }
    // Drop the field entirely if our cleanup emptied it — avoid
    // leaving `"devDependencies": {}` noise in the output.
    if (changed && Object.keys(pkg.devDependencies ?? {}).length === 0) {
      delete pkg.devDependencies;
    }
    const scriptsChanged = rewritePackageScriptFields(
      pkg,
      (scripts) => rewriteEslint(scripts, false),
      (rules) => rewriteStagedEslint(rules, keptTypes),
    );
    return changed || scriptsChanged ? pkg : undefined;
  });
}

/**
 * Rewrite tool references in lint-staged config files (JSON ones are rewritten,
 * non-JSON ones get a warning).
 */
export function rewriteToolLintStagedConfigFiles(
  projectPath: string,
  rewriteFn: (json: string) => string | null,
  toolName: string,
  report?: MigrationReport,
): void {
  for (const filename of LINT_STAGED_JSON_CONFIG_FILES) {
    const configPath = path.join(projectPath, filename);
    if (!fs.existsSync(configPath)) {
      continue;
    }
    if (filename === '.lintstagedrc' && !isJsonFile(configPath)) {
      warnMigration(
        `${displayRelative(configPath)} is not JSON — please update ${toolName} references manually`,
        report,
      );
      continue;
    }
    editJsonFile<Record<string, string | Array<string>>>(configPath, (config) =>
      rewriteScriptMap(config, rewriteFn),
    );
  }
  for (const filename of LINT_STAGED_OTHER_CONFIG_FILES) {
    const configPath = path.join(projectPath, filename);
    if (!fs.existsSync(configPath)) {
      continue;
    }
    warnMigration(
      `${displayRelative(configPath)} — please update ${toolName} references manually`,
      report,
    );
  }
}

/** Rewrite the lint-staged rules, except those for the `keptTypes`. */
function rewriteStagedEslint(serialized: string, keptTypes: ReadonlySet<string>): string | null {
  const rules = parseJsonObject(serialized);
  const converted = Object.entries(rules).filter(
    ([pattern]) => !listFileTypes(pattern).some((type) => keptTypes.has(type)),
  );
  const updated = rewriteEslint(JSON.stringify(Object.fromEntries(converted)), true);
  return updated && JSON.stringify({ ...rules, ...parseJsonObject(updated) });
}

interface StagedEslintRule {
  dir: string;
  /** The name in messages. */
  name: string;
  /** The file types in the pattern that Oxlint does not support, such as `*.json`. */
  types: Array<string>;
}

type Workspace = Parameters<typeof getWorkspaceProjectPaths>[0];

const warnKeptEslint = (name: string, reason: string, report?: MigrationReport) =>
  warnMigration(`Kept eslint and its config for ${name}, because vp lint ${reason}.`, report);

const warnUnsupportedTypes = (name: string, types: Array<string>, report?: MigrationReport) =>
  warnKeptEslint(name, `does not support ${types.join(', ')} files`, report);

function warnKeptCommands(names: Array<string>, report?: MigrationReport): void {
  for (const name of names) {
    warnKeptEslint(name, 'does not automatically replace eslint in this command', report);
  }
}

/** Read the `staged` rules in the Vite config, where migration moves the lint-staged rules. */
function readStagedBlock(dir: string) {
  const { viteConfig } = detectConfigs(dir);
  const file = path.join(dir, viteConfig ?? '');
  const { staged } = parseJsonObject((viteConfig && readLiteralConfig(file, ['staged'])) || '{}');
  return isPlainRecord(staged) ? [{ file, field: 'staged' as const, record: staged }] : [];
}

const readEslintRecords = (dirs: Array<string>) => [
  ...dirs.flatMap(readCommandRecords),
  ...dirs.flatMap(readStagedBlock),
];

/** Whether ESLint has uses that its migration keeps. */
export const hasKeptEslintUses = (workspace: Workspace): boolean =>
  findRulesBeyondOxlint(workspace).length > 0 || findKeptEslintCommands(workspace).length > 0;

/** The names of the commands that still run ESLint after the rewrite, such as `npx eslint .`. */
function findKeptEslintCommands(workspace: Workspace): Array<string> {
  const dirs = getWorkspaceProjectPaths(workspace);
  const runsEslint = createToolRunCheck(dirs, 'eslint');
  return readEslintRecords(dirs).flatMap(({ record, ...source }) => {
    const rewrite = (serialized: string) => rewriteEslint(serialized, source.field !== 'scripts');
    return Object.keys(record)
      .filter((key) =>
        recordCommands({ [key]: record[key] }).some((command) =>
          runsEslint(rewriteScriptMap({ command }, rewrite)?.command ?? command, source.file),
        ),
      )
      .map((key) => commandName(source, key, workspace.rootDir));
  });
}

/** Find the lint-staged rules that run ESLint on file types that Oxlint does not support. */
function findRulesBeyondOxlint(workspace: Workspace): Array<StagedEslintRule> {
  return readEslintRecords(getWorkspaceProjectPaths(workspace))
    .filter(({ field }) => field !== 'scripts')
    .flatMap(({ record, ...source }) =>
      Object.entries(record).flatMap(([pattern, commands]) => {
        const types = listFileTypes(pattern).filter(
          (type) => !CODE_EXTENSIONS.has(path.extname(type)),
        );
        return types.length > 0 && rewriteEslint(JSON.stringify({ commands }), true)
          ? [
              {
                dir: path.dirname(source.file),
                name: commandName(source, pattern, workspace.rootDir),
                types,
              },
            ]
          : [];
      }),
    );
}

/**
 * Find the file types in the rules that ESLint checks. With `vp lint`, the rules would pass without
 * a check of these files. ESLint only warns about a file that its config does not cover.
 */
async function findTypesInEslintConfig(
  rules: Array<StagedEslintRule>,
  workspace: Workspace,
): Promise<Set<string>> {
  const covered = new Set<string>();
  // A config can cover only some files of a type, such as `src/locales/*.json`.
  const configs = getWorkspaceProjectPaths(workspace).map((dir) => {
    const { eslintConfig } = detectConfigs(dir);
    return eslintConfig ? fs.readFileSync(path.join(dir, eslintConfig), 'utf8') : '';
  });
  const words = new Set(
    configs
      .join('\n')
      .replaceAll(/tsconfig[\w.*-]*\.json/g, '')
      .match(/[\w-]+/g),
  );
  for (const { dir, types } of rules) {
    const eslint = detectPackageMetadata(dir, 'eslint');
    for (const type of types) {
      if (
        !eslint ||
        words.has(type.replace(/^.*\./, '')) ||
        (await coversFile(eslint.path, dir, type.replace('*', 'file')))
      ) {
        covered.add(type);
      }
    }
  }
  return covered;
}

async function coversFile(eslintPath: string, cwd: string, file: string): Promise<boolean> {
  try {
    const { exitCode, stdout } = await runCommandSilently({
      command: process.execPath,
      args: [path.join(eslintPath, 'bin/eslint.js'), '--print-config', file],
      cwd,
      envs: process.env,
      timeoutMs: 60_000,
    });
    return exitCode !== 0 || stdout.toString().trim() !== 'undefined';
  } catch {
    return true;
  }
}

/**
 * Best-effort: derive the Oxlint rule-namespace a JS plugin package
 * contributes. Mirrors the conventions @oxlint/migrate uses when
 * translating ESLint configs, and the conventions Oxlint-native plugin
 * authors use (`oxlint-plugin-<name>` — see posva/pinia-colada in the
 * wild):
 *   `eslint-plugin-unocss`         → `unocss`        (rules: `unocss/order`)
 *   `oxlint-plugin-posva`          → `posva`         (rules: `posva/foo`)
 *   `@stylistic/eslint-plugin`     → `@stylistic`    (rules: `@stylistic/indent`)
 *   `@stylistic/eslint-plugin-ts`  → `@stylistic/ts` (rules: `@stylistic/ts/indent`)
 *   `@scope/oxlint-plugin-x`       → `@scope/x`
 *   anything else                  → the package name verbatim
 */
function deriveJsPluginNamespace(packageName: string): string {
  for (const prefix of ['eslint-plugin-', 'oxlint-plugin-']) {
    if (packageName.startsWith(prefix)) {
      const suffix = packageName.slice(prefix.length);
      return suffix || packageName;
    }
  }
  const scoped = packageName.match(/^(@[^/]+)\/(?:eslint|oxlint)-plugin(?:-(.+))?$/);
  if (scoped) {
    return scoped[2] ? `${scoped[1]}/${scoped[2]}` : scoped[1];
  }
  return packageName;
}

export function collectInstalledPackageCounts(
  projectPath: string,
  packages?: Array<WorkspacePackage>,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const dir of getWorkspaceProjectPaths({ rootDir: projectPath, packages })) {
    const pkg = readPackageJsonIfExists(path.join(dir, 'package.json'));
    if (pkg) {
      updateInstalledPackageCounts(counts, pkg, 1);
    }
  }
  return counts;
}

// Mirror the native aliases accepted by the Oxlint version bundled with Vite+.
const OXLINT_PLUGIN_ALIASES = new Map([
  ['@typescript-eslint', 'typescript'],
  ['typescript-eslint', 'typescript'],
  ['typescript_eslint', 'typescript'],
  ['react-hooks', 'react'],
  ['react_hooks', 'react'],
  ['deepscan', 'oxc'],
  ['import-x', 'import'],
  ['jsx-a11y-x', 'jsx-a11y'],
  ['jsx_a11y-x', 'jsx-a11y'],
  ['jsx_a11y', 'jsx-a11y'],
  ['react_perf', 'react-perf'],
  ['@next', 'nextjs'],
  ['@next/next', 'nextjs'],
]);

function normalizeOxlintPluginName(name: string): string {
  const plugin = deriveJsPluginNamespace(name);
  return OXLINT_PLUGIN_ALIASES.get(plugin) ?? plugin;
}

/** Split a rule key as Oxlint does. Core rules have no plugin. */
function parseRuleKey(key: string): { plugin?: string; rule: string } {
  const separator = key.startsWith('@') ? key.lastIndexOf('/') : key.indexOf('/');
  return separator < 0
    ? { rule: key }
    : {
        plugin: normalizeOxlintPluginName(key.slice(0, separator)),
        rule: key.slice(separator + 1),
      };
}

function isBuiltinOxlintRule(plugin: string | undefined, rule: string): boolean {
  if (plugin === undefined) {
    return (
      OXLINT_BUILTIN_RULES.has(rule) ||
      [...OXLINT_BUILTIN_RULES].some((builtin) => builtin.endsWith(`/${rule}`))
    );
  }
  if (
    plugin === 'eslint' ||
    (plugin === 'typescript' && TYPESCRIPT_COMPATIBLE_ESLINT_RULES.has(rule))
  ) {
    return OXLINT_BUILTIN_RULES.has(rule);
  }
  return OXLINT_BUILTIN_RULES.has(`${plugin}/${rule}`);
}

type NativePluginName = NonNullable<OxlintConfig['plugins']>[number];

function isNativePluginName(name: string): name is NativePluginName {
  return OXLINT_NATIVE_PLUGINS.has(name);
}

function isDisabledRule(value: unknown): boolean {
  const severity: unknown = Array.isArray(value) ? value[0] : value;
  return severity === 'off' || severity === 'allow' || severity === 0;
}

function isLocalJsPluginPath(entry: string): boolean {
  return /^(?:\.{1,2}(?:[/\\]|$)|file:)/.test(entry) || path.win32.isAbsolute(entry);
}

function createJsPluginResolver(): ResolverFactory {
  return new ResolverFactory({
    conditionNames: ['module-sync', 'node', 'import'],
    // The path of a linked package then contains the package name.
    symlinks: false,
  });
}

/** The package in `node_modules` that contains a file, or `undefined` for a file of the project. */
function installedPackageName(configDir: string, file: string): string | undefined {
  // The project itself can be in a `node_modules` directory.
  const relativePath = path.relative(configDir, file).replaceAll('\\', '/');
  const packagePath = relativePath.match(/^(?:.*\/)?node_modules\/(.+)/)?.[1];
  return packagePath && jsPluginPackageName(packagePath);
}

function readClosestPackageJson(dir: string): JsonObject | undefined {
  return readPackageJsonIfExists(path.join(findPackageDir(dir), 'package.json'));
}

/** A package can load itself by its name only through `exports`. */
function isSelfReference(configDir: string, packageName: string): boolean {
  const packageJson = readClosestPackageJson(configDir);
  return packageJson?.name === packageName && packageJson.exports !== undefined;
}

/**
 * Replace a `#` specifier with the package name or the file that the `imports` of the
 * closest package.json give it. If the target is not on disk, because the dependencies
 * are not installed or the plugin is not built, returns the targets of all conditions.
 */
function resolveImportMapEntry(
  resolver: ResolverFactory,
  configDir: string,
  specifier: string,
): Array<string> {
  if (!specifier.startsWith('#')) {
    return [specifier];
  }
  const file = resolver.sync(configDir, specifier).path;
  if (file) {
    return [installedPackageName(configDir, file) ?? file];
  }
  const imports = readClosestPackageJson(configDir)?.imports;
  if (!isObjectValue(imports)) {
    return [];
  }
  return matchSubpathMapTargets(imports, specifier);
}

/** The packages that Oxlint can need for a `jsPlugins` specifier, also if a local file re-exports them. */
function jsPluginDependencies(
  resolver: ResolverFactory,
  configDir: string,
  specifier: string,
): Array<string> {
  return resolveImportMapEntry(resolver, configDir, specifier).flatMap((target) => {
    if (!isLocalJsPluginPath(target)) {
      return [jsPluginPackageName(target)];
    }
    const installed = installedPackageName(configDir, path.resolve(configDir, target));
    return installed
      ? [installed]
      : (readLocalJsPlugin(resolver, configDir, target)?.packages ?? []).flatMap((module) =>
          jsPluginDependencies(resolver, configDir, module),
        );
  });
}

/** The file that a specifier loads, or the specifier if the package is not installed. */
function resolveJsPluginModule(
  resolver: ResolverFactory,
  configDir: string,
  specifier: string,
): string {
  return resolver.sync(configDir, specifier).path ?? specifier;
}

/** Node.js loads one module for all links to a file. */
function realModulePath(module: string): string {
  return fs.existsSync(module) ? fs.realpathSync(module) : module;
}

interface LocalJsPlugin {
  /** The name in the code, or nothing if a re-exported plugin does not show it. */
  names: Array<string>;
  /** Nothing can replace the name. */
  final: boolean;
  /** The modules in packages that the file re-exports. */
  packages: Array<string>;
}

/** The module that a default import, a default re-export, or a `require` call loads. */
function loadedModule(node: Node | undefined): string | undefined {
  if (node?.type === 'ImportDeclaration' || node?.type === 'ExportNamedDeclaration') {
    return node.source?.value;
  }
  if (
    node?.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    node.callee.name === 'require' &&
    isString(node.arguments[0])
  ) {
    return node.arguments[0].value;
  }
  return undefined;
}

/**
 * Read a literal `meta.name` without running the plugin, and follow a file that only
 * re-exports the plugin. The name is not `final` when a wrapper call, another reference
 * to the object, or a later use of `module.exports` can replace it.
 */
function readLocalJsPlugin(
  resolver: ResolverFactory,
  configDir: string,
  specifier: string,
  importers: Array<string> = [],
): LocalJsPlugin | undefined {
  try {
    const target = specifier.startsWith('file:') ? fileURLToPath(specifier) : specifier;
    // The target can be a directory or a file without its extension.
    const file = resolver.sync(configDir, target).path;
    if (!file || importers.includes(file)) {
      return undefined;
    }
    const source = fs.readFileSync(file, 'utf8');
    const { program, bindings } = parseSource(file, source);
    const bindingsByStart = new Map(bindings.map((binding) => [binding.start, binding]));
    const constants = new Map<string, { value: Node; shared: boolean }>();
    let defaultExport: Node | undefined;
    let commonJsExport: Node | undefined;
    for (const statement of program.body) {
      const declaration =
        statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
      if (declaration?.type === 'VariableDeclaration' && declaration.kind === 'const') {
        for (const declarator of declaration.declarations) {
          if (declarator.id.type === 'Identifier' && declarator.init) {
            const binding = bindingsByStart.get(declarator.id.start);
            const value = unwrapTypeExpression(declarator.init);
            if (binding?.constant) {
              const shared = binding.references.length > 1 && !isString(value);
              constants.set(declarator.id.name, { value, shared });
            }
          }
        }
      } else if (statement.type === 'ImportDeclaration') {
        const local = statement.specifiers.find(
          (item) =>
            item.type === 'ImportDefaultSpecifier' ||
            (item.type === 'ImportSpecifier' && propertyName(item.imported) === 'default'),
        )?.local;
        if (local) {
          const shared = (bindingsByStart.get(local.start)?.references.length ?? 0) > 1;
          constants.set(local.name, { value: statement, shared });
        }
      } else if (statement.type === 'ExportDefaultDeclaration') {
        defaultExport = statement.declaration;
      } else if (statement.type === 'ExportNamedDeclaration') {
        const local = statement.specifiers.find(
          (item) => propertyName(item.exported) === 'default',
        )?.local;
        if (!statement.source) {
          defaultExport ??= local;
        } else if (propertyName(local) === 'default') {
          defaultExport = statement;
        }
      } else if (statement.type === 'ExpressionStatement') {
        const expression = statement.expression;
        if (
          expression.type === 'AssignmentExpression' &&
          expression.operator === '=' &&
          expression.left.type === 'MemberExpression' &&
          expression.left.object.type === 'Identifier' &&
          expression.left.object.name === 'module' &&
          memberName(expression.left) === 'exports'
        ) {
          commonJsExport = expression.right;
        }
      }
    }

    let final = !!defaultExport || source.split('exports').length === 2;
    function resolve(node: Node | undefined): Node | undefined {
      let value = node && unwrapTypeExpression(node);
      const names = new Set<string>();
      while (value?.type === 'Identifier' && !names.has(value.name)) {
        names.add(value.name);
        const constant = constants.get(value.name);
        final &&= !constant?.shared;
        value = constant?.value;
      }
      return value;
    }

    let plugin = resolve(defaultExport ?? commonJsExport);
    const module = loadedModule(plugin);
    if (module) {
      const dir = path.dirname(file);
      const loaded = resolveJsPluginModule(resolver, dir, module);
      const inner = readLocalJsPlugin(resolver, dir, loaded, [...importers, file]);
      const packages =
        !isLocalJsPluginPath(loaded) || installedPackageName(dir, path.resolve(dir, loaded))
          ? [loaded]
          : (inner?.packages ?? []);
      return { names: inner?.names ?? [], final: final && !!inner?.final, packages };
    }
    if (plugin?.type === 'CallExpression') {
      plugin = resolve(plugin.arguments[0]);
      final = false;
    }
    if (plugin?.type !== 'ObjectExpression') {
      return undefined;
    }
    const meta = resolve(lookupProperty(plugin, 'meta').property?.value);
    if (meta?.type !== 'ObjectExpression') {
      return undefined;
    }
    const name = resolve(lookupProperty(meta, 'name').property?.value);
    return isString(name) && name.value
      ? { names: [deriveJsPluginNamespace(name.value)], final, packages: [] }
      : undefined;
  } catch {
    return undefined;
  }
}

function jsPluginPackageName(specifier: string): string {
  return specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');
}

/**
 * The rule prefixes that a specifier suggests, with the scope and without it, as in
 * `hasRulesForPlugin` of `@oxlint/migrate`: `@e18e/eslint-plugin` provides `e18e/*`.
 */
function suggestedPluginNames(specifier: string): Array<string> {
  if (isLocalJsPluginPath(specifier)) {
    return [];
  }
  const name = deriveJsPluginNamespace(jsPluginPackageName(specifier));
  return [name, name.replace(/^@(?:[^/]+\/)?/, '')];
}

/**
 * Remove references that stop Oxlint from starting (in-place), before the config
 * gets merged into `vite.config.ts`: `jsPlugins` packages that no install provides,
 * unknown `plugins[]` names, unsupported rules, and rules that no JS plugin can
 * provide. Entries with a `name` stay without a check.
 *
 * Oxlint takes the name of a JS plugin from its code (`meta.name`). A local file
 * usually shows it as a literal, but the name of a package is a guess from its
 * specifier. If the name of an entry is not certain and matches no rule, the entry
 * can provide the rules that match no entry, so keep those rules. A wrong rule that
 * stays makes Oxlint fail with the name of the plugin, but a removed rule is lost.
 * `@oxlint/migrate` removes the entries that match no rule, so the wrong rules
 * that it writes usually have no such entry next to them.
 *
 * `usesExtends`: the config belongs to an `extends` tree, and another file in
 * the tree can also provide the plugins.
 * `isBaseConfig`: other configs extend the config, and `@oxlint/migrate` did not write
 * it. Its entries stay without a check.
 * `workspacePackages`: the names of the packages in the workspace.
 * `linksWorkspacePackages`: each install links all workspace packages, although no
 * package.json lists them.
 */
export function sanitizeMigratedOxlintConfig(
  config: OxlintConfig,
  availablePackages: ReadonlySetLike<string>,
  configDir: string,
  report?: MigrationReport,
  {
    usesExtends = false,
    isBaseConfig = false,
    workspacePackages = new Set(),
    linksWorkspacePackages = false,
  }: {
    usesExtends?: boolean;
    isBaseConfig?: boolean;
    workspacePackages?: ReadonlySetLike<string>;
    linksWorkspacePackages?: boolean;
  } = {},
): void {
  // Oxlint loads the JS plugins of all layers before it reads the rules, so a
  // plugin in one override also provides rules in the base config.
  const layers: Array<OxlintConfig> = [config, ...(config.overrides ?? [])];
  // Oxlint reserves the native names, so a rule such as `react/jsx-key` does not
  // belong to `@acme/eslint-plugin-react`.
  const rulePlugins = new Set(
    layers
      .flatMap((layer) => Object.keys(layer.rules ?? {}).map((key) => parseRuleKey(key).plugin))
      .filter((plugin) => plugin !== undefined && !OXLINT_NATIVE_PLUGINS.has(plugin)),
  );
  const pluginNames = new Set<string>();
  const missingPlugins = new Set<string>();
  const missingPluginNames = new Set<string>();
  let hasUnmatchedPlugin = usesExtends;
  const resolver = createJsPluginResolver();

  function isAvailable(specifier: string, target: string): boolean {
    const packageName = jsPluginPackageName(target);
    // The dependencies can be missing in a new checkout, and a plugin of the workspace
    // can need a build, so an entry can be correct although its target is not on disk.
    if (
      isLocalJsPluginPath(target) ||
      availablePackages.has(packageName) ||
      (linksWorkspacePackages && workspacePackages.has(packageName)) ||
      isSelfReference(configDir, packageName)
    ) {
      return true;
    }
    // node_modules can still hold a package that the ESLint cleanup removed from
    // package.json, and the next install deletes it. A workspace package stays.
    return (
      (usesExtends || workspacePackages.has(packageName)) &&
      !!resolver.sync(configDir, specifier).path
    );
  }

  for (const layer of layers) {
    // The printer of `extends` modules cannot print an undefined property.
    if (!layer.jsPlugins) {
      continue;
    }
    layer.jsPlugins = layer.jsPlugins.filter((entry) => {
      if (typeof entry !== 'string') {
        pluginNames.add(entry.name);
        return true;
      }
      const targets = resolveImportMapEntry(resolver, configDir, entry);
      if (!isBaseConfig && !targets.some((target) => isAvailable(entry, target))) {
        missingPlugins.add(entry);
        for (const name of targets.flatMap(suggestedPluginNames)) {
          missingPluginNames.add(name);
        }
        return false;
      }
      let final = true;
      const names = targets.flatMap((target) => {
        const local = isLocalJsPluginPath(target)
          ? readLocalJsPlugin(resolver, configDir, target)
          : undefined;
        final &&= !!local?.final;
        return local?.names ?? suggestedPluginNames(target);
      });
      for (const name of names) {
        pluginNames.add(name);
      }
      // The Prettier migration removes the rule of its plugin, but can keep the entry.
      hasUnmatchedPlugin ||=
        !final &&
        !targets.includes(PRETTIER_ESLINT_PLUGIN) &&
        !names.some((name) => rulePlugins.has(name));
      return true;
    });
  }

  const unknownPlugins = new Set<string>();
  const unsupportedRules = new Set<string>();
  const unprovidedRules = new Set<string>();
  for (const layer of layers) {
    if (layer.plugins) {
      // A string is also iterable. The caller keeps the original file on an error.
      if (!Array.isArray(layer.plugins)) {
        throw new Error('Expected an array of plugin names: plugins');
      }
      const plugins = new Set<NativePluginName>();
      for (const name of layer.plugins) {
        const plugin = normalizeOxlintPluginName(name);
        if (isNativePluginName(plugin)) {
          plugins.add(plugin);
        } else {
          unknownPlugins.add(name);
        }
      }
      layer.plugins = [...plugins];
    }
    const rules = layer.rules ?? {};
    for (const [key, value] of Object.entries(rules)) {
      const { plugin, rule } = parseRuleKey(key);
      if (plugin === undefined || OXLINT_NATIVE_PLUGINS.has(plugin)) {
        if (!isBuiltinOxlintRule(plugin, rule)) {
          unsupportedRules.add(key);
          delete rules[key];
        }
      } else if (
        !pluginNames.has(plugin) &&
        (!hasUnmatchedPlugin || missingPluginNames.has(plugin))
      ) {
        // The loss of a disabled rule changes nothing. Presets such as
        // eslint-config-prettier disable many rules of plugins that are not in use.
        if (!isDisabledRule(value)) {
          unprovidedRules.add(key);
        }
        delete rules[key];
      }
    }
  }

  // The message does not say why the package is missing: the ESLint cleanup can
  // remove it, and `@oxlint/migrate` can name a package that the user never had
  // (`@unocss/eslint-config` becomes `eslint-plugin-unocss`).
  if (missingPlugins.size > 0) {
    warnMigration(
      `Stripped JS plugin reference(s) from the generated lint config: ${[...missingPlugins].join(', ')}. ` +
        'No matching package is present in this workspace, so loading them at lint time would fail. ' +
        'If you want their Oxlint coverage back, install each package (e.g. `vp install <name>`) and add its name back to `lint.jsPlugins` in vite.config.ts.',
      report,
    );
  }
  if (unknownPlugins.size > 0) {
    warnMigration(
      `Stripped unknown plugin reference(s) from the generated lint config: ${[...unknownPlugins].join(', ')}. ` +
        "These aren't native Oxlint plugins. JS plugins belong in `lint.jsPlugins`.",
      report,
    );
  }
  if (unprovidedRules.size > 0) {
    warnMigration(
      `Stripped JS plugin rule(s) from the generated lint config: ${[...unprovidedRules].join(', ')}. ` +
        'No entry in `lint.jsPlugins` provides them, and Oxlint does not start when a rule names a plugin that it cannot find. ' +
        "To restore them, add the plugin to `lint.jsPlugins` in vite.config.ts, for example `{ name: '<rule prefix>', specifier: '<package or path>' }`, and add the rules back.",
      report,
    );
  }
  if (unsupportedRules.size > 0) {
    warnMigration(
      `Stripped unsupported Oxlint rule(s) from the generated lint config: ${[...unsupportedRules].join(', ')}. ` +
        'These rule(s) are not available in Oxlint.',
      report,
    );
  }
}

export function warnPackageLevelEslint(rootDir: string, packages?: Array<WorkspacePackage>) {
  const hasPackageConfig = packages?.some((pkg) => {
    const { configFile, legacyConfigFile } = detectEslintProject(path.join(rootDir, pkg.path));
    return configFile || legacyConfigFile;
  });
  if (!hasPackageConfig) {
    return;
  }
  promptLog.warn(
    'ESLint detected in workspace packages but no root config found. Package-level ESLint must be migrated manually.',
  );
}

// Framework-ESLint integration packages we can't migrate cleanly today.
// When any of these is present, the ESLint migration is skipped entirely
// — the user's ESLint setup stays intact and they get told how to proceed
// manually.
//
// `@nuxt/eslint` is a Nuxt module that loads ESLint at runtime via the
// dev server and writes a generated config to `.nuxt/eslint.config.mjs`,
// which the user's `eslint.config.mjs` re-exports. Migrating it
// produces a broken state: `vite.config.ts` references `@nuxt/eslint-plugin`
// (no longer installed) and `nuxt.config.ts` still tries to load the
// removed module. Track at https://github.com/voidzero-dev/vite-plus/issues
// once an issue exists.
const INCOMPATIBLE_ESLINT_INTEGRATIONS = ['@nuxt/eslint'] as const;

/**
 * Detect framework-ESLint integration packages whose ESLint migration is
 * known to be incompatible. Returns the offending package name, or
 * `undefined` if none is present.
 */
export function detectIncompatibleEslintIntegration(
  projectPath: string,
  packages?: Array<WorkspacePackage>,
): string | undefined {
  const candidates = [projectPath, ...(packages ?? []).map((p) => path.join(projectPath, p.path))];
  for (const candidate of candidates) {
    const pkgJsonPath = path.join(candidate, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) {
      continue;
    }
    let pkg: { devDependencies?: Record<string, string>; dependencies?: Record<string, string> };
    try {
      pkg = readJsonFile(pkgJsonPath);
    } catch {
      continue;
    }
    for (const name of INCOMPATIBLE_ESLINT_INTEGRATIONS) {
      if (pkg.devDependencies?.[name] || pkg.dependencies?.[name]) {
        return name;
      }
    }
  }
  return undefined;
}

export function warnIncompatibleEslintIntegration(name: string): void {
  promptLog.warn(
    `${name} detected — automatic ESLint migration is skipped. ` +
      `${name} wires ESLint into a framework-specific flow that Vite+ cannot migrate cleanly yet. ` +
      'Your ESLint setup is preserved. ' +
      `To migrate manually, remove ${name} from package.json and re-run \`vp migrate\`.`,
  );
}

export function warnLegacyEslintConfig(legacyConfigFile: string) {
  promptLog.warn(
    `Legacy ESLint configuration detected (${legacyConfigFile}). ` +
      'Automatic migration to Oxlint requires ESLint v9+ with flat config format (eslint.config.*). ' +
      'Please upgrade to ESLint v9 first: https://eslint.org/docs/latest/use/migrate-to-9.0.0',
  );
}

export async function confirmEslintMigration(interactive: boolean): Promise<boolean> {
  if (interactive) {
    return await promptConfirm({
      message:
        'Migrate ESLint rules to Oxlint using @oxlint/migrate?\n  ' +
        styleText(
          'gray',
          "Oxlint is Vite+'s built-in linter — significantly faster than ESLint with compatible rule support. @oxlint/migrate converts your existing rules automatically.",
        ),
      initialValue: true,
    });
  }
  return true;
}

export async function promptEslintMigration(
  projectPath: string,
  interactive: boolean,
  packages?: Array<WorkspacePackage>,
): Promise<boolean> {
  const incompatible = detectIncompatibleEslintIntegration(projectPath, packages);
  if (incompatible) {
    warnIncompatibleEslintIntegration(incompatible);
    return false;
  }
  const eslintProject = detectEslintProject(projectPath, packages);
  if (eslintProject.hasDependency && !eslintProject.configFile && eslintProject.legacyConfigFile) {
    warnLegacyEslintConfig(eslintProject.legacyConfigFile);
    return false;
  }
  if (!eslintProject.hasDependency) {
    return false;
  }
  if (!eslintProject.configFile) {
    // Packages have eslint but no root config → warn and skip
    warnPackageLevelEslint(projectPath, packages ?? (await detectWorkspace(projectPath)).packages);
    return false;
  }
  const confirmed = await confirmEslintMigration(interactive);
  if (!confirmed || keepsEslint({ rootDir: projectPath, packages })) {
    return false;
  }
  const ok = await migrateEslintToOxlint(
    projectPath,
    interactive,
    eslintProject.configFile,
    packages,
  );
  if (!ok) {
    cancelAndExit('ESLint migration failed.', 1);
  }
  return true;
}

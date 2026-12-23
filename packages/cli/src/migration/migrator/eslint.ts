import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { styleText } from 'node:util';

import type { Node } from '@oxc-project/types';
import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import type { OxlintConfig } from 'oxlint';
import { compareReversed, isLessThanOrEqual, normalize } from 'verkit';

import { ResolverFactory, parseLiteralCommands, rewriteEslint } from '../../../binding/index.js';
import type { WorkspacePackage } from '../../types/index.ts';
import { cancelAndExit, confirm as promptConfirm } from '../../utils/cli-prompts.ts';
import { getVpCommand, runCommandSilently } from '../../utils/command.ts';
import { isJsonObject, isObjectValue } from '../../utils/json-value.ts';
import { editJsonFile, isJsonFile, readJsonFile } from '../../utils/json.ts';
import { fetchNpmResource, getNpmRegistry } from '../../utils/npm-config.ts';
import { displayRelative } from '../../utils/path.ts';
import { getSilentSpinner, getSpinner } from '../../utils/spinner.ts';
import { hasBaseUrlInTsconfig } from '../../utils/tsconfig.ts';
import { detectWorkspace } from '../../utils/workspace.ts';
import {
  isString,
  lookupProperty,
  memberName,
  parseSource,
  unwrapTypeExpression,
} from '../ast-utils.ts';
import { detectConfigs } from '../detector.ts';
import { getWorkspaceProjectPaths, keepImportedDevDependencies } from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import {
  LINT_STAGED_JSON_CONFIG_FILES,
  LINT_STAGED_OTHER_CONFIG_FILES,
  getCommandStartIndex,
  readPackageJsonIfExists,
  removeMigratedConfigFile,
  removeReplacedDevDependency,
  rewritePackageScriptFields,
  rewriteScriptMap,
  updateInstalledPackageCounts,
  warnMigration,
} from './shared.ts';

// Plugins Oxlint resolves natively (no JS import). Source:
// `LintPluginOptionsSchema` in `node_modules/oxlint/dist/index.d.ts`.
// Anything else in the merged `lint.plugins[]` after migration is a
// reference left over from `@oxlint/migrate` that won't resolve at lint
// time.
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
 * Resolve the `@oxlint/migrate` version to install. `@oxlint/migrate`
 * trails `oxlint` releases (published minutes to days later), so the exact
 * bundled-oxlint pin can name a version the registry does not have yet.
 * Pick the greatest published version that is not newer than the bundled
 * Oxlint. Fall back to the exact pin when the registry cannot be reached
 * and let the dlx step surface the failure.
 */
export async function resolveOxlintMigrateVersion(oxlintVersion: string): Promise<string> {
  try {
    const response = await fetchNpmResource(`${getNpmRegistry('@oxlint')}/@oxlint/migrate`, {
      headers: { accept: 'application/vnd.npm.install-v1+json' },
      timeoutMs: 5000,
    });
    if (!response.ok) {
      return oxlintVersion;
    }
    const packument: unknown = await response.json();
    const available =
      isJsonObject(packument) && isObjectValue(packument.versions) ? packument.versions : {};
    if (Object.hasOwn(available, oxlintVersion)) {
      return oxlintVersion;
    }
    const candidates = Object.keys(available).filter(
      (version) => normalize(version) && isLessThanOrEqual(version, oxlintVersion),
    );
    return candidates.length > 0 ? candidates.toSorted(compareReversed)[0] : oxlintVersion;
  } catch {
    return oxlintVersion;
  }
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
      ...getVpCommand(['dlx', migratePackage, ...args]),
      cwd,
      envs: process.env,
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

export async function migrateEslintToOxlint(
  projectPath: string,
  interactive: boolean,
  eslintConfigFile?: string,
  packages?: Array<WorkspacePackage>,
  options?: { silent?: boolean; report?: MigrationReport },
): Promise<boolean> {
  const spinner = options?.silent ? getSilentSpinner() : getSpinner(interactive);

  // Steps 1-2: Only run @oxlint/migrate if there's an eslint config at root
  if (eslintConfigFile) {
    // Pin @oxlint/migrate to the bundled oxlint version when the registry
    // has it; the package trails oxlint releases, so resolve the newest
    // published version that is not newer than the pin.
    const { versions } = await import('../versions.js');
    const migratePackage = `@oxlint/migrate@${await resolveOxlintMigrateVersion(versions.oxlint)}`;
    const migrateArgs = [
      '--merge',
      ...(!hasBaseUrlInTsconfig(projectPath) ? ['--type-aware'] : []),
      '--with-nursery',
      '--details',
    ];

    // Step 1: Generate .oxlintrc.json from ESLint config
    spinner.start('Migrating ESLint config to Oxlint...');
    const migrateResult = await runOxlintMigrateStep(
      projectPath,
      migratePackage,
      migrateArgs,
      spinner,
      'ESLint migration failed',
      `You can run \`vp dlx ${migratePackage} ${migrateArgs.join(' ')}\` manually later`,
    );
    if (!migrateResult.ok) {
      return false;
    }
    spinner.stop('ESLint config migrated to .oxlintrc.json');
    if (migrateResult.skippedRules) {
      warnMigration(migrateResult.skippedRules, options?.report);
    }

    // Step 2: Replace eslint-disable comments with oxlint-disable
    spinner.start('Replacing ESLint comments with Oxlint equivalents...');
    const replaceResult = await runOxlintMigrateStep(
      projectPath,
      migratePackage,
      ['--replace-eslint-comments'],
      spinner,
      'ESLint comment replacement failed',
      `You can run \`vp dlx ${migratePackage} --replace-eslint-comments\` manually later`,
    );
    if (replaceResult.ok) {
      spinner.stop('ESLint comments replaced');
    }
    // Continue with cleanup regardless — .oxlintrc.json was generated successfully
  }

  if (options?.report) {
    options.report.eslintMigrated = true;
  }

  // Read the generated `.oxlintrc.json` to find any packages it references
  // in `lint.jsPlugins`. Those packages need to stay in `package.json` so
  // Oxlint can actually `import()` them at lint time — without this carve-out,
  // the next step would strip them via `isEslintEcosystemDep` and we'd
  // immediately invalidate the config we just generated. Local-path
  // specifiers (`./X`, `../X`, `/X`) are skipped — they're paths, not
  // package names, and have no `package.json` entry to preserve.
  const preserveJsPlugins = collectJsPluginPackageNames(projectPath);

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
  for (const target of cleanupTargets) {
    deleteEslintConfigFiles(target, options?.report, options?.silent);
  }
  const imported = keepImportedDevDependencies(
    { rootDir: projectPath, packages },
    'ESLint',
    (name) => isEslintEcosystemDep(name) && !preserveJsPlugins.has(name),
    options?.report,
  );
  for (const target of cleanupTargets) {
    rewriteEslintPackageJson(
      path.join(target, 'package.json'),
      new Set([...preserveJsPlugins, ...(imported.get(target)?.keys() ?? [])]),
      options?.report,
    );
    rewriteEslintLintStagedConfigFiles(target, options?.report);
  }

  return true;
}

/**
 * Read `<projectPath>/.oxlintrc.json` (if any) and collect the package
 * names referenced via `lint.jsPlugins[]`. Local-path specifiers (`./X`,
 * `../X`, `/X`) are excluded — they have no `package.json` entry we'd
 * accidentally strip.
 */
function collectJsPluginPackageNames(projectPath: string): Set<string> {
  const out = new Set<string>();
  const oxlintConfigPath = path.join(projectPath, '.oxlintrc.json');
  if (!fs.existsSync(oxlintConfigPath)) {
    return out;
  }
  let config: OxlintConfig;
  try {
    config = readJsonFile(oxlintConfigPath, true);
  } catch {
    return out;
  }
  const collectFrom = (jsPlugins: OxlintConfig['jsPlugins']): void => {
    for (const entry of jsPlugins ?? []) {
      const specifier = typeof entry === 'string' ? entry : entry.specifier;
      if (!isLocalJsPluginPath(specifier)) {
        out.add(specifier);
      }
    }
  };
  collectFrom(config.jsPlugins);
  if (Array.isArray(config.overrides)) {
    for (const override of config.overrides) {
      collectFrom(override.jsPlugins);
    }
  }
  return out;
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
 * `preserved` names packages that `@oxlint/migrate` referenced via
 * `lint.jsPlugins` and that Oxlint will need to `import()` at lint time,
 * and packages that project files still import. They override
 * `isEslintEcosystemDep` so the cleanup step doesn't break either.
 */
type CommandScriptMap = Record<string, string | Array<string>>;

/**
 * Glob arguments of `eslint` (find = 'eslint') or leftover glob arguments of
 * `vp lint` (find = 'vp-lint') commands in a script. ESLint expands glob and
 * brace patterns in positional file arguments; Oxlint only accepts files and
 * directories. The token after a flag belongs to that flag
 * (`--ignore-pattern dist/**` is not a path), so it is skipped.
 */
function lintGlobArgs(script: string, find: 'eslint' | 'vp-lint'): Array<string> {
  const segments = parseLiteralCommands(script, true);
  if (!segments) {
    return [];
  }
  const globs: Array<string> = [];
  for (const tokens of segments) {
    const argv = tokens.map((token) => token.value);
    const start = getCommandStartIndex(argv);
    const isMatch =
      find === 'eslint'
        ? argv[start] === 'eslint'
        : argv[start] === 'vp' && argv[start + 1] === 'lint';
    if (!isMatch) {
      continue;
    }
    let afterFlag = false;
    for (const arg of argv.slice(start + (find === 'eslint' ? 1 : 2))) {
      if (arg.startsWith('-') && arg !== '--') {
        afterFlag = true;
        continue;
      }
      if (!afterFlag && (arg.startsWith('!') || /[*?[{]/.test(arg))) {
        globs.push(arg);
      }
      afterFlag = false;
    }
  }
  return globs;
}

/**
 * Warn about script arguments the ESLint → `vp lint` rewrite had to change or
 * could not convert. A glob with a literal prefix is rewritten to the
 * directories it selects, which lints every lintable file under them; a glob
 * without one stays in the script and `vp lint` finds no files.
 */
function warnEslintGlobRewrites(
  before: CommandScriptMap,
  after: CommandScriptMap,
  label: (name: string) => string,
  report?: MigrationReport,
): void {
  for (const [name, original] of Object.entries(before)) {
    const originals = Array.isArray(original) ? original : [original];
    const updated = after[name];
    for (const [index, script] of originals.entries()) {
      const globs = lintGlobArgs(script, 'eslint');
      if (globs.length === 0) {
        continue;
      }
      const rewritten = Array.isArray(updated) ? updated[index] : updated;
      const remaining = rewritten ? lintGlobArgs(rewritten, 'vp-lint') : [];
      if (remaining.length === 0) {
        warnMigration(
          `${label(name)} passed ${globs.map((glob) => `"${glob}"`).join(', ')} to ESLint. Oxlint does not expand glob patterns, so migration replaced them with the directories they select; vp lint now covers every lintable file under those directories. Review the script.`,
          report,
        );
      } else {
        warnMigration(
          `${label(name)} passes ${remaining.map((glob) => `"${glob}"`).join(', ')} that vp lint cannot expand: Oxlint accepts only files and directories, not glob patterns, and these have no directory prefix to select instead. Update the script to pass explicit paths or directories.`,
          report,
        );
      }
    }
  }
}

/**
 * Rewrite ESLint scripts in a package.json: rename `eslint` → `vp lint`,
 * strip ESLint-only flags, and turn glob arguments into the directories
 * they select, warning about both changes.
 */
export function rewriteEslintPackageJson(
  packageJsonPath: string,
  preserved: ReadonlySet<string> = new Set(),
  report?: MigrationReport,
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
    const beforeScripts: CommandScriptMap = { ...pkg.scripts };
    const beforeStaged: CommandScriptMap = { ...pkg['lint-staged'] };
    const scriptsChanged = rewritePackageScriptFields(pkg, rewriteEslint);
    if (scriptsChanged) {
      const file = displayRelative(packageJsonPath);
      warnEslintGlobRewrites(
        beforeScripts,
        { ...pkg.scripts },
        (name) => `${file} script "${name}"`,
        report,
      );
      warnEslintGlobRewrites(
        beforeStaged,
        { ...pkg['lint-staged'] },
        (name) => `${file} lint-staged task "${name}"`,
        report,
      );
    }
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

function rewriteEslintLintStagedConfigFiles(projectPath: string, report?: MigrationReport): void {
  rewriteToolLintStagedConfigFiles(projectPath, rewriteEslint, 'eslint', report);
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
  const paths = getWorkspaceProjectPaths({ rootDir: projectPath, packages });
  const manifests = new Set(paths.map((dir) => path.join(dir, 'package.json')));
  for (const manifest of manifests) {
    const pkg = readPackageJsonIfExists(manifest);
    if (pkg) {
      updateInstalledPackageCounts(counts, pkg, 1);
    }
  }
  return counts;
}

/**
 * Test whether a rule key (e.g. `@stylistic/ts/indent`) belongs to any
 * namespace in `namespaces`. We can't just split on the first `/` —
 * `@stylistic/eslint-plugin-ts` contributes the multi-segment namespace
 * `@stylistic/ts`, so the lookup has to try progressively longer
 * prefixes until one matches or we run out of slashes.
 */
function ruleKeyMatchesNamespace(key: string, namespaces: Set<string>): boolean {
  if (!key.includes('/')) {
    return false;
  }
  let idx = key.indexOf('/');
  while (idx !== -1) {
    if (namespaces.has(key.slice(0, idx))) {
      return true;
    }
    idx = key.indexOf('/', idx + 1);
  }
  return false;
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

function normalizeOxlintRuleNamespace(key: string): string {
  const separator = key.startsWith('@') ? key.lastIndexOf('/') : key.indexOf('/');
  if (separator < 0) {
    return key;
  }
  const plugin = deriveJsPluginNamespace(key.slice(0, separator));
  const namespace = OXLINT_PLUGIN_ALIASES.get(plugin) ?? plugin;
  return `${namespace}${key.slice(separator)}`;
}

function isBuiltinOxlintRule(key: string): boolean {
  const normalizedKey = normalizeOxlintRuleNamespace(key);
  const firstSlash = normalizedKey.indexOf('/');
  if (firstSlash === -1) {
    return (
      OXLINT_BUILTIN_RULES.has(normalizedKey) ||
      [...OXLINT_BUILTIN_RULES].some((rule) => rule.endsWith(`/${normalizedKey}`))
    );
  }
  const separator = normalizedKey.startsWith('@') ? normalizedKey.lastIndexOf('/') : firstSlash;
  const plugin = normalizedKey.slice(0, separator);
  const rule = normalizedKey.slice(separator + 1);
  if (
    plugin === 'eslint' ||
    (plugin === 'typescript' && TYPESCRIPT_COMPATIBLE_ESLINT_RULES.has(rule))
  ) {
    return OXLINT_BUILTIN_RULES.has(rule);
  }
  return OXLINT_BUILTIN_RULES.has(`${plugin}/${rule}`);
}

function hasBuiltinOxlintNamespace(key: string): boolean {
  if (!key.includes('/')) {
    return true;
  }
  return ruleKeyMatchesNamespace(normalizeOxlintRuleNamespace(key), OXLINT_NATIVE_PLUGINS);
}

/** Filter a rules object to Oxlint rules or rules under a configured JS plugin namespace. */
function filterRulesAgainstNamespaces(
  rules: NonNullable<OxlintConfig['rules']>,
  jsPluginNamespaces: Set<string>,
  droppedRules: Set<string>,
) {
  const out = { ...rules };
  for (const key of Object.keys(rules)) {
    if (
      isBuiltinOxlintRule(key) ||
      ruleKeyMatchesNamespace(key, jsPluginNamespaces) ||
      ruleKeyMatchesNamespace(normalizeOxlintRuleNamespace(key), jsPluginNamespaces)
    ) {
      continue;
    }
    delete out[key];
    if (hasBuiltinOxlintNamespace(key)) {
      droppedRules.add(key);
    }
  }
  return out;
}

function isLocalJsPluginPath(entry: string): boolean {
  return entry.startsWith('./') || entry.startsWith('../') || entry.startsWith('/');
}

function readLocalJsPluginNamespace(configDir: string, specifier: string): string | undefined {
  try {
    const file = path.resolve(configDir, specifier);
    const { program, bindings } = parseSource(file, fs.readFileSync(file, 'utf8'));
    const bindingsByStart = new Map(bindings.map((binding) => [binding.start, binding]));
    const constants = new Map<string, Node>();
    let defaultExport: Node | undefined;
    let commonJsExport: Node | undefined;
    for (const statement of program.body) {
      const declaration =
        statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
      if (declaration?.type === 'VariableDeclaration' && declaration.kind === 'const') {
        for (const declarator of declaration.declarations) {
          if (declarator.id.type === 'Identifier' && declarator.init) {
            const binding = bindingsByStart.get(declarator.id.start);
            const initializer = unwrapTypeExpression(declarator.init);
            // Another reference to an object can modify its metadata.
            if (binding?.constant && (binding.references.length === 1 || isString(initializer))) {
              constants.set(declarator.id.name, initializer);
            }
          }
        }
      } else if (statement.type === 'ExportDefaultDeclaration') {
        defaultExport = statement.declaration;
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

    function resolve(node: Node | undefined): Node | undefined {
      const value = node && unwrapTypeExpression(node);
      return value?.type === 'Identifier' ? constants.get(value.name) : value;
    }

    let plugin = resolve(defaultExport ?? commonJsExport);
    if (plugin?.type === 'CallExpression') {
      plugin = resolve(plugin.arguments[0]);
    }
    if (plugin?.type !== 'ObjectExpression') {
      return undefined;
    }
    const meta = resolve(lookupProperty(plugin, 'meta').property?.value);
    if (meta?.type !== 'ObjectExpression') {
      return undefined;
    }
    const name = resolve(lookupProperty(meta, 'name').property?.value);
    return isString(name) && name.value ? deriveJsPluginNamespace(name.value) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Sort a jsPlugins array into installed entries (kept) and string
 * entries for packages that aren't present in the workspace. Object-form
 * entries (`{ name, specifier }`) and string entries that look like
 * local paths (`./X`, `/X`, `../X`) are passed through — Oxlint resolves
 * them itself.
 */
function partitionJsPlugins(
  entries: NonNullable<OxlintConfig['jsPlugins']>,
  availablePackages: ReadonlySetLike<string>,
) {
  const kept: NonNullable<OxlintConfig['jsPlugins']> = [];
  const dropped: Array<string> = [];
  for (const entry of entries) {
    if (typeof entry !== 'string') {
      kept.push(entry);
      continue;
    }
    // Local-path specifiers don't go through `package.json`; preserve
    // them so users with hand-authored local plugin imports survive
    // a `vp migrate` re-run.
    if (isLocalJsPluginPath(entry)) {
      kept.push(entry);
      continue;
    }
    if (availablePackages.has(entry)) {
      kept.push(entry);
    } else {
      dropped.push(entry);
    }
  }
  return { kept, dropped };
}

/** Build the set of rule-key namespaces backed by a given jsPlugins set. */
function jsPluginsToNamespaces(
  entries: NonNullable<OxlintConfig['jsPlugins']>,
  configDir?: string,
): Set<string> {
  const ns = new Set<string>();
  for (const entry of entries) {
    if (typeof entry === 'string') {
      if (configDir && isLocalJsPluginPath(entry)) {
        const name = readLocalJsPluginNamespace(configDir, entry);
        if (name) {
          ns.add(name);
        }
      } else {
        ns.add(deriveJsPluginNamespace(entry));
      }
    } else if (entry && typeof entry === 'object' && 'name' in entry && entry.name) {
      ns.add(entry.name);
    }
  }
  // Empty-string namespace (e.g. from `eslint-plugin-` with no suffix)
  // would smuggle slash-prefixed rules through; drop it defensively.
  ns.delete('');
  return ns;
}

function warnMissingJsPlugins(plugins: Set<string>, report?: MigrationReport): void {
  if (plugins.size > 0) {
    warnMigration(
      `Stripped JS plugin reference(s) from the generated lint config: ${[...plugins].join(', ')}. ` +
        'No matching package is present in this workspace, so loading them at lint time would fail. ' +
        'If you want their Oxlint coverage back, install each package (e.g. `vp install <name>`) and add its name back to `lint.jsPlugins` in vite.config.ts.',
      report,
    );
  }
}

/** Only remove known missing references: inherited plugins can supply other namespaces at runtime. */
export function sanitizeInheritedJsPlugins(
  config: OxlintConfig,
  availablePackages: ReadonlySetLike<string>,
  configDir: string,
  report?: MigrationReport,
): void {
  const availableSpecifiers = new Set<string>();
  let resolver: ResolverFactory | undefined;
  for (const layer of [config, ...(config.overrides ?? [])]) {
    for (const entry of layer.jsPlugins ?? []) {
      if (typeof entry !== 'string' || availableSpecifiers.has(entry)) {
        continue;
      }
      if (
        availablePackages.has(entry) ||
        availablePackages.has(
          entry
            .split('/')
            .slice(0, entry.startsWith('@') ? 2 : 1)
            .join('/'),
        ) ||
        /^\.{1,2}[/\\]/.test(entry) ||
        path.win32.isAbsolute(entry)
      ) {
        availableSpecifiers.add(entry);
        continue;
      }
      resolver ??= new ResolverFactory({ conditionNames: ['module-sync', 'node', 'import'] });
      if (resolver.sync(configDir, entry).path) {
        availableSpecifiers.add(entry);
      }
    }
  }
  const droppedPlugins = new Set<string>();
  function sanitizeLayer(layer: OxlintConfig, inheritedDropped = new Set<string>()): Set<string> {
    const { kept, dropped } = partitionJsPlugins(layer.jsPlugins ?? [], availableSpecifiers);
    if (dropped.length > 0) {
      layer.jsPlugins = kept;
      for (const plugin of dropped) {
        droppedPlugins.add(plugin);
      }
    }
    const droppedNamespaces = new Set([...inheritedDropped, ...jsPluginsToNamespaces(dropped)]);
    for (const namespace of jsPluginsToNamespaces(kept)) {
      droppedNamespaces.delete(namespace);
    }
    if (layer.plugins) {
      layer.plugins = layer.plugins.filter(
        (plugin) => !droppedNamespaces.has(plugin) || OXLINT_NATIVE_PLUGINS.has(plugin),
      );
    }
    for (const rule of Object.keys(layer.rules ?? {})) {
      if (ruleKeyMatchesNamespace(rule, droppedNamespaces) && !isBuiltinOxlintRule(rule)) {
        delete layer.rules?.[rule];
      }
    }
    return droppedNamespaces;
  }
  const droppedNamespaces = sanitizeLayer(config);
  for (const override of config.overrides ?? []) {
    sanitizeLayer(override, droppedNamespaces);
  }
  warnMissingJsPlugins(droppedPlugins, report);
}

/**
 * Sanitize the `.oxlintrc.json` produced by `@oxlint/migrate` (in-place)
 * before it gets merged into `vite.config.ts`. Drop references that
 * won't resolve at lint time and warn the user.
 *
 * Why: `@oxlint/migrate` can emit `jsPlugins[]` / `plugins[]` / `rules`
 * entries referring to packages the user never installed (e.g.
 * translating `@unocss/eslint-config` into `eslint-plugin-unocss`),
 * to plugins outside Oxlint's native set, or under namespaces no
 * surviving plugin contributes. Without sanitization, `vp lint` aborts
 * with "Failed to load JS plugin" / "Plugin not found" before running
 * any rule. This produces a degraded-but-functional config instead.
 *
 * Per-override entries (`overrides[].jsPlugins`, `.plugins`, `.rules`)
 * are sanitized independently — an override can introduce its own
 * jsPlugin, so namespace availability is computed per-override (base
 * namespaces ∪ the override's own surviving jsPlugins' namespaces).
 */
export function sanitizeMigratedOxlintConfig(
  config: OxlintConfig,
  availablePackages: ReadonlySetLike<string>,
  configDir: string,
  report?: MigrationReport,
): void {
  // Track everything we strip so we can warn the user.
  const allDroppedJsPlugins = new Set<string>();
  const allDroppedPlugins = new Set<string>();
  const allDroppedRules = new Set<string>();

  // 1. Sanitize base-level jsPlugins.
  const baseSplit = partitionJsPlugins(config.jsPlugins ?? [], availablePackages);
  for (const n of baseSplit.dropped) {
    allDroppedJsPlugins.add(n);
  }
  if (config.jsPlugins && baseSplit.dropped.length > 0) {
    config.jsPlugins = baseSplit.kept;
  }

  // 2. Base namespaces = native plugins + surviving jsPlugins' namespaces.
  const jsPluginNamespaces = jsPluginsToNamespaces(baseSplit.kept);
  const baseNamespaces = new Set<string>(OXLINT_NATIVE_PLUGINS);
  for (const ns of jsPluginNamespaces) {
    baseNamespaces.add(ns);
  }
  const baseRuleNamespaces = jsPluginsToNamespaces(baseSplit.kept, configDir);

  // 3. Sanitize base-level plugins[] against base namespaces.
  if (config.plugins) {
    type PluginEntry = NonNullable<OxlintConfig['plugins']>[number];
    const keptPlugins: Array<PluginEntry> = [];
    for (const p of config.plugins) {
      if (baseNamespaces.has(p)) {
        keptPlugins.push(p);
      } else {
        allDroppedPlugins.add(p);
      }
    }
    if (keptPlugins.length !== config.plugins.length) {
      config.plugins = keptPlugins;
    }
  }

  // 4. Sanitize base rules. Guard the reassignment to avoid adding a
  // `rules: undefined` property that would shift downstream key
  // emission in the merged vite.config.ts.
  if (config.rules) {
    const filtered = filterRulesAgainstNamespaces(
      config.rules,
      baseRuleNamespaces,
      allDroppedRules,
    );
    if (Object.keys(filtered).length !== Object.keys(config.rules).length) {
      config.rules = filtered;
    }
  }

  // 5. Sanitize each override INDEPENDENTLY. An override can declare
  // its own `jsPlugins` / `plugins`, so we compute a per-override
  // namespace set: base namespaces ∪ the override's own surviving
  // jsPlugins' namespaces. If `override.plugins` is present it
  // replaces base.plugins per Oxlint's schema, but for namespace
  // resolution we still include the base set (rules under a base
  // namespace are still valid inside the override).
  if (Array.isArray(config.overrides)) {
    for (const override of config.overrides) {
      // Override jsPlugins.
      let overrideSurvivors: NonNullable<OxlintConfig['jsPlugins']> = [];
      if (override.jsPlugins) {
        const split = partitionJsPlugins(override.jsPlugins, availablePackages);
        for (const n of split.dropped) {
          allDroppedJsPlugins.add(n);
        }
        if (split.dropped.length > 0) {
          override.jsPlugins = split.kept;
        }
        overrideSurvivors = split.kept;
      }
      const overrideJsPluginNamespaces = new Set<string>(jsPluginNamespaces);
      for (const ns of jsPluginsToNamespaces(overrideSurvivors)) {
        overrideJsPluginNamespaces.add(ns);
      }
      const overrideNamespaces = new Set<string>([
        ...OXLINT_NATIVE_PLUGINS,
        ...overrideJsPluginNamespaces,
      ]);

      // Override plugins[].
      if (override.plugins) {
        type OverridePluginEntry = NonNullable<typeof override.plugins>[number];
        const keptOverridePlugins: Array<OverridePluginEntry> = [];
        for (const p of override.plugins) {
          if (overrideNamespaces.has(p)) {
            keptOverridePlugins.push(p);
          } else {
            allDroppedPlugins.add(p);
          }
        }
        if (keptOverridePlugins.length !== override.plugins.length) {
          override.plugins = keptOverridePlugins;
        }
      }

      // Override rules.
      if (override.rules) {
        const overrideRuleNamespaces = new Set<string>([
          ...baseRuleNamespaces,
          ...jsPluginsToNamespaces(overrideSurvivors, configDir),
        ]);
        const filtered = filterRulesAgainstNamespaces(
          override.rules,
          overrideRuleNamespaces,
          allDroppedRules,
        );
        if (Object.keys(filtered).length !== Object.keys(override.rules).length) {
          override.rules = filtered;
        }
      }
    }
  }

  // 6. Warn.
  //
  // We deliberately don't try to distinguish "we just removed this
  // package as part of the ESLint-ecosystem cleanup" from "the user
  // never had it installed" — the only honest signal we have is "not
  // in any package.json after cleanup", and a name-based heuristic
  // (matches `eslint-plugin-*`?) misclassifies the @oxlint/migrate
  // phantom-reference case (e.g. `@unocss/eslint-config` translating
  // into `eslint-plugin-unocss` even though the user never had it).
  // A single accurate message covers both paths.
  warnMissingJsPlugins(allDroppedJsPlugins, report);
  if (allDroppedPlugins.size > 0) {
    warnMigration(
      `Stripped unknown plugin reference(s) from the generated lint config: ${[...allDroppedPlugins].join(', ')}. ` +
        "These aren't native Oxlint plugins and no surviving JS plugin contributes them.",
      report,
    );
  }
  if (allDroppedRules.size > 0) {
    warnMigration(
      `Stripped unsupported Oxlint rule(s) from the generated lint config: ${[...allDroppedRules].join(', ')}. ` +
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
  if (!confirmed) {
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

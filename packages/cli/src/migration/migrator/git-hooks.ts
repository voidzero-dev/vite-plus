import fs from 'node:fs';
import path from 'node:path';

import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import { spawnSync } from 'cross-spawn';
import { globSync } from 'tinyglobby';
import { coerce } from 'verkit';

import type { LiteralCommandToken } from '../../../binding/index.js';
import {
  parseConfigArgs,
  parseLiteralCommands,
  readLiteralConfig,
  rewriteScripts,
} from '../../../binding/index.js';
import {
  DEFAULT_HOOKS_DIR,
  findUnsafeHookInstallPath,
  HOOK_STUB_SCRIPT,
  hookScript,
  isVitePlusDispatcherScript,
  SUPPORTED_GIT_HOOK_NAMES,
  validateHooksDir,
} from '../../config/hooks.ts';
import type { WorkspaceInfo, WorkspacePackage } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import { getVpCommand } from '../../utils/command.ts';
import { documentationUrl } from '../../utils/documentation.ts';
import { findGitRoot } from '../../utils/git.ts';
import { isObjectValue } from '../../utils/json-value.ts';
import { editJsonFile, isJsonFile, readJsonFile } from '../../utils/json.ts';
import { readYamlFile } from '../../utils/yaml.ts';
import {
  checkIgnoresSettings,
  collectFormatterUsage,
  findFormatterInCommands,
  findKeptOxcTools,
  findUncertainStagedConfig,
  hasStagedConfigInViteConfig,
  mergeStagedConfigToViteConfig,
  removeLintStagedFromPackageJson,
  rewriteLintStagedConfigFile,
  scriptRulesYamlForPackage,
  usesPrettier,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import type { DependencyBag, KeptOxcTools } from './shared.ts';
import {
  getCommandStartIndex,
  infoMigration,
  LINT_STAGED_ALL_CONFIG_FILES,
  LINT_STAGED_JSON_CONFIG_FILES,
  LINT_STAGED_OTHER_CONFIG_FILES,
  removeReplacedDevDependency,
  rewriteScriptMap,
  SHELL_STATE_COMMANDS,
  warnMigration,
} from './shared.ts';

const OTHER_HOOK_TOOLS = ['simple-git-hooks', 'lefthook', 'yorkie'] as const;
/** Hook tools that a project can use through a config file, without an npm dependency. */
const HOOK_TOOL_CONFIG_FILES: ReadonlyArray<{ tool: string; files: ReadonlyArray<string> }> = [
  {
    tool: 'lefthook',
    files: ['lefthook', 'lefthook-local'].flatMap((name) =>
      [name, `.${name}`, `.config/${name}`].flatMap((base) =>
        ['yml', 'yaml', 'json', 'jsonc', 'toml'].map((extension) => `${base}.${extension}`),
      ),
    ),
  },
  { tool: 'pre-commit', files: ['.pre-commit-config.yaml', '.pre-commit-config.yml'] },
  { tool: 'prek', files: ['prek.toml'] },
];
/** Hooks that Git also runs from its own hooks directory, but Vite+ has no support for. */
const UNSUPPORTED_GIT_HOOK_NAMES = [
  'post-index-change',
  'push-to-checkout',
  'reference-transaction',
  'sendemail-validate',
];
const SUPPORTED_GIT_HOOK_NAME_SET = new Set<string>(SUPPORTED_GIT_HOOK_NAMES);

function removeReplacedStagedPackage(packageJsonPath: string): void {
  editJsonFile<DependencyBag>(packageJsonPath, (pkg) =>
    removeReplacedDevDependency(pkg, 'lint-staged') ? pkg : undefined,
  );
}

export function detectLegacyGitHooksMigrationCandidate(projectPath: string): boolean {
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return false;
  }
  const pkg = readJsonFile(packageJsonPath) as {
    scripts?: Record<string, string>;
    'lint-staged'?: unknown;
  };
  return pkg['lint-staged'] !== undefined;
}

function hasHuskySetup(
  projectPath: string,
  pkg: {
    scripts?: Record<string, string>;
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    husky?: unknown;
  },
): boolean {
  return (
    pkg.devDependencies?.husky !== undefined ||
    pkg.dependencies?.husky !== undefined ||
    pkg.optionalDependencies?.husky !== undefined ||
    pkg.peerDependencies?.husky !== undefined ||
    pkg.husky !== undefined ||
    (pkg.scripts?.prepare ? /\bhusky\b/.test(pkg.scripts.prepare) : false) ||
    fs.existsSync(path.join(projectPath, '.husky'))
  );
}

export function hasExistingViteHooksPolicy(projectPath: string): boolean {
  const hooksDir = path.join(projectPath, findHooksDir(projectPath));
  const stats = fs.lstatSync(hooksDir, { throwIfNoEntry: false });
  if (!stats?.isDirectory()) {
    return false;
  }
  return fs
    .readdirSync(hooksDir, { withFileTypes: true })
    .some((entry) => entry.isFile() && SUPPORTED_GIT_HOOK_NAME_SET.has(entry.name));
}

/**
 * List the supported hook files present in the hooks directory, in canonical order.
 */
function listExistingViteHookNames(hooksDir: string): Array<string> {
  return SUPPORTED_GIT_HOOK_NAMES.filter((hookName) =>
    fs.lstatSync(path.join(hooksDir, hookName), { throwIfNoEntry: false })?.isFile(),
  );
}

/** Full setup requires project hooks, a refresh lifecycle, and a current,
 * executable dispatcher selected by core.hooksPath at the repository root.
 * Migration adds no hook for an uncertain `staged` value, so none is required then. */
export function isViteHooksSetupComplete(projectPath: string): boolean {
  if (!hasExistingViteHooksPolicy(projectPath) && !findUncertainStagedConfig(projectPath)) {
    return false;
  }
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return false;
  }
  const pkg = readJsonFile(packageJsonPath) as { scripts?: Record<string, string> };
  const hooksDir = findHooksDir(projectPath);
  if (!hasVpConfigLifecycleScript(pkg.scripts, hooksDir)) {
    return false;
  }
  const gitRoot = findGitRoot(projectPath);
  if (!gitRoot || path.resolve(projectPath) !== path.resolve(gitRoot)) {
    return false;
  }
  if (normalizeGitHooksPath(getConfiguredHooksPath(projectPath)) !== `${hooksDir}/_`) {
    return false;
  }
  if (findUnsafeHookInstallPath(projectPath, hooksDir)) {
    return false;
  }
  const dispatcherDir = path.join(projectPath, hooksDir, '_');
  for (const name of ['h', ...listExistingViteHookNames(path.join(projectPath, hooksDir))]) {
    const filePath = path.join(dispatcherDir, name);
    const stats = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stats?.isFile()) {
      return false;
    }
    // `vp config` chmods the dispatcher files to 0755; git ignores hooks that
    // are not executable. Windows has no POSIX execute bits to check.
    if (process.platform !== 'win32' && (stats.mode & 0o111) === 0) {
      return false;
    }
    const expectedContent = name === 'h' ? hookScript(hooksDir) : HOOK_STUB_SCRIPT;
    if (fs.readFileSync(filePath, 'utf8') !== expectedContent) {
      return false;
    }
  }
  return true;
}

function hasVpConfigLifecycleScript(
  scripts: Record<string, string> | undefined,
  hooksDir: string,
): boolean {
  return [scripts?.prepare, scripts?.postinstall].some((script) =>
    vpConfigHookCommands(script).some(
      (command) => command.hooksEnabled && command.hooksDir === hooksDir,
    ),
  );
}

interface VpConfigHookCommand {
  args: Array<LiteralCommandToken>;
  /** Where the command ends in the script. */
  end: number;
  hooksDir: string;
  hooksEnabled: boolean;
}

/** Only recognize literal invocations in the project directory. Text passed
 * to echo, node, or another command must not count as a dispatcher refresh. */
function vpConfigHookCommands(script: string | undefined): Array<VpConfigHookCommand> {
  if (!script) {
    return [];
  }
  let commands = parseLiteralCommands(script, true);
  // Preserve a leading refresh even when later commands need shell evaluation.
  // installGitHooks prepends this form, with `|| true` for Yarn 2+ postinstall,
  // when it cannot rewrite an existing script.
  const separator = script.indexOf('&&');
  if (!commands && separator !== -1) {
    const head = script.slice(0, separator).replace(/\s*\|\|\s*true\s*$/, '');
    const first = parseLiteralCommands(head, false)?.[0];
    commands = first?.length ? [first] : null;
  }
  if (!commands) {
    return [];
  }
  const result: Array<VpConfigHookCommand> = [];
  for (const tokens of commands) {
    const values = tokens.map(({ value }) => value);
    if (/^[A-Za-z_]\w*=/.test(values[0] ?? '')) {
      // Environment overrides can disable hooks or redirect Git operations.
      return result;
    }
    if (SHELL_STATE_COMMANDS.includes(values[0])) {
      return result;
    }
    const start = getCommandStartIndex(values);
    if (values[start] !== 'vp' || values[start + 1] !== 'config') {
      continue;
    }
    const args = tokens.slice(start + 2);
    // The native parser prints help; do not invoke it for help-only scripts.
    if (args.some(({ value }) => value === '--help' || value === '-h')) {
      continue;
    }
    const parsed = parseConfigArgs(args.map(({ value }) => value));
    if (parsed.status === 'ok') {
      result.push({
        args,
        end: tokens.at(-1)?.end ?? 0,
        hooksDir: normalizeGitHooksPath(parsed.value.hooksDir ?? DEFAULT_HOOKS_DIR),
        hooksEnabled: parsed.value.hooks !== false,
      });
    }
  }
  return result;
}

/**
 * Drop `--no-hooks` from every `vp config` for the default directory in a script, keeping
 * other commands and flags intact. Returns null when the script has no
 * `vp config` invocation to rewrite.
 */
function enableVpConfigHooks(script: string): string | null {
  const flags = vpConfigHookCommands(script).flatMap(({ args, hooksDir }) =>
    hooksDir === DEFAULT_HOOKS_DIR ? args.filter(({ value }) => value === '--no-hooks') : [],
  );
  if (!flags.length) {
    return null;
  }
  for (const flag of flags.toReversed()) {
    script = script.slice(0, flag.start).trimEnd() + script.slice(flag.end);
  }
  return script;
}

const HOOK_LIFECYCLE_SCRIPTS = ['prepare', 'postinstall'];

/**
 * Find the directory in which the project's own `vp config` installs the hook dispatcher.
 * The installs of a migration skip that command, but a later command in the script can
 * need `core.hooksPath`, so migration must do the same setup.
 */
function findProjectHooksDir(projectPath: string): string | undefined {
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return undefined;
  }
  const { scripts }: { scripts?: Record<string, string> } = readJsonFile(packageJsonPath);
  return HOOK_LIFECYCLE_SCRIPTS.flatMap((name) => vpConfigHookCommands(scripts?.[name])).find(
    ({ hooksDir, hooksEnabled }) => hooksEnabled && !validateHooksDir(hooksDir),
  )?.hooksDir;
}

/**
 * Find the directory for the Vite+ hooks of the project. `vp config` leaves another
 * `core.hooksPath` unchanged, so a custom directory applies only if that is not set, or if
 * it already selects the Vite+ dispatcher in this directory.
 */
function findHooksDir(projectPath: string): string {
  const hooksDir = findProjectHooksDir(projectPath) ?? DEFAULT_HOOKS_DIR;
  if (hooksDir === DEFAULT_HOOKS_DIR) {
    return hooksDir;
  }
  const configuredHooksPath = getConfiguredHooksPath(projectPath);
  const canUse =
    !configuredHooksPath ||
    (normalizeGitHooksPath(configuredHooksPath) === `${hooksDir}/_` &&
      isVitePlusDispatcherScript(path.join(projectPath, hooksDir, '_')));
  return canUse ? hooksDir : DEFAULT_HOOKS_DIR;
}

/**
 * Add `--no-hooks` to each `vp config` that an install runs, so that later
 * installs also leave the current Git hooks active. When a script in
 * `userScripts` already sets up hooks, the user chose it, and it stays unchanged.
 */
export function disableLifecycleHooksSetup(
  projectPath: string,
  userScripts: Record<string, string> = {},
): void {
  editJsonFile<{ scripts?: Record<string, string> }>(
    path.join(projectPath, 'package.json'),
    (pkg) => {
      const { scripts = {} } = pkg;
      let changed = false;
      for (const name of HOOK_LIFECYCLE_SCRIPTS) {
        const userCommands = vpConfigHookCommands(userScripts[name]);
        if (userCommands.some(({ hooksEnabled }) => hooksEnabled)) {
          continue;
        }
        // The last command comes first, so that the positions of the others stay correct.
        for (const command of vpConfigHookCommands(scripts[name]).toReversed()) {
          if (command.hooksEnabled) {
            const script = scripts[name];
            scripts[name] =
              `${script.slice(0, command.end)} --no-hooks${script.slice(command.end)}`;
            changed = true;
          }
        }
      }
      return changed ? pkg : undefined;
    },
  );
}

/**
 * Keep the hooks of an existing repository when a template adds the project at
 * `projectPath` to it and hooks are not set up. Git uses one hooks directory for the
 * whole repository, and `prepare: vp config` from the template would replace it. Call
 * this before the first install, which runs the script.
 */
export function keepRepositoryHooks(
  projectPath: string,
  {
    packages = [],
    userScripts,
  }: {
    /** The workspace packages of a new project. An install runs their scripts too. */
    packages?: ReadonlyArray<WorkspacePackage>;
    /** The scripts of an existing project before the template ran in it. */
    userScripts?: Record<string, string>;
  } = {},
): void {
  const gitRoot = findGitRoot(projectPath);
  if (!gitRoot) {
    return;
  }
  // Below the root, `vp config` would select another directory also for Vite+ hooks.
  if (path.resolve(gitRoot) === path.resolve(projectPath)) {
    const hooksPath = normalizeGitHooksPath(getConfiguredHooksPath(projectPath));
    if (hooksPath === '.vite-hooks/_' || findActiveGitHooks(projectPath).length === 0) {
      return;
    }
  }
  // The user owns the packages of an existing project.
  for (const { path: dir } of [{ path: '' }, ...(userScripts ? [] : packages)]) {
    const packagePath = path.join(projectPath, dir);
    if (fs.existsSync(path.join(packagePath, 'package.json'))) {
      disableLifecycleHooksSetup(packagePath, userScripts);
    }
  }
}

function findNonRegularViteHookPath(projectPath: string, hooksDir: string): string | null {
  for (const hookName of SUPPORTED_GIT_HOOK_NAMES) {
    const hookPath = path.join(projectPath, hooksDir, hookName);
    const stats = fs.lstatSync(hookPath, { throwIfNoEntry: false });
    if (stats && !stats.isFile()) {
      return path.join(hooksDir, hookName);
    }
  }
  return null;
}

function findWorkspacePackageHookPolicy(
  workspaceRoot: string,
  packages: ReadonlyArray<WorkspacePackage>,
): string | null {
  for (const pkg of packages) {
    const packagePath = path.join(workspaceRoot, pkg.path);
    // The preflight of the root covers a root that is also a workspace package.
    if (path.resolve(packagePath) === path.resolve(workspaceRoot)) {
      continue;
    }
    if (hasExistingViteHooksPolicy(packagePath)) {
      return `Detected project-owned Vite+ hooks in workspace package "${pkg.path}" — leaving the existing hook setup unchanged.`;
    }

    const packageJsonPath = path.join(packagePath, 'package.json');
    const pkgContent = fs.existsSync(packageJsonPath) ? readJsonFile(packageJsonPath) : {};
    if (hasHuskySetup(packagePath, pkgContent)) {
      return `Detected Husky in workspace package "${pkg.path}" — leaving its hooks, configuration, and dependencies unchanged.`;
    }
    const deps = isObjectValue(pkgContent.devDependencies) ? pkgContent.devDependencies : undefined;
    const prodDeps = isObjectValue(pkgContent.dependencies) ? pkgContent.dependencies : undefined;
    for (const tool of OTHER_HOOK_TOOLS) {
      if (deps?.[tool] || prodDeps?.[tool] || pkgContent[tool]) {
        return `Detected ${tool} in workspace package "${pkg.path}" — leaving the existing hook setup unchanged.`;
      }
    }

    // A nested repository can have a package-local hooksPath even when it has
    // no hook-tool dependency or conventional hook directory to detect.
    const gitRoot = findGitRoot(packagePath);
    if (gitRoot && path.resolve(packagePath) === path.resolve(gitRoot)) {
      const configuredHooksPath = getConfiguredHooksPath(packagePath);
      const normalizedHooksPath = normalizeGitHooksPath(configuredHooksPath);
      if (configuredHooksPath && normalizedHooksPath !== '.vite-hooks/_') {
        return `core.hooksPath is already set to "${configuredHooksPath}" in workspace package "${pkg.path}" — leaving the existing hook setup unchanged.`;
      }
    }
  }
  return null;
}

/** Find the config files of hook tools in the project. */
export function findHookToolConfigs(projectPath: string): Array<{ tool: string; file: string }> {
  return HOOK_TOOL_CONFIG_FILES.flatMap(({ tool, files }) =>
    files.flatMap((file) => (fs.existsSync(path.join(projectPath, file)) ? [{ tool, file }] : [])),
  );
}

/** Describe the hook tool that a config file in the project selects, if any. */
function findConfiguredHookTool(projectPath: string): string | null {
  const [config] = findHookToolConfigs(projectPath);
  return config ? `${config.tool} (${config.file})` : null;
}

/** Find the hook files that Git runs now, from `core.hooksPath` or its own hooks directory. */
export function findActiveGitHooks(projectPath: string): Array<string> {
  // Linked worktrees use the hooks directory of the main repository.
  const result = spawnSync('git', ['rev-parse', '--git-path', 'hooks'], {
    cwd: projectPath,
    stdio: 'pipe',
  });
  if (result.status !== 0) {
    return [];
  }
  const hooksDir = path.resolve(projectPath, result.stdout.toString().trim());
  // Git ignores hooks that are not executable. Windows has no execute bits to check.
  return listGitHookFiles(hooksDir).filter(
    (file) => process.platform === 'win32' || (fs.statSync(file).mode & 0o111) !== 0,
  );
}

function listGitHookFiles(hooksDir: string): Array<string> {
  return [...SUPPORTED_GIT_HOOK_NAMES, ...UNSUPPORTED_GIT_HOOK_NAMES].flatMap((hookName) => {
    const file = path.join(hooksDir, hookName);
    return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? [file] : [];
  });
}

/**
 * Find the hook files with the commands that the current Git hooks run. For Husky and Vite+,
 * `core.hooksPath` selects a `_` directory, and its launchers run the hooks next to it.
 */
export function findGitHookScripts(projectPath: string): Array<string> {
  const activeHooks = findActiveGitHooks(projectPath);
  // A new clone does not have `core.hooksPath` before the first install.
  const directories = ['.husky', DEFAULT_HOOKS_DIR, findHooksDir(projectPath)].map((dir) =>
    path.join(projectPath, dir),
  );
  for (const hooksDir of activeHooks.map((file) => path.dirname(file))) {
    if (path.basename(hooksDir) === '_') {
      directories.push(path.dirname(hooksDir));
    }
  }
  // A `scripts` entry in the config of Lefthook runs a file from the directory of its hook.
  const lefthookScripts = globSync('{.lefthook,.lefthook-local}/*/*', {
    cwd: findGitRoot(projectPath) ?? projectPath,
    absolute: true,
    dot: true,
  }).map((file) => path.resolve(file));
  return [
    ...new Set([...activeHooks, ...directories.flatMap(listGitHookFiles), ...lefthookScripts]),
  ];
}

/**
 * Explain which hooks in Git's own hooks directory setup would replace, or
 * return `null` if there are none. Git ignores that directory as soon as
 * `core.hooksPath` selects another one.
 */
export function describeReplacedGitHooks(projectPath: string): string | null {
  // The project already chose Vite+ hooks, or Git already ignores its own directory.
  if (hasExistingViteHooksPolicy(projectPath) || getConfiguredHooksPath(projectPath)) {
    return null;
  }
  const hookNames = findActiveGitHooks(projectPath).map((file) => path.basename(file));
  return hookNames.length > 0
    ? `Detected existing Git hooks (${hookNames.join(', ')}) — skipping git hooks setup, because Git would no longer run them. Pass --hooks to replace them, see ${gitHookToolsUrl()}`
    : null;
}

function gitHookToolsUrl(): string {
  return documentationUrl('/guide/migrate#git-hook-tools');
}

function getConfiguredHooksPath(projectPath: string): string {
  const result = spawnSync('git', ['config', '--get', 'core.hooksPath'], {
    cwd: projectPath,
    stdio: 'pipe',
  });
  return result.status === 0 ? (result.stdout?.toString().trim() ?? '') : '';
}

function normalizeGitHooksPath(hooksPath: string): string {
  return path.posix.normalize(hooksPath.replaceAll('\\', '/')).replace(/\/$/, '');
}

/**
 * Pre-flight check: verify that git hooks can be set up for this project.
 * Returns `null` if hooks setup can proceed, or a warning reason string
 * explaining why hooks setup should be skipped.
 *
 * These checks are deterministic and read-only — they do not modify
 * the project in any way, making them safe to call before migration.
 *
 * The package manager argument remains for API compatibility with callers.
 */
export function preflightGitHooksSetup(
  projectPath: string,
  _packageManager?: PackageManager,
  packages: ReadonlyArray<WorkspacePackage> = [],
): string | null {
  const gitRoot = findGitRoot(projectPath);
  if (gitRoot && path.resolve(projectPath) !== path.resolve(gitRoot)) {
    return 'Subdirectory project detected — skipping git hooks setup. Configure hooks at the repository root.';
  }
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return null; // silently skip
  }
  const pkgContent = readJsonFile(packageJsonPath);
  const deps = isObjectValue(pkgContent.devDependencies) ? pkgContent.devDependencies : undefined;
  const prodDeps = isObjectValue(pkgContent.dependencies) ? pkgContent.dependencies : undefined;
  const configuredHooksPath = gitRoot ? getConfiguredHooksPath(projectPath) : '';
  const normalizedHooksPath = normalizeGitHooksPath(configuredHooksPath);
  if (
    hasHuskySetup(projectPath, pkgContent) ||
    normalizedHooksPath === '.husky' ||
    normalizedHooksPath.startsWith('.husky/')
  ) {
    return 'Detected Husky — leaving its hooks, configuration, and dependencies unchanged. Migrate Husky manually before enabling Vite+ hooks.';
  }
  const otherHookTool =
    OTHER_HOOK_TOOLS.find((tool) => deps?.[tool] || prodDeps?.[tool] || pkgContent[tool]) ??
    // A project that already has Vite+ hooks can keep such a config for CI only.
    (hasExistingViteHooksPolicy(projectPath) ? null : findConfiguredHookTool(projectPath));
  if (otherHookTool) {
    return `Detected ${otherHookTool} — skipping git hooks setup. Please configure git hooks manually, see ${gitHookToolsUrl()}`;
  }
  const workspacePackageReason = findWorkspacePackageHookPolicy(projectPath, packages);
  if (workspacePackageReason) {
    return workspacePackageReason;
  }
  const disabledHooksEnvironment = ['HUSKY', 'VP_GIT_HOOKS', 'VITE_GIT_HOOKS'].find(
    (name) => process.env[name] === '0',
  );
  if (disabledHooksEnvironment) {
    return `Git hooks are disabled through ${disabledHooksEnvironment}=0 — skipping git hooks setup.`;
  }
  const hooksDir = findHooksDir(projectPath);
  if (configuredHooksPath && normalizedHooksPath !== `${hooksDir}/_`) {
    return `core.hooksPath is already set to "${configuredHooksPath}" — leaving the existing hook setup unchanged.`;
  }
  const unsafeInstallPath = findUnsafeHookInstallPath(projectPath, hooksDir);
  if (unsafeInstallPath) {
    return `Git hook dispatcher path "${unsafeInstallPath.relativePath}" is unsafe — leaving the existing hook setup unchanged.`;
  }
  const nonRegularHookPath = findNonRegularViteHookPath(projectPath, hooksDir);
  if (nonRegularHookPath) {
    return `Git hook path "${nonRegularHookPath}" is not a regular file — leaving the existing hook setup unchanged.`;
  }
  if (hasUnsupportedLintStagedConfig(projectPath)) {
    return 'Unsupported lint-staged config format — skipping git hooks setup. Please configure git hooks manually.';
  }
  const uncertainConfig = hasExistingViteHooksPolicy(projectPath)
    ? undefined
    : findUncertainStagedConfig(projectPath);
  // The project can still need the dispatcher, but only a Git repository can have one.
  if (uncertainConfig && !(gitRoot && findProjectHooksDir(projectPath) === hooksDir)) {
    return `Skipped git hooks setup because \`staged\` in ${uncertainConfig} does not have its rules written in place. Without rules, each commit fails. Write the rules there, or add a hook that runs \`vp staged\` only when there are rules, see ${documentationUrl('/guide/commit-hooks#vp-staged')}`;
  }
  return null;
}

/**
 * Decide whether config rewriting must leave lint-staged configuration in
 * place. Call this after scaffolding but before rewriting the project so an
 * existing hook owner never observes a partially migrated configuration.
 */
export function shouldSkipStagedMigrationForHooks(
  projectPath: string,
  shouldSetupHooks: boolean,
  packageManager?: PackageManager,
  packages: ReadonlyArray<WorkspacePackage> = [],
  keptTools?: KeptOxcTools,
): boolean {
  const workspace = { rootDir: projectPath, packages };
  return (
    !shouldSetupHooks ||
    hasExistingViteHooksPolicy(projectPath) ||
    preflightGitHooksSetup(projectPath, packageManager, packages) !== null ||
    findUncertainStagedConfig(projectPath) !== undefined ||
    checkIgnoresSettings(
      workspace,
      keptTools ?? findKeptOxcTools(workspace, { merges: 'all', connected: false }),
    )
  );
}

/**
 * Set up Vite+ hooks when no other hook tool owns the project.
 * Husky setups are deliberately preserved for a dedicated migration.
 * Returns true if hooks were successfully set up, false if skipped.
 */
export function installGitHooks(
  projectPath: string,
  silent = false,
  report?: MigrationReport,
  manager?: Pick<WorkspaceInfo, 'packageManager' | 'packageManagerVersion'>,
  packages: ReadonlyArray<WorkspacePackage> = [],
  prettierMigrated = report?.prettierMigrated ?? false,
): boolean {
  const reason = preflightGitHooksSetup(projectPath, manager?.packageManager, packages);
  if (reason) {
    warnMigration(reason, report);
    return false;
  }

  const packageJsonPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return false;
  }

  const gitRoot = findGitRoot(projectPath);

  const hooksDir = findHooksDir(projectPath);
  const hasExistingHookPolicy = hasExistingViteHooksPolicy(projectPath);

  // The preflight accepts such a value only if the project itself installs the dispatcher.
  const uncertainConfig = hasExistingHookPolicy
    ? undefined
    : findUncertainStagedConfig(projectPath);
  if (uncertainConfig) {
    if (!installDispatcher(projectPath, hooksDir, silent, report)) {
      return false;
    }
    infoMigration(
      `Migration added no pre-commit hook, because \`staged\` in ${uncertainConfig} does not have its rules written in place. If the project needs one, add a hook that runs \`vp staged\` only when there are rules, see ${documentationUrl('/guide/commit-hooks#vp-staged')}`,
      report,
    );
    return true;
  }

  // Resolve the staged rules before installing a lifecycle script or dispatcher.
  let migratedScripts: Record<string, string> | undefined;
  const workspace = { rootDir: projectPath, packages };
  if (!hasExistingHookPolicy && checkIgnoresSettings(workspace)) {
    warnMigration(
      'Skipped git hooks setup because `vp check` would not read all Oxlint and Oxfmt settings. After you move them, run `vp migrate --hooks`.',
      report,
    );
    return false;
  }
  const hasStagedConfig = hasStagedConfigInViteConfig(projectPath);
  if (
    !hasExistingHookPolicy &&
    hasStagedConfig &&
    readJsonFile(packageJsonPath)['lint-staged'] !== undefined
  ) {
    warnMigration(
      `Found lint-staged rules in package.json, but the Vite config already has "staged" — skipping git hooks setup. Merge the rules manually, see ${documentationUrl('/guide/migrate#lint-staged')}`,
      report,
    );
    return false;
  }
  if (!hasExistingHookPolicy && !hasStagedConfig) {
    const pkg: DependencyBag & {
      scripts?: Record<string, string>;
      'lint-staged'?: Record<string, string | Array<string>>;
    } = readJsonFile(packageJsonPath);
    const standalone = hasStandaloneLintStagedConfig(projectPath);
    if (standalone && pkg['lint-staged'] !== undefined) {
      warnMigration(
        'Found lint-staged rules in both package.json and a standalone config — skipping git hooks setup.',
        report,
      );
      return false;
    }
    if (standalone || pkg['lint-staged'] !== undefined) {
      migratedScripts = prepareLintStagedScripts(projectPath, packages, pkg.scripts, report);
      if (!migratedScripts) {
        return false;
      }
    }
    if (standalone) {
      rewriteLintStagedConfigFile(projectPath, report, silent);
      if (!hasStagedConfigInViteConfig(projectPath)) {
        return false;
      }
    } else {
      const stagedConfig =
        pkg['lint-staged'] ??
        (formatsWithPrettier(projectPath, prettierMigrated, report?.prettierConfigKept)
          ? NO_FMT_STAGED_CONFIG
          : DEFAULT_STAGED_CONFIG);
      // Keep the commands of tools the package still declares at runtime, as in its scripts.
      const updated = rewriteScriptMap(stagedConfig, (serialized) =>
        rewriteScripts(serialized, scriptRulesYamlForPackage(pkg)),
      );
      if (
        !mergeStagedConfigToViteConfig(projectPath, updated ?? stagedConfig, silent, report, {
          isDefault: pkg['lint-staged'] === undefined,
        })
      ) {
        return false;
      }
    }
  }

  editJsonFile<{
    private?: boolean;
    scripts?: Record<string, string>;
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
  }>(packageJsonPath, (pkg) => {
    // Ensure the generated dispatcher is refreshed after dependency installs.
    pkg.scripts = migratedScripts ?? pkg.scripts ?? {};
    if (!hasVpConfigLifecycleScript(pkg.scripts, hooksDir)) {
      // Yarn 2+ does not run prepare on install. Consumers can run a published
      // package's postinstall, so only private packages get it. A production
      // install can run both without vite-plus, so a missing vp must not fail it.
      const lifecycle =
        pkg.private === true &&
        manager?.packageManager === PackageManager.yarn &&
        (coerce(manager.packageManagerVersion)?.major ?? 0) >= 2
          ? 'postinstall'
          : 'prepare';
      // Yarn 2+ has its own shell. In `cmd.exe`, there is no `true`, and `a || b && c`
      // skips `c` if `a` succeeds. The group lets a script add `&& c`.
      const command =
        lifecycle === 'postinstall' ? 'vp config || true' : '(vp config || echo skipped)';
      const script = pkg.scripts[lifecycle];
      pkg.scripts[lifecycle] = script
        ? (enableVpConfigHooks(script) ?? `${command} && ${script}`)
        : command;
    }

    return pkg;
  });

  if (!hasExistingHookPolicy) {
    removeLintStagedFromPackageJson(packageJsonPath);
    createPreCommitHook(projectPath, hooksDir);
  }

  // vp config requires a git workspace — skip if no .git found
  if (!gitRoot) {
    if (!hasExistingHookPolicy) {
      removeReplacedStagedPackage(packageJsonPath);
    }
    return true;
  }

  if (!installDispatcher(projectPath, hooksDir, silent, report)) {
    return false;
  }
  if (!hasExistingHookPolicy) {
    removeReplacedStagedPackage(packageJsonPath);
  }
  return true;
}

/** Install the hook dispatcher through `vp config`. */
function installDispatcher(
  projectPath: string,
  hooksDir: string,
  silent: boolean,
  report: MigrationReport | undefined,
): boolean {
  // --no-agent skips the agent setup, which migration handles.
  const { command, args } = getVpCommand(['config', '--no-agent', '--hooks-dir', hooksDir]);
  const configResult = spawnSync(command, args, {
    cwd: projectPath,
    stdio: 'pipe',
  });
  if (configResult.status !== 0) {
    warnMigration('Failed to install git hooks', report);
    return false;
  }
  // vp config outputs skip/info messages to stdout via log().
  // An empty message means hooks were installed successfully;
  // any non-empty output indicates a skip (HUSKY=0, hooksPath
  // already set, .git not found, etc.).
  const stdout = configResult.stdout?.toString().trim() ?? '';
  if (stdout) {
    warnMigration(`Git hooks not configured — ${stdout}`, report);
    return false;
  }
  if (report) {
    report.gitHooksConfigured = true;
  }
  if (!silent) {
    promptLog.success('✔ Git hooks configured');
  }
  return true;
}

// A caller can pass options such as --config to an otherwise bare lint-staged script.
function scriptsWithForwardedArgs(scripts: Record<string, string>): Set<string> {
  const targets = new Set<string>();
  const aliases = new Map<string, string>();
  for (const [name, script] of Object.entries(scripts)) {
    if (typeof script !== 'string') {
      continue;
    }
    const commands = parseLiteralCommands(script, true) ?? [];
    for (const tokens of commands) {
      const args = tokens.map(({ value }) => value);
      while (/^[A-Za-z_]\w*=/.test(args[0] ?? '')) {
        args.shift();
      }
      const manager = args.shift();
      if (!manager || !['npm', 'pnpm', 'yarn', 'bun', 'vp', 'vpr'].includes(manager)) {
        continue;
      }
      if (manager !== 'vpr' && (args[0] === 'run' || args[0] === 'run-script')) {
        args.shift();
      } else if (manager === 'npm' || manager === 'vp') {
        continue;
      }
      const [target, ...extra] = args;
      if (!target || !Object.hasOwn(scripts, target)) {
        continue;
      }
      if (extra.some((arg) => arg !== '--')) {
        targets.add(target);
      } else if (tokens === commands.at(-1)) {
        aliases.set(name, target);
      }
    }
  }
  // Arguments reach the last command of a wrapper script. A Set also stops cycles.
  for (const name of targets) {
    const target = aliases.get(name);
    if (target) {
      targets.add(target);
    }
  }
  return targets;
}

// Only commit the script changes after the rules have moved to vite.config.ts.
function prepareLintStagedScripts(
  projectPath: string,
  packages: ReadonlyArray<WorkspacePackage>,
  rootScripts: Record<string, string> | undefined,
  report?: MigrationReport,
): Record<string, string> | undefined {
  const scripts = { ...rootScripts };
  const forwarded = scriptsWithForwardedArgs(scripts);
  for (const [name, script] of Object.entries(scripts)) {
    // Options such as --config can select different rules and are not accepted by vp staged.
    if (typeof script === 'string' && script.trim() === 'lint-staged' && !forwarded.has(name)) {
      scripts[name] = 'vp staged';
    }
  }
  const reason = findLintStagedMigrationConflict(projectPath, packages, scripts);
  if (reason) {
    warnMigration(
      `${reason} — keeping lint-staged. Move its rules to "staged" in vite.config.ts manually, see ${documentationUrl('/guide/migrate#lint-staged')}`,
      report,
    );
    return undefined;
  }
  return scripts;
}

// Keep executable and module references, including Windows shims, but not filenames
// such as lint-staged.test.ts or unrelated packages such as lint-staged-config.
const runsLintStaged = (script: string) =>
  /(?<![\w.-])lint-staged(?:\.(?:cmd|exe|ps1))?(?![\w.-])/i.test(script);

/**
 * List the files in a project, relative to its root, that Git tracks or that are new. `patterns`
 * match a file name in each directory. Returns `undefined` if Git fails.
 */
export function listProjectFiles(
  projectPath: string,
  patterns: ReadonlyArray<string>,
): Array<string> | undefined {
  if (!findGitRoot(projectPath)) {
    return globSync(
      patterns.map((pattern) => `**/${pattern}`),
      {
        cwd: projectPath,
        dot: true,
        expandDirectories: false,
        followSymbolicLinks: false,
        ignore: ['**/node_modules/**', '**/.git/**'],
      },
    );
  }
  const listed = spawnSync(
    'git',
    [
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
      ...patterns.map((pattern) => `:(glob)**/${pattern}`),
    ],
    { cwd: projectPath, encoding: 'utf8', maxBuffer: Infinity },
  );
  return listed.status === 0 ? listed.stdout.split('\0').filter(Boolean) : undefined;
}

function findLintStagedMigrationConflict(
  projectPath: string,
  packages: ReadonlyArray<WorkspacePackage>,
  rootScripts: Record<string, string> | undefined,
): string | null {
  const rootFiles = LINT_STAGED_JSON_CONFIG_FILES.filter((file) =>
    fs.existsSync(path.join(projectPath, file)),
  );
  if (rootFiles.length > 1) {
    return `Found both ${rootFiles.join(' and ')}`;
  }
  if (Object.values(rootScripts ?? {}).some(runsLintStaged)) {
    return 'A package.json script still runs lint-staged';
  }
  for (const workspacePackage of packages) {
    const packagePath = path.resolve(projectPath, workspacePackage.path);
    if (packagePath === path.resolve(projectPath)) {
      continue;
    }
    let packageJson: { scripts?: Record<string, string>; 'lint-staged'?: unknown } | undefined;
    try {
      packageJson = readJsonFile(path.join(packagePath, 'package.json'));
    } catch {
      packageJson = undefined;
    }
    if (
      hasStandaloneLintStagedConfig(packagePath) ||
      packageJson?.['lint-staged'] !== undefined ||
      Object.values(packageJson?.scripts ?? {}).some(runsLintStaged)
    ) {
      return `Found lint-staged in workspace package "${workspacePackage.name}"`;
    }
  }
  // lint-staged selects the closest config for each staged file, even outside
  // workspace packages. An explicit root config would bypass these rules.
  const candidates = listProjectFiles(projectPath, [
    ...LINT_STAGED_ALL_CONFIG_FILES,
    'package.json',
    'package.yaml',
    'package.yml',
  ]);
  if (!candidates) {
    return 'Could not check the repository for additional lint-staged configs';
  }
  // lint-staged also checks its working directory regardless of Git ignores.
  for (const file of ['package.yaml', 'package.yml', ...candidates]) {
    const configPath = path.join(projectPath, file);
    if (file === rootFiles[0] || file === 'package.json' || !fs.existsSync(configPath)) {
      continue;
    }
    const name = path.basename(file);
    if (name === 'package.json' || name === 'package.yaml' || name === 'package.yml') {
      try {
        const manifest =
          name === 'package.json' ? readJsonFile(configPath) : readYamlFile(configPath);
        if (!manifest?.['lint-staged']) {
          continue;
        }
      } catch {
        // lint-staged ignores invalid package manifests.
        continue;
      }
    }
    return `Found another lint-staged config in "${file}"`;
  }
  return null;
}

/**
 * Check if a standalone lint-staged config file exists
 */
function hasStandaloneLintStagedConfig(projectPath: string): boolean {
  return LINT_STAGED_ALL_CONFIG_FILES.some((file) => fs.existsSync(path.join(projectPath, file)));
}

/**
 * Check if a standalone lint-staged config exists in a format that can't be
 * auto-migrated to "staged" in vite.config.ts (non-JSON files like .yaml,
 * .mjs, .cjs, .js, or a non-JSON .lintstagedrc).
 */
function hasUnsupportedLintStagedConfig(projectPath: string): boolean {
  for (const filename of LINT_STAGED_OTHER_CONFIG_FILES) {
    if (fs.existsSync(path.join(projectPath, filename))) {
      return true;
    }
  }
  const lintstagedrcPath = path.join(projectPath, '.lintstagedrc');
  if (fs.existsSync(lintstagedrcPath) && !isJsonFile(lintstagedrcPath)) {
    return true;
  }
  return false;
}

const DEFAULT_STAGED_CONFIG = { '*': 'vp check --fix' };
const NO_FMT_STAGED_CONFIG = { '*': 'vp check --fix --no-fmt' };

/** Whether Prettier still formats the root project, so that Oxfmt would undo its formatting. */
function formatsWithPrettier(projectPath: string, migrated: boolean, configKept = false): boolean {
  const usage = collectFormatterUsage(projectPath);
  const formatter = findFormatterInCommands(usage, migrated);
  if (formatter === 'oxfmt') {
    return false;
  }
  const isUsed = migrated
    ? // The conversion keeps the package for the commands that need it.
      usage.hasPrettier && formatter
    : formatter || (usage.hasPrettier && (configKept || usesPrettier(usage)));
  if (!isUsed) {
    return false;
  }
  if (!usage.viteConfigPath) {
    return true;
  }
  const settings = readLiteralConfig(usage.viteConfigPath, ['check']);
  // `null`: only running the config tells what it sets. `--no-fmt` fails if `check` turns off lint.
  return settings === '{}';
}

export function createPreCommitHook(projectPath: string, dir = DEFAULT_HOOKS_DIR): void {
  const huskyDir = path.join(projectPath, dir);
  fs.mkdirSync(huskyDir, { recursive: true });
  const hookPath = path.join(huskyDir, 'pre-commit');
  if (fs.existsSync(hookPath)) {
    return;
  }
  fs.writeFileSync(hookPath, 'vp staged\n');
  fs.chmodSync(hookPath, 0o755);
}

import fs from 'node:fs';
import path from 'node:path';

import validateNpmPackageName from 'validate-npm-package-name';
import { parseDocument } from 'yaml';

import type { PackageManagerOverride } from '../../binding/index.js';
import { effectivePackageManagerVersion } from '../../binding/index.js';
import { DOTENV_SCHEMA_FILE } from '../dotenv/varlock.ts';
import { loadUserConfig } from '../load-user-config.ts';
import { declaresPackageManager } from '../migration/migrator/setup.ts';
import type { WorkspaceInfo, WorkspaceInfoOptional } from '../types/index.ts';
import { PackageManager } from '../types/index.ts';
import { isPackageManager } from '../types/package.ts';
import {
  bunSupportsMergedDefaultCatalogs,
  getBunCatalogConfig,
  getYamlCatalogPath,
  isNamedCatalog,
  readBunCatalogDependencyResolver,
} from '../utils/catalog.ts';
import {
  VITEST_VERSION,
  VITE_PLUS_NAME,
  VITE_PLUS_OVERRIDE_PACKAGES,
  VITE_PLUS_VERSION,
} from '../utils/constants.ts';
import { editJsonFile, readJsonFile } from '../utils/json.ts';
import { hasVitePlusDependency } from '../utils/package.ts';
import { downloadPackageManager } from '../utils/prompts.ts';
import { VITEST_EXACT_VERSION_PACKAGES } from '../utils/vitest-ecosystem.ts';
import type { NpmWorkspaces } from '../utils/workspace.ts';
import { detectWorkspace } from '../utils/workspace.ts';
import { getRandomProjectName } from './random-name.ts';

export type CreateEditorOption = string | false | undefined;

const WORKSPACE_FILES = ['package.json', 'pnpm-workspace.yaml', '.yarnrc.yml'];

/**
 * Return a function that lists the workspace files that changed since this call, for the
 * format step. It compares the content because the package manager writes these files too.
 *
 * The list is empty when the root does not depend on Vite+ or sets `check.fmt: false`. That
 * workspace can have another formatter, and `vp fmt` would rewrite lines that `vp create`
 * did not add.
 */
export function trackWorkspaceFiles(rootDir: string): () => Promise<Array<string>> {
  const packageJsonPath = path.join(rootDir, 'package.json');
  if (!fs.existsSync(packageJsonPath) || !hasVitePlusDependency(readJsonFile(packageJsonPath))) {
    return async () => [];
  }
  const read = (name: string) => {
    const file = path.join(rootDir, name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
  };
  const before = new Map(WORKSPACE_FILES.map((name) => [name, read(name)]));
  return async () => {
    const changed = WORKSPACE_FILES.filter((name) => read(name) !== before.get(name));
    if (changed.length === 0) {
      return changed;
    }
    // Ignore a load error here, because `vp fmt` loads the same config and reports it.
    const loaded = await loadUserConfig({ cwd: rootDir, fields: ['check'] }).catch(() => undefined);
    return loaded?.config.check?.fmt === false ? [] : changed;
  };
}

/** Complete only the managed catalog references of a newly created workspace member.
 * Running the full root migrator here would also change unrelated packages and overrides.
 */
export function ensureCreateCatalogEntries(
  rootDir: string,
  projectDir: string,
  packageManager: PackageManager,
  packageManagerVersion = 'latest',
): void {
  const packageJsonPath = path.join(projectDir, 'package.json');
  if (packageManager === PackageManager.npm || !fs.existsSync(packageJsonPath)) {
    return;
  }
  const pkg = readJsonFile(packageJsonPath) as Partial<
    Record<'dependencies' | 'devDependencies' | 'optionalDependencies', Record<string, string>>
  >;
  const versions: NonNullable<typeof pkg.dependencies> = {
    ...VITE_PLUS_OVERRIDE_PACKAGES,
    [VITE_PLUS_NAME]: VITE_PLUS_VERSION,
  };
  if ('vitest' in VITE_PLUS_OVERRIDE_PACKAGES) {
    for (const name of VITEST_EXACT_VERSION_PACKAGES) {
      versions[name] ??= VITEST_VERSION;
    }
  }
  const entries = (['dependencies', 'devDependencies', 'optionalDependencies'] as const)
    .flatMap((field) => Object.entries(pkg[field] ?? {}))
    .filter(([name, spec]) => Object.hasOwn(versions, name) && spec.startsWith('catalog:'));
  if (entries.length === 0) {
    return;
  }
  if (packageManager === PackageManager.bun) {
    editJsonFile<{
      workspaces?: NpmWorkspaces;
      catalog?: Record<string, string>;
      catalogs?: Record<string, Record<string, string>>;
    }>(path.join(rootDir, 'package.json'), (root) => {
      const target = getBunCatalogConfig(root);
      const resolveCatalog = readBunCatalogDependencyResolver(root, packageManagerVersion);
      const mergeDefaults = bunSupportsMergedDefaultCatalogs(packageManagerVersion);
      let changed = false;
      for (const [name, spec] of entries) {
        if (resolveCatalog(spec, name) !== undefined) {
          continue;
        }
        const catalogName = spec.slice('catalog:'.length);
        let catalog: Record<string, string>;
        if (isNamedCatalog(catalogName, packageManager, packageManagerVersion)) {
          catalog = (target.catalogs ??= {})[catalogName] ??= {};
        } else if (mergeDefaults && target.catalogs?.default) {
          catalog = target.catalogs.default;
        } else {
          catalog = target.catalog ??= {};
        }
        catalog[name] = versions[name];
        changed = true;
      }
      return changed ? root : undefined;
    });
    return;
  }
  const workspacePath = path.join(
    rootDir,
    packageManager === PackageManager.yarn ? '.yarnrc.yml' : 'pnpm-workspace.yaml',
  );
  const workspaceExists = fs.existsSync(workspacePath);
  if (packageManager === PackageManager.pnpm && !workspaceExists) {
    return;
  }
  const doc = parseDocument(workspaceExists ? fs.readFileSync(workspacePath, 'utf8') : '');
  let changed = false;
  for (const [name, spec] of entries) {
    const catalogPath = getYamlCatalogPath(doc, spec, packageManager);
    const entryPath = [...catalogPath, name];
    if (!doc.hasIn(entryPath)) {
      doc.setIn(entryPath, versions[name]);
      changed = true;
    }
  }
  if (changed) {
    fs.writeFileSync(workspacePath, doc.toString({ singleQuote: true }));
  }
}

function hasExplicitEditorOptIn(editor: CreateEditorOption): boolean {
  return typeof editor === 'string' && editor.trim() !== '';
}

export function shouldConfigureEditorsForCreate({
  editor,
  isMonorepo,
}: {
  editor: CreateEditorOption;
  isMonorepo: boolean;
}): boolean {
  if (editor === false) {
    return false;
  }
  if (!isMonorepo) {
    return true;
  }
  return hasExplicitEditorOptIn(editor);
}

// Package managers stamp `npm_config_user_agent` (`pnpm/11.0.0 npm/? node/v24.0.0 ...`) on what they launch, e.g. `pnpm create vite-plus`; `vp run` prefixes it with `vp/<version>`, so it never matches.
export function detectLauncherPackageManager(): PackageManager | undefined {
  const name = process.env.npm_config_user_agent?.split('/')[0];
  return Object.values(PackageManager).find((packageManager) => packageManager === name);
}

export function formatLocalVpCommand(packageManager: PackageManager, command: string) {
  switch (packageManager) {
    case PackageManager.pnpm:
      return `pnpm exec ${command}`;
    case PackageManager.yarn:
      return `yarn exec ${command}`;
    case PackageManager.bun:
      return `bunx ${command}`;
    case PackageManager.npm:
    default:
      return `npx ${command}`;
  }
}

// Helper functions for file operations
export function copy(src: string, dest: string) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    copyDir(src, dest);
  } else {
    fs.copyFileSync(src, dest);
  }
}

export function copyDir(srcDir: string, destDir: string) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const file of fs.readdirSync(srcDir)) {
    const srcFile = path.resolve(srcDir, file);
    const destFile = path.resolve(destDir, file);
    copy(srcFile, destFile);
  }
}

/**
 * Format the target directory into a valid directory name and package name
 *
 * Examples:
 * ```
 * # invalid target directories
 * /foo/bar -> { directory: '', packageName: '', error: 'Absolute path is not allowed' }
 * @scope/ -> { directory: '', packageName: '', error: 'Invalid target directory' }
 * ../../foo/bar -> { directory: '', packageName: '', error: 'Invalid target directory' }
 *
 * # valid target directories
 * . -> { directory: '.', packageName: '' }
 * ./my-package -> { directory: './my-package', packageName: 'my-package' }
 * ./foo/bar-package -> { directory: './foo/bar-package', packageName: 'bar-package' }
 * ./foo/bar-package/ -> { directory: './foo/bar-package', packageName: 'bar-package' }
 * my-package -> { directory: 'my-package', packageName: 'my-package' }
 * @my-scope/my-package -> { directory: 'my-package', packageName: '@my-scope/my-package' }
 * foo/@my-scope/my-package -> { directory: 'foo/my-package', packageName: '@scope/my-package' }
 * ./foo/@my-scope/my-package -> { directory: './foo/my-package', packageName: '@scope/my-package' }
 * ./foo/bar/@scope/my-package -> { directory: './foo/bar/my-package', packageName: '@scope/my-package' }
 * ```
 */
export function formatTargetDir(input: string) {
  let targetDir = path.normalize(input.trim());

  // "." or "./" means current directory — valid directory, but no package name derivable
  if (targetDir === '.' || targetDir === `.${path.sep}`) {
    return { directory: '.', packageName: '' };
  }

  const parsed = path.parse(targetDir);
  if (parsed.root || path.isAbsolute(targetDir)) {
    return {
      directory: '',
      packageName: '',
      error: 'Absolute path is not allowed',
    };
  }
  if (targetDir.split(/[\\/]/).includes('..')) {
    return {
      directory: '',
      packageName: '',
      error: 'Relative path contains ".." which is not allowed',
    };
  }
  let packageName = parsed.base;
  const parentName = path.basename(parsed.dir);
  if (parentName.startsWith('@')) {
    // skip scope directory
    // ./@my-scope/my-package -> ./my-package
    targetDir = path.join(path.dirname(parsed.dir), packageName);
    packageName = `${parentName}/${packageName}`;
  }
  const result = validateNpmPackageName(packageName);
  if (!result.validForNewPackages) {
    // invalid package name
    const message = result.errors?.[0] ?? result.warnings?.[0] ?? 'Invalid package name';
    return {
      directory: '',
      packageName: '',
      error: `Parsed package name "${packageName}" is invalid: ${message}`,
    };
  }
  return { directory: targetDir.split(path.sep).join('/'), packageName };
}

// Get the project directory from the project name
// If the project name is a scoped package name, return the second part
// Otherwise, return the project name
export function getProjectDirFromPackageName(packageName: string) {
  if (packageName.startsWith('@')) {
    return packageName.split('/')[1];
  }
  return packageName;
}

export function setPackageName(projectDir: string, packageName: string) {
  editJsonFile<{ name?: string }>(path.join(projectDir, 'package.json'), (pkg) => {
    pkg.name = packageName;
    return pkg;
  });
}

const RENAME_FILES = {
  _gitignore: '.gitignore',
  _npmrc: '.npmrc',
  '_yarnrc.yml': '.yarnrc.yml',
} as const;

/** Rename underscore-prefixed scaffold files to their dotfile names in `projectDir`. */
export function renameFiles(projectDir: string): void {
  for (const [from, to] of Object.entries(RENAME_FILES)) {
    const fromPath = path.join(projectDir, from);
    if (fs.existsSync(fromPath)) {
      fs.renameSync(fromPath, path.join(projectDir, to));
    }
  }
}

/** The exceptions for the env files that belong in Git. */
const TRACKED_ENV_FILES = ['!.env.example', `!${DOTENV_SCHEMA_FILE}`];

const DOTENV_GITIGNORE_LINES = [
  '# dotenv environment variable files',
  '.env',
  '.env.*',
  ...TRACKED_ENV_FILES,
];

/**
 * Make sure the scaffolded project's `.gitignore` excludes default generated
 * project artifacts.
 *
 * Called right after `git init` so even bundled `@org` templates (which
 * may ship without a `.gitignore`) don't end up tracking dependencies or
 * local environment files on the user's first commit.
 */
export function ensureDefaultGitignoreEntries(projectDir: string): void {
  const gitignorePath = path.join(projectDir, '.gitignore');
  let content = '';
  try {
    content = fs.readFileSync(gitignorePath, 'utf8');
  } catch {
    // No existing .gitignore — we'll write a fresh one below.
  }

  const lines: Array<string> = [];
  const existing = gitignoreLines(content);
  if (!existing.some(isNodeModulesRule)) {
    lines.push('node_modules');
  }

  const missingDotenvLines = DOTENV_GITIGNORE_LINES.filter((line) => !existing.includes(line));
  if (missingDotenvLines.length > 0) {
    const startsDotenvSection = missingDotenvLines[0] === DOTENV_GITIGNORE_LINES[0];
    if (lines.length > 0 || (startsDotenvSection && content.trim() !== '')) {
      lines.push('');
    }
    lines.push(...missingDotenvLines);
    if (missingDotenvLines.some(isEnvFileRule)) {
      lines.push(...envFileExceptions(content, TRACKED_ENV_FILES));
    }
  }

  appendGitignoreLines(gitignorePath, content, withoutRepeats(lines));
}

/**
 * Ignore a folder at the project root unless `.gitignore` already lists it.
 */
export function ensureGitignoreFolder(projectDir: string, name: string): void {
  const gitignorePath = path.join(projectDir, '.gitignore');
  let content = '';
  try {
    content = fs.readFileSync(gitignorePath, 'utf8');
  } catch {
    // No existing .gitignore — we'll write a fresh one below.
  }
  const listed = gitignoreLines(content).some((entry) => entry.replaceAll(/^\/|\/$/g, '') === name);
  if (!listed) {
    appendGitignoreLines(gitignorePath, content, [`/${name}/`]);
  }
}

/**
 * The lines of a `.gitignore` as Git reads them. Git ignores a byte order mark,
 * trailing spaces without a backslash, and the CR of a CRLF line ending. Other
 * whitespace around a rule is part of the pattern: ` .env` does not match
 * `.env`. Such lines are left out, because a copy without the whitespace would
 * be another rule.
 */
function gitignoreLines(content: string): Array<string> {
  return content
    .replace(/^\uFEFF/, '')
    .split('\n')
    .map((line) => line.replace(/(?<!\\) *\r?$/, ''))
    .filter((line) => line === line.trim());
}

function isNodeModulesRule(line: string): boolean {
  return /^(?:\*\*\/)?node_modules\/?$/.test(line);
}

function isEnvFileRule(line: string): boolean {
  return line === '.env' || line === '.env.*';
}

/** Whether the rule is an exception for a file of `TRACKED_ENV_FILES`, in any directory. */
function isTrackedEnvFileException(line: string): boolean {
  return (
    line.startsWith('!') && TRACKED_ENV_FILES.includes(`!${path.posix.basename(line.slice(1))}`)
  );
}

/** `lines` without the ones that come again. The last matching pattern decides. */
function withoutRepeats(lines: ReadonlyArray<string>): Array<string> {
  return lines.filter((line, index) => lines.lastIndexOf(line) === index);
}

/**
 * The rules for env files in a `.gitignore`, from the first exception on, such
 * as `!.env.example`. The last matching pattern decides, so a new `.env` or
 * `.env.*` needs the exceptions after it. The rules behind an exception come
 * with it: after `!.env.*`, only its own rule keeps `.env.local` out of Git.
 * Such a rule can be `.env*`, so the exceptions in `tracked` come again after it.
 */
function envFileExceptions(content: string, tracked: ReadonlyArray<string>): Array<string> {
  const lines = gitignoreLines(content);
  const first = lines.findIndex((line) => /^!(?:.*\/)?\.env(?:\.|$)/.test(line));
  const rules = first === -1 ? [] : lines.slice(first);
  const ofEnvFiles = rules.filter((line) =>
    /^!?(?:.*\/)?(?:\.env(?:[.*]|$)|\*\.local$)/.test(line),
  );
  return ofEnvFiles.every((line) => line.startsWith('!'))
    ? ofEnvFiles
    : [...ofEnvFiles, ...tracked];
}

function appendGitignoreLines(
  gitignorePath: string,
  content: string,
  lines: ReadonlyArray<string>,
): void {
  if (lines.length === 0) {
    return;
  }
  const prefix = content === '' || content.endsWith('\n') ? '' : '\n';
  fs.appendFileSync(gitignorePath, `${prefix}${lines.join('\n')}\n`);
}

/**
 * Append missing template patterns, and repeat the exceptions for env files
 * when a new `.env` or `.env.*` rule would override them.
 *
 * Returns the appended patterns.
 */
export function appendMissingGitignorePatterns(
  gitignorePath: string,
  templateContent: string,
): Array<string> {
  const content = fs.readFileSync(gitignorePath, 'utf8');
  const existing = new Set(gitignoreLines(content));
  const hasNodeModules = [...existing].some(isNodeModulesRule);
  const hasCoverage = [...existing].some((entry) =>
    /^!?(?:\*\*\/|\/)?coverage(?:\/|$)/.test(entry),
  );
  const added: Array<string> = [];
  const templateLines = gitignoreLines(templateContent);
  for (const line of templateLines) {
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    // `/coverage/` would override an exception such as `!coverage/.gitkeep`.
    if (line === '/coverage/' && hasCoverage) {
      continue;
    }
    const present = isNodeModulesRule(line) ? hasNodeModules : existing.has(line);
    if (!present) {
      added.push(line);
    }
  }
  if (added.some(isEnvFileRule)) {
    // A general `!.env.example` would expose the ignored examples that the project already has.
    added.push(...envFileExceptions(content, templateLines.filter(isTrackedEnvFileException)));
  }
  const missing = withoutRepeats(added);
  if (missing.length > 0) {
    const separator = content.trim() === '' ? [] : [''];
    appendGitignoreLines(gitignorePath, content, [
      ...separator,
      '# Added by vp create',
      ...missing,
    ]);
  }
  return missing;
}

const VSCODE_SETTINGS_PATH = '.vscode/settings.json';
const VSCODE_EXTENSIONS_PATH = '.vscode/extensions.json';
export const VSCODE_CONFIG_PATHS = [VSCODE_SETTINGS_PATH, VSCODE_EXTENSIONS_PATH] as const;

/**
 * Make generated VS Code workspace config trackable when `vp create` writes VS Code config.
 *
 * After a scaffold around existing files, `createdPaths` lists the paths that
 * the copy created. An existing `.vscode` directory belongs to the user: Git
 * may enter it, but only the config files in `createdPaths` become trackable,
 * and its other contents stay ignored.
 */
export function ensureGitignoreVsCodeEditorConfigs(
  projectDir: string,
  createdPaths?: ReadonlyArray<string>,
): void {
  const gitignorePath = path.join(projectDir, '.gitignore');
  if (
    createdPaths &&
    (!fs.lstatSync(gitignorePath, { throwIfNoEntry: false })?.isFile() ||
      !fs.lstatSync(path.join(projectDir, '.vscode'), { throwIfNoEntry: false })?.isDirectory())
  ) {
    return;
  }
  if (!fs.existsSync(path.join(projectDir, VSCODE_SETTINGS_PATH))) {
    return;
  }

  let content: string;
  try {
    content = fs.readFileSync(gitignorePath, 'utf8');
  } catch {
    return;
  }

  const existingDir = createdPaths && !createdPaths.includes('.vscode');
  const files = existingDir
    ? VSCODE_CONFIG_PATHS.filter((file) => createdPaths.includes(file))
    : VSCODE_CONFIG_PATHS;
  if (files.length > 0) {
    appendGitignoreBlock(gitignorePath, content, [
      createdPaths ? '!/.vscode/' : '!.vscode/',
      ...(existingDir ? ['.vscode/*'] : []),
      ...files.map((file) => `!${file}`),
    ]);
  }
}

function appendGitignoreBlock(
  gitignorePath: string,
  content: string,
  block: ReadonlyArray<string>,
): void {
  if (content.trimEnd().endsWith(block.join('\n'))) {
    return;
  }
  appendGitignoreLines(gitignorePath, content, block);
}

export function formatDisplayTargetDir(targetDir: string) {
  const normalized = targetDir.split(path.sep).join('/');
  if (normalized === '' || normalized === '.') {
    return './';
  }
  if (
    normalized.startsWith('./') ||
    normalized.startsWith('../') ||
    normalized.startsWith('/') ||
    normalized.startsWith('~')
  ) {
    return normalized;
  }
  return `./${normalized}`;
}

export function deriveDefaultPackageName(
  cwd: string,
  scope: string | undefined,
  fallbackName: string,
): string {
  const dirName = path.basename(cwd);
  const candidate = scope ? `${scope}/${dirName}` : dirName;
  return validateNpmPackageName(candidate).validForNewPackages
    ? candidate
    : getRandomProjectName({ scope, fallbackName });
}

/**
 * Download the package manager that `vp create` runs, and return the
 * workspace with it. The version and its hash come from the override, then from
 * the project when it uses the same package manager, else `latest`. Under a
 * `VP_PACKAGE_MANAGER` override, the result names the downloaded version and
 * the expected hash for the project.
 */
export async function withDownloadedPackageManager(
  workspace: WorkspaceInfoOptional,
  packageManager: PackageManager,
  override: PackageManagerOverride | null,
  options: { interactive: boolean; silent: boolean; fallbackToNpm: boolean },
): Promise<WorkspaceInfo> {
  const project = packageManager === workspace.packageManager ? workspace : undefined;
  const { version, expectedHash } = override ?? {
    version: project?.packageManagerVersion ?? 'latest',
    // The install looks for the download that this hash pins.
    expectedHash: project?.packageManagerHash,
  };
  const download = await downloadPackageManager(
    packageManager,
    version,
    options.interactive,
    options.silent,
    workspace.rootDir,
    expectedHash,
    options.fallbackToNpm,
  );
  if (!isPackageManager(download.name)) {
    throw new Error(`Unsupported package manager: ${download.name}`);
  }
  let packageManagerOverride: string | undefined;
  if (override) {
    packageManagerOverride = `${download.name}@${download.version}`;
    if (override.expectedHash) {
      packageManagerOverride += `+${override.expectedHash}`;
    }
  }
  return {
    ...workspace,
    packageManager: download.name,
    packageManagerVersion: download.version,
    // A package manager from PATH can have another version than the hash pins.
    packageManagerHash: download.version === version ? expectedHash : undefined,
    downloadPackageManager: download,
    packageManagerOverride,
  };
}

/** The lockfiles that `detectWorkspace()` reads. */
const LOCKFILES: Record<PackageManager, ReadonlyArray<string>> = {
  [PackageManager.pnpm]: ['pnpm-lock.yaml'],
  [PackageManager.npm]: ['package-lock.json'],
  [PackageManager.yarn]: ['yarn.lock'],
  [PackageManager.bun]: ['bun.lock', 'bun.lockb'],
};

/**
 * Return the workspace with the package manager that `vp install` runs for the
 * new project in `projectDir`, and with the version that runs there.
 */
export async function withProjectPackageManager(
  workspace: WorkspaceInfo,
  projectDir: string,
  options: { interactive: boolean; silent: boolean; isDefault: boolean },
): Promise<WorkspaceInfo> {
  const selected = await selectProjectPackageManager(workspace, projectDir, options);
  if (selected.packageManager !== PackageManager.yarn) {
    return selected;
  }
  // `yarnPath` can select a release that rejects the settings of a newer launcher.
  const version = await effectivePackageManagerVersion(selected.downloadPackageManager, projectDir);
  return {
    ...selected,
    packageManagerVersion: version,
    // Yarn is already on disk in this version, and it starts the release in `yarnPath`.
    packageManagerPinVersion: selected.packageManagerVersion,
    downloadPackageManager: { ...selected.downloadPackageManager, version },
  };
}

/**
 * A template can declare another package manager than the one that ran it, and
 * `setPackageManager()` keeps that declaration.
 *
 * Without a declaration, `setPackageManager()` pins the current package manager.
 * A lockfile then replaces it only when `isDefault` says that the user did not
 * select it. A settings file such as `pnpm-workspace.yaml` does not replace it.
 */
async function selectProjectPackageManager(
  workspace: WorkspaceInfo,
  projectDir: string,
  { isDefault, ...options }: { interactive: boolean; silent: boolean; isDefault: boolean },
): Promise<WorkspaceInfo> {
  // `vp install` also applies `VP_PACKAGE_MANAGER` before the files of the project.
  if (workspace.packageManagerOverride) {
    return workspace;
  }
  const project = await detectWorkspace(projectDir);
  if (!project.packageManager) {
    return workspace;
  }
  const hasLockfile = LOCKFILES[project.packageManager].some((name) =>
    fs.existsSync(path.join(projectDir, name)),
  );
  if (
    !declaresPackageManager(readJsonFile(path.join(projectDir, 'package.json'))) &&
    (!isDefault || !hasLockfile || project.packageManager === workspace.packageManager)
  ) {
    return workspace;
  }
  const { packageManager, packageManagerVersion, packageManagerHash, downloadPackageManager } =
    await withDownloadedPackageManager(
      { ...project, rootDir: projectDir },
      project.packageManager,
      null,
      { ...options, fallbackToNpm: false },
    );
  return {
    ...workspace,
    packageManager,
    packageManagerVersion,
    packageManagerHash,
    downloadPackageManager,
  };
}

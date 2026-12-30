import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DOTENV_SCHEMA_FILE } from '../dotenv/varlock.ts';
import { hasExistingViteHooksPolicy } from '../migration/migrator/git-hooks.ts';
import { LINT_STAGED_JSON_CONFIG_FILES } from '../migration/migrator/shared.ts';
import { hasStagedConfigInViteConfig } from '../migration/migrator/vite-config.ts';
import { VITE_CONFIG_FILES } from '../utils/constants.ts';
import { displayRelative } from '../utils/path.ts';
import { replaceConfigReferences } from './config-references.ts';
import { appendMissingGitignorePatterns, VSCODE_CONFIG_PATHS } from './utils.ts';

const DEFAULT_EXCEPTION_PATHS = new Set(['.env.example', '.vscode/', ...VSCODE_CONFIG_PATHS]);

/** Operating system metadata files that do not make a directory a project. */
const IGNORABLE_TARGET_ENTRIES = new Set(['.git', '.DS_Store', 'Thumbs.db', 'desktop.ini']);

/**
 * Files that mark an existing JavaScript project. `vp migrate` adopts Vite+ in
 * such a directory, and the install after a scaffold would rewrite them.
 */
const EXISTING_PROJECT_MARKERS = [
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
];

/** Return the first file in `dir` that marks an existing JavaScript project. */
export function findExistingProjectMarker(dir: string): string | undefined {
  return EXISTING_PROJECT_MARKERS.find(
    (name) => fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }) !== undefined,
  );
}

/** Whether `entries` holds only `.git` and operating system metadata files. */
export function hasOnlyIgnorableEntries(entries: ReadonlyArray<string>): boolean {
  return entries.every((entry) => IGNORABLE_TARGET_ENTRIES.has(entry));
}

export interface StagingArea {
  /** The absolute path that the template is scaffolded into. */
  projectPath: string;
  /** Delete the staging area. Calling it again has no effect. */
  remove(): void;
}

/**
 * Create an empty directory outside the target to scaffold a template into.
 *
 * The directory lives under the system temporary directory, so a run that
 * stops early leaves nothing in the user's project, and the template steps do
 * not read the `.gitignore` files of the target.
 */
export function createStagingArea(targetPath: string): StagingArea {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-create-'));
  // create-vite writes the directory name into the `<title>` of `index.html`.
  const projectPath = path.join(root, path.basename(targetPath) || 'project');
  const remove = () => {
    process.off('exit', remove);
    fs.rmSync(root, { recursive: true, force: true });
  };
  process.on('exit', remove);
  return { projectPath, remove };
}

/**
 * Express `projectPath` relative to `rootDir` with `/` separators. Template
 * tools such as create-vite join their target onto the working directory, so
 * they need a relative path. Returns `undefined` when no relative path exists,
 * for example when the two paths are on different Windows drives.
 */
export function relativeStagingDir(rootDir: string, projectPath: string): string | undefined {
  const relativePath = displayRelative(projectPath, rootDir);
  return path.isAbsolute(relativePath) ? undefined : relativePath;
}

export interface MergeResult {
  /**
   * Paths that the merge created in the target, relative to it, with `/`
   * separators. A new directory is listed once, without its contents.
   */
  written: Array<string>;
  /** Template paths that the merge did not copy because the target has them. */
  skipped: Array<string>;
  /**
   * Existing Vite configs that the merge kept in use, and the path that it gave
   * the template's config in the same directory. `written` lists that path too.
   */
  viteConfigs: Array<{ kept: string; template: string }>;
  /** Patterns appended to each existing `.gitignore`, keyed by its path. */
  gitignorePatterns: Array<{ path: string; patterns: Array<string> }>;
}

/**
 * Copy the scaffolded project at `sourceDir` into `targetDir` and never replace
 * an entry that `targetDir` already has. Directories on both sides are merged.
 * An existing `.gitignore` gets the template patterns that it does not have,
 * except negations that would re-include an entry that the target already had,
 * other than a `.env.schema`.
 * Next to an existing Vite config, the template's config gets a name that Vite
 * does not load, and new tsconfig files, scripts, and imports refer to the
 * existing config instead.
 * Symbolic links in the target are not followed.
 */
export function mergeIntoTarget(sourceDir: string, targetDir: string): MergeResult {
  const result: MergeResult = { written: [], skipped: [], viteConfigs: [], gitignorePatterns: [] };
  const pendingGitignores: Array<{ displayPath: string; isNew: boolean }> = [];
  const createdFiles: Array<string> = [];
  const replacedViteConfigs: Array<{ from: string; to: string }> = [];
  const mergeDir = (relativeDir: string) => {
    const entries = fs.readdirSync(path.join(sourceDir, relativeDir), { withFileTypes: true });
    // Vite loads one config per directory, and the extension decides which one.
    const keptViteConfig = findViteConfigEntry(path.join(targetDir, relativeDir));
    for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
      const isUnusedViteConfig =
        keptViteConfig !== undefined && VITE_CONFIG_FILES.some((name) => name === entry.name);
      const relativePath = path.join(
        relativeDir,
        isUnusedViteConfig
          ? entry.name.replace('vite.config.', 'vite.config.template.')
          : entry.name,
      );
      const displayPath = relativePath.replaceAll(path.sep, '/');
      const sourcePath = path.join(sourceDir, relativeDir, entry.name);
      const targetPath = path.join(targetDir, relativePath);
      const targetStats = fs.lstatSync(targetPath, { throwIfNoEntry: false });
      if (isUnusedViteConfig && entry.name !== keptViteConfig) {
        const [from, to] = [entry.name, keptViteConfig].map((name) =>
          path.join(targetDir, relativeDir, name),
        );
        replacedViteConfigs.push({ from, to });
      }
      if (entry.name === '.gitignore' && entry.isFile() && (!targetStats || targetStats.isFile())) {
        // A new .gitignore can also override rules inherited from a parent.
        pendingGitignores.push({ displayPath, isNew: !targetStats });
        if (!targetStats) {
          result.written.push(displayPath);
        }
      } else if (!targetStats) {
        copyNewEntry(sourcePath, targetPath, createdFiles);
        result.written.push(displayPath);
        if (isUnusedViteConfig) {
          const kept = path.posix.join(path.posix.dirname(displayPath), keptViteConfig);
          result.viteConfigs.push({ kept, template: displayPath });
        }
      } else if (entry.isDirectory() && targetStats.isDirectory()) {
        mergeDir(relativePath);
      } else {
        result.skipped.push(displayPath);
      }
    }
  };
  fs.mkdirSync(targetDir, { recursive: true });
  mergeDir('');

  for (const { from, to } of replacedViteConfigs) {
    replaceConfigReferences(createdFiles, from, to);
  }

  const isCreated = (relativePath: string) =>
    result.written.some(
      (written) => relativePath === written || relativePath.startsWith(`${written}/`),
    );
  for (const { displayPath, isNew } of pendingGitignores) {
    const sourcePath = path.join(sourceDir, displayPath);
    const targetPath = path.join(targetDir, displayPath);
    const gitignoreDir = path.posix.dirname(displayPath);
    const template = fs.readFileSync(sourcePath, 'utf8');
    const content = template
      .split('\n')
      .flatMap((line) => {
        const pattern = line.replace(/(?<!\\) *\r?$/, '');
        if (!pattern.startsWith('!')) {
          return line;
        }
        const name = pattern.slice(pattern.startsWith('!/') ? 2 : 1);
        const envFile = /^!(\.env(?:\.[^*?[\\/]+)?)$/.exec(pattern)?.[1];
        if (isNew && envFile === undefined && !DEFAULT_EXCEPTION_PATHS.has(name)) {
          return line;
        }
        // A schema has no local values, so Git can also have one that the target had.
        if (path.posix.basename(name) === DOTENV_SCHEMA_FILE) {
          return line;
        }
        if (name.startsWith('.vscode/')) {
          const parent = fs.lstatSync(path.join(targetDir, gitignoreDir, '.vscode'), {
            throwIfNoEntry: false,
          });
          if (parent && !parent.isDirectory()) {
            return [];
          }
        }
        const relative = path.posix.join(gitignoreDir, negatedPathPrefix(pattern));
        const available =
          isCreated(relative) ||
          fs.lstatSync(path.join(targetDir, relative), { throwIfNoEntry: false }) === undefined;
        // Git matches a bare name at every depth, even with a trailing slash.
        if (envFile !== undefined) {
          const nested = nestedFileExceptions(path.dirname(targetPath), createdFiles, envFile);
          const exceptions = available ? [`!/${envFile}`].concat(nested) : nested;
          return line.endsWith('\r') ? exceptions.map((rule) => `${rule}\r`) : exceptions;
        }
        if (!available) {
          return [];
        }
        return pattern === '!.vscode/' ? line.replace('!.vscode/', '!/.vscode/') : line;
      })
      .join('\n');
    if (isNew) {
      if (content === template) {
        fs.copyFileSync(sourcePath, targetPath, fs.constants.COPYFILE_EXCL);
      } else {
        fs.writeFileSync(targetPath, content, { flag: 'wx', mode: fs.statSync(sourcePath).mode });
      }
      continue;
    }
    const patterns = appendMissingGitignorePatterns(targetPath, content);
    if (patterns.length > 0) {
      result.gitignorePatterns.push({ path: displayPath, patterns });
    }
  }
  return result;
}

/**
 * Return the Vite config that Vite and the hook setup select in `targetDir`,
 * when that file is the user's and not one that the merge created.
 */
export function findKeptViteConfig(targetDir: string, merged: MergeResult): string | undefined {
  const selected = findViteConfigEntry(targetDir);
  return selected && !merged.written.includes(selected) ? selected : undefined;
}

/** Like `findViteConfig`, but it also finds a dangling symlink, which a write would follow. */
function findViteConfigEntry(dir: string): string | undefined {
  return VITE_CONFIG_FILES.find(
    (name) => fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }) !== undefined,
  );
}

/**
 * Return the user's lint-staged config that the hook setup would delete after
 * it moves the rules to the Vite config. The setup keeps the file when the
 * project already has `staged` rules or hooks, for example from the template.
 */
export function findKeptLintStagedConfig(
  targetDir: string,
  merged: MergeResult,
): string | undefined {
  if (hasExistingViteHooksPolicy(targetDir) || hasStagedConfigInViteConfig(targetDir)) {
    return undefined;
  }
  return LINT_STAGED_JSON_CONFIG_FILES.find(
    (name) => !merged.written.includes(name) && fs.existsSync(path.join(targetDir, name)),
  );
}

/** An exception for each of `createdFiles` with the name `name` in a directory below `dir`. */
function nestedFileExceptions(
  dir: string,
  createdFiles: ReadonlyArray<string>,
  name: string,
): Array<string> {
  const exceptions: Array<string> = [];
  for (const file of createdFiles.filter((file) => path.basename(file) === name)) {
    const relative = path.relative(dir, file).replaceAll(path.sep, '/');
    if (relative === name || relative.startsWith('../') || /[\r\n]/.test(relative)) {
      continue;
    }
    // A generated directory name like `[app]` must not become a Git pattern.
    exceptions.push(`!/${relative.replaceAll(/[*?[\\]/g, String.raw`\$&`)}`);
  }
  return exceptions;
}

/**
 * The path that a negation pattern names, relative to its `.gitignore`, up to
 * the first segment with a wildcard. A pattern that starts with a wildcard
 * names the directory of the `.gitignore` itself.
 */
function negatedPathPrefix(pattern: string): string {
  const segments: Array<string> = [];
  for (const segment of pattern
    .slice(1)
    .replaceAll(/^\/|\/$/g, '')
    .split('/')) {
    if (/[*?[\\]/.test(segment)) {
      break;
    }
    segments.push(segment);
  }
  return segments.join('/');
}

// Each call fails when the destination exists, so a path that appears during
// the merge is never overwritten.
function copyNewEntry(sourcePath: string, targetPath: string, createdFiles: Array<string>) {
  const stats = fs.lstatSync(sourcePath);
  if (stats.isDirectory()) {
    fs.mkdirSync(targetPath);
    for (const name of fs.readdirSync(sourcePath)) {
      copyNewEntry(path.join(sourcePath, name), path.join(targetPath, name), createdFiles);
    }
  } else if (stats.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(sourcePath), targetPath);
  } else {
    fs.copyFileSync(sourcePath, targetPath, fs.constants.COPYFILE_EXCL);
    createdFiles.push(targetPath);
  }
}

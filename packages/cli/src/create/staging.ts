import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Minimatch } from 'minimatch';

import { displayRelative } from '../utils/path.ts';
import { appendMissingGitignorePatterns } from './utils.ts';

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
  /** Patterns appended to each existing `.gitignore`, keyed by its path. */
  gitignorePatterns: Array<{ path: string; patterns: Array<string> }>;
}

/**
 * Copy the scaffolded project at `sourceDir` into `targetDir` and never replace
 * an entry that `targetDir` already has. Directories on both sides are merged.
 * An existing `.gitignore` gets the template patterns that it does not have,
 * except negations that would re-include an entry that the target already had.
 * Symbolic links in the target are not followed.
 */
export function mergeIntoTarget(sourceDir: string, targetDir: string): MergeResult {
  const result: MergeResult = { written: [], skipped: [], gitignorePatterns: [] };
  const allCreatedPaths = new Map<string, boolean>();
  // Even a new .gitignore can override exclusions from a parent or .git/info/exclude.
  const gitignores: Array<string> = [];

  const copyNewEntry = (displayPath: string) => {
    const sourcePath = path.join(sourceDir, displayPath);
    const targetPath = path.join(targetDir, displayPath);
    const stats = fs.lstatSync(sourcePath);
    if (stats.isDirectory()) {
      fs.mkdirSync(targetPath);
      for (const name of fs.readdirSync(sourcePath)) {
        copyNewEntry(`${displayPath}/${name}`);
      }
    } else if (stats.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(sourcePath), targetPath);
    } else {
      fs.copyFileSync(sourcePath, targetPath, fs.constants.COPYFILE_EXCL);
    }
    allCreatedPaths.set(displayPath, stats.isDirectory());
  };

  const mergeDir = (relativeDir: string) => {
    const entries = fs.readdirSync(path.join(sourceDir, relativeDir), { withFileTypes: true });
    for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
      const relativePath = path.join(relativeDir, entry.name);
      const displayPath = relativePath.split(path.sep).join('/');
      const targetPath = path.join(targetDir, relativePath);
      const targetStats = fs.lstatSync(targetPath, { throwIfNoEntry: false });
      if (entry.name === '.gitignore' && entry.isFile() && (!targetStats || targetStats.isFile())) {
        gitignores.push(displayPath);
        if (!targetStats) {
          allCreatedPaths.set(displayPath, false);
          result.written.push(displayPath);
        }
      } else if (!targetStats) {
        copyNewEntry(displayPath);
        result.written.push(displayPath);
      } else if (entry.isDirectory() && targetStats.isDirectory()) {
        mergeDir(relativePath);
      } else {
        result.skipped.push(displayPath);
      }
    }
  };
  fs.mkdirSync(targetDir, { recursive: true });
  mergeDir('');

  const ignoreCase = gitignores.length > 0 && gitIgnoresCase(targetDir);
  for (const displayPath of gitignores) {
    const sourcePath = path.join(sourceDir, displayPath);
    const targetPath = path.join(targetDir, displayPath);
    const gitignoreDir = displayPath.slice(0, -'.gitignore'.length);
    const content = fs
      .readFileSync(sourcePath, 'utf8')
      .split('\n')
      .flatMap((line) => scopeGitignoreLine(line, gitignoreDir, allCreatedPaths, ignoreCase))
      .join('\n');
    if (allCreatedPaths.has(displayPath)) {
      fs.writeFileSync(targetPath, content, { flag: 'wx', mode: fs.statSync(sourcePath).mode });
      continue;
    }
    const patterns = appendMissingGitignorePatterns(targetPath, content);
    if (patterns.length > 0) {
      result.gitignorePatterns.push({ path: displayPath, patterns });
    }
  }
  return result;
}

function gitIgnoresCase(targetDir: string): boolean {
  const result = spawnSync('git', ['config', '--bool', '--get', 'core.ignorecase'], {
    cwd: targetDir,
    encoding: 'utf8',
    windowsHide: true,
  });
  return result.status === 0 && result.stdout.trim() === 'true';
}

function scopeGitignoreLine(
  line: string,
  gitignoreDir: string,
  allCreatedPaths: ReadonlyMap<string, boolean>,
  ignoreCase: boolean,
): string | Array<string> {
  const pattern = line.trim();
  if (!pattern.startsWith('!')) {
    return line;
  }
  // Git ignores trailing spaces but treats tabs as part of the filename.
  if (line.replace(/ *\r?$/, '') !== pattern) {
    return [];
  }
  // Git matches a bare name at every depth, even with a trailing slash.
  const glob = pattern.slice(1).replace(/\/$/, '');
  const matchBase = !glob.includes('/');
  const relativeGlob = glob.replace(/^\//, '');
  if (!matchBase) {
    const prefix = literalPrefixOfNegation(relativeGlob);
    if (prefix && allCreatedPaths.has(gitignoreDir + prefix)) {
      return line;
    }
    if (!ignoreCase && prefix === relativeGlob) {
      return [];
    }
  }

  const matcher = new Minimatch(relativeGlob, {
    matchBase,
    nocase: ignoreCase,
    dot: true,
    nobrace: true,
    nocomment: true,
    noext: true,
    nonegate: true,
    platform: 'linux',
  });
  const suffix = line.slice(1 + glob.length);
  const exceptions: Array<string> = [];
  for (const [file, isDirectory] of allCreatedPaths) {
    if (!file.startsWith(gitignoreDir) || (suffix.startsWith('/') && !isDirectory)) {
      continue;
    }
    const relative = file.slice(gitignoreDir.length);
    if (/[\r\n]|\s$/.test(relative) || !matcher.match(relative)) {
      continue;
    }
    const literal = relative.replaceAll(/[*?[\\]/g, String.raw`\$&`);
    exceptions.push(`!/${literal}${suffix}`);
  }
  return exceptions.toSorted();
}

function literalPrefixOfNegation(relativeGlob: string): string {
  const segments: Array<string> = [];
  for (const segment of relativeGlob.split('/')) {
    if (/[*?[\\]/.test(segment)) {
      break;
    }
    segments.push(segment);
  }
  return segments.join('/');
}

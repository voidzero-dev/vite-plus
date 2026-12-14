import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
  // Unlike `written`, ignore rules need the individual paths inside copied directories.
  const created = new Set<string>();
  // Even a new .gitignore can override exclusions from a parent or .git/info/exclude.
  const gitignores: Array<string> = [];

  // Exclusive creation prevents overwriting entries that appear during the merge.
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
    created.add(displayPath);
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
          created.add(displayPath);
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

  for (const displayPath of gitignores) {
    const sourcePath = path.join(sourceDir, displayPath);
    const targetPath = path.join(targetDir, displayPath);
    const gitignoreDir = displayPath.slice(0, -'.gitignore'.length);
    const content = fs
      .readFileSync(sourcePath, 'utf8')
      .split('\n')
      .flatMap((line) => scopeGitignoreLine(line, gitignoreDir, created))
      .join('\n');
    if (created.has(displayPath)) {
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

function scopeGitignoreLine(
  line: string,
  gitignoreDir: string,
  created: ReadonlySet<string>,
): string | Array<string> {
  const pattern = line.trim();
  if (!pattern.startsWith('!')) {
    return line;
  }
  // Git ignores trailing spaces but treats tabs as part of the filename.
  if (line.replace(/ *\r?$/, '') !== pattern) {
    return [];
  }
  const prefix = negatedPathPrefix(pattern);
  if (!prefix) {
    return [];
  }
  if (!/^![^/]+\/?$/.test(pattern)) {
    return created.has(gitignoreDir + prefix) ? line : [];
  }

  // Git matches a bare name at every depth, even with a trailing slash.
  const exceptions: Array<string> = [];
  for (const file of created) {
    if (!file.startsWith(gitignoreDir) || path.posix.basename(file) !== prefix) {
      continue;
    }
    const relative = file.slice(gitignoreDir.length);
    if (/[\r\n]/.test(relative)) {
      continue;
    }
    const literal = relative.replaceAll(/[*?[\\]/g, String.raw`\$&`);
    exceptions.push(`!/${literal}${line.slice(1 + prefix.length)}`);
  }
  return exceptions.toSorted();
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

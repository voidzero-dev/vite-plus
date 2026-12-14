import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { styleText } from 'node:util';

import { isCancel, log as promptLog, select } from '@voidzero-dev/vite-plus-prompts';

import { getPackageManagerOverride } from '../../binding/index.js';
import type { WorkspaceInfo, WorkspaceInfoOptional } from '../types/index.ts';
import { PackageManager } from '../types/index.ts';
import { isPackageManager } from '../types/package.ts';
import {
  approveBuilds,
  detectGatedBuilds,
  resolveApproveBuildTargets,
} from '../utils/approve-builds.ts';
import { runCommand, runCommandSilently } from '../utils/command.ts';
import { errorMessage } from '../utils/error.ts';
import { findGitRoot } from '../utils/git.ts';
import { readJsonFile } from '../utils/json.ts';
import type { CommandRunSummary } from '../utils/prompts.ts';
import {
  cancelAndExit,
  downloadPackageManager,
  runViteFmt,
  runViteInstall,
} from '../utils/prompts.ts';
import { accent, formatDuration, log, muted } from '../utils/terminal.ts';
import { detectWorkspace, isBingoTemplate } from '../utils/workspace.ts';
import {
  discoverTemplate,
  expandCreateShorthand,
  getDegitSource,
  resolveLocalBinPath,
} from './discovery.ts';
import type { CreateTemplateEntry } from './org-manifest.ts';
import { CreateConfigSchemaError, isRelativePath, parseOrgScopedSpec } from './org-manifest.ts';
import { getConfiguredCreate } from './org-resolve.ts';
import { TemplateType } from './templates/types.ts';
import { detectLauncherPackageManager } from './utils.ts';

export interface TransitionOptions {
  templateName?: string;
  templateArgs: Array<string>;
  directory?: string;
  interactive: boolean;
  allowDirty: boolean;
  approveBuilds: boolean;
  verbose: boolean;
}

/** One entry of `git status --porcelain -z`, with paths relative to the git root. */
export interface GitStatusEntry {
  code: string;
  path: string;
  /** The source path of a rename or copy. */
  originalPath?: string;
}

/** One file that differs between two tree snapshots, with a path relative to the git root. */
export interface TreeChange {
  /** `A` added, `M` modified, `D` deleted, or `T` type changed. */
  status: string;
  path: string;
}

// Arguments that `vp create --transition` sets for the generator itself, and
// Bingo's `--remote`, which amends HEAD and pushes it.
const RESERVED_TEMPLATE_ARGS = ['--mode', '--directory', '--remote'];
// Keep each command line under the Windows length limit.
const PATHS_PER_COMMAND = 100;
const GUIDE_URL = 'https://viteplus.dev/guide/create#re-apply-a-generator';
const GENERATOR_HINT =
  'A generator is a package that depends on bingo and has a bin entry, such as one from vp create vite:generator.';

function fail(message: string, details: Array<string> = [], closing = 'No files changed'): never {
  promptLog.error(message);
  for (const detail of details) {
    promptLog.info(detail);
  }
  cancelAndExit(closing, 1);
}

function toPosixPath(value: string) {
  return value.split(path.sep).join('/');
}

function isInside(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function parseGitStatus(output: string): Array<GitStatusEntry> {
  const entries: Array<GitStatusEntry> = [];
  const fields = output.split('\0');
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index];
    if (field.length < 4) {
      continue;
    }
    const entry: GitStatusEntry = { code: field.slice(0, 2), path: field.slice(3) };
    // `-z` prints the source path of a rename or copy as the next field.
    if (entry.code[0] === 'R' || entry.code[0] === 'C') {
      entry.originalPath = fields[++index];
    }
    entries.push(entry);
  }
  return entries;
}

/** Parse `git diff-tree -r -z --name-status --no-renames` output. */
export function parseTreeChanges(output: string): Array<TreeChange> {
  const changes: Array<TreeChange> = [];
  const fields = output.split('\0');
  for (let index = 0; index + 1 < fields.length; index += 2) {
    if (fields[index] && fields[index + 1]) {
      changes.push({ status: fields[index], path: fields[index + 1] });
    }
  }
  return changes;
}

async function git(gitRoot: string, args: Array<string>, envs: NodeJS.ProcessEnv = process.env) {
  let result;
  try {
    result = await runCommandSilently({ command: 'git', args, cwd: gitRoot, envs });
  } catch (error) {
    fail(`Could not run git (${errorMessage(error)})`, [
      '--transition uses git to review and restore the changes. Install git and try again.',
    ]);
  }
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString().trim(),
  };
}

async function gitStatus(gitRoot: string) {
  const result = await git(gitRoot, ['status', '--porcelain', '-z', '--untracked-files=all']);
  if (result.exitCode !== 0) {
    fail('Could not read the git status', [result.stderr]);
  }
  return parseGitStatus(result.stdout);
}

async function gitHead(gitRoot: string) {
  const result = await git(gitRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  return result.exitCode === 0 ? result.stdout.trim() : undefined;
}

async function writeTree(gitRoot: string, envs: NodeJS.ProcessEnv) {
  const tree = await git(gitRoot, ['write-tree'], envs);
  if (tree.exitCode !== 0) {
    fail('Could not record the files', [tree.stderr]);
  }
  return tree.stdout.trim();
}

/** A .gitignore pattern that matches one path from the root of the repository. */
function exactIgnorePattern(entry: string) {
  return `/${entry.replaceAll(/[\\*?[\]!# ]/g, String.raw`\$&`)}`;
}

export interface RunSnapshot {
  /** The tree of the work tree before the run. */
  before: string;
  /** Record the work tree again and compare it with `before`. */
  compare(): Promise<{ after: string; changes: Array<TreeChange> }>;
  /** Remove the temporary index. */
  dispose(): void;
}

/**
 * Drop the directory entries of `git ls-files --ignored --directory` whose
 * directory no ignore rule matches. Git lists such a directory when it holds
 * only ignored files, as `.vscode/` does with the rules `.vscode/*` and
 * `!.vscode/extensions.json`. It lists the ignored files in it too, so a new
 * file there, such as `.vscode/extensions.json`, stays in the comparison.
 */
function dropUnignoredDirectories(gitRoot: string, entries: Array<string>) {
  const directories = entries.filter((entry) => entry.endsWith('/'));
  if (directories.length === 0) {
    return entries;
  }
  // Without the trailing slash, git checks the path as it is on disk, so a
  // rule such as `build/` still matches the directory.
  const result = spawnSync('git', ['check-ignore', '--stdin', '-z'], {
    cwd: gitRoot,
    input: directories.map((entry) => `${entry.slice(0, -1)}\0`).join(''),
    maxBuffer: 64 * 1024 * 1024,
  });
  // Exit code 1 means that no path is ignored.
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    fail('Could not record the files before the transition', [
      result.error ? errorMessage(result.error) : result.stderr.toString().trim(),
    ]);
  }
  const ignoredDirectories = new Set(result.stdout.toString().split('\0').filter(Boolean));
  return entries.filter(
    (entry) => !entry.endsWith('/') || ignoredDirectories.has(entry.slice(0, -1)),
  );
}

/**
 * Record the work tree as a git tree object before a generator runs, with
 * the uncommitted edits and the untracked files that .gitignore does not
 * exclude. A temporary copy of the index keeps the real index unchanged.
 *
 * Both snapshots use that one index, so a file that the first snapshot holds
 * stays in the comparison when the generator adds it to .gitignore. The later
 * snapshots also leave out each path that git ignored before the run: when the
 * generator removes an ignore rule, such a file does not show as added, and a
 * restore does not delete it.
 */
export async function snapshotRun(gitRoot: string): Promise<RunSnapshot> {
  const indexPath = await git(gitRoot, ['rev-parse', '--git-path', 'index']);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-create-transition-index-'));
  // `cancelAndExit` calls process.exit, which skips `finally` blocks.
  const cleanup = () => fs.rmSync(tempDir, { recursive: true, force: true });
  process.once('exit', cleanup);
  const dispose = () => {
    process.off('exit', cleanup);
    cleanup();
  };
  const envs = { ...process.env, GIT_INDEX_FILE: path.join(tempDir, 'index') };
  try {
    const realIndex = path.resolve(gitRoot, indexPath.stdout.trim());
    if (indexPath.exitCode === 0 && fs.existsSync(realIndex)) {
      fs.copyFileSync(realIndex, envs.GIT_INDEX_FILE);
    }
    // `--directory` lists a fully ignored directory once, such as
    // `node_modules/`, with a trailing slash. It also lists an untracked
    // directory that holds only ignored files, and the files in it.
    const ignoredResult = await git(gitRoot, [
      'ls-files',
      '-z',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
    ]);
    const added = await git(gitRoot, ['add', '--all', '--', ':/'], envs);
    if (ignoredResult.exitCode !== 0 || added.exitCode !== 0) {
      fail('Could not record the files before the transition', [
        ignoredResult.stderr || added.stderr,
      ]);
    }
    const ignored = dropUnignoredDirectories(
      gitRoot,
      ignoredResult.stdout.split('\0').filter(Boolean),
    );
    const isIgnoredBefore = (file: string) =>
      ignored.some((entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry));
    // Patterns from --exclude-from take precedence over .gitignore files, and
    // git does not read the files in an excluded directory.
    const excludeFile = path.join(tempDir, 'exclude');
    fs.writeFileSync(
      excludeFile,
      ignored.map((entry) => `${exactIgnorePattern(entry)}\n`).join(''),
    );
    const newFilesFile = path.join(tempDir, 'new-files');
    const before = await writeTree(gitRoot, envs);
    return {
      before,
      async compare() {
        // Tracked files of the temporary index, which ignore rules do not affect.
        const updated = await git(gitRoot, ['add', '--update', '--', ':/'], envs);
        const untracked =
          updated.exitCode === 0
            ? await git(
                gitRoot,
                [
                  'ls-files',
                  '-z',
                  '--others',
                  '--exclude-standard',
                  `--exclude-from=${excludeFile}`,
                ],
                envs,
              )
            : updated;
        if (untracked.exitCode !== 0) {
          fail('Could not record the files after the generator ran', [untracked.stderr]);
        }
        const newFiles = untracked.stdout
          .split('\0')
          .filter((file) => file && !isIgnoredBefore(file));
        if (newFiles.length > 0) {
          fs.writeFileSync(
            newFilesFile,
            newFiles.map((file) => `:(top,literal)${file}`).join('\0'),
          );
          const addedNew = await git(
            gitRoot,
            ['add', `--pathspec-from-file=${newFilesFile}`, '--pathspec-file-nul'],
            envs,
          );
          if (addedNew.exitCode !== 0) {
            fail('Could not record the files after the generator ran', [addedNew.stderr]);
          }
        }
        const after = await writeTree(gitRoot, envs);
        return { after, changes: await treeChanges(gitRoot, before, after) };
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

/**
 * Save the real index before the generator runs. The returned function puts
 * it back, so that a file that the generator stages with `git add` does not
 * stay staged.
 */
export async function saveRealIndex(gitRoot: string): Promise<() => void> {
  const result = await git(gitRoot, ['rev-parse', '--git-path', 'index']);
  if (result.exitCode !== 0) {
    return () => {};
  }
  const indexPath = path.resolve(gitRoot, result.stdout.trim());
  const saved = fs.existsSync(indexPath) ? fs.readFileSync(indexPath) : undefined;
  return () => {
    const current = fs.existsSync(indexPath) ? fs.readFileSync(indexPath) : undefined;
    if (saved === undefined) {
      fs.rmSync(indexPath, { force: true });
    } else if (!current?.equals(saved)) {
      const tempPath = `${indexPath}.vp-create-transition`;
      fs.writeFileSync(tempPath, saved);
      fs.renameSync(tempPath, indexPath);
    }
  };
}

export async function treeChanges(gitRoot: string, before: string, after: string) {
  const result = await git(gitRoot, [
    'diff-tree',
    '-r',
    '-z',
    '--name-status',
    '--no-renames',
    before,
    after,
  ]);
  if (result.exitCode !== 0) {
    fail('Could not compare the files with the previous files', [result.stderr]);
  }
  return parseTreeChanges(result.stdout);
}

/**
 * Bingo's CLI can amend HEAD and run `git push --force` when it decides that
 * the target is a fork of the template repository. Run the generator with a
 * `pre-push` hook that rejects every push.
 */
function createPushBlockingHooksDir() {
  const hooksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-create-transition-hooks-'));
  const hookPath = path.join(hooksDir, 'pre-push');
  fs.writeFileSync(
    hookPath,
    '#!/bin/sh\necho "vp create --transition does not allow git push from a generator" >&2\nexit 1\n',
  );
  fs.chmodSync(hookPath, 0o755);
  return hooksDir;
}

/**
 * Bingo's CLI deletes every file of a project when the package.json of the
 * project names the repository in the `about.repository` of the template, but
 * only after `git status` reports a clean work tree. `vp create` cannot read
 * `about.repository` before the generator runs. An invalid value of this
 * setting makes `git status` and `git commit` fail for the generator, so
 * Bingo stops before it deletes files or commits.
 */
const BLOCK_GIT_STATUS_CONFIG = ['status.showUntrackedFiles', 'vp-create-transition'] as const;

/** Add a git config entry through `GIT_CONFIG_COUNT`, which applies to every git command a child runs. */
export function withGitConfig(
  envs: NodeJS.ProcessEnv,
  key: string,
  value: string,
): NodeJS.ProcessEnv {
  const count = Number.parseInt(envs.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  return {
    ...envs,
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: key,
    [`GIT_CONFIG_VALUE_${count}`]: value,
  };
}

function chunk<T>(values: Array<T>, size: number) {
  const chunks: Array<Array<T>> = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

type LineEnding = 'lf' | 'crlf';

/**
 * Read the line endings of the text files in the work tree. `git restore`
 * converts line endings by `core.autocrlf` and the `eol` attributes, so it can
 * write a file back with other line endings than the file had before.
 */
export async function readLineEndings(gitRoot: string): Promise<Map<string, LineEnding>> {
  const result = await git(gitRoot, [
    'ls-files',
    '-z',
    '--eol',
    '--cached',
    '--others',
    '--exclude-standard',
  ]);
  const lineEndings = new Map<string, LineEnding>();
  if (result.exitCode !== 0) {
    return lineEndings;
  }
  // Each entry is `i/<eol> w/<eol> attr/<attributes>\t<path>`. Files with mixed
  // line endings, binary files, and symlinks have no `w/lf` or `w/crlf`.
  for (const entry of result.stdout.split('\0')) {
    const tab = entry.indexOf('\t');
    const ending = /\bw\/(lf|crlf)\b/.exec(entry.slice(0, tab))?.[1];
    if (tab !== -1 && (ending === 'lf' || ending === 'crlf')) {
      lineEndings.set(entry.slice(tab + 1), ending);
    }
  }
  return lineEndings;
}

/** Give a restored text file back the line endings that it had before the generator ran. */
function restoreLineEnding(filePath: string, ending: LineEnding) {
  // latin1 maps each byte to one character, so the other bytes stay the same.
  const content = fs.readFileSync(filePath, 'latin1');
  const restored =
    ending === 'lf' ? content.replaceAll('\r\n', '\n') : content.replaceAll(/\r?\n/g, '\r\n');
  if (restored !== content) {
    fs.writeFileSync(filePath, restored, 'latin1');
  }
}

/**
 * Put each changed file back to its content in the `before` snapshot, with
 * the line endings that `readLineEndings` recorded before the generator ran.
 */
export async function restoreChanges(
  gitRoot: string,
  before: string,
  changes: Array<TreeChange>,
  lineEndings: Map<string, LineEnding> = new Map(),
) {
  // Remove the added files first. A restore can put back a link or a file
  // where the generator wrote a directory, and a removal after it would then
  // follow the link or fail.
  for (const change of changes) {
    if (change.status !== 'A') {
      continue;
    }
    const filePath = path.join(gitRoot, change.path);
    if (!isRealDirectoryPath(gitRoot, path.dirname(filePath))) {
      continue;
    }
    fs.rmSync(filePath, { force: true });
    // Remove directories that only held generated files.
    let dir = path.dirname(filePath);
    while (dir !== gitRoot && isInside(gitRoot, dir) && fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir);
      dir = path.dirname(dir);
    }
  }
  const existed = changes.flatMap((change) => (change.status === 'A' ? [] : [change.path]));
  for (const paths of chunk(existed, PATHS_PER_COMMAND)) {
    const result = await git(gitRoot, [
      'restore',
      `--source=${before}`,
      '--worktree',
      '--',
      ...paths,
    ]);
    if (result.exitCode !== 0) {
      fail('Could not restore the previous files', [result.stderr]);
    }
  }
  for (const filePath of existed) {
    const ending = lineEndings.get(filePath);
    if (ending) {
      restoreLineEnding(path.join(gitRoot, filePath), ending);
    }
  }
}

/** Whether each directory below `gitRoot` down to `dir` exists and is not a link. */
function isRealDirectoryPath(gitRoot: string, dir: string) {
  for (let current = dir; current !== gitRoot && isInside(gitRoot, current);) {
    if (!fs.lstatSync(current, { throwIfNoEntry: false })?.isDirectory()) {
      return false;
    }
    current = path.dirname(current);
  }
  return true;
}

async function showDiff(gitRoot: string, before: string, after: string) {
  await runCommand({
    command: 'git',
    args: ['--no-pager', 'diff', '--color=always', before, after],
    cwd: gitRoot,
    envs: process.env,
  });
}

function formatChanges(changes: Array<TreeChange>) {
  return changes.map((change) => `${change.status} ${change.path}`).join('\n');
}

/** The changes to files outside the target directory, such as files at the workspace root. */
export function changesOutside(gitRoot: string, targetDir: string, changes: Array<TreeChange>) {
  return changes.filter((change) => !isInside(targetDir, path.join(gitRoot, change.path)));
}

function reportChanges(
  gitRoot: string,
  targetDir: string,
  targetLabel: string,
  changes: Array<TreeChange>,
) {
  promptLog.step(
    `${changes.length} ${changes.length === 1 ? 'file' : 'files'} changed\n${formatChanges(changes)}`,
  );
  const outside = changesOutside(gitRoot, targetDir, changes);
  if (outside.length > 0) {
    promptLog.warn(
      `The generator changed files outside ${accent(targetLabel)}:\n${formatChanges(outside)}`,
    );
  }
}

/**
 * Ask whether to keep the changes, and show the diff on request. A cancel
 * restores the previous files and exits.
 */
async function reviewChanges(
  gitRoot: string,
  before: string,
  after: string,
  changes: Array<TreeChange>,
  lineEndings: Map<string, LineEnding>,
  initialValue: 'keep' | 'restore',
): Promise<'keep' | 'restore'> {
  while (true) {
    const choice = await select({
      message: 'Keep these changes?',
      options: [
        { value: 'keep', label: 'Yes' },
        { value: 'diff', label: 'Show the diff' },
        { value: 'restore', label: 'No, restore the previous files' },
      ],
      initialValue,
    });
    if (isCancel(choice)) {
      await restoreChanges(gitRoot, before, changes, lineEndings);
      cancelAndExit('Cancelled. Restored the previous files');
    }
    if (choice !== 'diff') {
      return choice;
    }
    await showDiff(gitRoot, before, after);
  }
}

/**
 * The command that undoes the kept changes. `git stash` undoes them only when
 * nothing else was uncommitted; otherwise restore the snapshot from before the run.
 */
function undoCommand(dirty: boolean, before: string, changes: Array<TreeChange>) {
  if (!dirty) {
    return accent('git stash --include-untracked');
  }
  const restore = accent(`git restore --source=${before} --worktree -- :/`);
  return changes.some((change) => change.status === 'A')
    ? `${restore}, then delete the added files`
    : restore;
}

/**
 * The owner and the name of a package.json `repository`, such as `acme/app`,
 * which Bingo's CLI compares with the `about.repository` of a template.
 */
export function repositoryId(repository: unknown): string | undefined {
  const url =
    typeof repository === 'string'
      ? repository
      : repository !== null &&
          typeof repository === 'object' &&
          'url' in repository &&
          typeof repository.url === 'string'
        ? repository.url
        : undefined;
  if (!url) {
    return undefined;
  }
  let repoPath = url
    .trim()
    .replace(/#.*$/, '')
    .replace(/^git\+/, '');
  const shortcut = /^(?:github|gitlab|bitbucket):(.+)$/.exec(repoPath);
  // `git@github.com:owner/name.git`
  const scpLike = /^[^\s/@]+@[^\s/:]+:(.+)$/.exec(repoPath);
  if (shortcut) {
    repoPath = shortcut[1];
  } else if (scpLike) {
    repoPath = scpLike[1];
  } else if (!/^[^\s/:@]+\/[^\s/:@]+$/.test(repoPath)) {
    try {
      repoPath = new URL(repoPath).pathname;
    } catch {
      return undefined;
    }
  }
  const [owner, name] = repoPath.replace(/^\/+/, '').split('/');
  const repo = name?.replace(/\.git$/, '');
  return owner && repo ? `${owner}/${repo}`.toLowerCase() : undefined;
}

function unsupportedTemplate(name: string): never {
  fail(`Template "${name}" does not support --transition`, [
    '--transition re-applies a Bingo generator from the workspace, such as one from vp create vite:generator, or from an installed npm package.',
    `To move an existing project onto Vite+, run ${accent('vp migrate')}.`,
  ]);
}

/** The directory of a local package that depends on `bingo`, for a `create.templates` specifier. */
function localBingoGeneratorDir(workspace: WorkspaceInfoOptional, specifier: string) {
  let dir: string | undefined;
  if (isRelativePath(specifier)) {
    dir = path.resolve(workspace.rootDir, specifier);
  } else {
    const workspacePackage = workspace.packages.find((pkg) => pkg.name === specifier);
    dir = workspacePackage ? path.join(workspace.rootDir, workspacePackage.path) : undefined;
  }
  const packageJsonPath = dir ? path.join(dir, 'package.json') : undefined;
  if (!packageJsonPath || !fs.existsSync(packageJsonPath)) {
    return undefined;
  }
  try {
    const pkg = readJsonFile(packageJsonPath) as { dependencies?: Record<string, string> };
    return isBingoTemplate(pkg) ? dir : undefined;
  } catch {
    return undefined;
  }
}

interface PackageManifest {
  name?: string;
  version?: string;
  description?: string;
  repository?: unknown;
  bin?: Record<string, string> | string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function readPackageManifest(dir: string): PackageManifest | undefined {
  try {
    return readJsonFile(path.join(dir, 'package.json'));
  } catch {
    return undefined;
  }
}

/** A generator that `vp create --transition` can run by name. */
interface GeneratorChoice {
  name: string;
  description?: string;
  /** The package directory of an installed generator. */
  dir?: string;
}

interface ResolvedGenerator {
  /** The name to show, with the version of an installed package. */
  name: string;
  /** A `create.templates` value: a workspace package name or a root-relative path. */
  specifier: string;
  /** The package directory of the generator. */
  dir: string;
  installed?: boolean;
  /** True for an installed generator with a bin that Node.js cannot run. */
  typeScriptBin?: boolean;
}

// An npm package name without a version, such as `create-foo` or `@scope/foo`.
const PACKAGE_NAME_PATTERN = /^(?:@[^\s/:@]+\/)?[^\s/:@]+$/;
// The same name with a version or tag, such as `@scope/foo@1.2.0`.
const VERSIONED_PACKAGE_PATTERN = /^((?:@[^\s/:@]+\/)?[^\s/:@]+)@\S+$/;

/** Find `node_modules/<name>` in each start directory and its parents, up to the workspace root. */
export function findInstalledPackage(
  rootDir: string,
  startDirs: Array<string>,
  name: string,
): string | undefined {
  for (const startDir of startDirs) {
    let dir = startDir;
    while (isInside(rootDir, dir)) {
      const packageDir = path.join(dir, 'node_modules', name);
      if (fs.existsSync(path.join(packageDir, 'package.json'))) {
        return packageDir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }
  return undefined;
}

/**
 * True when the bin of a generator package is a TypeScript file under
 * node_modules, where Node.js does not strip types.
 */
function hasTypeScriptBin(dir: string, pkg: PackageManifest) {
  let binPath: string | undefined;
  try {
    binPath = resolveLocalBinPath(dir, pkg.name ?? path.basename(dir), pkg.bin);
  } catch {
    return false;
  }
  return isTypeScriptBinInNodeModules(binPath);
}

function isTypeScriptBinInNodeModules(binPath: string | undefined) {
  return binPath !== undefined && /\.[cm]?ts$/.test(binPath) && isInNodeModules(binPath);
}

function failTypeScriptBin(name: string): never {
  fail(`${name} has a TypeScript bin in node_modules`, [
    'Node.js does not strip types from files under node_modules, so it cannot run this bin.',
    'Publish the generator with a JavaScript bin, for example one built with vp pack.',
  ]);
}

/**
 * The Bingo generators among the dependencies of the target package.json and
 * the root package.json, with a bin that Node.js can run. Each one resolves
 * from the target first, so the list shows the copy that the target installs.
 */
export function installedGenerators(
  rootDir: string,
  targetDir: string = rootDir,
): Array<GeneratorChoice> {
  const names = new Set<string>();
  for (const dir of new Set([targetDir, rootDir])) {
    const pkg = readPackageManifest(dir);
    for (const name of [
      ...Object.keys(pkg?.dependencies ?? {}),
      ...Object.keys(pkg?.devDependencies ?? {}),
    ]) {
      names.add(name);
    }
  }
  const generators: Array<GeneratorChoice> = [];
  for (const name of names) {
    const dir = findInstalledPackage(rootDir, [targetDir], name);
    const pkg = dir ? readPackageManifest(dir) : undefined;
    if (dir && pkg && isBingoTemplate(pkg) && pkg.bin && !hasTypeScriptBin(dir, pkg)) {
      generators.push({ name, description: pkg.description, dir });
    }
  }
  return generators.toSorted((a, b) => a.name.localeCompare(b.name));
}

/**
 * Resolve an npm package name to an installed Bingo generator. Tries the name
 * as given, then its `create-` form, as `vp create <name>` does.
 */
export function resolveInstalledGenerator(
  rootDir: string,
  startDirs: Array<string>,
  name: string,
): ResolvedGenerator | { notGenerator: string } | undefined {
  if (!PACKAGE_NAME_PATTERN.test(name)) {
    return undefined;
  }
  let notGenerator: string | undefined;
  for (const candidate of new Set([name, expandCreateShorthand(name)])) {
    const dir = findInstalledPackage(rootDir, startDirs, candidate);
    const pkg = dir ? readPackageManifest(dir) : undefined;
    if (!dir || !pkg) {
      continue;
    }
    if (!isBingoTemplate(pkg)) {
      notGenerator ??= candidate;
      continue;
    }
    const resolved: ResolvedGenerator = {
      name: pkg.version ? `${candidate}@${pkg.version}` : candidate,
      specifier: `./${relativeLabel(rootDir, dir)}`,
      dir,
      installed: true,
    };
    if (hasTypeScriptBin(dir, pkg)) {
      resolved.typeScriptBin = true;
    }
    return resolved;
  }
  return notGenerator ? { notGenerator } : undefined;
}

function generatorNames(registered: Array<CreateTemplateEntry>, installed: Array<GeneratorChoice>) {
  const names = [...registered.map((entry) => entry.name), ...installed.map((pkg) => pkg.name)];
  return names.length > 0
    ? `Generators that support --transition: ${names.join(', ')}`
    : 'Found no Bingo generator in create.templates or in the dependencies of the target or root package.json.';
}

function isSamePath(a: string, b: string) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

/** True when the real path of a file is inside a node_modules directory. */
function isInNodeModules(file: string) {
  try {
    return fs.realpathSync(file).split(path.sep).includes('node_modules');
  } catch {
    return false;
  }
}

/**
 * The snapshots record the files of one git work tree. Return an error for a
 * target in another git repository, such as a submodule, a nested repository,
 * or a linked checkout, or for a target behind a symlink.
 */
export async function checkTargetRepository(
  gitRoot: string,
  targetDir: string,
): Promise<string | undefined> {
  const label = relativeLabel(gitRoot, targetDir);
  const [rootTop, targetTop] = await Promise.all(
    [gitRoot, targetDir].map((dir) => git(dir, ['rev-parse', '--show-toplevel'])),
  );
  if (
    rootTop.exitCode !== 0 ||
    targetTop.exitCode !== 0 ||
    !isSamePath(rootTop.stdout.trim(), targetTop.stdout.trim())
  ) {
    return `${label} is in another git repository`;
  }
  // A link inside the repository: git records the files at the real path.
  for (let dir = targetDir; dir !== gitRoot && isInside(gitRoot, dir); dir = path.dirname(dir)) {
    if (fs.lstatSync(dir).isSymbolicLink()) {
      return `${label} is behind the link ${relativeLabel(gitRoot, dir)}`;
    }
  }
  return undefined;
}

// Use the project's package manager to run the generator and install.
async function resolveWorkspaceInfo(
  workspace: WorkspaceInfoOptional,
  options: TransitionOptions,
): Promise<WorkspaceInfo> {
  const override = getPackageManagerOverride();
  const packageManagerName =
    (isPackageManager(override?.name) ? override.name : undefined) ??
    workspace.packageManager ??
    detectLauncherPackageManager() ??
    PackageManager.pnpm;
  const download = await downloadPackageManager(
    packageManagerName,
    override?.version ??
      (packageManagerName === workspace.packageManager
        ? workspace.packageManagerVersion
        : 'latest'),
    options.interactive,
    !options.verbose,
    workspace.rootDir,
    override?.expectedHash ?? undefined,
    workspace.packageManager === undefined,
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
    downloadPackageManager: download,
    packageManagerOverride,
  };
}

function findPackageRoot(startDir: string, stopDir: string) {
  let dir = startDir;
  while (isInside(stopDir, dir)) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return undefined;
}

function relativeLabel(rootDir: string, dir: string) {
  return toPosixPath(path.relative(rootDir, dir)) || '.';
}

/**
 * Pick the generator: a `create.templates` name, a workspace package, an
 * installed npm package, a path to a generator, or a prompt. An installed
 * package resolves from the target first.
 */
async function resolveGenerator(
  workspace: WorkspaceInfoOptional,
  options: TransitionOptions,
  cwd: string,
  targetDir: string,
): Promise<ResolvedGenerator> {
  let templates: Array<CreateTemplateEntry> = [];
  try {
    templates = (await getConfiguredCreate(workspace.rootDir, { throwOnReadError: true }))
      .templates;
  } catch (error) {
    if (error instanceof CreateConfigSchemaError) {
      fail(error.message);
    }
    fail(`Could not read create.templates from vite.config.ts (${errorMessage(error)})`);
  }
  const registered = templates.filter(
    (entry) => localBingoGeneratorDir(workspace, entry.template) !== undefined,
  );
  // Skip installed packages that a create.templates entry already names or points to.
  const registeredDirs = new Set(
    registered.map((entry) => localBingoGeneratorDir(workspace, entry.template)),
  );
  const installed = installedGenerators(workspace.rootDir, targetDir).filter(
    (pkg) => !templates.some((entry) => entry.name === pkg.name) && !registeredDirs.has(pkg.dir),
  );

  let name = options.templateName;
  if (!name) {
    const choices = [
      ...registered.map((entry) => ({
        value: entry.name,
        label: entry.name,
        hint: entry.description,
      })),
      ...installed.map((pkg) => ({ value: pkg.name, label: pkg.name, hint: pkg.description })),
    ];
    if (!options.interactive || choices.length === 0) {
      fail(
        choices.length === 0
          ? 'Found no generator for --transition'
          : 'A template name is required with --transition in non-interactive mode',
        [
          generatorNames(registered, installed),
          `You can also pass a path: ${accent('vp create ./tools/my-generator --transition')}`,
        ],
      );
    }
    const selected = await select({
      message: 'Which generator do you want to re-apply?',
      options: choices,
    });
    if (isCancel(selected)) {
      cancelAndExit();
    }
    name = selected;
  }

  // A path runs the generator in that directory, relative to the current directory.
  if (isRelativePath(name) || path.isAbsolute(name)) {
    const dir = path.resolve(cwd, name);
    if (!isInside(workspace.rootDir, dir)) {
      fail(`${name} is outside the workspace`, [
        `--transition runs generators inside ${workspace.rootDir}.`,
      ]);
    }
    const specifier = `./${relativeLabel(workspace.rootDir, dir)}`;
    if (!localBingoGeneratorDir(workspace, specifier)) {
      fail(`${name} is not a Bingo generator`, [GENERATOR_HINT]);
    }
    return { name, specifier, dir };
  }

  const entry = templates.find((template) => template.name === name);
  const specifier = entry?.template ?? name;
  if (specifier.startsWith('vite:') || getDegitSource(specifier) !== null) {
    unsupportedTemplate(name);
  }
  if (entry) {
    const dir = localBingoGeneratorDir(workspace, specifier);
    if (!dir) {
      unsupportedTemplate(name);
    }
    return { name, specifier, dir };
  }
  const workspaceDir = localBingoGeneratorDir(workspace, name);
  if (workspaceDir) {
    return { name, specifier: name, dir: workspaceDir };
  }
  if (workspace.packages.some((pkg) => pkg.name === name)) {
    fail(`${name} is not a Bingo generator`, [GENERATOR_HINT]);
  }

  if (parseOrgScopedSpec(name)) {
    fail(`--transition does not resolve org template ${name}`, [
      `Pass the npm package that the template runs, if it is installed: ${accent(
        'vp create @scope/generator --transition',
      )}`,
    ]);
  }
  const versioned = VERSIONED_PACKAGE_PATTERN.exec(name);
  if (versioned) {
    fail(`--transition runs the installed version of ${versioned[1]}`, [
      `Install that version with ${accent(`vp add -D ${name}`)}, then run ${accent(
        `vp create ${versioned[1]} --transition`,
      )}`,
    ]);
  }
  // Look in the node_modules of the target, then of the current directory.
  const resolved = resolveInstalledGenerator(workspace.rootDir, [targetDir, cwd], name);
  if (resolved && 'notGenerator' in resolved) {
    fail(`${resolved.notGenerator} is not a Bingo generator`, [GENERATOR_HINT]);
  }
  if (resolved?.typeScriptBin) {
    failTypeScriptBin(resolved.name);
  }
  if (resolved) {
    return resolved;
  }
  return fail(`Found no generator named ${name}`, [
    generatorNames(registered, installed),
    PACKAGE_NAME_PATTERN.test(name)
      ? `To run a generator from npm, install it first: ${accent(`vp add -D ${name}`)}`
      : `Register it in vite.config.ts, for example: ${accent(
          `create: { templates: [{ name: '${name}', template: './path/to/generator' }] }`,
        )}`,
    `Or pass its path: ${accent('vp create ./path/to/generator --transition')}`,
  ]);
}

/** Pick the project to update: `--directory`, the package around the current directory, or a prompt. */
async function resolveTarget(
  workspace: WorkspaceInfoOptional,
  options: TransitionOptions,
  cwd: string,
): Promise<string> {
  const rootDir = workspace.rootDir;
  // pnpm writes settings such as allowBuilds to pnpm-workspace.yaml in a
  // single-package project too. Only a file that lists packages makes a monorepo.
  const hasMembers = workspace.isMonorepo && workspace.workspacePatterns.length > 0;
  if (options.directory) {
    // Resolve like `cd`: the directory names an existing project, not a new package name.
    const targetDir = path.resolve(cwd, options.directory);
    if (!isInside(rootDir, targetDir)) {
      fail(`${options.directory} is outside the workspace`, [
        `--transition updates a project inside ${rootDir}.`,
      ]);
    }
    const label = relativeLabel(rootDir, targetDir);
    if (!fs.existsSync(targetDir)) {
      fail(`${label} does not exist`, [
        '--transition updates an existing project. To create one, run vp create without --transition.',
      ]);
    }
    if (!fs.existsSync(path.join(targetDir, 'package.json'))) {
      const packageRoot = findPackageRoot(path.dirname(targetDir), rootDir);
      const suggestRoot = packageRoot !== undefined && !(hasMembers && packageRoot === rootDir);
      fail(`${label} has no package.json`, [
        '--transition updates the package that contains package.json.',
        suggestRoot
          ? `To update the package that contains it, pass ${accent(
              `--directory ${relativeLabel(rootDir, packageRoot)}`,
            )} from the workspace root.`
          : 'Pass the package directory with --directory.',
      ]);
    }
    return targetDir;
  }

  const packageRoot = findPackageRoot(cwd, rootDir);
  if (!packageRoot) {
    fail('No package.json found in the current directory or its parents', [
      'Run it in the project directory, or pass --directory.',
    ]);
  }
  if (!hasMembers || packageRoot !== rootDir) {
    return packageRoot;
  }

  // At the root of a monorepo, ask instead of updating the root package.
  if (!options.interactive) {
    fail('Choose the package to update with --directory', [
      `For example: ${accent('vp create <template> --transition --directory packages/web')}`,
      `Pass ${accent('--directory .')} to update the workspace root package.`,
    ]);
  }
  const selected = await select({
    message: 'Which package do you want to update?',
    options: [
      ...workspace.packages.map((pkg) => ({
        value: path.join(rootDir, pkg.path),
        label: toPosixPath(pkg.path),
        hint: pkg.name,
      })),
      { value: rootDir, label: '.', hint: 'the workspace root package' },
    ],
  });
  if (isCancel(selected)) {
    cancelAndExit();
  }
  return selected;
}

/** Re-apply a Bingo generator to an existing project: `vp create <template> --transition`. */
export async function runTransition(options: TransitionOptions): Promise<void> {
  for (const arg of options.templateArgs) {
    const name = RESERVED_TEMPLATE_ARGS.find(
      (option) => arg === option || arg.startsWith(`${option}=`),
    );
    if (name === '--mode') {
      fail('--mode is reserved after -- with --transition', [
        'vp create passes --mode transition to the generator.',
      ]);
    }
    if (name === '--directory') {
      fail('--directory is reserved after -- with --transition', [
        `Choose the project before --: ${accent('vp create <template> --transition --directory <dir>')}`,
      ]);
    }
    if (name === '--remote') {
      fail('--remote is reserved after -- with --transition', [
        "Bingo's --remote amends HEAD and pushes it. --transition does not let a generator commit or push.",
      ]);
    }
  }

  const cwd = process.cwd();
  const workspace = await detectWorkspace(cwd);
  const rootDir = workspace.rootDir;

  const gitRoot = findGitRoot(rootDir);
  if (!gitRoot) {
    fail(`${path.basename(rootDir)} is not inside a git repository`, [
      '--transition overwrites files in place and uses git to review and restore them.',
    ]);
  }
  const dirty = await gitStatus(gitRoot);
  if (dirty.length > 0 && !options.allowDirty) {
    const shown = dirty.slice(0, 10).map((entry) => `${entry.code.trim()} ${entry.path}`);
    if (dirty.length > shown.length) {
      shown.push(`... and ${dirty.length - shown.length} more`);
    }
    fail('Cannot re-apply a template with uncommitted changes', [
      shown.join('\n'),
      `Commit or stash them, or pass ${accent('--allow-dirty')}.`,
    ]);
  }

  // Choose the target first: an installed generator resolves from it.
  const targetDir = await resolveTarget(workspace, options, cwd);
  const targetLabel = relativeLabel(rootDir, targetDir);
  const targetError = await checkTargetRepository(gitRoot, targetDir);
  if (targetError) {
    fail(targetError, [
      `--transition records and restores the files of the git repository at ${gitRoot}. It does not update a submodule, a nested repository, or a directory behind a link.`,
    ]);
  }
  const generator = await resolveGenerator(workspace, options, cwd, targetDir);
  if (isSamePath(targetDir, generator.dir)) {
    fail(`${targetLabel} is the generator package`, [
      '--transition updates a project that the generator created, not the generator itself.',
      `Choose that project with ${accent('vp create <template> --transition --directory <dir>')}`,
    ]);
  }
  // Bingo's CLI treats a project with the repository of the template as a
  // new copy of the template: it deletes every file except `.git`, ignored
  // files included, and amends HEAD. An installed generator usually names its
  // own repository in `about.repository`, so stop before it runs in that
  // repository. `BLOCK_GIT_STATUS_CONFIG` stops Bingo for every other generator.
  const targetRepository = repositoryId(readPackageManifest(targetDir)?.repository);
  if (generator.installed) {
    const repository = repositoryId(readPackageManifest(generator.dir)?.repository);
    if (repository && repository === targetRepository) {
      fail(`${targetLabel} is in the repository of ${generator.name}`, [
        `Both package.json files name the repository ${repository}. Bingo's CLI then deletes every file in ${targetLabel} except .git, ignored files included, and amends HEAD.`,
        '--transition re-applies an installed generator only to projects from other repositories.',
      ]);
    }
  }

  const workspaceInfo = await resolveWorkspaceInfo(workspace, options);
  let templateInfo;
  try {
    templateInfo = discoverTemplate(
      generator.specifier,
      options.templateArgs,
      workspaceInfo,
      options.interactive,
      undefined,
      true,
      true,
      'transition',
    );
  } catch (error) {
    fail(errorMessage(error));
  }
  if (templateInfo.type !== TemplateType.bingo) {
    unsupportedTemplate(generator.name);
  }
  if (isTypeScriptBinInNodeModules(templateInfo.args[0])) {
    failTypeScriptBin(generator.name);
  }

  const name = accent(generator.name);
  const source =
    generator.installed || generator.specifier === generator.name
      ? ''
      : ` (${generator.specifier})`;
  promptLog.step(`Re-applying ${name}${source} to ${accent(targetLabel)}`);
  promptLog.info(`Running: ${muted(`${templateInfo.command} ${templateInfo.args.join(' ')}`)}`);
  // `git restore` can change line endings, so record them for a restore.
  const lineEndings = await readLineEndings(gitRoot);
  const restoreIndex = await saveRealIndex(gitRoot);
  const snapshot = await snapshotRun(gitRoot);
  try {
    await applyGenerator({
      options,
      gitRoot,
      rootDir,
      targetDir,
      targetLabel,
      targetRepository,
      name,
      dirty: dirty.length > 0,
      lineEndings,
      restoreIndex,
      snapshot,
      templateInfo,
      workspaceInfo,
    });
  } finally {
    snapshot.dispose();
  }
}

interface ApplyGeneratorContext {
  options: TransitionOptions;
  gitRoot: string;
  rootDir: string;
  targetDir: string;
  targetLabel: string;
  targetRepository: string | undefined;
  /** The generator name to show. */
  name: string;
  /** True when the work tree had uncommitted changes before the run. */
  dirty: boolean;
  lineEndings: Map<string, LineEnding>;
  restoreIndex: () => void;
  snapshot: RunSnapshot;
  templateInfo: ReturnType<typeof discoverTemplate>;
  workspaceInfo: WorkspaceInfo;
}

/** Run the generator, then review, restore, or keep its changes. */
async function applyGenerator(context: ApplyGeneratorContext) {
  const { options, gitRoot, rootDir, targetDir, targetLabel, name, dirty, lineEndings } = context;
  const { snapshot, templateInfo, workspaceInfo } = context;
  const before = snapshot.before;
  const headBefore = await gitHead(gitRoot);
  const hooksDir = createPushBlockingHooksDir();
  let exitCode: number;
  try {
    ({ exitCode } = await runCommand({
      command: templateInfo.command,
      args: templateInfo.args,
      cwd: targetDir,
      envs: withGitConfig(
        withGitConfig(templateInfo.envs, 'core.hooksPath', hooksDir),
        ...BLOCK_GIT_STATUS_CONFIG,
      ),
    }));
  } finally {
    fs.rmSync(hooksDir, { recursive: true, force: true });
    // Files that the generator staged stay in the work tree, not in the index.
    context.restoreIndex();
  }

  const headAfter = await gitHead(gitRoot);
  if (headAfter !== headBefore) {
    fail(
      'The generator changed the git HEAD',
      [
        headBefore
          ? `HEAD was ${headBefore} before the run. Run ${accent(`git reset --soft ${headBefore}`)} to undo the commit.`
          : 'The repository had no commits before the run.',
      ],
      'Transition failed',
    );
  }

  let { after, changes } = await snapshot.compare();
  if (exitCode !== 0) {
    promptLog.error(`The generator exited with code ${exitCode}`);
    promptLog.info(
      `If the generator reports ${accent("Unknown option '--mode'")}, it predates --transition. Update it as described in ${GUIDE_URL}`,
    );
    if (changes.length === 0) {
      // Bingo's CLI stops before it changes a file when it cannot run git status.
      if (context.targetRepository) {
        promptLog.info(
          `If Bingo reports that it clears all files of a repository cloned from ${context.targetRepository}, the template names that repository in about.repository. --transition stopped Bingo before it deleted files. Re-apply such a template through Bingo's runTemplate API, as generators from vp create vite:generator do.`,
        );
      }
      cancelAndExit('Transition failed', 1);
    }
    // The generator stopped before it finished, so restore unless the user
    // keeps the files to inspect them.
    reportChanges(gitRoot, targetDir, targetLabel, changes);
    const choice = options.interactive
      ? await reviewChanges(gitRoot, before, after, changes, lineEndings, 'restore')
      : 'restore';
    if (choice === 'restore') {
      await restoreChanges(gitRoot, before, changes, lineEndings);
      log(`${styleText('magenta', '◇')} Restored the previous files in ${accent(targetLabel)}`);
    } else {
      log(`${styleText('blue', '→')} Undo: ${undoCommand(dirty, before, changes)}`);
    }
    cancelAndExit('Transition failed', 1);
  }

  // Format generated files like a new project, so an unchanged template
  // reports no changes on the next run.
  const formatPaths = changes.flatMap((change) => {
    const filePath = path.join(gitRoot, change.path);
    return change.status !== 'D' && isInside(rootDir, filePath) && fs.existsSync(filePath)
      ? [toPosixPath(path.relative(rootDir, filePath))]
      : [];
  });
  if (formatPaths.length > 0) {
    for (const paths of chunk(formatPaths, PATHS_PER_COMMAND)) {
      await runViteFmt(
        rootDir,
        options.interactive,
        ['--no-error-on-unmatched-pattern', ...paths],
        {
          silent: !options.verbose,
        },
      );
    }
    ({ after, changes } = await snapshot.compare());
  }

  if (changes.length === 0) {
    promptLog.step(`No changes: ${accent(targetLabel)} matches ${name}`);
    promptLog.info(
      'A transition re-applies the files that produce() returns. Files that only setup() returns stay as they are.',
    );
    return;
  }

  reportChanges(gitRoot, targetDir, targetLabel, changes);
  if (options.interactive) {
    const choice = await reviewChanges(gitRoot, before, after, changes, lineEndings, 'keep');
    if (choice === 'restore') {
      await restoreChanges(gitRoot, before, changes, lineEndings);
      log(`${styleText('magenta', '◇')} Restored the previous files in ${accent(targetLabel)}`);
      return;
    }
  }

  let installSummary: CommandRunSummary | undefined;
  if (changes.some((change) => path.basename(change.path) === 'package.json')) {
    installSummary = await runViteInstall(
      rootDir,
      options.interactive,
      process.env.CI ? ['--no-frozen-lockfile'] : undefined,
      {
        silent: !options.verbose,
        packageManager: workspaceInfo.packageManager,
        packageManagerOverride: workspaceInfo.packageManagerOverride,
      },
    );
    await handlePendingBuilds(options, workspaceInfo, rootDir, targetDir, installSummary);
  }

  log(`${styleText('magenta', '◇')} Re-applied ${name} to ${accent(targetLabel)}`);
  if (installSummary?.status === 'installed') {
    log(
      `${styleText('green', '✓')} Dependencies installed in ${formatDuration(installSummary.durationMs)}`,
    );
  } else if (installSummary?.status === 'failed') {
    // The changed package.json files stay, so a CI step after this one must
    // not run on top of a failed install.
    log(`${styleText('red', '✗')} Dependencies were not installed`);
    process.exitCode = 1;
  }
  log(`${styleText('blue', '→')} Review: ${accent('git status --short && git diff')}`);
  log(`${styleText('blue', '→')} Undo: ${undoCommand(dirty, before, changes)}`);
}

/**
 * After the install, report the build scripts of direct dependencies that the
 * package manager did not run, and approve them as `vp create` does for a new
 * project: with `--approve-builds`, or through a prompt.
 */
async function handlePendingBuilds(
  options: TransitionOptions,
  workspaceInfo: WorkspaceInfo,
  rootDir: string,
  targetDir: string,
  summary: CommandRunSummary | undefined,
) {
  if (summary?.status !== 'installed') {
    return;
  }
  const pendingBuilds = await detectGatedBuilds(
    rootDir,
    workspaceInfo.packageManager,
    summary.pendingBuilds,
  );
  const targets = resolveApproveBuildTargets(
    targetDir,
    pendingBuilds,
    workspaceInfo.packageManager,
  );
  const approved = await approveBuilds({
    cwd: rootDir,
    projectDir: targetDir,
    packageManager: workspaceInfo.packageManager,
    packageManagerVersion: workspaceInfo.downloadPackageManager.version,
    targets,
    interactive: options.interactive,
    autoApprove: options.approveBuilds,
    silent: !options.verbose,
  });
  // A failed build under non-interactive `--approve-builds` exits non-zero.
  if (!approved && !options.interactive && options.approveBuilds) {
    process.exitCode = 1;
  }
}

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os, { constants } from 'node:os';
import path from 'node:path';
import { styleText } from 'node:util';

import { isCancel, log as promptLog, select as rawSelect } from '@voidzero-dev/vite-plus-prompts';

import { getPackageManagerOverride } from '../../binding/index.js';
import { keepRepositoryHooks } from '../migration/migrator.ts';
import type { WorkspaceInfo, WorkspaceInfoOptional } from '../types/index.ts';
import { PackageManager } from '../types/index.ts';
import { isPackageManager } from '../types/package.ts';
import { approveInstallBuilds } from '../utils/approve-builds.ts';
import { cancelAndExit, select } from '../utils/cli-prompts.ts';
import { chunkPathsByArgLength, runCommand, runCommandSilently } from '../utils/command.ts';
import { errorMessage } from '../utils/error.ts';
import { findGitRoot } from '../utils/git.ts';
import { readJsonFile } from '../utils/json.ts';
import { splitPackageSpecifier } from '../utils/package.ts';
import { displayRelative, isSamePath } from '../utils/path.ts';
import type { CommandRunSummary } from '../utils/prompts.ts';
import { runViteFmt, runViteInstall } from '../utils/prompts.ts';
import { accent, log, muted } from '../utils/terminal.ts';
import { detectWorkspace, hasMemberPackages, isBingoTemplate } from '../utils/workspace.ts';
import {
  AmbiguousBinError,
  expandCreateShorthand,
  getDegitSource,
  localTemplateDir,
  localTemplateInfo,
  resolveLocalBinPath,
} from './discovery.ts';
import type { CreateTemplateEntry } from './org-manifest.ts';
import { CreateConfigSchemaError, isRelativePath, parseOrgScopedSpec } from './org-manifest.ts';
import { getConfiguredCreate } from './org-resolve.ts';
import { logInstallResult } from './summary.ts';
import type { TemplateInfo } from './templates/types.ts';
import { detectLauncherPackageManager, withDownloadedPackageManager } from './utils.ts';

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
}

/** One changed file, with a path relative to the git root. */
export interface TreeChange {
  /** `A` added, `M` modified, `D` deleted, or `T` type changed. */
  status: string;
  path: string;
  newlyIgnored?: boolean;
}

// Arguments that `vp create --transition` sets for the generator itself, and
// Bingo's `--remote`, which amends HEAD and pushes it.
const RESERVED_TEMPLATE_ARGS = new Map([
  ['--mode', 'vp create passes --mode transition to the generator.'],
  [
    '--directory',
    `Choose the project before --: ${accent('vp create <template> --transition --directory <dir>')}`,
  ],
  [
    '--remote',
    "Bingo's --remote amends HEAD and pushes it. --transition does not let a generator commit or push.",
  ],
]);
const GUIDE_URL = 'https://viteplus.dev/guide/create#re-apply-a-generator';
// The exit code of a child that SIGINT (Ctrl-C) stopped.
const INTERRUPTED_EXIT_CODE = 128 + constants.signals.SIGINT;
const GENERATOR_HINT =
  'A generator is a package that depends on bingo and has a bin entry, such as one from vp create vite:generator.';

function fail(message: string, details: Array<string> = [], closing = 'No files changed'): never {
  promptLog.error(message);
  for (const detail of details) {
    promptLog.info(detail);
  }
  cancelAndExit(closing, 1);
}

function isInside(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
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
    // `-z` prints the source path of a rename or copy as the next field. The
    // second column has the code if it is unstaged, such as after `git add -N`.
    if (/[RC]/.test(entry.code)) {
      index++;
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

interface GitFailureOptions {
  envs?: NodeJS.ProcessEnv;
  /**
   * The tree from before the generator ran. A failure after the run names the
   * command that puts the previous files back, instead of "No files changed".
   */
  before?: string;
}

/** Run git and return its output, or stop with `message` when git fails. */
async function gitOrFail(
  gitRoot: string,
  args: Array<string>,
  message: string,
  { envs, before }: GitFailureOptions = {},
) {
  const result = await git(gitRoot, args, envs);
  if (result.exitCode !== 0) {
    failGitCommand(message, result.stderr, before);
  }
  return result.stdout;
}

function failGitCommand(message: string, stderr: string, before?: string): never {
  if (before === undefined) {
    fail(message, [stderr]);
  }
  fail(
    message,
    [
      stderr,
      `The generator may have changed files. Put back the changed and deleted files with ${accent(
        `git restore --source=${before} --worktree -- :/`,
      )}`,
    ],
    'Transition failed',
  );
}

async function gitStatus(gitRoot: string) {
  return parseGitStatus(
    await gitOrFail(
      gitRoot,
      ['status', '--porcelain', '-z', '--untracked-files=all'],
      'Could not read the git status',
    ),
  );
}

async function gitHead(gitRoot: string) {
  const result = await git(gitRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  return result.exitCode === 0 ? result.stdout.trim() : undefined;
}

async function writeTree(gitRoot: string, envs: NodeJS.ProcessEnv, before?: string) {
  return (
    await gitOrFail(gitRoot, ['write-tree'], 'Could not record the files', { envs, before })
  ).trim();
}

/** A pathspec that matches one path from the root of the repository, without glob characters. */
function literalPathspec(file: string) {
  return `:(top,literal)${file}`;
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
  /**
   * Put the real index back as it was before the run, so that a file that
   * the generator stages with `git add` does not stay staged.
   */
  restoreIndex(): void;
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
  const ignoredDirectories = checkIgnoredPaths(
    gitRoot,
    directories.map((entry) => entry.slice(0, -1)),
  );
  return entries.filter(
    (entry) => !entry.endsWith('/') || ignoredDirectories.has(entry.slice(0, -1)),
  );
}

/** Copies of the ignore rules, which `checkIgnoredPaths` reads instead of the current ones. */
interface SavedIgnoreRules {
  /** A directory that holds only the `.gitignore` files. */
  workTree: string;
  /** Set when `core.excludesFile` is configured, also when that file does not exist. */
  excludesFile?: string;
}

/** Copy the ignore rules, with their uncommitted edits, before the generator can change them. */
async function saveIgnoreRules(
  gitRoot: string,
  tempDir: string,
  ignored: Array<string>,
  envs: NodeJS.ProcessEnv,
): Promise<SavedIgnoreRules> {
  const workTree = path.join(tempDir, 'ignore');
  fs.mkdirSync(workTree);
  const ignoreFiles = await gitOrFail(
    gitRoot,
    ['ls-files', '-z', '--', ':(glob)**/.gitignore'],
    'Could not record the files before the transition',
    { envs },
  );
  // An ignored .gitignore still controls the files beside it.
  for (const file of [...ignoreFiles.split('\0'), ...ignored]) {
    if (path.posix.basename(file) !== '.gitignore') {
      continue;
    }
    const source = path.join(gitRoot, file);
    if (fs.lstatSync(source, { throwIfNoEntry: false })?.isFile()) {
      const dest = path.join(workTree, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(source, dest);
    }
  }
  // Git resolves a relative core.excludesFile from the work tree, and the generator can edit the file.
  const configuredExcludes = (
    await git(gitRoot, ['config', '--type=path', '--get', 'core.excludesFile'])
  ).stdout.trim();
  if (!configuredExcludes) {
    return { workTree };
  }
  const excludesFile = path.join(tempDir, 'excludes-file');
  const source = path.resolve(gitRoot, configuredExcludes);
  // Git reads no rules from a missing file or /dev/null, and none from a missing copy.
  if (fs.statSync(source, { throwIfNoEntry: false })?.isFile()) {
    fs.copyFileSync(source, excludesFile);
  }
  return { workTree, excludesFile };
}

function checkIgnoredPaths(
  gitRoot: string,
  files: Array<string>,
  { before, rules }: { before?: string; rules?: SavedIgnoreRules } = {},
) {
  if (files.length === 0) {
    return new Set<string>();
  }
  const args = rules ? [`--work-tree=${rules.workTree}`] : [];
  if (rules?.excludesFile) {
    args.push('-c', `core.excludesFile=${rules.excludesFile}`);
  }
  const result = spawnSync('git', [...args, 'check-ignore', '--no-index', '--stdin', '-z'], {
    cwd: gitRoot,
    encoding: 'utf8',
    // A leading colon would otherwise be interpreted as pathspec magic.
    input: files.map((file) => `./${file}\0`).join(''),
    maxBuffer: 64 * 1024 * 1024,
  });
  // Exit code 1 means that no path is ignored.
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    failGitCommand(
      'Could not check which files are ignored',
      result.error ? errorMessage(result.error) : result.stderr.trim(),
      before,
    );
  }
  return new Set(
    result.stdout
      .split('\0')
      .filter(Boolean)
      .map((file) => file.slice(2)),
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
  const indexResult = await git(gitRoot, ['rev-parse', '--git-path', 'index']);
  const realIndex =
    indexResult.exitCode === 0 ? path.resolve(gitRoot, indexResult.stdout.trim()) : undefined;
  const savedIndex = realIndex && fs.existsSync(realIndex) ? fs.readFileSync(realIndex) : undefined;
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
    if (savedIndex) {
      fs.writeFileSync(envs.GIT_INDEX_FILE, savedIndex);
    }
    // `--directory` lists a fully ignored directory once, such as
    // `node_modules/`, with a trailing slash. It also lists an untracked
    // directory that holds only ignored files, and the files in it.
    const recordFailed = 'Could not record the files before the transition';
    // The listing reads the real index, and `git add` writes the temporary one.
    const [ignoredOutput] = await Promise.all([
      gitOrFail(
        gitRoot,
        ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
        recordFailed,
      ),
      gitOrFail(gitRoot, ['add', '--all', '--', ':/'], recordFailed, { envs }),
    ]);
    const ignored = dropUnignoredDirectories(gitRoot, ignoredOutput.split('\0').filter(Boolean));
    const isIgnoredBefore = (file: string) =>
      ignored.some((entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry));
    // Prune existing ignored directories such as node_modules before listing new files.
    const excludeFile = path.join(tempDir, 'exclude');
    fs.writeFileSync(
      excludeFile,
      ignored.map((entry) => `${exactIgnorePattern(entry)}\n`).join(''),
    );
    const preRunRules = await saveIgnoreRules(gitRoot, tempDir, ignored, envs);
    const newFilesFile = path.join(tempDir, 'new-files');
    const before = await writeTree(gitRoot, envs);
    const afterRun = { envs, before };
    return {
      before,
      async compare() {
        const compareFailed = 'Could not record the files after the generator ran';
        // Tracked files of the temporary index, which ignore rules do not affect.
        await gitOrFail(gitRoot, ['add', '--update', '--', ':/'], compareFailed, afterRun);
        const untracked = await gitOrFail(
          gitRoot,
          ['ls-files', '-z', '--others', `--exclude-from=${excludeFile}`],
          compareFailed,
          afterRun,
        );
        const candidates = untracked.split('\0').filter((file) => file && !isIgnoredBefore(file));
        // Never force-add ignored files. Their contents would remain in the object database.
        const ignoredNow = checkIgnoredPaths(gitRoot, candidates, { before });
        const stillIgnored = checkIgnoredPaths(gitRoot, [...ignoredNow], {
          before,
          rules: preRunRules,
        });
        const newFiles = candidates.filter((file) => !ignoredNow.has(file));
        if (newFiles.length > 0) {
          fs.writeFileSync(newFilesFile, newFiles.map(literalPathspec).join('\0'));
          await gitOrFail(
            gitRoot,
            ['add', `--pathspec-from-file=${newFilesFile}`, '--pathspec-file-nul'],
            compareFailed,
            afterRun,
          );
        }
        const after = await writeTree(gitRoot, envs, before);
        const changes = await treeChanges(gitRoot, before, after);
        for (const file of ignoredNow) {
          if (!stillIgnored.has(file)) {
            changes.push({ status: 'A', path: file, newlyIgnored: true });
          }
        }
        return { after, changes };
      },
      restoreIndex() {
        if (!realIndex) {
          return;
        }
        const current = fs.existsSync(realIndex) ? fs.readFileSync(realIndex) : undefined;
        if (savedIndex === undefined) {
          fs.rmSync(realIndex, { force: true });
        } else if (!current?.equals(savedIndex)) {
          const tempPath = `${realIndex}.vp-create-transition`;
          fs.writeFileSync(tempPath, savedIndex);
          fs.renameSync(tempPath, realIndex);
        }
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

async function treeChanges(gitRoot: string, before: string, after: string) {
  return parseTreeChanges(
    await gitOrFail(
      gitRoot,
      ['diff-tree', '-r', '-z', '--name-status', '--no-renames', before, after],
      'Could not compare the files with the previous files',
      { before },
    ),
  );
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
const BLOCK_GIT_STATUS_CONFIG = { 'status.showUntrackedFiles': 'vp-create-transition' };

/** Add git config entries through `GIT_CONFIG_COUNT`, which applies to every git command a child runs. */
export function withGitConfig(
  envs: NodeJS.ProcessEnv,
  config: Record<string, string>,
): NodeJS.ProcessEnv {
  const result = { ...envs };
  let count = Number.parseInt(envs.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  for (const [key, value] of Object.entries(config)) {
    result[`GIT_CONFIG_KEY_${count}`] = key;
    result[`GIT_CONFIG_VALUE_${count}`] = value;
    count++;
  }
  result.GIT_CONFIG_COUNT = String(count);
  return result;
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
    // An added path is a file or a link, never a directory. unlink removes a
    // link without its target; `fs.rmSync` in Node.js 24.11 throws EISDIR
    // for a link to a directory.
    if (fs.lstatSync(filePath, { throwIfNoEntry: false })?.isDirectory() === false) {
      fs.unlinkSync(filePath);
    }
    // Remove directories that only held generated files.
    let dir = path.dirname(filePath);
    while (dir !== gitRoot && isInside(gitRoot, dir) && fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir);
      dir = path.dirname(dir);
    }
  }
  const existed = changes.flatMap((change) => (change.status === 'A' ? [] : [change.path]));
  for (const pathspecs of chunkPathsByArgLength(existed.map(literalPathspec))) {
    await gitOrFail(
      gitRoot,
      ['restore', `--source=${before}`, '--worktree', '--', ...pathspecs],
      'Could not restore the previous files',
      { before },
    );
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

/**
 * Show the diff through the pager from the git configuration. Ctrl-C in the
 * pager stops git, and the review prompt returns.
 */
async function showDiff(gitRoot: string, before: string, after: string) {
  await runCommand({
    command: 'git',
    args: ['diff', '--color=always', before, after],
    cwd: gitRoot,
    envs: process.env,
    outliveSignals: true,
  });
}

function formatChanges(changes: Array<TreeChange>) {
  return changes
    .map(
      ({ status, path, newlyIgnored }) =>
        `${status} ${path}${newlyIgnored ? ' (ignored, not shown in diff)' : ''}`,
    )
    .join('\n');
}

/** The `git diff-tree --name-status --no-renames` statuses between two trees. */
const CHANGE_KINDS = { A: 'added', M: 'modified', D: 'deleted', T: 'type changed' };

/** The heading of the list of changed files, with the count of each kind of change. */
export function changesHeading(changes: Array<TreeChange>) {
  const heading = `${changes.length} ${changes.length === 1 ? 'file' : 'files'} changed`;
  if (changes.length < 2) {
    return heading;
  }
  const counts = Object.entries(CHANGE_KINDS).flatMap(([status, kind]) => {
    const count = changes.filter((change) => change.status === status).length;
    return count > 0 ? [`${count} ${kind}`] : [];
  });
  return `${heading} (${counts.join(', ')})`;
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
  promptLog.step(`${changesHeading(changes)}\n${formatChanges(changes)}`);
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
    // A cancel here restores the previous files before it exits.
    const choice = await rawSelect({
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
    const stash = accent('git stash --include-untracked');
    return changes.some((change) => change.newlyIgnored)
      ? `${stash}, then delete the newly ignored files`
      : stash;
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

function isBingoPackageDir(dir: string) {
  const pkg = readPackageManifest(dir);
  return pkg !== undefined && isBingoTemplate(pkg);
}

/** The directory of a local package that depends on `bingo`, for a `create.templates` specifier. */
function localBingoGeneratorDir(workspace: WorkspaceInfoOptional, specifier: string) {
  const relativeDir = localTemplateDir(workspace, specifier);
  const dir = relativeDir === undefined ? undefined : path.join(workspace.rootDir, relativeDir);
  return dir !== undefined && isBingoPackageDir(dir) ? dir : undefined;
}

interface PackageManifest {
  name?: string;
  version?: string;
  description?: string;
  repository?: unknown;
  bin?: Record<string, string> | string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export function readPackageManifest(dir: string): PackageManifest | undefined {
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
  dir: string;
}

interface ResolvedGenerator {
  /** The name to show, with the version of an installed package. */
  name: string;
  /** A `create.templates` value: a workspace package name or a root-relative path. */
  specifier: string;
  /** The package directory of the generator. */
  dir: string;
  installed?: boolean;
}

// An npm package name without a version, such as `create-foo` or `@scope/foo`.
const PACKAGE_NAME_PATTERN = /^(?:@[^\s/:@]+\/)?[^\s/:@]+$/;

/** The first directory from `startDir` up to `stopDir` that holds `file`. */
function findUp(startDir: string, stopDir: string, file: string) {
  for (let dir = startDir; isInside(stopDir, dir); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, file))) {
      return dir;
    }
    if (path.dirname(dir) === dir) {
      break;
    }
  }
  return undefined;
}

/** Find `node_modules/<name>` in each start directory and its parents, up to the workspace root. */
export function findInstalledPackage(
  rootDir: string,
  startDirs: Array<string>,
  name: string,
): string | undefined {
  const packageFile = path.join('node_modules', name, 'package.json');
  for (const startDir of startDirs) {
    const dir = findUp(startDir, rootDir, packageFile);
    if (dir !== undefined) {
      return path.join(dir, 'node_modules', name);
    }
  }
  return undefined;
}

/** The path of the bin that runs a generator package. */
function generatorBinPath(dir: string, pkg: PackageManifest | undefined) {
  return resolveLocalBinPath(dir, pkg?.name ?? path.basename(dir), pkg?.bin);
}

/**
 * True when a bin is a TypeScript file under node_modules, where Node.js does
 * not strip types.
 */
function isTypeScriptBinInNodeModules(binPath: string | undefined) {
  return binPath !== undefined && /\.[cm]?ts$/.test(binPath) && isInNodeModules(binPath);
}

function hasTypeScriptBin(dir: string, pkg: PackageManifest) {
  try {
    return isTypeScriptBinInNodeModules(generatorBinPath(dir, pkg));
  } catch {
    return false;
  }
}

/** Stop before the run when Node.js cannot run the bin of the generator, or the bin is ambiguous. */
function checkGeneratorBin(generator: ResolvedGenerator) {
  let binPath: string | undefined;
  try {
    binPath = generatorBinPath(generator.dir, readPackageManifest(generator.dir));
  } catch (error) {
    // The user of an installed generator cannot edit its package.json.
    if (generator.installed && error instanceof AmbiguousBinError) {
      fail(`Cannot choose a bin of ${generator.name}`, [
        `The package has several bin entries (${error.binNames.join(', ')}), and none has the package name, so vp create cannot tell which one runs the generator.`,
        'Update the dependency to a version that supports --transition, or ask the package maintainer to add a bin with the package name.',
      ]);
    }
    fail(errorMessage(error));
  }
  if (isTypeScriptBinInNodeModules(binPath)) {
    fail(`${generator.name} has a TypeScript bin in node_modules`, [
      'Node.js does not strip types from files under node_modules, so it cannot run this bin.',
      'Publish the generator with a JavaScript bin, for example one built with vp pack.',
    ]);
  }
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
    return {
      name: pkg.version ? `${candidate}@${pkg.version}` : candidate,
      specifier: `./${relativeLabel(rootDir, dir)}`,
      dir,
      installed: true,
    };
  }
  return notGenerator ? { notGenerator } : undefined;
}

function generatorNames(registered: Array<CreateTemplateEntry>, installed: Array<GeneratorChoice>) {
  const names = [...registered.map((entry) => entry.name), ...installed.map((pkg) => pkg.name)];
  return names.length > 0
    ? `Generators that support --transition: ${names.join(', ')}`
    : 'Found no Bingo generator in create.templates or in the dependencies of the target or root package.json.';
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
function resolveWorkspaceInfo(workspace: WorkspaceInfoOptional, options: TransitionOptions) {
  const override = getPackageManagerOverride();
  const chosen =
    (isPackageManager(override?.name) ? override.name : undefined) ??
    workspace.packageManager ??
    detectLauncherPackageManager();
  return withDownloadedPackageManager(workspace, chosen ?? PackageManager.pnpm, override, {
    interactive: options.interactive,
    silent: !options.verbose,
    // Only Vite+'s own default may become npm when pnpm is unavailable.
    fallbackToNpm: chosen === undefined,
  });
}

function findPackageRoot(startDir: string, stopDir: string) {
  return findUp(startDir, stopDir, 'package.json');
}

function relativeLabel(rootDir: string, dir: string) {
  return displayRelative(dir, rootDir) || '.';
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
  const registeredDirs = new Map<CreateTemplateEntry, string>();
  for (const entry of templates) {
    const dir = localBingoGeneratorDir(workspace, entry.template);
    if (dir !== undefined) {
      registeredDirs.set(entry, dir);
    }
  }
  const registered = [...registeredDirs.keys()];
  // Skip installed packages that a create.templates entry already names or
  // points to. Only the picker and the error messages list them.
  const dirs = new Set(registeredDirs.values());
  const installedChoices = () =>
    installedGenerators(workspace.rootDir, targetDir).filter(
      (pkg) => !templates.some((entry) => entry.name === pkg.name) && !dirs.has(pkg.dir),
    );

  let name = options.templateName;
  if (!name) {
    const installed = installedChoices();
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
    name = await select({
      message: 'Which generator do you want to re-apply?',
      options: choices,
    });
  }

  // A path runs the generator in that directory, relative to the current directory.
  if (isRelativePath(name) || path.isAbsolute(name)) {
    const dir = path.resolve(cwd, name);
    if (!isInside(workspace.rootDir, dir)) {
      fail(`${name} is outside the workspace`, [
        `--transition runs generators inside ${workspace.rootDir}.`,
      ]);
    }
    if (!isBingoPackageDir(dir)) {
      fail(`${name} is not a Bingo generator`, [GENERATOR_HINT]);
    }
    return { name, specifier: `./${relativeLabel(workspace.rootDir, dir)}`, dir };
  }

  const entry = templates.find((template) => template.name === name);
  const specifier = entry?.template ?? name;
  if (specifier.startsWith('vite:') || getDegitSource(specifier) !== null) {
    unsupportedTemplate(name);
  }
  if (entry) {
    const dir = registeredDirs.get(entry);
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
  const versioned = splitPackageSpecifier(name);
  if (versioned.version && PACKAGE_NAME_PATTERN.test(versioned.name)) {
    fail(`--transition runs the installed version of ${versioned.name}`, [
      `Install that version with ${accent(`vp add -D ${name}`)}, then run ${accent(
        `vp create ${versioned.name} --transition`,
      )}`,
    ]);
  }
  // Look in the node_modules of the target, then of the current directory.
  const resolved = resolveInstalledGenerator(workspace.rootDir, [targetDir, cwd], name);
  if (resolved && 'notGenerator' in resolved) {
    fail(`${resolved.notGenerator} is not a Bingo generator`, [GENERATOR_HINT]);
  }
  if (resolved) {
    return resolved;
  }
  return fail(`Found no generator named ${name}`, [
    generatorNames(registered, installedChoices()),
    PACKAGE_NAME_PATTERN.test(name)
      ? `To run a generator from npm, install it first: ${accent(`vp add -D ${name}`)}`
      : `Register it in vite.config.ts, for example: ${accent(
          `create: { templates: [{ name: '${name}', template: './path/to/generator' }] }`,
        )}`,
    `Or pass its path: ${accent('vp create ./path/to/generator --transition')}`,
  ]);
}

/** The choices of the package picker at the root of a monorepo. */
export function targetChoices(workspace: Pick<WorkspaceInfoOptional, 'rootDir' | 'packages'>) {
  const rootDir = workspace.rootDir;
  return [
    // A workspace that lists `.` also returns the root among its packages.
    ...workspace.packages
      .filter((pkg) => path.resolve(rootDir, pkg.path) !== path.resolve(rootDir))
      .map((pkg) => ({
        value: path.join(rootDir, pkg.path),
        label: pkg.path,
        hint: pkg.name,
      })),
    { value: rootDir, label: '.', hint: 'the workspace root package' },
  ];
}

/** Pick the project to update: `--directory`, the package around the current directory, or a prompt. */
async function resolveTarget(
  workspace: WorkspaceInfoOptional,
  options: TransitionOptions,
  cwd: string,
): Promise<string> {
  const rootDir = workspace.rootDir;
  const hasMembers = hasMemberPackages(workspace);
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
  return await select({
    message: 'Which package do you want to update?',
    options: targetChoices(workspace),
  });
}

/** Re-apply a Bingo generator to an existing project: `vp create <template> --transition`. */
export async function runTransition(options: TransitionOptions): Promise<void> {
  for (const arg of options.templateArgs) {
    const name = arg.split('=', 1)[0];
    const detail = RESERVED_TEMPLATE_ARGS.get(name);
    if (detail) {
      fail(`${name} is reserved after -- with --transition`, [detail]);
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
  checkGeneratorBin(generator);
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
  let templateInfo: TemplateInfo;
  try {
    templateInfo = localTemplateInfo(
      generator.specifier,
      generator.dir,
      options.templateArgs,
      workspaceInfo,
      options.interactive,
      'transition',
    );
  } catch (error) {
    fail(errorMessage(error));
  }

  const name = accent(generator.name);
  const source =
    generator.installed || generator.specifier === generator.name
      ? ''
      : ` (${generator.specifier})`;
  promptLog.step(`Re-applying ${name}${source} to ${accent(targetLabel)}`);
  promptLog.info(`Running: ${muted(`${templateInfo.command} ${templateInfo.args.join(' ')}`)}`);
  // `git restore` can change line endings, so record them for a restore.
  const [lineEndings, snapshot] = await Promise.all([
    readLineEndings(gitRoot),
    snapshotRun(gitRoot),
  ]);
  try {
    await applyGenerator({
      options,
      gitRoot,
      targetDir,
      targetLabel,
      targetRepository,
      name,
      dirty: dirty.length > 0,
      lineEndings,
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
  targetDir: string;
  targetLabel: string;
  targetRepository: string | undefined;
  /** The generator name to show. */
  name: string;
  /** True when the work tree had uncommitted changes before the run. */
  dirty: boolean;
  lineEndings: Map<string, LineEnding>;
  snapshot: RunSnapshot;
  templateInfo: TemplateInfo;
  workspaceInfo: WorkspaceInfo;
}

/** Run the generator, then review, restore, or keep its changes. */
async function applyGenerator(context: ApplyGeneratorContext) {
  const { options, gitRoot, targetDir, targetLabel, name, dirty, lineEndings } = context;
  const { snapshot, templateInfo, workspaceInfo } = context;
  const { rootDir } = workspaceInfo;
  const before = snapshot.before;
  const headBefore = await gitHead(gitRoot);
  const userScripts = readPackageManifest(targetDir)?.scripts;
  const hooksDir = createPushBlockingHooksDir();
  let exitCode: number;
  try {
    ({ exitCode } = await runCommand({
      command: templateInfo.command,
      args: templateInfo.args,
      cwd: targetDir,
      envs: withGitConfig(templateInfo.envs, {
        'core.hooksPath': hooksDir,
        ...BLOCK_GIT_STATUS_CONFIG,
      }),
      // Ctrl-C stops the generator, and the restore below still runs.
      outliveSignals: true,
    }));
  } finally {
    fs.rmSync(hooksDir, { recursive: true, force: true });
    // Files that the generator staged stay in the work tree, not in the index.
    snapshot.restoreIndex();
  }

  const headMoved = (await gitHead(gitRoot)) !== headBefore;
  let comparison = await snapshot.compare();
  // List the changes, then keep or restore them. Returns true when they stay.
  const reviewOrRestore = async (
    { after, changes }: { after: string; changes: Array<TreeChange> },
    initialValue: 'keep' | 'restore',
  ) => {
    reportChanges(gitRoot, targetDir, targetLabel, changes);
    const choice = options.interactive
      ? await reviewChanges(gitRoot, before, after, changes, lineEndings, initialValue)
      : initialValue;
    if (choice === 'restore') {
      await restoreChanges(gitRoot, before, changes, lineEndings);
      log(`${styleText('magenta', '◇')} Restored the previous files in ${accent(targetLabel)}`);
    }
    return choice === 'keep';
  };
  if (headMoved) {
    // A generator can still commit with plumbing commands such as
    // `git update-ref`. Its files stay restorable like those of a failed run.
    promptLog.error('The generator changed the git HEAD');
    promptLog.info(
      headBefore
        ? `Run ${accent(`git reset --soft ${headBefore}`)} to move HEAD back to the commit before the run.`
        : 'The repository had no commits before the run.',
    );
  } else if (exitCode === INTERRUPTED_EXIT_CODE) {
    promptLog.error('The generator was interrupted');
  } else if (exitCode !== 0) {
    promptLog.error(`The generator exited with code ${exitCode}`);
    promptLog.info(
      `If the generator reports ${accent("Unknown option '--mode'")}, it predates --transition. Update it as described in ${GUIDE_URL}`,
    );
    // Bingo's CLI stops before it changes a file when it cannot run git status.
    if (comparison.changes.length === 0 && context.targetRepository) {
      promptLog.info(
        `If Bingo reports that it clears all files of a repository cloned from ${context.targetRepository}, the template names that repository in about.repository. --transition stopped Bingo before it deleted files. Re-apply such a template through Bingo's runTemplate API, as generators from vp create vite:generator do.`,
      );
    }
  }
  if (headMoved || exitCode !== 0) {
    if (comparison.changes.length === 0) {
      cancelAndExit('Transition failed', 1);
    }
    // The generator stopped before it finished, so restore unless the user
    // keeps the files to inspect them.
    if (await reviewOrRestore(comparison, 'restore')) {
      // After HEAD moved, `git stash` would compare the files with the new
      // commit, not with the files before the run.
      log(
        `${styleText('blue', '→')} Undo: ${undoCommand(dirty || headMoved, before, comparison.changes)}`,
      );
    }
    cancelAndExit('Transition failed', 1);
  }

  // Change and format generated files like a new project, so an unchanged
  // template reports no changes on the next run.
  if (readPackageManifest(targetDir)) {
    keepRepositoryHooks(targetDir, { userScripts });
  }
  const formatPaths = comparison.changes.flatMap((change) => {
    const filePath = path.join(gitRoot, change.path);
    return !change.newlyIgnored &&
      change.status !== 'D' &&
      isInside(rootDir, filePath) &&
      fs.existsSync(filePath)
      ? [displayRelative(filePath, rootDir)]
      : [];
  });
  if (formatPaths.length > 0) {
    for (const paths of chunkPathsByArgLength(formatPaths)) {
      await runViteFmt(
        rootDir,
        options.interactive,
        ['--no-error-on-unmatched-pattern', ...paths],
        {
          silent: !options.verbose,
        },
      );
    }
    comparison = await snapshot.compare();
  }

  const { changes } = comparison;
  if (changes.length === 0) {
    promptLog.step(`No changes: ${accent(targetLabel)} matches ${name}`);
    promptLog.info(
      'A transition re-applies the files that produce() returns. Files that only setup() returns stay as they are.',
    );
    return;
  }

  if (!(await reviewOrRestore(comparison, 'keep'))) {
    return;
  }

  let installSummary: CommandRunSummary | undefined;
  if (
    changes.some((change) => !change.newlyIgnored && path.basename(change.path) === 'package.json')
  ) {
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
    // Approve the build scripts that the install skipped, as for a new project.
    await approveInstallBuilds({
      summary: installSummary,
      cwd: rootDir,
      projectDir: targetDir,
      packageManager: workspaceInfo.packageManager,
      packageManagerVersion: workspaceInfo.downloadPackageManager.version,
      interactive: options.interactive,
      autoApprove: options.approveBuilds,
      silent: !options.verbose,
    });
  }

  log(`${styleText('magenta', '◇')} Re-applied ${name} to ${accent(targetLabel)}`);
  logInstallResult(installSummary);
  log(`${styleText('blue', '→')} Review: ${accent('git status --short && git diff')}`);
  log(`${styleText('blue', '→')} Undo: ${undoCommand(dirty, before, changes)}`);
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { styleText } from 'node:util';

import { isCancel, log as promptLog, select } from '@voidzero-dev/vite-plus-prompts';

import { getPackageManagerOverride } from '../../binding/index.js';
import type { WorkspaceInfo } from '../types/index.ts';
import { PackageManager } from '../types/index.ts';
import { isPackageManager } from '../types/package.ts';
import { runCommand, runCommandSilently } from '../utils/command.ts';
import { errorMessage } from '../utils/error.ts';
import { findGitRoot } from '../utils/git.ts';
import type { CommandRunSummary } from '../utils/prompts.ts';
import {
  cancelAndExit,
  downloadPackageManager,
  runViteFmt,
  runViteInstall,
} from '../utils/prompts.ts';
import { accent, formatDuration, log, muted } from '../utils/terminal.ts';
import { detectWorkspace } from '../utils/workspace.ts';
import { discoverTemplate, getDegitSource } from './discovery.ts';
import type { CreateTemplateEntry } from './org-manifest.ts';
import { CreateConfigSchemaError } from './org-manifest.ts';
import { getConfiguredCreate } from './org-resolve.ts';
import { TemplateType } from './templates/types.ts';
import { detectLauncherPackageManager, formatTargetDir } from './utils.ts';

export interface TransitionOptions {
  templateName?: string;
  templateArgs: Array<string>;
  directory?: string;
  interactive: boolean;
  allowDirty: boolean;
  verbose: boolean;
}

/** One entry of `git status --porcelain -z`, with paths relative to the git root. */
export interface GitStatusEntry {
  code: string;
  path: string;
  /** The source path of a rename or copy. */
  originalPath?: string;
}

// Arguments that `vp create --transition` sets for the generator itself.
const RESERVED_TEMPLATE_ARGS = ['--mode', '--directory'];
// Keep each git invocation under the Windows command-line length limit.
const PATHS_PER_GIT_COMMAND = 100;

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

/** Entries in `after` that `before` does not contain, so earlier uncommitted changes stay out. */
export function newStatusEntries(
  before: Array<GitStatusEntry>,
  after: Array<GitStatusEntry>,
): Array<GitStatusEntry> {
  const seen = new Set(before.map((entry) => `${entry.code} ${entry.path}`));
  return after.filter((entry) => !seen.has(`${entry.code} ${entry.path}`));
}

function statusLabel(entry: GitStatusEntry) {
  if (entry.code === '??') {
    return 'A';
  }
  return entry.code.trim()[0] ?? 'M';
}

async function git(gitRoot: string, args: Array<string>) {
  let result;
  try {
    result = await runCommandSilently({ command: 'git', args, cwd: gitRoot, envs: process.env });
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

async function restoreChanges(gitRoot: string, changes: Array<GitStatusEntry>) {
  const tracked = changes.flatMap((entry) =>
    entry.code === '??' ? [] : [entry.path, ...(entry.originalPath ? [entry.originalPath] : [])],
  );
  for (const paths of chunk(tracked, PATHS_PER_GIT_COMMAND)) {
    const result = await git(gitRoot, [
      'restore',
      '--source=HEAD',
      '--staged',
      '--worktree',
      '--',
      ...paths,
    ]);
    if (result.exitCode !== 0) {
      fail('Could not restore the previous files', [result.stderr]);
    }
  }
  for (const entry of changes) {
    if (entry.code !== '??') {
      continue;
    }
    const filePath = path.join(gitRoot, entry.path);
    fs.rmSync(filePath, { force: true });
    // Remove directories that only held generated files.
    let dir = path.dirname(filePath);
    while (dir !== gitRoot && dir.startsWith(gitRoot) && fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir);
      dir = path.dirname(dir);
    }
  }
}

async function showDiff(gitRoot: string, changes: Array<GitStatusEntry>) {
  const tracked = changes.flatMap((entry) => (entry.code === '??' ? [] : [entry.path]));
  for (const paths of chunk(tracked, PATHS_PER_GIT_COMMAND)) {
    await runCommand({
      command: 'git',
      args: ['--no-pager', 'diff', '--color=always', 'HEAD', '--', ...paths],
      cwd: gitRoot,
      envs: process.env,
    });
  }
  const untracked = changes.filter((entry) => entry.code === '??');
  if (untracked.length > 0) {
    promptLog.info(`New files:\n${untracked.map((entry) => `  ${entry.path}`).join('\n')}`);
  }
}

function formatChanges(changes: Array<GitStatusEntry>) {
  return changes.map((entry) => `${statusLabel(entry)} ${entry.path}`).join('\n');
}

function unsupportedTemplate(name: string): never {
  fail(`Template "${name}" does not support --transition`, [
    '--transition re-applies a Bingo generator registered in create.templates.',
    `To move an existing project onto Vite+, run ${accent('vp migrate')}.`,
  ]);
}

function registeredNames(templates: Array<CreateTemplateEntry>) {
  return templates.length > 0
    ? `Registered templates: ${templates.map((entry) => entry.name).join(', ')}`
    : 'No templates are registered in create.templates in vite.config.ts.';
}

// Use the project's package manager to run the generator and install.
async function resolveWorkspaceInfo(
  workspace: Awaited<ReturnType<typeof detectWorkspace>>,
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
  while (dir.startsWith(stopDir)) {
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
  }

  const cwd = process.cwd();
  const workspace = await detectWorkspace(cwd);
  const rootDir = workspace.rootDir;
  let targetDir = cwd;
  if (options.directory) {
    const formatted = formatTargetDir(options.directory);
    if (formatted.error) {
      fail('The --directory option is invalid', [formatted.error]);
    }
    targetDir = path.resolve(rootDir, formatted.directory);
  }
  const targetLabel = toPosixPath(path.relative(rootDir, targetDir)) || path.basename(targetDir);

  if (!fs.existsSync(path.join(targetDir, 'package.json'))) {
    const packageRoot = findPackageRoot(targetDir, rootDir);
    fail(`${targetLabel} has no package.json`, [
      '--transition updates an existing project.',
      packageRoot
        ? `To update the package that contains it, run with ${accent(
            `--directory ${toPosixPath(path.relative(rootDir, packageRoot)) || '.'}`,
          )}.`
        : 'Run it in the project directory, or pass --directory.',
    ]);
  }

  const gitRoot = findGitRoot(targetDir);
  if (!gitRoot) {
    fail(`${targetLabel} is not inside a git repository`, [
      '--transition overwrites files in place and uses git to review and restore them.',
    ]);
  }
  const before = await gitStatus(gitRoot);
  if (before.length > 0 && !options.allowDirty) {
    const shown = before.slice(0, 10).map((entry) => `${entry.code.trim()} ${entry.path}`);
    if (before.length > shown.length) {
      shown.push(`... and ${before.length - shown.length} more`);
    }
    fail('Cannot re-apply a template with uncommitted changes', [
      shown.join('\n'),
      `Commit or stash them, or pass ${accent('--allow-dirty')}.`,
    ]);
  }

  let templates: Array<CreateTemplateEntry> = [];
  try {
    templates = (await getConfiguredCreate(rootDir, { throwOnReadError: true })).templates;
  } catch (error) {
    if (error instanceof CreateConfigSchemaError) {
      fail(error.message);
    }
    fail(`Could not read create.templates from vite.config.ts (${errorMessage(error)})`);
  }

  let templateName = options.templateName;
  if (!templateName) {
    if (!options.interactive || templates.length === 0) {
      fail(
        options.interactive
          ? 'No templates are registered in create.templates'
          : 'A template name is required with --transition in non-interactive mode',
        [registeredNames(templates)],
      );
    }
    const selected = await select({
      message: 'Which generator do you want to re-apply?',
      options: templates.map((entry) => ({
        value: entry.name,
        label: entry.name,
        hint: entry.description,
      })),
    });
    if (isCancel(selected)) {
      cancelAndExit();
    }
    templateName = selected;
  }

  const entry = templates.find((template) => template.name === templateName);
  const specifier = entry?.template ?? templateName;
  if (specifier.startsWith('vite:') || getDegitSource(specifier) !== null) {
    unsupportedTemplate(templateName);
  }
  if (!entry) {
    fail(`Template "${templateName}" is not registered in create.templates`, [
      registeredNames(templates),
      '--transition runs local Bingo generators, for example:',
      `  create: { templates: [{ name: '${templateName}', description: '...', template: './tools/${templateName}' }] }`,
    ]);
  }

  const workspaceInfo = await resolveWorkspaceInfo(workspace, options);
  let templateInfo;
  try {
    templateInfo = discoverTemplate(
      specifier,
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
    unsupportedTemplate(templateName);
  }

  promptLog.step(`Re-applying ${accent(templateName)} (${specifier}) to ${accent(targetLabel)}`);
  promptLog.info(`Running: ${muted(`${templateInfo.command} ${templateInfo.args.join(' ')}`)}`);
  const headBefore = await gitHead(gitRoot);
  const hooksDir = createPushBlockingHooksDir();
  let exitCode: number;
  try {
    ({ exitCode } = await runCommand({
      command: templateInfo.command,
      args: templateInfo.args,
      cwd: targetDir,
      envs: withGitConfig(templateInfo.envs, 'core.hooksPath', hooksDir),
    }));
  } finally {
    fs.rmSync(hooksDir, { recursive: true, force: true });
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

  let changes = newStatusEntries(before, await gitStatus(gitRoot));
  const canRestore = before.length === 0;
  const restoreCommand = 'git restore --source=HEAD --staged --worktree :/ && git clean -fd :/';
  if (exitCode !== 0) {
    fail(
      `The generator exited with code ${exitCode}`,
      [
        ...(changes.length > 0 ? [`Changed files:\n${formatChanges(changes)}`] : []),
        ...(changes.length > 0 && canRestore
          ? [`Restore the previous files with ${accent(restoreCommand)}`]
          : []),
      ],
      'Transition failed',
    );
  }

  // Format generated files like a new project, so an unchanged template
  // reports no changes on the next run.
  const formatPaths = changes.flatMap((change) => {
    const relative = path.relative(rootDir, path.join(gitRoot, change.path));
    const isFormattable =
      !change.code.includes('D') &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative) &&
      fs.existsSync(path.join(rootDir, relative));
    return isFormattable ? [toPosixPath(relative)] : [];
  });
  if (formatPaths.length > 0) {
    await runViteFmt(
      rootDir,
      options.interactive,
      ['--no-error-on-unmatched-pattern', ...formatPaths],
      { silent: !options.verbose },
    );
    changes = newStatusEntries(before, await gitStatus(gitRoot));
  }

  if (changes.length === 0) {
    log(
      `${styleText('magenta', '◇')} ${accent(targetLabel)} is up to date with ${accent(templateName)}`,
    );
    return;
  }

  promptLog.step(
    `${changes.length} ${changes.length === 1 ? 'file' : 'files'} changed\n${formatChanges(changes)}`,
  );

  if (options.interactive) {
    while (true) {
      const choice = await select({
        message: 'Keep these changes?',
        options: [
          { value: 'keep', label: 'Yes' },
          { value: 'diff', label: 'Show the diff' },
          ...(canRestore ? [{ value: 'restore', label: 'No, restore the previous files' }] : []),
        ],
      });
      if (isCancel(choice)) {
        cancelAndExit(
          canRestore
            ? `Kept the changes without installing. Restore them with: ${restoreCommand}`
            : 'Kept the changes without installing',
        );
      }
      if (choice === 'diff') {
        await showDiff(gitRoot, changes);
        continue;
      }
      if (choice === 'restore') {
        await restoreChanges(gitRoot, changes);
        log(`${styleText('magenta', '◇')} Restored the previous files in ${accent(targetLabel)}`);
        return;
      }
      break;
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
        packageManagerVersion: workspaceInfo.packageManagerVersion,
        packageManagerOverride: workspaceInfo.packageManagerOverride,
      },
    );
  }

  log(`${styleText('magenta', '◇')} Re-applied ${accent(templateName)} to ${accent(targetLabel)}`);
  if (installSummary?.status === 'installed') {
    log(
      `${styleText('green', '✓')} Dependencies installed in ${formatDuration(installSummary.durationMs)}`,
    );
  }
  log(`${styleText('blue', '→')} Review: ${accent('git diff')}`);
  if (canRestore) {
    log(`${styleText('blue', '→')} Undo: ${accent(restoreCommand)}`);
  }
}

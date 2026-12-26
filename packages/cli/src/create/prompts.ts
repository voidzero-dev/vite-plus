import fs from 'node:fs';
import path from 'node:path';

import { log } from '@voidzero-dev/vite-plus-prompts';
import validateNpmPackageName from 'validate-npm-package-name';

import { cancelAndExit, select, text } from '../utils/cli-prompts.ts';
import { accent } from '../utils/terminal.ts';
import { getRandomProjectName } from './random-name.ts';
import { findExistingProjectMarker, hasOnlyIgnorableEntries } from './staging.ts';
import { getProjectDirFromPackageName } from './utils.ts';

export async function promptPackageNameAndTargetDir(
  defaultPackageName: string,
  { interactive, allowCurrentDir }: { interactive: boolean; allowCurrentDir: boolean },
): Promise<{ packageName: string; targetDir: string }> {
  function isCurrentDir(value: string): boolean {
    return allowCurrentDir && value.trim() === '.';
  }

  let packageName = defaultPackageName;
  if (interactive) {
    packageName = await text({
      message: allowCurrentDir
        ? 'Package name (or "." for the current directory):'
        : 'Package name:',
      placeholder: defaultPackageName,
      defaultValue: defaultPackageName,
      validate(value) {
        if (!value || isCurrentDir(value)) {
          return undefined;
        }
        const result = validateNpmPackageName(value);
        if (result.validForNewPackages) {
          return undefined;
        }
        return result.errors?.[0] ?? result.warnings?.[0] ?? 'Invalid package name';
      },
    });
    if (isCurrentDir(packageName)) {
      // As with --directory ., the caller derives the package name from cwd.
      return { packageName: '', targetDir: '.' };
    }
  } else {
    log.info(`Using default package name: ${accent(packageName)}`);
  }

  return { packageName, targetDir: getProjectDirFromPackageName(packageName) };
}

export async function promptTargetDir(
  defaultTargetDir: string,
  interactive?: boolean,
  options?: { cwd?: string },
) {
  let targetDir: string;

  if (interactive) {
    const selected = await text({
      message: 'Target directory:',
      placeholder: defaultTargetDir,
      defaultValue: defaultTargetDir,
      validate: (value) => validateTargetDir(value ?? defaultTargetDir, options?.cwd).error,
    });
    targetDir = validateTargetDir(selected ?? defaultTargetDir, options?.cwd).directory;
  } else {
    targetDir = validateTargetDir(defaultTargetDir, options?.cwd).directory;
    log.info(`Using default target directory: ${accent(targetDir)}`);
  }

  return targetDir;
}

export function suggestAvailableTargetDir(defaultTargetDir: string, cwd: string) {
  let suggestedTargetDir = defaultTargetDir;
  let attempt = 1;

  while (!isTargetDirAvailable(path.join(cwd, suggestedTargetDir))) {
    suggestedTargetDir = getRandomProjectName({ fallbackName: `${defaultTargetDir}-${attempt}` });
    attempt++;
  }

  return suggestedTargetDir;
}

/**
 * Select the new project from existing packages that the template replaced. Without a prompt,
 * select none: the template can also replace a sibling package, which must not be migrated.
 */
export async function selectReplacedPackage(
  replacedDirs: Array<string>,
  interactive?: boolean,
): Promise<string | undefined> {
  if (!interactive) {
    log.warn(
      `Skipped the Vite+ setup because the template created no new package and replaced ${replacedDirs.map((dir) => accent(dir)).join(', ')}.\n` +
        `To set up a replaced package, pass its directory as the first template argument or use ${accent('--interactive')}.`,
    );
    return undefined;
  }
  const selected = await select({
    message: 'The template replaced existing packages. Which one is the new project?',
    options: [
      ...replacedDirs.map((dir) => ({ label: dir, value: dir })),
      { label: 'None of them', value: '', hint: 'Skip the Vite+ setup' },
    ],
    testId: 'replaced-package',
  });
  return selected || undefined;
}

interface CheckProjectDirOptions {
  /**
   * Whether the template can be scaffolded around existing files: Vite+
   * scaffolds it elsewhere and copies it in without replacing a file.
   */
  canKeepExisting?: boolean;
  /** `--keep-existing`: keep the existing files without asking. */
  keepExisting?: boolean;
}

function describeExistingTarget(projectDirFullPath: string, stats: fs.BigIntStats) {
  if (stats.isSymbolicLink()) {
    let linkedPath: string;
    try {
      linkedPath = fs.realpathSync(projectDirFullPath);
    } catch {
      // Dangling links can still be removed, even when their destination cannot be resolved.
      linkedPath = path.resolve(
        path.dirname(projectDirFullPath),
        fs.readlinkSync(projectDirFullPath),
      );
    }
    return {
      description: `Target path "${projectDirFullPath}" is a symbolic link to "${linkedPath}"`,
      removeLabel: 'Remove symbolic link and continue',
    };
  }
  if (stats.isDirectory()) {
    return {
      description: `Target directory "${projectDirFullPath}" is not empty`,
      removeLabel: 'Remove existing files and continue',
    };
  }
  return {
    description: `Target path "${projectDirFullPath}" already exists`,
    removeLabel: 'Remove existing path and continue',
  };
}

function stripTrailingPathSeparators(targetPath: string) {
  const root = path.parse(targetPath).root;
  let end = targetPath.length;
  while (end > root.length && targetPath[end - 1] === path.sep) {
    end--;
  }
  return targetPath.slice(0, end);
}

/**
 * Make sure the project directory can be scaffolded into.
 *
 * Returns `true` when the directory has files that the scaffold must keep.
 */
export async function checkProjectDirExists(
  projectDirFullPath: string,
  interactive?: boolean,
  options?: CheckProjectDirOptions,
): Promise<boolean> {
  const targetPath = stripTrailingPathSeparators(projectDirFullPath);
  const stats = lstatTargetEntry(targetPath);
  if (!stats || (stats.isDirectory() && isEmpty(targetPath))) {
    return false;
  }
  const canKeepExisting = options?.canKeepExisting === true && stats.isDirectory();
  const projectMarker = canKeepExisting ? findExistingProjectMarker(targetPath) : undefined;
  const offerKeep = canKeepExisting && projectMarker === undefined;
  if (projectMarker) {
    log.info(
      `Target directory "${targetPath}" already has ${projectMarker}. Run ${accent('vp migrate')} there to add Vite+ to an existing project`,
    );
    if (options?.keepExisting) {
      cancelAndExit(`The --keep-existing option cannot scaffold into an existing project`, 1);
    }
  }
  // Operating system metadata such as `.DS_Store` never collides with a template.
  if (offerKeep && (options?.keepExisting || hasOnlyIgnorableEntries(fs.readdirSync(targetPath)))) {
    return true;
  }
  const { description, removeLabel } = describeExistingTarget(targetPath, stats);
  if (!interactive) {
    log.info(
      offerKeep
        ? 'Pass --keep-existing to scaffold without replacing existing files, or use --directory to specify a different location'
        : 'Use --directory to specify a different location or remove the directory first',
    );
    cancelAndExit(description, 1);
  }

  // Handle an existing target that cannot be reused as-is.
  const overwrite = await select({
    message: `${description}. Please choose how to proceed:`,
    options: [
      {
        label: 'Cancel operation',
        value: 'no',
      },
      ...(offerKeep
        ? [
            {
              label: 'Keep existing files and continue',
              value: 'keep',
            },
          ]
        : []),
      {
        label: removeLabel,
        value: 'yes',
      },
    ],
  });

  switch (overwrite) {
    case 'yes':
      clearTargetPath(targetPath, stats);
      break;
    case 'keep':
      return true;
    case 'no':
      cancelAndExit();
  }
  return false;
}

function isEmpty(path: string) {
  const files = fs.readdirSync(path);
  return files.length === 0 || (files.length === 1 && files[0] === '.git');
}

/**
 * Read the stats that identify a target entry. NTFS file IDs are 64-bit, and
 * two different IDs above 2^53 can become the same `ino` number.
 */
function lstatTargetEntry(targetPath: string) {
  return fs.lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
}

function isSameTargetEntry(expected: fs.BigIntStats, actual: fs.BigIntStats) {
  return (
    expected.dev === actual.dev &&
    expected.ino === actual.ino &&
    expected.isDirectory() === actual.isDirectory() &&
    expected.isSymbolicLink() === actual.isSymbolicLink()
  );
}

function getUnchangedTargetStats(
  targetPath: string,
  expected: fs.BigIntStats,
  cleanupStarted = false,
) {
  const stats = lstatTargetEntry(targetPath);
  if (!stats) {
    return undefined;
  }
  if (!isSameTargetEntry(expected, stats)) {
    throw new Error(
      cleanupStarted
        ? `Target path "${targetPath}" changed during cleanup. Cleanup was stopped. Please inspect the target and retry the command.`
        : `Target path "${targetPath}" changed while waiting for confirmation. No files were removed. Please retry the command.`,
    );
  }
  return stats;
}

function clearTargetPath(targetPath: string, expectedStats: fs.BigIntStats) {
  const strippedTargetPath = stripTrailingPathSeparators(targetPath);
  const stats = getUnchangedTargetStats(strippedTargetPath, expectedStats);
  if (!stats) {
    return;
  }
  if (!stats.isDirectory()) {
    // rmSync can follow directory symlinks or leave dangling links on Node.js 24.11/macOS.
    fs.unlinkSync(strippedTargetPath);
    return;
  }
  const files = fs.readdirSync(strippedTargetPath);
  for (const file of files) {
    if (file === '.git') {
      continue;
    }
    if (!getUnchangedTargetStats(strippedTargetPath, expectedStats, true)) {
      return;
    }
    fs.rmSync(path.resolve(strippedTargetPath, file), { recursive: true, force: true });
  }
}

export function isTargetDirAvailable(projectDirFullPath: string) {
  const targetPath = stripTrailingPathSeparators(projectDirFullPath);
  const stats = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  return !stats || (stats.isDirectory() && isEmpty(targetPath));
}

function validateTargetDir(input?: string, cwd?: string) {
  const value = input?.trim() ?? '';
  if (!value) {
    return { directory: '', error: 'Target directory is required' };
  }

  const targetDir = path.normalize(value);
  if (!targetDir || targetDir === '.') {
    return { directory: '', error: 'Target directory is required' };
  }
  if (path.isAbsolute(targetDir)) {
    return { directory: '', error: 'Absolute path is not allowed' };
  }
  if (targetDir.split(/[\\/]/).includes('..')) {
    return { directory: '', error: 'Relative path contains ".." which is not allowed' };
  }
  if (cwd && !isTargetDirAvailable(path.join(cwd, targetDir))) {
    return { directory: '', error: `Target directory "${targetDir}" already exists` };
  }
  return { directory: targetDir };
}

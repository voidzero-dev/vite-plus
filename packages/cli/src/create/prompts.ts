import fs from 'node:fs';
import path from 'node:path';

import { isCancel, log, select, text } from '@voidzero-dev/vite-plus-prompts';
import validateNpmPackageName from 'validate-npm-package-name';

import { cancelAndExit } from '../utils/prompts.ts';
import { accent } from '../utils/terminal.ts';
import { getRandomProjectName } from './random-name.ts';
import { findExistingProjectMarker, hasOnlyIgnorableEntries } from './staging.ts';
import { getProjectDirFromPackageName } from './utils.ts';

const CURRENT_DIR = '.';

export interface PackageNameAndTargetDir {
  useCurrentDir: false;
  packageName: string;
  targetDir: string;
}

/** The user entered "." to scaffold into the current directory, as with `--directory .`. */
export interface CurrentDirSelection {
  useCurrentDir: true;
}

export async function promptPackageNameAndTargetDir(
  defaultPackageName: string,
  interactive?: boolean,
  allowCurrentDir?: false,
): Promise<PackageNameAndTargetDir>;
export async function promptPackageNameAndTargetDir(
  defaultPackageName: string,
  interactive: boolean | undefined,
  allowCurrentDir: boolean,
): Promise<PackageNameAndTargetDir | CurrentDirSelection>;
export async function promptPackageNameAndTargetDir(
  defaultPackageName: string,
  interactive?: boolean,
  allowCurrentDir = false,
): Promise<PackageNameAndTargetDir | CurrentDirSelection> {
  let packageName: string;
  let targetDir: string;

  if (interactive) {
    const selected = await text({
      message: allowCurrentDir
        ? 'Package name (or "." for the current directory):'
        : 'Package name:',
      placeholder: defaultPackageName,
      defaultValue: defaultPackageName,
      validate: (value) => {
        if (value === null || value === undefined || value.length === 0) {
          return undefined;
        }
        if (allowCurrentDir && value.trim() === CURRENT_DIR) {
          return undefined;
        }
        const result = value ? validateNpmPackageName(value) : null;
        if (result?.validForNewPackages) {
          return undefined;
        }
        return result?.errors?.[0] ?? result?.warnings?.[0] ?? 'Invalid package name';
      },
    });
    if (isCancel(selected)) {
      cancelAndExit();
    }
    if (allowCurrentDir && selected.trim() === CURRENT_DIR) {
      return { useCurrentDir: true };
    }
    packageName = selected;
    targetDir = getProjectDirFromPackageName(packageName);
  } else {
    // --no-interactive: use default
    packageName = defaultPackageName;
    targetDir = getProjectDirFromPackageName(packageName);
    log.info(`Using default package name: ${accent(packageName)}`);
  }

  return { useCurrentDir: false, packageName, targetDir };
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
    if (isCancel(selected)) {
      cancelAndExit();
    }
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

interface CheckProjectDirOptions {
  /**
   * Whether the template can be scaffolded around existing files: Vite+
   * scaffolds it elsewhere and copies it in without replacing a file.
   */
  canKeepExisting?: boolean;
  /** `--keep-existing`: keep the existing files without asking. */
  keepExisting?: boolean;
}

function describeExistingTarget(projectDirFullPath: string, stats: fs.Stats) {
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
  const stats = fs.lstatSync(targetPath, { throwIfNoEntry: false });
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

  if (isCancel(overwrite)) {
    cancelAndExit();
  }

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

function isSameTargetEntry(expected: fs.Stats, actual: fs.Stats) {
  return (
    expected.dev === actual.dev &&
    expected.ino === actual.ino &&
    expected.isDirectory() === actual.isDirectory() &&
    expected.isSymbolicLink() === actual.isSymbolicLink()
  );
}

function getUnchangedTargetStats(targetPath: string, expected: fs.Stats, cleanupStarted = false) {
  const stats = fs.lstatSync(targetPath, { throwIfNoEntry: false });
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

function clearTargetPath(targetPath: string, expectedStats: fs.Stats) {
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

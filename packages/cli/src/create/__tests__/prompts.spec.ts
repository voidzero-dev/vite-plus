import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';

import type { cancelAndExit, select, text } from '../../utils/cli-prompts.ts';

const { mockLogInfo, mockLogWarn, mockSelect, mockText } = vi.hoisted(() => ({
  mockLogInfo: vi.fn<(message: string) => void>(),
  mockLogWarn: vi.fn<(message: string) => void>(),
  mockSelect: vi.fn<typeof select<string>>(),
  mockText: vi.fn<typeof text>(),
}));

vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  log: { info: mockLogInfo, warn: mockLogWarn },
}));

vi.mock('../../utils/cli-prompts.ts', () => ({
  select: mockSelect,
  text: mockText,
  cancelAndExit: vi.fn<typeof cancelAndExit>(() => {
    throw new Error('Operation cancelled');
  }),
}));

vi.mock('../../utils/terminal.ts', () => ({
  accent: (value: string) => value,
}));

const {
  checkProjectDirExists,
  isTargetDirAvailable,
  promptPackageNameAndTargetDir,
  promptTargetDir,
  selectReplacedPackage,
  suggestAvailableTargetDir,
} = await import('../prompts.ts');

const tempDirs: Array<string> = [];

beforeEach(() => {
  mockLogInfo.mockReset();
  mockLogWarn.mockReset();
  mockSelect.mockReset();
  mockText.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-plus-create-'));
  tempDirs.push(dir);
  return dir;
}

describe('package name prompt', () => {
  it('offers "." to use the current directory outside a monorepo', async () => {
    mockText.mockResolvedValue('.');

    await expect(
      promptPackageNameAndTargetDir('my-app', { interactive: true, allowCurrentDir: true }),
    ).resolves.toEqual({ packageName: '', targetDir: '.' });
    const { message, validate } = mockText.mock.calls[0][0];
    expect(message).toContain('"."');
    assert(typeof validate === 'function');
    expect(validate('.')).toBeUndefined();
  });

  it('requires a package name inside a monorepo and uses the unscoped directory', async () => {
    mockText.mockResolvedValue('@scope/my-app');

    await expect(
      promptPackageNameAndTargetDir('suggestion', { interactive: true, allowCurrentDir: false }),
    ).resolves.toEqual({ packageName: '@scope/my-app', targetDir: 'my-app' });
    const { message, validate } = mockText.mock.calls[0][0];
    expect(message).toBe('Package name:');
    assert(typeof validate === 'function');
    expect(validate('.')).toBeTypeOf('string');
  });

  it.each([true, false])(
    'accepts the suggested name on Enter and rejects invalid names (allowCurrentDir: %s)',
    async (allowCurrentDir) => {
      mockText.mockImplementation(({ defaultValue }) => Promise.resolve(defaultValue ?? ''));

      await expect(
        promptPackageNameAndTargetDir('suggestion', { interactive: true, allowCurrentDir }),
      ).resolves.toEqual({ packageName: 'suggestion', targetDir: 'suggestion' });
      const { validate } = mockText.mock.calls[0][0];
      assert(typeof validate === 'function');
      expect(validate('')).toBeUndefined();
      expect(validate('..')).toBeTypeOf('string');
      expect(validate('Invalid Name')).toBeTypeOf('string');
    },
  );

  it('uses the default subdirectory without prompting in non-interactive mode', async () => {
    await expect(
      promptPackageNameAndTargetDir('my-app', { interactive: false, allowCurrentDir: true }),
    ).resolves.toEqual({ packageName: 'my-app', targetDir: 'my-app' });
    expect(mockText).not.toHaveBeenCalled();
  });
});

describe('target directory helpers', () => {
  it('reports missing directories as available', () => {
    const cwd = makeTempDir();
    expect(isTargetDirAvailable(path.join(cwd, 'new-project'))).toBe(true);
  });

  it('reports empty directories as available', () => {
    const cwd = makeTempDir();
    const targetDir = path.join(cwd, 'empty-project');
    fs.mkdirSync(targetDir);

    expect(isTargetDirAvailable(targetDir)).toBe(true);
  });

  it('reports non-empty directories as unavailable', () => {
    const cwd = makeTempDir();
    const targetDir = path.join(cwd, 'existing-project');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'package.json'), '{}');

    expect(isTargetDirAvailable(targetDir)).toBe(false);
  });

  it('reports a symlink to an empty directory as unavailable', () => {
    const cwd = makeTempDir();
    const linkedDir = makeTempDir();
    const targetDir = path.join(cwd, 'new-project');
    fs.symlinkSync(linkedDir, targetDir, process.platform === 'win32' ? 'junction' : 'dir');

    expect(isTargetDirAvailable(targetDir)).toBe(false);
  });

  it('rejects ".." path segments but accepts directory names that contain two dots', async () => {
    const cwd = makeTempDir();
    mockText.mockResolvedValue('my..lib');

    await expect(promptTargetDir('my-project', true, { cwd })).resolves.toBe('my..lib');

    const { validate } = mockText.mock.calls[0][0];
    assert(typeof validate === 'function');
    const parentError = 'Relative path contains ".." which is not allowed';
    expect(validate('my..lib')).toBeUndefined();
    expect(validate('foo/my..lib')).toBeUndefined();
    expect(validate('..')).toBe(parentError);
    expect(validate('../my-project')).toBe(parentError);
    expect(validate('foo/../../my-project')).toBe(parentError);
  });

  it('suggests a different target directory when the default already exists', () => {
    const cwd = makeTempDir();
    fs.mkdirSync(path.join(cwd, 'fate-template'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'fate-template', 'package.json'), '{}');

    const suggested = suggestAvailableTargetDir('fate-template', cwd);
    expect(fs.existsSync(path.join(cwd, suggested))).toBe(false);
  });

  it('clears a regular target directory while preserving its .git directory', async () => {
    const cwd = makeTempDir();
    const targetDir = path.join(cwd, 'existing-project');
    fs.mkdirSync(path.join(targetDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(targetDir, 'src'));
    fs.writeFileSync(path.join(targetDir, '.git', 'config'), 'keep');
    fs.writeFileSync(path.join(targetDir, 'src', 'main.ts'), 'remove');
    fs.writeFileSync(path.join(targetDir, 'package.json'), '{}');
    mockSelect.mockResolvedValue('yes');

    await checkProjectDirExists(targetDir, true);

    expect(fs.readdirSync(targetDir)).toEqual(['.git']);
    expect(fs.readFileSync(path.join(targetDir, '.git', 'config'), 'utf8')).toBe('keep');
  });

  it('removes a target symlink without deleting files in the linked directory', async () => {
    const cwd = makeTempDir();
    const linkedDir = makeTempDir();
    const targetDir = path.join(cwd, 'new-project');
    const sentinel = path.join(linkedDir, 'keep.txt');
    fs.writeFileSync(sentinel, 'keep');
    fs.symlinkSync(linkedDir, targetDir, process.platform === 'win32' ? 'junction' : 'dir');
    mockSelect.mockResolvedValue('yes');

    await checkProjectDirExists(targetDir, true);

    expect(fs.existsSync(sentinel)).toBe(true);
    expect(fs.lstatSync(targetDir, { throwIfNoEntry: false })).toBeUndefined();
    expect(mockSelect).toHaveBeenCalledWith({
      message: `Target path "${targetDir}" is a symbolic link to "${fs.realpathSync(linkedDir)}". Please choose how to proceed:`,
      options: [
        { label: 'Cancel operation', value: 'no' },
        { label: 'Remove symbolic link and continue', value: 'yes' },
      ],
    });
  });

  it('removes a target symlink with a trailing separator without deleting linked files', async () => {
    const cwd = makeTempDir();
    const linkedDir = makeTempDir();
    const targetDir = path.join(cwd, 'new-project');
    const targetDirWithSeparator = `${targetDir}${path.sep}`;
    const sentinel = path.join(linkedDir, 'keep.txt');
    fs.writeFileSync(sentinel, 'keep');
    fs.symlinkSync(linkedDir, targetDir, process.platform === 'win32' ? 'junction' : 'dir');
    mockSelect.mockResolvedValue('yes');

    expect(isTargetDirAvailable(targetDirWithSeparator)).toBe(false);

    await checkProjectDirExists(targetDirWithSeparator, true);

    expect(fs.existsSync(sentinel)).toBe(true);
    expect(fs.lstatSync(targetDir, { throwIfNoEntry: false })).toBeUndefined();
    expect(mockSelect).toHaveBeenCalledWith({
      message: `Target path "${targetDir}" is a symbolic link to "${fs.realpathSync(linkedDir)}". Please choose how to proceed:`,
      options: [
        { label: 'Cancel operation', value: 'no' },
        { label: 'Remove symbolic link and continue', value: 'yes' },
      ],
    });
  });

  it('recognizes and removes a dangling target symlink', async () => {
    const cwd = makeTempDir();
    const targetDir = path.join(cwd, 'new-project');
    const linkedDir = path.join(cwd, 'missing-directory');
    fs.symlinkSync(linkedDir, targetDir, process.platform === 'win32' ? 'junction' : 'dir');
    mockSelect.mockResolvedValue('yes');

    expect(isTargetDirAvailable(targetDir)).toBe(false);

    await checkProjectDirExists(targetDir, true);

    expect(fs.lstatSync(targetDir, { throwIfNoEntry: false })).toBeUndefined();
    expect(mockSelect).toHaveBeenCalledWith({
      message: `Target path "${targetDir}" is a symbolic link to "${linkedDir}". Please choose how to proceed:`,
      options: [
        { label: 'Cancel operation', value: 'no' },
        { label: 'Remove symbolic link and continue', value: 'yes' },
      ],
    });
  });

  it('shows the final destination of a chain of symbolic links', async () => {
    const cwd = makeTempDir();
    const linkedDir = makeTempDir();
    const intermediateLink = path.join(cwd, 'intermediate');
    const targetDir = path.join(cwd, 'new-project');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.writeFileSync(path.join(linkedDir, 'keep.txt'), 'keep');
    fs.symlinkSync(linkedDir, intermediateLink, linkType);
    fs.symlinkSync(intermediateLink, targetDir, linkType);
    mockSelect.mockResolvedValue('yes');

    await checkProjectDirExists(targetDir, true);

    expect(mockSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        message: `Target path "${targetDir}" is a symbolic link to "${fs.realpathSync(linkedDir)}". Please choose how to proceed:`,
      }),
    );
    expect(fs.lstatSync(targetDir, { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.lstatSync(intermediateLink).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(linkedDir, 'keep.txt'), 'utf8')).toBe('keep');
  });

  // Windows junctions require absolute targets; relative directory symlinks need extra privileges.
  it.skipIf(process.platform === 'win32').each([false, true])(
    'resolves a relative symlink destination from its parent (dangling: %s)',
    async (dangling) => {
      const cwd = makeTempDir();
      const linkedDir = path.join(cwd, 'linked-directory');
      const targetDir = path.join(cwd, 'projects', 'new-project');
      fs.mkdirSync(path.dirname(targetDir));
      if (!dangling) {
        fs.mkdirSync(linkedDir);
        fs.writeFileSync(path.join(linkedDir, 'keep.txt'), 'keep');
      }
      fs.symlinkSync('../linked-directory', targetDir, 'dir');
      mockSelect.mockResolvedValue('yes');

      await checkProjectDirExists(targetDir, true);

      const destination = dangling ? linkedDir : fs.realpathSync(linkedDir);
      expect(mockSelect).toHaveBeenCalledWith(
        expect.objectContaining({
          message: `Target path "${targetDir}" is a symbolic link to "${destination}". Please choose how to proceed:`,
        }),
      );
      expect(fs.lstatSync(targetDir, { throwIfNoEntry: false })).toBeUndefined();
      const kept = path.join(linkedDir, 'keep.txt');
      expect(fs.existsSync(kept) ? fs.readFileSync(kept, 'utf8') : undefined).toBe(
        dangling ? undefined : 'keep',
      );
    },
  );

  it('recognizes and removes an existing file at the target path', async () => {
    const cwd = makeTempDir();
    const targetPath = path.join(cwd, 'new-project');
    fs.writeFileSync(targetPath, 'remove');
    mockSelect.mockResolvedValue('yes');

    expect(isTargetDirAvailable(targetPath)).toBe(false);

    await checkProjectDirExists(targetPath, true);

    expect(fs.existsSync(targetPath)).toBe(false);
    expect(mockSelect).toHaveBeenCalledWith({
      message: `Target path "${targetPath}" already exists. Please choose how to proceed:`,
      options: [
        { label: 'Cancel operation', value: 'no' },
        { label: 'Remove existing path and continue', value: 'yes' },
      ],
    });
  });

  it('does not clear a directory that replaces a target symlink during confirmation', async () => {
    const cwd = makeTempDir();
    const linkedDir = makeTempDir();
    const targetPath = path.join(cwd, 'new-project');
    const replacementPath = path.join(cwd, 'replacement-project');
    const linkedSentinel = path.join(linkedDir, 'keep.txt');
    const replacementSentinel = path.join(targetPath, 'keep.txt');
    fs.writeFileSync(linkedSentinel, 'keep linked');
    fs.mkdirSync(replacementPath);
    fs.writeFileSync(path.join(replacementPath, 'keep.txt'), 'keep replacement');
    fs.symlinkSync(linkedDir, targetPath, process.platform === 'win32' ? 'junction' : 'dir');
    mockSelect.mockImplementation(() => {
      fs.unlinkSync(targetPath);
      fs.renameSync(replacementPath, targetPath);
      return Promise.resolve('yes');
    });

    await expect(checkProjectDirExists(targetPath, true)).rejects.toThrow(
      `Target path "${targetPath}" changed while waiting for confirmation. No files were removed. Please retry the command.`,
    );

    expect(fs.readFileSync(linkedSentinel, 'utf8')).toBe('keep linked');
    expect(fs.readFileSync(replacementSentinel, 'utf8')).toBe('keep replacement');
  });

  it('does not remove a file that replaces the confirmed target path', async () => {
    const cwd = makeTempDir();
    const targetPath = path.join(cwd, 'new-project');
    const originalPath = path.join(cwd, 'original-project');
    const replacementPath = path.join(cwd, 'replacement-project');
    fs.writeFileSync(targetPath, 'original');
    fs.writeFileSync(replacementPath, 'replacement');
    mockSelect.mockImplementation(() => {
      fs.renameSync(targetPath, originalPath);
      fs.renameSync(replacementPath, targetPath);
      return Promise.resolve('yes');
    });

    await expect(checkProjectDirExists(targetPath, true)).rejects.toThrow(
      `Target path "${targetPath}" changed while waiting for confirmation. No files were removed. Please retry the command.`,
    );

    expect(fs.readFileSync(originalPath, 'utf8')).toBe('original');
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('replacement');
  });

  it('does not remove a replacement whose file ID differs only beyond number precision', async () => {
    const targetPath = path.join(makeTempDir(), 'new-project');
    fs.writeFileSync(targetPath, 'original');
    // NTFS file IDs are 64-bit. From 2^53, a number cannot represent each ID.
    let fileId = 2n ** 53n;
    const { lstatSync } = fs;
    vi.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
      const stats = lstatSync(file, options);
      if (stats && file === targetPath) {
        stats.ino = typeof stats.ino === 'bigint' ? fileId : Number(fileId);
      }
      return stats;
    });
    mockSelect.mockImplementation(() => {
      fs.writeFileSync(targetPath, 'replacement');
      fileId += 1n;
      return Promise.resolve('yes');
    });

    await expect(checkProjectDirExists(targetPath, true)).rejects.toThrow(
      `Target path "${targetPath}" changed while waiting for confirmation. No files were removed. Please retry the command.`,
    );

    expect(fs.readFileSync(targetPath, 'utf8')).toBe('replacement');
  });
});

function makeTarget(files: Record<string, string>) {
  const targetDir = path.join(makeTempDir(), 'existing-project');
  fs.mkdirSync(targetDir);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(targetDir, name), content);
  }
  return targetDir;
}

describe('keeping existing files', () => {
  it('keeps files without asking when --keep-existing is passed', async () => {
    const targetDir = makeTarget({ 'README.md': 'mine' });

    await expect(
      checkProjectDirExists(targetDir, false, { canKeepExisting: true, keepExisting: true }),
    ).resolves.toBe(true);
    expect(fs.readFileSync(path.join(targetDir, 'README.md'), 'utf8')).toBe('mine');
  });

  it('does not keep files in a directory that only has .git', async () => {
    const targetDir = makeTarget({});
    fs.mkdirSync(path.join(targetDir, '.git'));

    await expect(
      checkProjectDirExists(targetDir, false, { canKeepExisting: true, keepExisting: true }),
    ).resolves.toBe(false);
  });

  it('keeps operating system metadata files without a flag or a prompt', async () => {
    const targetDir = makeTarget({ '.DS_Store': '', 'Thumbs.db': '' });
    fs.mkdirSync(path.join(targetDir, '.git'));

    await expect(checkProjectDirExists(targetDir, false, { canKeepExisting: true })).resolves.toBe(
      true,
    );
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it('names --keep-existing when it refuses a non-interactive run', async () => {
    const targetDir = makeTarget({ 'README.md': 'mine' });

    await expect(
      checkProjectDirExists(targetDir, false, { canKeepExisting: true }),
    ).rejects.toThrow('Operation cancelled');
    expect(mockLogInfo).toHaveBeenCalledWith(
      'Pass --keep-existing to scaffold without replacing existing files, or use --directory to specify a different location',
    );
  });

  it('offers to keep existing files between cancel and remove', async () => {
    const targetDir = makeTarget({ 'README.md': 'mine' });
    mockSelect.mockResolvedValue('keep');

    await expect(checkProjectDirExists(targetDir, true, { canKeepExisting: true })).resolves.toBe(
      true,
    );
    expect(mockSelect.mock.calls[0][0].options.map((option) => option.value)).toEqual([
      'no',
      'keep',
      'yes',
    ]);
    expect(fs.readFileSync(path.join(targetDir, 'README.md'), 'utf8')).toBe('mine');
  });

  it('does not offer to keep files when the template cannot keep them', async () => {
    const targetDir = makeTarget({ 'README.md': 'mine' });
    mockSelect.mockResolvedValue('no');

    await expect(checkProjectDirExists(targetDir, true)).rejects.toThrow('Operation cancelled');
    expect(mockSelect.mock.calls[0][0].options.map((option) => option.value)).toEqual([
      'no',
      'yes',
    ]);
  });

  it('points an existing project to vp migrate', async () => {
    const targetDir = makeTarget({ 'package.json': '{}' });
    mockSelect.mockResolvedValue('no');

    await expect(checkProjectDirExists(targetDir, true, { canKeepExisting: true })).rejects.toThrow(
      'Operation cancelled',
    );
    expect(mockSelect.mock.calls[0][0].options.map((option) => option.value)).toEqual([
      'no',
      'yes',
    ]);
    expect(mockLogInfo).toHaveBeenCalledWith(
      `Target directory "${targetDir}" already has package.json. Run vp migrate there to add Vite+ to an existing project`,
    );
  });

  it('refuses --keep-existing in an existing project', async () => {
    const targetDir = makeTarget({ 'yarn.lock': '' });

    await expect(
      checkProjectDirExists(targetDir, false, { canKeepExisting: true, keepExisting: true }),
    ).rejects.toThrow('Operation cancelled');
    expect(fs.existsSync(path.join(targetDir, 'yarn.lock'))).toBe(true);
  });
});

describe('selectReplacedPackage', () => {
  const dirs = ['packages/ui', 'packages/web'];

  it('asks which replaced package is the new project', async () => {
    mockSelect.mockResolvedValueOnce('packages/web');

    expect(await selectReplacedPackage(dirs, true)).toBe('packages/web');
    expect(mockSelect.mock.calls[0][0].options.map((option) => option.value)).toEqual([
      ...dirs,
      '',
    ]);
  });

  it('selects no package when the user skips the setup', async () => {
    mockSelect.mockResolvedValueOnce('');

    expect(await selectReplacedPackage(dirs, true)).toBeUndefined();
  });

  it('explains why it selects no package without a prompt', async () => {
    expect(await selectReplacedPackage(dirs, false)).toBeUndefined();
    expect(mockSelect).not.toHaveBeenCalled();
    expect(mockLogWarn).toHaveBeenCalledWith(expect.stringContaining('packages/ui, packages/web'));
  });
});

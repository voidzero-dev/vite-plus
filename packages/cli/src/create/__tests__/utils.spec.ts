import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import validateNpmPackageName from 'validate-npm-package-name';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  appendMissingGitignorePatterns,
  deriveDefaultPackageName,
  detectLauncherPackageManager,
  ensureDefaultGitignoreEntries,
  ensureGitignoreVsCodeEditorConfigs,
  formatTargetDir,
  getProjectDirFromPackageName,
  renameFiles,
  shouldConfigureEditorsForCreate,
  trackWorkspaceFiles,
} from '../utils.ts';

describe('getProjectDirFromPackageName', () => {
  it('should get project dir from package name', () => {
    expect(getProjectDirFromPackageName('@my/package')).toBe('package');
    expect(getProjectDirFromPackageName('my-package')).toBe('my-package');
  });
});

describe('editor configuration policy', () => {
  it('allows automatic editor configuration outside existing monorepos', () => {
    expect(shouldConfigureEditorsForCreate({ isMonorepo: false, editor: undefined })).toBe(true);
  });

  it('skips automatic editor configuration inside existing monorepos', () => {
    expect(shouldConfigureEditorsForCreate({ isMonorepo: true, editor: undefined })).toBe(false);
  });

  it('allows explicit editor opt-in inside existing monorepos', () => {
    expect(shouldConfigureEditorsForCreate({ isMonorepo: true, editor: 'vscode' })).toBe(true);
    expect(shouldConfigureEditorsForCreate({ isMonorepo: true, editor: '   ' })).toBe(false);
  });

  it('keeps --no-editor as an explicit opt-out in every workspace mode', () => {
    expect(shouldConfigureEditorsForCreate({ isMonorepo: false, editor: false })).toBe(false);
    expect(shouldConfigureEditorsForCreate({ isMonorepo: true, editor: false })).toBe(false);
  });
});

describe('trackWorkspaceFiles', () => {
  let root: string;

  function write(name: string, content: string) {
    fs.writeFileSync(path.join(root, name), content);
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-create-workspace-files-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('lists changed and new workspace files of a Vite+ workspace', async () => {
    write('package.json', '{"devDependencies":{"vite-plus":"catalog:"}}');
    write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n');
    write('other.yaml', 'a: 1\n');
    const getChangedFiles = trackWorkspaceFiles(root);
    expect(await getChangedFiles()).toEqual([]);

    write('pnpm-workspace.yaml', "catalog:\n  '@vitest/ui': 5.0.0\n");
    write('.yarnrc.yml', 'nodeLinker: node-modules\n');
    write('other.yaml', 'a: 2\n');
    expect(await getChangedFiles()).toEqual(['pnpm-workspace.yaml', '.yarnrc.yml']);
  });

  it.each([
    ['does not depend on Vite+', '{"private":true}', undefined],
    ['has no package.json', undefined, undefined],
    [
      'disables the format check',
      '{"devDependencies":{"vite-plus":"catalog:"}}',
      'export default { check: { fmt: false } };',
    ],
  ])('lists nothing when the workspace root %s', async (_name, packageJson, config) => {
    if (packageJson) {
      write('package.json', packageJson);
    }
    if (config) {
      write('vite.config.ts', config);
    }
    write('pnpm-workspace.yaml', "packages:\n  - 'apps/*'\n");
    const getChangedFiles = trackWorkspaceFiles(root);

    write('pnpm-workspace.yaml', "packages:\n  - 'apps/*'\ncatalog:\n  vite: 8.0.0\n");
    expect(await getChangedFiles()).toEqual([]);
  });
});

describe('detectLauncherPackageManager', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('detects the package manager that launched the process, but not vp', () => {
    vi.stubEnv('npm_config_user_agent', 'pnpm/11.0.0 npm/? node/v24.0.0 darwin arm64');
    expect(detectLauncherPackageManager()).toBe('pnpm');
    // `vp run` and `vp exec` prefix the agent with vp, where the global CLI is already available.
    vi.stubEnv('npm_config_user_agent', 'vp/1.1.0 npm/11.0.0 node/v24.0.0 darwin arm64');
    expect(detectLauncherPackageManager()).toBeUndefined();
    vi.stubEnv('npm_config_user_agent', undefined);
    expect(detectLauncherPackageManager()).toBeUndefined();
  });
});

describe('formatTargetDir', () => {
  it('should format "." as current directory with empty package name', () => {
    expect(formatTargetDir('.')).toEqual({
      directory: '.',
      packageName: '',
    });
  });

  it('should format "./" as current directory with empty package name', () => {
    expect(formatTargetDir('./')).toEqual({
      directory: '.',
      packageName: '',
    });
  });

  it('should format target dir with invalid input', () => {
    expect(formatTargetDir('/foo/bar')).matchSnapshot();
    expect(formatTargetDir('@scope/')).matchSnapshot();
    expect(formatTargetDir('../../foo/bar')).matchSnapshot();
  });

  it('rejects ".." path segments but accepts names that contain two dots', () => {
    const parentError = 'Relative path contains ".." which is not allowed';
    expect(formatTargetDir('..').error).toBe(parentError);
    expect(formatTargetDir('../my-package').error).toBe(parentError);
    expect(formatTargetDir('foo/../../my-package').error).toBe(parentError);

    expect(formatTargetDir('my..lib')).toEqual({ directory: 'my..lib', packageName: 'my..lib' });
    expect(formatTargetDir('./foo/my..lib')).toEqual({
      directory: 'foo/my..lib',
      packageName: 'my..lib',
    });
    expect(formatTargetDir('foo/@my-scope/my..lib')).toEqual({
      directory: 'foo/my..lib',
      packageName: '@my-scope/my..lib',
    });
  });

  // Regression test for https://github.com/voidzero-dev/vite-plus/issues/938
  // On Windows, path.join/normalize produce backslashes which break when passed as CLI args.
  // The snapshots pin forward slashes in every nested directory.
  it('should format target dir with valid input', () => {
    expect(formatTargetDir('./my-package')).matchSnapshot();
    expect(formatTargetDir('my-package')).matchSnapshot();
    expect(formatTargetDir('@my-scope/my-package')).matchSnapshot();
    expect(formatTargetDir('foo/@my-scope/my-package')).matchSnapshot();
    expect(formatTargetDir('./foo/@my-scope/my-package')).matchSnapshot();
    expect(formatTargetDir('./foo/bar/@scope/my-package')).matchSnapshot();
    expect(formatTargetDir('./foo/bar/@scope/my-package/')).matchSnapshot();
    expect(formatTargetDir('./foo/bar/@scope/my-package/sub-package')).matchSnapshot();
  });

  it('should format target dir with invalid package name', () => {
    expect(formatTargetDir('my-package@').error).matchSnapshot();
    expect(formatTargetDir('my-package@1.0.0').error).matchSnapshot();
  });

  it('keeps valid package names under parent directories that need shell quoting', () => {
    expect(formatTargetDir('examples with spaces/my-app')).toEqual({
      directory: 'examples with spaces/my-app',
      packageName: 'my-app',
    });
    expect(formatTargetDir('examples;tools/my-app')).toEqual({
      directory: 'examples;tools/my-app',
      packageName: 'my-app',
    });
  });
});

describe('deriveDefaultPackageName', () => {
  it('should derive package name from directory basename', () => {
    expect(deriveDefaultPackageName('/home/user/my-app', undefined, 'fallback')).toBe('my-app');
  });

  it('should derive scoped package name when scope is provided', () => {
    expect(deriveDefaultPackageName('/home/user/my-app', '@my-scope', 'fallback')).toBe(
      '@my-scope/my-app',
    );
  });

  it('should fallback to random name when directory name is invalid', () => {
    const result = deriveDefaultPackageName('/home/user/.hidden', undefined, 'vite-plus-app');
    // directory name starts with '.', so a random name is generated instead
    expect(result).not.toBe('.hidden');
    expect(validateNpmPackageName(result).validForNewPackages).toBe(true);
  });

  it('should fallback when directory is filesystem root', () => {
    const result = deriveDefaultPackageName('/', undefined, 'vite-plus-app');
    // basename of '/' is empty, so a random name is generated
    expect(validateNpmPackageName(result).validForNewPackages).toBe(true);
  });
});

describe('ensureDefaultGitignoreEntries', () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-gitignore-'));
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  function gitignore(): string {
    return fs.readFileSync(path.join(projectDir, '.gitignore'), 'utf8');
  }

  const dotenvBlock =
    '# dotenv environment variable files\n.env\n.env.*\n!.env.example\n!.env.schema\n';

  it('creates a fresh `.gitignore` with default entries when none exists', () => {
    ensureDefaultGitignoreEntries(projectDir);
    expect(gitignore()).toBe(`node_modules\n\n${dotenvBlock}`);
  });

  it('appends default entries to an existing `.gitignore` that omits them', () => {
    fs.writeFileSync(path.join(projectDir, '.gitignore'), 'dist\n*.log\n');
    ensureDefaultGitignoreEntries(projectDir);
    expect(gitignore()).toBe(`dist\n*.log\nnode_modules\n\n${dotenvBlock}`);
  });

  it('terminates the last line first when the existing file lacks a trailing newline', () => {
    fs.writeFileSync(path.join(projectDir, '.gitignore'), 'dist');
    ensureDefaultGitignoreEntries(projectDir);
    expect(gitignore()).toBe(`dist\nnode_modules\n\n${dotenvBlock}`);
  });

  it('appends dotenv entries when `node_modules` already appears as a standalone line', () => {
    const existing = '# Logs\n*.log\nnode_modules\ndist\n';
    fs.writeFileSync(path.join(projectDir, '.gitignore'), existing);
    ensureDefaultGitignoreEntries(projectDir);
    expect(gitignore()).toBe(`${existing}\n${dotenvBlock}`);
  });

  it('treats `node_modules/` (with trailing slash) as a match', () => {
    const existing = 'node_modules/\ndist\n';
    fs.writeFileSync(path.join(projectDir, '.gitignore'), existing);
    ensureDefaultGitignoreEntries(projectDir);
    expect(gitignore()).toBe(`${existing}\n${dotenvBlock}`);
  });

  it('handles CRLF line endings without re-appending existing defaults', () => {
    const existing = `node_modules\r\ndist\r\n${dotenvBlock.replaceAll('\n', '\r\n')}`;
    fs.writeFileSync(path.join(projectDir, '.gitignore'), existing);
    ensureDefaultGitignoreEntries(projectDir);
    expect(gitignore()).toBe(existing);
  });

  it('treats `**/node_modules` as a match', () => {
    const existing = '**/node_modules\ndist\n';
    fs.writeFileSync(path.join(projectDir, '.gitignore'), existing);
    ensureDefaultGitignoreEntries(projectDir);
    expect(gitignore()).toBe(`${existing}\n${dotenvBlock}`);
  });

  it('treats `**/node_modules/` (with trailing slash) as a match', () => {
    const existing = '**/node_modules/\ndist\n';
    fs.writeFileSync(path.join(projectDir, '.gitignore'), existing);
    ensureDefaultGitignoreEntries(projectDir);
    expect(gitignore()).toBe(`${existing}\n${dotenvBlock}`);
  });

  it.each(['**/node_modules  \n', '**/node_modules \r\n', '\uFEFF**/node_modules\n'])(
    'treats %j as a match, because Git ignores the extra characters',
    (existing) => {
      fs.writeFileSync(path.join(projectDir, '.gitignore'), existing);
      ensureDefaultGitignoreEntries(projectDir);
      expect(gitignore()).toBe(`${existing}\n${dotenvBlock}`);
    },
  );

  it.each([' node_modules', ' **/node_modules', '\t**/node_modules/', '**/node_modules\t'])(
    'adds a working rule after %j, because Git keeps the whitespace in the pattern',
    (rule) => {
      execFileSync('git', ['init', '-q'], { cwd: projectDir });
      fs.writeFileSync(path.join(projectDir, '.gitignore'), `${rule}\n`);
      ensureDefaultGitignoreEntries(projectDir);
      expect(gitignore()).toBe(`${rule}\nnode_modules\n\n${dotenvBlock}`);

      const files = ['node_modules/a/index.js', 'packages/b/node_modules/a/index.js'];
      expect(
        execFileSync('git', ['-c', 'core.excludesFile=', 'check-ignore', ...files], {
          cwd: projectDir,
          encoding: 'utf8',
        }),
      ).toBe(`${files.join('\n')}\n`);
    },
  );

  it.each(['  .env\n  .env.*\n', '  .env\n  .env.*\n!.env.example\n'])(
    'adds working dotenv rules after %j',
    (existing) => {
      execFileSync('git', ['init', '-q'], { cwd: projectDir });
      fs.writeFileSync(path.join(projectDir, '.gitignore'), existing);
      ensureDefaultGitignoreEntries(projectDir);

      expect(
        execFileSync(
          'git',
          ['-c', 'core.excludesFile=', 'check-ignore', '.env', '.env.local', '.env.example'],
          { cwd: projectDir, encoding: 'utf8' },
        ),
      ).toBe('.env\n.env.local\n');
    },
  );

  it('does not consider a root-anchored `/node_modules` as already excluded', () => {
    fs.writeFileSync(path.join(projectDir, '.gitignore'), '/node_modules\n');
    ensureDefaultGitignoreEntries(projectDir);
    expect(gitignore()).toBe(`/node_modules\nnode_modules\n\n${dotenvBlock}`);
  });

  it('does not consider a `node_modules/sub` subpath as already excluded', () => {
    fs.writeFileSync(path.join(projectDir, '.gitignore'), 'node_modules/sub\n');
    ensureDefaultGitignoreEntries(projectDir);
    expect(gitignore()).toBe(`node_modules/sub\nnode_modules\n\n${dotenvBlock}`);
  });

  it('does not match `!node_modules` (an explicit un-ignore override)', () => {
    fs.writeFileSync(path.join(projectDir, '.gitignore'), '!node_modules\n');
    ensureDefaultGitignoreEntries(projectDir);
    expect(gitignore()).toBe(`!node_modules\nnode_modules\n\n${dotenvBlock}`);
  });

  it('adds only missing dotenv entries', () => {
    fs.writeFileSync(
      path.join(projectDir, '.gitignore'),
      '# dotenv environment variable files\n.env\nnode_modules\n',
    );
    ensureDefaultGitignoreEntries(projectDir);
    expect(gitignore()).toBe(
      '# dotenv environment variable files\n.env\nnode_modules\n.env.*\n!.env.example\n!.env.schema\n',
    );
  });

  it('keeps `.env.schema` tracked when `.env.*` is already ignored', () => {
    fs.writeFileSync(path.join(projectDir, '.gitignore'), 'node_modules\n.env\n.env.*\n');
    ensureDefaultGitignoreEntries(projectDir);
    expect(gitignore()).toBe(
      'node_modules\n.env\n.env.*\n\n# dotenv environment variable files\n!.env.example\n!.env.schema\n',
    );
  });

  it('adds the rules for env files before the existing ones with an exception for env files', () => {
    execFileSync('git', ['init', '-q'], { cwd: projectDir });
    const existing =
      'node_modules\n.env*\n!.env.schema\n!.env.defaults\n!apps/web/.env.defaults\n!.envrc\n';
    fs.writeFileSync(path.join(projectDir, '.gitignore'), existing);
    for (const name of ['.env.schema', '.env.defaults', '.env.example', '.env.local', '.envrc']) {
      fs.writeFileSync(path.join(projectDir, name), '');
    }

    ensureDefaultGitignoreEntries(projectDir);

    expect(gitignore()).toBe(
      `# dotenv environment variable files\n.env\n.env.*\n\n${existing}\n# dotenv environment variable files\n!.env.example\n`,
    );
    expect(
      execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
        cwd: projectDir,
        encoding: 'utf8',
      }),
    ).toBe('.env.defaults\n.env.example\n.env.schema\n.envrc\n.gitignore\n');
  });

  it.each([
    '.env*\n!.env.*\n.env.local\n.env.*.local\n',
    '.env\n!.env.*\n*.local\n',
    '.env\n!.env.*\n*.local*\n',
    '.env\n!.env.*\n.env.l*\n*.production.*\n',
    '!.*\n.env\n/.env.[lp]*\n',
    '.env*\n!.env.*\n!.env.local\n.env.local\n/.env.production.local\n',
    '!.env.example\n.env*\n',
    // Git keeps this whitespace in the pattern, so these lines have no effect.
    '.env*\n !.env.local\n',
    '.env*\n!.env.local\t\n',
    '.env*\n !.env.schema\n',
    ' .env\n\t.env.*\n',
  ])('keeps only the local env files out of Git with the rules %j', (rules) => {
    execFileSync('git', ['init', '-q'], { cwd: projectDir });
    const names = ['.env', '.env.example', '.env.local', '.env.production.local', '.env.schema'];
    for (const name of names) {
      fs.writeFileSync(path.join(projectDir, name), '');
    }
    const existing = `node_modules\n${rules}`;
    const visible = (change: (file: string) => void) => {
      const file = path.join(projectDir, '.gitignore');
      fs.writeFileSync(file, existing);
      change(file);
      const args = ['ls-files', '--others', '--exclude-standard', '--', '.env*'];
      return execFileSync('git', args, { cwd: projectDir, encoding: 'utf8' });
    };
    const expected = '.env.example\n.env.schema\n';
    expect(visible(() => ensureDefaultGitignoreEntries(projectDir))).toBe(expected);
    const template = '.env\n.env.*\n!.env.example\n!.env.schema\n';
    expect(visible((file) => appendMissingGitignorePatterns(file, template))).toBe(expected);
  });

  it.each(['', '.env.*\n'])(
    'keeps the exception for `.env` of a template with the rules %j',
    (rules) => {
      fs.writeFileSync(path.join(projectDir, '.gitignore'), `node_modules\n${rules}!.env\n`);
      ensureDefaultGitignoreEntries(projectDir);
      expect(gitignore().split('\n').lastIndexOf('!.env')).toBeGreaterThan(
        gitignore().split('\n').lastIndexOf('.env'),
      );
    },
  );
});

describe('ensureGitignoreVsCodeEditorConfigs', () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-vscode-gitignore-'));
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  function gitignore(): string {
    return fs.readFileSync(path.join(projectDir, '.gitignore'), 'utf8');
  }

  function writeGitignore(content: string): void {
    fs.writeFileSync(path.join(projectDir, '.gitignore'), content);
  }

  function writeVsCodeSettings(): void {
    fs.mkdirSync(path.join(projectDir, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.vscode', 'settings.json'), '{}\n');
  }

  const vscodeUnignoreBlock = '!.vscode/\n!.vscode/settings.json\n!.vscode/extensions.json\n';

  it('unignores VS Code settings when `.vscode/*` is ignored', () => {
    writeVsCodeSettings();
    writeGitignore('.vscode/*\n!.vscode/extensions.json\n');
    ensureGitignoreVsCodeEditorConfigs(projectDir);
    expect(gitignore()).toBe(`.vscode/*\n!.vscode/extensions.json\n${vscodeUnignoreBlock}`);
  });

  it('unignores generated VS Code config files for root-anchored contents ignores', () => {
    writeVsCodeSettings();
    writeGitignore('/.vscode/*\n');
    ensureGitignoreVsCodeEditorConfigs(projectDir);
    expect(gitignore()).toBe(`/.vscode/*\n${vscodeUnignoreBlock}`);
  });

  it('appends VS Code directory and config unignores for directory-level VS Code ignores', () => {
    writeVsCodeSettings();
    writeGitignore('.vscode/\n');
    ensureGitignoreVsCodeEditorConfigs(projectDir);
    expect(gitignore()).toBe(`.vscode/\n${vscodeUnignoreBlock}`);
  });

  it('appends VS Code directory and config unignores for root-anchored directory-level VS Code ignores', () => {
    writeVsCodeSettings();
    writeGitignore('/.vscode\n');
    ensureGitignoreVsCodeEditorConfigs(projectDir);
    expect(gitignore()).toBe(`/.vscode\n${vscodeUnignoreBlock}`);
  });

  it('appends VS Code config unignores after explicit VS Code settings ignores', () => {
    writeVsCodeSettings();
    writeGitignore('.vscode/*\n.vscode/settings.json\n');
    ensureGitignoreVsCodeEditorConfigs(projectDir);
    expect(gitignore()).toBe(`.vscode/*\n.vscode/settings.json\n${vscodeUnignoreBlock}`);
  });

  it('appends VS Code config unignores after explicit VS Code extensions ignores', () => {
    writeVsCodeSettings();
    writeGitignore('.vscode/*\n/.vscode/extensions.json\n');
    ensureGitignoreVsCodeEditorConfigs(projectDir);
    expect(gitignore()).toBe(`.vscode/*\n/.vscode/extensions.json\n${vscodeUnignoreBlock}`);
  });

  it('appends VS Code config unignores when all generated config files are explicitly ignored', () => {
    writeVsCodeSettings();
    writeGitignore('.vscode/*\n.vscode/settings.json\n.vscode/extensions.json\n');
    ensureGitignoreVsCodeEditorConfigs(projectDir);
    expect(gitignore()).toBe(
      `.vscode/*\n.vscode/settings.json\n.vscode/extensions.json\n${vscodeUnignoreBlock}`,
    );
  });

  it('appends the full block when settings are already unignored without the EOF block', () => {
    writeVsCodeSettings();
    writeGitignore('.vscode/*\n!.vscode/settings.json\n');
    ensureGitignoreVsCodeEditorConfigs(projectDir);
    expect(gitignore()).toBe(`.vscode/*\n!.vscode/settings.json\n${vscodeUnignoreBlock}`);
  });

  it('re-appends the full block when later ignore rules override generated config unignores', () => {
    writeVsCodeSettings();
    writeGitignore('!.vscode/settings.json\n!.vscode/extensions.json\n.vscode/*\n');
    ensureGitignoreVsCodeEditorConfigs(projectDir);
    expect(gitignore()).toBe(
      `!.vscode/settings.json\n!.vscode/extensions.json\n.vscode/*\n${vscodeUnignoreBlock}`,
    );
  });

  it('appends VS Code config unignores even without a broad VS Code ignore', () => {
    writeVsCodeSettings();
    writeGitignore('dist\n');
    ensureGitignoreVsCodeEditorConfigs(projectDir);
    expect(gitignore()).toBe(`dist\n${vscodeUnignoreBlock}`);
  });

  it('does not create `.gitignore` when none exists', () => {
    writeVsCodeSettings();
    ensureGitignoreVsCodeEditorConfigs(projectDir);
    expect(fs.existsSync(path.join(projectDir, '.gitignore'))).toBe(false);
  });

  it('does not change `.gitignore` when VS Code settings do not exist', () => {
    const existing = '.vscode/*\n';
    writeGitignore(existing);
    ensureGitignoreVsCodeEditorConfigs(projectDir);
    expect(gitignore()).toBe(existing);
  });

  it('terminates the last line before appending VS Code config unignores', () => {
    writeVsCodeSettings();
    writeGitignore('.vscode/*');
    ensureGitignoreVsCodeEditorConfigs(projectDir);
    expect(gitignore()).toBe(`.vscode/*\n${vscodeUnignoreBlock}`);
  });

  it('is idempotent', () => {
    writeVsCodeSettings();
    writeGitignore('.vscode/*\n');
    ensureGitignoreVsCodeEditorConfigs(projectDir);
    const afterFirstRun = gitignore();
    ensureGitignoreVsCodeEditorConfigs(projectDir);
    expect(gitignore()).toBe(afterFirstRun);
  });

  describe('after a copy around existing files', () => {
    it('unignores a `.vscode` directory that the copy created', () => {
      writeVsCodeSettings();
      writeGitignore('.vscode/*\n');
      ensureGitignoreVsCodeEditorConfigs(projectDir, ['.vscode', 'package.json']);
      expect(gitignore()).toBe(
        '.vscode/*\n!/.vscode/\n!.vscode/settings.json\n!.vscode/extensions.json\n',
      );
    });

    it.skipIf(process.platform === 'win32')('does not append to a linked .gitignore', () => {
      const target = path.join(projectDir, 'target');
      fs.mkdirSync(path.join(target, '.vscode'), { recursive: true });
      fs.writeFileSync(path.join(target, '.vscode/settings.json'), '{}\n');
      const outside = path.join(projectDir, 'outside');
      fs.writeFileSync(outside, 'original\n');
      fs.symlinkSync(outside, path.join(target, '.gitignore'));

      ensureGitignoreVsCodeEditorConfigs(target, ['.vscode']);

      expect(fs.readFileSync(outside, 'utf8')).toBe('original\n');
    });

    it('leaves the ignore rules of existing VS Code settings unchanged', () => {
      writeVsCodeSettings();
      writeGitignore('.vscode/\n');
      ensureGitignoreVsCodeEditorConfigs(projectDir, ['package.json']);
      expect(gitignore()).toBe('.vscode/\n');
    });

    it('unignores only the config files that the copy created', () => {
      writeVsCodeSettings();
      writeGitignore('.vscode/\n');
      ensureGitignoreVsCodeEditorConfigs(projectDir, ['.vscode/extensions.json']);
      const expected = '.vscode/\n!/.vscode/\n.vscode/*\n!.vscode/extensions.json\n';
      expect(gitignore()).toBe(expected);
      ensureGitignoreVsCodeEditorConfigs(projectDir, ['.vscode/extensions.json']);
      expect(gitignore()).toBe(expected);
    });
  });
});

describe('renameFiles', () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-rename-'));
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  function write(name: string, content: string): void {
    fs.writeFileSync(path.join(projectDir, name), content);
  }

  function read(name: string): string {
    return fs.readFileSync(path.join(projectDir, name), 'utf8');
  }

  function exists(name: string): boolean {
    return fs.existsSync(path.join(projectDir, name));
  }

  it('renames `_gitignore` to `.gitignore`', () => {
    write('_gitignore', 'node_modules\n');
    renameFiles(projectDir);
    expect(exists('_gitignore')).toBe(false);
    expect(read('.gitignore')).toBe('node_modules\n');
  });

  it('renames `_npmrc` and `_yarnrc.yml`', () => {
    write('_npmrc', 'auto-install-peers=true\n');
    write('_yarnrc.yml', 'nodeLinker: node-modules\n');
    renameFiles(projectDir);
    expect(exists('_npmrc')).toBe(false);
    expect(exists('_yarnrc.yml')).toBe(false);
    expect(read('.npmrc')).toBe('auto-install-peers=true\n');
    expect(read('.yarnrc.yml')).toBe('nodeLinker: node-modules\n');
  });

  it('is a no-op when no source files exist', () => {
    expect(() => renameFiles(projectDir)).not.toThrow();
    expect(fs.readdirSync(projectDir)).toEqual([]);
  });

  it('leaves unmapped underscore files untouched', () => {
    write('_foo', 'bar\n');
    renameFiles(projectDir);
    expect(read('_foo')).toBe('bar\n');
  });
});

describe('appendMissingGitignorePatterns', () => {
  let projectDir: string;
  let gitignorePath: string;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-gitignore-'));
    gitignorePath = path.join(projectDir, '.gitignore');
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it('appends only the template patterns that are missing', () => {
    fs.writeFileSync(gitignorePath, '__pycache__/\n*.log\n');

    const added = appendMissingGitignorePatterns(
      gitignorePath,
      '# Logs\n*.log\n\nnode_modules\ndist\n*.log\n',
    );

    expect(added).toEqual(['node_modules', 'dist']);
    expect(fs.readFileSync(gitignorePath, 'utf8')).toBe(
      '__pycache__/\n*.log\n\n# Added by vp create\nnode_modules\ndist\n',
    );
  });

  it('is idempotent', () => {
    fs.writeFileSync(gitignorePath, '*.pyc\n');
    appendMissingGitignorePatterns(gitignorePath, 'node_modules\ndist\n');
    const content = fs.readFileSync(gitignorePath, 'utf8');

    expect(appendMissingGitignorePatterns(gitignorePath, 'node_modules\ndist\n')).toEqual([]);
    expect(fs.readFileSync(gitignorePath, 'utf8')).toBe(content);
  });

  it('treats node_modules with a trailing slash as present', () => {
    fs.writeFileSync(gitignorePath, 'node_modules/\r\n.env');

    expect(appendMissingGitignorePatterns(gitignorePath, 'node_modules\n.env\ndist\n')).toEqual([
      'dist',
    ]);
    expect(fs.readFileSync(gitignorePath, 'utf8')).toBe(
      'node_modules/\r\n.env\n\n# Added by vp create\ndist\n',
    );
  });

  it('treats node_modules with a leading globstar as present', () => {
    fs.writeFileSync(gitignorePath, '**/node_modules\n');

    expect(appendMissingGitignorePatterns(gitignorePath, 'node_modules\ndist\n')).toEqual(['dist']);
    expect(fs.readFileSync(gitignorePath, 'utf8')).toBe(
      '**/node_modules\n\n# Added by vp create\ndist\n',
    );
  });

  it('treats a template node_modules with a leading globstar as present', () => {
    fs.writeFileSync(gitignorePath, 'node_modules\n');

    expect(appendMissingGitignorePatterns(gitignorePath, '**/node_modules\ndist\n')).toEqual([
      'dist',
    ]);
  });

  it('adds no blank separator to an empty file', () => {
    fs.writeFileSync(gitignorePath, '');

    appendMissingGitignorePatterns(gitignorePath, 'dist\n');

    expect(fs.readFileSync(gitignorePath, 'utf8')).toBe('# Added by vp create\ndist\n');
  });

  it.each(['!.env', '!/.env', '!apps/web/.env', '!.*', '!apps/web/**'])(
    'adds a new `.env` before %s',
    (exception) => {
      fs.writeFileSync(gitignorePath, `\uFEFFlogs\n${exception}`);

      expect(appendMissingGitignorePatterns(gitignorePath, '.env\ndist\n')).toEqual([
        '.env',
        'dist',
      ]);
      expect(fs.readFileSync(gitignorePath, 'utf8')).toBe(
        `\uFEFF# Added by vp create\n.env\n\nlogs\n${exception}\n\n# Added by vp create\ndist\n`,
      );
    },
  );

  it('changes no byte of the existing rules', () => {
    // The last rule ends with a letter in Latin-1, which is not UTF-8.
    const existing = Buffer.concat([
      Buffer.from('\uFEFF!.env.*\r\ncaf'),
      Buffer.from([0xe9]),
      Buffer.from('/'),
    ]);
    fs.writeFileSync(gitignorePath, existing);

    appendMissingGitignorePatterns(gitignorePath, '.env\ndist\n');

    expect(fs.readFileSync(gitignorePath)).toEqual(
      Buffer.concat([
        Buffer.from('\uFEFF# Added by vp create\n.env\n\n'),
        existing.subarray(3),
        Buffer.from('\n\n# Added by vp create\ndist\n'),
      ]),
    );
  });

  it.each(['!.envrc', '!.vscode/settings.json', '!.gitkeep', '!env/'])(
    'adds a new `.env` after %s, which matches no env file',
    (exception) => {
      fs.writeFileSync(gitignorePath, `${exception}\n`);

      appendMissingGitignorePatterns(gitignorePath, '.env\n');

      expect(fs.readFileSync(gitignorePath, 'utf8')).toBe(
        `${exception}\n\n# Added by vp create\n.env\n`,
      );
    },
  );

  it('keeps the order of the template when the file has a later rule of it', () => {
    fs.writeFileSync(gitignorePath, '*.local\n');

    const template = '.env\n!.env.*\n*.local\n!.env.example\n';
    expect(appendMissingGitignorePatterns(gitignorePath, template)).toEqual([
      '.env',
      '!.env.*',
      '!.env.example',
    ]);
    expect(fs.readFileSync(gitignorePath, 'utf8')).toBe(
      '# Added by vp create\n.env\n!.env.*\n\n*.local\n\n# Added by vp create\n!.env.example\n',
    );
  });

  it.each([' !.env.local', '!.env.local\t', '!.env.local\r\r', 'Icon\r\r'])(
    'adds no working rule for %j, which means something else to Git',
    (line) => {
      for (const content of [`.env*\n${line}\n`, '.env*\n']) {
        fs.writeFileSync(gitignorePath, content);

        expect(appendMissingGitignorePatterns(gitignorePath, `${line}\n.env\n`)).toEqual(['.env']);
      }
    },
  );

  it('preserves existing coverage rules', () => {
    const content = 'coverage/*\n!coverage/.gitkeep\n';
    fs.writeFileSync(gitignorePath, content);

    expect(appendMissingGitignorePatterns(gitignorePath, '/coverage/\ndist\n')).toEqual(['dist']);
    expect(fs.readFileSync(gitignorePath, 'utf8')).toBe(`${content}\n# Added by vp create\ndist\n`);
  });

  it.each(['coverage', '/coverage/', '**/coverage/**', '!coverage/.gitkeep'])(
    'does not add /coverage/ next to %s',
    (pattern) => {
      fs.writeFileSync(gitignorePath, `${pattern}\n`);

      expect(appendMissingGitignorePatterns(gitignorePath, '/coverage/\n')).toEqual([]);
    },
  );

  it.each(['.coverage', 'coverage.xml', '# coverage reports', 'src/coverage/'])(
    'adds coverage rules next to the unrelated line %s',
    (line) => {
      fs.writeFileSync(gitignorePath, `${line}\n`);

      expect(appendMissingGitignorePatterns(gitignorePath, 'coverage\n/coverage/\n')).toEqual([
        'coverage',
        '/coverage/',
      ]);
    },
  );
});

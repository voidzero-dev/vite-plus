import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createStagingArea,
  findExistingProjectMarker,
  hasOnlyIgnorableEntries,
  mergeIntoTarget,
  relativeStagingDir,
} from '../staging.ts';
import { ensureDefaultGitignoreEntries } from '../utils.ts';

let rootDir: string;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-staging-test-'));
});

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function write(dir: string, name: string, content: string): void {
  const filePath = path.join(dir, name);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function read(dir: string, name: string): string {
  return fs.readFileSync(path.join(dir, name), 'utf8');
}

describe('hasOnlyIgnorableEntries', () => {
  it('accepts .git and operating system metadata files', () => {
    expect(hasOnlyIgnorableEntries([])).toBe(true);
    expect(hasOnlyIgnorableEntries(['.git', '.DS_Store', 'Thumbs.db', 'desktop.ini'])).toBe(true);
  });

  it('rejects any other entry', () => {
    expect(hasOnlyIgnorableEntries(['.DS_Store', 'README.md'])).toBe(false);
    expect(hasOnlyIgnorableEntries(['.gitignore'])).toBe(false);
  });
});

describe('findExistingProjectMarker', () => {
  it('finds a package.json or a lockfile', () => {
    write(rootDir, 'README.md', 'mine');
    expect(findExistingProjectMarker(rootDir)).toBeUndefined();

    write(rootDir, 'pnpm-lock.yaml', '');
    expect(findExistingProjectMarker(rootDir)).toBe('pnpm-lock.yaml');

    write(rootDir, 'package.json', '{}');
    expect(findExistingProjectMarker(rootDir)).toBe('package.json');
  });

  it('finds a dangling package.json symlink', () => {
    fs.symlinkSync(path.join(rootDir, 'missing.json'), path.join(rootDir, 'package.json'));

    expect(findExistingProjectMarker(rootDir)).toBe('package.json');
  });
});

describe('createStagingArea', () => {
  it('keeps the target directory name and removes everything', () => {
    const staging = createStagingArea(path.join(rootDir, 'my-app'));

    expect(path.basename(staging.projectPath)).toBe('my-app');
    expect(fs.existsSync(path.dirname(staging.projectPath))).toBe(true);
    expect(staging.projectPath.startsWith(rootDir)).toBe(false);

    write(staging.projectPath, 'package.json', '{}');
    staging.remove();
    staging.remove();

    expect(fs.existsSync(path.dirname(staging.projectPath))).toBe(false);
  });
});

describe('relativeStagingDir', () => {
  it('returns a slash-separated relative path', () => {
    const projectPath = path.join(rootDir, 'staging', 'my-app');

    expect(relativeStagingDir(path.join(rootDir, 'project'), projectPath)).toBe(
      '../staging/my-app',
    );
  });

  it.skipIf(process.platform !== 'win32')('returns undefined for a path on another drive', () => {
    expect(
      relativeStagingDir(String.raw`D:\project`, String.raw`C:\Temp\vp-create-1\my-app`),
    ).toBeUndefined();
  });
});

describe('mergeIntoTarget', () => {
  let sourceDir: string;
  let targetDir: string;

  beforeEach(() => {
    sourceDir = path.join(rootDir, 'source');
    targetDir = path.join(rootDir, 'target');
    fs.mkdirSync(sourceDir);
  });

  it('copies everything into a missing directory', () => {
    write(sourceDir, 'package.json', '{}');
    write(sourceDir, 'src/main.ts', 'main');

    expect(mergeIntoTarget(sourceDir, targetDir)).toEqual({
      written: ['package.json', 'src'],
      skipped: [],
      gitignorePatterns: [],
    });
    expect(read(targetDir, 'package.json')).toBe('{}');
    expect(read(targetDir, 'src/main.ts')).toBe('main');
  });

  it('keeps existing files and reports them', () => {
    write(sourceDir, 'README.md', 'template');
    write(sourceDir, 'package.json', '{}');
    write(targetDir, 'README.md', 'mine');
    write(targetDir, 'LICENSE', 'mine');

    expect(mergeIntoTarget(sourceDir, targetDir)).toEqual({
      written: ['package.json'],
      skipped: ['README.md'],
      gitignorePatterns: [],
    });
    expect(read(targetDir, 'README.md')).toBe('mine');
    expect(read(targetDir, 'LICENSE')).toBe('mine');
  });

  it('merges directories that exist on both sides', () => {
    write(sourceDir, 'src/main.ts', 'template');
    write(sourceDir, 'src/style.css', 'template');
    write(sourceDir, 'public/icon.svg', 'template');
    write(targetDir, 'src/main.ts', 'mine');

    expect(mergeIntoTarget(sourceDir, targetDir)).toEqual({
      written: ['public', 'src/style.css'],
      skipped: ['src/main.ts'],
      gitignorePatterns: [],
    });
    expect(read(targetDir, 'src/main.ts')).toBe('mine');
    expect(read(targetDir, 'src/style.css')).toBe('template');
    expect(read(targetDir, 'public/icon.svg')).toBe('template');
  });

  it('keeps an entry whose type differs from the template entry', () => {
    write(sourceDir, 'docs/index.md', 'template');
    write(sourceDir, 'notes.md', 'template');
    write(targetDir, 'docs', 'mine');
    write(targetDir, 'notes.md/todo.md', 'mine');

    expect(mergeIntoTarget(sourceDir, targetDir).skipped).toEqual(['docs', 'notes.md']);
    expect(read(targetDir, 'docs')).toBe('mine');
    expect(read(targetDir, 'notes.md/todo.md')).toBe('mine');
  });

  it('appends missing template patterns to an existing .gitignore', () => {
    write(sourceDir, '.gitignore', 'node_modules\ndist\n*.log\n');
    write(targetDir, '.gitignore', '*.log\n');

    expect(mergeIntoTarget(sourceDir, targetDir).gitignorePatterns).toEqual([
      { path: '.gitignore', patterns: ['node_modules', 'dist'] },
    ]);
    expect(read(targetDir, '.gitignore')).toBe(
      '*.log\n\n# Added by vp create\nnode_modules\ndist\n',
    );
  });

  it('leaves out negations that would re-include an existing entry', () => {
    write(
      sourceDir,
      '.gitignore',
      '.vscode/*\n!.vscode/settings.json\n!.vscode/extensions.json\n!.idea/*.xml\n!.env.example\n',
    );
    write(sourceDir, '.vscode/extensions.json', 'template');
    write(sourceDir, '.vscode/settings.json', 'template');
    write(targetDir, '.gitignore', '.idea/\n');
    write(targetDir, '.vscode/settings.json', 'mine');
    write(targetDir, '.idea/workspace.xml', 'mine');

    const result = mergeIntoTarget(sourceDir, targetDir);

    expect(result.written).toEqual(['.vscode/extensions.json']);
    expect(result.skipped).toEqual(['.vscode/settings.json']);
    expect(result.gitignorePatterns).toEqual([
      { path: '.gitignore', patterns: ['.vscode/*', '!.vscode/extensions.json'] },
    ]);
  });

  it('anchors basename and directory exceptions to the entries the template created', () => {
    write(sourceDir, '.gitignore', '!.env.example\n!generated/\n!generated/*.local\n!*.local\n');
    write(sourceDir, '.env.example', 'template');
    write(sourceDir, 'generated/example.local', 'template');
    write(targetDir, '.gitignore', '.env.*\ngenerated/\n*.local\n');
    write(targetDir, 'config/.env.example', 'mine');
    write(targetDir, 'config/generated/private.local', 'mine');

    expect(mergeIntoTarget(sourceDir, targetDir).gitignorePatterns).toEqual([
      {
        path: '.gitignore',
        patterns: [
          '!/.env.example',
          '!/generated/',
          '!generated/*.local',
          '!/generated/example.local',
        ],
      },
    ]);
  });

  function visibleFiles(pattern: string) {
    const visible = execFileSync(
      'git',
      ['ls-files', '--others', '--exclude-standard', '--', pattern],
      { cwd: targetDir, encoding: 'utf8' },
    );
    return visible.split('\n').filter(Boolean);
  }

  it.each(['.gitignore', '.git/info/exclude'])(
    'limits wildcard exceptions to newly created files when existing files are ignored by %s',
    (ignoreFile) => {
      write(targetDir, 'old.example.local', 'mine');
      write(targetDir, 'config/old.example.local', 'mine');
      execFileSync('git', ['init', '-q'], { cwd: targetDir });
      write(targetDir, ignoreFile, '*.local\n');
      write(sourceDir, '.gitignore', '*.local\n!*.example.local\n');
      write(sourceDir, 'api.example.local', 'template');
      write(sourceDir, 'config/.env.example.local', 'template');
      write(sourceDir, 'config/private.local', 'template');

      mergeIntoTarget(sourceDir, targetDir);

      expect(visibleFiles('*.local')).toEqual(['api.example.local', 'config/.env.example.local']);
    },
  );

  it.each([true, false])(
    'matches exceptions with core.ignorecase=%s in the target repository',
    (ignoreCase) => {
      write(targetDir, 'old.example.local', 'mine');
      execFileSync('git', ['init', '-q'], { cwd: targetDir });
      execFileSync('git', ['config', 'core.ignorecase', String(ignoreCase)], { cwd: targetDir });
      write(targetDir, '.git/info/exclude', '*.local\n');
      write(
        sourceDir,
        '.gitignore',
        '*.local\n!*.EXAMPLE.local\n!SAMPLE.local\n!/CONFIG/ROOT.local\n!exact.local\n',
      );
      write(sourceDir, 'api.example.local', 'template');
      write(sourceDir, 'config/sample.local', 'template');
      write(sourceDir, 'config/root.local', 'template');
      write(sourceDir, 'exact.local', 'template');

      mergeIntoTarget(sourceDir, targetDir);

      const expected = ignoreCase
        ? ['api.example.local', 'config/root.local', 'config/sample.local', 'exact.local']
        : ['exact.local'];
      expect(visibleFiles('*.local')).toEqual(expected);
      const rules = read(targetDir, '.gitignore');
      for (const file of expected) {
        expect(rules).toContain(`!/${file}\n`);
      }
    },
  );

  it('only expands directory wildcards to directories and preserves CRLF', () => {
    write(sourceDir, '.gitignore', '*\r\n!*/\r\n');
    write(sourceDir, 'app/file.txt', 'template');
    write(targetDir, 'config/private.txt', 'mine');

    mergeIntoTarget(sourceDir, targetDir);

    expect(read(targetDir, '.gitignore')).toBe('*\r\n!/app/\r\n');
  });

  it('matches wildcard paths relative to their .gitignore and escapes the resulting paths', () => {
    write(targetDir, 'app/config/old.local', 'mine');
    write(sourceDir, 'app/.gitignore', '*.local\n!/*.local\n!config/[ab]?.local\n');
    write(sourceDir, 'app/[test].local', 'template');
    write(sourceDir, 'app/config/a1.local', 'template');
    write(sourceDir, 'app/config/c2.local', 'template');
    write(sourceDir, 'other.local', 'template');

    mergeIntoTarget(sourceDir, targetDir);

    expect(read(targetDir, 'app/.gitignore')).toBe(
      '*.local\n!/\\[test].local\n!/config/a1.local\n',
    );
  });

  it.each([false, true])(
    'keeps generated examples visible to Git with root example: %s',
    (root) => {
      write(targetDir, '.gitignore', '.env*\n!/.env.example\n');
      write(targetDir, 'config/.env.example', 'mine');
      execFileSync('git', ['init', '-q'], { cwd: targetDir });
      ensureDefaultGitignoreEntries(sourceDir, { keepExisting: true });
      if (root) {
        write(sourceDir, '.env.example', 'template');
      }
      write(sourceDir, 'apps/web/.env.example', 'template');

      const result = mergeIntoTarget(sourceDir, targetDir);

      expect(result.written).toEqual(root ? ['.env.example', 'apps'] : ['apps']);
      expect(visibleFiles('*.env.example')).toEqual(
        root ? ['.env.example', 'apps/web/.env.example'] : ['apps/web/.env.example'],
      );
    },
  );

  it('does not broaden a root-only exception when adding the default dotenv rules', () => {
    write(sourceDir, '.gitignore', '!/.env.example\n');
    write(sourceDir, '.env.example', 'template');
    write(sourceDir, 'apps/web/.env.example', 'template');
    write(targetDir, '.gitignore', '.env*\n');
    execFileSync('git', ['init', '-q'], { cwd: targetDir });
    ensureDefaultGitignoreEntries(sourceDir, { keepExisting: true });

    mergeIntoTarget(sourceDir, targetDir);

    expect(visibleFiles('*.env.example')).toEqual(['.env.example']);
  });

  it('scopes bare names to their ignore file and escapes generated path components', () => {
    write(sourceDir, 'app/.gitignore', '*.local\n!keep.local\n!/root.local\n');
    write(sourceDir, 'app/[test]/keep.local', 'template');
    write(sourceDir, 'app/[test]/root.local', 'template');
    write(sourceDir, 'other/keep.local', 'template');
    write(targetDir, 'app/t/keep.local', 'mine');

    mergeIntoTarget(sourceDir, targetDir);

    expect(read(targetDir, 'app/.gitignore')).toBe('*.local\n!/\\[test]/keep.local\n');
  });

  it('filters a new .gitignore in an existing directory without losing comments or line endings', () => {
    write(
      sourceDir,
      '.gitignore',
      '# local\r\n*.local\r\n!keep.local\r\n!new.local\t\r\n!new.local\r\n',
    );
    write(sourceDir, 'new.local', 'template');
    write(targetDir, 'keep.local', 'mine');

    const result = mergeIntoTarget(sourceDir, targetDir);
    expect(result.written).toContain('.gitignore');
    expect(result.gitignorePatterns).toEqual([]);
    expect(read(targetDir, '.gitignore')).toBe('# local\r\n*.local\r\n!/new.local\r\n');
  });

  it('checks negations against the directory of a nested .gitignore', () => {
    write(sourceDir, 'app/.gitignore', '*.local\n!keep.local\n!new.local\n');
    write(sourceDir, 'app/new.local', 'template');
    write(targetDir, 'app/.gitignore', '');
    write(targetDir, 'app/keep.local', 'mine');

    expect(mergeIntoTarget(sourceDir, targetDir).gitignorePatterns).toEqual([
      { path: 'app/.gitignore', patterns: ['*.local', '!/new.local'] },
    ]);
  });

  it.skipIf(process.platform === 'win32')('does not follow a symlink in the target', () => {
    const outsideDir = path.join(rootDir, 'outside');
    fs.mkdirSync(outsideDir);
    fs.mkdirSync(targetDir);
    fs.symlinkSync(outsideDir, path.join(targetDir, 'src'));
    write(sourceDir, 'src/main.ts', 'template');

    expect(mergeIntoTarget(sourceDir, targetDir).skipped).toEqual(['src']);
    expect(fs.readdirSync(outsideDir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('keeps the file mode of copied files', () => {
    write(sourceDir, 'bin/run.sh', '#!/bin/sh\n');
    fs.chmodSync(path.join(sourceDir, 'bin/run.sh'), 0o755);

    mergeIntoTarget(sourceDir, targetDir);

    expect(fs.statSync(path.join(targetDir, 'bin/run.sh')).mode & 0o777).toBe(0o755);
  });
});

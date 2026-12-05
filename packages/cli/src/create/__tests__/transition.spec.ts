import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  parseGitStatus,
  parseTreeChanges,
  restoreChanges,
  snapshotTree,
  treeChanges,
  withGitConfig,
} from '../transition.ts';

function gitIn(dir: string, args: Array<string>) {
  const result = spawnSync(
    'git',
    [
      '-c',
      'user.name=vp',
      '-c',
      'user.email=vp@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd: dir, encoding: 'utf8' },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

describe('parseGitStatus', () => {
  it('parses NUL-separated porcelain entries', () => {
    const output = [
      ' M package.json',
      '?? .vscode/extensions.json',
      ' D old config.json',
      'R  tsconfig.base.json',
      'tsconfig.json',
      '',
    ].join('\0');

    expect(parseGitStatus(output)).toEqual([
      { code: ' M', path: 'package.json' },
      { code: '??', path: '.vscode/extensions.json' },
      { code: ' D', path: 'old config.json' },
      { code: 'R ', path: 'tsconfig.base.json', originalPath: 'tsconfig.json' },
    ]);
  });

  it('returns no entries for a clean tree', () => {
    expect(parseGitStatus('')).toEqual([]);
  });
});

describe('parseTreeChanges', () => {
  it('parses NUL-separated diff-tree name-status entries', () => {
    const output = [
      'M',
      'package.json',
      'A',
      '.vscode/extensions.json',
      'D',
      'old config.json',
      '',
    ].join('\0');

    expect(parseTreeChanges(output)).toEqual([
      { status: 'M', path: 'package.json' },
      { status: 'A', path: '.vscode/extensions.json' },
      { status: 'D', path: 'old config.json' },
    ]);
  });

  it('returns no changes for identical trees', () => {
    expect(parseTreeChanges('')).toEqual([]);
  });
});

describe('withGitConfig', () => {
  it('appends to git config entries from the environment', () => {
    expect(withGitConfig({ PATH: '/bin' }, 'core.hooksPath', '/tmp/hooks')).toEqual({
      PATH: '/bin',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/tmp/hooks',
    });
    expect(
      withGitConfig(
        { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'test' },
        'core.hooksPath',
        '/tmp/hooks',
      ),
    ).toMatchObject({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_KEY_1: 'core.hooksPath',
      GIT_CONFIG_VALUE_1: '/tmp/hooks',
    });
  });
});

describe('tree snapshots', () => {
  it('detect and restore generator changes on top of uncommitted edits', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-snapshot-'));
    try {
      gitIn(dir, ['init', '-q']);
      // Windows runners set core.autocrlf, which checks files out with CRLF.
      gitIn(dir, ['config', 'core.autocrlf', 'false']);
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}\n');
      fs.writeFileSync(path.join(dir, 'removed.txt'), 'keep\n');
      gitIn(dir, ['add', '-A']);
      gitIn(dir, ['commit', '-qm', 'init']);
      // Uncommitted edits, as with --allow-dirty.
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{ "dirty": true }\n');
      fs.writeFileSync(path.join(dir, 'notes.md'), 'draft\n');

      const before = await snapshotTree(dir);
      // The generator overwrites a dirty file, adds a nested file, and deletes a file.
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{ "generated": true }\n');
      fs.mkdirSync(path.join(dir, '.vscode/nested'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.vscode/nested/settings.json'), '{}\n');
      fs.rmSync(path.join(dir, 'removed.txt'));
      const after = await snapshotTree(dir);

      const changes = await treeChanges(dir, before, after);
      expect(changes).toEqual([
        { status: 'A', path: '.vscode/nested/settings.json' },
        { status: 'D', path: 'removed.txt' },
        { status: 'M', path: 'tsconfig.json' },
      ]);

      await restoreChanges(dir, before, changes);
      expect(fs.readFileSync(path.join(dir, 'tsconfig.json'), 'utf8')).toBe('{ "dirty": true }\n');
      expect(fs.readFileSync(path.join(dir, 'notes.md'), 'utf8')).toBe('draft\n');
      expect(fs.readFileSync(path.join(dir, 'removed.txt'), 'utf8')).toBe('keep\n');
      expect(fs.existsSync(path.join(dir, '.vscode'))).toBe(false);
      // The snapshots leave the real index unchanged.
      expect(gitIn(dir, ['status', '--porcelain'])).toBe(' M tsconfig.json\n?? notes.md\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

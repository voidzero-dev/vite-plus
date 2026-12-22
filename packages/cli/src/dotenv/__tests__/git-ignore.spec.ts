import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ignoredFiles, includeSchemaInGit } from '../git-ignore.ts';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-git-'));
  // A Git hook that runs these tests sets variables for its own repository.
  for (const name of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_PREFIX']) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function createRepository(ignore: string) {
  spawnSync('git', ['init', '--quiet'], { cwd: dir });
  fs.writeFileSync(path.join(dir, '.gitignore'), ignore);
}

function readIgnore(): string {
  return fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
}

describe('ignoredFiles', () => {
  it('lists the files that Git ignores', () => {
    createRepository('*.local\n');
    expect(ignoredFiles(dir, ['.env', '.env.local'])).toEqual(new Set(['.env.local']));
    expect(ignoredFiles(dir, ['.env'])).toEqual(new Set());
  });

  it('has no answer outside a repository', () => {
    expect(ignoredFiles(dir, ['.env.local'])).toBeUndefined();
  });
});

describe('includeSchemaInGit', () => {
  it('includes a schema that a rule for env files matches', () => {
    createRepository('node_modules\n.env*');
    expect(includeSchemaInGit(dir)).toEqual({ status: 'included' });
    expect(readIgnore()).toBe('node_modules\n.env*\n!.env.schema\n');
    expect(includeSchemaInGit(dir)).toEqual({ status: 'visible' });
  });

  it('keeps the line breaks of the file', () => {
    createRepository('.env.*\r\n');
    includeSchemaInGit(dir);
    expect(readIgnore()).toBe('.env.*\r\n!.env.schema\r\n');
  });

  it('adds a .gitignore for a rule of the repository root', () => {
    createRepository('.env*\n');
    const app = path.join(dir, 'app');
    fs.mkdirSync(app);
    expect(includeSchemaInGit(app)).toEqual({ status: 'included' });
    expect(fs.readFileSync(path.join(app, '.gitignore'), 'utf8')).toBe('!.env.schema\n');
    expect(readIgnore()).toBe('.env*\n');
  });

  it('changes nothing when a line does not help, and names the rule', () => {
    createRepository('app/\n');
    const app = path.join(dir, 'app');
    fs.mkdirSync(app);
    expect(includeSchemaInGit(app)).toEqual({
      status: 'ignored',
      rule: expect.stringMatching(/\.gitignore:1:app\/$/),
    });
    expect(fs.readdirSync(app)).toEqual([]);
  });

  it('changes nothing outside a repository', () => {
    fs.writeFileSync(path.join(dir, '.gitignore'), '.env*\n');
    expect(includeSchemaInGit(dir)).toEqual({ status: 'visible' });
    expect(readIgnore()).toBe('.env*\n');
  });
});

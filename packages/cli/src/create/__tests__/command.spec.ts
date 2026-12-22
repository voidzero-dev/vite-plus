import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { runCommand as runCommandImplementation } from '../../../binding/index.js';

const { mockRunCommand } = vi.hoisted(() => ({
  mockRunCommand: vi.fn<typeof runCommandImplementation>(),
}));

vi.mock('../../../binding/index.js', () => ({
  runCommand: mockRunCommand,
}));

const { prependToPathToEnvs, runCommandAndDetectProjectDir } = await import('../command.ts');

const tempDirs: Array<string> = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-create-command-'));
  tempDirs.push(dir);
  return dir;
}

describe('runCommandAndDetectProjectDir', () => {
  beforeEach(() => {
    mockRunCommand.mockReset();
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects a project created in the current directory', async () => {
    mockRunCommand.mockResolvedValueOnce({
      exitCode: 0,
      pathAccesses: {
        'package.json': { read: false, write: true, readDir: false },
      },
    });

    const result = await runCommandAndDetectProjectDir({
      command: 'node',
      args: ['create.js'],
      cwd: '/tmp/workspace',
      envs: {},
    });

    expect(result).toEqual({ exitCode: 0, projectDir: '.' });
  });

  it.each([
    ['examples/old-package.json', undefined],
    ['app/node_modules/dep/package.json', undefined],
    ['node_modules-demo/package.json', 'node_modules-demo'],
  ])('detects the project directory for a write to %s', async (filePath, projectDir) => {
    mockRunCommand.mockResolvedValueOnce({
      exitCode: 0,
      pathAccesses: {
        [filePath]: { read: false, write: true, readDir: false },
      },
    });

    const result = await runCommandAndDetectProjectDir({
      command: 'node',
      args: ['create.js'],
      cwd: '/tmp/workspace',
      envs: {},
    });

    expect(result.projectDir).toBe(projectDir);
  });

  it('prefers a generated child directory over the current directory', async () => {
    mockRunCommand.mockResolvedValueOnce({
      exitCode: 0,
      pathAccesses: {
        'package.json': { read: false, write: true, readDir: false },
        'my-app/package.json': { read: false, write: true, readDir: false },
      },
    });

    const result = await runCommandAndDetectProjectDir({
      command: 'node',
      args: ['create.js'],
      cwd: '/tmp/workspace',
      envs: {},
    });

    expect(result).toEqual({ exitCode: 0, projectDir: 'my-app' });
  });

  it('returns the parent directory when the project is created at that parent root', async () => {
    const cwd = makeTempDir();
    mockRunCommand.mockResolvedValueOnce({
      exitCode: 0,
      pathAccesses: {
        'package.json': { read: false, write: true, readDir: false },
      },
    });

    const result = await runCommandAndDetectProjectDir(
      {
        command: 'node',
        args: ['create.js'],
        cwd,
        envs: {},
      },
      'apps',
    );

    expect(result).toEqual({ exitCode: 0, projectDir: 'apps' });
    expect(mockRunCommand).toHaveBeenCalledWith({
      binName: 'node',
      args: ['create.js'],
      envs: {},
      cwd: path.join(cwd, 'apps'),
    });
  });
});

function joinDirs(...dirs: Array<string>) {
  return dirs.join(path.delimiter);
}

describe('prependToPathToEnvs', () => {
  const [node, system, added] = ['node', 'system', 'added'].map((dir) => path.resolve('/', dir));

  it.each([
    ['adds a new directory', added, undefined, joinDirs(added, node, system)],
    // The directory of a system package manager can also contain another Node.js.
    ['keeps the position of a listed directory', system, undefined, joinDirs(node, system)],
    ['moves a listed directory on request', system, { moveToFront: true }, joinDirs(system, node)],
  ])('%s', (_, dir, options, expected) => {
    expect(prependToPathToEnvs(dir, { Path: joinDirs(node, system) }, options)).toEqual({
      Path: expected,
    });
  });
});

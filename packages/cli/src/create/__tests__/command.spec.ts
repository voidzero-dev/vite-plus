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

function project(dir: string) {
  return { exitCode: 0, projectDir: path.join('packages', dir) };
}

describe('runCommandAndDetectProjectDir', () => {
  beforeEach(() => {
    mockRunCommand.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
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

  describe('with existing directories in the parent directory', () => {
    let packagesDir: string;

    beforeEach(() => {
      packagesDir = path.join(makeTempDir(), 'packages');
      fs.mkdirSync(packagesDir);
    });

    function writePackageJson(dir: string, name = dir) {
      fs.mkdirSync(path.join(packagesDir, dir), { recursive: true });
      fs.writeFileSync(path.join(packagesDir, dir, 'package.json'), JSON.stringify({ name }));
    }

    function replacePackageJson(dir: string, name = dir) {
      // Keep the old file elsewhere, or the file system can use its inode for the new file.
      fs.renameSync(
        path.join(packagesDir, dir, 'package.json'),
        path.join(packagesDir, `old-${dir}-package.json`),
      );
      writePackageJson(dir, name);
    }

    /** Run `template`, which writes the `package.json` of each directory in `writtenDirs`. */
    async function detectProject(
      writtenDirs: Array<string>,
      template: () => void,
      requestedDir?: string,
    ) {
      mockRunCommand.mockImplementationOnce(async () => {
        template();
        return {
          exitCode: 0,
          pathAccesses: Object.fromEntries(
            writtenDirs.map((dir) => [
              `${dir}/package.json`,
              { read: false, write: true, readDir: false },
            ]),
          ),
        };
      });
      return await runCommandAndDetectProjectDir(
        { command: 'node', args: ['create.js'], cwd: path.dirname(packagesDir), envs: {} },
        'packages',
        requestedDir,
      );
    }

    it('detects a project in a directory that had no package.json', async () => {
      // The state after `Remove existing files and continue`, which keeps the directory.
      fs.mkdirSync(path.join(packagesDir, 'my-app', '.git'), { recursive: true });

      expect(await detectProject(['my-app'], () => writePackageJson('my-app'))).toEqual(
        project('my-app'),
      );
    });

    it('ignores an existing package that the template edits', async () => {
      writePackageJson('ui');

      expect(await detectProject(['ui'], () => writePackageJson('ui', 'edited-ui'), 'ui')).toEqual({
        exitCode: 0,
      });
    });

    // The binding returns the paths in a random order.
    describe.each([
      ['in order', (dirs: Array<string>) => dirs],
      ['in reverse order', (dirs: Array<string>) => dirs.toReversed()],
    ])('with writes %s', (_, order) => {
      it.each(['my-app', './my-app/'])('detects the replaced package %s', async (requestedDir) => {
        writePackageJson('my-app', 'old-app');
        writePackageJson('ui');

        expect(
          await detectProject(
            order(['ui', 'my-app', 'my-app/examples/basic', 'my-app-e2e']),
            () => {
              replacePackageJson('ui', 'edited-ui');
              replacePackageJson('my-app');
              writePackageJson('my-app/examples/basic');
              writePackageJson('my-app-e2e');
            },
            requestedDir,
          ),
        ).toEqual(project('my-app'));
      });

      it.each([
        ['edits', () => writePackageJson('ui', 'edited-ui')],
        ['replaces', () => replacePackageJson('ui', 'edited-ui')],
      ])('prefers a new package when the template also %s a sibling', async (__, changeUi) => {
        writePackageJson('ui');

        expect(
          await detectProject(order(['ui', 'feature/web']), () => {
            changeUi();
            writePackageJson('feature/web');
          }),
        ).toEqual(project('feature/web'));
      });

      it.each([undefined, '--overwrite', 'other'])(
        'does not select a replaced package for the target %s',
        async (requestedDir) => {
          writePackageJson('my-app');
          writePackageJson('ui');

          expect(
            await detectProject(
              order(['ui', 'my-app', 'my-app/examples/basic']),
              () => {
                replacePackageJson('ui', 'edited-ui');
                replacePackageJson('my-app');
                writePackageJson('my-app/examples/basic');
              },
              requestedDir,
            ),
          ).toEqual({
            exitCode: 0,
            replacedDirs: [path.join('packages', 'my-app'), path.join('packages', 'ui')],
          });
        },
      );

      it('ignores an existing directory that it cannot read', async () => {
        const packageJson = path.join(packagesDir, 'private', 'package.json');
        fs.mkdirSync(path.dirname(packageJson));
        const { lstatSync } = fs;
        // A mock also covers Windows and the root user, which can read each directory.
        vi.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
          if (file === packageJson) {
            throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          }
          return lstatSync(file, options);
        });

        expect(
          await detectProject(order(['private', 'my-app']), () => writePackageJson('my-app')),
        ).toEqual(project('my-app'));
      });
    });
  });
});

function joinDirs(...dirs: Array<string>) {
  return dirs.join(path.delimiter);
}

describe('prependToPathToEnvs', () => {
  const [node, system, added] = ['node', 'system', 'added'].map((dir) => path.resolve('/', dir));

  it.each([
    ['adds a new directory', added, joinDirs(added, node, system)],
    // The directory of a system package manager can also contain another Node.js.
    ['keeps the position of a listed directory', system, joinDirs(node, system)],
  ])('%s', (_, dir, expected) => {
    expect(prependToPathToEnvs(dir, { Path: joinDirs(node, system) })).toEqual({
      Path: expected,
    });
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RunCommandOptions } from '../../utils/command.ts';
import { runCommandSilently } from '../../utils/command.ts';
import { readJsonFile, writeJsonFile } from '../../utils/json.ts';
import { resolveTemplateRelease } from '../template-release.ts';
import { makeWorkspaceInfo } from './workspace-fixture.ts';

vi.mock(import('../../utils/command.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  runCommandSilently: vi.fn<typeof runCommandSilently>(),
}));

let rootDir: string;
/** The files that the package manager finds in its directory. */
let files: Record<string, string> = {};

const workspace = (packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun', version: string) =>
  makeWorkspaceInfo(rootDir, {
    isMonorepo: false,
    packageManager,
    packageManagerVersion: version,
  });

/** Save `version` for the requested package, like a package manager does. */
function mockAdd(version: string | undefined) {
  vi.mocked(runCommandSilently).mockImplementation(async ({ args, cwd }: RunCommandOptions) => {
    files = Object.fromEntries(
      fs.readdirSync(cwd).map((file) => [file, fs.readFileSync(path.join(cwd, file), 'utf8')]),
    );
    const specifier = args.at(-1) ?? '';
    if (version !== undefined) {
      const file = path.join(cwd, 'package.json');
      const name = specifier.slice(0, specifier.lastIndexOf('@'));
      writeJsonFile(file, { ...readJsonFile(file), dependencies: { [name]: version } });
    }
    return {
      exitCode: version === undefined ? 1 : 0,
      stdout: Buffer.from(''),
      stderr: Buffer.from(''),
    };
  });
}

const listeners = () =>
  ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP'].map((event) => process.listenerCount(event));

const lastCommand = () => {
  const options = vi.mocked(runCommandSilently).mock.lastCall?.[0];
  if (!options) {
    throw new Error('no command ran');
  }
  return options;
};

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-template-release-'));
  files = {};
  vi.mocked(runCommandSilently).mockReset();
});

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
});

describe('resolveTemplateRelease', () => {
  it.each([
    ['create-app', 'create-app@latest', 'create-app@1.0.0'],
    ['@scope/create-app', '@scope/create-app@latest', '@scope/create-app@1.0.0'],
    ['@scope/create-app@next', '@scope/create-app@next', '@scope/create-app@1.0.0'],
  ])(
    'returns the version that the package manager selects for %s',
    async (template, tag, exact) => {
      mockAdd('1.0.0');

      expect(await resolveTemplateRelease(template, workspace('pnpm', '12.30.1'), {})).toBe(exact);
      const { args, cwd, envs } = lastCommand();
      expect(args.slice(1)).toEqual(['add', '--save-prod', '--save-exact', '--lockfile-only', tag]);
      expect(envs.VP_PACKAGE_MANAGER).toBe('pnpm@12.30.1');
      expect(envs.PNPM_CONFIG_LOCKFILE).toBe('true');
      expect(files).toEqual({ 'package.json': '{\n  "private": true\n}\n' });
      expect(fs.existsSync(cwd)).toBe(false);
    },
  );

  // `vp dlx` runs `npx` for Yarn Classic.
  it('asks npm for Yarn Classic', async () => {
    mockAdd('1.0.0');

    expect(await resolveTemplateRelease('create-app', workspace('yarn', '1.22.22'), {})).toBe(
      'create-app@1.0.0',
    );
    expect(lastCommand()).toMatchObject({
      command: 'npm',
      args: ['install', '--save', '--save-exact', '--package-lock-only', 'create-app@latest'],
    });
  });

  it.each(['package.json', 'node_modules'])(
    'uses the .npmrc next to %s in a parent directory',
    async (marker) => {
      const cwd = path.join(rootDir, 'examples/deep');
      fs.mkdirSync(cwd, { recursive: true });
      fs.writeFileSync(path.join(rootDir, 'examples/.npmrc'), 'before=2020-01-01\n');
      fs.writeFileSync(path.join(rootDir, '.npmrc'), 'before=2026-01-01\n');
      fs.writeFileSync(path.join(rootDir, marker), '{}');
      mockAdd('1.0.0');
      const workspaceInfo = { ...workspace('npm', '12.2.3'), rootDir: cwd };
      await resolveTemplateRelease('create-app', workspaceInfo, {});

      expect(files['.npmrc']).toBe('before=2026-01-01\n');
    },
  );

  it.each([
    ['the closest lockfile', 'yarn.lock', 'app'],
    ['the outermost package.json', 'package.json', '.'],
  ])('uses the .yarnrc.yml next to %s', async (_, marker, project) => {
    const cwd = path.join(rootDir, 'app/examples');
    fs.mkdirSync(cwd, { recursive: true });
    const settings = {
      npmMinimalAgeGate: '7d',
      cacheFolder: './cache',
      yarnPath: '.yarn/releases/yarn.cjs',
      plugins: ['.yarn/plugins/a.cjs', { path: '.yarn/plugins/b.cjs', spec: 'b' }],
    };
    for (const directory of ['app', '.']) {
      fs.writeFileSync(path.join(rootDir, directory, 'package.json'), '{}');
      writeJsonFile(path.join(rootDir, directory, '.yarnrc.yml'), {
        ...settings,
        httpProxy: directory,
      });
    }
    fs.writeFileSync(path.join(rootDir, 'app', marker), '{}');
    mockAdd('1.0.0');
    const workspaceInfo = { ...workspace('yarn', '4.19.0'), rootDir: cwd };
    await resolveTemplateRelease('create-app', workspaceInfo, {});

    expect(files['yarn.lock']).toBe('');
    const resolve = (file: string) => path.join(rootDir, project, file);
    expect(JSON.parse(files['.yarnrc.yml'] ?? '')).toEqual({
      ...settings,
      httpProxy: project,
      yarnPath: resolve('.yarn/releases/yarn.cjs'),
      plugins: [
        resolve('.yarn/plugins/a.cjs'),
        { path: resolve('.yarn/plugins/b.cjs'), spec: 'b' },
      ],
    });
  });

  it('uses no project settings for Bun, like `bunx`', async () => {
    fs.writeFileSync(path.join(rootDir, 'package.json'), '{}');
    fs.writeFileSync(path.join(rootDir, '.npmrc'), 'registry=https://example.com\n');
    fs.writeFileSync(path.join(rootDir, 'bunfig.toml'), '');
    mockAdd('1.0.0');
    await resolveTemplateRelease('create-app', workspace('bun', '1.5.0'), {});

    expect(Object.keys(files)).toEqual(['package.json']);
  });

  it('removes the settings when the process stops', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      // The listeners that the lookup added are the last ones.
      process.listeners('exit').at(-1)?.(Number(code));
      throw new Error('stopped');
    });
    const before = listeners();
    let during: Array<number> = [];
    let hasSettings = true;
    vi.mocked(runCommandSilently).mockImplementation(async ({ cwd }) => {
      during = listeners();
      try {
        process.listeners('SIGINT').at(-1)?.('SIGINT');
      } finally {
        hasSettings = fs.existsSync(cwd);
      }
      throw new Error('the process continued');
    });
    await resolveTemplateRelease('create-app', workspace('pnpm', '12.30.1'), {});
    const exitCodes = exit.mock.calls.flat();
    exit.mockRestore();

    expect(during).toEqual(before.map((count) => count + 1));
    expect(exitCodes).toEqual([130]);
    expect(hasSettings).toBe(false);
    expect(listeners()).toEqual(before);
  });

  // On Windows, a package manager that still runs after a timeout locks its directory.
  it('returns the version when the directory cannot be removed', async () => {
    mockAdd('1.0.0');
    const rmSync = vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw new Error('EBUSY: resource busy or locked');
    });
    const release = await resolveTemplateRelease('create-app', workspace('npm', '12.2.3'), {});
    rmSync.mockRestore();
    fs.rmSync(lastCommand().cwd, { recursive: true });

    expect(release).toBe('create-app@1.0.0');
  });

  it('uses the package manager settings of the current directory', async () => {
    fs.writeFileSync(path.join(rootDir, '.npmrc'), 'before=2026-01-01\n');
    fs.writeFileSync(path.join(rootDir, 'README.md'), '');
    mockAdd('1.0.0');
    await resolveTemplateRelease('create-app', workspace('pnpm', '12.30.1'), {});

    expect(Object.keys(files).toSorted()).toEqual(['.npmrc', 'package.json']);
    expect(files['.npmrc']).toBe('before=2026-01-01\n');
  });

  // The template can need another Node.js, and its download can need options of the user.
  it('accepts a template that excludes the current Node.js, and keeps the environment', async () => {
    mockAdd('1.0.0');
    const envs = { PATH: '/usr/bin', NODE_OPTIONS: '--use-system-ca' };
    await resolveTemplateRelease('create-app', workspace('npm', '12.2.3'), envs);

    expect(lastCommand().envs).toEqual({
      PATH: '/usr/bin',
      NODE_OPTIONS: '--use-system-ca',
      VP_PACKAGE_MANAGER: 'npm@12.2.3',
      NPM_CONFIG_ENGINE_STRICT: 'false',
      PNPM_CONFIG_ENGINE_STRICT: 'false',
    });
  });

  // The package manager runs in another directory, so `--require ./preload.js` fails there.
  it('tries again without NODE_OPTIONS', async () => {
    mockAdd('1.0.0');
    vi.mocked(runCommandSilently).mockImplementationOnce(async () => ({
      exitCode: 1,
      stdout: Buffer.from(''),
      stderr: Buffer.from(''),
    }));
    const envs = { NODE_OPTIONS: '--require ./preload.js' };

    expect(await resolveTemplateRelease('create-app', workspace('npm', '12.2.3'), envs)).toBe(
      'create-app@1.0.0',
    );
    expect(runCommandSilently).toHaveBeenCalledTimes(2);
    expect(lastCommand().envs.NODE_OPTIONS).toBeUndefined();
  });

  it('runs no command for an exact version', async () => {
    expect(
      await resolveTemplateRelease('create-app@1.0.0', workspace('pnpm', '12.30.1'), {}),
    ).toBeUndefined();
    expect(runCommandSilently).not.toHaveBeenCalled();
  });

  it.each([
    ['the package manager fails', undefined],
    ['the package manager saves no exact version', 'catalog:'],
  ])('returns nothing when %s', async (_, version) => {
    mockAdd(version);

    expect(
      await resolveTemplateRelease('create-app', workspace('pnpm', '12.30.1'), {}),
    ).toBeUndefined();
    expect(fs.existsSync(lastCommand().cwd)).toBe(false);
  });
});

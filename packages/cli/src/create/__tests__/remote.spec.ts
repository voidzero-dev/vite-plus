import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { runCommand as runCommandImplementation } from '../../utils/command.ts';
import { runCommandSilently } from '../../utils/command.ts';
import { readJsonFile } from '../../utils/json.ts';
import type { checkNpmPackageExists } from '../../utils/package.ts';
import { runCommandAndDetectProjectDir } from '../command.ts';
import { executeRemoteTemplate, runRemoteTemplateCommand } from '../templates/remote.ts';
import type { TemplateInfo } from '../templates/types.ts';
import { makeWorkspaceInfo } from './workspace-fixture.ts';

vi.mock(import('../../utils/package.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  checkNpmPackageExists: vi.fn<typeof checkNpmPackageExists>(async () => true),
}));

vi.mock(import('../command.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  runCommandAndDetectProjectDir: vi.fn<typeof runCommandAndDetectProjectDir>(),
}));

vi.mock(import('../../utils/command.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  runCommand: vi.fn<typeof runCommandImplementation>(),
  runCommandSilently: vi.fn<typeof runCommandSilently>(async () => ({
    exitCode: 0,
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
  })),
}));

describe('executeRemoteTemplate', () => {
  const projectDir = 'apps/web';
  const workspaceConfig = 'allowBuilds:\n  esbuild: true\n  lightningcss: true\npackages:\n  - .\n';
  const npmrc = 'ignore-workspace-root-check=true\n';
  let root: string;
  let project: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-create-remote-'));
    project = path.join(root, projectDir);
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(
      path.join(project, 'package.json'),
      JSON.stringify({ pnpm: { onlyBuiltDependencies: ['esbuild', 'lightningcss'] } }),
    );
    vi.mocked(runCommandAndDetectProjectDir).mockResolvedValue({ exitCode: 0, projectDir });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const create = (isMonorepo = true) =>
    executeRemoteTemplate(
      makeWorkspaceInfo(root, { isMonorepo }),
      { command: 'create-example', args: ['web'], envs: {}, type: 'remote' },
      { silent: true },
    );

  it('removes standalone pnpm settings from a new workspace member', async () => {
    const rootConfig = 'packages:\n  - apps/*\n';
    fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), rootConfig);
    fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), workspaceConfig);
    fs.writeFileSync(path.join(project, '.npmrc'), npmrc);

    await create();

    expect(fs.existsSync(path.join(project, 'pnpm-workspace.yaml'))).toBe(false);
    expect(fs.existsSync(path.join(project, '.npmrc'))).toBe(false);
    expect(readJsonFile(path.join(project, 'package.json'))).not.toHaveProperty('pnpm');
    expect(fs.readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8')).toBe(rootConfig);
  });

  it('preserves other package settings when removing the standalone pnpm configuration', async () => {
    const registry = '@scope:registry=https://registry.example.test/\n';
    fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), workspaceConfig);
    fs.writeFileSync(path.join(project, '.npmrc'), npmrc + registry);
    fs.writeFileSync(
      path.join(project, 'package.json'),
      JSON.stringify({
        pnpm: { onlyBuiltDependencies: ['esbuild'], overrides: { react: '19.0.0' } },
      }),
    );

    await create();

    expect(fs.readFileSync(path.join(project, '.npmrc'), 'utf8')).toBe(registry);
    expect(readJsonFile(path.join(project, 'package.json')).pnpm).toEqual({
      overrides: { react: '19.0.0' },
    });
  });

  it.each([
    ['a standalone project', false, workspaceConfig],
    ['a nested workspace', true, workspaceConfig.replace('  - .', '  - packages/*')],
  ] as const)('preserves the scaffold settings for %s', async (_, isMonorepo, yaml) => {
    fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), yaml);
    fs.writeFileSync(path.join(project, '.npmrc'), npmrc);

    await create(isMonorepo);

    expect(fs.readFileSync(path.join(project, 'pnpm-workspace.yaml'), 'utf8')).toBe(yaml);
    expect(fs.readFileSync(path.join(project, '.npmrc'), 'utf8')).toBe(npmrc);
    expect(readJsonFile(path.join(project, 'package.json'))).toHaveProperty(
      'pnpm.onlyBuiltDependencies',
      ['esbuild', 'lightningcss'],
    );
  });
});

describe('runRemoteTemplateCommand', () => {
  // `vp dlx` resolves the selected package manager itself, so a Vite+ shim earlier on PATH cannot replace it.
  // An older global `vp` in VP_CLI_BIN must not run it, so this package's CLI runs on the current Node.js.
  it("runs the template through this package's vp dlx with the selected package manager", async () => {
    vi.stubEnv('VP_CLI_BIN', '/old/global/vp');
    const workspaceInfo = makeWorkspaceInfo('/workspace', {
      packageManager: 'pnpm',
      packageManagerVersion: '10.32.0',
    });
    const templateInfo = {
      command: 'create-foo',
      args: ['app'],
      envs: {},
      type: 'remote',
    } satisfies TemplateInfo;

    await runRemoteTemplateCommand(workspaceInfo, '/workspace', templateInfo, false, true);
    vi.unstubAllEnvs();

    expect(runCommandSilently).toHaveBeenLastCalledWith({
      command: process.execPath,
      args: [fileURLToPath(import.meta.resolve('vite-plus/bin')), 'dlx', '--', 'create-foo', 'app'],
      cwd: '/workspace',
      envs: { VP_PACKAGE_MANAGER: 'pnpm@10.32.0' },
    });
  });

  // The generator may run inside the new workspace, whose registry could resolve a tag differently.
  it('forwards the resolved override instead of the tag the user gave', async () => {
    const workspaceInfo = makeWorkspaceInfo('/workspace', {
      packageManager: 'pnpm',
      packageManagerVersion: '10.18.0',
      packageManagerOverride: 'pnpm@10.18.0+sha512.abc',
    });
    const templateInfo = {
      command: 'create-foo',
      args: [],
      envs: { VP_PACKAGE_MANAGER: 'pnpm@latest+sha512.abc' },
      type: 'remote',
    } satisfies TemplateInfo;

    await runRemoteTemplateCommand(workspaceInfo, '/workspace', templateInfo, false, true);

    expect(runCommandSilently).toHaveBeenLastCalledWith(
      expect.objectContaining({ envs: { VP_PACKAGE_MANAGER: 'pnpm@10.18.0+sha512.abc' } }),
    );
  });
});

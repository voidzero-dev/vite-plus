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

vi.mock(import('../command.ts'), () => ({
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
  const rootConfig = '# Workspace members\npackages:\n  - apps/*\n';
  const workspaceConfig = 'allowBuilds:\n  esbuild: true\n  lightningcss: true\npackages:\n  - .\n';
  const cloudflareConfig = 'allowBuilds:\n  esbuild: true\n  workerd: true\npackages:\n  - .\n';
  const npmrc = 'ignore-workspace-root-check=true\n';
  const lockfile = 'lockfileVersion: "9.0"\n';
  let root: string;
  let project: string;
  let rootWorkspacePath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-create-remote-'));
    project = path.join(root, projectDir);
    rootWorkspacePath = path.join(root, 'pnpm-workspace.yaml');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(rootWorkspacePath, rootConfig);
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
    const rootWithApprovals = `${rootConfig}\nallowBuilds:\n  esbuild: true # Build tools\n  lightningcss: true\n`;
    fs.writeFileSync(rootWorkspacePath, rootWithApprovals);
    fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), workspaceConfig);
    fs.writeFileSync(path.join(project, '.npmrc'), npmrc);
    fs.writeFileSync(path.join(project, 'pnpm-lock.yaml'), lockfile);
    const rootLockPath = path.join(root, 'pnpm-lock.yaml');
    fs.writeFileSync(rootLockPath, lockfile);

    await create();

    expect(fs.existsSync(path.join(project, 'pnpm-workspace.yaml'))).toBe(false);
    expect(fs.existsSync(path.join(project, 'pnpm-lock.yaml'))).toBe(false);
    expect(fs.readFileSync(rootLockPath, 'utf8')).toBe(lockfile);
    expect(fs.existsSync(path.join(project, '.npmrc'))).toBe(false);
    expect(readJsonFile(path.join(project, 'package.json'))).not.toHaveProperty('pnpm');
    expect(fs.readFileSync(rootWorkspacePath, 'utf8')).toBe(rootWithApprovals);
  });

  it('adds the Cloudflare scaffold build approvals to the root workspace', async () => {
    fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), cloudflareConfig);

    await create();

    expect(fs.readFileSync(rootWorkspacePath, 'utf8')).toBe(
      `${rootConfig}allowBuilds:\n  esbuild: true\n  workerd: true\n`,
    );
    expect(fs.existsSync(path.join(project, 'pnpm-workspace.yaml'))).toBe(false);
  });

  it('merges an allowBuilds-only configuration from Create Cloudflare', async () => {
    const configPath = path.join(project, 'pnpm-workspace.yaml');
    fs.writeFileSync(
      configPath,
      '# Approve native builds\nallowBuilds:\n  esbuild: true\n  workerd: true\n',
    );
    const virtualStorePath = path.join(project, 'node_modules', '.pnpm');
    fs.mkdirSync(virtualStorePath, { recursive: true });

    await create();

    expect(fs.readFileSync(rootWorkspacePath, 'utf8')).toBe(
      `${rootConfig}allowBuilds:\n  esbuild: true\n  workerd: true\n`,
    );
    expect(fs.existsSync(configPath)).toBe(false);
    expect(fs.existsSync(virtualStorePath)).toBe(true);
  });

  it('merges both approval fields from a Hono scaffold and honors explicit decisions', async () => {
    const configPath = path.join(project, 'pnpm-workspace.yaml');
    fs.writeFileSync(
      configPath,
      'onlyBuiltDependencies:\n  - esbuild\n  - workerd\nallowBuilds:\n  esbuild: false\n',
    );

    await create();

    expect(fs.readFileSync(rootWorkspacePath, 'utf8')).toBe(
      `${rootConfig}allowBuilds:\n  esbuild: false\n  workerd: true\n`,
    );
    expect(fs.existsSync(configPath)).toBe(false);
  });

  it('keeps the root build decision when merging Cloudflare scaffold approvals', async () => {
    const rootWithDenial = `${rootConfig}\nallowBuilds:\n  esbuild: false # Build policy\n`;
    fs.writeFileSync(rootWorkspacePath, rootWithDenial);
    fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), cloudflareConfig);

    await create();

    expect(fs.readFileSync(rootWorkspacePath, 'utf8')).toBe(`${rootWithDenial}  workerd: true\n`);
  });

  it.each([
    [
      'a version-specific approval',
      "'workerd@1.20261201.1': true",
      'workerd@1.20261208.1: true\n  workerd: true',
    ],
    ['a bare denial', 'workerd: false', "'workerd@1.20261208.1': true\n  workerd: true"],
    [
      'a version-specific denial for a scoped package',
      "'@example/native@1.0.0': false",
      "'@example/native@2.0.0': true\n  '@example/native': true",
    ],
  ])('keeps the root policy when it has %s for the package', async (_, rootRule, appRules) => {
    const rootWithPolicy = `${rootConfig}\nallowBuilds:\n  esbuild: true\n  ${rootRule}\n`;
    fs.writeFileSync(rootWorkspacePath, rootWithPolicy);
    fs.writeFileSync(
      path.join(project, 'pnpm-workspace.yaml'),
      `allowBuilds:\n  esbuild: true\n  ${appRules}\npackages:\n  - .\n`,
    );

    await create();

    expect(fs.readFileSync(rootWorkspacePath, 'utf8')).toBe(rootWithPolicy);
  });

  it('preserves other package settings when removing the standalone pnpm configuration', async () => {
    const registry = '@scope:registry=https://registry.example.test/\n';
    fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), workspaceConfig);
    fs.writeFileSync(
      path.join(project, '.npmrc'),
      `${registry}ignore-workspace-root-check = true\n`,
    );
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
    ['delegates settings', 'include:\n  ./build-policy.yaml: [allowBuilds]\n'],
    ['uses a legacy allow list', 'onlyBuiltDependencies:\n  - esbuild\n'],
    ['uses a legacy deny list', 'neverBuiltDependencies:\n  - esbuild\n'],
    ['excludes the app', "  - '!apps/web'\n"],
  ])('preserves app files when the root %s', async (_, rootSettings) => {
    const rootYaml = rootConfig + rootSettings;
    fs.writeFileSync(rootWorkspacePath, rootYaml);
    const appConfig = 'allowBuilds:\n  workerd: true\n';
    const appWorkspace = path.join(project, 'pnpm-workspace.yaml');
    const appNpmrc = path.join(project, '.npmrc');
    const appManifest = path.join(project, 'package.json');
    const appLockfile = path.join(project, 'pnpm-lock.yaml');
    const manifest = fs.readFileSync(appManifest, 'utf8');
    fs.writeFileSync(appWorkspace, appConfig);
    fs.writeFileSync(appNpmrc, npmrc);
    fs.writeFileSync(appLockfile, lockfile);

    await create();

    expect(fs.readFileSync(rootWorkspacePath, 'utf8')).toBe(rootYaml);
    expect(fs.readFileSync(appWorkspace, 'utf8')).toBe(appConfig);
    expect(fs.readFileSync(appNpmrc, 'utf8')).toBe(npmrc);
    expect(fs.readFileSync(appManifest, 'utf8')).toBe(manifest);
    expect(fs.readFileSync(appLockfile, 'utf8')).toBe(lockfile);
  });

  it.each([
    ['pnpm-workspace.yaml', `${rootConfig}sharedWorkspaceLockfile: false\n`],
    ['.npmrc', '# Keep package lockfiles\nshared-workspace-lockfile = false\n'],
  ])('keeps the app lockfile when %s selects per-project lockfiles', async (file, contents) => {
    fs.writeFileSync(path.join(root, file), contents);
    const appWorkspace = path.join(project, 'pnpm-workspace.yaml');
    const appLockfile = path.join(project, 'pnpm-lock.yaml');
    fs.writeFileSync(appWorkspace, cloudflareConfig);
    fs.writeFileSync(appLockfile, lockfile);

    await create();

    expect(fs.readFileSync(rootWorkspacePath, 'utf8')).toContain('  workerd: true\n');
    expect(fs.existsSync(appWorkspace)).toBe(false);
    expect(fs.readFileSync(appLockfile, 'utf8')).toBe(lockfile);
  });

  it('preserves an app whose manifest contains its only build approvals', async () => {
    const config = 'packages:\n  - .\n';
    const appWorkspace = path.join(project, 'pnpm-workspace.yaml');
    fs.writeFileSync(appWorkspace, config);
    const appLockfile = path.join(project, 'pnpm-lock.yaml');
    fs.writeFileSync(appLockfile, lockfile);

    await create();

    expect(fs.readFileSync(appWorkspace, 'utf8')).toBe(config);
    expect(fs.readFileSync(appLockfile, 'utf8')).toBe(lockfile);
    expect(readJsonFile(path.join(project, 'package.json'))).toHaveProperty(
      'pnpm.onlyBuiltDependencies',
      ['esbuild', 'lightningcss'],
    );
  });

  it('preserves standalone settings when the invoking workspace has no pnpm configuration', async () => {
    fs.unlinkSync(rootWorkspacePath);
    fs.writeFileSync(path.join(root, 'package.json'), '{"workspaces":["apps/*"]}');
    fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), workspaceConfig);
    fs.writeFileSync(path.join(project, '.npmrc'), npmrc);

    await create();

    expect(fs.readFileSync(path.join(project, 'pnpm-workspace.yaml'), 'utf8')).toBe(
      workspaceConfig,
    );
    expect(fs.readFileSync(path.join(project, '.npmrc'), 'utf8')).toBe(npmrc);
    expect(readJsonFile(path.join(project, 'package.json'))).toHaveProperty(
      'pnpm.onlyBuiltDependencies',
      ['esbuild', 'lightningcss'],
    );
  });

  it('cleans up a scaffold that only emitted a manifest template', async () => {
    fs.renameSync(path.join(project, 'package.json'), path.join(project, 'example-package.json'));
    fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), workspaceConfig);
    fs.writeFileSync(path.join(project, '.npmrc'), npmrc);

    await create();

    expect(fs.existsSync(path.join(project, 'pnpm-workspace.yaml'))).toBe(false);
    expect(fs.existsSync(path.join(project, '.npmrc'))).toBe(false);
    expect(fs.existsSync(path.join(project, 'package.json'))).toBe(false);
  });

  it.each([
    ['a standalone project', false, workspaceConfig],
    ['a nested workspace', true, workspaceConfig.replace('  - .', '  - packages/*')],
    ['a scaffold with a catalog', true, 'allowBuilds:\n  esbuild: true\ncatalog:\n  vite: 8.4.2\n'],
    ['a scaffold with a non-Boolean decision', true, 'allowBuilds:\n  esbuild: "true"\n'],
    ['a scaffold with a non-string legacy approval', true, 'onlyBuiltDependencies:\n  - true\n'],
  ] as const)('preserves the scaffold settings for %s', async (_, isMonorepo, yaml) => {
    fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), yaml);
    fs.writeFileSync(path.join(project, '.npmrc'), npmrc);
    const lockPath = path.join(project, 'pnpm-lock.yaml');
    fs.writeFileSync(lockPath, lockfile);

    await create(isMonorepo);

    expect(fs.readFileSync(rootWorkspacePath, 'utf8')).toBe(rootConfig);
    expect(fs.readFileSync(path.join(project, 'pnpm-workspace.yaml'), 'utf8')).toBe(yaml);
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(lockfile);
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

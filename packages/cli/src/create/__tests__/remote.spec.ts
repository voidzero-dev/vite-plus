import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

import { log } from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkspaceInfo } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import { resolveApproveBuildTargets } from '../../utils/approve-builds.ts';
import { runCommandSilently } from '../../utils/command.ts';
import { readJsonFile, writeJsonFile } from '../../utils/json.ts';
import type { CommandRunSummary } from '../../utils/prompts.ts';
import { CREATE_DLX } from '../../utils/user-agent.ts';
import { updateWorkspaceConfig } from '../../utils/workspace.ts';
import { runCommandAndDetectProjectDir } from '../command.ts';
import { resolveTemplateRelease } from '../template-release.ts';
import {
  executeRemoteTemplate,
  generateTanStackRoutes,
  removeStandalonePnpmConfig,
  runRemoteTemplateCommand,
  shouldGenerateTanStackRoutes,
} from '../templates/remote.ts';
import type { TemplateInfo } from '../templates/types.ts';
import { makeWorkspaceInfo } from './workspace-fixture.ts';

vi.mock(import('../../utils/command.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  runCommandSilently: vi.fn<typeof runCommandSilently>(async () => ({
    exitCode: 0,
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
  })),
}));

vi.mock(import('../command.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  runCommandAndDetectProjectDir: vi.fn<typeof runCommandAndDetectProjectDir>(),
}));

vi.mock(import('../template-release.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveTemplateRelease: vi.fn<typeof resolveTemplateRelease>(),
}));

describe('removeStandalonePnpmConfig', () => {
  const projectDir = 'apps/web';
  const rootConfig = '# Workspace members\npackages:\n  - apps/*\n';
  const workspaceConfig = 'allowBuilds:\n  esbuild: true\n  lightningcss: true\npackages:\n  - .\n';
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
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const clean = () => removeStandalonePnpmConfig(root, projectDir);

  it.each(['apps/*', 'apps/**'])('cleans up a member found by %s', (pattern) => {
    const rootWithApprovals = `# Workspace members\npackages: ['${pattern}']\nallowBuilds:\n  esbuild: false # Build policy\n`;
    fs.writeFileSync(rootWorkspacePath, rootWithApprovals);
    fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), workspaceConfig);
    fs.writeFileSync(path.join(project, '.npmrc'), npmrc);
    fs.writeFileSync(path.join(project, 'pnpm-lock.yaml'), lockfile);
    const rootLockPath = path.join(root, 'pnpm-lock.yaml');
    fs.writeFileSync(rootLockPath, lockfile);

    clean();

    expect(fs.existsSync(path.join(project, 'pnpm-workspace.yaml'))).toBe(false);
    expect(fs.existsSync(path.join(project, 'pnpm-lock.yaml'))).toBe(false);
    expect(fs.readFileSync(rootLockPath, 'utf8')).toBe(lockfile);
    expect(fs.existsSync(path.join(project, '.npmrc'))).toBe(false);
    expect(readJsonFile(path.join(project, 'package.json'))).not.toHaveProperty('pnpm');
    expect(fs.readFileSync(rootWorkspacePath, 'utf8')).toBe(rootWithApprovals);
  });

  it('cleans up a newly registered workspace member', () => {
    fs.writeFileSync(rootWorkspacePath, 'packages: []\n');
    const appWorkspacePath = path.join(project, 'pnpm-workspace.yaml');
    const appLockfilePath = path.join(project, 'pnpm-lock.yaml');
    fs.writeFileSync(appWorkspacePath, workspaceConfig);
    fs.writeFileSync(appLockfilePath, lockfile);
    updateWorkspaceConfig(projectDir, makeWorkspaceInfo(root));
    const registeredRootConfig = fs.readFileSync(rootWorkspacePath, 'utf8');

    clean();

    expect(fs.existsSync(appWorkspacePath)).toBe(false);
    expect(fs.existsSync(appLockfilePath)).toBe(false);
    expect(fs.readFileSync(rootWorkspacePath, 'utf8')).toBe(registeredRootConfig);
  });

  it.each([
    {
      policy: 'allowBuilds',
      yaml: 'allowBuilds: { esbuild: true, workerd: true, sharp: false }\n',
      expected: ['esbuild', 'workerd'],
    },
    {
      policy: 'onlyBuiltDependencies in YAML',
      yaml: 'onlyBuiltDependencies: [esbuild, workerd]\n',
      expected: ['esbuild', 'workerd'],
    },
    {
      policy: 'onlyBuiltDependencies in the manifest',
      yaml: 'packages: [.]\n',
      manifest: { pnpm: { onlyBuiltDependencies: ['esbuild', 'lightningcss'] } },
      expected: ['esbuild', 'lightningcss'],
    },
    {
      policy: 'a bare denial',
      yaml: 'onlyBuiltDependencies: [esbuild, workerd]\nallowBuilds: { esbuild: false }\n',
      expected: ['workerd'],
    },
    {
      policy: 'a version-qualified denial',
      yaml: `onlyBuiltDependencies: [esbuild, sharp, workerd]
allowBuilds:
  'esbuild@0.28.2': false
  'sharp@git+ssh://git@example.test/sharp.git': false
`,
      expected: ['workerd'],
    },
    {
      policy: 'a YAML alias for a denial of a direct dependency',
      yaml: 'onlyBuiltDependencies: [esbuild, workerd]\nallowBuilds: { sharp: &deny false, esbuild: *deny }\n',
      manifest: { dependencies: { esbuild: '0.28.2' } },
      expected: ['workerd'],
    },
    {
      policy: 'a YAML alias for an approval',
      yaml: "allowBuilds: { workerd: &allow true, esbuild: *allow, 'lightningcss@1.0.0': true }\n",
      expected: ['esbuild', 'workerd'],
    },
  ])(
    'limits pending build targets with $policy and keeps the root YAML',
    ({ yaml, manifest, expected }) => {
      const appWorkspace = path.join(project, 'pnpm-workspace.yaml');
      const appManifest = path.join(project, 'package.json');
      fs.writeFileSync(appWorkspace, yaml);
      fs.writeFileSync(appManifest, JSON.stringify(manifest ?? {}));

      expect(
        resolveApproveBuildTargets(
          project,
          ['esbuild', 'lightningcss', 'sharp', 'workerd'],
          PackageManager.pnpm,
          clean(),
        ),
      ).toEqual(expected);

      expect(fs.readFileSync(rootWorkspacePath, 'utf8')).toBe(rootConfig);
      expect(fs.existsSync(appWorkspace)).toBe(false);
      expect(readJsonFile(appManifest)).not.toHaveProperty('pnpm');
    },
  );

  it('honors a direct build denial in retained template YAML', () => {
    const yaml = 'catalog: { vite: 8.4.2 }\nallowBuilds: { esbuild: false, workerd: true }\n';
    const appWorkspace = path.join(project, 'pnpm-workspace.yaml');
    fs.writeFileSync(appWorkspace, yaml);
    fs.writeFileSync(
      path.join(project, 'package.json'),
      JSON.stringify({ dependencies: { esbuild: '0.28.2' } }),
    );

    expect(
      resolveApproveBuildTargets(project, ['esbuild', 'workerd'], PackageManager.pnpm, clean()),
    ).toEqual([]);
    expect(fs.readFileSync(appWorkspace, 'utf8')).toBe(yaml);
    expect(fs.readFileSync(rootWorkspacePath, 'utf8')).toBe(rootConfig);
  });

  it('preserves other package settings and installed dependencies', () => {
    const registry = '@scope:registry=https://registry.example.test/\n';
    const virtualStorePath = path.join(project, 'node_modules', '.pnpm');
    fs.mkdirSync(virtualStorePath, { recursive: true });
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

    clean();

    expect(fs.existsSync(virtualStorePath)).toBe(true);
    expect(fs.readFileSync(path.join(project, '.npmrc'), 'utf8')).toBe(registry);
    expect(readJsonFile(path.join(project, 'package.json')).pnpm).toEqual({
      overrides: { react: '19.0.0' },
    });
  });

  it.each([
    `${rootConfig}  - '!apps/web/**'\n`,
    `${rootConfig}  - '!./apps/web'\n`,
    `${rootConfig}  - '!apps/web'\n`,
    'packages: [tools/*]\n',
    'packages: []\n',
  ])('preserves app files for a workspace outside the root patterns (%s)', (rootYaml) => {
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

    expect(clean()).toBeUndefined();

    expect(fs.readFileSync(rootWorkspacePath, 'utf8')).toBe(rootYaml);
    expect(fs.readFileSync(appWorkspace, 'utf8')).toBe(appConfig);
    expect(fs.readFileSync(appNpmrc, 'utf8')).toBe(npmrc);
    expect(fs.readFileSync(appManifest, 'utf8')).toBe(manifest);
    expect(fs.readFileSync(appLockfile, 'utf8')).toBe(lockfile);
  });

  it.each([
    ['workspace YAML', { 'pnpm-workspace.yaml': `${rootConfig}sharedWorkspaceLockfile: false\n` }],
    ['root .npmrc', { '.npmrc': '# Keep package lockfiles\nshared-workspace-lockfile = false\n' }],
    [
      'an included file',
      {
        'pnpm-workspace.yaml': `${rootConfig}include:\n  ./locking.yaml: [sharedWorkspaceLockfile]\n`,
        'locking.yaml': 'sharedWorkspaceLockfile: false\n',
      },
    ],
  ] as const)('keeps the app lockfile when %s selects per-project lockfiles', (_, configs) => {
    for (const [file, contents] of Object.entries(configs)) {
      fs.writeFileSync(path.join(root, file), contents);
    }
    const appWorkspace = path.join(project, 'pnpm-workspace.yaml');
    const appLockfile = path.join(project, 'pnpm-lock.yaml');
    fs.writeFileSync(appWorkspace, workspaceConfig);
    fs.writeFileSync(appLockfile, lockfile);

    clean();

    for (const [file, contents] of Object.entries(configs)) {
      expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(contents);
    }
    expect(fs.existsSync(appWorkspace)).toBe(false);
    expect(fs.readFileSync(appLockfile, 'utf8')).toBe(lockfile);
  });

  it('preserves standalone settings when the invoking workspace has no pnpm configuration', () => {
    fs.unlinkSync(rootWorkspacePath);
    fs.writeFileSync(path.join(root, 'package.json'), '{"workspaces":["apps/*"]}');
    fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), workspaceConfig);
    fs.writeFileSync(path.join(project, '.npmrc'), npmrc);

    clean();

    expect(fs.readFileSync(path.join(project, 'pnpm-workspace.yaml'), 'utf8')).toBe(
      workspaceConfig,
    );
    expect(fs.readFileSync(path.join(project, '.npmrc'), 'utf8')).toBe(npmrc);
    expect(readJsonFile(path.join(project, 'package.json'))).toHaveProperty(
      'pnpm.onlyBuiltDependencies',
      ['esbuild', 'lightningcss'],
    );
  });

  it('preserves standalone files when the scaffold has no package.json', () => {
    fs.renameSync(path.join(project, 'package.json'), path.join(project, 'example-package.json'));
    fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), workspaceConfig);
    fs.writeFileSync(path.join(project, '.npmrc'), npmrc);

    clean();

    expect(fs.readFileSync(path.join(project, 'pnpm-workspace.yaml'), 'utf8')).toBe(
      workspaceConfig,
    );
    expect(fs.readFileSync(path.join(project, '.npmrc'), 'utf8')).toBe(npmrc);
    expect(fs.existsSync(path.join(project, 'package.json'))).toBe(false);
  });

  it.each([
    ['a nested workspace', workspaceConfig.replace('  - .', '  - packages/*')],
    ['a scaffold with a catalog', 'allowBuilds:\n  esbuild: true\ncatalog:\n  vite: 8.4.2\n'],
  ] as const)('preserves the scaffold settings for %s', (_, yaml) => {
    fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), yaml);
    fs.writeFileSync(path.join(project, '.npmrc'), npmrc);
    const lockPath = path.join(project, 'pnpm-lock.yaml');
    fs.writeFileSync(lockPath, lockfile);

    clean();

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

describe('executeRemoteTemplate', () => {
  const template = {
    command: 'node',
    args: ['template.mjs'],
    envs: {},
    type: 'remote',
  } satisfies TemplateInfo;
  const running = 'Running: node template.mjs';
  const defaultNode = `Node.js ${process.versions.node} from your Vite+ global default`;

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const generate = async (nodeSource: string | undefined, exitCode: number) => {
    vi.stubEnv('VP_CLI_BIN', '/vite-plus/bin/vp');
    vi.stubEnv('VP_RESOLVE_SOURCE', nodeSource);
    vi.mocked(runCommandAndDetectProjectDir).mockResolvedValueOnce({ exitCode });
    vi.spyOn(log, 'step').mockImplementation(() => {});
    const info = vi.spyOn(log, 'info').mockImplementation(() => {});
    await executeRemoteTemplate(makeWorkspaceInfo('/workspace'), template);
    return info.mock.calls.map(([message]) => stripVTControlCharacters(message));
  };

  it('names the global default that selected Node.js', async () => {
    expect(await generate('default', 0)).toEqual([`Using ${defaultNode}`, running]);
  });

  it('suggests the latest LTS when a template fails on the global default', async () => {
    expect(await generate('default', 1)).toEqual([
      `Using ${defaultNode}`,
      running,
      [
        `vp create used ${defaultNode}.`,
        '• If the template needs a newer version, run vp env default lts to change that default',
        '• Run vp env current to see which version Vite+ uses and why',
      ].join('\n'),
    ]);
  });

  it.each(['lts', undefined])('does not name a default for the source %s', async (nodeSource) => {
    expect(await generate(nodeSource, 1)).toEqual([running]);
  });
});

const fallbackDir = path.resolve('/24/bin');
const selectedDir = path.resolve('/90/bin');

/** Run a template from npm for a new project. */
async function generateRemote(
  command: string,
  exitCode = 0,
  overrides: Partial<WorkspaceInfo> = {},
) {
  vi.mocked(runCommandAndDetectProjectDir).mockResolvedValueOnce({
    exitCode,
    projectDir: exitCode === 0 ? 'app' : undefined,
  });
  const info = vi.spyOn(log, 'info').mockImplementation(() => {});
  const result = await executeRemoteTemplate(
    makeWorkspaceInfo('/workspace', { isMonorepo: false, ...overrides }),
    { command, args: [], envs: { PATH: fallbackDir }, type: 'remote' },
  );
  const options = vi.mocked(runCommandAndDetectProjectDir).mock.lastCall?.[0];
  return {
    result,
    template: options?.args.at(-1),
    envs: options?.envs,
    messages: info.mock.calls.map(([message]) => stripVTControlCharacters(message)),
  };
}

/** The registry reports `2.0.0` as the latest version. */
function mockRegistry(ranges: Record<string, string | undefined>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const tag = typeof url === 'string' ? url.slice(url.lastIndexOf('/') + 1) : '';
    const version = tag === 'latest' ? '2.0.0' : tag;
    return Response.json({ version, engines: { node: ranges[version] } });
  });
}

const getBinDir = (envs?: NodeJS.ProcessEnv) => envs?.PATH?.split(path.delimiter)[0];

/** Run `create-app@latest`. The package manager selects `releases`, one for each lookup. */
async function generateLatest(releases: Array<string>, overrides?: Partial<WorkspaceInfo>) {
  const lookups: Array<string | undefined> = [];
  vi.mocked(resolveTemplateRelease).mockImplementation(async (template, _, envs) => {
    expect(template).toBe('create-app@latest');
    return `create-app@${releases[lookups.push(getBinDir(envs)) - 1]}`;
  });
  const { template, envs } = await generateRemote('create-app@latest', 0, overrides);
  return { template, binDir: getBinDir(envs), lookups };
}

/** Run a version that declares `range`. */
function generateWithRange(range: string, exitCode = 0, overrides?: Partial<WorkspaceInfo>) {
  mockRegistry({ '1.0.0': range });
  return generateRemote('create-app@1.0.0', exitCode, overrides);
}

describe('executeRemoteTemplate with a Node.js range', () => {
  const yarnClassic = { packageManager: 'yarn', packageManagerVersion: '1.22.22' } as const;
  const installed = JSON.stringify({
    node: [{ version: '90.1.0', lts: 'Lithium', installed: true }],
  });
  const defaultVpEnv: Record<string, string> = {
    'list-remote node --all --json': installed,
    'current node --json': JSON.stringify({ node: { version: '90.2.0', source: 'engines.node' } }),
  };
  let vpEnv: Record<string, string>;
  /** `PATH` in the output of `vp env exec`. */
  let selectedDirs: Array<string>;

  beforeEach(() => {
    vpEnv = { ...defaultVpEnv };
    selectedDirs = [selectedDir];
    vi.stubEnv('VP_CLI_BIN', '/vite-plus/bin/vp');
    vi.stubEnv('VP_RESOLVE_SOURCE', 'default');
    vi.spyOn(log, 'step').mockImplementation(() => {});
    vi.stubEnv('VP_NODE_VERSION', undefined);
    vi.mocked(resolveTemplateRelease).mockReset();
    vi.mocked(runCommandSilently).mockImplementation(async ({ args, envs }) => {
      const session = envs.VP_NODE_VERSION ? ` (${envs.VP_NODE_VERSION})` : '';
      const stdout =
        args[1] === 'exec' && args[2] === 'node'
          ? [envs.VP_NODE_VERSION, path.join(selectedDir, 'node'), ...selectedDirs].join(
              path.delimiter,
            )
          : vpEnv[`${args.slice(1).join(' ')}${session}`];
      return {
        exitCode: stdout ? 0 : 1,
        stdout: Buffer.from(stdout ?? ''),
        stderr: Buffer.from(''),
      };
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('runs the template on a release that it supports', async () => {
    const { result, envs, messages } = await generateWithRange('90');

    expect(envs?.PATH?.split(path.delimiter)).toEqual([selectedDir, fallbackDir]);
    expect(envs?.VP_NODE_VERSION).toBe('90.1.0');
    expect(result).toEqual({
      exitCode: 0,
      projectDir: 'app',
      node: { version: '90.1.0', undeclared: false },
    });
    expect(messages).toEqual([
      `Using Node.js 90.1.0 because create-app requires 90\nYour Vite+ global default stays ${process.versions.node}`,
      'Running: vp dlx -- create-app@1.0.0',
    ]);
  });

  // For example, pnpm holds back the latest version with its release-age policy.
  it.each([
    ['another range', '90', selectedDir],
    ['a range that the global default matches', `^${process.versions.node}`, fallbackDir],
    ['no range', undefined, fallbackDir],
  ])('runs the version that the package manager selects, with %s', async (_, range, binDir) => {
    mockRegistry({ '1.0.0': range, '2.0.0': '91' });

    expect(await generateLatest(['1.0.0'])).toEqual({
      template: 'create-app@1.0.0',
      binDir,
      lookups: [fallbackDir],
    });
  });

  // Without a version, npm can select an older release that supports the current Node.js.
  it.each([
    ['the selected version', { '2.0.0': '91' }, ['2.0.0'], {}],
    [
      'the version that the npm of the other Node.js selects',
      { '1.0.0': '91', '2.0.0': '90' },
      ['2.0.0', '1.0.0'],
      yarnClassic,
    ],
  ])('passes the original specifier when no Node.js runs %s', async (_, ranges, releases, info) => {
    mockRegistry(ranges);

    expect(await generateLatest(releases, info)).toMatchObject({
      template: 'create-app@latest',
      binDir: fallbackDir,
    });
  });

  it('requests the range of the latest version only once', async () => {
    const fetch = mockRegistry({ '2.0.0': '90' });

    expect(await generateLatest(['2.0.0'])).toMatchObject({
      template: 'create-app@2.0.0',
      binDir: selectedDir,
    });
    expect(fetch.mock.calls.filter(([, init]) => init?.method !== 'HEAD')).toHaveLength(1);
  });

  // The npm of Node.js 90 applies a release-age setting that the npm of this process ignores.
  it('asks the npm of the selected Node.js too when `npx` runs the template', async () => {
    mockRegistry({ '1.0.0': `^${process.versions.node}`, '2.0.0': '90' });

    expect(await generateLatest(['2.0.0', '1.0.0'], yarnClassic)).toEqual({
      template: 'create-app@1.0.0',
      binDir: fallbackDir,
      lookups: [fallbackDir, selectedDir],
    });
  });

  it('asks a system npm only once', async () => {
    const parent = process.platform === 'win32' ? '.' : '..';
    const nodeOnlyDir = path.resolve(selectedDir, parent, 'binary-only');
    selectedDirs = [nodeOnlyDir, selectedDir];
    mockRegistry({ '2.0.0': '90' });

    expect(await generateLatest(['2.0.0'], yarnClassic)).toEqual({
      template: 'create-app@2.0.0',
      binDir: nodeOnlyDir,
      lookups: [fallbackDir],
    });
  });

  it('selects Node.js once when both npm versions select the same release', async () => {
    mockRegistry({ '2.0.0': '90' });

    expect(await generateLatest(['2.0.0', '2.0.0'], yarnClassic)).toEqual({
      template: 'create-app@2.0.0',
      binDir: selectedDir,
      lookups: [fallbackDir, selectedDir],
    });
    const queries = vi
      .mocked(runCommandSilently)
      .mock.calls.filter(([{ args }]) => args.includes('list-remote'));
    expect(queries).toHaveLength(1);
  });

  it('sets up a project that excludes the npm of that release on the global default', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-create-npm-'));
    const version = '10.9.9';
    vi.stubEnv('PATH', process.env.PATH);
    vpEnv['current node --json'] = JSON.stringify({
      node: { version: process.versions.node, source: 'default' },
    });
    vpEnv['current --json'] = JSON.stringify({
      package_manager: { name: 'npm', mode: 'system_first' },
    });
    vpEnv['npm --version'] = version;
    vpEnv['npm --version (90.1.0)'] = '11.19.1';
    try {
      fs.mkdirSync(path.join(root, 'app'));
      writeJsonFile(path.join(root, 'app/package.json'), {
        devEngines: { packageManager: { name: 'npm', version } },
      });

      const { result, messages } = await generateWithRange('90', 0, {
        rootDir: root,
      });

      expect(result.node).toBeUndefined();
      expect(messages.at(-1)).toBe(
        `Using Node.js ${process.versions.node} for the new project because it excludes the npm version of Node.js 90.1.0`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not suggest a new default after the template failed on that release', async () => {
    const { result, messages } = await generateWithRange('90', 1);

    expect(result).toEqual({ exitCode: 1 });
    expect(messages.join('\n')).not.toContain('vp env default');
  });

  it.each([
    ['the global default matches', `>=${process.versions.node}`, {}],
    ['no release matches', '91', {}],
    ['the template adds a package to a workspace', '90', { isMonorepo: true }],
  ])('keeps the global default when %s', async (_, range, workspace) => {
    const { result, envs, messages } = await generateWithRange(range, 0, workspace);

    expect(envs?.PATH).toBe(fallbackDir);
    expect(envs).not.toHaveProperty('VP_NODE_VERSION');
    expect(result).toEqual({ exitCode: 0, projectDir: 'app' });
    expect(messages[0]).toBe(
      `Using Node.js ${process.versions.node} from your Vite+ global default`,
    );
  });

  it('requests no range when the session or a project selects Node.js', async () => {
    vi.stubEnv('VP_RESOLVE_SOURCE', undefined);
    const { result } = await generateWithRange('90');

    expect(result).toEqual({ exitCode: 0, projectDir: 'app' });
    expect(vi.mocked(fetch).mock.calls.map(([, init]) => init?.method)).toEqual(['HEAD']);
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

    const localVp = fileURLToPath(import.meta.resolve('vite-plus/bin'));
    expect(runCommandSilently).toHaveBeenLastCalledWith({
      command: process.execPath,
      args: [localVp, CREATE_DLX, 'dlx', '--', 'create-foo', 'app'],
      cwd: '/workspace',
      envs: { VP_PACKAGE_MANAGER: 'pnpm@10.32.0' },
    });
  });

  // Without the hash, `vp dlx` downloads a second copy that nothing verifies.
  it('forwards the hash that pins the package manager of the workspace', async () => {
    const workspaceInfo = makeWorkspaceInfo('/workspace', {
      packageManager: 'pnpm',
      packageManagerVersion: '10.18.0',
      packageManagerHash: 'sha512.abc',
    });
    const templateInfo = {
      command: 'create-foo',
      args: [],
      envs: {},
      type: 'remote',
    } satisfies TemplateInfo;

    await runRemoteTemplateCommand(workspaceInfo, '/workspace', templateInfo, false, true);

    expect(runCommandSilently).toHaveBeenLastCalledWith(
      expect.objectContaining({ envs: { VP_PACKAGE_MANAGER: 'pnpm@10.18.0+sha512.abc' } }),
    );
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

it.each([
  ['@tanstack/cli@latest', 'remote', [], true],
  ['@tanstack/cli', 'remote', ['--no-install'], false],
  ['create-vite@latest', 'remote', [], false],
  ['@tanstack/cli', 'bundled', [], false],
] as const)('checks TanStack template eligibility (%s, %s, %j)', (command, type, args, wanted) => {
  expect(shouldGenerateTanStackRoutes({ command, type, args: [...args], envs: {} })).toBe(wanted);
});

const fileRouter = (framework: string) => JSON.stringify({ mode: 'file-router', framework });

describe('generateTanStackRoutes', () => {
  const run = vi.mocked(runCommandSilently);
  const react = fileRouter('react');
  const build = 'vp build';
  let app: string;
  beforeEach(() => {
    app = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-create-tanstack-'));
    run.mockReset();
    vi.spyOn(log, 'step').mockImplementation(() => {});
    vi.spyOn(log, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(app, { recursive: true, force: true });
  });

  const generate = (
    pm: PackageManager,
    metadata: string | undefined,
    script: unknown,
    status: CommandRunSummary['status'] = 'installed',
  ) => {
    if (metadata !== undefined) {
      fs.writeFileSync(path.join(app, '.cta.json'), metadata);
    }
    writeJsonFile(path.join(app, 'package.json'), { scripts: { 'generate-routes': script } });
    const workspace = makeWorkspaceInfo(path.dirname(app), { packageManager: pm });
    workspace.downloadPackageManager.binPaths[pm] = path.join(app, pm);
    return generateTanStackRoutes(workspace, app, status);
  };

  it.each([
    ['skipped install', 'skipped', react, build],
    ['failed install', 'failed', react, build],
    ['missing metadata', 'installed', undefined, build],
    ['malformed metadata', 'installed', '{', build],
    ['code router', 'installed', '{"mode":"code-router","framework":"react"}', build],
    ['other framework', 'installed', fileRouter('vue'), build],
    ['missing script', 'installed', react, undefined],
    ['empty script', 'installed', react, ''],
    ['non-string script', 'installed', react, 42],
  ] as const)('skips %s', async (_, status, metadata, script) => {
    await generate('pnpm', metadata, script, status);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ['pnpm', 'react', ['--config.verify-deps-before-run=false']],
    ['npm', 'solid', []],
    ['yarn', 'react', []],
    ['bun', 'solid', ['--bun']],
  ] as const)('runs the script with %s for %s', async (pm, framework, flags) => {
    await generate(pm, fileRouter(framework), build);
    expect(run).toHaveBeenCalledExactlyOnceWith({
      command: path.join(app, pm),
      args: [...flags, 'run', 'generate-routes'],
      cwd: app,
      envs: process.env,
    });
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['ignores .netlify/ after a Netlify build', true, 'dist\n', 'dist\n/.netlify/\n'],
    ['keeps an existing .netlify entry', true, 'dist\n.netlify\n', 'dist\n.netlify\n'],
    ['leaves .gitignore alone without .netlify/', false, 'dist\n', 'dist\n'],
  ] as const)('%s', async (_, netlify, before, after) => {
    fs.writeFileSync(path.join(app, '.gitignore'), before);
    if (netlify) {
      run.mockImplementationOnce(async () => {
        fs.mkdirSync(path.join(app, '.netlify/v1/functions'), { recursive: true });
        return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      });
    }
    await generate('pnpm', react, build);
    expect(fs.readFileSync(path.join(app, '.gitignore'), 'utf8')).toBe(after);
  });

  it.each(['nonzero exit', 'spawn error'])('warns once on %s', async (failure) => {
    if (failure === 'spawn error') {
      run.mockRejectedValueOnce(new Error('ENOENT'));
    } else {
      run.mockResolvedValueOnce({ exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
    }
    await generate('pnpm', react, build);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      'TanStack route generation failed. Run `pnpm run generate-routes` in the new app to retry.',
    );
  });
});

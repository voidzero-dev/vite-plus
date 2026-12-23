import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { log } from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkspaceInfo } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import type { RunCommandOptions } from '../../utils/command.ts';
import { runCommandSilently } from '../../utils/command.ts';
import type { JsonValue } from '../../utils/json-value.ts';
import { readJsonFile, writeJsonFile } from '../../utils/json.ts';
import {
  applyTemplateNode,
  getFallbackSource,
  keepTemplateNode,
  logTemplateNode,
  readProjectNodeVersion,
  selectTemplateNode,
  updateBundledNpm,
  usesSystemNpm,
} from '../template-node.ts';
import { makeWorkspaceInfo } from './workspace-fixture.ts';

vi.mock(import('../../utils/command.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  runCommandSilently: vi.fn<typeof runCommandSilently>(),
}));

const vp = '/vite-plus/bin/vp';
const cwd = '/workspace';
const nodeDir = path.dirname(process.execPath);
const nodePath = (version: string) => path.resolve('/js_runtime/node', version, 'bin/node');

/** Commands that ran: `vp env` commands without `vp env`, and `<path> <args>` for a Node.js release. */
const commands: Array<string> = [];
let messages: Array<string> = [];

/** Answer `vp env <args>` and Node.js releases from a table. A missing command fails. */
function mockVpEnv(answers: Record<string, JsonValue | Error | undefined>) {
  vi.mocked(runCommandSilently).mockImplementation(async (options: RunCommandOptions) => {
    const session = options.envs.VP_NODE_VERSION;
    const command = [
      ...(options.command === vp ? options.args.slice(1) : [options.command, ...options.args]),
      ...(session === undefined ? [] : [`(${session})`]),
    ].join(' ');
    commands.push(command);
    const answer = answers[command];
    if (answer instanceof Error) {
      throw answer;
    }
    const text = typeof answer === 'string' ? answer : JSON.stringify(answer);
    return {
      exitCode: answer === undefined ? 1 : 0,
      stdout: Buffer.from(answer === undefined ? '' : text),
      stderr: Buffer.from(answer === undefined ? 'error: no such version\n' : ''),
    };
  });
}

const listRemote = 'list-remote node --all --json';
const list = 'list node --json';
/** The answers for a release that starts on this system. */
const starts = (version: string): Record<string, JsonValue> => ({
  [`install ${version}`]: '',
  [`current node --json (${version})`]: { node: { version, bin_path: nodePath(version) } },
  [`${nodePath(version)} -p process.versions.node`]: `${version}\n`,
});
const selected = (version: string, range: string) => ({
  version,
  range,
  location: { binDir: path.dirname(nodePath(version)) },
});
const lts = (version: string, installed = false) => ({ version, lts: 'Lithium', installed });
const nonLts = (version: string, installed = false) => ({ version, lts: null, installed });

// Version 90 and later never match the Node.js that runs this test.
const select = (range: string) =>
  selectTemplateNode({ template: 'create-app@1.0.0', range, cwd, interactive: false });

beforeEach(() => {
  commands.length = 0;
  messages = [];
  vi.stubEnv('VP_CLI_BIN', vp);
  vi.stubEnv('VP_RESOLVE_SOURCE', 'default');
  // `keepTemplateNode` changes these, and `vp env exec` sets the version for a test run on CI.
  vi.stubEnv('VP_NODE_VERSION', undefined);
  vi.stubEnv('PATH', process.env.PATH);
  for (const level of ['info', 'warn'] as const) {
    vi.spyOn(log, level).mockImplementation((message) => {
      messages.push(stripVTControlCharacters(message));
    });
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('getFallbackSource', () => {
  it.each([
    ['default', vp, 'default'],
    ['lts', vp, 'lts'],
    ['engines.node', vp, undefined],
    [undefined, vp, undefined],
    // A shim can set the source for a `vite-plus` package that runs without the global CLI.
    ['default', undefined, undefined],
  ])('for the source %s with the global CLI %s is %s', (source, bin, expected) => {
    vi.stubEnv('VP_RESOLVE_SOURCE', source);
    vi.stubEnv('VP_CLI_BIN', bin);

    expect(getFallbackSource()).toBe(expected);
  });
});

describe('selectTemplateNode', () => {
  it.each([
    ['an installed LTS', [lts('90.1.0', true), lts('90.2.0'), nonLts('91.0.0', true)], '90.1.0'],
    ['an installed release that is not LTS', [lts('90.2.0'), nonLts('91.0.0', true)], '91.0.0'],
    ['the newest LTS', [lts('90.1.0'), lts('90.2.0'), nonLts('91.0.0')], '90.2.0'],
    ['the newest release', [nonLts('90.0.0'), nonLts('91.0.0'), nonLts('92.0.0-rc.1')], '91.0.0'],
  ])('selects %s first', async (_, node, version) => {
    mockVpEnv({ [listRemote]: { node }, ...starts(version) });

    expect(await select('>=90.0.0')).toEqual(selected(version, '>=90.0.0'));
  });

  // Logs and the output of a preload go to stdout, together with the output that the selection reads.
  it('turns off logs and Node.js options in the commands that it reads', async () => {
    vi.stubEnv('VP_LOG', 'debug');
    vi.stubEnv('NODE_OPTIONS', '--require /preload-output.cjs');
    mockVpEnv({ [listRemote]: { node: [lts('90.1.0', true)] }, ...starts('90.1.0') });
    await select('90');

    const envs = vi.mocked(runCommandSilently).mock.calls.map(([options]) => options.envs);
    expect(envs).toHaveLength(3);
    for (const env of envs) {
      expect(env.VP_LOG).toBeUndefined();
      expect(env.NODE_OPTIONS).toBeUndefined();
    }
    expect(process.env.NODE_OPTIONS).toBe('--require /preload-output.cjs');
  });

  it('downloads only a release that is not installed', async () => {
    mockVpEnv({ [listRemote]: { node: [lts('90.1.0', true)] }, ...starts('90.1.0') });
    await select('90');
    expect(commands).not.toContain('install 90.1.0');

    mockVpEnv({ [listRemote]: { node: [lts('90.1.0')] }, ...starts('90.1.0') });
    await select('90');
    expect(commands).toContain('install 90.1.0');
  });

  // `vp env off node` makes `vp env` report the first `node` on PATH, which runs this process.
  it('reads the releases without the current Node.js on PATH', async () => {
    const other = path.resolve('/other/bin');
    vi.stubEnv('PATH', [nodeDir, other].join(path.delimiter));
    mockVpEnv({ [listRemote]: { node: [lts('90.1.0', true)] }, ...starts('90.1.0') });
    await select('90');

    const queries = vi
      .mocked(runCommandSilently)
      .mock.calls.filter(([{ command }]) => command === vp);
    expect(queries.map(([{ envs }]) => envs.PATH)).toEqual([other, other]);
  });

  it('shows a download', async () => {
    mockVpEnv({ [listRemote]: { node: [lts('90.1.0')] }, ...starts('90.1.0') });
    await select('90');

    expect(messages).toEqual([
      'Node.js 90.1.0 installing for create-app...',
      'Node.js 90.1.0 installed',
    ]);
  });

  it('uses the installed versions when the release index is not available', async () => {
    mockVpEnv({
      [listRemote]: new Error('Command timed out after 10000ms'),
      [list]: { node: [{ version: '24.15.0' }, { version: '90.1.0' }, { version: '90.2.0' }] },
      ...starts('90.2.0'),
    });

    expect(await select('90')).toMatchObject({ version: '90.2.0' });
    expect(messages).toEqual([]);
  });

  it.each([
    ['the current Node.js matches', `>=${process.versions.node}`],
    ['the range is invalid', 'not a range'],
  ])('runs no command when %s', async (_, range) => {
    mockVpEnv({});

    expect(await select(range)).toBeUndefined();
    expect(commands).toEqual([]);
    expect(messages).toEqual([]);
  });

  it.each([
    ['no release matches', '93'],
    ['Vite+ does not support the matching release', '23'],
  ])('keeps the fallback version when %s', async (_, range) => {
    mockVpEnv({ [listRemote]: { node: [nonLts('23.1.0', true), lts('90.1.0', true)] } });

    expect(await select(range)).toBeUndefined();
    expect(messages).toEqual([]);
  });

  it.each([
    ['fails', undefined],
    ['is another version', '22.23.4'],
  ])('keeps the fallback version when the binary of a release %s', async (_, output) => {
    mockVpEnv({
      [listRemote]: { node: [lts('90.1.0', true)] },
      ...starts('90.1.0'),
      [`${nodePath('90.1.0')} -p process.versions.node`]: output,
    });

    expect(await select('90')).toBeUndefined();
    expect(messages).toEqual(['Node.js 90.1.0 does not start on this system']);
  });

  it('keeps the fallback version when the download fails', async () => {
    mockVpEnv({ [listRemote]: { node: [lts('90.1.0')] } });

    expect(await select('90')).toBeUndefined();
    expect(messages).toEqual([
      'Node.js 90.1.0 installing for create-app...',
      'Node.js 90.1.0 is not available',
      'error: no such version',
    ]);
  });
});

// After `vp env off npm`, a system npm goes before the npm that comes with a Node.js release.
describe('a system npm', () => {
  const systemBin = path.resolve('/system-npm/bin');
  const nodeOnly = path.resolve('/js_runtime/node/90.1.0/binary-only');
  const selectedPath = [nodeOnly, systemBin].join(path.delimiter);
  const envExec =
    'exec node -p [process.versions.node, process.env.PATH].join(path.delimiter) (90.1.0)';
  const selectWithNpm = (output?: string) => {
    mockVpEnv({ [listRemote]: { node: [lts('90.1.0', true)] }, [envExec]: output });
    const options = { template: 'create-app', range: '90', cwd, interactive: false };
    return selectTemplateNode({ ...options, systemNpm: true });
  };

  it('stays before the npm of the selected version', async () => {
    const node = await selectWithNpm(`90.1.0${path.delimiter}${selectedPath}\n`);

    expect(node).toEqual({ version: '90.1.0', range: '90', location: { path: selectedPath } });
    const envs = { Path: systemBin };
    applyTemplateNode(node!, envs);
    expect(envs).toEqual({ Path: selectedPath, VP_NODE_VERSION: '90.1.0' });
  });

  it.each([
    ['fails', undefined],
    ['is another version', `22.23.4${path.delimiter}${selectedPath}`],
  ])('keeps the fallback version when the selected version %s', async (_, output) => {
    expect(await selectWithNpm(output)).toBeUndefined();
    expect(messages).toEqual(['Node.js 90.1.0 does not start on this system']);
  });

  it.each<[string, string, Partial<WorkspaceInfo>, boolean]>([
    ['npm on PATH', systemBin, {}, true],
    ['the npm of the current Node.js', nodeDir, {}, false],
    ['an npm that Vite+ manages', path.resolve('/package_manager/npm/bin'), {}, false],
    ['pnpm on PATH', systemBin, { packageManager: PackageManager.pnpm }, false],
  ])('for %s', (_, binPrefix, override, expected) => {
    vi.stubEnv('PATH', [nodeDir, systemBin].join(path.delimiter));

    expect(usesSystemNpm(workspace(binPrefix, override))).toBe(expected);
  });
});

describe('logTemplateNode', () => {
  const node = selected('90.1.0', '^90.1.0 || >=92');

  it('names the reason, and keeps the global default', () => {
    logTemplateNode(node, 'create-app@1.0.0');

    expect(messages).toEqual([
      'Using Node.js 90.1.0 because create-app requires ^90.1.0 || >=92\n' +
        `Your Vite+ global default stays ${process.versions.node}`,
    ]);
  });

  it('does not name a global default that the user did not set', () => {
    vi.stubEnv('VP_RESOLVE_SOURCE', 'lts');
    logTemplateNode(node, '@scope/create-app');

    expect(messages).toEqual([
      'Using Node.js 90.1.0 because @scope/create-app requires ^90.1.0 || >=92',
    ]);
  });
});

describe('applyTemplateNode', () => {
  it('puts the selected version before the fallback version', () => {
    const [binDir, fallback, other] = ['90', '24', 'other'].map((dir) => path.resolve('/', dir));
    const envs = { Path: [fallback, binDir, other].join(path.delimiter) };
    applyTemplateNode({ version: '90.1.0', location: { binDir } }, envs);

    expect(envs).toEqual({
      Path: [binDir, fallback, other].join(path.delimiter),
      VP_NODE_VERSION: '90.1.0',
    });
  });
});

const workspace = (binPrefix: string, override: Partial<WorkspaceInfo> = {}) => {
  const packageManager = override.packageManager ?? PackageManager.npm;
  return makeWorkspaceInfo(cwd, {
    packageManager,
    packageManagerVersion: '10.9.9',
    downloadPackageManager: {
      name: packageManager,
      version: '10.9.9',
      packageName: packageManager,
      installDir: binPrefix,
      binPrefix,
      binPaths: { npm: path.join(binPrefix, 'npm') },
    },
    ...override,
  });
};

describe('keepTemplateNode', () => {
  const node = selected('90.1.0', '90');
  const current = 'current node --json';
  const info = workspace(nodeDir);
  let project: string;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-create-node-'));
    writeJsonFile(path.join(project, 'package.json'), { name: 'app' });
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  it('leaves the later commands to a version that the new project declares', async () => {
    mockVpEnv({ [current]: { node: { version: '90.2.0', source: '.node-version' } } });

    expect(await keepTemplateNode(info, project, node)).toEqual({
      version: '90.1.0',
      undeclared: false,
    });
    expect(process.env.VP_NODE_VERSION).toBeUndefined();
  });

  it.each(['default', 'lts'])(
    'keeps the selected version when the new project falls back to the source %s',
    async (source) => {
      mockVpEnv({ [current]: { node: { version: process.versions.node, source } } });

      expect(await keepTemplateNode(info, project, node)).toEqual({
        version: '90.1.0',
        undeclared: true,
      });
      expect(process.env.VP_NODE_VERSION).toBe('90.1.0');
      expect(process.env.PATH?.split(path.delimiter)[0]).toBe(node.location.binDir);
    },
  );

  // `vp env current` needs the release index for a range. The commands in the project can use an installed release without it.
  it('leaves the later commands to the project when the source is unknown', async () => {
    const { PATH } = process.env;
    mockVpEnv({});

    expect(await keepTemplateNode(info, project, node)).toEqual({
      version: '90.1.0',
      undeclared: false,
    });
    expect(process.env.VP_NODE_VERSION).toBeUndefined();
    expect(process.env.PATH).toBe(PATH);
  });

  describe('with an npm version from the template', () => {
    beforeEach(() => {
      const fallback = { version: process.versions.node, source: 'default' };
      mockVpEnv({ [current]: { node: fallback }, 'npm --version (90.1.0)': '11.19.1\n' });
    });

    // The current Node.js comes with npm 10.9.9.
    it.each<[string, JsonValue, WorkspaceInfo?]>([
      ['a version', { name: 'npm', version: '10.9.9', onFail: 'download' }],
      ['a range', { name: 'npm', version: '^10.0.0' }],
      [
        'a list',
        [
          { name: 'npm', version: '10' },
          { name: 'pnpm', onFail: 'error' },
        ],
      ],
      [
        'a list and VP_PACKAGE_MANAGER selects npm',
        [{ name: 'pnpm' }, { name: 'npm', version: '10' }],
        workspace(nodeDir, { packageManagerOverride: 'npm' }),
      ],
    ])(
      'sets the project up on the current Node.js when only its npm matches %s',
      async (_, npm, workspaceInfo = info) => {
        const { PATH } = process.env;
        const devEngines = { packageManager: npm };
        writeJsonFile(path.join(project, 'package.json'), { devEngines });

        expect(await keepTemplateNode(workspaceInfo, project, node)).toBeUndefined();
        expect(process.env.VP_NODE_VERSION).toBeUndefined();
        expect(process.env.PATH).toBe(PATH);
      },
    );

    it.each<[string, JsonValue, WorkspaceInfo?]>([
      ['both match', { name: 'npm', version: '>=10' }],
      ['none matches', { name: 'npm', version: '12' }],
      ['the template accepts each version', { name: 'npm' }],
      ['npm only shows a warning', { name: 'npm', version: '10.9.9', onFail: 'warn' }],
      ['another package manager is first', [{ name: 'pnpm' }, { name: 'npm', version: '10' }]],
      ['Vite+ manages npm', { name: 'npm', version: '10.9.9' }, workspace('/npm/10.9.9/bin')],
    ])('keeps the selected version when %s', async (_, npm, workspaceInfo = info) => {
      const devEngines = { packageManager: npm };
      writeJsonFile(path.join(project, 'package.json'), { devEngines });

      expect(await keepTemplateNode(workspaceInfo, project, node)).toEqual({
        version: '90.1.0',
        undeclared: true,
      });
      expect(process.env.VP_NODE_VERSION).toBe('90.1.0');
    });
  });
});

const npmOf = ({ packageManagerVersion, downloadPackageManager }: WorkspaceInfo) => [
  packageManagerVersion,
  downloadPackageManager.version,
  downloadPackageManager.binPaths.npm,
];

const pin = (version?: string) => ({
  devEngines: { packageManager: { name: 'npm', ...(version && { version }), onFail: 'download' } },
});

describe('updateBundledNpm', () => {
  // For a range, `vp env current` can name a newer release than the one that runs commands.
  const answers = {
    'current node --json': { node: { version: '90.2.0', source: 'engines.node' } },
    'npm --version': '11.19.1\n',
    'node -p process.versions.node': '90.1.0\n',
    'node -p process.execPath': `${nodePath('90.1.0')}\n`,
  };
  const bundled = path.join(nodeDir, 'npm');
  let project: string;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-create-pin-'));
    writeJsonFile(path.join(project, 'package.json'), pin('10.9.9'));
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  const readManifest = () => readJsonFile(path.join(project, 'package.json'));

  // `vp env off npm` ignores the version in `VP_PACKAGE_MANAGER`.
  it.each([undefined, 'npm@10.9.9'])(
    'declares the npm that installs the new project with the override %s',
    async (packageManagerOverride) => {
      mockVpEnv(answers);
      const info = workspace(nodeDir, { packageManagerOverride });

      expect(await updateBundledNpm(info, project, true)).toEqual({ version: '90.1.0' });
      const npm = path.join(path.dirname(nodePath('90.1.0')), 'npm');
      expect(npmOf(info)).toEqual(['11.19.1', '11.19.1', npm]);
      expect(readManifest()).toEqual(pin('11.19.1'));
    },
  );

  it('keeps the version that the template declares', async () => {
    mockVpEnv(answers);
    const info = workspace(nodeDir);
    await updateBundledNpm(info, project, false);

    expect(readManifest()).toEqual(pin('10.9.9'));
    expect(info.packageManagerVersion).toBe('11.19.1');
  });

  const managed = path.resolve('/package_manager/npm/10.9.9/bin');
  it.each<[string, WorkspaceInfo]>([
    ['Vite+ manages npm', workspace(managed, { packageManagerOverride: 'npm@10.9.9' })],
    ['the project uses pnpm', workspace(nodeDir, { packageManager: PackageManager.pnpm })],
  ])('changes nothing when %s', async (_, info) => {
    mockVpEnv(answers);

    expect(await updateBundledNpm(info, project, true)).toBeUndefined();
    expect(npmOf(info).slice(0, 2)).toEqual(['10.9.9', '10.9.9']);
    expect(readManifest()).toEqual(pin('10.9.9'));
    expect(commands).toEqual([]);
  });

  it('asks no npm when the current Node.js installs the new project', async () => {
    const node = { version: process.versions.node, source: 'default' };
    mockVpEnv({ ...answers, 'current node --json': { node } });
    const info = workspace(nodeDir);

    expect(await updateBundledNpm(info, project, true)).toBeUndefined();
    expect(npmOf(info)).toEqual(['10.9.9', '10.9.9', bundled]);
    expect(readManifest()).toEqual(pin('10.9.9'));
    expect(commands).toEqual(['current node --json']);
  });

  // A later `vp install` can download the Node.js release, and its npm rejects `10.9.9`.
  it('declares npm without a version when the Node.js of the project is not available', async () => {
    mockVpEnv({ 'current node --json': answers['current node --json'] });
    const info = workspace(nodeDir);

    expect(await updateBundledNpm(info, project, true)).toBeUndefined();
    expect(npmOf(info)).toEqual(['10.9.9', '10.9.9', bundled]);
    expect(readManifest()).toEqual(pin());
  });
});

describe('readProjectNodeVersion', () => {
  it.each([
    ['the version that runs commands in the project', '24.23.0\n', '24.23.0'],
    ['nothing for other output', 'command not found', undefined],
    ['nothing after a failure', undefined, undefined],
  ])('returns %s', async (_, stdout, version) => {
    mockVpEnv(stdout === undefined ? {} : { 'node -p process.versions.node': stdout });

    expect(await readProjectNodeVersion('/workspace/app')).toBe(version);
    expect(vi.mocked(runCommandSilently).mock.lastCall?.[0]).toMatchObject({
      args: ['exec', 'node', '-p', 'process.versions.node'],
      cwd: '/workspace/app',
    });
  });
});

import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { log } from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RunCommandOptions } from '../../utils/command.ts';
import { runCommandSilently } from '../../utils/command.ts';
import type { JsonValue } from '../../utils/json-value.ts';
import {
  applyTemplateNode,
  isFallbackNode,
  keepTemplateNode,
  readProjectNodeVersion,
  selectTemplateNode,
} from '../template-node.ts';

vi.mock(import('../../utils/command.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  runCommandSilently: vi.fn<typeof runCommandSilently>(),
}));

const vp = '/vite-plus/bin/vp';
const cwd = '/workspace';
const execPath = path.resolve('/vite-plus/js_runtime/node/bin/node');

/** `vp env` commands that ran, without the `env` argument. */
const commands: Array<string> = [];
let messages: Array<string> = [];

/** Answer `vp env <args>` from a table. A missing command fails. */
function mockVpEnv(answers: Record<string, JsonValue | Error>) {
  vi.mocked(runCommandSilently).mockImplementation(async ({ args }: RunCommandOptions) => {
    const command = args.slice(1).join(' ');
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
const run = (version: string) => `exec --node ${version} node -p process.execPath`;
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

describe('isFallbackNode', () => {
  it.each([
    ['default', vp, true],
    ['lts', vp, true],
    ['engines.node', vp, false],
    [undefined, vp, false],
    // A shim can set the source for a `vite-plus` package that runs without the global CLI.
    ['default', undefined, false],
  ])('for the source %s with the global CLI %s is %s', (source, bin, expected) => {
    vi.stubEnv('VP_RESOLVE_SOURCE', source);
    vi.stubEnv('VP_CLI_BIN', bin);

    expect(isFallbackNode()).toBe(expected);
  });
});

describe('selectTemplateNode', () => {
  it.each([
    ['an installed LTS', [lts('90.1.0', true), lts('90.2.0'), nonLts('91.0.0', true)], '90.1.0'],
    ['an installed release that is not LTS', [lts('90.2.0'), nonLts('91.0.0', true)], '91.0.0'],
    ['the newest LTS', [lts('90.1.0'), lts('90.2.0'), nonLts('91.0.0')], '90.2.0'],
    ['the newest release', [nonLts('90.0.0'), nonLts('91.0.0'), nonLts('92.0.0-rc.1')], '91.0.0'],
  ])('selects %s first', async (_, node, version) => {
    mockVpEnv({ [listRemote]: { node }, [run(version)]: `${execPath}\n` });

    expect(await select('>=90.0.0')).toEqual({ version, binDir: path.dirname(execPath) });
  });

  // The logs go to stdout, together with the output that the selection reads.
  it('turns off logs in the commands that it reads', async () => {
    vi.stubEnv('VP_LOG', 'debug');
    mockVpEnv({ [listRemote]: { node: [lts('90.1.0', true)] }, [run('90.1.0')]: execPath });
    await select('90');

    const envs = vi.mocked(runCommandSilently).mock.calls.map(([options]) => options.envs);
    expect(envs).toHaveLength(2);
    expect(envs.map((env) => env.VP_LOG)).toEqual([undefined, undefined]);
  });

  it('names the reason, and keeps the global default', async () => {
    mockVpEnv({ [listRemote]: { node: [lts('90.1.0', true)] }, [run('90.1.0')]: execPath });
    await select('^90.1.0 || >=92');

    expect(messages).toEqual([
      'Using Node.js 90.1.0 because create-app requires ^90.1.0 || >=92\n' +
        `Your Vite+ global default stays ${process.versions.node}`,
    ]);
  });

  it('does not name a global default that the user did not set', async () => {
    vi.stubEnv('VP_RESOLVE_SOURCE', 'lts');
    mockVpEnv({ [listRemote]: { node: [lts('90.1.0', true)] }, [run('90.1.0')]: execPath });
    await select('90');

    expect(messages).toEqual(['Using Node.js 90.1.0 because create-app requires 90']);
  });

  it('shows a download', async () => {
    mockVpEnv({ [listRemote]: { node: [lts('90.1.0')] }, [run('90.1.0')]: execPath });
    await select('90');

    expect(messages.slice(0, 2)).toEqual([
      'Node.js 90.1.0 installing for create-app...',
      'Node.js 90.1.0 installed',
    ]);
  });

  it('uses the installed versions when the release index is not available', async () => {
    mockVpEnv({
      [listRemote]: new Error('Command timed out after 10000ms'),
      [list]: { node: [{ version: '24.15.0' }, { version: '90.1.0' }, { version: '90.2.0' }] },
      [run('90.2.0')]: execPath,
    });

    expect(await select('90')).toMatchObject({ version: '90.2.0' });
    expect(messages).toHaveLength(1);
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

  it('keeps the fallback version when the selected release does not start', async () => {
    mockVpEnv({ [listRemote]: { node: [lts('90.1.0')] } });

    expect(await select('90')).toBeUndefined();
    expect(messages).toEqual([
      'Node.js 90.1.0 installing for create-app...',
      'Node.js 90.1.0 is not available',
      'error: no such version',
    ]);
  });
});

describe('applyTemplateNode', () => {
  it('puts the selected version before the fallback version', () => {
    const [binDir, fallback, other] = ['90', '24', 'other'].map((dir) => path.resolve('/', dir));
    const envs = { Path: [fallback, binDir, other].join(path.delimiter) };
    applyTemplateNode({ version: '90.1.0', binDir }, envs);

    expect(envs).toEqual({
      Path: [binDir, fallback, other].join(path.delimiter),
      VP_NODE_VERSION: '90.1.0',
    });
  });
});

describe('keepTemplateNode', () => {
  const selected = { version: '90.1.0', binDir: path.resolve('/90') };
  const current = 'current node --json';

  it('leaves the later commands to a version that the new project declares', async () => {
    mockVpEnv({ [current]: { node: { version: '90.2.0', source: '.node-version' } } });

    expect(await keepTemplateNode('/workspace/app', selected)).toEqual({ version: '90.1.0' });
    expect(process.env.VP_NODE_VERSION).toBeUndefined();
  });

  it.each(['default', 'lts'])(
    'keeps the selected version when the new project falls back to the source %s',
    async (source) => {
      mockVpEnv({ [current]: { node: { version: process.versions.node, source } } });

      expect(await keepTemplateNode('/workspace/app', selected)).toEqual({
        version: '90.1.0',
        undeclared: true,
      });
      expect(process.env.VP_NODE_VERSION).toBe('90.1.0');
      expect(process.env.PATH?.split(path.delimiter)[0]).toBe(selected.binDir);
    },
  );

  it('keeps the selected version when the source is unknown', async () => {
    mockVpEnv({});

    expect(await keepTemplateNode('/workspace/app', selected)).toEqual({ version: '90.1.0' });
    expect(process.env.VP_NODE_VERSION).toBe('90.1.0');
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

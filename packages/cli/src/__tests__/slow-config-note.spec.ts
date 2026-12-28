import { existsSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SLOW_CONFIG_NOTE_ENV } from '../slow-config-note.ts';

const stdin = vi.hoisted(() => ({ isTTY: true }));

vi.mock('../../binding/index.js', () => ({ shouldPrintVitePlusHeader: () => true }));
vi.mock('node:tty', () => ({ isatty: () => stdin.isTTY }));

const file = path.resolve('vite.config.ts');
const stderrIsTTY = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
let now = 0;
let notes: Array<string> = [];

beforeEach(() => {
  now = 0;
  notes = [];
  stdin.isTTY = true;
  vi.resetModules();
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  for (const name of ['CI', 'VP_CLI_TEST', 'VP_RUN', SLOW_CONFIG_NOTE_ENV]) {
    vi.stubEnv(name, undefined);
  }
  Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (stderrIsTTY) {
    Object.defineProperty(process.stderr, 'isTTY', stderrIsTTY);
  } else {
    Reflect.deleteProperty(process.stderr, 'isTTY');
  }
});

/** Load the module as a new process would, and collect what it prints on exit. */
async function start() {
  const exitHandlers: Array<() => void> = [];
  vi.spyOn(process, 'once').mockImplementation((event, handler) => {
    expect(event).toBe('exit');
    exitHandlers.push(() => handler());
    return process;
  });
  vi.spyOn(console, 'error').mockImplementation((_prefix, message) => notes.push(message));
  const { initSlowConfigNote, measureConfigLoad, muteSlowConfigNote } =
    await import('../slow-config-note.ts');
  return {
    initSlowConfigNote,
    measureConfigLoad,
    muteSlowConfigNote,
    load: (name: string, durationMs: number) =>
      measureConfigLoad(name, async () => {
        now += durationMs;
      }),
    exit() {
      exitHandlers.forEach((handler) => handler());
      return notes.splice(0);
    },
  };
}

it('names the slowest load once, only above the threshold', async () => {
  const fast = await start();
  fast.initSlowConfigNote(['check']);
  await fast.load(file, 500);
  await fast.load(file, 500);
  expect(fast.exit()).toEqual([]);

  vi.resetModules();
  const slow = await start();
  slow.initSlowConfigNote(['run', 'build']);
  await slow.load(path.resolve('packages/a/vite.config.ts'), 640);
  await slow.load(file, 1234);
  await slow.load(path.resolve('packages/b/vite.config.ts'), 700);
  expect(slow.exit()).toEqual([
    'Loading `vite.config.ts` took 1.2s. See https://viteplus.dev/guide/troubleshooting#slow-config-loading-caused-by-heavy-plugins',
  ]);
});

it('measures overlapping loads together', async () => {
  const cli = await start();
  cli.initSlowConfigNote(['check']);
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const loads = [
    cli.measureConfigLoad(file, () => first.promise),
    cli.measureConfigLoad(path.resolve('app/vite.config.ts'), () => second.promise),
  ];
  now = 400;
  first.resolve();
  await loads[0];
  now = 800;
  second.resolve();
  await loads[1];
  expect(cli.exit()).toEqual([
    expect.stringMatching(/^Loading 2 Vite config files took 800ms\. See /),
  ]);
});

it('hands the request to the tool that loads the config, but not to its child processes', async () => {
  const cli = await start();
  for (const command of ['fmt', 'format', 'lint', 'pack']) {
    expect(cli.initSlowConfigNote([command])).toEqual({ [SLOW_CONFIG_NOTE_ENV]: '1' });
  }
  await cli.load(file, 1000);
  expect(cli.exit()).toEqual([]);

  vi.resetModules();
  vi.stubEnv(SLOW_CONFIG_NOTE_ENV, '1');
  const tool = await start();
  await tool.measureConfigLoad(file, async () => {
    expect(process.env[SLOW_CONFIG_NOTE_ENV]).toBeUndefined();
    now += 1000;
  });
  expect(tool.exit()).toHaveLength(1);

  // A nested command decides for itself.
  vi.stubEnv(SLOW_CONFIG_NOTE_ENV, '1');
  cli.initSlowConfigNote(['build']);
  expect(process.env[SLOW_CONFIG_NOTE_ENV]).toBeUndefined();
});

it('prints one note in vp check for the loads of its tools', async () => {
  const cli = await start();
  const envs = cli.initSlowConfigNote(['check']);
  await cli.load(file, 600);

  for (const [name, durationMs] of [
    ['app/vite.config.ts', 900],
    ['app/vite.config.ts', 800],
    ['lib/vite.config.ts', 100],
  ] as const) {
    vi.resetModules();
    vi.stubEnv(SLOW_CONFIG_NOTE_ENV, envs[SLOW_CONFIG_NOTE_ENV]);
    const tool = await start();
    await tool.load(path.resolve(name), durationMs);
    expect(tool.exit()).toEqual([]);
  }
  expect(existsSync(envs[SLOW_CONFIG_NOTE_ENV])).toBe(true);
  expect(cli.exit()).toEqual([
    expect.stringContaining(`Loading \`${path.join('app', 'vite.config.ts')}\` took 900ms.`),
  ]);
});

it('names the config relative to the directory where the command started', async () => {
  const cli = await start();
  cli.initSlowConfigNote(['staged']);
  vi.spyOn(process, 'cwd').mockReturnValue(path.resolve('..'));
  await cli.load(file, 1000);
  expect(cli.exit()).toEqual([expect.stringContaining('Loading `vite.config.ts` took 1.0s.')]);
});

it('follows the log level that vp pack reports', async () => {
  vi.stubEnv(SLOW_CONFIG_NOTE_ENV, '1');
  const tool = await start();
  tool.muteSlowConfigNote(true);
  await tool.load(file, 1000);
  expect(tool.exit()).toEqual([]);
  tool.muteSlowConfigNote(false);
  expect(tool.exit()).toHaveLength(1);
});

it.each([
  ['dev'],
  ['build'],
  ['test'],
  ['lint', '--format', 'json'],
  ['lint', '--format=json'],
  ['lint', '-f=json'],
  ['lint', '--print-config'],
  ['lint', '--silent'],
  ['fmt', '--list-different'],
  ['run', '--json'],
  ['staged', '--quiet'],
])('stays quiet for vp %s %s', async (...args) => {
  const cli = await start();
  expect(cli.initSlowConfigNote(args)).toEqual({});
  await cli.load(file, 1000);
  expect(cli.exit()).toEqual([]);
});

it('treats --format of vp pack as the module format', async () => {
  const cli = await start();
  expect(cli.initSlowConfigNote(['pack', '--format', 'esm'])).toEqual({
    [SLOW_CONFIG_NOTE_ENV]: '1',
  });
});

it.each(['CI', 'VP_CLI_TEST', 'VP_RUN', 'a pipe for stdin', 'a pipe for stderr'])(
  'stays quiet with %s',
  async (reason) => {
    if (reason === 'a pipe for stdin') {
      stdin.isTTY = false;
    } else if (reason === 'a pipe for stderr') {
      Object.defineProperty(process.stderr, 'isTTY', { configurable: true, value: undefined });
    } else {
      vi.stubEnv(reason, '1');
    }
    const cli = await start();
    expect(cli.initSlowConfigNote(['lint'])).toEqual({});
    cli.initSlowConfigNote(['check']);
    await cli.load(file, 1000);
    expect(cli.exit()).toEqual([]);
  },
);

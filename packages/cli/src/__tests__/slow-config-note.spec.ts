import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SLOW_CONFIG_NOTE_ENV } from '../slow-config-note.ts';

const shouldPrintTip = vi.hoisted(() => vi.fn<(command: string, args: Array<string>) => boolean>());

vi.mock('../../binding/index.js', () => ({ shouldPrintTip }));

const file = path.resolve('vite.config.ts');
let now = 0;
let notes: Array<string> = [];

beforeEach(() => {
  now = 0;
  notes = [];
  shouldPrintTip.mockReset().mockReturnValue(true);
  vi.resetModules();
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubEnv(SLOW_CONFIG_NOTE_ENV, undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
  const { initSlowConfigNote, measureConfigLoad, muteSlowConfigNote, recordConfigLoad } =
    await import('../slow-config-note.ts');
  return {
    initSlowConfigNote,
    measureConfigLoad,
    muteSlowConfigNote,
    recordConfigLoad,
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

it('includes a load that another process measured', async () => {
  const other = await start();
  other.initSlowConfigNote(['build']);
  other.recordConfigLoad([file], 1000);
  expect(other.exit()).toEqual([]);

  vi.resetModules();
  const cli = await start();
  cli.initSlowConfigNote(['check']);
  await cli.load(path.resolve('../../vite.config.ts'), 600);
  cli.recordConfigLoad([file], 1000);
  expect(cli.exit()).toEqual([expect.stringContaining('Loading `vite.config.ts` took 1.0s.')]);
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

it.each(['dev', 'build', 'test'])('stays quiet for vp %s', async (command) => {
  const cli = await start();
  expect(cli.initSlowConfigNote([command])).toEqual({});
  await cli.load(file, 1000);
  expect(cli.exit()).toEqual([]);
});

it('asks the shared rules for optional notes', async () => {
  shouldPrintTip.mockReturnValue(false);
  const cli = await start();
  expect(cli.initSlowConfigNote(['lint', '--format', 'json'])).toEqual({});
  expect(shouldPrintTip).toHaveBeenLastCalledWith('lint', ['--format', 'json']);
  cli.initSlowConfigNote(['check']);
  await cli.load(file, 1000);
  expect(cli.exit()).toEqual([]);
});

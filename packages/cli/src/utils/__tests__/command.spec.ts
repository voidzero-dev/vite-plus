import { describe, expect, it, vi } from 'vitest';

import {
  forwardSignalsTo,
  runCommand,
  runCommandCapturingStdout,
  runCommandSilently,
} from '../command.ts';

describe('command runners', () => {
  it('resolves with the child output when no timeout is set', async () => {
    const result = await runCommandSilently({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("ok")'],
      cwd: process.cwd(),
      envs: process.env,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('ok');
  });

  it('kills a wedged child and rejects once timeoutMs is exceeded', async () => {
    await expect(
      runCommandSilently({
        command: process.execPath,
        // A child that never exits on its own (the blocking-plugin-factory case).
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: process.cwd(),
        envs: process.env,
        timeoutMs: 200,
      }),
    ).rejects.toThrow(/timed out after 200ms/);
  });

  it('does not reject a fast child because a timeout is configured', async () => {
    const result = await runCommandSilently({
      command: process.execPath,
      args: ['-e', 'process.exit(3)'],
      cwd: process.cwd(),
      envs: process.env,
      timeoutMs: 30_000,
    });
    expect(result.exitCode).toBe(3);
  });

  it.skipIf(process.platform === 'win32')(
    'preserves the signal exit code for captured commands',
    async () => {
      const result = await runCommandSilently({
        command: process.execPath,
        args: ['-e', 'process.kill(process.pid, "SIGILL")'],
        cwd: process.cwd(),
        envs: process.env,
      });
      expect(result.exitCode).toBe(132);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'preserves the signal exit code for inherited commands',
    async () => {
      const result = await runCommand({
        command: process.execPath,
        args: ['-e', 'process.kill(process.pid, "SIGILL")'],
        cwd: process.cwd(),
        envs: process.env,
      });
      expect(result.exitCode).toBe(132);
    },
  );

  it('captures stdout while stderr stays attached', async () => {
    const result = await runCommandCapturingStdout({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("{}"); process.exit(2)'],
      cwd: process.cwd(),
      envs: process.env,
    });
    expect(result.exitCode).toBe(2);
    expect(result.stdout.toString()).toBe('{}');
  });
});

function signalListenerCounts(): Array<number> {
  return (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((signal) => process.listenerCount(signal));
}

describe('forwardSignalsTo', () => {
  it('waits on SIGINT, forwards SIGTERM and SIGHUP, and removes its handlers', () => {
    const before = signalListenerCounts();
    const child = { kill: vi.fn<(signal?: NodeJS.Signals | number) => boolean>(() => true) };

    const stop = forwardSignalsTo(child);
    process.emit('SIGINT', 'SIGINT');
    process.emit('SIGTERM', 'SIGTERM');
    process.emit('SIGHUP', 'SIGHUP');
    stop();

    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGHUP']]);
    expect(signalListenerCounts()).toEqual(before);
  });
});

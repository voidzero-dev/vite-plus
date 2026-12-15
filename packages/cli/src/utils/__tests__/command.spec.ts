import { describe, expect, it, vi } from 'vitest';

import {
  outliveSignalsWith,
  runCommand,
  runCommandCapturingStdout,
  runCommandSilently,
} from '../command.ts';

describe('command runners', () => {
  // Windows has no POSIX signals to send to a process.
  it.skipIf(process.platform === 'win32')(
    'outlives SIGTERM with outliveSignals and passes it on to the child',
    async () => {
      const listeners = process.listenerCount('SIGTERM');
      const running = runCommand({
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: process.cwd(),
        envs: process.env,
        outliveSignals: true,
      });
      process.kill(process.pid, 'SIGTERM');
      // 128 + SIGTERM (15): the child stopped on the forwarded signal.
      await expect(running).resolves.toEqual({ exitCode: 143 });
      expect(process.listenerCount('SIGTERM')).toBe(listeners);
    },
  );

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

describe('outliveSignalsWith', () => {
  it('waits on SIGINT, forwards SIGTERM and SIGHUP, and removes its handlers', () => {
    const before = signalListenerCounts();
    const child = { kill: vi.fn<(signal?: NodeJS.Signals | number) => boolean>(() => true) };

    const stop = outliveSignalsWith(child);
    process.emit('SIGINT', 'SIGINT');
    process.emit('SIGTERM', 'SIGTERM');
    process.emit('SIGHUP', 'SIGHUP');
    stop();

    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGHUP']]);
    expect(signalListenerCounts()).toEqual(before);
  });
});

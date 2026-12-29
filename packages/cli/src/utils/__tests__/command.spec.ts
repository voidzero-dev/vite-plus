import { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';

import { spawn } from 'cross-spawn';
import { assert, describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  outliveSignalsWith,
  runCommand,
  runCommandCapturingStdout,
  runCommandSilently,
} from '../command.ts';

vi.mock('cross-spawn', { spy: true });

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
    const running = runCommandSilently({
      command: process.execPath,
      // A child that never exits on its own (the blocking-plugin-factory case).
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
      envs: process.env,
      timeoutMs: 200,
    });
    const spawned = vi.mocked(spawn).mock.results.at(-1);
    assert(spawned?.type === 'return');
    const child = spawned.value;
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    });

    await Promise.all([
      expect(running).rejects.toThrow(/timed out after 200ms/),
      once(child, 'exit', { signal: AbortSignal.timeout(2000) }),
    ]);
    expect(child.signalCode).toBe('SIGKILL');
  });

  it('times out and releases inherited pipes without waiting for close', async () => {
    const child = Object.assign(new ChildProcess(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => false,
    });
    vi.mocked(spawn).mockReturnValueOnce(child);

    const running = runCommandSilently({
      command: process.execPath,
      args: [],
      cwd: process.cwd(),
      envs: process.env,
      timeoutMs: 10,
    });
    // A descendant can keep both pipes open after the direct child exits.
    child.emit('exit', 0, null);

    await expect(running).rejects.toThrow(/timed out after 10ms/);
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);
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

const SIGNALS = ['SIGINT', 'SIGQUIT', 'SIGTERM', 'SIGHUP'] as const;

function signalListenerCounts(): Array<number> {
  return SIGNALS.map((signal) => process.listenerCount(signal));
}

describe('outliveSignalsWith', () => {
  it.each<[string, boolean, Array<NodeJS.Signals>]>([
    ['only the signals that the terminal does not send to the child', true, ['SIGTERM', 'SIGHUP']],
    ['every signal without a terminal', false, [...SIGNALS]],
  ])('passes on %s, and removes its handlers', (_, isInTerminal, forwarded) => {
    const before = signalListenerCounts();
    const child = { kill: vi.fn<(signal?: NodeJS.Signals | number) => boolean>(() => true) };

    const stop = outliveSignalsWith(child, isInTerminal);
    for (const signal of SIGNALS) {
      process.emit(signal, signal);
    }
    stop();

    expect(child.kill.mock.calls.flat()).toEqual(forwarded);
    expect(signalListenerCounts()).toEqual(before);
  });
});

import { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';

import stringWidth from 'fast-string-width';
import color from 'picocolors';
import { cursor, erase } from 'sisteransi';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { box } from '../box.ts';
import { settings, updateSettings } from '../index.ts';
import { log } from '../log.ts';
import { note } from '../note.ts';
import { spinner } from '../spinner.ts';
import { stream } from '../stream.ts';
import { taskLog } from '../task-log.ts';
import { tasks } from '../task.ts';

// common.ts selects symbols at module load, before test hooks run.
vi.mock('is-unicode-supported', () => ({ default: () => true }));

function capture(columns = 52, isTTY = false) {
  let content = '';
  const output = Object.assign(
    new Writable({
      write(chunk: Buffer, _, done) {
        content += chunk.toString();
        done();
      },
    }),
    { columns, isTTY },
  );
  return { output, raw: () => content, text: () => stripVTControlCharacters(content) };
}

function failWrites(output: Writable) {
  vi.spyOn(output, 'write').mockImplementation(() => {
    throw new Error('output failed');
  });
}

function press(name: string, sequence: string, ctrl = false) {
  process.stdin.emit('keypress', sequence, { name, sequence, ctrl });
}

function spinInTerminal(platform: NodeJS.Platform = 'linux') {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
  vi.stubEnv('CI', '');
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The exit spy must return to keep the test process alive.
  const exit = vi.spyOn(process, 'exit').mockReturnValue(undefined as never);
  const c = capture(52, true);
  const s = spinner({ output: c.output });
  s.start('Building');
  return { c, s, kill, exit };
}

function expectNoTerminalControls(output: string) {
  // Forced colors are valid in CI and pipes; cursor movement and erasure are not.
  // oxlint-disable-next-line no-control-regex
  const withoutColors = output.replaceAll(/\u001b\[[\d;]*m/g, '');
  expect(withoutColors).not.toContain('\u001b');
  expect(withoutColors).not.toContain('\r');
}

afterEach(() => {
  updateSettings({ withGuide: false });
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('output identity', () => {
  it('preserves severity without guides or blank lines and aligns wrapped continuations', () => {
    const c = capture(24);
    log.info('Checking assets', { output: c.output });
    log.success('Deployed', { output: c.output });
    log.warn('Long warning that wraps onto several lines', { output: c.output });
    log.error('Build failed\nMissing variable', { output: c.output });
    expect(
      c
        .text()
        .split('\n')
        .map((line) => line.trimEnd())
        .join('\n'),
    ).toBe(
      '● Checking assets\n◆ Deployed\n▲ Long warning that\n  wraps onto several\n  lines\n■ Build failed\n  Missing variable\n',
    );
    expect(
      c
        .text()
        .split('\n')
        .every((line) => stringWidth(line) <= 24),
    ).toBe(true);
  });

  it('keeps plain messages plain, honors explicit spacing, symbols, and global guides', () => {
    const c = capture();
    log.message('plain', { output: c.output });
    log.message('custom\ncontinued', { output: c.output, symbol: '!', spacing: 1 });
    updateSettings({ withGuide: true });
    log.info('guided\ncontinued', { output: c.output });
    log.message('override', { output: c.output, withGuide: false });
    expect(settings.withGuide).toBe(true);
    expect(c.text()).toBe('plain\n\n! custom\n  continued\n● guided\n│ continued\noverride\n');
  });

  it('uses one space in streamed messages and aligns continuation lines', async () => {
    const c = capture();
    const columns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
    Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 52 });
    const write = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk) => c.output.write(chunk));
    try {
      await stream.info(['First line\nSecond line']);
      expect(c.text()).toBe('● First line\n  Second line\n');
    } finally {
      write.mockRestore();
      if (columns) {
        Object.defineProperty(process.stdout, 'columns', columns);
      } else {
        Reflect.deleteProperty(process.stdout, 'columns');
      }
    }
  });

  it('writes the whole streamed message using the selected output and its width', async () => {
    const c = capture(10);
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await stream.message(['first', 'second'], { output: c.output, symbol: '!' });
    expect(c.text()).toBe('! first\n  second\n');
    expect(write).not.toHaveBeenCalled();
  });

  it('keeps streamed chunks together when the output has no columns', async () => {
    let content = '';
    const output = new Writable({
      write(chunk: Buffer, _, done) {
        content += chunk.toString();
        done();
      },
    });
    await stream.message(['some', 'thing', ' else'], { output, symbol: '!' });
    expect(content).toBe('! something else\n');
  });

  it('uses one space in animated spinner frames', () => {
    vi.stubEnv('CI', '');
    vi.useFakeTimers();
    const c = capture(52, true);
    const s = spinner({ output: c.output });
    s.start('Building');
    s.message('Uploading');
    vi.advanceTimersByTime(80);
    s.stop('Built');
    expect(c.text()).toContain('◒ Building');
    expect(c.text()).toContain('◐ Uploading');
    expect(c.text()).not.toMatch(/[◒◐] {2}/);
  });

  it.each([false, true])('encloses notes with both walls when withGuide=%s', (withGuide) => {
    const c = capture(24);
    note('First line\nSecond line', 'Next steps', { output: c.output, withGuide });
    const prefix = withGuide ? '│ ' : '';
    const lines = c.text().trimEnd().split('\n');
    expect(lines[0].startsWith(`${prefix}╭`)).toBe(true);
    expect(lines.at(-1)?.endsWith('╯')).toBe(true);
    expect(
      lines.slice(1, -1).every((line) => line.startsWith(`${prefix}│`) && line.endsWith('│')),
    ).toBe(true);
    expect(new Set(lines.map((line) => stringWidth(line))).size).toBe(1);
    expect(lines.every((line) => stringWidth(line) <= 24)).toBe(true);
    expect(c.raw()).not.toContain('\u001b[2m');
  });

  it.each([8, 12, 24, 52])(
    'fits long Unicode and ANSI titles/content within %s columns',
    (columns) => {
      const c = capture(columns);
      box('日本語 👩‍💻 text with a very long line', color.blue('Extremely long 日本語 👩‍💻 title'), {
        output: c.output,
        width: 0.2,
        withGuide: true,
      });
      const lines = c.text().trimEnd().split('\n');
      expect(lines.every((line) => stringWidth(line) <= columns)).toBe(true);
      expect(new Set(lines.map((line) => stringWidth(line))).size).toBe(1);
    },
  );

  it('renders task logs without destructive terminal controls in pipes', () => {
    const c = capture();
    const task = taskLog({ title: 'Build', output: c.output });
    task.message('Building modules');
    task.error('Build failed');
    expect(c.text()).toContain('◇ Build\n');
    expect(c.text()).toContain('■ Build failed');
    expect(c.text()).toContain('Building modules');
    expectNoTerminalControls(c.raw());
  });
});

describe('spinner', () => {
  it('updates just the spinner and replaces changed or wrapped text in one write', () => {
    vi.stubEnv('CI', '');
    vi.useFakeTimers();
    const c = capture(16, true);
    const s = spinner({ output: c.output });
    const write = vi.spyOn(c.output, 'write');
    const tick = () => {
      write.mockClear();
      vi.advanceTimersByTime(80);
      expect(write).toHaveBeenCalledTimes(1);
      return String(write.mock.calls[0]?.[0]);
    };

    try {
      s.start('Building');
      const frame = tick();
      expect(frame).not.toContain(erase.down());
      expect(stripVTControlCharacters(frame)).toBe('◐');
      s.message('Preparing the database');
      expect(tick()).toContain('\n');
      s.message('Uploading');
      const next = tick();
      expect(next).toContain(cursor.up(1));
      expect(next).toContain(erase.down());
      expect(stripVTControlCharacters(next)).toBe('◑ Uploading');
    } finally {
      s.clear();
    }
  });

  it('moves the label when the frame width changes', () => {
    vi.stubEnv('CI', '');
    vi.useFakeTimers();
    const c = capture(52, true);
    const s = spinner({ output: c.output, frames: ['>', '>>>'] });
    s.start('Building');
    vi.advanceTimersByTime(160);
    s.stop('Built');
    expect(c.text()).toContain('> Building>>> Building> Building');
  });

  it.each(['pipe', 'CI', 'accessible'])('uses static output in %s mode', (mode) => {
    const c = capture(52, mode !== 'pipe');
    if (mode === 'CI') {
      vi.stubEnv('CI', 'true');
    }
    const s = spinner({ output: c.output, accessible: mode === 'accessible' });
    s.start('Building...');
    s.message('Uploading');
    s.stop('Deployed');
    expect(c.text()).toBe('◒ Building...\n◇ Deployed\n');
    expectNoTerminalControls(c.raw());
    expect(c.text()).not.toContain('\n\n');
  });

  it('includes running time while excluding paused time', () => {
    vi.stubEnv('CI', '');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const c = capture(52, true);
    const s = spinner({ output: c.output, indicator: 'timer' });
    s.start('Building');
    vi.advanceTimersByTime(2000);
    s.pause();
    vi.advanceTimersByTime(10_000);
    s.resume();
    vi.advanceTimersByTime(1000);
    s.stop('Built');
    expect(c.text()).toContain('◒ Building (0s)');
    expect(c.text()).toContain('◇ Built (3s)\n');
    expect(c.text()).not.toContain('(13s)');
  });

  it('cancels an already aborted signal without leaking hooks or a timer', () => {
    const c = capture();
    const signal = AbortSignal.abort();
    const before = process.listenerCount('SIGINT');
    const s = spinner({ output: c.output, signal });
    s.start('Building');
    expect(s.isCancelled).toBe(true);
    expect(c.text()).toContain('■ Canceled');
    expect(process.listenerCount('SIGINT')).toBe(before);
  });

  it.each([1, 3])('stops rendering when frame %i aborts the signal', (abortedFrame) => {
    vi.stubEnv('CI', '');
    vi.useFakeTimers();
    const c = capture(52, true);
    const controller = new AbortController();
    let frames = 0;
    const s = spinner({
      output: c.output,
      signal: controller.signal,
      styleFrame: (frame) => {
        frames++;
        if (frames === abortedFrame) {
          controller.abort();
        }
        return frame;
      },
    });
    s.start('Building');
    vi.advanceTimersByTime(800);
    expect(s.isCancelled).toBe(true);
    expect(frames).toBe(abortedFrame);
    expect(vi.getTimerCount()).toBe(0);
    expect(c.text().endsWith('■ Canceled\n')).toBe(true);
  });

  describe('keys while spinning in a terminal', () => {
    it('interrupts the foreground process group on Ctrl+C instead of exiting with 0', () => {
      const { c, s, kill, exit } = spinInTerminal();
      press('c', '\u0003', true);
      expect(s.isCancelled).toBe(true);
      expect(c.text()).toContain('■ Canceled');
      expect(kill).toHaveBeenCalledWith(0, 'SIGINT');
      expect(exit).not.toHaveBeenCalled();
    });

    it('exits with 130 on Ctrl+C on Windows, which has no signals', () => {
      const { c, kill, exit } = spinInTerminal('win32');
      press('c', '\u0003', true);
      expect(c.text()).toContain('■ Canceled');
      expect(exit).toHaveBeenCalledWith(130);
      expect(kill).not.toHaveBeenCalled();
    });

    it('ignores Escape and handles a Ctrl+C that follows in the same chunk', () => {
      const { c, s, kill, exit } = spinInTerminal();
      press('escape', '\u001b');
      expect(s.isCancelled).toBe(false);
      expect(c.text()).not.toContain('Canceled');
      expect(kill).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
      press('c', '\u0003', true);
      expect(kill).toHaveBeenCalledWith(0, 'SIGINT');
    });

    it('stops listening for keys once the spinner stops', () => {
      const { s, kill } = spinInTerminal();
      press('a', 'a');
      s.stop('Built');
      press('c', '\u0003', true);
      expect(kill).not.toHaveBeenCalled();
    });

    it.each(['first', 'second'])(
      'keeps handling keys when the %s of two spinners stops',
      (name) => {
        const before = process.stdin.listenerCount('keypress');
        const first = spinInTerminal();
        const second = spinInTerminal();
        const [stopped, active] = name === 'first' ? [first, second] : [second, first];
        stopped.s.stop('Built');
        expect(process.stdin.listenerCount('keypress')).toBeGreaterThan(before);
        expect(active.c.raw().endsWith(cursor.show)).toBe(false);
        press('c', '\u0003', true);
        expect(active.s.isCancelled).toBe(true);
        expect(active.kill).toHaveBeenCalledExactlyOnceWith(0, 'SIGINT');
        expect(process.stdin.listenerCount('keypress')).toBe(before);
        for (const { c } of [first, second]) {
          expect(c.raw().split(cursor.show)).toHaveLength(c.raw().split(cursor.hide).length);
        }
      },
    );

    it('keeps handling keys when the output of the first of two spinners throws', () => {
      const before = process.stdin.listenerCount('keypress');
      const first = spinInTerminal();
      const second = spinInTerminal();
      failWrites(first.c.output);
      expect(() => first.s.stop('Built')).toThrow('output failed');
      press('c', '\u0003', true);
      expect(second.s.isCancelled).toBe(true);
      expect(second.kill).toHaveBeenCalledExactlyOnceWith(0, 'SIGINT');
      expect(process.stdin.listenerCount('keypress')).toBe(before);
    });

    it('releases the input when the outputs of both spinners throw', () => {
      const before = process.stdin.listenerCount('keypress');
      const first = spinInTerminal();
      const second = spinInTerminal();
      failWrites(first.c.output);
      failWrites(second.c.output);
      expect(() => first.s.stop('Built')).toThrow('output failed');
      expect(() => second.s.stop('Built')).toThrow('output failed');
      expect(process.stdin.listenerCount('keypress')).toBe(before);
    });

    it('does not hold the input when the output throws as a spinner starts', () => {
      vi.stubEnv('CI', '');
      const before = process.stdin.listenerCount('keypress');
      const { output } = capture(52, true);
      failWrites(output);
      expect(() => spinner({ output }).start('Building')).toThrow('output failed');
      expect(process.stdin.listenerCount('keypress')).toBe(before);
      spinInTerminal().s.stop('Built');
      expect(process.stdin.listenerCount('keypress')).toBe(before);
    });
  });
});

describe('tasks', () => {
  it('stops the spinner of a failed task and rethrows its error', async () => {
    vi.stubEnv('CI', '');
    vi.useFakeTimers();
    const c = capture(52, true);
    const error = new Error('offline');
    const next = vi.fn<() => void>();
    const before = process.listenerCount('SIGINT');
    await expect(
      tasks(
        [
          { title: 'Upload', task: () => Promise.reject<string>(error) },
          { title: 'Notify', task: next },
        ],
        { output: c.output },
      ),
    ).rejects.toBe(error);
    expect(next).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(process.listenerCount('SIGINT')).toBe(before);
    expect(c.text()).toContain('▲ Upload\n');
  });

  it('rethrows the error of a failed task and cleans up when the output throws', async () => {
    vi.stubEnv('CI', '');
    vi.useFakeTimers();
    const { output } = capture(52, true);
    const error = new Error('offline');
    const signals = process.listenerCount('SIGINT');
    const keys = process.stdin.listenerCount('keypress');
    const task = () => {
      failWrites(output);
      return Promise.reject<string>(error);
    };
    await expect(tasks([{ title: 'Upload', task }], { output })).rejects.toBe(error);
    expect(vi.getTimerCount()).toBe(0);
    expect(process.listenerCount('SIGINT')).toBe(signals);
    expect(process.stdin.listenerCount('keypress')).toBe(keys);
  });
});

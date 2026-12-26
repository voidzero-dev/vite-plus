import { Writable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { progress } from '../progress-bar.ts';

// The filled and empty parts of the bar differ only in color, which picocolors enables at load.
vi.hoisted(() => {
  vi.stubEnv('FORCE_COLOR', '1');
  vi.stubEnv('NO_COLOR', undefined);
});

function startBar() {
  vi.stubEnv('CI', '');
  vi.useFakeTimers();
  let content = '';
  const output = Object.assign(
    new Writable({
      write(chunk: Buffer, _, done) {
        content += chunk.toString();
        done();
      },
    }),
    { columns: 80, isTTY: true },
  );
  const bar = progress({ output, max: 10, size: 10 });
  bar.start('Copying');
  const nextFrame = () => {
    content = '';
    vi.advanceTimersToNextTimer();
    // oxlint-disable-next-line no-control-regex
    const filled = /\u001b\[34m([━=]+)/.exec(content)?.[1].length ?? 0;
    return { content, filled };
  };
  return { bar, nextFrame };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('progress', () => {
  it.each([
    { steps: [4], filled: 4 },
    { steps: [4, -1], filled: 3 },
    { steps: [-1], filled: 0 },
    { steps: [4, -6], filled: 0 },
    { steps: [-6, 4], filled: 4 },
    { steps: [12, -1], filled: 9 },
  ])('fills $filled of 10 after the steps $steps', ({ steps, filled }) => {
    const { bar, nextFrame } = startBar();
    for (const step of steps) {
      bar.advance(step);
    }
    expect(nextFrame().filled).toBe(filled);
    bar.message('Retrying');
    expect(nextFrame()).toMatchObject({
      content: expect.stringContaining('Retrying'),
      filled,
    });
    bar.stop();
  });
});

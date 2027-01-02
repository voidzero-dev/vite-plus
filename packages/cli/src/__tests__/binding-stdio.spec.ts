import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

const binding = fileURLToPath(new URL('../../binding/index.cjs', import.meta.url));

// A message that fills the 64 KiB read buffer makes Node.js read again. That read
// must return at once when the pipe is empty, or it stops the main thread (#4347).
it.skipIf(process.platform === 'win32')(
  'leaves a piped stdin non-blocking in a process that imports it',
  async () => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        `process.stdin.once('data', () => setImmediate(() => process.stdout.write('answer')));
        require(${JSON.stringify(binding)});
        process.stdout.write('ready');`,
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );
    child.stdout.setEncoding('utf8');
    try {
      expect(await once(child.stdout, 'data')).toEqual(['ready']);
      child.stdin.write('x'.repeat(64 * 1024));
      const signal = AbortSignal.timeout(10_000);
      expect(await once(child.stdout, 'data', { signal })).toEqual(['answer']);
    } finally {
      child.kill('SIGKILL');
    }
  },
  20_000,
);

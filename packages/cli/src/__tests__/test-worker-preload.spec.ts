import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const preload = fileURLToPath(new URL('../test-worker-preload.ts', import.meta.url));
const script = `JSON.stringify({
  isOn: require('node:module').getCompileCacheDir() !== undefined,
  inherited: process.env.NODE_COMPILE_CACHE,
})`;

let temp: string;
beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'vp-test-worker-preload-'));
});
afterEach(() => {
  rmSync(temp, { recursive: true, force: true });
});

const cleanEnv = () => ({
  ...process.env,
  NODE_COMPILE_CACHE: undefined,
  NODE_DISABLE_COMPILE_CACHE: undefined,
  NODE_V8_COVERAGE: undefined,
  TMPDIR: temp,
  TEMP: temp,
});

it.each([
  ['turns the cache on without a variable that child processes inherit', {}, { isOn: true }],
  ['keeps the cache off for V8 coverage', { NODE_V8_COVERAGE: 'coverage' }, { isOn: false }],
  ['respects the opt-out', { NODE_DISABLE_COMPILE_CACHE: '1' }, { isOn: false }],
])('%s', (_, variables, expected) => {
  const output = execFileSync(process.execPath, ['--require', preload, '-p', script], {
    cwd: temp,
    encoding: 'utf8',
    env: { ...cleanEnv(), ...variables },
  });
  expect(JSON.parse(output)).toEqual(expected);
});

it('does not reach the processes that a test starts with `fork`', () => {
  const script = `
    const { getCompileCacheDir } = require('node:module');
    if (process.send) {
      process.send({ isOn: getCompileCacheDir() !== undefined, execArgv: process.execArgv });
    } else {
      require('node:child_process').fork(__filename).on('message', (child) => {
        console.log(JSON.stringify({ isOn: getCompileCacheDir() !== undefined, child }));
      });
    }`;
  const file = join(temp, 'fork.cjs');
  writeFileSync(file, script);
  const output = execFileSync(process.execPath, ['--no-warnings', '--require', preload, file], {
    encoding: 'utf8',
    env: cleanEnv(),
  });
  expect(JSON.parse(output)).toEqual({
    isOn: true,
    child: { isOn: false, execArgv: ['--no-warnings'] },
  });
});

it('stays off in a thread that a test starts', () => {
  const script = `
    const { getCompileCacheDir } = require('node:module');
    const { isMainThread, parentPort, Worker } = require('node:worker_threads');
    const isOn = getCompileCacheDir() !== undefined;
    if (isMainThread) {
      new Worker(__filename, { execArgv: ['--require', ${JSON.stringify(preload)}] })
        .on('message', (thread) => console.log(JSON.stringify({ isOn, thread })));
    } else {
      parentPort.postMessage({ isOn });
    }`;
  const file = join(temp, 'thread.cjs');
  writeFileSync(file, script);
  const output = execFileSync(process.execPath, ['--require', preload, file], {
    encoding: 'utf8',
    env: cleanEnv(),
  });
  expect(JSON.parse(output)).toEqual({ isOn: true, thread: { isOn: false } });
});

describe('when Vitest stops a worker', () => {
  const lockName = 'vite-plus-test.lock';

  // Does the same as Vitest: the worker writes the cache, answers, and stops
  // listening, and then the parent sends SIGTERM.
  async function stopWorker(prepare: (directory: string) => void) {
    writeFileSync(join(temp, 'dependency.cjs'), 'module.exports = () => 1;');
    const file = join(temp, 'worker.cjs');
    writeFileSync(
      file,
      `const Module = require('node:module');
      require('./dependency.cjs');
      process.once('message', () => {
        Module.flushCompileCache();
        process.send(require('node:fs').readdirSync(Module.getCompileCacheDir()));
      });
      process.send(Module.getCompileCacheDir());`,
    );
    const worker = fork(file, { env: cleanEnv(), execArgv: ['--require', preload] });
    const exit = once(worker, 'exit');
    const [directory] = await once(worker, 'message');
    prepare(String(directory));
    worker.send('stop');
    const [written] = await once(worker, 'message');
    // A process that ends by itself also writes the cache, so give it the time.
    const endedByItself = await Promise.race([exit.then(() => true), setTimeout(500, false)]);
    worker.kill();
    await exit;
    const hasCache = (files: Array<string>) => files.some((name) => name !== lockName);
    const files = readdirSync(String(directory));
    return {
      wrote: hasCache(written),
      endedByItself,
      hasLock: files.includes(lockName),
      hasCache: hasCache(files),
    };
  }

  it('writes the cache and releases the lock', async () => {
    expect(await stopWorker(() => {})).toMatchObject({ wrote: true, hasLock: false });
  });

  it('writes nothing while another worker writes', async () => {
    expect(await stopWorker((directory) => mkdirSync(join(directory, lockName)))).toEqual({
      wrote: false,
      endedByItself: false,
      hasLock: true,
      hasCache: false,
    });
  });

  it('removes the lock of a worker that was killed', async () => {
    const old = new Date(Date.now() - 120_000);
    const prepare = (directory: string) => {
      mkdirSync(join(directory, lockName));
      utimesSync(join(directory, lockName), old, old);
    };
    expect(await stopWorker(prepare)).toMatchObject({ wrote: false, hasLock: false });
  });
});

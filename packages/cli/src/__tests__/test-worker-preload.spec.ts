import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, expect, it } from 'vitest';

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

import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { evaluateNearestConfig } from '../check-package-config.ts';

let cwd: string;
let file: string;

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vp-check-package-')));
  file = join(cwd, 'vite.config.mjs');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** The environment that Rust passes on, with changes. */
function toolEnvs(changes: Record<string, string>): Record<string, string> {
  const envs = { ...process.env, ...changes };
  return Object.fromEntries(
    Object.entries(envs).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])),
  );
}

it('evaluates the config with the environment and the directory of the tools', async () => {
  const envs = toolEnvs({ VP_TEST_BOTH: 'tool', NODE_ENV: 'inherited' });
  vi.stubEnv('VP_TEST_LAUNCHER', '1');
  vi.stubEnv('VP_TEST_BOTH', 'launcher');
  writeFileSync(
    file,
    `const { VP_TEST_LAUNCHER, VP_TEST_BOTH, NODE_ENV } = process.env;
    process.send('ready'); process.send(null);
    setInterval(() => {}, 1000);
    export default {
      fmt: { ignorePatterns: [String(VP_TEST_LAUNCHER), VP_TEST_BOTH, NODE_ENV, process.cwd()] },
      lint: Object.freeze({}),
    };`,
  );
  const entry = await evaluateNearestConfig({ cwd, reads: ['fmt', 'lint'], envs }, undefined);
  expect(JSON.parse(entry!)).toMatchObject({
    path: file,
    covered: ['lint', 'fmt'],
    config: { fmt: { ignorePatterns: ['undefined', 'tool', 'inherited', cwd] } },
  });
});

it.each([
  { statement: "throw Error('failed')", shared: false },
  { statement: "Promise.reject(Error('failed'))", shared: false },
  { statement: 'process.exit(0)', shared: false },
  { statement: 'process.exitCode = 1', shared: false },
  { statement: "process.on('exit', () => { process.exitCode = 1; })", shared: false },
  { statement: 'process.exitCode = 0', shared: true },
])('shares a config with `$statement`: $shared', async ({ statement, shared }) => {
  writeFileSync(
    file,
    `${statement}; export default { fmt: Object.freeze({}), lint: Object.freeze({}) };`,
  );
  const context = { cwd, reads: ['fmt', 'lint'], envs: toolEnvs({}) };
  expect((await evaluateNearestConfig(context, undefined)) !== undefined).toBe(shared);
});

it.each([
  { reads: ['fmt', 'lint'], covered: undefined },
  { reads: ['fmt', 'lint', 'fmt'], covered: ['fmt'] },
])('evaluates the config only if several of the runs $reads need it', async (testCase) => {
  const { reads, covered } = testCase;
  writeFileSync(
    file,
    `export default { fmt: Object.freeze({}), lint: {}, get check() { throw Error('unused') } };`,
  );
  const context = { cwd, reads, envs: toolEnvs({}) };
  const entry = await evaluateNearestConfig(context, undefined);
  expect(entry && JSON.parse(entry).covered).toEqual(covered);
  expect(await evaluateNearestConfig(context, file)).toBeUndefined();
});

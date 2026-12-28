import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { loadNearestConfig } from '../check-package-config.ts';

let cwd: string;
let file: string;

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vp-check-package-')));
  file = join(cwd, 'vite.config.mjs');
  vi.spyOn(process, 'cwd').mockReturnValue(cwd);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it('evaluates the config with the environment of the tools', async () => {
  vi.stubEnv('VP_TEST_LAUNCHER', '1');
  vi.stubEnv('VP_TEST_BOTH', 'launcher');
  writeFileSync(
    file,
    `const { VP_TEST_LAUNCHER, VP_TEST_BOTH, VP_TEST_TOOL, NODE_ENV } = process.env;
    process.env.VP_TEST_BOTH = process.env.VP_TEST_CONFIG = 'config';
    export default {
      fmt: { ignorePatterns: [String(VP_TEST_LAUNCHER), VP_TEST_BOTH, VP_TEST_TOOL, NODE_ENV] },
      lint: Object.freeze({}),
    };`,
  );
  const envs = { VP_TEST_BOTH: 'tool', VP_TEST_TOOL: 'tool', NODE_ENV: 'inherited' };
  const shared = await loadNearestConfig({ cwd, reads: ['fmt', 'lint'], envs }, undefined);
  expect(shared?.fields).toEqual(['lint', 'fmt']);
  expect(shared?.result.config.fmt?.ignorePatterns).toEqual([
    'undefined',
    'tool',
    'tool',
    'inherited',
  ]);
  expect(process.env.VP_TEST_LAUNCHER).toBe('1');
  expect(process.env.VP_TEST_BOTH).toBe('launcher');
  expect(process.env).not.toHaveProperty('VP_TEST_TOOL');
  expect(process.env).not.toHaveProperty('VP_TEST_CONFIG');
});

it.each([
  { reads: ['fmt', 'lint'], fields: undefined },
  { reads: ['fmt', 'lint', 'fmt'], fields: ['fmt'] },
])('evaluates the config only if several of the runs $reads need it', async ({ reads, fields }) => {
  writeFileSync(
    file,
    `export default { fmt: Object.freeze({}), lint: {}, get check() { throw Error('unused') } };`,
  );
  const shared = await loadNearestConfig({ cwd, reads, envs: {} }, undefined);
  expect(shared?.fields).toEqual(fields);
  expect(await loadNearestConfig({ cwd, reads, envs: {} }, file)).toBeUndefined();
});

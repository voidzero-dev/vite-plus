import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getEnv } from '@voidzero-dev/vite-task-client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { readLiteralConfig } from '../../binding/index.js';
import { VITEST_MATCHER_TYPES_RULE } from '../oxlint-plugin-config.ts';
import { resolveConfigFields } from '../resolve-vite-config.ts';

vi.mock('@voidzero-dev/vite-task-client', { spy: true });
vi.mock('../../binding/index.js', { spy: true });

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'vp-check-config-')));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.mocked(getEnv).mockReset();
  vi.mocked(readLiteralConfig).mockClear();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it.each([
  { nodeEnv: undefined, taskEnv: undefined, expected: 'development' },
  { nodeEnv: undefined, taskEnv: 'production', expected: 'production' },
  { nodeEnv: 'test', taskEnv: 'production', expected: 'test' },
])(
  'reads only check settings with NODE_ENV set to $expected',
  async ({ nodeEnv, taskEnv, expected }) => {
    vi.stubEnv('NODE_ENV', nodeEnv);
    vi.mocked(getEnv).mockReturnValue(taskEnv);
    const file = path.join(dir, 'vite.config.mjs');
    writeFileSync(
      file,
      `export default () => ({
      check: { lint: process.env.NODE_ENV === ${JSON.stringify(expected)} },
      fmt: { semi: true },
      lint: { rules: {} },
      plugins: [{ name: 'unused', config() { throw new Error('unexpected hook') } }],
      get run() { throw new Error('unexpected task settings') },
    })`,
    );
    expect(await resolveConfigFields('check', dir)).toStrictEqual({
      path: file,
      dependencies: [file],
      config: {
        check: { lint: true },
        fmt: { semi: true },
        lint: {
          rules: { [VITEST_MATCHER_TYPES_RULE]: 'error' },
          jsPlugins: [
            { name: 'vite-plus', specifier: expect.stringMatching(/oxlint-plugin\.js$/) },
          ],
        },
      },
    });
  },
);

it('applies lint defaults to a frozen export without reading unrelated settings', async () => {
  writeFileSync(
    path.join(dir, 'vite.config.mjs'),
    `export default Object.freeze({
       lint: { rules: { eqeqeq: 'warn' } },
       get run() { throw new Error('unexpected task settings') },
     })`,
  );
  const loaded = await resolveConfigFields('check', dir);
  expect(loaded?.config).toMatchObject({
    lint: { rules: { eqeqeq: 'warn', [VITEST_MATCHER_TYPES_RULE]: 'error' } },
  });
});

// Rust runs its own static read before calling this fallback.
it.each(['check', 'run'] as const)(
  'loads %s settings without a second static read',
  async (command) => {
    const file = path.join(dir, 'vite.config.mjs');
    writeFileSync(file, 'export default { check: {}, fmt: {}, lint: {}, run: {} }');
    expect((await resolveConfigFields(command, dir))?.path).toBe(file);
    expect(readLiteralConfig).not.toHaveBeenCalled();
  },
);

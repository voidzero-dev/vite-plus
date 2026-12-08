import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getEnv } from '@voidzero-dev/vite-task-client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { resolveConfigFields } from '../resolve-vite-config.ts';
import { parseJsonObject } from '../utils/json-value.ts';

vi.mock('@voidzero-dev/vite-task-client', { spy: true });

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'vp-check-config-')));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.mocked(getEnv).mockReset();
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
    expect(parseJsonObject(await resolveConfigFields('check', dir))).toStrictEqual({
      configFile: file,
      check: { lint: true },
      fmt: { semi: true },
      lint: { rules: {} },
    });
  },
);

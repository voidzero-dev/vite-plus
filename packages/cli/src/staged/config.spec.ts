import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getEnv } from '@voidzero-dev/vite-task-client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { resolveStagedConfig } from './config.ts';

vi.mock(import('@voidzero-dev/vite-task-client'), async (importOriginal) => ({
  ...(await importOriginal()),
  getEnv: vi.fn<typeof getEnv>(),
}));

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'vp-staged-'));
  vi.stubEnv('VP_SKIP_STATIC_CONFIG', undefined);
  vi.stubEnv('NODE_ENV', undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.mocked(getEnv).mockReset();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it('reads literal rules in declaration order', async () => {
  writeFileSync(
    path.join(dir, 'vite.config.ts'),
    "export default { staged: { '*.ts': ['vp lint', 'vp fmt'], '*.js': 'vp check' } };",
  );
  const rules = await resolveStagedConfig(path.relative(process.cwd(), dir));
  expect(Object.entries(rules ?? {})).toEqual([
    ['*.ts', ['vp lint', 'vp fmt']],
    ['*.js', 'vp check'],
  ]);
});

it('honors the static config opt-out for literal rules', async () => {
  vi.stubEnv('VP_SKIP_STATIC_CONFIG', '1');
  writeFileSync(path.join(dir, 'vite.config.ts'), "export default { staged: { '*': 'vp fmt' } };");
  expect(await resolveStagedConfig(dir)).toEqual({ '*': 'vp fmt' });
});

it('surfaces config errors even when the rules are literal', async () => {
  writeFileSync(
    path.join(dir, 'vite.config.mjs'),
    `throw new Error('invalid settings');
     export default { staged: { '*': 'vp fmt' } };`,
  );
  await expect(resolveStagedConfig(dir)).rejects.toThrow('invalid settings');
});

it.each([
  { local: undefined, task: undefined, expected: 'development' },
  { local: undefined, task: 'production', expected: 'production' },
  { local: 'test', task: 'production', expected: 'test' },
])(
  'preserves the NODE_ENV inherited by tasks with local=$local and task=$task',
  async ({ local, task, expected }) => {
    vi.stubEnv('NODE_ENV', local);
    vi.mocked(getEnv).mockReturnValue(task);
    writeFileSync(
      path.join(dir, 'vite.config.ts'),
      "export default { staged: { '*': 'vp fmt' } };",
    );
    await resolveStagedConfig(dir);
    expect(process.env.NODE_ENV).toBe(expected);
    expect(vi.mocked(getEnv).mock.calls).toEqual(local === undefined ? [['NODE_ENV']] : []);
  },
);

it('does not inherit staged rules from a parent directory', async () => {
  writeFileSync(path.join(dir, 'vite.config.ts'), "export default { staged: { '*': 'vp fmt' } };");
  const child = path.join(dir, 'child');
  mkdirSync(child);
  expect(await resolveStagedConfig(child)).toBeUndefined();
});

it('keeps a top-level task function from an async config', async () => {
  writeFileSync(
    path.join(dir, 'vite.config.mjs'),
    `export default async ({ mode }) => ({
       staged: (files) => [mode, process.env.NODE_ENV, ...files].join(' '),
     });`,
  );
  const task = await resolveStagedConfig(dir);
  expect(typeof task === 'function' && (await task(['a.ts']))).toBe('development development a.ts');
});

it.each([undefined, '1'])(
  'ignores plugin changes to task functions with VP_SKIP_STATIC_CONFIG=%s',
  async (skip) => {
    vi.stubEnv('VP_SKIP_STATIC_CONFIG', skip);
    writeFileSync(
      path.join(dir, 'vite.config.mjs'),
      `export default () => ({
       staged: { '*.ts': async (files) => 'vp fmt ' + files.join(' ') },
       plugins: [{ name: 'rules', config(c) { c.staged = { '*': 'vp lint' } } }],
     });`,
    );
    const rules = await resolveStagedConfig(dir);
    const task = typeof rules === 'object' && rules?.['*.ts'];
    expect(typeof task === 'function' && (await task(['a.ts']))).toBe('vp fmt a.ts');
  },
);

it('does not run tasks provided only by a plugin', async () => {
  writeFileSync(
    path.join(dir, 'vite.config.mjs'),
    `export default {
       plugins: [{ name: 'rules', config: () => ({ staged: { '*': 'vp fmt' } }) }],
     };`,
  );
  expect(await resolveStagedConfig(dir)).toBeUndefined();
});

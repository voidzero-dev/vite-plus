import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getEnv } from '@voidzero-dev/vite-task-client';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';

import { findStagedConfig, resolveStagedConfig } from './config.ts';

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
  vi.mocked(getEnv).mockReset();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function writeLiteralRules(): void {
  writeFileSync(path.join(dir, 'vite.config.ts'), "export default { staged: { '*': 'vp fmt' } };");
}

function writeMonorepo(root: string): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, 'package.json'), '{ "name": "repo", "private": true }');
  writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
  writeFileSync(path.join(root, 'vite.config.ts'), "export default { staged: { '*': 'vp fmt' } };");
}

function writePackage(root: string, name: string, config?: string): string {
  const pkg = path.join(root, 'packages', name);
  mkdirSync(path.join(pkg, 'src'), { recursive: true });
  writeFileSync(path.join(pkg, 'package.json'), `{ "name": "${name}" }`);
  if (config !== undefined) {
    writeFileSync(path.join(pkg, 'vite.config.ts'), `export default ${config};`);
  }
  return pkg;
}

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
  writeLiteralRules();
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
    writeLiteralRules();
    await resolveStagedConfig(dir);
    expect(process.env.NODE_ENV).toBe(expected);
    expect(vi.mocked(getEnv).mock.calls).toEqual(local === undefined ? [['NODE_ENV']] : []);
  },
);

it('does not inherit staged rules from a parent directory', async () => {
  writeLiteralRules();
  const child = path.join(dir, 'child');
  mkdirSync(child);
  expect(await resolveStagedConfig(child)).toBeUndefined();
  // Outside a monorepo, the lookup stays in the given directory.
  expect(await findStagedConfig(child)).toBeUndefined();
});

describe('findStagedConfig in a monorepo', () => {
  it('uses the root rules from a package without a config', async () => {
    writeMonorepo(dir);
    const app = writePackage(dir, 'app');
    expect(await findStagedConfig(path.join(app, 'src'))).toEqual({
      config: { '*': 'vp fmt' },
      dir,
    });
  });

  it('skips a package config that does not define staged', async () => {
    writeMonorepo(dir);
    const lib = writePackage(dir, 'lib', '{ build: { minify: false } }');
    expect(await findStagedConfig(lib)).toEqual({ config: { '*': 'vp fmt' }, dir });
  });

  it('prefers the package rules', async () => {
    writeMonorepo(dir);
    const web = writePackage(dir, 'web', "{ staged: { '*.ts': 'vp lint' } }");
    expect(await findStagedConfig(web)).toEqual({ config: { '*.ts': 'vp lint' }, dir: web });
  });

  it('does not look above the monorepo root', async () => {
    writeLiteralRules();
    const root = path.join(dir, 'repo');
    writeMonorepo(root);
    rmSync(path.join(root, 'vite.config.ts'));
    const app = writePackage(root, 'app');
    expect(await findStagedConfig(app)).toBeUndefined();
  });
});

it('keeps a top-level task function from an async config', async () => {
  writeFileSync(
    path.join(dir, 'vite.config.mjs'),
    `export default async ({ mode }) => ({
       staged: (files) => [mode, process.env.NODE_ENV, ...files].join(' '),
     });`,
  );
  const task = await resolveStagedConfig(dir);
  assert(typeof task === 'function');
  expect(await task(['a.ts'])).toBe('development development a.ts');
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
    assert(typeof rules === 'object');
    const task = rules['*.ts'];
    assert(typeof task === 'function');
    expect(await task(['a.ts'])).toBe('vp fmt a.ts');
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

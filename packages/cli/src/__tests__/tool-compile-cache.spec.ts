import { execFileSync } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fmt } from '../resolve-fmt.ts';
import { lint } from '../resolve-lint.ts';
import { test } from '../resolve-test.ts';
import { withCompileCache } from '../utils/compile-cache.ts';

/** The directory that `module.enableCompileCache()` picks without arguments. */
function nodeDefaultCacheDir() {
  const env = { ...process.env };
  delete env.NODE_COMPILE_CACHE;
  delete env.NODE_DISABLE_COMPILE_CACHE;
  return execFileSync(
    process.execPath,
    ['-p', "require('node:module').enableCompileCache().directory"],
    { env, encoding: 'utf8' },
  ).trim();
}

describe('tool compile cache', () => {
  beforeEach(() => {
    vi.stubEnv('CI', undefined);
    vi.stubEnv('NODE_COMPILE_CACHE', undefined);
    vi.stubEnv('NODE_DISABLE_COMPILE_CACHE', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("adds Node.js's default cache directory", () => {
    expect(withCompileCache({ NODE_ENV: 'production' })).toEqual({
      NODE_ENV: 'production',
      NODE_COMPILE_CACHE: nodeDefaultCacheDir(),
    });
  });

  it.each([
    ['CI', 'true'],
    ['NODE_COMPILE_CACHE', '/custom/compile-cache'],
    ['NODE_DISABLE_COMPILE_CACHE', '1'],
  ])('adds nothing while %s is set', (name, value) => {
    vi.stubEnv(name, value);

    expect(withCompileCache({ NODE_ENV: 'production' })).toEqual({ NODE_ENV: 'production' });
  });

  it.each([
    { name: 'oxlint', resolve: lint },
    { name: 'oxfmt', resolve: fmt },
  ])('turns on the compile cache for $name', async ({ resolve }) => {
    const { envs } = await resolve();

    expect(envs.NODE_COMPILE_CACHE).toBe(nodeDefaultCacheDir());
  });

  // Vitest turns on the cache for its test workers only where it pays off, and
  // removes the variable before the tests run. A variable from vp would bypass
  // that choice and reach the tests.
  it('leaves the compile cache of the test workers to Vitest', async () => {
    const { envs } = await test(null, { cwd: process.cwd(), args: [] });

    expect(envs).not.toHaveProperty('NODE_COMPILE_CACHE');
  });
});

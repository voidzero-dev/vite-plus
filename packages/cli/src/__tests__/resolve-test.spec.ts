import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { test } from '../resolve-test.ts';
import { resolveBundled } from '../utils/constants.ts';

describe('resolve-test', () => {
  it('resolves a vitest binary that exists', async () => {
    const { binPath } = await test(null, { cwd: process.cwd(), args: [], useProjectVite: false });

    expect(binPath).toBeTruthy();
    expect(
      existsSync(binPath),
      `vitest binPath should point to an existing file, got: ${binPath}`,
    ).toBe(true);
    expect(binPath).toContain('vitest');
  });

  it.each([
    { args: ['--filesOnly', 'list'], skipRunPrefix: true },
    { args: ['--globals', 'dev'], skipRunPrefix: true },
    { args: ['--filesOnly', 'list', '--bogus'], skipRunPrefix: false },
    { args: ['--globals', 'list', '--staticParseConcurrency'], skipRunPrefix: false },
    { args: ['--pass-with-no-tests', 'run'], skipRunPrefix: false },
    { args: ['--testNamePattern', 'run'], skipRunPrefix: false },
    { args: ['--help=true', 'list'], skipRunPrefix: false },
  ])('decides whether to keep the implicit run for $args', async ({ args, skipRunPrefix }) => {
    const result = await test(null, { cwd: process.cwd(), args, useProjectVite: false });
    expect(result.skipVitestRunPrefix).toBe(skipRunPrefix);
  });

  // `vp test` MUST run the Vitest bundled with the CLI, not a project-local
  // copy: the `vite-plus/test*` shims `export * from 'vitest'`, which Node
  // resolves to vite-plus's own bundled Vitest. Spawning a different physical
  // Vitest as the runner yields two copies in one run — a classic source of
  // internal-state / mock-hoisting mismatches.
  describe('prefers the bundled vitest over a project-local copy', () => {
    let originalCwd: string;
    let projectDir: string;

    beforeEach(() => {
      originalCwd = process.cwd();
      // realpath so comparisons match `require.resolve` output, which resolves
      // symlinks (macOS `tmpdir()` is /var → /private/var).
      projectDir = realpathSync(mkdtempSync(join(tmpdir(), 'vp-resolve-test-')));
      // A fake project-local vitest that must NOT be selected as the runner.
      const fakeVitest = join(projectDir, 'node_modules', 'vitest');
      mkdirSync(fakeVitest, { recursive: true });
      writeFileSync(
        join(fakeVitest, 'package.json'),
        JSON.stringify({
          name: 'vitest',
          version: '0.0.0-fake-project-copy',
          bin: { vitest: 'fake.mjs' },
        }),
      );
      writeFileSync(join(fakeVitest, 'fake.mjs'), '');
      process.chdir(projectDir);
    });

    afterEach(() => {
      process.chdir(originalCwd);
      rmSync(projectDir, { recursive: true, force: true });
    });

    it('runs the bundled vitest, never the project copy', async () => {
      const { binPath } = await test(null, { cwd: process.cwd(), args: [], useProjectVite: false });

      expect(
        binPath.startsWith(projectDir),
        `runner should be the bundled vitest, not the project copy at ${projectDir}, got: ${binPath}`,
      ).toBe(false);
      expect(binPath).not.toContain('0.0.0-fake');
      expect(existsSync(binPath)).toBe(true);
    });

    it('prefers the CLI dependency even when the project can resolve its own copy', () => {
      const projectRequire = createRequire(join(projectDir, 'package.json'));
      expect(projectRequire.resolve('vitest/package.json').startsWith(projectDir)).toBe(true);
      expect(resolveBundled('vitest/package.json').startsWith(projectDir)).toBe(false);
    });
  });
});

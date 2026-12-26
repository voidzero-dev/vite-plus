import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveRolldown } from '../resolve-rolldown.ts';
import { writeCli, writeCore, writeRolldown } from './vite-plus-fixture.ts';

/**
 * The error message from a process with the given Node.js options. pnpm injects
 * NODE_PATH, which can supply the packages of this repository, so the process
 * has no global search paths.
 */
function resolveError(modulePath: string, options: Array<string> = []): string {
  const source = `
import { resolveRolldown } from ${JSON.stringify(new URL('../resolve-rolldown.ts', import.meta.url).href)};
try {
  resolveRolldown('rolldown', ${JSON.stringify(modulePath)});
} catch (error) {
  console.log(error.message);
}`;
  return execFileSync(
    process.execPath,
    ['--no-global-search-paths', ...options, '--input-type=module', '--eval', source],
    { encoding: 'utf8' },
  );
}

describe('resolveRolldown', () => {
  let cli: string;
  let vite: string;
  let modulePath: string;

  beforeEach(() => {
    cli = realpathSync(mkdtempSync(join(tmpdir(), 'vp-rolldown-')));
    vite = join(cli, 'node_modules', 'vite');
    modulePath = join(cli, 'dist', 'pack-bin.js');
    writeCli(cli);
  });

  afterEach(() => {
    rmSync(cli, { recursive: true, force: true });
  });

  it('uses the Rolldown that core exports', () => {
    writeCore(vite);
    // An unrelated copy next to the CLI must not win.
    writeRolldown(join(cli, 'node_modules', 'rolldown'));

    expect(resolveRolldown('rolldown', modulePath)).toBe(join(vite, 'rolldown.js'));
    expect(resolveRolldown('rolldown/filter', modulePath)).toBe(join(vite, 'filter.js'));
  });

  it('uses the Rolldown dependency of an upstream Vite', () => {
    writeCore(vite, 'vite', '8.4.6');
    const rolldown = join(vite, 'node_modules', 'rolldown');
    writeRolldown(rolldown);
    writeRolldown(join(cli, 'node_modules', 'rolldown'));

    expect(resolveRolldown('rolldown', modulePath)).toBe(join(rolldown, 'index.js'));
    expect(resolveRolldown('rolldown/filter', modulePath)).toBe(join(rolldown, 'filter.js'));
  });

  it('names a Vite that has no Rolldown', () => {
    writeCore(vite, 'vite', '7.3.8');
    // Vite 7 does not use the copy that another package installs.
    writeRolldown(join(cli, 'node_modules', 'rolldown'));

    expect(() => resolveRolldown('rolldown', modulePath)).toThrow(
      '`vp pack` uses the Rolldown of Vite 8 or later, but vite@7.3.8 at',
    );
  });

  it('reports a missing Rolldown dependency of an upstream Vite', () => {
    writeCore(vite, 'vite', '8.4.6');

    const error = resolveError(modulePath);
    expect(error).toContain('Could not resolve `rolldown` from vite@8.4.6 at');
    expect(error).toContain('Run `vp install`.');
  });

  it('reports a missing Vite', () => {
    expect(resolveError(modulePath)).toContain(
      'Could not resolve the bundled Vite dependency. Run `vp install`.',
    );
  });

  it('names the Node.js option that disables require(esm)', () => {
    writeCore(vite);

    expect(resolveError(modulePath)).toBe('');
    expect(resolveError(modulePath, ['--no-experimental-require-module'])).toContain(
      'Remove `--no-experimental-require-module`',
    );
  });

  it('keeps the error for a broken Rolldown installation', () => {
    writeCore(vite, 'vite', '8.4.6');
    const rolldown = join(vite, 'node_modules', 'rolldown');
    writeRolldown(rolldown);
    writeFileSync(
      join(rolldown, 'package.json'),
      JSON.stringify({ name: 'rolldown', exports: {} }),
    );

    expect(() => resolveRolldown('rolldown', modulePath)).toThrow('No "exports" main defined');
  });
});

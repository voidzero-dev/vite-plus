import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveViteBin, resolveViteRoot } from '../resolve-vite.ts';
import { writeCli, writeCore, writePackageJson } from './vite-plus-fixture.ts';

describe('resolveViteRoot', () => {
  const cwd = resolve('workspace');

  it.each(
    [
      [],
      ['--mode', 'production'],
      ['--outDir', 'dist', '--emptyOutDir'],
      ['--host', '127.0.0.1', '--port', '4173'],
      ['--sourcemap', 'inline'],
    ].map((args) => ({ args })),
  )('uses the dispatched cwd for $args', ({ args }) => {
    expect(resolveViteRoot({ cwd, args })).toBe(cwd);
  });

  it.each(
    [
      ['packages/app'],
      ['packages/app', '--mode', 'production'],
      ['--mode', 'production', 'packages/app'],
      ['-m=production', 'packages/app'],
      ['--outDir=dist', 'packages/app'],
      ['--emptyOutDir', 'packages/app'],
      ['packages/app', '--bypass-lock'],
      ['--bypassLock', 'packages/app'],
      ['--no-clearScreen', 'packages/app'],
      ['-w', 'packages/app'],
      ['--strictPort', 'packages/app'],
      ['--host', '127.0.0.1', 'packages/app'],
      ['--sourcemap', 'inline', 'packages/app'],
      ['packages/app', '--', 'ignored'],
    ].map((args) => ({ args })),
  )('resolves the positional root in $args', ({ args }) => {
    expect(resolveViteRoot({ cwd, args })).toBe(resolve(cwd, 'packages/app'));
  });
});

describe('resolveViteBin', () => {
  let root: string;
  let project: string;
  let cliModule: string;
  let cliVite: string;

  function writeUpstreamVite(bin: string | Record<string, string>, entry: string): void {
    writePackageJson(cliVite, {
      name: 'vite',
      version: '8.4.6',
      bin,
      exports: { './package.json': './package.json' },
    });
    mkdirSync(dirname(join(cliVite, entry)), { recursive: true });
    writeFileSync(join(cliVite, entry), '');
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'vp-vite-bin-')));
    project = join(root, 'project');
    cliModule = join(root, 'cli', 'dist', 'bin.js');
    cliVite = join(root, 'cli', 'node_modules', 'vite');
    writeCli(join(root, 'cli'));
    writePackageJson(project, { devDependencies: { vite: '*' } });
    mkdirSync(cliVite, { recursive: true });
    mkdirSync(join(project, 'node_modules'));
    symlinkSync(cliVite, join(project, 'node_modules', 'vite'), 'junction');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it.each([{ bin: { vite: 'custom/cli.js' } }, { bin: './custom/cli.js' }])(
    'starts the public entry of upstream Vite with the opt-in and bin $bin',
    ({ bin }) => {
      writeUpstreamVite(bin, 'custom/cli.js');
      expect(resolveViteBin(project, true, cliModule)).toBe(join(cliVite, 'custom', 'cli.js'));
    },
  );

  it('rejects upstream Vite without the opt-in', () => {
    writeUpstreamVite({ vite: 'bin/vite.js' }, 'bin/vite.js');
    expect(() => resolveViteBin(project, false, cliModule)).toThrow('found vite@8.4.6');
  });

  it('reports upstream Vite without its CLI entry', () => {
    writeUpstreamVite({ vite: 'bin/vite.js' }, 'bin/vite.js');
    rmSync(join(cliVite, 'bin'), { recursive: true });
    expect(() => resolveViteBin(project, true, cliModule)).toThrow(
      `Could not find the Vite CLI at ${join(cliVite, 'bin', 'vite.js')}`,
    );
  });

  it.each([
    { declared: true, manifest: { devDependencies: { vite: '*' } } },
    { declared: false, manifest: {} },
  ])('rejects a partial override with the opt-in (declared: $declared)', ({ manifest }) => {
    writePackageJson(project, manifest);
    rmSync(join(project, 'node_modules', 'vite'), { recursive: true });
    writeCore(cliVite);
    writeCore(join(project, 'node_modules', 'vite'), 'vite', '8.4.6');
    expect(() => resolveViteBin(project, true, cliModule)).toThrow('but found vite@8.4.6');
  });

  it('checks a stale core with the opt-in', () => {
    writeCore(cliVite, '@voidzero-dev/vite-plus-core', '0.0.0-stale');
    expect(() => resolveViteBin(project, true, cliModule)).toThrow(
      'found @voidzero-dev/vite-plus-core@0.0.0-stale',
    );
  });
});

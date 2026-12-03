import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pkgRoot } from '../../utils/path.ts';
import { resolveVarlockPackage } from '../varlock.ts';

// Runs the bundled varlock CLI with the built `./plugin` export, like a
// project that has `vite-plus` in node_modules and no `varlock` dependency.
describe('the vite-plus varlock plugin', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-varlock-plugin-'));
    fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.symlinkSync(pkgRoot, path.join(dir, 'node_modules', 'vite-plus'), 'junction');
    fs.writeFileSync(path.join(dir, 'package.json'), '{ "name": "app", "private": true }\n');
    fs.writeFileSync(
      path.join(dir, '.env.schema'),
      [
        '# @defaultSensitive=false',
        '# @plugin(vite-plus) @generateVitePlusTypes(path=env.d.ts, importMetaEnv=none)',
        '# ---',
        '# @type=port',
        'API_PORT=3000',
        '',
      ].join('\n'),
    );
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function load() {
    return spawnSync(
      process.execPath,
      [resolveVarlockPackage().cli, 'load', '--format', 'json', '--agent'],
      {
        cwd: dir,
        env: { ...process.env, VARLOCK_TELEMETRY_DISABLED: '1' },
        encoding: 'utf8',
      },
    );
  }

  it('makes varlock write types for vite-plus/dotenv itself', () => {
    const first = load();
    expect(first.stderr).toBe('');
    expect(first.status).toBe(0);
    const file = path.join(dir, 'env.d.ts');
    const types = fs.readFileSync(file, 'utf8');
    expect(types).toContain("declare module 'varlock/env' {");
    expect(types).toContain("declare module 'vite-plus/dotenv' {");
    expect(types).toContain('API_PORT: number;');
    expect(types).not.toContain('interface ImportMetaEnv');

    // The next load generates the same text, so varlock leaves the file alone.
    const writtenAt = fs.statSync(file).mtimeMs;
    expect(load().status).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(types);
    expect(fs.statSync(file).mtimeMs).toBe(writtenAt);
  });
});

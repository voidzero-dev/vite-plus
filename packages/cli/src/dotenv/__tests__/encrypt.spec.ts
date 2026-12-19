import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pkgRoot } from '../../utils/path.ts';

// Runs the built CLI with varlock's file-based key, which lives under
// XDG_CONFIG_HOME, so the test neither prompts for Touch ID nor touches the
// user's keys.
describe('vp dotenv encrypt and lock', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-encrypt-'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{ "name": "app", "private": true }\n');
    fs.writeFileSync(
      path.join(dir, '.env.schema'),
      '# @defaultSensitive=false\n# ---\n# @required @sensitive\nSECRET=\n',
    );
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function vp(args: Array<string>, input?: string) {
    return spawnSync(process.execPath, [path.join(pkgRoot, 'bin', 'vp'), 'dotenv', ...args], {
      cwd: dir,
      input,
      encoding: 'utf8',
      env: {
        ...process.env,
        XDG_CONFIG_HOME: path.join(dir, 'xdg'),
        _VARLOCK_FORCE_FILE_ENCRYPTION_FALLBACK: '1',
        VARLOCK_TELEMETRY_DISABLED: '1',
      },
    });
  }

  it('encrypts a value from stdin into a reference that loads back', () => {
    const encrypted = vp(['encrypt'], 'sk_live_123\n');
    const reference = /varlock\("local:[^"]+"\)/.exec(encrypted.stdout)?.[0];
    expect(encrypted.status).toBe(0);
    expect(reference).toBeDefined();

    fs.writeFileSync(path.join(dir, '.env.local'), `SECRET=${reference}\n`);
    const revealed = vp(['print', '--reveal']);
    expect(revealed.status).toBe(0);
    expect(revealed.stdout).toContain('sk_live_123');
  });

  it('passes keychain arguments, --help included, to varlock keychain', () => {
    fs.rmSync(path.join(dir, '.env.schema'));

    const help = vp(['keychain', '--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Manage macOS Keychain items used by keychain()');
  });

  // On macOS the command would read the real Keychain.
  it.skipIf(process.platform === 'darwin')('reports that keychain needs macOS', () => {
    const result = vp(['keychain', 'list']);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain('varlock keychain is only supported on macOS');
  });

  it('needs no schema to encrypt one value or to lock the session', () => {
    fs.rmSync(path.join(dir, '.env.schema'));

    expect(vp(['encrypt'], 'value\n').stdout).toMatch(/varlock\("local:[^"]+"\)/);
    const locked = vp(['lock']);
    expect(locked.status).toBe(0);
    expect(locked.stdout).toContain('The file backend does not support biometric lock.');
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  fetchNpmResource,
  getNpmAuthHeader,
  getNpmRegistry,
  redactUrlCredentials,
} from '../npm-config.ts';

describe('getNpmRegistry / getNpmAuthHeader', () => {
  let homeDir: string;
  let projectDir: string;
  let originalEnv: Record<string, string | undefined>;

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-npm-home-'));
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-npm-proj-'));
    originalEnv = {};
    for (const key of Object.keys(process.env)) {
      if (key.toLowerCase().startsWith('npm_config_')) {
        originalEnv[key] = process.env[key];
        delete process.env[key];
      }
    }
    // The native config loader caches the home directory, so select the user file explicitly.
    vi.stubEnv('npm_config_userconfig', path.join(homeDir, '.npmrc'));
    vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  });

  it('falls back to the public registry when nothing is configured', () => {
    expect(getNpmRegistry()).toBe('https://registry.npmjs.org');
  });

  it('ignores `.npmrc` files above the project root', () => {
    fs.writeFileSync(path.join(projectDir, '.npmrc'), 'registry=https://parent.example.com/\n');
    const packageDir = path.join(projectDir, 'app');
    fs.mkdirSync(packageDir);
    fs.writeFileSync(path.join(packageDir, 'package.json'), '{}');
    vi.spyOn(process, 'cwd').mockReturnValue(packageDir);
    expect(getNpmRegistry()).toBe('https://registry.npmjs.org');
  });

  it('resolves `@scope:registry=` overrides ahead of the default', () => {
    fs.writeFileSync(
      path.join(projectDir, '.npmrc'),
      [
        'registry=https://default.example.com/',
        '@your-org:registry=https://scoped.example.com/',
      ].join('\n') + '\n',
    );
    expect(getNpmRegistry('@your-org')).toBe('https://scoped.example.com');
    expect(getNpmRegistry('@other')).toBe('https://default.example.com');
  });

  it('returns `_authToken` credentials only for a matching host', () => {
    fs.writeFileSync(path.join(projectDir, '.npmrc'), '//private.example.com/:_authToken=SECRET\n');
    expect(getNpmAuthHeader('https://private.example.com/some/path')).toBe('Bearer SECRET');
    expect(getNpmAuthHeader('https://other.example.com/pkg')).toBeUndefined();
  });
});

describe('URL credential redaction', () => {
  it('masks userinfo and keeps the rest of the URL', () => {
    expect(redactUrlCredentials('failed: https://user:token@reg.example/@scope/create?x=a@b')).toBe(
      'failed: https://***@reg.example/@scope/create?x=a@b',
    );
    expect(redactUrlCredentials('https://user@example.com:token@reg.example/pkg')).toBe(
      'https://***@reg.example/pkg',
    );
    expect(redactUrlCredentials('https://registry.npmjs.org/@scope/create')).toBe(
      'https://registry.npmjs.org/@scope/create',
    );
  });

  it('keeps credentials out of fetch errors', async () => {
    // Node's fetch rejects credential URLs locally, so this makes no network request.
    const error = await fetchNpmResource('https://user:token@reg.example/pkg', {
      timeoutMs: 1000,
    }).catch((error_: unknown) => error_);
    expect(error).toMatchObject({
      message: expect.stringContaining('https://***@reg.example/pkg'),
      stack: expect.not.stringContaining('token'),
    });
    expect(error).not.toHaveProperty('cause');
  });
});

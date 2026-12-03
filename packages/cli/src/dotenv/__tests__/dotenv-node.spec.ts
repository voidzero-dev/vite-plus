import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pkgRoot } from '../../utils/path.ts';

// Imports the built `vite-plus/dotenv` with Node.js, the way a config file
// does before the Vite integration has loaded the env.
describe('vite-plus/dotenv under the node condition', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-node-'));
    fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.symlinkSync(pkgRoot, path.join(dir, 'node_modules', 'vite-plus'), 'junction');
    fs.writeFileSync(path.join(dir, 'package.json'), '{ "name": "app", "private": true }\n');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function readEnv(script: string, env: NodeJS.ProcessEnv = {}) {
    const { __VARLOCK_ENV: _parentEnv, ...inherited } = process.env;
    return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: dir,
      env: { ...inherited, VARLOCK_TELEMETRY_DISABLED: '1', ...env },
      encoding: 'utf8',
    });
  }

  it('loads the schema the first time code reads ENV', () => {
    fs.writeFileSync(
      path.join(dir, '.env.schema'),
      '# @defaultSensitive=false\n# ---\n# @type=port\nAPI_PORT=3000\n',
    );

    const result = readEnv(
      "import { ENV } from 'vite-plus/dotenv'; console.log(JSON.stringify({ port: ENV.API_PORT, loaded: process.env.__VARLOCK_ENV !== undefined }));",
    );

    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({ port: 3000, loaded: true });
  });

  it('reads changed env files again in a later turn', () => {
    fs.writeFileSync(
      path.join(dir, '.env.schema'),
      '# @defaultSensitive=false\n# ---\n# @type=port\nAPI_PORT=3000\n',
    );

    const result = readEnv(
      [
        "import fs from 'node:fs';",
        "import { ENV } from 'vite-plus/dotenv';",
        'const first = ENV.API_PORT;',
        String.raw`fs.writeFileSync('.env.local', 'API_PORT=4000\n');`,
        'const sameTurn = ENV.API_PORT;',
        'await new Promise((resolve) => setTimeout(resolve, 0));',
        'console.log(JSON.stringify({ first, sameTurn, later: ENV.API_PORT }));',
      ].join('\n'),
    );

    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({ first: 3000, sameTurn: 3000, later: 4000 });
  });

  it('reports an invalid config and returns no values instead of throwing', () => {
    fs.writeFileSync(
      path.join(dir, '.env.schema'),
      '# @defaultSensitive=false\n# ---\n# @type=port\nAPI_PORT=3000\n# @required\nSECRET=\n',
    );

    const result = readEnv(
      "import { ENV } from 'vite-plus/dotenv'; console.log(JSON.stringify({ port: ENV.API_PORT ?? null }));",
    );

    expect(JSON.parse(result.stdout)).toEqual({ port: null });
    expect(result.stderr).toContain('SECRET');
    expect(result.stderr).toContain('config has errors');
  });

  it('leaves ENV alone without a schema', () => {
    const result = readEnv(
      String.raw`import { ENV } from 'vite-plus/dotenv'; try { ENV.API_PORT; } catch (error) { console.log(error.message.split('\n')[0]); }`,
    );

    expect(result.stdout).toContain('varlock ENV not initialized');
  });
});

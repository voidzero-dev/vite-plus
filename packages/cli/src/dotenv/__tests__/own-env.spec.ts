import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { InlineConfig } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { restoreClientEnv, unloadUnusedSchema } from '../own-env.ts';
import { loadedSchemaRoot, recordLoadedSchema } from '../process-schema.ts';
import type { FakeVarlock } from './fake-integration.ts';
import { createFakeVarlock, resetProcessState } from './fake-integration.ts';
import { resolveTestConfig } from './test-config.ts';

let root: string;
let varlock: FakeVarlock;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-own-env-')));
  resetProcessState();
  varlock = createFakeVarlock();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetProcessState();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Put `values` into the process as a schema load does. `userEnv` is the env before it. */
function loadSchemaWith(values: Record<string, string>, userEnv: NodeJS.ProcessEnv = {}): void {
  const config = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }]));
  varlock.integration.varlockLoadedEnv = { config };
  for (const [key, value] of Object.entries({ ...values, __VARLOCK_ENV: 'the graph' })) {
    vi.stubEnv(key, value);
  }
  recordLoadedSchema(root, {
    integration: varlock.integration,
    userEnv: () => userEnv,
    directory: root,
  });
}

/** The variables in the client env of `config`, before and after `restoreClientEnv`. */
async function clientEnv(config: InlineConfig = {}) {
  const { resolved } = await resolveTestConfig(
    { root, ...config },
    { command: 'build', mode: 'production' },
  );
  const variables = () => {
    const { BASE_URL: _base, DEV: _dev, MODE: _mode, PROD: _prod, ...rest } = resolved.env;
    return rest;
  };
  const before = variables();
  restoreClientEnv(resolved);
  return { before, after: variables() };
}

describe('restoreClientEnv', () => {
  it('gives a config without a schema the values of its own files', async () => {
    fs.writeFileSync(path.join(root, '.env'), 'VITE_API=own\nVITE_OWN=own\n');
    loadSchemaWith({ VITE_API: 'schema', VITE_SCHEMA: 'schema' });
    const { before, after } = await clientEnv();
    expect(before).toEqual({ VITE_API: 'schema', VITE_OWN: 'own', VITE_SCHEMA: 'schema' });
    expect(after).toEqual({ VITE_API: 'own', VITE_OWN: 'own' });
    expect(process.env.VITE_API).toBe('schema');
  });

  it('keeps the variables of the shell, and those that the config file set', async () => {
    // No variable of the machine has this prefix. A CI image can set `APP_UID`.
    fs.writeFileSync(path.join(root, '.env'), 'OWN_SHELL=file\nOWN_CONFIG=file\n');
    loadSchemaWith({ OWN_SHELL: 'schema', OWN_CONFIG: 'schema' }, { OWN_SHELL: 'shell' });
    vi.stubEnv('OWN_CONFIG', 'config');
    const { after } = await clientEnv({ envPrefix: ['VITE_', 'OWN_'] });
    expect(after).toEqual({ OWN_SHELL: 'shell', OWN_CONFIG: 'config' });
  });

  it('changes nothing without a loaded schema', async () => {
    vi.stubEnv('VITE_API', 'shell');
    expect(await clientEnv()).toEqual({
      before: { VITE_API: 'shell' },
      after: { VITE_API: 'shell' },
    });
  });
});

describe('unloadUnusedSchema', () => {
  it('takes the values out of the process', () => {
    vi.stubEnv('OTHER', 'other');
    loadSchemaWith({ SHELL_VALUE: 'schema', SCHEMA_VALUE: 'schema' }, { SHELL_VALUE: 'shell' });
    unloadUnusedSchema([]);
    expect(process.env).toMatchObject({ OTHER: 'other', SHELL_VALUE: 'shell' });
    expect(process.env).not.toHaveProperty('SCHEMA_VALUE');
    expect(process.env).not.toHaveProperty('__VARLOCK_ENV');
    expect(loadedSchemaRoot()).toBeUndefined();
    vi.stubEnv('SHELL_VALUE', 'new');
    unloadUnusedSchema([]);
    expect(process.env.SHELL_VALUE).toBe('new');
  });
});

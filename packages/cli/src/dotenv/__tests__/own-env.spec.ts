import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import type { InlineConfig } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defineConfig } from '../../define-config.ts';
import type { LoadedEnvGraph } from '../integration.ts';
import { TEST_ENV_MARK } from '../integration.ts';
import {
  appliedGraph,
  recordAppliedGraph,
  recordFailedLoad,
  requestLoad,
} from '../load-request.ts';
import { loadEnv, restoreClientEnv, unloadUnusedSchema } from '../own-env.ts';
import {
  loadedSchemaRoot,
  recordAutoLoad,
  recordLoadedSchema,
  startEnvironment,
} from '../process-schema.ts';
import type { FakeVarlock } from './fake-integration.ts';
import { createFakeVarlock, resetProcessState } from './fake-integration.ts';
import { resolveTestConfig } from './test-config.ts';

let root: string;
let varlock: FakeVarlock;
const forgetEnv = vi.fn<() => void>();

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-own-env-')));
  resetProcessState();
  varlock = createFakeVarlock();
  forgetEnv.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetProcessState();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Put `values` into the process as a schema load does. `userEnv` is the env before it. */
function loadSchemaWith(values: Record<string, string>, userEnv: NodeJS.ProcessEnv = {}): void {
  const config = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }]));
  varlock.integration.varlockLoadedEnv = { config };
  recordAppliedGraph({ config }, 'production');
  for (const [key, value] of Object.entries({ ...values, __VARLOCK_ENV: 'the graph' })) {
    vi.stubEnv(key, value);
  }
  recordLoadedSchema(root, {
    integration: varlock.integration,
    userEnv: () => userEnv,
    forgetEnv,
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

  it('keeps the keys that Vite sets, also when `envPrefix` matches them', async () => {
    fs.writeFileSync(path.join(root, '.env'), 'BASE_API=own\nBASE_URL=own\n');
    loadSchemaWith({ BASE_API: 'schema' });
    const { resolved } = await resolveTestConfig(
      { root, envPrefix: ['BASE_', 'MODE'] },
      { command: 'build', mode: 'production' },
    );
    restoreClientEnv(resolved);
    expect(resolved.env).toMatchObject({ BASE_API: 'own', BASE_URL: '/', MODE: 'production' });
  });

  it('changes nothing without a loaded schema', async () => {
    vi.stubEnv('VITE_API', 'shell');
    expect(await clientEnv()).toEqual({
      before: { VITE_API: 'shell' },
      after: { VITE_API: 'shell' },
    });
  });
});

describe('in a test file, whose process has the env of the tests', () => {
  let graph: LoadedEnvGraph;

  beforeEach(() => {
    const values = { VITE_API: 'tests', VITE_PIN: 'tests', TOKEN: 'tests', VITE_SHELL: 'shell' };
    const config = Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, { value }]),
    );
    for (const [key, value] of Object.entries(values)) {
      vi.stubEnv(key, value);
    }
    graph = { basePath: root, config, overrideKeys: ['VITE_SHELL'] };
    vi.stubEnv('__VARLOCK_ENV', JSON.stringify(graph));
    vi.stubEnv(TEST_ENV_MARK, 'test');
    fs.writeFileSync(path.join(root, '.env'), 'VITE_API=own\nTOKEN=own\nVITE_SHELL=own\n');
  });

  it('`loadEnv` has the env files of the app, the shell, and what the test set', () => {
    startEnvironment();
    vi.stubEnv('VITE_ADDED', 'by the test');
    const own = { VITE_API: 'own', VITE_SHELL: 'shell', VITE_ADDED: 'by the test' };
    expect(loadEnv('production', root)).toEqual(own);
    expect(loadEnv('production', root, '')).toMatchObject({ ...own, TOKEN: 'own' });
    expect(loadEnv('production', root, '')).not.toHaveProperty('VITE_PIN');
    vi.stubEnv('VITE_PIN', 'by the test');
    expect(loadEnv('production', root)).toEqual({ ...own, VITE_PIN: 'by the test' });
    // The test reads them.
    expect(process.env).toMatchObject({ VITE_API: 'tests', TOKEN: 'tests' });
  });

  it('`loadEnv` has no value of the tests when `varlock/auto-load` encrypted their graph', () => {
    vi.stubEnv('__VARLOCK_ENV', 'varlock:v1:encrypted');
    // The code under test imported it before the first command.
    vi.stubGlobal('__varlockLoadedEnv', graph);
    startEnvironment();
    const env = loadEnv('production', root, '');
    expect(env).toMatchObject({ VITE_API: 'own', TOKEN: 'own', VITE_SHELL: 'shell' });
    expect(env).not.toHaveProperty('VITE_PIN');
    // The integration replaces the graph when an app loads its schema.
    vi.stubGlobal('__varlockLoadedEnv', { config: { VITE_API: { value: 'app' } } });
    expect(loadEnv('production', root, '')).toEqual(env);
  });

  it('`loadEnv` has the env of the tests for their mode and directory', () => {
    startEnvironment();
    const app = path.join(root, 'app');
    fs.mkdirSync(app);
    fs.writeFileSync(path.join(app, '.env'), 'VITE_API=app\n');
    // A setup file can copy the result to `process.env`.
    const resolved = { VITE_API: 'tests', VITE_PIN: 'tests', VITE_SHELL: 'shell' };
    expect(loadEnv('test', root)).toEqual(resolved);
    expect(loadEnv('test', root, '')).toMatchObject({ ...resolved, TOKEN: 'tests' });
    expect(loadEnv('test', app)).toEqual({ VITE_API: 'app', VITE_SHELL: 'shell' });
    expect(loadEnv('test', false)).toEqual({ VITE_SHELL: 'shell' });
  });

  it('`loadEnv` has none of them in the vite.config.ts of an app', async () => {
    startEnvironment();
    // `define` can write them into the client code.
    const env = { command: 'build', mode: 'test' } as const;
    const own = { VITE_API: 'own', VITE_SHELL: 'shell' };
    const config = defineConfig(({ mode }) => ({ define: loadEnv(mode, root) }));
    expect(config(env)).toMatchObject({ define: own });
    vi.resetModules();
    const copy = await import('../own-env.ts');
    const asyncConfig = defineConfig(async ({ mode }) => {
      await setImmediate();
      return { define: { ...loadEnv(mode, root), COPY: copy.loadEnv(mode, root) } };
    });
    const result = asyncConfig(env);
    // The test file goes on.
    expect(loadEnv('test', root)).toMatchObject({ VITE_API: 'tests' });
    expect((await result).define).toEqual({ ...own, COPY: own });
  });

  it('an app has none of them also with `@disableProcessEnvInjection`', async () => {
    // Vitest gives the client keys to its workers.
    const settings = { disableProcessEnvInjection: true };
    vi.stubEnv('__VARLOCK_ENV', JSON.stringify({ ...graph, settings }));
    startEnvironment();
    const own = { VITE_API: 'own', VITE_SHELL: 'shell' };
    expect(loadEnv('production', root)).toEqual(own);
    expect((await clientEnv()).after).toEqual(own);
  });

  it('is the one of `varlock run` when the tests have no schema', async () => {
    vi.stubEnv(TEST_ENV_MARK, undefined);
    startEnvironment();
    const ofParent = { VITE_API: 'tests', VITE_PIN: 'tests', VITE_SHELL: 'shell' };
    expect(loadEnv('production', root)).toEqual(ofParent);
    expect(await clientEnv()).toEqual({ before: ofParent, after: ofParent });
  });

  it('`loadEnv` has none of them for an app that loaded its own schema', () => {
    startEnvironment();
    // The worker had them before the import of varlock.
    loadSchemaWith({ VITE_API: 'schema' }, { ...process.env });
    expect(loadEnv('production', root, '')).toMatchObject({ VITE_API: 'own', TOKEN: 'own' });
    expect(loadEnv('production', root)).toEqual({ VITE_API: 'own', VITE_SHELL: 'shell' });
  });

  it('the client env of an app without a schema has none of them', async () => {
    startEnvironment();
    const { before, after } = await clientEnv();
    expect(before).toMatchObject({ VITE_API: 'tests', VITE_PIN: 'tests' });
    expect(after).toEqual({ VITE_API: 'own', VITE_SHELL: 'shell' });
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
    // A server that runs on gives the process its env again.
    expect(appliedGraph()).toBeUndefined();
    // Without this, `vp dev` stops each response with one of the values.
    expect(forgetEnv).toHaveBeenCalledOnce();
    vi.stubEnv('SHELL_VALUE', 'new');
    unloadUnusedSchema([]);
    expect(process.env.SHELL_VALUE).toBe('new');
  });

  it('keeps `ENV` for a config that loaded the env itself', () => {
    loadSchemaWith({ SCHEMA_VALUE: 'schema' });
    recordAutoLoad();
    unloadUnusedSchema([]);
    expect(process.env).not.toHaveProperty('SCHEMA_VALUE');
    expect(forgetEnv).not.toHaveBeenCalled();
  });
});

describe('loadEnv', () => {
  it('has no value that varlock resolved for an earlier config', async () => {
    fs.writeFileSync(path.join(root, '.env'), 'VITE_API=own\nVITE_KEY=own\n');
    fs.writeFileSync(path.join(root, '.env.staging'), 'VITE_RATE=1.20\n');
    vi.stubEnv('VITE_SHELL', 'shell');
    const own = { VITE_API: 'own', VITE_KEY: 'shell', VITE_RATE: '1.20', VITE_SHELL: 'shell' };
    vi.stubEnv('VITE_KEY', 'shell');
    expect(loadEnv('staging', root)).toEqual(own);
    const values = { VITE_API: 'schema', VITE_KEY: 'schema', VITE_SCHEMA: 'schema' };
    loadSchemaWith(values, { VITE_KEY: 'shell' });
    expect(loadEnv('staging', root)).toEqual(own);
    // Another copy of Vite+, such as the CommonJS build next to the ES module.
    vi.resetModules();
    const copy = await import('../own-env.ts');
    expect(copy.loadEnv).not.toBe(loadEnv);
    expect(copy.loadEnv('staging', root)).toEqual(own);
    expect(process.env).toMatchObject(values);
  });

  it('has no value of an earlier config after a load that failed', () => {
    fs.writeFileSync(path.join(root, '.env'), 'VITE_API=own\nVITE_KEY=own\n');
    loadSchemaWith({ VITE_API: 'schema', VITE_KEY: 'schema' });
    const failed = { config: { VITE_API: { value: 'invalid' }, VITE_KEY: { value: 'other' } } };
    varlock.integration.varlockLoadedEnv = failed;
    recordFailedLoad(failed, 'production');
    // Server code of `vp dev` wrote it.
    vi.stubEnv('VITE_KEY', 'other');
    expect(loadEnv('production', root)).toEqual({ VITE_API: 'own', VITE_KEY: 'own' });
  });

  it('has a variable that a script sets back after a load that failed without it', () => {
    loadSchemaWith({ VITE_API: 'shell' }, { VITE_API: 'shell' });
    requestLoad({
      environment: 'production',
      varlockDirectory: root,
      allowsMissingBootValues: false,
      isProvisional: false,
      variables: { VITE_API: undefined },
    });
    varlock.integration.varlockLastError = 'VITE_API is required';
    vi.stubEnv('VITE_API', undefined);
    recordFailedLoad({ config: { VITE_API: {} } }, 'production');
    vi.stubEnv('VITE_API', 'shell');
    expect(loadEnv('production', root)).toEqual({ VITE_API: 'shell' });
  });

  it('has the text of the shell after a load that failed, and not the value', () => {
    vi.stubEnv('VITE_FLAG', '1');
    const graph = { config: { VITE_FLAG: { value: true } }, overrideKeys: ['VITE_FLAG'] };
    loadSchemaWith({ VITE_FLAG: 'true' }, { VITE_FLAG: '1' });
    recordAppliedGraph(graph, 'production');
    varlock.integration.varlockLoadedEnv = graph;
    varlock.integration.varlockLastError = 'another item is invalid';
    recordFailedLoad(graph, 'production');
    expect(loadEnv('production', root)).toEqual({ VITE_FLAG: '1' });
  });

  it('has the variables that the earlier config set', () => {
    loadSchemaWith({ VITE_VERSION: '1.2.3', VITE_API: 'schema' });
    requestLoad({
      environment: 'production',
      varlockDirectory: root,
      allowsMissingBootValues: false,
      isProvisional: false,
      variables: { VITE_VERSION: '1.2.3' },
    });
    expect(loadEnv('production', root)).toEqual({ VITE_VERSION: '1.2.3' });
  });

  it('has no value that the earlier config exports with `@disableProcessEnvInjection`', () => {
    loadSchemaWith({ VITE_API: 'schema' });
    const config = { VITE_API: { value: 'schema' } };
    recordAppliedGraph({ config, settings: { disableProcessEnvInjection: true } }, 'production');
    // As in `process.env.VITE_API = ENV.VITE_API`.
    expect(loadEnv('production', root)).toEqual({});
  });

  it('sets the variables that Vite reads later', () => {
    fs.writeFileSync(path.join(root, '.env'), 'NODE_ENV=production\nBROWSER=none\n');
    vi.stubEnv('VITE_USER_NODE_ENV', undefined);
    vi.stubEnv('BROWSER', undefined);
    vi.stubEnv('BROWSER_ARGS', '--incognito');
    loadSchemaWith({ VITE_API: 'schema' });
    loadEnv('production', root);
    expect(process.env).toMatchObject({
      VITE_USER_NODE_ENV: 'production',
      BROWSER: 'none',
      BROWSER_ARGS: '--incognito',
    });
  });

  it('has the resolved values in a config with `varlock/auto-load`', () => {
    fs.writeFileSync(path.join(root, '.env'), 'VITE_API=own\n');
    loadSchemaWith({ VITE_API: 'schema' });
    recordAutoLoad();
    expect(loadEnv('production', root)).toEqual({ VITE_API: 'schema' });
  });
});

import fs from 'node:fs';
import nodeModule from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { encryptEnvBlobSync } from 'varlock/encrypt-env';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { errorMessage } from '../../utils/error.ts';
import { requireOwnKey } from '../encryption-key.ts';
import type { importVarlock as ImportVarlock } from '../varlock-modules.ts';
import { varlockResolver } from '../varlock-modules.ts';
import { supportedVarlockRange } from '../varlock.ts';
import { resetProcessState } from './fake-integration.ts';

const VARLOCK = '/app/node_modules/varlock';
/** A key for `@encryptInjectedEnv`. */
const KEY = 'a'.repeat(64);

let importVarlock: typeof ImportVarlock;
let version: string;
/** The variables of the shell that a cached task hides. */
let hidden: Record<string, string>;
/** The schema files that Vite+ read. */
let schemas: Array<string>;

beforeEach(async () => {
  vi.resetModules();
  resetProcessState();
  hidden = {};
  schemas = [];
  vi.doMock('@voidzero-dev/vite-task-client', () => ({
    getEnv: (name: string) => hidden[name],
    getEnvs: () => hidden,
  }));
  version = supportedVarlockRange().replace('^', '');
  vi.doMock(import('../varlock.ts'), async (importOriginal) => ({
    ...(await importOriginal()),
    findVarlockPackage: (directory) => ({
      root: VARLOCK,
      cli: `${VARLOCK}/bin/cli.js`,
      version,
      directory,
    }),
    readSchemas(files) {
      schemas.push(...files);
      return [];
    },
  }));
  vi.doMock('@varlock/vite-integration', () => ({
    varlockVitePlugin: () => [],
    varlockLoadedEnv: undefined,
  }));
  ({ importVarlock } = await import('../varlock-modules.ts'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('importVarlock', () => {
  it('keeps what Vite and vite.config.ts set after an earlier load', async () => {
    vi.stubEnv('__VARLOCK_ENV', '{}');
    // Vite sets it for the command.
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('TITLE', 'of the config');
    vi.stubEnv('VERSION', '1.2.3');
    // The config deleted them.
    for (const name of ['PROXY', 'DEBUG', '_VARLOCK_THEME']) {
      vi.stubEnv(name, undefined);
    }
    // The runtime applies the env of `vp dotenv exec` again.
    vi.doMock('varlock/env', () => {
      delete process.env.NODE_ENV;
      Object.assign(process.env, { TITLE: 'of the schema', PROXY: 'on', _VARLOCK_THEME: 'dark' });
      return { getPreInjectionProcessEnv: () => ({ A: '1' }), initVarlockEnv() {} };
    });
    const seen: Array<string | undefined> = [];
    // The integration applies the env of `varlock/auto-load` again.
    vi.doMock('@varlock/vite-integration', () => {
      seen.push(process.env.TITLE, process.env.PROXY);
      delete process.env.VERSION;
      process.env.DEBUG = 'on';
      return { varlockVitePlugin: () => [], varlockLoadedEnv: undefined };
    });
    const { userEnv, directory } = await importVarlock('/app', '/env', 'production');
    const { NODE_ENV, TITLE, VERSION, PROXY, DEBUG, _VARLOCK_THEME: theme } = process.env;
    expect({ NODE_ENV, TITLE, VERSION, PROXY, DEBUG, theme }).toEqual({
      NODE_ENV: 'production',
      TITLE: 'of the config',
      VERSION: '1.2.3',
      // varlock sets its own variables at the import.
      theme: 'dark',
    });
    // The integration keeps a copy for its loads.
    expect(seen).toEqual(['of the config', undefined]);
    expect(userEnv()).toEqual({ A: '1' });
    expect(directory).toBe('/app');
  });

  it.each([
    ['varlock created', {}, KEY, '`_VARLOCK_ENV_KEY` is not set'],
    ['the user set', { VARLOCK_ENV_KEY: KEY }, KEY, undefined],
    ['the config set', {}, KEY.replaceAll('a', 'b'), undefined],
  ])('knows that %s the key after `varlock/auto-load`', async (_, shell, key, reason) => {
    vi.stubGlobal('__varlockLoadedEnv', { config: {}, settings: { encryptInjectedEnv: true } });
    vi.stubEnv('__VARLOCK_ENV', encryptEnvBlobSync('{}', KEY));
    vi.stubEnv('_VARLOCK_ENV_KEY', key);
    vi.doMock('varlock/env', () => ({
      getPreInjectionProcessEnv: () => shell,
      initVarlockEnv() {},
    }));
    await importVarlock('/app', '/env', 'production');
    let failure: string | undefined;
    try {
      requireOwnKey();
    } catch (error) {
      failure = errorMessage(error);
    }
    expect(failure?.split(/, but |\. /)[1]).toBe(reason);
  });

  it('knows the copies of the env files after `varlock/auto-load`', async () => {
    const basePath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-modules-')));
    // A placeholder for the name, without a value.
    fs.writeFileSync(path.join(basePath, '.env.production'), 'TITLE=\n');
    // `@currentEnv` can select a name that Vite refuses as a mode.
    const absentSourcePaths = ['.env.local', '.env.local.local'];
    vi.doMock('varlock/env', () => ({
      getPreInjectionProcessEnv: () => ({}),
      initVarlockEnv() {},
    }));
    vi.doMock('@varlock/vite-integration', () => ({
      varlockVitePlugin: () => [],
      varlockLoadedEnv: { basePath, absentSourcePaths, config: { TITLE: {} } },
    }));
    await importVarlock('/app', '/env', 'production');
    fs.rmSync(basePath, { recursive: true });
    const { hasLoadedText } = await import('../load-request.ts');
    expect(hasLoadedText('TITLE', '')).toBe(true);
  });

  it.each([
    ['has them itself', false, false],
    ['is a cached task, which hides them', true, false],
    ['is a cached task with `varlock/auto-load`', true, true],
  ])('knows the values of `vp dotenv exec` when the command %s', async (_, isCached, isLoaded) => {
    const parent = {
      basePath: '/',
      sources: [{ path: '.env.schema' }],
      config: { TOKEN: { value: 'secret', isSensitive: true } },
    };
    const ofParent = {
      __VARLOCK_ENV: encryptEnvBlobSync(JSON.stringify(parent), KEY),
      _VARLOCK_ENV_KEY: KEY,
    };
    const own = { ...ofParent, __VARLOCK_ENV: isLoaded ? '{"config":{}}' : undefined };
    for (const [name, value] of Object.entries(isCached ? own : ofParent)) {
      vi.stubEnv(name, value);
    }
    vi.stubEnv('__VARLOCK_PARENT_VALUES', undefined);
    hidden = isCached ? ofParent : {};
    vi.doMock('varlock/env', () => {
      // varlock copies the variables before it applies the env of the app.
      const { __VARLOCK_ENV: blob, ...env } = process.env;
      const userEnv = isLoaded ? env : { ...env, __VARLOCK_ENV: blob };
      return { getPreInjectionProcessEnv: () => userEnv, initVarlockEnv() {} };
    });
    await importVarlock('/app', '/env', 'production');
    const { isParentSecret } = await import('../parent-env.ts');
    expect(isParentSecret('TOKEN', 'secret')).toBe(true);
    // With these files as inputs, the task runs again when one of them changes.
    const files = isCached ? [path.resolve('/.env.schema')] : [];
    expect(schemas.filter((file) => !file.startsWith(path.normalize('/env')))).toEqual(files);
  });

  it('names the version when varlock does not load, and tries again', async () => {
    vi.doMock('varlock/env', () => {
      throw new Error('no such file');
    });
    await expect(importVarlock('/app', '/env', 'production')).rejects.toThrow(
      `Could not load varlock ${version} from ${VARLOCK}`,
    );
    vi.doMock('varlock/env', () => ({
      getPreInjectionProcessEnv: () => ({}),
      initVarlockEnv() {},
    }));
    expect((await importVarlock('/app', '/env', 'production')).userEnv()).toEqual({});
  });

  it('imports varlock without `registerHooks`, as in a vm pool of Vitest', async () => {
    vi.spyOn(nodeModule, 'registerHooks').mockImplementation(() => {
      throw new Error('"registerHooks" is not available when running in Vitest.');
    });
    vi.doMock('varlock/env', () => ({
      getPreInjectionProcessEnv: () => ({ A: '1' }),
      initVarlockEnv() {},
    }));
    const { userEnv } = await importVarlock('/app', '/env', 'production');
    expect(userEnv()).toEqual({ A: '1' });
  });

  it('imports varlock once in a process, also for another copy of Vite+', async () => {
    vi.doMock('varlock/env', () => ({
      getPreInjectionProcessEnv: () => ({}),
      initVarlockEnv() {},
    }));
    const modules = await importVarlock('/app', '/env', 'production');
    vi.resetModules();
    const copy = await import('../varlock-modules.ts');
    expect(copy.importVarlock).not.toBe(importVarlock);
    expect(await copy.importVarlock('/app', '/env', 'production')).toBe(modules);
  });

  it('warns once about a version that Vite+ does not support', async () => {
    version = '0.1.0';
    vi.doMock('varlock/env', () => ({
      getPreInjectionProcessEnv: () => ({}),
      initVarlockEnv() {},
    }));
    const warn = vi.spyOn(console, 'warn').mockReturnValue();
    await importVarlock('/app', '/env', 'production');
    await importVarlock('/app', '/env', 'production');
    expect(warn.mock.calls).toEqual([[expect.stringContaining('varlock 0.1.0')]]);
  });
});

/** The next resolve hook, which tells what it got. */
const next = (specifier: string, context?: { parentURL?: string | undefined }) => ({
  url: `${specifier} from ${context?.parentURL}`,
});

describe('varlockResolver', () => {
  let varlock: string;

  beforeEach(() => {
    varlock = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-varlock-')));
    const exports = { './env': { require: './env.cjs', import: './env.mjs' } };
    fs.writeFileSync(
      path.join(varlock, 'package.json'),
      JSON.stringify({ name: 'varlock', exports }),
    );
    fs.writeFileSync(path.join(varlock, 'env.cjs'), '');
  });

  afterEach(() => {
    fs.rmSync(varlock, { recursive: true, force: true });
  });

  const parentURL = 'file:///app/node_modules/vite-plus/dist/index.cjs';

  it('resolves `varlock` from the package of the project', () => {
    const resolve = varlockResolver(varlock);
    const from = pathToFileURL(path.join(varlock, 'package.json')).href;
    const context = { conditions: ['node', 'import'], importAttributes: {}, parentURL };
    expect(resolve('varlock/env', context, next)).toEqual({ url: `varlock/env from ${from}` });
    expect(resolve('varlock-other', context, next)).toEqual({
      url: `varlock-other from ${parentURL}`,
    });
  });

  it('does so for a `require()` in the CommonJS build', () => {
    const resolve = varlockResolver(varlock);
    const context = { conditions: ['node', 'require'], importAttributes: {}, parentURL };
    // Node.js ignores the `parentURL` of a hook for `require()`.
    expect(resolve('varlock/env', context, next)).toEqual({
      url: pathToFileURL(path.join(varlock, 'env.cjs')).href,
      shortCircuit: true,
    });
  });
});

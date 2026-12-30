import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadEnv } from 'vite';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { removeCopiedVariables } from '../copied-env.ts';
import type { LoadedEnvGraph, LoadedEnvItem } from '../integration.ts';
import { TEST_ENV_MARK } from '../integration.ts';
import { currentLoadRequest, isResolvedText, requestLoad } from '../load-request.ts';
import type { KeptEnv, LoadOptions } from '../load-schema.ts';
import {
  keepInheritedEnv,
  keepLoadedEnv,
  loadBeforeConfig,
  loadSchema,
  loadSetupVariables,
  recordInheritedEnv,
  requestVariables,
  returnToTests,
} from '../load-schema.ts';
import { unloadSchema } from '../own-env.ts';
import { startEnvironment } from '../process-schema.ts';
import { recordTestEnv } from '../test-env-setup.ts';
import type { FakeVarlock } from './fake-integration.ts';
import { createFakeVarlock, resetProcessState } from './fake-integration.ts';

const root = path.join(os.tmpdir(), 'vp-dotenv-load');

type Load = (mode: string, options?: Omit<LoadOptions, 'mode'> & { root?: string }) => void;

let varlock: FakeVarlock;
let userEnv: NodeJS.ProcessEnv;
let load: Load;
/** Load the env as a restart of `vp dev` does after a file changed. */
let restart: (error?: string, directory?: string) => void;
let keepEnv: (directory?: string) => KeptEnv | undefined;
let keepEnvOfWorker: (graph: LoadedEnvGraph) => KeptEnv | undefined;
/** What the end of a command in a test file does. */
let endCommand: (tests: KeptEnv | undefined) => void;
/** What the end of a command in a global setup does. */
let endCommandOfSetup: (tests: KeptEnv | undefined) => void;

beforeEach(() => {
  resetProcessState();
  varlock = createFakeVarlock();
  userEnv = { ...process.env };
  const modules = {
    integration: varlock.integration,
    userEnv: () => userEnv,
    forgetEnv() {},
    directory: root,
  };
  load = (mode, { root: schemaRoot = root, ...options } = {}) =>
    loadSchema(modules, schemaRoot, { mode, ...options });
  restart = (error, directory = root) => {
    varlock.error = error;
    varlock.hasChangedFile = true;
    loadBeforeConfig(modules, directory);
    removeCopiedVariables(directory, 'development');
    load('development', { root: directory });
  };
  keepEnv = (directory = root) => keepLoadedEnv(modules, directory);
  keepEnvOfWorker = (graph) => keepInheritedEnv(modules, root, graph);
  endCommand = (tests) => tests && returnToTests(modules, tests);
  endCommandOfSetup = (tests) =>
    tests &&
    void loadSetupVariables(modules, root, {
      tests,
      isOfConfig: () => false,
      copiesOf: () => new Set(),
    });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetProcessState();
});

/** Some variables of this process. */
const variables = () =>
  Object.fromEntries(['TITLE', 'GONE', 'OTHER', 'ADDED'].map((name) => [name, process.env[name]]));

function titleGraph(value: LoadedEnvItem['value'], overrideKeys: Array<string> = []) {
  return { config: { TITLE: { value } }, overrideKeys };
}

/** The variable `TITLE` in the request of each load. */
const textsInLoads = () => varlock.loads.map(({ variables: { TITLE } = {} }) => TITLE);

/** The variables that the last load took for those of the user. */
const variablesOfUser = () => currentLoadRequest()?.variables;

describe('loadSchema', () => {
  it('loads again only for another mode or another schema', () => {
    load('production');
    load('production');
    load('staging');
    load('staging', { root: path.join(root, 'app') });
    expect(varlock.loads).toEqual([
      { root, environment: 'production' },
      { root, environment: 'staging' },
      { root: path.join(root, 'app'), environment: 'staging' },
    ]);
  });

  it('keeps the first mode for the test projects, until the final load', () => {
    load('test', { isProvisional: true });
    load('staging', { isProvisional: true });
    expect(varlock.loads).toEqual([{ root, environment: 'test', isProvisional: true }]);
    load('test');
    expect(varlock.loads).toHaveLength(1);
    load('staging');
    expect(varlock.loads.at(-1)).toEqual({ root, environment: 'staging' });
  });

  it('hides the `test.env` of a test project from the other ones, until the final load', () => {
    vi.stubEnv('TITLE', 'of the shell');
    userEnv = { ...process.env };
    varlock.injectsEnv = true;
    varlock.graph = {
      config: { TITLE: { value: 'mock' }, ADDED: { value: 'mock' }, OTHER: { value: 'file' } },
    };
    const testEnv = { TITLE: 'mock', ADDED: 'mock' };
    const hidden = { TITLE: 'of the shell', GONE: undefined, OTHER: 'file', ADDED: undefined };
    load('test', { isProvisional: true, testEnv });
    expect(variables()).toEqual(hidden);
    load('test', { isProvisional: true, testEnv: { TITLE: 'of another project' } });
    expect(variables()).toEqual(hidden);
    load('test', { testEnv });
    const shown = { ...hidden, ...testEnv };
    expect(variables()).toEqual(shown);
    // The variables of the root config are for all projects.
    load('test', { isProvisional: true });
    expect(variables()).toEqual(shown);
    expect(varlock.loads).toHaveLength(1);
  });

  it('shows the text of a file in place of a hidden one', () => {
    const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-hidden-')));
    onTestFinished(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.writeFileSync(path.join(directory, '.env.schema'), 'TITLE=\nADDED="default"\nOTHER=\n');
    fs.writeFileSync(path.join(directory, '.env.test'), "TITLE=file\nOTHER=exec('get-other')\n");
    varlock.injectsEnv = true;
    varlock.graph = {
      config: { TITLE: { value: 'mock' }, ADDED: { value: 'mock' }, OTHER: { value: 'mock' } },
    };
    const testEnv = { TITLE: 'mock', ADDED: 'mock', OTHER: 'mock' };
    load('test', { root: directory, isProvisional: true, testEnv });
    // Only varlock can run a function.
    const { TITLE, ADDED, OTHER } = variables();
    expect({ TITLE, ADDED, OTHER }).toEqual({ TITLE: 'file', ADDED: 'default', OTHER: undefined });
    // A copy of `process.env` in another config then has them.
    expect(isResolvedText('TITLE', 'file')).toBe(true);
    load('test', { root: directory, testEnv });
    expect(variables()).toMatchObject(testEnv);
  });

  it('does not take a text that it shows for one of the user', () => {
    const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-shown-')));
    onTestFinished(() => fs.rmSync(directory, { recursive: true, force: true }));
    // The file of the environment that `@currentEnv` selects, and not the one of the mode.
    fs.writeFileSync(path.join(directory, '.env.schema'), 'ADDED="default"\nTITLE=\n');
    fs.writeFileSync(path.join(directory, '.env.development'), 'TITLE=dev\n');
    varlock.injectsEnv = true;
    varlock.graph = {
      config: {
        STAGE: { value: 'development' },
        ADDED: { value: 'mock' },
        TITLE: { value: 'mock' },
      },
      basePath: directory,
      sources: [{ path: '.env.schema' }, { path: '.env.development' }],
      absentSourcePaths: ['.env.development.local'],
    };
    const testEnv = { ADDED: 'mock', TITLE: 'mock' };
    load('test', { root: directory, isProvisional: true, testEnv });
    expect(variables()).toMatchObject({ ADDED: 'default', TITLE: 'dev' });
    // The next project has another schema with the same names.
    load('test', { isProvisional: true });
    expect(variablesOfUser()).toEqual({});
    load('test', { root: directory, isProvisional: true, testEnv });
    load('test', { root: directory, testEnv });
    expect(variables()).toMatchObject(testEnv);
    // A global setup sets the same text itself, and then builds the app.
    vi.stubEnv('ADDED', 'default');
    load('production', { root: directory });
    expect(variablesOfUser()).toEqual({ ADDED: 'default' });
  });

  it('leaves the variables as they are when the load for a test project fails', () => {
    varlock.injectsEnv = true;
    varlock.graph = titleGraph('mock');
    const testEnv = { TITLE: 'mock' };
    load('test', { testEnv });
    varlock.error = 'TITLE is invalid';
    load('test', { root: path.join(root, 'app'), isProvisional: true, testEnv });
    expect(variables()).toMatchObject(testEnv);
  });

  it('accepts a missing boot value in a build, unless the output has the values', () => {
    const lenient = { root, environment: 'production', allowsMissingBootValues: true };
    load('production', { isBuild: true });
    // A dev server that a framework starts in the build.
    load('production');
    expect(varlock.loads).toEqual([lenient]);
    load('production', { isBuild: true, outputHasSecrets: true });
    expect(varlock.loads).toEqual([lenient, { root, environment: 'production' }]);
  });

  it('gives a build its first env again only when another config replaced it', () => {
    const production = { config: { STAGE: { value: 'production' } } };
    varlock.graph = production;
    load('production', { isBuild: true });
    const own = keepEnv();
    varlock.graph = { config: { STAGE: { value: 'development' } } };
    varlock.hasChangedFile = true;
    // A rebuild of `vp build --watch`: the rest of the config has the old values.
    own?.ensure();
    expect(varlock.restored).toEqual([]);
    // The config of a dev server that a plugin starts in the build.
    load('development');
    own?.ensure();
    own?.ensure();
    expect(varlock.restored).toEqual(['production']);
    expect(varlock.integration.varlockLoadedEnv).toEqual(production);
    // An invalid env leaves nothing for the pages of the build.
    varlock.error = 'invalid';
    load('development');
    expect(keepEnv()).toBeUndefined();
    own?.ensure();
    expect(varlock.restored).toEqual(['production', 'production']);
    // The next config of the build has the same env.
    load('production', { isBuild: true });
    expect(varlock.loads.map(({ environment }) => environment)).toEqual([
      'production',
      'development',
      'development',
    ]);
  });

  it('gives varlock the variables that vite.config.ts set after the last load', () => {
    const production = { root, environment: 'production' };
    // The config sets it before the first load, and changes it for each restart.
    userEnv = { TITLE: 'first' };
    varlock.graph = { config: { TITLE: { value: 'first' }, PORT: { value: 4000 }, EMPTY: {} } };
    vi.stubEnv('TITLE', 'first');
    vi.stubEnv('PORT', '4000');
    vi.stubEnv('EMPTY', undefined);
    load('production');
    load('production');
    expect(varlock.loads).toEqual([production]);
    for (const title of ['second', 'first']) {
      vi.stubEnv('TITLE', title);
      varlock.graph = { config: { ...varlock.graph.config, TITLE: { value: title } } };
      load('production');
      load('production');
      expect(varlock.loads.at(-1)).toEqual({ ...production, variables: { TITLE: title } });
    }
    expect(varlock.loads).toHaveLength(3);
    // The next load needs the variable too.
    load('staging');
    expect(varlock.loads.at(-1)).toEqual({
      root,
      environment: 'staging',
      variables: { TITLE: 'first' },
    });
  });

  it('takes a variable away that a script deleted before the next build', () => {
    varlock.injectsEnv = true;
    vi.stubEnv('TITLE', 'of the script');
    vi.stubEnv('ADDED', '');
    userEnv = { TITLE: 'of the script', ADDED: '' };
    // varlock leaves out a variable without a text, such as `ADDED`.
    varlock.graph = { config: { TITLE: { value: 'of the script' }, ADDED: {} } };
    load('production');
    load('production');
    expect(varlock.loads).toHaveLength(1);
    vi.stubEnv('TITLE', undefined);
    varlock.graph = { config: { TITLE: { value: 'of a file' }, ADDED: {} } };
    load('production');
    load('production');
    expect(varlock.loads.slice(1)).toStrictEqual([
      { root, environment: 'production', variables: { TITLE: undefined } },
    ]);
    expect(process.env.TITLE).toBe('of a file');
    vi.stubEnv('TITLE', 'of the script');
    load('production');
    expect(varlock.loads.at(-1)?.variables).toEqual({ TITLE: 'of the script' });
  });

  it('gives back the value of a file when the config deletes the variable again', () => {
    varlock.injectsEnv = true;
    varlock.graph = { config: { TITLE: { value: 'of a file' }, GONE: {} } };
    const titles = Array.from({ length: 3 }, () => {
      // The shell sets it, and the config runs for each restart of `vp dev`.
      vi.stubEnv('TITLE', undefined);
      load('development');
      return process.env.TITLE;
    });
    expect(titles).toEqual(['of a file', 'of a file', 'of a file']);
    expect(process.env).not.toHaveProperty('GONE');
    expect(varlock.loads).toHaveLength(1);
  });

  it('writes no value into `process.env` for a schema with `@disableProcessEnvInjection`', () => {
    vi.stubEnv('TITLE', undefined);
    varlock.graph = {
      config: { TITLE: { value: 'of a file' } },
      settings: { disableProcessEnvInjection: true },
    };
    load('development');
    load('development');
    expect(process.env).not.toHaveProperty('TITLE');
  });

  it('takes the values of the last load away for a schema that has it since', () => {
    varlock.injectsEnv = true;
    userEnv = { ...userEnv, OTHER: 'of the shell' };
    vi.stubEnv('OTHER', 'of the shell');
    for (const name of ['TITLE', 'GONE', 'ADDED']) {
      vi.stubEnv(name, undefined);
    }
    const config = { TITLE: { value: 'first' }, GONE: { value: 'first' }, OTHER: { value: 'x' } };
    varlock.graph = { config };
    load('development');
    for (const title of ['second', 'third']) {
      varlock.graph = {
        config: { ...config, TITLE: { value: title }, GONE: {} },
        settings: { disableProcessEnvInjection: true },
      };
      varlock.hasChangedFile = true;
      load('development');
      expect(variables()).toEqual({ OTHER: 'of the shell' });
    }
    // None of them counts as a variable that the config set.
    expect(varlock.loads).toEqual(varlock.loads.map(() => ({ root, environment: 'development' })));
  });

  it('gives varlock the empty text that a script sets, and not its own one', () => {
    varlock.injectsEnv = true;
    vi.stubEnv('TITLE', undefined);
    const config = { TITLE: {} };
    varlock.graph = { config, settings: { injectUndefinedAsEmpty: true } };
    load('production');
    load('production');
    expect(process.env.TITLE).toBe('');
    varlock.graph = { config };
    load('staging');
    vi.stubEnv('TITLE', '');
    load('staging');
    expect(varlock.loads).toEqual([
      { root, environment: 'production' },
      { root, environment: 'staging' },
      { root, environment: 'staging', variables: { TITLE: '' } },
    ]);
  });

  it('sees in the final load that the config of a test project deleted a variable', () => {
    vi.stubEnv('TITLE', 'of the shell');
    userEnv = { ...process.env };
    varlock.injectsEnv = true;
    varlock.graph = { config: { TITLE: { value: 'of the shell' } } };
    load('test', { isProvisional: true });
    vi.stubEnv('TITLE', undefined);
    load('test', { isProvisional: true });
    load('test');
    expect(varlock.loads.at(-1)?.variables).toEqual({ TITLE: undefined });
  });

  it('takes a variable away that a script deleted after a load that failed', () => {
    userEnv = { TITLE: 'invalid' };
    const loadWith = (title: string | undefined, error?: string) => {
      vi.stubEnv('TITLE', title);
      varlock.graph = { config: { TITLE: { value: title } } };
      varlock.error = error;
      load('production');
      return varlock.loads.at(-1)?.variables;
    };
    loadWith('invalid', 'TITLE is invalid');
    expect(loadWith(undefined)).toStrictEqual({ TITLE: undefined });
    // After a load in which the item had no value.
    expect(loadWith('new', 'TITLE is invalid')).toEqual({ TITLE: 'new' });
    expect(loadWith(undefined)).toStrictEqual({ TITLE: undefined });
    expect(varlock.loads).toHaveLength(4);
  });

  it.each(['of the shell', 'of the script'])(
    'gives varlock a variable that a script sets back after a load that failed without it: %s',
    (value) => {
      userEnv = { TITLE: 'of the shell' };
      for (const title of ['of the shell', value, undefined, value]) {
        vi.stubEnv('TITLE', title);
        varlock.graph = { config: { TITLE: { value: title } }, overrideKeys: ['TITLE'] };
        varlock.error = title === undefined ? 'TITLE is required' : undefined;
        load('production');
      }
      expect(varlock.loads.slice(-2).map(({ variables }) => variables)).toStrictEqual([
        { TITLE: undefined },
        { TITLE: value },
      ]);
    },
  );

  it('takes the value of a file in place of a deleted variable after a load that failed', () => {
    varlock.injectsEnv = true;
    varlock.graph = { config: { TITLE: { value: 'of a file' } } };
    load('test');
    vi.stubEnv('TITLE', undefined);
    varlock.error = 'invalid';
    load('production');
    // As `vi.unstubAllEnvs()` does.
    vi.stubEnv('TITLE', 'of a file');
    varlock.error = undefined;
    load('production');
    expect(varlock.loads.at(-1)).toEqual({ root, environment: 'production' });
  });

  it('gives varlock all variables in the last case of a test suite for invalid envs', () => {
    varlock.injectsEnv = true;
    const cases = [{ TITLE: 'title' }, { GONE: 'gone' }, { TITLE: 'title', GONE: 'gone' }];
    load('test');
    for (const env of cases) {
      vi.stubEnv('TITLE', env.TITLE);
      vi.stubEnv('GONE', env.GONE);
      const config = { TITLE: { value: env.TITLE }, GONE: { value: env.GONE } };
      varlock.graph = { config, overrideKeys: Object.keys(env) };
      varlock.error = Object.keys(env).length < 2 ? 'invalid' : undefined;
      load('production');
    }
    expect(varlock.loads.at(-1)?.variables).toEqual({ TITLE: 'title', GONE: 'gone' });
  });

  it('gives varlock the variables of `test.env`, for the tests only', () => {
    const test = { root, environment: 'test' };
    varlock.graph = { config: { STAGE: { value: 'one' }, PORT: { value: 1 } } };
    load('test', { testEnv: { STAGE: 'one', TZ: 'UTC' } });
    expect(varlock.loads).toEqual([{ ...test, testEnv: { STAGE: 'one', TZ: 'UTC' } }]);
    // A variable outside the schema has no effect on the env.
    load('test', { testEnv: { STAGE: 'one', TZ: 'CET' } });
    // The config of a project does not know those of the root config.
    load('test', { isProvisional: true });
    load('test', { testEnv: { STAGE: 'one' } });
    expect(varlock.loads).toHaveLength(1);
    load('test', { testEnv: { STAGE: 'two' } });
    expect(varlock.loads.at(-1)).toEqual({ ...test, testEnv: { STAGE: 'two' } });
    // A build in a global setup, or a restart without `test.env`.
    load('test');
    expect(varlock.loads.at(-1)).toEqual(test);
    expect(varlock.loads).toHaveLength(3);
    // The tests get no value of the shell for it.
    load('test', { testEnv: { STAGE: undefined } });
    expect(varlock.loads.at(-1)).toStrictEqual({ ...test, testEnv: { STAGE: undefined } });
  });

  it('takes no value of an earlier load for one that vite.config.ts set', () => {
    varlock.graph = { config: { API_URL: { value: 'http://a.test' } } };
    vi.stubEnv('API_URL', 'http://a.test');
    load('production');
    // A load that fails leaves the values in `process.env`.
    varlock.graph = { config: { API_URL: { value: 'http://b.test' } }, errors: { root: ['?'] } };
    varlock.error = 'invalid';
    varlock.hasChangedFile = true;
    load('production');
    varlock.error = undefined;
    load('staging');
    expect(varlock.loads.map(({ variables }) => variables)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('takes no value of a load that failed, also when server code wrote it', () => {
    varlock.graph = { config: { API_URL: { value: 'http://a.test' } } };
    vi.stubEnv('API_URL', 'http://a.test');
    load('development');
    varlock.error = 'invalid';
    // varlock sets up each server module of `vp dev`, also with an invalid env.
    for (const [value, written] of [
      ['b.test', 'b.test'],
      ['c.test', 'b.test'],
    ]) {
      varlock.graph = { config: { API_URL: { value } } };
      varlock.hasChangedFile = true;
      load('development');
      vi.stubEnv('API_URL', written);
    }
    varlock.error = undefined;
    varlock.graph = { config: { API_URL: { value: 'http://d.test' } } };
    varlock.hasChangedFile = true;
    load('development');
    expect(varlock.loads).toEqual(varlock.loads.map(() => ({ root, environment: 'development' })));
    expect(varlock.loads).toHaveLength(4);
  });

  describe('gives varlock the text of a variable, and not the value that it had', () => {
    beforeEach(() => {
      varlock.injectsEnv = true;
      // `@type=duration(output=seconds)`: varlock would take the value as milliseconds.
      vi.stubEnv('TITLE', '5m');
      userEnv = { ...process.env };
      varlock.graph = titleGraph(300, ['TITLE']);
      load('development');
    });

    it('after an invalid env', () => {
      restart('another item is invalid');
      restart();
      expect(textsInLoads()).toEqual(varlock.loads.map(() => undefined));
      expect(varlock.loads.length).toBeGreaterThan(2);
    });

    it('after an invalid env, when a script set the variable', () => {
      vi.stubEnv('TITLE', '10m');
      varlock.graph = titleGraph(600, ['TITLE']);
      load('development');
      restart('another item is invalid');
      restart();
      expect(textsInLoads()).toEqual([undefined, ...varlock.loads.slice(1).map(() => '10m')]);
      expect(varlock.loads.length).toBeGreaterThan(3);
    });

    it.each([undefined, '10m'])(
      'after server code wrote the value of an invalid env: %s',
      (set) => {
        if (set !== undefined) {
          vi.stubEnv('TITLE', set);
        }
        // The user changes the type too.
        varlock.graph = titleGraph(600_000, ['TITLE']);
        varlock.error = 'another item is invalid';
        varlock.hasChangedFile = true;
        load('development');
        vi.stubEnv('TITLE', '600000');
        restart('another item is invalid');
        restart();
        expect(textsInLoads()).toEqual([undefined, ...varlock.loads.slice(1).map(() => set)]);
      },
    );
  });

  it('gives varlock the text of a variable after a first env that is invalid', () => {
    varlock.injectsEnv = true;
    vi.stubEnv('TITLE', '5m');
    userEnv = { ...process.env };
    varlock.graph = titleGraph(300_000, ['TITLE']);
    varlock.error = 'another item is invalid';
    load('development');
    // The user repairs the env, and sets `output=seconds`.
    varlock.graph = titleGraph(300, ['TITLE']);
    restart();
    expect(process.env.TITLE).toBe('300');
    varlock.printsGraph = false;
    restart('a plugin of the schema ended varlock');
    restart();
    expect(textsInLoads()).toEqual(varlock.loads.map(() => undefined));
  });

  it.each([undefined, 'of a file'])(
    'takes the next value of a file after an invalid env, when a script deleted: %s',
    (first) => {
      varlock.injectsEnv = true;
      vi.stubEnv('TITLE', first);
      userEnv = { ...process.env };
      varlock.graph = titleGraph('of a file', first ? ['TITLE'] : []);
      load('development');
      vi.stubEnv('TITLE', undefined);
      varlock.graph = titleGraph('of a file');
      load('development');
      restart('another item is invalid');
      restart();
      varlock.graph = titleGraph('new');
      restart();
      expect(process.env.TITLE).toBe('new');
      expect(textsInLoads()).toEqual(varlock.loads.map(() => undefined));
    },
  );

  it('keeps a variable that a script sets back while the env is invalid', () => {
    varlock.injectsEnv = true;
    vi.stubEnv('TITLE', 'of the shell');
    userEnv = { ...process.env };
    varlock.graph = titleGraph('of the shell', ['TITLE']);
    load('development');
    vi.stubEnv('TITLE', undefined);
    varlock.graph = titleGraph('of a file');
    restart('another item is invalid');
    vi.stubEnv('TITLE', 'of the shell');
    restart('another item is invalid');
    restart();
    expect(varlock.loads.at(-1)?.variables).toEqual({ TITLE: 'of the shell' });
  });

  it.each([
    { texts: ['of the shell'] },
    { texts: ['of the shell', 'of the shell'] },
    { texts: ['of the shell', 'another'] },
    { texts: ['another', 'of the shell'] },
  ])(
    'takes the next value of a file after server code ran with an invalid env: $texts',
    ({ texts }) => {
      varlock.injectsEnv = true;
      vi.stubEnv('TITLE', 'of the shell');
      userEnv = { ...process.env };
      varlock.graph = titleGraph('of the shell', ['TITLE']);
      load('development');
      vi.stubEnv('TITLE', undefined);
      varlock.graph = titleGraph('of a file');
      load('development');
      for (const text of texts) {
        varlock.graph = titleGraph(text);
        restart('another item is invalid');
        // Server code writes the values of that env.
        vi.stubEnv('TITLE', text);
      }
      varlock.graph = titleGraph('new');
      restart();
      expect(process.env.TITLE).toBe('new');
      expect(textsInLoads()).toEqual(varlock.loads.map(() => undefined));
    },
  );

  it('gives varlock the value that a test sets after a failed build, while another one runs', () => {
    varlock.graph = titleGraph('1');
    load('production');
    vi.stubEnv('TITLE', '0');
    // As after the end of a build for another mode.
    const ofTests = { TITLE: '0' };
    requestLoad({
      environment: 'production',
      varlockDirectory: root,
      allowsMissingBootValues: false,
      isProvisional: false,
      variables: ofTests,
      hiddenVariables: ofTests,
    });
    varlock.hasChangedFile = true;
    varlock.graph = titleGraph('0');
    varlock.error = 'PORT is invalid';
    load('production');
    vi.stubEnv('TITLE', '1');
    varlock.error = undefined;
    load('production');
    expect(varlock.loads.at(-1)?.variables).toEqual({ TITLE: '1' });
  });

  it('gives varlock the empty text that a test sets back after an invalid text', () => {
    varlock.injectsEnv = true;
    const settings = { injectUndefinedAsEmpty: true };
    varlock.graph = { ...titleGraph(undefined), settings };
    load('development');
    expect(process.env.TITLE).toBe('');
    vi.stubEnv('TITLE', 'invalid');
    varlock.graph = { ...titleGraph(undefined, ['TITLE']), settings };
    varlock.error = 'TITLE is invalid';
    load('development');
    vi.stubEnv('TITLE', '');
    varlock.error = undefined;
    load('development');
    expect(varlock.loads.at(-1)?.variables).toEqual({ TITLE: '' });
  });

  it('takes the next value of a file after server code ran while varlock printed no graph', () => {
    varlock.injectsEnv = true;
    vi.stubEnv('TITLE', 'of the shell');
    userEnv = { ...process.env };
    varlock.graph = titleGraph('of the shell', ['TITLE']);
    load('development');
    vi.stubEnv('TITLE', undefined);
    varlock.graph = titleGraph('of a file');
    load('development');
    varlock.graph = titleGraph('of the shell');
    restart('another item is invalid');
    varlock.printsGraph = false;
    restart('a plugin of the schema ended varlock');
    // Server code writes the values of the last graph that varlock printed.
    vi.stubEnv('TITLE', 'of the shell');
    restart('a plugin of the schema ended varlock');
    varlock.graph = titleGraph('new');
    restart();
    expect(process.env.TITLE).toBe('new');
    expect(textsInLoads()).toEqual(varlock.loads.map(() => undefined));
  });

  it('keeps a variable that a script sets back to the text of an invalid env', () => {
    varlock.injectsEnv = true;
    vi.stubEnv('TITLE', 'same');
    userEnv = { ...process.env };
    varlock.graph = titleGraph('same', ['TITLE']);
    load('development');
    // A test deletes it for one build. The env file has the same text.
    vi.stubEnv('TITLE', undefined);
    varlock.graph = titleGraph('same');
    varlock.error = 'another item is invalid';
    load('development');
    vi.stubEnv('TITLE', 'same');
    varlock.error = undefined;
    load('development');
    expect(varlock.loads.at(-1)?.variables).toEqual({ TITLE: 'same' });
  });

  it.each([undefined, 'of a test'])(
    'keeps a variable that a script sets back after varlock stopped with no graph, for the value: %s',
    (stub) => {
      varlock.injectsEnv = true;
      vi.stubEnv('TITLE', 'of the shell');
      userEnv = { ...process.env };
      varlock.graph = titleGraph('of the shell', ['TITLE']);
      load('development');
      // A test deletes or changes it for one build.
      vi.stubEnv('TITLE', stub);
      varlock.printsGraph = false;
      varlock.error = 'a plugin of the schema ended varlock';
      load('development');
      vi.stubEnv('TITLE', 'of the shell');
      varlock.error = undefined;
      load('development');
      expect(varlock.loads.at(-1)?.variables).toEqual({ TITLE: 'of the shell' });
    },
  );

  it.each(['3000', 'abc'])(
    'loads the value that vite.config.ts repairs, after a start with %s',
    (first) => {
      userEnv = { PORT: first };
      const start = (port: string) => {
        const isValid = port === '3000';
        varlock.error = isValid ? undefined : 'PORT is no number';
        varlock.graph = { config: { PORT: { value: isValid ? 3000 : port } } };
        vi.stubEnv('PORT', port);
        load('development');
        return varlock.loads.at(-1)?.variables;
      };
      start(first);
      // The config sets the variable again before each restart.
      expect(start('def')).toEqual({ PORT: 'def' });
      expect(start('3000')).toEqual({ PORT: '3000' });
      expect(varlock.integration.varlockLastError).toBeUndefined();
      const { length } = varlock.loads;
      start('3000');
      expect(varlock.loads).toHaveLength(length);
    },
  );

  it('keeps the variables outside the schema, which varlock sets back', () => {
    varlock.injectsEnv = true;
    varlock.graphs = {
      development: { config: { TITLE: { value: 'dev' }, GONE: { value: 'dev' } } },
      production: { config: { TITLE: { value: 'prod' } } },
    };
    vi.stubEnv('OTHER', 'first');
    for (const name of ['ADDED', 'TITLE', 'GONE']) {
      vi.stubEnv(name, undefined);
    }
    load('development', { isBuild: true });
    const own = keepEnv();
    expect(variables()).toEqual({ TITLE: 'dev', GONE: 'dev', OTHER: 'first' });
    vi.stubEnv('OTHER', 'second');
    vi.stubEnv('ADDED', 'added');
    load('production', { isBuild: true });
    expect(variables()).toEqual({ TITLE: 'prod', OTHER: 'second', ADDED: 'added' });
    own?.ensure();
    expect(variables()).toEqual({ TITLE: 'dev', GONE: 'dev', OTHER: 'second', ADDED: 'added' });
    vi.stubEnv('OTHER', undefined);
    load('production', { isBuild: true });
    expect(variables()).toEqual({ TITLE: 'prod', ADDED: 'added' });
  });

  it('keeps them when it loads a changed env file for a config with the same mode', () => {
    varlock.injectsEnv = true;
    varlock.graph = { config: { TITLE: { value: 'first' } } };
    vi.stubEnv('OTHER', 'first');
    vi.stubEnv('TITLE', undefined);
    load('production');
    vi.stubEnv('OTHER', 'second');
    varlock.graph = { config: { TITLE: { value: 'second' } } };
    varlock.hasChangedFile = true;
    load('production');
    expect(varlock.loads).toHaveLength(2);
    expect(variables()).toMatchObject({ TITLE: 'second', OTHER: 'second' });
  });

  it('runs an action with the env of another config, which leaves nothing behind', () => {
    varlock.injectsEnv = true;
    varlock.graphs = {
      development: { config: { TITLE: { value: 'dev' }, GONE: { value: 'dev' } } },
      production: { config: { TITLE: { value: 'prod' } } },
    };
    for (const name of ['TITLE', 'GONE', 'OTHER', 'ADDED']) {
      vi.stubEnv(name, undefined);
    }
    load('development');
    const development = keepEnv();
    load('production', { isBuild: true });
    vi.stubEnv('TITLE', 'of a script');
    const state = () => [variables(), varlock.integration.varlockLoadedEnv];
    const before = state();
    const seen = development?.run(state);
    expect(seen).toEqual([{ TITLE: 'dev', GONE: 'dev' }, varlock.graphs.development]);
    expect(() =>
      development?.run(() => {
        throw new Error('of the action');
      }),
    ).toThrow('of the action');
    expect(state()).toEqual(before);
    expect(development?.isLoaded()).toBe(false);
    expect(varlock.loads).toHaveLength(2);
    // The next build has the variable that the script set.
    load('production', { isBuild: true });
    expect(varlock.loads.at(-1)?.variables).toEqual({ TITLE: 'of a script' });
  });

  it('runs an action with the env of a config also when the process has none', () => {
    varlock.injectsEnv = true;
    varlock.graph = { config: { TITLE: { value: 'dev' } } };
    vi.stubEnv('TITLE', undefined);
    load('development');
    const development = keepEnv();
    // Another server of the process restarts without its schema.
    unloadSchema();
    for (let count = 0; count < 2; count++) {
      expect(process.env).not.toHaveProperty('TITLE');
      expect(development?.isLoaded()).toBe(false);
      expect(development?.run(variables)).toMatchObject({ TITLE: 'dev' });
    }
  });

  it('runs an action, and the env of another schema is still the last load', () => {
    varlock.graphs = { development: { config: {} }, production: { config: {} } };
    const other = path.join(root, 'other');
    load('development');
    const development = keepEnv();
    load('production', { root: other });
    development?.run(() => {});
    load('production', { root: other });
    expect(varlock.loads.map((last) => last.root)).toEqual([root, other]);
  });

  it('refuses a mode that the command line of varlock would split', () => {
    expect(() => load('a b')).toThrow('varlock cannot load the env files of the Vite mode "a b"');
    expect(() => load('--path')).toThrow('Vite mode "--path"');
    for (const mode of ['prod-eu', 'v1.2', 'été']) {
      load(mode);
    }
    expect(varlock.loads.map(({ environment }) => environment)).toEqual(['prod-eu', 'v1.2', 'été']);
  });
});

describe('a variable that a script sets for another schema', () => {
  const app = path.join(root, 'app');

  beforeEach(() => {
    varlock.injectsEnv = true;
    varlock.graphs = {
      test: { config: { TITLE: { value: 'test' } } },
      production: { config: { OTHER: { value: 'of the script' } } },
    };
    userEnv = { ...userEnv, GONE: 'of the shell' };
    vi.stubEnv('GONE', 'of the shell');
    for (const name of ['TITLE', 'OTHER', 'ADDED']) {
      vi.stubEnv(name, undefined);
    }
  });

  it('overrides the env files, and stays after that', () => {
    load('test');
    const tests = keepEnv();
    // For example the address of a container.
    vi.stubEnv('OTHER', 'of the script');
    vi.stubEnv('GONE', undefined);
    load('production', { root: app });
    const given = { OTHER: 'of the script', GONE: undefined };
    expect(varlock.loads.at(-1)?.variables).toEqual(given);
    expect(variables()).toEqual(given);
    tests?.ensure();
    expect(variables()).toEqual({ ...given, TITLE: 'test' });
  });

  it('counts in the first load of a test project, which only guesses the schema', () => {
    load('test', { isProvisional: true });
    vi.stubEnv('OTHER', 'of the script');
    varlock.graphs = { test: varlock.graphs.production };
    load('test', { root: app, isProvisional: true });
    load('test', { root: app });
    expect(varlock.loads.map((last) => last.variables)).toEqual([
      undefined,
      { OTHER: 'of the script' },
    ]);
  });

  it('stays as a command of a test leaves it', () => {
    load('test');
    const tests = keepEnv();
    vi.stubEnv('ADDED', 'of the test');
    load('production', { root: app });
    // Only the schema of the tests has the first one, and no schema has the other one.
    vi.stubEnv('TITLE', 'of a plugin');
    vi.stubEnv('ADDED', 'of a plugin');
    endCommand(tests);
    expect(variables()).toMatchObject({ TITLE: 'of a plugin', ADDED: 'of a plugin' });
  });

  it('comes back when varlock took it away, because it is empty', () => {
    varlock.graphs.test = { config: { GONE: {} } };
    userEnv = { ...userEnv, GONE: '' };
    vi.stubEnv('GONE', '');
    load('test');
    expect(variables().GONE).toBeUndefined();
    load('production', { root: app });
    expect(variables().GONE).toBe('');
  });
});

describe('a variable that a test sets before its first build', () => {
  // `ENV` in the test file made a copy of the environment before.
  it.each([undefined, 'of the shell'])('has its next value in the next build: %s', (value) => {
    const app = path.join(root, 'app');
    vi.stubEnv('TITLE', value);
    userEnv = { ...process.env };
    const graph = { basePath: root, config: { OTHER: {} } };
    varlock.adopt(graph);
    vi.stubEnv('TITLE', 'of the test');
    const tests = keepEnvOfWorker(graph);
    for (const title of ['of the test', value]) {
      vi.stubEnv('TITLE', title);
      if (tests !== undefined) {
        requestVariables(tests);
      }
      load('production', { root: app });
      endCommand(tests);
    }
    expect(varlock.loads.map(({ variables: { TITLE } = {} }) => TITLE)).toEqual([
      'of the test',
      value,
    ]);
    expect(varlock.loads.at(-1)?.variables).toHaveProperty('TITLE');
  });
});

describe('recordInheritedEnv', () => {
  it('has the graph of the tests also when `varlock/auto-load` encrypted it later', () => {
    const graph = titleGraph('of the tests');
    vi.stubEnv(TEST_ENV_MARK, 'test');
    vi.stubEnv('__VARLOCK_ENV', JSON.stringify(graph));
    startEnvironment();
    // The code under test imports it.
    vi.stubEnv('__VARLOCK_ENV', 'varlock:v1:encrypted');
    expect(recordInheritedEnv()).toEqual(graph);
  });
});

describe('a variable that changes while several builds run in a test process', () => {
  const apps = new Set(['web', 'api', 'docs', 'cms', 'cli', 'broken']);
  let tests: KeptEnv | undefined;

  beforeEach(() => {
    varlock.injectsEnv = true;
    // No item of `cms` has the name, and the one of `cli` has no value.
    varlock.graphs = {
      cms: { config: { OTHER: { value: 'cms' } } },
      cli: { config: { TITLE: {} } },
    };
    for (const name of ['test', 'web', 'api', 'docs', 'broken']) {
      varlock.graphs[name] = { config: { TITLE: { value: name } } };
    }
    for (const name of ['OTHER', 'ADDED', 'GONE']) {
      vi.stubEnv(name, undefined);
    }
  });

  /** Start as the main process of `vp test`, or as a worker. */
  function start(isWorker: boolean): void {
    const title = isWorker ? 'test' : undefined;
    userEnv = { ...userEnv, TITLE: title };
    vi.stubEnv('TITLE', title);
    load('test');
    tests = keepEnv();
    recordTestEnv({ ensure() {}, run: (action) => action() });
    if (isWorker && tests !== undefined) {
      requestVariables(tests);
    }
  }

  /**
   * Do `steps`: the name of an app is the load of its build, and then each hook of
   * it. The env of `broken` is not valid. `test` is a module of the tests that
   * Vitest transforms. Another text is a new value, and `undefined` deletes it.
   */
  function run(steps: Array<string | undefined>): void {
    const envs = new Map<string, KeptEnv | undefined>();
    for (const step of steps) {
      if (step === 'test') {
        tests?.run(() => {});
      } else if (step === undefined || !apps.has(step)) {
        vi.stubEnv('TITLE', step);
      } else if (envs.has(step)) {
        envs.get(step)?.ensure();
      } else {
        const directory = path.join(root, step);
        varlock.error = step === 'broken' ? 'invalid' : undefined;
        load(step, { root: directory, isBuild: true });
        envs.set(step, keepEnv(directory));
      }
    }
  }

  const FLOWS: Array<[string, Array<string>, string]> = [
    ['after both loads', ['web', 'api', 'new', 'web', 'api'], 'new'],
    ['before the second load, and the first build ends last', ['web', 'new', 'api', 'web'], 'new'],
    ['before the load of a third build', ['web', 'api', 'new', 'web', 'docs'], 'new'],
    ['twice', ['web', 'api', 'one', 'web', 'two', 'api', 'web'], 'two'],
    ['again before the load of a third build', ['web', 'api', 'one', 'web', 'two', 'docs'], 'two'],
    ['next to a build without the item', ['web', 'cms', 'new', 'web', 'cms', 'web'], 'new'],
    ['while Vitest transforms a module', ['web', 'api', 'new', 'web', 'test', 'web'], 'new'],
    ['before the load of an invalid env', ['web', 'api', 'new', 'web', 'broken', 'web'], 'new'],
    [
      'next to a build without a value for it',
      ['cli', 'api', 'new', 'cli', 'broken', 'cli'],
      'new',
    ],
    [
      'after the load of an invalid env',
      ['web', 'api', 'one', 'web', 'broken', 'two', 'web'],
      'two',
    ],
  ];

  it.each(FLOWS)('counts for a test that sets it %s', (_name, steps, expected) => {
    start(true);
    run(steps);
    endCommand(tests);
    expect(process.env.TITLE).toBe(expected);
  });

  it.each(FLOWS)('counts for a global setup that sets it %s', (_name, steps, expected) => {
    start(false);
    run(steps);
    endCommandOfSetup(tests);
    expect(varlock.loads.at(-1)).toMatchObject({
      environment: 'test',
      variables: { TITLE: expected },
    });
  });

  it('counts for the next build, also when a hook of another one hides it before', () => {
    start(false);
    run(['web', 'api', 'new', 'web', 'docs']);
    expect(varlock.loads.at(-1)).toMatchObject({
      environment: 'docs',
      variables: { TITLE: 'new' },
    });
  });

  it.each([
    ['api', undefined],
    ['cms', undefined],
    ['api', 'old'],
    ['cms', 'old'],
  ])('is as before when a test sets it back next to `%s`: %s', (app, before) => {
    // Only the apps declare it.
    varlock.graphs.test = { config: {} };
    start(false);
    userEnv = { ...userEnv, TITLE: before };
    vi.stubEnv('TITLE', before);
    // `web` gets the new value, and the process has the env of `app` when the old one comes back.
    run([app, 'new', 'web', app, before, 'web']);
    endCommand(tests);
    expect(process.env.TITLE).toBe(before);
  });

  it.each(['web', 'cli'])('has its old value after an invalid env, next to `%s`', (app) => {
    start(true);
    run([app, 'broken', app]);
    endCommand(tests);
    expect(process.env.TITLE).toBe('test');
  });

  it('counts for a load that runs again, because the env was not valid', () => {
    start(false);
    run(['web', 'api', 'new', 'web', 'broken']);
    const { length } = varlock.loads;
    run(['broken']);
    expect(varlock.loads).toHaveLength(length + 1);
    expect(varlock.loads.at(-1)?.variables).toEqual({ TITLE: 'new' });
  });

  it('counts when a file changed, and the env of the build is no longer valid', () => {
    start(true);
    const web = path.join(root, 'web');
    load('web', { root: web });
    const env = keepEnv(web);
    run(['api', 'new']);
    env?.ensure();
    // Such as the next config of a framework.
    varlock.hasChangedFile = true;
    varlock.error = 'invalid';
    load('web', { root: web });
    env?.ensure();
    endCommand(tests);
    expect(process.env.TITLE).toBe('new');
  });

  it('has its old value when a test sets it back', () => {
    start(true);
    run(['web', 'cms', 'new', 'web', 'cms']);
    vi.stubEnv('TITLE', 'test');
    run(['web']);
    endCommand(tests);
    expect(process.env.TITLE).toBe('test');
  });

  it('has its old value when a test sets it back after a build that failed without it', () => {
    start(true);
    run([undefined, 'broken']);
    vi.stubEnv('TITLE', 'test');
    // The next app does not declare it.
    run(['cms']);
    expect(process.env.TITLE).toBe('test');
    endCommand(tests);
    expect(process.env.TITLE).toBe('test');
  });

  it('stays away when a test sets it back and deletes it between two invalid loads', () => {
    start(true);
    const cli = path.join(root, 'cli');
    load('cli', { root: cli });
    const env = keepEnv(cli);
    run(['broken']);
    vi.stubEnv('TITLE', 'test');
    run(['broken', undefined]);
    env?.ensure();
    endCommand(tests);
    expect(process.env).not.toHaveProperty('TITLE');
  });

  it('stays away when a test deletes it', () => {
    start(true);
    const web = path.join(root, 'web');
    load('web', { root: web });
    const env = keepEnv(web);
    load('api', { root: path.join(root, 'api') });
    vi.stubEnv('TITLE', undefined);
    env?.ensure();
    expect(process.env.TITLE).toBe('web');
    endCommand(tests);
    expect(process.env).not.toHaveProperty('TITLE');
  });
});

describe('a copy of the env files that a plugin makes after the load', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-copies-'));
    varlock.injectsEnv = true;
    vi.stubEnv('TITLE', undefined);
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const graphWith = (
    title: LoadedEnvItem,
    settings?: LoadedEnvGraph['settings'],
  ): LoadedEnvGraph => ({ basePath: directory, config: { TITLE: title }, settings });

  /**
   * As `Object.assign(process.env, loadEnv(mode, root, ''))` in the `config` hook of
   * React Router.
   */
  const copyEnvFiles = (mode: string) =>
    void vi.stubEnv('TITLE', loadEnv(mode, directory, '').TITLE);

  const editFile = (text: string, settings?: LoadedEnvGraph['settings']) => {
    fs.writeFileSync(path.join(directory, '.env'), `TITLE=${text}\n`);
    varlock.graph = graphWith({ value: text }, settings);
  };

  it.each([
    { name: 'an invalid text', item: {}, settings: {} },
    { name: 'an invalid text', item: {}, settings: { injectUndefinedAsEmpty: true } },
    { name: 'an invalid text', item: {}, settings: { disableProcessEnvInjection: true } },
    { name: 'a text that varlock keeps', item: { value: 'invalid' }, settings: {} },
  ])(
    'is not the text of the file that a test sets back after $name, with $settings',
    ({ item, settings }) => {
      editFile('8080', settings);
      load('development', { root: directory });
      vi.stubEnv('TITLE', 'invalid');
      varlock.graph = { ...graphWith(item, settings), overrideKeys: ['TITLE'] };
      varlock.error = 'TITLE is invalid';
      load('development', { root: directory });
      vi.stubEnv('TITLE', '8080');
      varlock.error = undefined;
      load('development', { root: directory });
      expect(varlock.loads.at(-1)?.variables).toEqual({ TITLE: '8080' });
    },
  );

  it.each(['development', 'staging'])(
    'gives varlock a variable that a test sets back after two failed builds, in %s',
    (mode) => {
      const build = (next: string, error?: string) => {
        varlock.error = error;
        // The config copies the env files.
        vi.stubEnv('TITLE', process.env.TITLE ?? 'of the file');
        removeCopiedVariables(directory, next);
        load(next, { root: directory });
      };
      vi.stubEnv('TITLE', 'of the shell');
      userEnv = { ...process.env };
      editFile('of the file');
      varlock.graph = { ...graphWith({ value: 'of the shell' }, {}), overrideKeys: ['TITLE'] };
      build('development');
      varlock.graph = graphWith({ value: 'of the file' }, {});
      for (const error of ['PORT is invalid', 'PORT is still invalid']) {
        vi.stubEnv('TITLE', undefined);
        build('development', error);
        expect(varlock.loads.at(-1)?.variables).toEqual({ TITLE: undefined });
        vi.stubEnv('TITLE', 'of the shell');
      }
      build(mode);
      expect(varlock.loads.at(-1)?.variables).toEqual({ TITLE: 'of the shell' });
    },
  );

  it('keeps the last valid value for the server when the config copies an invalid env', () => {
    varlock.injectsEnv = true;
    editFile('of a file');
    load('development', { root: directory });
    editFile('of the next file');
    varlock.hasChangedFile = true;
    varlock.error = 'PORT is invalid';
    load('development', { root: directory });
    vi.stubEnv('TITLE', 'of the next file');
    removeCopiedVariables(directory, 'development');
    expect(process.env.TITLE).toBe('of a file');
  });

  /** A script builds, deletes the variable of the shell, and builds with `text` in the file. */
  const loadWithoutShell = (text: string, settings?: LoadedEnvGraph['settings']) => {
    vi.stubEnv('TITLE', 'of the shell');
    userEnv = { ...process.env };
    varlock.graph = titleGraph('of the shell', ['TITLE']);
    load('development', { root: directory });
    vi.stubEnv('TITLE', undefined);
    editFile(text, settings);
    load('development', { root: directory });
  };

  it.each([
    ['an empty text', 'TITLE=\n', ''],
    ['a reference to a variable without a value', 'TITLE=$NOTHING\n', ''],
    ['a function without a result', 'TITLE=get("title")\n', 'get("title")'],
  ])('is no variable of a script: %s', (_name, file, copy) => {
    fs.writeFileSync(path.join(directory, '.env.production'), file);
    varlock.graphs = { production: graphWith({}), staging: graphWith({ value: 'staging' }) };
    load('production', { root: directory });
    copyEnvFiles('production');
    expect(process.env.TITLE).toBe(copy);
    load('staging', { root: directory });
    expect(varlock.loads.at(-1)).toEqual({ root: directory, environment: 'staging' });
    expect(process.env.TITLE).toBe('staging');
  });

  it.each([
    ['of a file with a lower precedence', 'base', 'base', 'live'],
    ['that turns the value off', '', '', 'live'],
    ['that turns the value off, next to a placeholder', '', 'live', ''],
  ])(
    'is not the text %s, which a script sets for an item with a value',
    (_name, text, ...files) => {
      fs.writeFileSync(path.join(directory, '.env'), `TITLE=${files[0]}\n`);
      fs.writeFileSync(path.join(directory, '.env.production'), `TITLE=${files[1]}\n`);
      varlock.graphs.production = graphWith({ value: 'live' });
      load('production', { root: directory });
      vi.stubEnv('TITLE', text);
      load('staging', { root: directory });
      expect(varlock.loads.at(-1)?.variables).toEqual({ TITLE: text });
    },
  );

  it('is not the text of the last file, which a script sets in place of the shell', () => {
    fs.writeFileSync(path.join(directory, '.env.production'), 'TITLE=of the file\n');
    vi.stubEnv('TITLE', 'of the shell');
    userEnv = { ...process.env };
    varlock.graphs.production = {
      ...graphWith({ value: 'of the shell' }),
      overrideKeys: ['TITLE'],
    };
    load('production', { root: directory });
    vi.stubEnv('TITLE', 'of the file');
    load('staging', { root: directory });
    expect(varlock.loads.at(-1)?.variables).toEqual({ TITLE: 'of the file' });
  });

  it('has the next text of the file after server code ran between two invalid envs', () => {
    loadWithoutShell('of the shell');
    editFile('invalid');
    restart('another item is invalid', directory);
    vi.stubEnv('TITLE', 'invalid');
    restart('another item is invalid', directory);
    editFile('new');
    restart(undefined, directory);
    expect(process.env.TITLE).toBe('new');
    expect(textsInLoads()).toEqual(varlock.loads.map(() => undefined));
  });

  it('is no variable of a script after two invalid envs, with `@disableProcessEnvInjection`', () => {
    const settings = { disableProcessEnvInjection: true };
    loadWithoutShell('of a file', settings);
    // `loadEnv` of Vite+ gives a plugin the text of the file.
    vi.stubEnv('TITLE', 'of a file');
    editFile('of the shell', settings);
    for (const error of ['another item is invalid', 'it is still invalid', undefined]) {
      restart(error, directory);
      vi.stubEnv('TITLE', 'of the shell');
    }
    expect(textsInLoads()).toEqual(varlock.loads.map(() => undefined));
  });

  describe('with `@disableProcessEnvInjection`', () => {
    const settings = { disableProcessEnvInjection: true };

    it.each([
      ['a copy of an env file', 'TITLE=live\n', () => copyEnvFiles('production')],
      [
        'a value of `ENV`, as in `process.env.TITLE = ENV.TITLE`',
        '',
        () => vi.stubEnv('TITLE', 'live'),
      ],
    ])('belongs to the env of its config: %s', (_name, file, copy) => {
      fs.writeFileSync(path.join(directory, '.env.production'), file);
      varlock.graphs = {
        production: graphWith({ value: 'live' }, settings),
        staging: graphWith({ value: 'staging' }, settings),
      };
      load('production', { root: directory });
      const production = keepEnv(directory);
      copy();
      // The next config of the build.
      load('production', { root: directory });
      expect(process.env.TITLE).toBe('live');
      load('staging', { root: directory });
      expect(process.env).not.toHaveProperty('TITLE');
      production?.load();
      expect(process.env.TITLE).toBe('live');
      expect(varlock.loads).toEqual([
        { root: directory, environment: 'production' },
        { root: directory, environment: 'staging' },
      ]);
    });

    it.each([
      ['1', true],
      ['TRUE', true],
      ['030', 30],
      ['https://${HOST_OF_SCHEMA}/a', 'https://app.example/a'],
    ])('belongs to the env of its config when varlock converts the text: %s', (text, value) => {
      fs.writeFileSync(path.join(directory, '.env.production'), `TITLE=${text}\n`);
      varlock.graphs = {
        production: graphWith({ value }, settings),
        staging: graphWith({ value: 'staging' }, settings),
      };
      load('production', { root: directory });
      copyEnvFiles('production');
      load('staging', { root: directory });
      expect(varlock.loads.at(-1)).toEqual({ root: directory, environment: 'staging' });
      expect(process.env).not.toHaveProperty('TITLE');
    });

    it('belongs to the env of its config in a process that started with the variable', () => {
      resetProcessState();
      vi.stubEnv('TITLE', 'of the tests');
      userEnv = { ...process.env };
      fs.writeFileSync(path.join(directory, '.env.production'), 'TITLE=1\n');
      varlock.graphs = {
        production: graphWith({ value: true }, settings),
        staging: graphWith({ value: false }, settings),
      };
      load('production', { root: directory });
      vi.stubEnv('TITLE', '1');
      load('staging', { root: directory });
      expect(varlock.loads.at(-1)).toEqual({ root: directory, environment: 'staging' });
    });

    it('is not the value that a global setup sets again while two builds run', () => {
      const overrideKeys = ['TITLE'];
      varlock.graphs = {
        production: { ...graphWith({ value: 'one' }, settings), overrideKeys },
        staging: { ...graphWith({ value: 'two' }, settings), overrideKeys },
      };
      load('test', { root: directory });
      recordTestEnv({ ensure() {}, run: (action) => action() });
      vi.stubEnv('TITLE', 'one');
      load('production', { root: directory });
      const production = keepEnv(directory);
      vi.stubEnv('TITLE', 'two');
      load('staging', { root: directory });
      const staging = keepEnv(directory);
      production?.ensure();
      expect(process.env.TITLE).toBe('two');
      vi.stubEnv('TITLE', 'one');
      staging?.ensure();
      expect(process.env.TITLE).toBe('one');
    });

    it('is not the value that a test sets, also when the env of the tests comes back twice', () => {
      varlock.graphs = {
        test: graphWith({ value: 'test' }, settings),
        production: graphWith({ value: 'live' }, settings),
      };
      load('test', { root: directory });
      const tests = keepEnv(directory);
      vi.stubEnv('TITLE', 'test');
      if (tests !== undefined) {
        requestVariables(tests);
      }
      load('production', { root: directory });
      endCommand(tests);
      expect(process.env.TITLE).toBe('test');
      // Such as for another build that ends at the same time.
      endCommand(tests);
      expect(process.env.TITLE).toBe('test');
    });

    it('is not the variable of a script that a load which failed got', () => {
      userEnv = { TITLE: 'of the shell' };
      vi.stubEnv('TITLE', 'of the shell');
      const app = graphWith({ value: 'of the shell' });
      varlock.graphs = { test: { config: {}, settings }, broken: app, production: app };
      load('test', { root: directory });
      const tests = keepEnv(directory);
      varlock.error = 'invalid';
      load('broken', { root: directory });
      varlock.error = undefined;
      load('production', { root: directory });
      vi.stubEnv('TITLE', undefined);
      endCommand(tests);
      expect(process.env).not.toHaveProperty('TITLE');
    });

    it('is not the `NODE_ENV` that Vite sets for a build', () => {
      const config = { NODE_ENV: { value: 'production' } };
      varlock.graphs = { production: { config, settings }, staging: { config: {}, settings } };
      load('production', { root: directory });
      vi.stubEnv('NODE_ENV', 'production');
      load('staging', { root: directory });
      expect(process.env.NODE_ENV).toBe('production');
    });
  });
});

describe('an env that vite.config.ts loaded with `varlock/auto-load`', () => {
  let directory: string;
  let warnings: Array<unknown>;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-auto-load-'));
    warnings = [];
    vi.spyOn(console, 'warn').mockImplementation((message: unknown) => void warnings.push(message));
    varlock.adopt({
      basePath: directory,
      config: {},
      sources: [{ path: '.env.schema' }],
      absentSourcePaths: ['.env', '.env.local'],
    });
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('gets the files of the mode, with a warning', () => {
    fs.writeFileSync(path.join(directory, '.env.production'), 'A=1\n');
    load('production', { root: directory });
    expect(varlock.loads).toEqual([{ root: directory, environment: 'production' }]);
    expect(warnings).toEqual([
      expect.stringContaining('so the config did not see the values of .env.production.'),
    ]);
  });

  it('gets them from each directory of the schema', () => {
    fs.mkdirSync(path.join(directory, 'env'));
    fs.writeFileSync(path.join(directory, 'env/.env.production.local'), 'A=1\n');
    varlock.adopt({
      basePath: directory,
      config: {},
      // The schema has `@import(./env/)`, and a file there has `# @disable`.
      sources: [
        { path: '.env.schema' },
        { path: 'env/.env.schema' },
        { path: 'env/.env.local', enabled: false },
      ],
      absentSourcePaths: ['.env', '.env.local', 'env/.env'],
    });
    load('production', { root: directory });
    expect(varlock.loads).toEqual([{ root: directory, environment: 'production' }]);
    expect(warnings).toEqual([expect.stringContaining('of env/.env.production.local.')]);
  });

  it('gets none from the directory of a file that the schema imports', () => {
    fs.mkdirSync(path.join(directory, 'shared'));
    fs.writeFileSync(path.join(directory, 'shared/.env.production'), 'A=1\n');
    varlock.adopt({
      basePath: directory,
      config: {},
      // The schema has `@import(./shared/.env.schema)` and `@import(./shared/.env.local)`.
      sources: [
        { path: '.env.schema' },
        { path: 'shared/.env.schema' },
        { path: 'shared/.env.local' },
      ],
      absentSourcePaths: ['.env', '.env.local'],
    });
    load('production', { root: directory });
    expect(varlock.loads).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('stays without these files, and names them, because the user can add one', () => {
    load('development', { root: directory });
    // A second run of varlock can ask for the password of a secret manager again.
    expect(varlock.loads).toEqual([]);
    expect(warnings).toEqual([]);
    // `vp dev` watches the files that the graph names.
    expect(varlock.integration.varlockLoadedEnv?.absentSourcePaths).toEqual([
      '.env',
      '.env.local',
      '.env.development',
      '.env.development.local',
    ]);
  });

  it('gets the files of the mode below a command for another environment', () => {
    fs.writeFileSync(path.join(directory, '.env.test'), 'A=1\n');
    // `varlock/auto-load` takes the env of `vp dotenv exec --env development` as it is.
    const graph = {
      basePath: directory,
      config: {},
      sources: [{ path: '.env.schema' }],
      absentSourcePaths: ['.env', '.env.local', '.env.development', '.env.development.local'],
    };
    varlock.adopt(graph);
    load('test', { root: directory });
    expect(varlock.loads).toEqual([{ root: directory, environment: 'test' }]);
    expect(warnings).toEqual([expect.stringContaining('did not see the values of .env.test.')]);
    // The schema has no file of the mode, and still another env.
    fs.rmSync(path.join(directory, '.env.test'));
    varlock.adopt(graph);
    load('production', { root: directory });
    expect(varlock.loads.slice(1)).toEqual([{ root: directory, environment: 'production' }]);
  });

  it('gives `loadEnv` the resolved values', async () => {
    const { isAutoLoaded } = await import('../process-schema.ts');
    expect(isAutoLoaded()).toBe(false);
    load('production', { root: directory });
    expect(isAutoLoaded()).toBe(true);
  });

  it('gets the variables that the config set after it', () => {
    varlock.adopt({ basePath: directory, config: { TITLE: {}, PORT: { value: 4000 } } });
    vi.stubEnv('PORT', '4000');
    vi.stubEnv('TITLE', 'of the config');
    load('production', { root: directory });
    expect(varlock.loads).toEqual([
      { root: directory, environment: 'production', variables: { TITLE: 'of the config' } },
    ]);
  });

  it('gives back the value of a file when the config deletes the variable after it', () => {
    vi.stubEnv('TITLE', undefined);
    varlock.adopt({
      basePath: directory,
      config: { TITLE: { value: 'of a file' } },
      absentSourcePaths: ['.env.development', '.env.development.local'],
    });
    load('development', { root: directory });
    expect(varlock.loads).toEqual([]);
    expect(process.env.TITLE).toBe('of a file');
  });

  it.each(['.env', '.env.local'])(
    'stays, without a warning, when `@currentEnv` in %s selects the files',
    (file) => {
      fs.writeFileSync(path.join(directory, file), '# @currentEnv=$APP_ENV\n# ---\nAPP_ENV=dev\n');
      fs.writeFileSync(path.join(directory, '.env.production'), 'A=1\n');
      varlock.adopt({
        basePath: directory,
        config: {},
        sources: [{ path: '.env.schema' }, { path: file }],
        absentSourcePaths: ['.env', '.env.local', '.env.dev', '.env.dev.local'].filter(
          (name) => name !== file,
        ),
      });
      load('production', { root: directory });
      expect(varlock.loads).toEqual([]);
      expect(warnings).toEqual([]);
    },
  );

  it('stays, without a warning, when `@currentEnv` selects the files', () => {
    fs.writeFileSync(path.join(directory, '.env.schema'), '# @currentEnv=$APP_ENV\n# ---\n');
    fs.writeFileSync(path.join(directory, '.env.production'), 'A=1\n');
    varlock.adopt({
      basePath: directory,
      config: {},
      sources: [{ path: '.env.schema' }],
      absentSourcePaths: ['.env.development', '.env.development.local'],
    });
    load('production', { root: directory });
    expect(varlock.loads).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

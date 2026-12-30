import {
  decryptEnvBlobSync,
  encryptEnvBlobSync,
  generateEncryptionKeyHex,
} from 'varlock/encrypt-env';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseEnvGraph } from '../env-graph.ts';
import { TEST_ENV_MARK } from '../integration.ts';
import type {
  appliedGraph as AppliedGraph,
  hasLoadedText as HasLoadedText,
  LoadRequest,
  requestLoad as RequestLoad,
} from '../load-request.ts';
import { startTestFile } from '../test-env-setup.ts';
import type { execSyncVarlock as ExecSyncVarlock } from '../varlock-exec.ts';
import { resetProcessState } from './fake-integration.ts';

interface ExecOptions {
  callerDir?: string;
  env?: NodeJS.ProcessEnv;
}

const cli = vi.hoisted(() => ({
  runs: [] as Array<{ command: string; options: ExecOptions }>,
  /** What each run does, in order. */
  results: [] as Array<string | Error>,
  /** The variables of the shell that a cached task hides. */
  hidden: {} as Record<string, string>,
}));

class VarlockExecError extends Error {
  constructor(
    message: string,
    public stdout: string,
    readonly stderr: string,
    readonly exitCode: number,
  ) {
    super(message);
  }
}

let execSyncVarlock: typeof ExecSyncVarlock;
let requestLoad: typeof RequestLoad;
let appliedGraph: typeof AppliedGraph;
let hasLoadedText: typeof HasLoadedText;

beforeEach(async () => {
  Object.assign(cli, { runs: [], results: [], hidden: {} });
  vi.resetModules();
  resetProcessState();
  vi.doMock('varlock/exec-sync-varlock', () => ({
    VarlockExecError,
    execSyncVarlock(command: string, options: ExecOptions) {
      cli.runs.push({ command, options });
      const result = cli.results.shift() ?? '{}';
      if (result instanceof Error) {
        throw result;
      }
      return { stdout: result, stderr: '' };
    },
  }));
  vi.doMock('@voidzero-dev/vite-task-client', () => ({
    getEnv: (name: string) => cli.hidden[name],
    getEnvs: () => ({}),
  }));
  ({ appliedGraph, hasLoadedText, requestLoad } = await import('../load-request.ts'));
  ({ execSyncVarlock } = await import('../varlock-exec.ts'));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const request = (changes: Partial<LoadRequest> = {}) =>
  requestLoad({
    environment: 'production',
    varlockDirectory: '/app',
    allowsMissingBootValues: false,
    isProvisional: false,
    variables: {},
    ...changes,
  });

const load = (env: NodeJS.ProcessEnv = {}) =>
  execSyncVarlock('load --format json-full', { fullResult: true, env });

describe('execSyncVarlock', () => {
  it('does not load at the import of the integration', () => {
    let failure: unknown;
    try {
      load();
    } catch (error) {
      failure = error;
    }
    // The integration exits for an error of that class.
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(VarlockExecError);
    expect(cli.runs).toEqual([]);
  });

  it('loads for the environment of the request', () => {
    request({ environment: 'staging' });
    expect(load({ A: '1' }).stdout).toBe('{}');
    expect(cli.runs).toEqual([
      {
        command: 'load --format json-full --env staging',
        options: expect.objectContaining({
          callerDir: '/app',
          env: expect.objectContaining({ A: '1' }),
        }),
      },
    ]);
  });

  it('prefers a variable that vite.config.ts set to the one of the shell', () => {
    request({ variables: { TITLE: 'config' } });
    load({ A: '1', TITLE: 'shell' });
    expect(cli.runs[0].options.env).toMatchObject({ A: '1', TITLE: 'config' });
  });

  it('prefers a variable of `test.env` to each other one', () => {
    const variables = { TITLE: 'config', STAGE: 'config' };
    request({ variables, testEnv: { STAGE: 'test', UNSET: undefined } });
    // A cached task hides the variables of the shell.
    cli.hidden = { STAGE: 'shell', UNSET: 'shell' };
    cli.results = ['{"config":{"STAGE":{},"UNSET":{}},"overrideKeys":["STAGE"]}'];
    load({ A: '1', STAGE: 'shell', UNSET: 'shell' });
    const expected = { A: '1', TITLE: 'config', STAGE: 'test', UNSET: undefined };
    expect(cli.runs.map(({ options }) => options.env)).toEqual([expect.objectContaining(expected)]);
  });

  it('records the graph of a load that passes', () => {
    request();
    cli.results = ['{"config":{"A":{"value":"1"}}}'];
    load();
    expect(appliedGraph()).toEqual({ config: { A: { value: '1' } } });
    // The integration leaves `process.env` as it is.
    cli.results = [new VarlockExecError('invalid', '{"config":{"A":{"value":"2"}}}', '', 1)];
    expect(() => load()).toThrow('invalid');
    expect(appliedGraph()).toEqual({ config: { A: { value: '1' } } });
    // Server code of `vp dev` can write the values of the failed one.
    expect(['1', '2', '3'].map((text) => hasLoadedText('A', text))).toEqual([true, true, false]);
  });

  it('gives a known graph once, without a run of varlock', () => {
    const knownGraph = { config: { A: { value: '1' } } };
    request({ knownGraph });
    expect(load().stdout).toBe(JSON.stringify(knownGraph));
    expect(appliedGraph()).toBe(knownGraph);
    expect(cli.runs).toEqual([]);
    // An env file can have another value then.
    load();
    expect(cli.runs.map(({ command }) => command)).toEqual([
      'load --format json-full --env production',
    ]);
  });

  it('lets a build pass without the values that a server gets when it starts', () => {
    request({ allowsMissingBootValues: true });
    load();
    expect(cli.runs.map(({ command }) => command)).toEqual([
      'load --format json-full --env production --defer-boot-required',
    ]);
  });

  it.each([
    ['a load that passes', (graph: string) => graph],
    ['a load that fails', (graph: string) => new VarlockExecError('invalid', graph, '', 1)],
  ])('gives the integration only the graph, after %s', (_, result) => {
    request();
    const graph = '{"config":{"A":{"value":"{"}}}';
    cli.results = [result(`{"level":"info"}\n${graph}\nplugin: done\n`)];
    let stdout: string | undefined;
    try {
      ({ stdout } = load());
    } catch (error) {
      stdout = error instanceof VarlockExecError ? error.stdout : undefined;
    }
    expect(stdout).toBe(graph);
  });

  it.each([
    ['a load that passes', (graph: string) => graph],
    ['a load that fails', (graph: string) => new VarlockExecError('invalid', graph, '', 1)],
  ])('loads again with the variables that a cached task hides, after %s', (_, result) => {
    request();
    cli.hidden = { TOKEN: 'shell', OTHER: 'not in the schema' };
    const complete = '{"config":{"TOKEN":{"value":"shell"}},"overrideKeys":["TOKEN"]}';
    cli.results = [result('{"config":{"TOKEN":{}}}'), complete];
    expect(load({ A: '1' }).stdout).toBe(complete);
    expect(cli.runs.map(({ options }) => options.env)).toEqual([
      expect.not.objectContaining({ TOKEN: 'shell' }),
      expect.objectContaining({ A: '1', TOKEN: 'shell' }),
    ]);
    expect(cli.runs[1].options.env).not.toHaveProperty('OTHER');
  });

  it('leaves the env file to varlock when a test takes its own value of a Vite key back', () => {
    const ofVitest = { BASE_URL: '/', MODE: 'test', PROD: '', DEV: '1' };
    for (const [name, value] of Object.entries(ofVitest)) {
      vi.stubEnv(name, value);
    }
    // Vite+ records what Vitest wrote.
    resetProcessState();
    request({ variables: { ...ofVitest, TITLE: 'test' } });
    // varlock made its copy while the test had other values.
    const env = { VITEST_WORKER_ID: '1', BASE_URL: 'http://localhost:4000', MODE: 'staging' };
    load(env);
    const names = Object.fromEntries(Object.keys(ofVitest).map((name) => [name, undefined]));
    expect(cli.runs[0].options.env).toMatchObject({ ...names, TITLE: 'test' });
    request({ variables: { BASE_URL: 'http://localhost:5000', MODE: 'staging' } });
    load(env);
    expect(cli.runs[1].options.env).toMatchObject({
      BASE_URL: 'http://localhost:5000',
      MODE: 'staging',
    });
    // Another process sets them itself.
    request({ variables: ofVitest });
    load();
    expect(cli.runs[2].options.env).toMatchObject(ofVitest);
  });

  it('gives varlock a Vite key that a setup file sets before the first command', () => {
    vi.stubEnv('MODE', 'test');
    resetProcessState();
    startTestFile();
    vi.stubEnv('MODE', 'staging');
    request({ variables: { MODE: 'staging' } });
    load({ VITEST_WORKER_ID: '1', MODE: 'staging' });
    expect(cli.runs[0].options.env).toMatchObject({ MODE: 'staging' });
  });

  it('gives varlock the address that a setup file and a test set', () => {
    vi.stubEnv('BASE_URL', 'http://localhost:4000');
    resetProcessState();
    // Without a schema of the tests, this is after the setup file.
    startTestFile();
    request({ variables: { BASE_URL: 'http://localhost:4000' } });
    load({ VITEST_WORKER_ID: '1', BASE_URL: 'http://localhost:5000' });
    expect(cli.runs[0].options.env).toMatchObject({ BASE_URL: 'http://localhost:4000' });
  });

  it.each([{ value: '/app/' }, {}])(
    'gives varlock the `/` that a test sets, for the item of the tests: %j',
    (item) => {
      vi.stubEnv(TEST_ENV_MARK, 'test');
      vi.stubEnv('__VARLOCK_ENV', JSON.stringify({ config: { BASE_URL: item } }));
      resetProcessState();
      request({ variables: { BASE_URL: '/' } });
      load({ VITEST_WORKER_ID: '1' });
      expect(cli.runs[0].options.env).toMatchObject({ BASE_URL: '/' });
    },
  );

  it('loads until no env file names another hidden variable', () => {
    request();
    cli.hidden = { APP_ENV: 'production', PROD_TOKEN: 'shell' };
    // Only `.env.production` has `PROD_TOKEN`.
    const second = '{"config":{"APP_ENV":{},"PROD_TOKEN":{}},"overrideKeys":["APP_ENV"]}';
    const third = '{"config":{"APP_ENV":{}},"overrideKeys":["APP_ENV","PROD_TOKEN"]}';
    const invalid = new VarlockExecError('invalid', second, '', 1);
    cli.results = ['{"config":{"APP_ENV":{}}}', invalid, third];
    expect(load().stdout).toBe(third);
    expect(cli.runs.at(-1)?.options.env).toMatchObject(cli.hidden);
  });

  it('loads once more at most for a variable that varlock does not take', () => {
    request();
    cli.hidden = { TOKEN: 'shell' };
    const graph = '{"config":{"TOKEN":{}}}';
    cli.results = [graph, graph, graph];
    expect(load().stdout).toBe(graph);
    expect(cli.runs).toHaveLength(2);
  });

  it('says that a variable outside the inherited env overrides the env files', () => {
    // A test worker has the env of the tests, and builds an app with another schema.
    const inherited = { config: { STAGE: { value: 'test' }, PORT: {} }, overrideKeys: ['PORT'] };
    request({ variables: { TITLE: 'config', UNSET: undefined } });
    cli.hidden = { TOKEN: 'shell' };
    cli.results = ['{"config":{"TOKEN":{}}}', '{"config":{"TOKEN":{}},"overrideKeys":["TOKEN"]}'];
    load({ __VARLOCK_ENV: JSON.stringify(inherited), STAGE: 'test', PORT: '80', SHELL: 'zsh' });
    const overrides = cli.runs.map(({ options }) => {
      const { __VARLOCK_ENV: text = '' } = options.env ?? {};
      const graph = parseEnvGraph(text);
      expect(graph?.config).toEqual(inherited.config);
      return graph?.overrideKeys;
    });
    expect(overrides).toEqual([
      expect.arrayContaining(['PORT', 'TITLE', 'SHELL']),
      expect.arrayContaining(['PORT', 'TITLE', 'SHELL', 'TOKEN']),
    ]);
    for (const names of overrides) {
      expect(names).not.toContain('STAGE');
      expect(names).not.toContain('__VARLOCK_ENV');
    }
  });

  it('does not say so for a value that an outer `varlock run` resolved', async () => {
    // Below it, the tests have a schema of their own, without these items.
    vi.stubEnv('__VARLOCK_PARENT_VALUES', undefined);
    const { recordParentValues } = await import('../parent-env.ts');
    const outer = { API: { value: 'root' }, HOST: { value: 'root' }, PORT: { value: 80 } };
    const blob = JSON.stringify({ config: outer, overrideKeys: ['PORT'] });
    recordParentValues((name) => (name === '__VARLOCK_ENV' ? blob : undefined), decryptEnvBlobSync);
    request();
    const inherited = '{"config":{"STAGE":{"value":"test"}},"overrideKeys":[]}';
    // The test changes one of them, and the shell has another one.
    load({ __VARLOCK_ENV: inherited, STAGE: 'test', API: 'root', HOST: 'of the test', PORT: '80' });
    const { __VARLOCK_ENV: text = '' } = cli.runs[0].options.env ?? {};
    const { overrideKeys } = parseEnvGraph(text) ?? {};
    expect(overrideKeys).toEqual(expect.arrayContaining(['HOST', 'PORT']));
    expect(overrideKeys).not.toContain('API');
  });

  it('leaves out an inherited item when the variable has the value of an outer process', async () => {
    // Below `varlock run`, a global setup builds an app with `NAME` and `STAGE`.
    // Vitest gives its workers the `NAME` that the process had before.
    const { PARENT_VALUES, recordParentValues } = await import('../parent-env.ts');
    vi.stubEnv(PARENT_VALUES, undefined);
    const start = (env: NodeJS.ProcessEnv) =>
      recordParentValues((name) => env[name], decryptEnvBlobSync);
    start({ __VARLOCK_ENV: '{"config":{"NAME":{"value":"root"}},"overrideKeys":[]}' });
    const items = { NAME: { value: 'app' }, STAGE: { value: 'app' }, TITLE: { value: 'app' } };
    const inherited = JSON.stringify({ config: items, overrideKeys: [] });
    start({ __VARLOCK_ENV: inherited, [PARENT_VALUES]: process.env[PARENT_VALUES] });
    request();
    load({ __VARLOCK_ENV: inherited, NAME: 'root', STAGE: 'of the test', TITLE: 'app' });
    const { __VARLOCK_ENV: text = '' } = cli.runs[0].options.env ?? {};
    const graph = parseEnvGraph(text);
    // varlock takes a variable whose text is not the one of its item as an override.
    expect(graph?.config).toHaveProperty('STAGE', items.STAGE);
    expect(graph?.config).not.toHaveProperty('NAME');
    expect(graph?.overrideKeys).not.toContain('NAME');
  });

  it('leaves a frozen env as it is, which varlock takes in place of a load', async () => {
    // Such as `varlock run -- vp build` with the output of `varlock freeze`.
    const { PARENT_VALUES, recordParentValues } = await import('../parent-env.ts');
    vi.stubEnv(PARENT_VALUES, undefined);
    const items = { NAME: { value: 'deploy' }, STAGE: { value: 'deploy' } };
    const frozen = JSON.stringify({ config: items, overrideKeys: [], frozen: true });
    recordParentValues((name) => ({ __VARLOCK_ENV: frozen })[name], decryptEnvBlobSync);
    const env = { __VARLOCK_ENV: frozen, NAME: 'deploy', STAGE: 'deploy', SHELL: 'zsh' };
    request();
    for (const setting of ['1', ' TRUE ']) {
      load({ ...env, _VARLOCK_USE_INJECTED_ENV: setting });
      expect(cli.runs.at(-1)?.options.env).toMatchObject(env);
    }
    // Without the setting, varlock loads the env files.
    for (const setting of [undefined, '0']) {
      load({ ...env, _VARLOCK_USE_INJECTED_ENV: setting });
      const { __VARLOCK_ENV: text = '' } = cli.runs.at(-1)?.options.env ?? {};
      expect(parseEnvGraph(text)?.overrideKeys).toContain('SHELL');
    }
  });

  it('says so also when varlock encrypted the inherited env', () => {
    // `varlock/auto-load` does that for a schema with `@encryptInjectedEnv`.
    const inherited = { config: { STAGE: { value: 'test' } }, overrideKeys: [] };
    const key = generateEncryptionKeyHex();
    const blob = encryptEnvBlobSync(JSON.stringify(inherited), key);
    request();
    load({ __VARLOCK_ENV: blob, _VARLOCK_ENV_KEY: key, STAGE: 'test', PORT: '80' });
    const { __VARLOCK_ENV: text = '' } = cli.runs[0].options.env ?? {};
    const graph = parseEnvGraph(text);
    expect(graph?.config).toEqual(inherited.config);
    expect(graph?.overrideKeys).toContain('PORT');
    expect(graph?.overrideKeys).not.toContain('STAGE');
  });

  it.each([
    ['with a schema', { __VARLOCK_ENV: '{"config":{"A":{"value":"test"}},"overrideKeys":[]}' }],
    ['without a schema', {}],
  ])('leaves out the keys that Vitest writes into a worker of tests %s', (_, inherited) => {
    const ofVite = { ...inherited, BASE_URL: '/', MODE: 'test', DEV: '1' };
    request({ variables: { MODE: 'fast' } });
    load({ ...ofVite, VITEST_WORKER_ID: '1' });
    expect(cli.runs[0].options.env).toMatchObject({ MODE: 'fast' });
    expect(cli.runs[0].options.env).not.toHaveProperty('BASE_URL');
    expect(cli.runs[0].options.env).not.toHaveProperty('DEV');
    // A test starts `vp build` with the address of its server, or with a path.
    request();
    for (const address of ['http://localhost:4000', '/preview/']) {
      load({ ...ofVite, VITEST_WORKER_ID: '1', BASE_URL: address });
      expect(cli.runs.at(-1)?.options.env).toMatchObject({ BASE_URL: address });
      expect(cli.runs.at(-1)?.options.env).not.toHaveProperty('MODE');
    }
    // Another process, such as one of `vp dotenv exec`.
    load(ofVite);
    expect(cli.runs.at(-1)?.options.env).toMatchObject({ BASE_URL: '/', MODE: 'test', DEV: '1' });
  });

  it.each([
    ['of an older varlock', '{"config":{"STAGE":{"value":"test"}}}'],
    ['with another key', encryptEnvBlobSync('{"config":{}}', generateEncryptionKeyHex())],
  ])('leaves an inherited env %s as it is', (_, inherited) => {
    request();
    const env = {
      __VARLOCK_ENV: inherited,
      _VARLOCK_ENV_KEY: generateEncryptionKeyHex(),
      SHELL: 'zsh',
    };
    load(env);
    expect(cli.runs[0].options.env).toMatchObject(env);
  });

  it('gives varlock the directory of its keys, which a cached task hides', () => {
    request();
    cli.hidden = { XDG_CONFIG_HOME: '/hidden' };
    load();
    load({ XDG_CONFIG_HOME: '/own' });
    expect(cli.runs.map(({ options }) => options.env?.XDG_CONFIG_HOME)).toEqual([
      '/hidden',
      '/own',
    ]);
  });

  it('keeps the reason of a failure', () => {
    request();
    const invalid = new VarlockExecError('invalid', '{"config":{}}', 'the errors', 1);
    cli.results = [invalid, new Error('no varlock binary')];
    expect(() => load()).toThrow(invalid);
    // The integration prints only an error of its own class.
    expect(() => load()).toThrow(
      expect.objectContaining({ message: 'no varlock binary', exitCode: 1 }),
    );
  });

  it('has no text for the failure of a test project that can be left out', () => {
    request({ isProvisional: true });
    cli.results = [new VarlockExecError('invalid', '{"config":{}}', 'the errors', 1)];
    // The integration still takes the graph.
    const expected = { message: '', stdout: '{"config":{}}', stderr: '' };
    expect(() => load()).toThrow(expect.objectContaining(expected));
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { InlineConfig } from 'vite';
import { normalizePath } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseEnvGraph } from '../env-graph.ts';
import type { LoadedEnvGraph, VarlockLoadState } from '../integration.ts';
import {
  checkLoadedEnv,
  stopInvalidBuild,
  vpCommand,
  warnAboutSecondIntegration,
} from '../validation.ts';
import type { TestConfig } from './test-config.ts';
import { resolveTestConfig } from './test-config.ts';

let root: string;

beforeEach(() => {
  // The path is in most messages, so each test has its own warnings.
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-validation-')));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const resolveFor = async (
  command: 'build' | 'serve',
  mode: string,
  config: InlineConfig = {},
): Promise<TestConfig> => resolveTestConfig({ root, ...config }, { command, mode });

const SERVER: InlineConfig = { build: { ssr: 'server.js' } };

/** The graph of varlock for the files below `root`, with `environment` selected. */
function graphFor(
  environment: string | undefined,
  options: Partial<LoadedEnvGraph> = {},
): LoadedEnvGraph {
  const files =
    environment === undefined ? [] : [`.env.${environment}`, `.env.${environment}.local`];
  const known = ['.env.schema', '.env', ...files];
  const [found, absent] = [true, false].map((exists) =>
    known.filter((file) => fs.existsSync(path.join(root, file)) === exists),
  );
  return {
    basePath: root,
    sources: found.map((file) => ({ path: file, enabled: true })),
    absentSourcePaths: absent,
    config: {},
    ...options,
  };
}

const loaded = (graph: LoadedEnvGraph | undefined): VarlockLoadState => ({
  varlockLastError: undefined,
  varlockLoadedEnv: graph,
});

/** The warnings of a build with `mode` for `graph`. */
async function buildWarnings(
  mode: string,
  graph: LoadedEnvGraph | undefined,
  config: InlineConfig = {},
): Promise<Array<string>> {
  const { resolved, warnings } = await resolveFor('build', mode, config);
  checkLoadedEnv(loaded(graph), resolved, 'build');
  return warnings;
}

/** The warnings of a test project with `mode` for `graph`. */
async function testWarnings(mode: string, graph: LoadedEnvGraph): Promise<Array<string>> {
  const { resolved, warnings } = await resolveFor('serve', mode);
  checkLoadedEnv(loaded(graph), resolved, 'test');
  return warnings;
}

describe('an invalid env', () => {
  const invalid = loaded({ config: {}, errors: { configItems: { TOKEN: 'is required' } } });

  it('stops a build and a test run', async () => {
    const options = { outputHasSecrets: false, unloaded: undefined };
    expect(() => stopInvalidBuild(invalid, options)).toThrow('so nothing was built');
    expect(() => stopInvalidBuild(loaded({ config: {} }), options)).not.toThrow();
    const { resolved } = await resolveFor('serve', 'test');
    expect(() => checkLoadedEnv(invalid, resolved, 'test')).toThrow('so the tests did not run');
  });

  it('names a missing value that only the server needs', () => {
    const required = 'Value is required but is currently empty';
    const state = loaded({
      config: {
        VITE_ID: { isSensitive: false },
        DATABASE_URL: { isSensitive: true, value: 'nope' },
        TOKEN: { isSensitive: true },
      },
      errors: { configItems: { VITE_ID: required, DATABASE_URL: 'Invalid URL', TOKEN: required } },
    });
    const hint =
      'If a server gets the value of TOKEN when it starts, mark the item `@dynamic=boot`. The build then accepts a missing value, but no other item can use the item in its value.';
    const options = { outputHasSecrets: false, unloaded: undefined };
    expect(() => stopInvalidBuild(state, options)).toThrow(hint);
    // Such a server has no other source for the value.
    const embedded = { ...options, outputHasSecrets: true };
    expect(() => stopInvalidBuild(state, embedded)).not.toThrow(hint);
    expect(() => stopInvalidBuild(state, embedded)).toThrow('nothing was built');
  });

  it('can come from env files that varlock does not load', () => {
    const unloaded = 'varlock does not load env/.env.local.';
    const options = { outputHasSecrets: false, unloaded };
    expect(() => stopInvalidBuild(invalid, options)).toThrow(unloaded);
  });

  it('gives a warning in `vp preview`, and leaves `vp dev` to its error page', async () => {
    const { resolved, warnings } = await resolveFor('serve', 'production');
    checkLoadedEnv(invalid, resolved, 'dev');
    expect(warnings).toEqual([]);
    checkLoadedEnv(invalid, resolved, 'preview');
    expect(warnings).toEqual([
      'The env config failed validation. The preview serves the existing build output.',
    ]);
  });
});

describe('`dotenv.schema: true`', () => {
  it('fails when varlock loaded no file', async () => {
    const config: InlineConfig = { dotenv: { schema: true } };
    const disabled = graphFor(undefined, { sources: [{ path: '.env.schema', enabled: false }] });
    for (const graph of [undefined, graphFor(undefined), disabled]) {
      // On Windows, varlock has a path with backslashes, and Vite has one with slashes.
      const directory = graph?.basePath ?? normalizePath(root);
      await expect(buildWarnings('production', graph, config)).rejects.toThrow(
        `\`dotenv.schema\` is true, but varlock loaded no .env.schema or env file from ${directory}, so no value has validation.`,
      );
    }
    // An env file without a schema gives varlock values to check.
    fs.writeFileSync(path.join(root, '.env'), 'A=1\n');
    expect(await buildWarnings('production', graphFor(undefined), config)).toEqual([]);
  });
});

describe('the environment of a schema with `@currentEnv`', () => {
  beforeEach(() => {
    fs.writeFileSync(
      path.join(root, '.env.schema'),
      '# @currentEnv=$APP_ENV\n# ---\nAPP_ENV=development\n',
    );
  });

  it('gives a warning when the default mode has files that varlock does not load', async () => {
    expect(await buildWarnings('production', graphFor('development'))).toEqual([]);
    fs.writeFileSync(path.join(root, '.env.production'), 'A=2\n');
    expect(await buildWarnings('production', graphFor('production'))).toEqual([]);
    const chosen = graphFor('development', { overrideKeys: ['APP_ENV'] });
    expect(await buildWarnings('production', chosen)).toEqual([]);
    expect(await buildWarnings('production', graphFor('development'))).toEqual([
      'The Vite mode is "production", but varlock does not load .env.production, because `@currentEnv=$APP_ENV` selects "development". To select "production", run `APP_ENV=production vp build`.',
    ]);
  });

  it('gives a warning when the selected environment has files, and the mode has none', async () => {
    fs.writeFileSync(path.join(root, '.env.development'), 'A=2\n');
    expect(await buildWarnings('staging', graphFor('development'))).toEqual([
      expect.stringContaining('but varlock loads .env.development, because'),
    ]);
  });

  it('stops a build with a `--mode` whose files do not count', async () => {
    fs.writeFileSync(path.join(root, '.env.staging.local'), 'A=2\n');
    const graph = graphFor('development');
    await expect(buildWarnings('staging', graph)).rejects.toThrow(
      'does not load .env.staging.local, because `@currentEnv=$APP_ENV` selects "development". To select "staging", run `APP_ENV=staging vp build --mode staging`.',
    );
    const { resolved, warnings } = await resolveFor('serve', 'staging');
    checkLoadedEnv(loaded(graph), resolved, 'dev');
    expect(warnings).toEqual([expect.stringContaining('run `APP_ENV=staging vp dev --mode')]);
  });

  it('names no variable when a function selects the environment', async () => {
    const schema = '# @currentEnv=fallback($A, x)\n# ---\nA=\n';
    fs.writeFileSync(path.join(root, '.env.schema'), schema);
    fs.writeFileSync(path.join(root, '.env.production'), 'A=2\n');
    expect(await buildWarnings('production', graphFor(undefined))).toEqual([
      'The Vite mode is "production", but varlock does not load .env.production, because `@currentEnv` has no value.',
    ]);
  });
});

describe('a test project with another mode than the loaded env', () => {
  it('names the files that its tests do not get', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), 'A=1\n');
    expect(await testWarnings('staging', graphFor('test'))).toEqual([]);
    fs.writeFileSync(path.join(root, '.env.staging'), 'A=2\n');
    expect(await testWarnings('staging', graphFor('staging'))).toEqual([]);
    expect(await testWarnings('staging', graphFor('test'))).toEqual([
      'A project of this test run has the Vite mode "staging", but varlock does not load .env.staging. The projects of a run share one env, and its mode is "test". To test with the files of "staging", run the project alone: `vp test --project <name>`.',
    ]);
  });
});

describe('a server build', () => {
  it('names the values that a server does not get from the env files of the mode', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), 'A=1\n');
    const config = {
      VITE_URL: { value: 'https://a.example.com', isSensitive: false, isDynamic: false },
      PORT: { value: 2, isSensitive: false, isDynamic: true },
      TOKEN: { value: 'secret', isSensitive: true },
    };
    expect(await buildWarnings('production', graphFor('production', { config }), SERVER)).toEqual(
      [],
    );
    // The build writes a public value into the server code.
    fs.writeFileSync(path.join(root, '.env.production'), 'VITE_URL=https://a.example.com\n');
    const graph = graphFor('production', { config });
    expect(await buildWarnings('production', graph, SERVER)).toEqual([]);
    fs.writeFileSync(path.join(root, '.env.production'), 'TOKEN=secret\nPORT=2\n');
    expect(await buildWarnings('production', graph)).toEqual([]);
    const embedded: InlineConfig = { ...SERVER, dotenv: { ssrInjectMode: 'resolved-env' } };
    expect(await buildWarnings('production', graph, embedded)).toEqual([]);
    expect(await buildWarnings('production', graph, SERVER)).toEqual([
      '.env.production sets PORT, TOKEN, which server code reads at run time. A server loads that file only when it starts with `vp dotenv exec --env production`, or when .env.schema selects the environment with `@currentEnv`.',
    ]);
    // This server loads the schema itself.
    const loads: InlineConfig = { ...SERVER, dotenv: { ssrInjectMode: 'auto-load' } };
    expect(await buildWarnings('production', graph, loads)).toEqual([
      '.env.production sets PORT, TOKEN, which server code reads at run time. A server that starts with `node` does not load that file. To load it there, select the environment with `@currentEnv` in .env.schema.',
    ]);
  });

  it('gives a warning when a cached task stores the secrets of the bundle', async () => {
    const config: InlineConfig = { ...SERVER, dotenv: { ssrInjectMode: 'resolved-env' } };
    const secret = { config: { TOKEN: { value: 'secret', isSensitive: true } } };
    const graph = graphFor(undefined, secret);
    expect(await buildWarnings('production', graph, config)).toEqual([]);
    vi.stubEnv('VP_RUN_NODE_CLIENT_PATH', '/client');
    expect(await buildWarnings('production', graphFor(undefined), config)).toEqual([]);
    // The value of an item such as `$VERCEL` is a text, and varlock tests it for truth.
    for (const value of ['true', '"1"']) {
      const graph = parseEnvGraph(`{"config":{},"settings":{"encryptInjectedEnv":${value}}}`);
      const encrypted = graphFor(undefined, { ...graph, ...secret });
      expect(await buildWarnings('production', encrypted, config)).toEqual([]);
    }
    expect(await buildWarnings('production', graph, config)).toEqual([
      expect.stringContaining('the cache of `vp run` stores that output'),
    ]);
  });
});

describe('a value that a server gets when it starts', () => {
  const boot = { required: true };

  it('is `undefined` in client code', async () => {
    const config = {
      VITE_URL: { isDynamic: true, boot },
      VITE_ID: { isDynamic: true, boot },
      VITE_DEFAULT: { value: 'a', isDynamic: true, boot },
      VITE_OPTIONAL: { isDynamic: true, boot: { required: false } },
      VITE_SECRET: { isSensitive: true, boot },
      TOKEN: { isSensitive: true, boot },
    };
    const graph = graphFor(undefined, { config });
    expect(await buildWarnings('production', graph)).toEqual([
      'This build has no value for VITE_URL, VITE_ID (`@dynamic=boot`), so client code reads `undefined` from import.meta.env.VITE_URL, import.meta.env.VITE_ID.',
    ]);
    // The server code of the build reads the value from `ENV`.
    expect(await buildWarnings('staging', graph, SERVER)).toEqual([]);
    const { resolved, warnings } = await resolveFor('serve', 'development');
    checkLoadedEnv(loaded(graph), resolved, 'dev');
    expect(warnings).toEqual([]);
  });
});

describe('env files in an `envDir` that varlock does not load', () => {
  beforeEach(() => {
    fs.writeFileSync(path.join(root, '.env.schema'), 'A=1\n');
    fs.mkdirSync(path.join(root, 'env'));
  });

  const config: InlineConfig = { envDir: 'env' };

  it('have a warning', async () => {
    const graph = graphFor('production');
    expect(await buildWarnings('production', graph, config)).toEqual([]);
    fs.writeFileSync(path.join(root, 'env', '.env.production'), 'A=2\n');
    expect(await buildWarnings('staging', graph, config)).toEqual([]);
    expect(await buildWarnings('production', graph, config)).toEqual([
      'varlock does not load env/.env.production, because .env.schema is in another directory. Move .env.schema to the directory of that file, or add that directory to `varlock.loadPath` in package.json.',
    ]);
    expect(await buildWarnings('production', graph, { envDir: false })).toEqual([]);
  });

  it('have no warning when varlock looks in that directory too', async () => {
    fs.writeFileSync(path.join(root, 'env', '.env'), 'A=2\n');
    // `varlock.loadPath: ['./', './env/']`, or an `@import` of the directory.
    const loads = graphFor(undefined, { absentSourcePaths: ['env/.env.schema'] });
    expect(await buildWarnings('production', loads, config)).toEqual([]);
  });

  it('have no warning for a test project without its own schema', async () => {
    fs.writeFileSync(path.join(root, 'env', '.env'), 'A=2\n');
    const { resolved, warnings } = await resolveFor('serve', 'test', {
      root: path.join(root, 'env'),
    });
    checkLoadedEnv(loaded(graphFor('test')), resolved, 'test');
    expect(warnings).toEqual([]);
  });
});

describe('warnAboutSecondIntegration', () => {
  it('knows the integration by its plugins', async () => {
    const names = ['inject-varlock-config'];
    const { resolved, warnings } = await resolveFor('build', 'production');
    warnAboutSecondIntegration(resolved, names);
    expect(warnings).toEqual([]);
    const second = await resolveFor('build', 'production', { plugins: [{ name: names[0] }] });
    warnAboutSecondIntegration(second.resolved, names);
    expect(second.warnings).toEqual([expect.stringContaining('so it runs twice')]);
  });
});

describe('vpCommand', () => {
  it('names the command that resolves the config', async () => {
    const mode = 'production';
    const { resolved: app } = await resolveFor('serve', mode);
    const { resolved: tests } = await resolveFor('serve', mode, {
      plugins: [{ name: 'vitest:config' }],
    });
    expect([
      vpCommand(app, { command: 'build', mode }),
      vpCommand(app, { command: 'serve', mode, isPreview: true }),
      vpCommand(app, { command: 'serve', mode }),
      vpCommand(tests, { command: 'serve', mode }),
    ]).toEqual(['build', 'preview', 'dev', 'test']);
  });
});

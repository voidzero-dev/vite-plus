import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';

import { loadEnv } from 'vite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { removeCopiedVariables, unresolvedCopies, withoutCopies } from '../copied-env.ts';
import type { LoadedEnvGraph } from '../integration.ts';
import { recordAppliedGraph, requestLoad } from '../load-request.ts';
import { loadEnv as loadEnvOfVitePlus, recordTestEnv } from '../own-env.ts';
import { recordLoadedSchema, startEnvironment } from '../process-schema.ts';
import { createFakeVarlock, resetProcessState } from './fake-integration.ts';

const runner = vi.hoisted(() => ({ env: {} as Record<string, string> }));

vi.mock(import('@voidzero-dev/vite-task-client'), async (importOriginal) => ({
  ...(await importOriginal()),
  getEnv: (name) => runner.env[name],
}));

const FILES = {
  '.env': 'VP_HOST=api.test\nVP_TITLE=Acme\n',
  '.env.local': 'VP_KEY=exec("get-key")\nVP_TITLE=Local\n',
  '.env.production': 'VP_URL=https://$VP_HOST/v1\n',
};
const NAMES = ['VP_HOST', 'VP_TITLE', 'VP_KEY', 'VP_URL'];

let root: string;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-copied-')));
  recordAppliedGraph({ config: {} }, 'production');
  resetProcessState();
  runner.env = {};
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetProcessState();
  fs.rmSync(root, { recursive: true, force: true });
});

function write(files: Record<string, string>, directory = ''): void {
  fs.mkdirSync(path.join(root, directory), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, directory, name), text);
  }
}

/** Set variables, as `Object.assign(process.env, variables)` in vite.config.ts does. */
function set(variables: NodeJS.Dict<string>): void {
  startEnvironment();
  for (const name of NAMES) {
    if (variables[name] !== undefined) {
      vi.stubEnv(name, variables[name]);
    }
  }
}

/** The variables that varlock gets as those of the shell. */
function variablesLeft(mode = 'production'): NodeJS.Dict<string> {
  removeCopiedVariables(root, mode);
  return Object.fromEntries(
    NAMES.flatMap((name) => (name in process.env ? [[name, process.env[name]]] : [])),
  );
}

it('removes what `loadEnv` read', () => {
  write(FILES);
  const env = loadEnv('production', root, '');
  expect(env).toMatchObject({ VP_KEY: 'exec("get-key")', VP_URL: 'https://api.test/v1' });
  set(env);
  expect(variablesLeft()).toEqual({});
});

it('removes what a reader without the rules of Vite read', () => {
  write(FILES);
  // Such as the package `dotenv`, which reads one file and expands nothing.
  set({ ...parseEnv(FILES['.env.production']), ...parseEnv(FILES['.env']) });
  expect(process.env.VP_URL).toBe('https://$VP_HOST/v1');
  expect(variablesLeft()).toEqual({});
});

it('keeps a variable that the config sets itself', () => {
  write(FILES);
  set({ ...loadEnv('production', root, ''), VP_TITLE: '1.2.3' });
  expect(variablesLeft()).toEqual({ VP_TITLE: '1.2.3' });
});

it('keeps the values of the shell, but not a text that only varlock resolves', () => {
  write(FILES);
  vi.stubEnv('VP_TITLE', 'Local');
  vi.stubEnv('VP_URL', 'https://user:pa$$word@other.test');
  // For example from `node --env-file`.
  vi.stubEnv('VP_KEY', 'exec("get-key")');
  set(loadEnv('production', root, ''));
  expect(variablesLeft()).toEqual({
    VP_TITLE: 'Local',
    VP_URL: 'https://user:pa$$word@other.test',
  });
});

it('does not take the values of `varlock/auto-load` for copies', () => {
  write({ ...FILES, '.env.production': 'VP_HOST=live.test\n' });
  // varlock did not know the mode, and Vite+ has no graph of its own yet.
  const graph: LoadedEnvGraph = {
    config: { VP_HOST: { value: 'api.test' }, VP_TITLE: { value: 'Local' } },
  };
  vi.stubGlobal('__varlockLoadedEnv', graph);
  set({ VP_HOST: 'api.test', VP_TITLE: 'Local', VP_KEY: 'exec("get-key")' });
  expect(removeCopiedVariables(root, 'production')).toEqual([]);
  expect(process.env).toMatchObject({ VP_HOST: 'api.test', VP_TITLE: 'Local' });
  // The config copied it.
  expect(process.env).not.toHaveProperty('VP_KEY');
});

it('lets the file decide when a script changes a variable to its text', () => {
  write(FILES);
  // A script builds one brand after the other. The first one was `Globex`.
  const config = { VP_HOST: { value: 'api.test' }, VP_TITLE: { value: 'Globex' } };
  recordAppliedGraph({ config }, 'production');
  recordLoadedSchema(root, {
    integration: createFakeVarlock().integration,
    userEnv: () => ({ VP_TITLE: 'Globex' }),
    forgetEnv() {},
    directory: root,
  });
  set({ VP_HOST: 'api.test', VP_TITLE: 'Local' });
  expect(variablesLeft()).toEqual({ VP_HOST: 'api.test' });
});

it('names the copies that only varlock can resolve', () => {
  write({ ...FILES, '.env': `${FILES['.env']}VP_NONE=\n` });
  const variables = {
    VP_KEY: 'exec("get-key")',
    VP_URL: 'https://$VP_HOST/v1',
    // No env file has these texts.
    VP_TITLE: 'exec("title")',
    VP_EMPTY: '',
    VP_HOST: 'api.test',
    VP_GONE: undefined,
  };
  expect([...unresolvedCopies(variables, root, 'production')]).toEqual(['VP_KEY', 'VP_URL']);
  // varlock reads the empty text of a file as no value.
  expect([...unresolvedCopies({ VP_NONE: '' }, root, 'production')]).toEqual(['VP_NONE']);
});

it('gives a copy the value that varlock set before it', () => {
  write(FILES);
  const graph: LoadedEnvGraph = {
    config: { VP_HOST: { value: 'api.test' }, VP_TITLE: { value: 'Other' }, VP_KEY: {} },
  };
  recordAppliedGraph(graph, 'production');
  set(loadEnv('production', root, ''));
  // The next config can use the same env. Then varlock writes nothing.
  expect(variablesLeft()).toEqual({ VP_HOST: 'api.test', VP_TITLE: 'Other' });
});

it('takes no text that varlock wrote for a copy of a placeholder', () => {
  write({ '.env.production': 'VP_KEY=\n' });
  const settings = { injectUndefinedAsEmpty: true };
  recordAppliedGraph({ config: { VP_KEY: {} }, settings }, 'production');
  set({ VP_KEY: '' });
  expect(variablesLeft()).toEqual({ VP_KEY: '' });
});

it('keeps the `NODE_ENV` that Vite sets', () => {
  write({ '.env.production': 'NODE_ENV=production\n' });
  vi.stubEnv('NODE_ENV', undefined);
  startEnvironment();
  // `build()` in a script does this before the config runs.
  vi.stubEnv('NODE_ENV', 'production');
  removeCopiedVariables(root, 'production');
  expect(process.env.NODE_ENV).toBe('production');
});

it('names the copies of a file that another file overrides', () => {
  write({
    ...FILES,
    '.env.production': 'VP_URL=https://$VP_HOST/v1\nVP_HOST=live.test\nVP_KEY=key\n',
  });
  const copies = (variables: NodeJS.Dict<string>) => {
    set(variables);
    return removeCopiedVariables(root, 'production');
  };
  // The same result as from the files, so nothing to say.
  expect(copies(loadEnv('production', root, ''))).toEqual([]);
  expect(copies(parseEnv('VP_URL=https://$VP_HOST/v1\n'))).toEqual([]);
  expect(copies({ VP_TITLE: '1.2.3' })).toEqual([]);
  expect(copies({ ...parseEnv(FILES['.env']), VP_KEY: 'exec("get-key")' })).toEqual([
    { name: 'VP_HOST', file: path.join(root, '.env'), decides: path.join(root, '.env.production') },
    { name: 'VP_TITLE', file: path.join(root, '.env'), decides: path.join(root, '.env.local') },
    {
      name: 'VP_KEY',
      file: path.join(root, '.env.local'),
      decides: path.join(root, '.env.production'),
    },
  ]);
});

/** What varlock gets for `testEnv` in `test.env`. */
const own = (testEnv: NodeJS.ProcessEnv, shell: NodeJS.ProcessEnv = {}) =>
  withoutCopies(testEnv, root, 'production', shell);

/** The variables of the env files in `testEnv`, without those of the shell. */
const ofFiles = (testEnv: NodeJS.ProcessEnv) =>
  Object.fromEntries(Object.entries(testEnv).filter(([name]) => !(name in startEnvironment())));

it('takes the result of `loadEnv` out of `test.env`, but no other value', () => {
  write({ ...FILES, '.env.test': 'VP_LABEL=\n' });
  const env = loadEnv('production', root, '');
  expect(ofFiles(own({ ...env, VP_ZONE: 'UTC' }))).toEqual({ VP_ZONE: 'UTC' });
  expect(ofFiles(own({ ...env, VP_TITLE: 'Acme' }))).toEqual({ VP_TITLE: 'Acme' });
  write({ '.env.production': `${FILES['.env.production']}VP_LABEL=\n` });
  expect(ofFiles(own(loadEnv('production', root, '')))).toEqual({});
  // Without a mode, the result has only the variables of the first two files.
  write({ '.env': `${FILES['.env']}VP_ZONE=\n` });
  const withoutMode = loadEnv('', root, '');
  expect(ofFiles(withoutMode)).toMatchObject({ VP_ZONE: '' });
  expect(ofFiles(own({ ...withoutMode, VP_LABEL: '' }))).toEqual({ VP_LABEL: '' });
});

it('keeps each variable of `test.env` that has the text of an env file', () => {
  write({
    ...FILES,
    '.env.production': `${FILES['.env.production']}VP_LABEL=\nVP_TAGS=["a","b"]\n`,
  });
  const set = {
    // varlock reads this line of the file as no value, and gives the default.
    VP_LABEL: '',
    VP_TAGS: '["a","b"]',
    VP_HOST: 'api.test',
    VP_TITLE: 'Acme',
    VP_URL: 'https://api.test/v1',
  };
  // `undefined`: varlock reads the file, also when a global setup sets another value. It
  // resolves a reference with the other variables of `test.env`, and `.env.local` has
  // another title, so these two stay.
  const result = { ...set, VP_TAGS: undefined, VP_HOST: undefined };
  expect(own(set)).toStrictEqual(result);
  // The config can add variables to those of the shell.
  expect(ofFiles(own({ ...startEnvironment(), ...set }))).toStrictEqual(result);
});

it('leaves a text to the file that varlock loads for `@currentEnv`', () => {
  write({
    '.env.schema': '# @currentEnv=$APP_ENV\n# ---\nAPP_ENV=staging\nVP_FLAG=true\n',
    '.env.production': 'VP_FLAG=false\n',
    '.env.staging': 'VP_FLAG=off\n',
  });
  // Before the first load, no file is known.
  expect(own({ VP_FLAG: 'false' })).toStrictEqual({ VP_FLAG: 'false' });
  expect(own({ VP_FLAG: 'off' })).toStrictEqual({ VP_FLAG: 'off' });
  recordLoadedSchema(root, {
    integration: createFakeVarlock().integration,
    userEnv: () => ({}),
    forgetEnv() {},
    directory: root,
  });
  requestLoad({
    environment: 'production',
    varlockDirectory: root,
    allowsMissingBootValues: false,
    isProvisional: false,
    variables: {},
  });
  recordAppliedGraph(
    {
      config: {},
      basePath: root,
      sources: [{ path: '.env.schema' }, { path: '.env.staging' }],
      absentSourcePaths: ['.env.staging.local'],
    },
    'production',
  );
  expect(own({ VP_FLAG: 'false' })).toStrictEqual({ VP_FLAG: 'false' });
  expect(own({ VP_FLAG: 'off' })).toStrictEqual({ VP_FLAG: undefined });
});

it('takes a text out of `test.env` that only varlock can resolve', () => {
  write(FILES);
  expect(own({ VP_KEY: 'exec("get-key")', VP_URL: 'https://$VP_HOST/v1' })).toStrictEqual({});
  write({ '.env.production': 'VP_KEY=key\n' });
  expect(own({ VP_KEY: 'exec("get-key")' })).toStrictEqual({});
  write({ '.env.production': 'VP_URL=https://api.test/?key=$VP_KEY\n' });
  const { VP_URL } = loadEnv('production', root, '');
  expect(VP_URL).toContain('?key=exec(');
  expect(own({ VP_URL })).toStrictEqual({});
});

it('lets varlock read a text of `test.env` whose type it finds only in a file', () => {
  write({ '.env.production': 'VP_TAGS=[a, b]\nVP_LIMITS={cpu=1}\nVP_FLAG=false\n' });
  const texts = { VP_TAGS: '[a, b]', VP_LIMITS: '{cpu=1}', VP_FLAG: 'false' };
  // As in `{ ...loadEnv(mode, process.cwd()), VP_ZONE: 'UTC' }`.
  expect(own({ ...texts, VP_ZONE: 'UTC' }, { VP_FLAG: 'true' })).toStrictEqual({
    VP_TAGS: undefined,
    VP_LIMITS: undefined,
    VP_FLAG: undefined,
    VP_ZONE: 'UTC',
  });
});

it('takes a text out of `test.env` that lost a reference in `loadEnv`', () => {
  write({
    '.env': 'VP_TITLE=$VP_NAME\nVP_LOOP=$VP_LOOP2\nVP_LOOP2=$VP_LOOP\n',
    '.env.production':
      'VP_URL=https://$VP_HOST/v1\nVP_KEY=<$VP_TITLE>\nVP_ZONE=${VP_REGION:-eu}\nVP_LABEL=a$VP_SHELL\n',
  });
  vi.stubEnv('VP_SHELL', 'b');
  const { VP_URL, VP_KEY, VP_ZONE, VP_LABEL } = loadEnv('production', root, '');
  expect({ VP_URL, VP_KEY, VP_ZONE, VP_LABEL }).toEqual({
    VP_URL: 'https:///v1',
    VP_KEY: '<>',
    VP_ZONE: 'eu',
    VP_LABEL: 'ab',
  });
  // Only the schema has `VP_HOST`, `VP_NAME`, and `VP_REGION`.
  expect(own({ VP_URL, VP_KEY, VP_ZONE, VP_LABEL })).toStrictEqual({ VP_LABEL });
  // For varlock, an empty line is no value, so the schema decides about these too.
  write({ '.env': 'VP_TITLE=$VP_NAME\nVP_NAME=\nVP_HOST=\nVP_REGION=\n' });
  expect(own({ VP_URL, VP_KEY, VP_ZONE, VP_LABEL })).toStrictEqual({ VP_LABEL });
});

it('keeps an empty text of `test.env` also when a file has a reference', () => {
  write({ '.env.production': 'VP_KEY=$VP_SECRET\n' });
  expect(loadEnv('production', root, 'VP_').VP_KEY).toBe('');
  expect(own({ VP_KEY: '' })).toStrictEqual({ VP_KEY: '' });
});

it('takes a text out of `test.env` with a reference that a cached task hides', () => {
  write({ '.env.production': 'VP_HOST=file.test\nVP_URL=https://$VP_HOST/v1\n' });
  const { VP_URL } = loadEnv('production', root, '');
  expect(own({ VP_URL })).toStrictEqual({ VP_URL: 'https://file.test/v1' });
  runner.env = { VP_HOST: 'live.test' };
  expect(own({ VP_URL })).toStrictEqual({});
});

it('takes the result of the `loadEnv` of Vite+ out of `test.env`, also with a prefix', () => {
  write({ ...FILES, '.env.production': `${FILES['.env.production']}VP_LABEL=\nAPP_ID=\n` });
  const set = { VP_LABEL: '', APP_ID: '' };
  expect(own(set)).toStrictEqual(set);
  const env = loadEnvOfVitePlus('production', root, 'VP_');
  // The config can use a result for something else, such as `define`.
  recordTestEnv({ ...env });
  expect(ofFiles(own({ ...env, VP_KEY: 'key' }))).toMatchObject({ VP_LABEL: '', VP_KEY: 'key' });
  recordTestEnv(env);
  expect(ofFiles(own(env))).toStrictEqual({});
  // A project can add variables to those of the root config, and change some.
  const changed = { APP_ID: '', VP_TITLE: 'Acme' };
  expect(ofFiles(own({ ...env, ...changed }))).toStrictEqual(changed);
  // Without the other variables, it is no result.
  expect(own(set)).toStrictEqual(set);
  // The config can set a variable of the process after it called `loadEnv`.
  expect(ofFiles(own(env, { VP_HOST: 'live.test' }))).toStrictEqual({ VP_HOST: undefined });
});

it('lets each variable of `test.env` win over the shell, also a copy', () => {
  write(FILES);
  const host = { VP_HOST: 'api.test' };
  // varlock reads the file or calls the function, and does not get the variable of the shell.
  expect(own(host, { VP_HOST: 'live.test' })).toStrictEqual({ VP_HOST: undefined });
  const key = { VP_KEY: 'exec("get-key")' };
  expect(own(key, { VP_KEY: 'live' })).toStrictEqual({ VP_KEY: undefined });
  expect(own({ VP_KEY: undefined }, { VP_KEY: 'live' })).toStrictEqual({ VP_KEY: undefined });
  // A cached task does not have the variables of the shell.
  runner.env = { VP_HOST: 'live.test' };
  expect(own(host)).toStrictEqual({ VP_HOST: undefined });
  // `loadEnv` gives the text of the file there, and the one of the shell elsewhere.
  expect(own(loadEnv('production', root, ''))).not.toHaveProperty('VP_HOST');
});

interface Layout {
  /** The header of `.env.schema`. */
  header?: string;
  loadPath?: string;
}

it.each<[string, Layout, NodeJS.Dict<string>]>([
  ['a directory that the schema imports', { header: '# @import(./env/)' }, {}],
  ['`varlock.loadPath`', { loadPath: './env/' }, {}],
  [
    'no import that leaves items out',
    { header: '# @import(./env/, pick=[VP_HOST])' },
    parseEnv(FILES['.env']),
  ],
  ['no other directory', {}, parseEnv(FILES['.env'])],
])('looks in the env files of %s', (_, { header, loadPath }, left) => {
  write(FILES, 'env');
  write({
    '.env.schema': `${header ?? ''}\n# ---\n`,
    'package.json': JSON.stringify({ varlock: { loadPath } }),
  });
  set(parseEnv(FILES['.env']));
  expect(variablesLeft()).toEqual(left);
});

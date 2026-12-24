import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';

import { loadEnv } from 'vite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { removeCopiedVariables, unresolvedCopies, withoutCopies } from '../copied-env.ts';
import type { LoadedEnvGraph } from '../integration.ts';
import { recordAppliedGraph } from '../load-request.ts';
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
  recordAppliedGraph({ config: {} });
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
  recordAppliedGraph({ config: { VP_HOST: { value: 'api.test' }, VP_TITLE: { value: 'Globex' } } });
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
  // The text turns something off that has a value in a file.
  write({ '.env.local': 'VP_NONE=value\n' });
  expect([...unresolvedCopies({ VP_NONE: '' }, root, 'production')]).toEqual([]);
  // The file can be the one of a workspace root.
  write({ '.env.schema': '# @import(./shared/)\n# ---\n', '.env.local': 'VP_NONE=\n' });
  write({ '.env': 'VP_NONE=\n', '.env.local': 'VP_NONE=value\n' }, 'shared');
  expect([...unresolvedCopies({ VP_NONE: '' }, root, 'production')]).toEqual([]);
  write({ '.env.local': 'VP_NONE=\n' }, 'shared');
  expect([...unresolvedCopies({ VP_NONE: '' }, root, 'production')]).toEqual(['VP_NONE']);
});

it('gives a copy the value that varlock set before it', () => {
  write(FILES);
  const graph: LoadedEnvGraph = {
    config: { VP_HOST: { value: 'api.test' }, VP_TITLE: { value: 'Other' }, VP_KEY: {} },
  };
  recordAppliedGraph(graph);
  set(loadEnv('production', root, ''));
  // The next config can use the same env. Then varlock writes nothing.
  expect(variablesLeft()).toEqual({ VP_HOST: 'api.test', VP_TITLE: 'Other' });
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

it('takes the copies out of `test.env`, but no value that changes what the tests get', () => {
  write(FILES);
  const env = loadEnv('production', root, '');
  const loaded = Object.fromEntries(NAMES.map((name) => [name, env[name]]));
  expect(own({ ...loaded, TZ: 'UTC' })).toEqual({ TZ: 'UTC' });
  const parsed = { ...parseEnv(FILES['.env.local']), ...parseEnv(FILES['.env.production']) };
  expect(own(parsed)).toEqual({});
  // `.env.local` has another title.
  expect(own(parseEnv(FILES['.env']))).toEqual({ VP_TITLE: 'Acme' });
  write({ '.env.production': 'VP_KEY=key\n' });
  expect(own({ VP_KEY: 'exec("get-key")' })).toEqual({});
});

it('lets each variable of `test.env` win over the shell, also a copy', () => {
  write(FILES);
  const host = { VP_HOST: 'api.test' };
  expect(own(host, { VP_HOST: 'live.test' })).toStrictEqual(host);
  expect(own(host, host)).toStrictEqual({});
  // varlock calls the function, and does not get the variable of the shell.
  const key = { VP_KEY: 'exec("get-key")' };
  expect(own(key, { VP_KEY: 'live' })).toStrictEqual({ VP_KEY: undefined });
  expect(own({ VP_KEY: undefined }, { VP_KEY: 'live' })).toStrictEqual({ VP_KEY: undefined });
  // A cached task does not have the variables of the shell.
  runner.env = { VP_HOST: 'live.test' };
  expect(own(host)).toStrictEqual(host);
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

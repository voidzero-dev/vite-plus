import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';

import { loadEnv } from 'vite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { removeCopiedVariables } from '../copied-env.ts';
import type { LoadedEnvGraph } from '../integration.ts';
import { recordAppliedGraph } from '../load-request.ts';
import { startEnvironment } from '../process-schema.ts';
import { resetProcessState } from './fake-integration.ts';

const FILES = {
  '.env': 'VP_HOST=api.test\nVP_TITLE=Acme\n',
  '.env.local': 'VP_KEY=exec("get-key")\nVP_TITLE=Local\n',
  '.env.production': 'VP_URL=https://$VP_HOST/v1\n',
};
const NAMES = ['VP_HOST', 'VP_TITLE', 'VP_KEY', 'VP_URL'];

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-copied-'));
  recordAppliedGraph({ config: {} });
  resetProcessState();
});

afterEach(() => {
  vi.unstubAllEnvs();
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

it('keeps the values that varlock set', () => {
  write(FILES);
  const graph: LoadedEnvGraph = {
    config: { VP_HOST: { value: 'api.test' }, VP_TITLE: { value: 'Other' }, VP_KEY: {} },
  };
  recordAppliedGraph(graph);
  set(loadEnv('production', root, ''));
  expect(variablesLeft()).toEqual({ VP_HOST: 'api.test' });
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

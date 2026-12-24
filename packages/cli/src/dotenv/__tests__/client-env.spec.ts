import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { InlineConfig, ResolvedConfig } from 'vite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ClientEnvOptions, RemovedKeys } from '../client-env.ts';
import {
  checkHtml,
  filterClientEnv,
  replaceHtmlKeys,
  warnAboutRemovedKeys,
} from '../client-env.ts';
import type { LoadedEnvItem, VarlockLoadState } from '../integration.ts';
import { resolveTestConfig } from './test-config.ts';

let root: string;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-client-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

interface FilterOptions extends Partial<ClientEnvOptions> {
  config?: InlineConfig;
  command?: 'build' | 'serve';
  /** The schema. The default one declares each item of the graph. */
  schema?: string;
  /** The files that varlock loaded, without the schema. */
  sources?: Array<string>;
  /** The output of varlock, when the load failed. */
  error?: string;
}

interface Filtered {
  /** `import.meta.env` without the keys of Vite. */
  env: Partial<ResolvedConfig['env']>;
  warnings: Array<string>;
  removed: Array<RemovedKeys>;
}

/** Filter `import.meta.env` with the keys of `env` for a graph with `items`. */
async function filter(
  env: Record<string, string>,
  items: Record<string, LoadedEnvItem>,
  { config, command = 'build', schema, sources = [], error, ...options }: FilterOptions = {},
): Promise<Filtered> {
  const text =
    schema ??
    Object.keys(items)
      .map((key) => `${key}=\n`)
      .join('');
  fs.writeFileSync(path.join(root, '.env.schema'), text);
  const inline = { root, ...config };
  const { resolved, warnings } = await resolveTestConfig(inline, { command, mode: 'production' });
  const { BASE_URL, MODE, DEV, PROD } = resolved.env;
  Object.assign(resolved.env, env);
  const varlockLoadedEnv = {
    basePath: root,
    config: items,
    sources: ['.env.schema', ...sources].map((file) => ({ path: file })),
  };
  const state: VarlockLoadState = { varlockLastError: error, varlockLoadedEnv };
  const defaults = {
    isInEnvironment: () => false,
    isParentSecret: () => false,
    keepsUndeclared: false,
  };
  const removed = filterClientEnv(resolved, state, { ...defaults, ...options });
  warnAboutRemovedKeys(resolved, state, removed);
  const viteEnv = { BASE_URL, MODE, DEV, PROD };
  expect(resolved.env).toMatchObject(viteEnv);
  const entries = Object.entries(resolved.env).filter(([key]) => !(key in viteEnv));
  return { env: Object.fromEntries(entries), warnings, removed };
}

const SENSITIVE: LoadedEnvItem = { value: 'sk_live', isSensitive: true };

describe('filterClientEnv', () => {
  it('sets the public values of the graph, and removes the sensitive ones', async () => {
    const { env, warnings } = await filter(
      { VITE_SECRET: 'sk_live', VITE_API_URL: 'https://old' },
      {
        VITE_SECRET: SENSITIVE,
        VITE_API_URL: { value: 'https://api' },
        VITE_PORT: { value: 3000 },
        VITE_LIST: { value: ['a'], envStr: 'a,b' },
        SESSION_SECRET: SENSITIVE,
      },
    );
    expect(env).toEqual({ VITE_API_URL: 'https://api', VITE_PORT: '3000', VITE_LIST: 'a,b' });
    expect(warnings).toEqual([
      "Removed VITE_SECRET from import.meta.env, because varlock treats VITE_SECRET as sensitive. Mark an item whose value is not a secret `@public` in .env.schema, or set `@defaultSensitive=inferFromPrefix('VITE_')` in its header. Read a secret in server code only, through `ENV` from varlock/env.",
    ]);
  });

  it('says why a key with the public prefix is sensitive', async () => {
    fs.writeFileSync(path.join(root, '.env.local'), 'VITE_NEW=1\nVITE_KEY=sk_live\n');
    const { warnings } = await filter(
      { VITE_NEW: '1', VITE_KEY: 'sk_live' },
      { VITE_NEW: { value: 1, isSensitive: true }, VITE_KEY: SENSITIVE },
      {
        schema: "# @defaultSensitive=inferFromPrefix('VITE_')\n# ---\n\n# @sensitive\nVITE_KEY=\n",
        sources: ['.env.local'],
      },
    );
    expect(warnings).toEqual([
      'Removed VITE_NEW from import.meta.env, because .env.schema does not declare VITE_NEW, and varlock treats an undeclared variable as sensitive. Declare such a variable in .env.schema, with `@public` when its value is not a secret.',
      'Removed VITE_KEY from import.meta.env, because varlock treats VITE_KEY as sensitive. Mark an item whose value is not a secret `@public` in .env.schema. Read a secret in server code only, through `ENV` from varlock/env.',
    ]);
  });

  it("keeps Vite's own keys, and follows `envPrefix`", async () => {
    const { env, warnings } = await filter(
      { VITE_TOKEN: 'v', APP_TOKEN: 'a' },
      { MODE: SENSITIVE, PROD: SENSITIVE, APP_TOKEN: SENSITIVE },
      { config: { envPrefix: ['APP_', 'BASE_', 'MODE'] } },
    );
    expect(env).toEqual({ VITE_TOKEN: 'v' });
    expect(warnings).toEqual([expect.stringContaining("inferFromPrefix('APP_')")]);
  });

  it('removes a value of an env file that varlock does not load', async () => {
    // Vite reads these files for `import.meta.env`.
    fs.writeFileSync(path.join(root, '.env.local'), 'OTHER=x\n');
    fs.writeFileSync(path.join(root, '.env.production'), 'VITE_SITE=x\nVITE_MODE_ONLY=m\n');
    const { env, warnings } = await filter({}, { VITE_SITE: {} });
    expect(env).toEqual({});
    expect(warnings).toEqual([
      'Removed VITE_MODE_ONLY, VITE_SITE from import.meta.env, because varlock does not load .env.production, which sets VITE_MODE_ONLY, VITE_SITE. Set the value in a file that varlock loads, so that varlock validates it and `ENV` has it too.',
    ]);
  });

  it('names a file in `envDir` with its path', async () => {
    fs.mkdirSync(path.join(root, 'env'));
    fs.writeFileSync(path.join(root, 'env', '.env'), 'VITE_SITE=x\n');
    const { warnings } = await filter({}, {}, { config: { envDir: 'env' } });
    expect(warnings).toEqual([
      expect.stringContaining('because varlock does not load env/.env, which sets VITE_SITE.'),
    ]);
  });

  it('removes a value that varlock does not give, such as the one of an `@internal` item', async () => {
    fs.writeFileSync(path.join(root, '.env'), 'VITE_INTERNAL=x\n');
    const { env, warnings } = await filter({}, {}, { sources: ['.env'] });
    expect(env).toEqual({});
    expect(warnings).toEqual([
      'Removed VITE_INTERNAL from import.meta.env, because varlock has no value for VITE_INTERNAL. Check the item in .env.schema.',
    ]);
  });

  it('keeps an empty value that varlock does not have either', async () => {
    fs.writeFileSync(path.join(root, '.env'), 'VITE_OPTIONAL=\nVITE_SECRET=\n');
    const items = { VITE_OPTIONAL: {}, VITE_SECRET: { isSensitive: true } };
    const { env, warnings } = await filter({}, items, { sources: ['.env'] });
    expect({ env, warnings }).toEqual({
      env: { VITE_OPTIONAL: '', VITE_SECRET: '' },
      warnings: [],
    });
  });

  it('keeps a key that the shell or the config file set', async () => {
    const { env } = await filter(
      { VITE_SHELL: 's', VITE_SECRET: 'sk_live' },
      { VITE_SECRET: SENSITIVE },
      { isInEnvironment: () => true },
    );
    expect(env).toEqual({ VITE_SHELL: 's' });
  });

  it('removes a value of another schema without a warning', async () => {
    // A test project resolved its config while the process had that schema.
    const { env, warnings } = await filter({ VITE_OTHER: 'x' }, {});
    expect({ env, warnings }).toEqual({ env: {}, warnings: [] });
  });

  it('keeps the undeclared keys of a test project without a schema', async () => {
    const values = { VITE_OWN: 'own', VITE_SITE: 'x' };
    const { env } = await filter(values, { VITE_SITE: {} }, { keepsUndeclared: true });
    expect(env).toEqual({ VITE_OWN: 'own' });
  });

  it('never keeps the variables of varlock, which have the whole graph', async () => {
    const { env, warnings, removed } = await filter(
      { __VARLOCK_ENV: '{}' },
      {},
      { config: { envPrefix: '__VARLOCK' }, isInEnvironment: () => true, keepsUndeclared: true },
    );
    expect({ env, warnings, removed }).toEqual({ env: {}, warnings: [], removed: [] });
  });

  it('says nothing about a key that the config defines', async () => {
    const define = { 'import.meta.env.VITE_TOKEN': '"public"' };
    const items = { VITE_TOKEN: SENSITIVE };
    const { env, warnings } = await filter({ VITE_TOKEN: 'sk' }, items, { config: { define } });
    expect({ env, warnings }).toEqual({ env: {}, warnings: [] });
  });

  it('has no warning when varlock reported errors', async () => {
    const items = { VITE_KEY: SENSITIVE };
    const { env, warnings } = await filter({ VITE_KEY: 'sk' }, items, { error: 'invalid' });
    expect({ env, warnings }).toEqual({ env: {}, warnings: [] });
  });

  it('tells a test run what `vp build` does', async () => {
    const { warnings } = await filter(
      { VITE_KEY: 'sk' },
      { VITE_KEY: SENSITIVE },
      { config: { plugins: [{ name: 'vitest:config' }] }, command: 'serve' },
    );
    expect(warnings).toEqual([
      expect.stringMatching(
        /^`vp build` removes VITE_KEY .* Tests that run in Node\.js still read/,
      ),
    ]);
  });
});

describe('checkHtml', () => {
  it('fails for a page that reads a removed key', async () => {
    const { removed } = await filter(
      { VITE_PAGE_SECRET: 'sk', VITE_OK: 'x' },
      { VITE_PAGE_SECRET: SENSITIVE, VITE_OK: { value: 'x' } },
    );
    expect(() => checkHtml('<p>%VITE_OK% %MODE%</p>', '/index.html', removed)).not.toThrow();
    expect(() => checkHtml('<p>%VITE_PAGE_SECRET%</p>', '/index.html', removed)).toThrow(
      '/index.html has %VITE_PAGE_SECRET%, but varlock treats VITE_PAGE_SECRET as sensitive.',
    );
  });
});

describe('replaceHtmlKeys', () => {
  it('writes the values of the client env into a page', () => {
    const env = { MODE: 'staging', PROD: true, VITE_TITLE: 'a $& b', VITE_EMPTY: '' };
    const define = { 'import.meta.env.MODE': '"defined"' };
    const page = '<p>%VITE_TITLE%|%VITE_EMPTY%|%PROD%|%MODE%|%VITE_OTHER%|%ENV.KEY%|100%</p>';
    expect(replaceHtmlKeys(page, { env, define })).toBe(
      // Vite replaces the rest, and warns about a key that it does not know.
      '<p>a $& b||true|%MODE%|%VITE_OTHER%|%ENV.KEY%|100%</p>',
    );
    expect(replaceHtmlKeys('%MODE%', { env })).toBe('staging');
  });
});

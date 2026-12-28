import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { changedItems } from '../changed-values.ts';
import type { LoadedEnvGraph } from '../integration.ts';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-changed-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), text);
  }
}

/**
 * A graph with public items that have `values`. `files` are those that varlock loaded, the one
 * with the highest precedence first.
 */
function graph(
  values: Record<string, string | undefined>,
  files: ReadonlyArray<string> = [],
): LoadedEnvGraph {
  const items = Object.entries(values).map(([key, value]) => [key, { value, isSensitive: false }]);
  return {
    config: Object.fromEntries(items),
    basePath: dir,
    sources: [{ enabled: true }, ...files.map((file) => ({ path: file, enabled: true }))],
  };
}

/** The keys of the changed items. */
async function changedKeys(loaded: LoadedEnvGraph, mode?: string): Promise<Array<string>> {
  return (await changedItems(dir, loaded, mode)).map(({ key }) => key);
}

describe('changedItems', () => {
  it('finds the items for which Vite reads another text', async () => {
    write({
      '.env': `VITE_HOST=api.shop.test
VITE_URL='https://\${VITE_HOST}/v1'
VITE_EMPTY=
VITE_SAME="a b" # note
`,
    });
    const loaded = graph({
      VITE_HOST: 'api.shop.test',
      // varlock keeps the text in single quotes.
      VITE_URL: 'https://${VITE_HOST}/v1',
      // The default in the schema.
      VITE_EMPTY: 'default',
      VITE_SAME: 'a b',
      VITE_NOT_IN_A_FILE: 'default',
    });
    expect(await changedKeys(loaded)).toEqual(['VITE_URL', 'VITE_EMPTY']);
  });

  it('finds no other file when varlock reads the text of the same one in another way', async () => {
    write({
      '.env.schema': 'VITE_EMPTY=default\n',
      '.env': "API_HOST=a\nVITE_URL='https://$API_HOST/v1'\nVITE_EMPTY=\n",
      '.env.other': "VITE_URL='https://$API_HOST/v1'\n",
    });
    const values = { API_HOST: 'a', VITE_URL: 'https://$API_HOST/v1', VITE_EMPTY: 'default' };
    const expected = [
      { key: 'VITE_URL', source: undefined },
      { key: 'VITE_EMPTY', source: undefined },
    ];
    expect(await changedItems(dir, graph(values, ['.env', '.env.schema']))).toEqual(expected);
    // Another file with the same text is not the reason.
    const files = ['.env.other', '.env', '.env.schema'];
    expect(await changedItems(dir, graph(values, files))).toEqual(expected);
  });

  it('finds the file that only varlock loads', async () => {
    write({
      '.env.schema': 'VITE_A=0\nVITE_B=0\n',
      '.env': 'VITE_A=1\nVITE_B=\nVITE_C=1\n',
      '.env.dev': 'VITE_A=2\nVITE_B=2\nVITE_C=\n',
    });
    const loaded = graph({ VITE_A: '2', VITE_B: '2', VITE_C: '1' }, [
      '.env.dev',
      '.env',
      '.env.schema',
    ]);
    expect(await changedItems(dir, loaded)).toEqual([
      { key: 'VITE_A', source: { key: 'VITE_A', taken: '.env.dev' } },
      { key: 'VITE_B', source: { key: 'VITE_B', taken: '.env.dev' } },
    ]);
    expect(await changedItems(dir, loaded, 'dev')).toEqual([
      // Vite takes the empty text of `.env.dev`, and varlock does not.
      { key: 'VITE_C', source: undefined },
    ]);
  });

  it('finds the file that only Vite loads', async () => {
    write({
      '.env.schema': 'VITE_A=0\nVITE_B=0\nVITE_C=0\n',
      '.env': 'VITE_A=1\nVITE_B=1\n',
      '.env.dev': 'VITE_A=2\n',
      '.env.production': 'VITE_A=3\nVITE_B=3\nVITE_C=3\n',
    });
    const loaded = graph({ VITE_A: '2', VITE_B: '1', VITE_C: '0' }, [
      '.env.dev',
      '.env',
      '.env.schema',
    ]);
    expect(await changedItems(dir, loaded, 'production')).toEqual([
      { key: 'VITE_A', source: { key: 'VITE_A', taken: '.env.dev', left: '.env.production' } },
      { key: 'VITE_B', source: { key: 'VITE_B', left: '.env.production' } },
      { key: 'VITE_C', source: { key: 'VITE_C', taken: '.env.schema', left: '.env.production' } },
    ]);
  });

  it('finds the file of a variable that the value refers to', async () => {
    vi.stubEnv('VP_TEST_CHANGED_SHELL', 'shell');
    write({
      '.env': `API_HOST=a
VITE_URL=https://$API_BASE/v1
API_BASE=\${API_HOST}
VITE_SHELL="$VP_TEST_CHANGED_SHELL "
`,
      '.env.dev': 'API_HOST=b\nVP_TEST_CHANGED_SHELL=file\n',
    });
    const loaded = graph({ API_HOST: 'b▒▒▒', VITE_URL: 'https://b/v1', VITE_SHELL: 'shell' }, [
      '.env.dev',
      '.env',
    ]);
    loaded.config.API_HOST.isSensitive = true;
    expect(await changedItems(dir, loaded)).toEqual([
      { key: 'VITE_URL', source: { key: 'API_HOST', taken: '.env.dev' } },
      { key: 'VITE_SHELL', source: undefined },
    ]);
  });

  it('takes the file that has the value of varlock', async () => {
    write({
      '.env': 'VITE_A=1\nVITE_B=1\n',
      // `.env.local` can import only some of the items.
      '.env.shared': 'VITE_A=2\n',
      '.env.dev': 'VITE_A=3\nVITE_B=1.50\n',
    });
    const loaded = graph({ VITE_A: '3', VITE_B: '1.5' }, ['.env.shared', '.env.dev', '.env']);
    expect(await changedItems(dir, loaded)).toEqual([
      { key: 'VITE_A', source: { key: 'VITE_A', taken: '.env.dev' } },
      // No text is the same, because varlock converts a number.
      { key: 'VITE_B', source: { key: 'VITE_B', taken: '.env.dev' } },
    ]);
  });

  it('takes a file whose text has a reference, which is not the value', async () => {
    write({
      '.env': 'API_PORT=3000\nVITE_API=http://localhost:3000\nVITE_URL=https://$API_HOST/v1\n',
      '.env.local': 'VITE_API=https://staging.test\n',
      '.env.dev': 'VITE_API=http://localhost:$API_PORT\n',
      // `.env.local` imports only `API_HOST`.
      '.env.shared': 'API_HOST=b.test\nVITE_URL=https://shared.test\n',
    });
    const values = { VITE_API: 'http://localhost:3000', VITE_URL: 'https://b.test/v1' };
    const files = ['.env.dev', '.env.local', '.env.shared', '.env'];
    expect(await changedItems(dir, graph(values, files))).toEqual([
      { key: 'VITE_API', source: { key: 'VITE_API', taken: '.env.dev' } },
      { key: 'VITE_URL', source: { key: 'API_HOST', taken: '.env.shared' } },
    ]);
  });

  it('takes the first file for a secret, whose value varlock masks', async () => {
    write({
      '.env': 'API_KEY=$API_BASE\nVITE_URL=https://a.test/$API_KEY\n',
      '.env.dev': 'API_KEY=hunter2\n',
    });
    const loaded = graph({ API_KEY: 'hu▒▒▒▒▒', VITE_URL: 'https://a.test/hunter2' }, [
      '.env.dev',
      '.env',
    ]);
    loaded.config.API_KEY.isSensitive = true;
    expect(await changedItems(dir, loaded)).toEqual([
      { key: 'VITE_URL', source: { key: 'API_KEY', taken: '.env.dev' } },
    ]);
  });

  it('reads the env files of the mode', async () => {
    write({ '.env': 'VITE_A=1\nVITE_B=1\n', '.env.staging': 'VITE_A=\nVITE_B=2\n' });
    const loaded = graph({ VITE_A: '1', VITE_B: '2' });
    expect(await changedKeys(loaded, 'staging')).toEqual(['VITE_A']);
    expect(await changedKeys(graph({ VITE_A: '1', VITE_B: '1' }))).toEqual([]);
  });

  it('leaves out secrets, which varlock masks, and items with an error', async () => {
    write({ '.env': 'API_KEY=hunter2\nVITE_A=pa$word\n' });
    const loaded: LoadedEnvGraph = {
      config: { API_KEY: { value: 'hu▒▒▒▒▒', isSensitive: true }, VITE_A: { isSensitive: false } },
      errors: { configItems: { VITE_A: 'ref(): invalid dependency: word' } },
    };
    expect(await changedKeys(loaded)).toEqual([]);
  });

  it('compares nothing when a value refers to itself, because Vite never ends then', async () => {
    write({
      '.env': 'VITE_API_URL=http://localhost:3000\n',
      '.env.production': 'API_HOST=${API_HOST}\nVITE_API_URL=https://${API_HOST}/v1\n',
      // For varlock, these are texts, so it has no error.
      '.env.staging': "VITE_API_URL='https://$A/v1'\nA='$B/a'\nB='${A:-b}'\n",
      // Vite takes the backslash away, and then expands the text again.
      '.env.escaped': 'A=\\$A\nVITE_API_URL=https://${A}/v1\n',
    });
    const loaded = graph({ VITE_API_URL: 'https:///v1' });
    expect(await changedKeys(loaded, 'production')).toEqual([]);
    expect(await changedKeys(loaded, 'staging')).toEqual([]);
    expect(await changedKeys(loaded, 'escaped')).toEqual([]);
    expect(await changedKeys(loaded, 'development')).toEqual(['VITE_API_URL']);
  });

  it('takes the variables of the shell as both do, and changes none', async () => {
    vi.stubEnv('VITE_CHANGED_ITEMS', 'shell');
    vi.stubEnv('BROWSER', undefined);
    write({ '.env': 'VITE_CHANGED_ITEMS=file\nBROWSER=firefox\n' });
    expect(await changedKeys(graph({ VITE_CHANGED_ITEMS: 'shell' }))).toEqual([]);
    // `loadEnv` of Vite sets it.
    expect(process.env.BROWSER).toBeUndefined();
  });
});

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

/** A graph with public items that have `values`. */
function graph(values: Record<string, string | undefined>): LoadedEnvGraph {
  const items = Object.entries(values).map(([key, value]) => [key, { value, isSensitive: false }]);
  return { config: Object.fromEntries(items) };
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
    expect(await changedItems(dir, loaded)).toEqual(['VITE_URL', 'VITE_EMPTY']);
  });

  it('reads the env files of the mode', async () => {
    write({ '.env': 'VITE_A=1\nVITE_B=1\n', '.env.staging': 'VITE_A=\nVITE_B=2\n' });
    const loaded = graph({ VITE_A: '1', VITE_B: '2' });
    expect(await changedItems(dir, loaded, 'staging')).toEqual(['VITE_A']);
    expect(await changedItems(dir, graph({ VITE_A: '1', VITE_B: '1' }))).toEqual([]);
  });

  it('leaves out secrets, which varlock masks, and items with an error', async () => {
    write({ '.env': 'API_KEY=hunter2\nVITE_A=pa$word\n' });
    const loaded: LoadedEnvGraph = {
      config: { API_KEY: { value: 'hu▒▒▒▒▒', isSensitive: true }, VITE_A: { isSensitive: false } },
      errors: { configItems: { VITE_A: 'ref(): invalid dependency: word' } },
    };
    expect(await changedItems(dir, loaded)).toEqual([]);
  });

  it('compares nothing when a value refers to itself, because Vite never ends then', async () => {
    write({
      '.env': 'VITE_API_URL=http://localhost:3000\n',
      '.env.production': 'HOST=${HOST}\nVITE_API_URL=https://${HOST}/v1\n',
      // For varlock, these are texts, so it has no error.
      '.env.staging': "VITE_API_URL='https://$A/v1'\nA='$B/a'\nB='${A:-b}'\n",
      // Vite takes the backslash away, and then expands the text again.
      '.env.escaped': 'A=\\$A\nVITE_API_URL=https://${A}/v1\n',
    });
    const loaded = graph({ VITE_API_URL: 'https:///v1' });
    expect(await changedItems(dir, loaded, 'production')).toEqual([]);
    expect(await changedItems(dir, loaded, 'staging')).toEqual([]);
    expect(await changedItems(dir, loaded, 'escaped')).toEqual([]);
    expect(await changedItems(dir, loaded, 'development')).toEqual(['VITE_API_URL']);
  });

  it('takes the variables of the shell as both do, and changes none', async () => {
    vi.stubEnv('VITE_CHANGED_ITEMS', 'shell');
    vi.stubEnv('BROWSER', undefined);
    write({ '.env': 'VITE_CHANGED_ITEMS=file\nBROWSER=firefox\n' });
    expect(await changedItems(dir, graph({ VITE_CHANGED_ITEMS: 'shell' }))).toEqual([]);
    // `loadEnv` of Vite sets it.
    expect(process.env.BROWSER).toBeUndefined();
  });
});

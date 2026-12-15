import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { readStaticConfigSnapshot } from '../../binding/index.js';
import { loadUserConfig } from '../load-user-config.ts';

vi.mock('../../binding/index.js', { spy: true });

let cwd: string;
let file: string;

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vp-snapshots-')));
  file = join(cwd, 'vite.config.mjs');
  vi.stubEnv('VP_CONFIG_SNAPSHOT_DIR', cwd);
  vi.stubEnv('VP_SKIP_STATIC_CONFIG', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(cwd, { recursive: true, force: true });
});

it('retains known fields and absences without requiring dynamic siblings', async () => {
  writeFileSync(
    file,
    `
    throw new Error('evaluated');
    export default { staged: {}, lint: getLint(), fmt: null };
  `,
  );
  expect((await loadUserConfig({ cwd, fields: ['staged'] }))?.config).toStrictEqual({ staged: {} });
  expect((await loadUserConfig({ cwd, fields: ['check', 'fmt'] }))?.config).toStrictEqual({
    fmt: null,
  });
  await expect(loadUserConfig({ cwd, fields: ['lint'] })).rejects.toThrow('evaluated');
  expect(readStaticConfigSnapshot).toHaveBeenCalledTimes(1);
  await expect(
    loadUserConfig({ cwd, fields: ['fmt'], skipStaticExtraction: true }),
  ).rejects.toThrow('evaluated');
  vi.stubEnv('VP_SKIP_STATIC_CONFIG', '1');
  await expect(loadUserConfig({ cwd, fields: ['fmt'] })).rejects.toThrow('evaluated');
});

it('upgrades a partial static read and only shares plain runtime fields', async () => {
  writeFileSync(
    file,
    `
    import { appendFileSync } from 'node:fs';
    appendFileSync(new URL('./calls', import.meta.url), 'x');
    const rest = { lint: { rules: {} }, check: undefined };
    export default {
      ...rest,
      staged: {},
      fmt: { semi: false },
      pack: { plugins: [{ name: 'plugin', transform() {} }] },
      get run() { throw new Error('unrequested getter') },
    };
  `,
  );
  const calls = () => readFileSync(join(cwd, 'calls'), 'utf8');
  await loadUserConfig({ cwd, fields: ['staged'] });
  const loaded = await loadUserConfig({ cwd, fields: ['fmt', 'lint'] });
  expect(loaded?.config).toStrictEqual({ fmt: { semi: false }, lint: { rules: {} } });
  expect((await loadUserConfig({ cwd, fields: ['lint'] }))?.config).toStrictEqual({
    lint: { rules: {} },
  });
  expect(calls()).toBe('x');
  expect((await loadUserConfig({ cwd, fields: ['pack'] }))?.config.pack).toMatchObject({
    plugins: [{ transform: expect.any(Function) }],
  });
  expect((await loadUserConfig({ cwd, fields: ['check'] }))?.config).toStrictEqual({
    check: undefined,
  });
  expect(calls()).toBe('xxx');
  expect(readStaticConfigSnapshot).toHaveBeenCalledTimes(1);
});

it('isolates files, runtime contexts and watched dependencies', async () => {
  const dep = join(cwd, 'settings.mjs');
  writeFileSync(dep, 'export const dir = "first"');
  writeFileSync(
    file,
    `
    import { dir } from './settings.mjs';
    export default ({mode}) => ({ pack: { outDir: [dir, mode, process.env.APP_TARGET].join('/') } });
  `,
  );
  const load = (mode: string) =>
    loadUserConfig({ cwd, configEnv: { command: 'build', mode }, fields: ['pack'] });
  vi.stubEnv('APP_TARGET', 'a');
  const first = await load('prod');
  expect(first?.config.pack).toStrictEqual({ outDir: 'first/prod/a' });
  expect((await load('prod'))?.dependencies).toContain(dep);
  expect((await load('dev'))?.config.pack).toStrictEqual({ outDir: 'first/dev/a' });
  vi.stubEnv('APP_TARGET', 'b');
  expect((await load('prod'))?.config.pack).toStrictEqual({ outDir: 'first/prod/b' });
  writeFileSync(dep, 'export const dir = "other"');
  expect((await load('prod'))?.config.pack).toStrictEqual({ outDir: 'other/prod/b' });
  writeFileSync(file, 'export default { pack: {} }');
  expect((await load('prod'))?.config.pack).toStrictEqual({});
  mkdirSync(join(cwd, 'pkg'));
  writeFileSync(join(cwd, 'pkg/vite.config.mjs'), 'export default {}');
  expect((await loadUserConfig({ cwd: join(cwd, 'pkg'), fields: ['pack'] }))?.config).toStrictEqual(
    {},
  );
});

it('keeps remote cache headers out of snapshots', async () => {
  vi.stubEnv('TEST_TOKEN', 'private-value');
  writeFileSync(
    file,
    `
    export default {
      run: { cache: { remote: { headers: { Authorization: process.env.TEST_TOKEN } } } },
      lint: Object.freeze({}),
    };
  `,
  );
  const result = await loadUserConfig({ cwd, fields: ['run'] });
  expect(result?.config.run).toMatchObject({
    cache: { remote: { headers: { Authorization: 'private-value' } } },
  });
  for (const name of readdirSync(cwd).filter((name) => name.endsWith('.json'))) {
    expect(readFileSync(join(cwd, name), 'utf8')).not.toContain('private-value');
  }
  expect((await loadUserConfig({ cwd, fields: ['lint'] }))?.config).toStrictEqual({ lint: {} });
});

it('falls back to the selected file if a snapshot is corrupt or the directory disappears', async () => {
  const cache = join(cwd, 'cache');
  mkdirSync(cache);
  vi.stubEnv('VP_CONFIG_SNAPSHOT_DIR', cache);
  writeFileSync(file, 'export default { fmt: { semi: false } }');
  const load = () => loadUserConfig({ cwd, fields: ['fmt'] });
  const first = await load();
  const [name] = readdirSync(cache);
  writeFileSync(join(cache, name), '{');
  expect(await load()).toStrictEqual(first);
  rmSync(cache, { recursive: true });
  expect(await load()).toStrictEqual(first);
  expect(readStaticConfigSnapshot).toHaveBeenCalledTimes(3);
});

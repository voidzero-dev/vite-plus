import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { writeCheckSnapshot } from '../config-snapshot.ts';
import { loadUserConfig } from '../load-user-config.ts';
import { VITEST_MATCHER_TYPES_RULE } from '../oxlint-plugin-config.ts';

let cwd: string;
let file: string;

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vp-snapshots-')));
  file = join(cwd, 'vite.config.mjs');
  mkdirSync(join(cwd, 'node_modules'));
  vi.stubEnv('VP_CONFIG_SNAPSHOT_FILE', undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  // Vite removes its bundled config asynchronously, so Windows can still lock the file here.
  // `rmSync` ignores `maxRetries` for this error in Node.js 26.0.
  await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function publish(source: string) {
  writeFileSync(file, source);
  const result = await loadUserConfig({
    cwd,
    fields: ['check', 'fmt', 'lint'],
    skipStaticExtraction: true,
  });
  if (!result) {
    throw new Error('Missing test config');
  }
  const snapshot = writeCheckSnapshot([{ result, fields: ['lint', 'fmt'] }], cwd);
  expect(process.env.VP_CONFIG_SNAPSHOT_FILE).toBeUndefined();
  vi.stubEnv('VP_CONFIG_SNAPSHOT_FILE', snapshot);
  return snapshot;
}

it('preserves the matcher default when lint consumes a dynamic check snapshot', async () => {
  await publish(`export default () => ({ lint: { rules: { eqeqeq: 'error' } } });`);
  writeFileSync(file, `throw Error('unexpected config reload')`);
  const result = await loadUserConfig({ cwd, fields: ['lint'], skipStaticExtraction: true });
  expect(result?.config.lint?.rules).toEqual({
    eqeqeq: 'error',
    [VITEST_MATCHER_TYPES_RULE]: 'error',
  });
  expect(result?.config.lint?.jsPlugins).toHaveLength(1);
});

it('shares only the requested tool field and preserves dependencies and known absences', async () => {
  const dep = join(cwd, 'settings.mjs');
  writeFileSync(dep, 'export const fmt = { semi: false }');
  const snapshot = await publish(`
    import { fmt } from './settings.mjs';
    export default () => ({ check: { lint: false }, fmt, get run() { throw Error('unused') } });
  `);
  expect(snapshot).toBeDefined();
  expect(dirname(snapshot!)).toBe(join(cwd, 'node_modules/.vite-temp'));
  const json = readFileSync(snapshot!, 'utf8');
  expect(json).not.toContain('"check"');
  writeFileSync(file, "export default () => { throw Error('reloaded') }");
  expect(await loadUserConfig({ cwd, fields: ['fmt'] })).toStrictEqual({
    path: file,
    dependencies: [file, dep],
    config: { fmt: { semi: false } },
  });
  expect((await loadUserConfig({ cwd, fields: ['lint'] }))?.config).toStrictEqual({});
  expect(readFileSync(snapshot!, 'utf8')).toBe(json);
  await expect(loadUserConfig({ cwd, fields: ['check'] })).rejects.toThrow('reloaded');
  await expect(loadUserConfig({ cwd, fields: ['fmt', 'lint'] })).rejects.toThrow('reloaded');
});

it('does not share settings across files, directories or custom config environments', async () => {
  await publish('export default () => ({ fmt: { semi: false } })');
  const other = join(cwd, 'other.mjs');
  writeFileSync(other, 'export default () => ({ fmt: { semi: true } })');
  writeFileSync(file, 'export default ({ mode }) => ({ fmt: { semi: mode === "production" } })');
  const fields = ['fmt'] as const;
  expect((await loadUserConfig({ cwd, fields, configFile: other }))?.config.fmt).toEqual({
    semi: true,
  });
  expect(
    (await loadUserConfig({ cwd, fields, configEnv: { command: 'build', mode: 'production' } }))
      ?.config.fmt,
  ).toEqual({ semi: true });
  writeFileSync(file, "export default () => { throw Error('different cwd') }");
  await expect(loadUserConfig({ cwd: dirname(cwd), configFile: file, fields })).rejects.toThrow(
    'different cwd',
  );
});

it('skips non-JSON settings independently without calling getters or proxy traps', async () => {
  await publish(`
    export default () => ({
      fmt: { semi: false },
      lint: { get rules() { throw Error('getter') } },
    });
  `);
  writeFileSync(file, 'export default () => ({ fmt: {}, lint: { rules: {} } })');
  expect((await loadUserConfig({ cwd, fields: ['fmt'] }))?.config.fmt).toEqual({ semi: false });
  expect((await loadUserConfig({ cwd, fields: ['lint'] }))?.config.lint?.rules).toEqual({
    [VITEST_MATCHER_TYPES_RULE]: 'error',
  });
  vi.stubEnv('VP_CONFIG_SNAPSHOT_FILE', undefined);
  expect(
    await publish(`
    export default () => ({
      fmt: new Proxy({}, { ownKeys() { throw Error('trap') } }),
      lint: { plugin() {} },
    });
  `),
  ).toBeUndefined();
});

it('drops undefined options only from fmt', async () => {
  await publish(`
    export default () => ({
      fmt: { printWidth: undefined, overrides: [{ files: ['a.js'], options: { semi: undefined } }] },
      lint: { rules: { eqeqeq: undefined } },
    });
  `);
  writeFileSync(file, "export default () => { throw Error('reloaded') }");
  expect((await loadUserConfig({ cwd, fields: ['fmt'] }))?.config.fmt).toStrictEqual({
    overrides: [{ files: ['a.js'], options: {} }],
  });
  await expect(loadUserConfig({ cwd, fields: ['lint'] })).rejects.toThrow('reloaded');
});

it.skipIf(process.platform === 'win32').each(['SIGINT', 'SIGTERM'] as const)(
  'removes the snapshot and exits by %s when interrupted',
  async (signal) => {
    const entry = new URL('../config-snapshot.ts', import.meta.url);
    const script = `
      import { existsSync } from 'node:fs';
      import { writeCheckSnapshot } from ${JSON.stringify(entry.href)};
      const path = ${JSON.stringify(file)};
      const result = { path, dependencies: [path], config: {} };
      const snapshot = writeCheckSnapshot([{ result, fields: ['fmt'] }], process.cwd());
      if (!existsSync(snapshot)) throw new Error('Missing snapshot');
      process.stdin.resume();
      process.stdout.write('ready');
    `;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
      cwd,
      timeout: 5000,
      killSignal: 'SIGKILL',
    });
    child.stdout.once('data', () => child.kill(signal));
    expect(await once(child, 'close')).toEqual([null, signal]);
    expect(readdirSync(join(cwd, 'node_modules/.vite-temp'))).toEqual([]);
  },
);

it('falls back to the source for a missing or corrupt file', async () => {
  const snapshot = await publish('export default () => ({ fmt: { semi: false } })');
  writeFileSync(file, 'export default () => ({ fmt: { semi: true } })');
  const options = { cwd, fields: ['fmt'] } as const;
  writeFileSync(snapshot!, '{');
  expect((await loadUserConfig(options))?.config.fmt).toEqual({ semi: true });
  rmSync(snapshot!);
  expect((await loadUserConfig(options))?.config.fmt).toEqual({ semi: true });
});

it('shares plain data with repeated non-cyclic object references', async () => {
  const snapshot = await publish(`
    const env = { node: true };
    const preset = { env, rules: { a: ['error', { allow: ['x'] }] } };
    const sharedRule = preset.rules.a;
    export default () => ({
      lint: {
        extends: [preset],
        env: preset.env,
        rules: { a: sharedRule, b: sharedRule },
      },
    });
  `);
  expect(snapshot).toBeDefined();
  writeFileSync(file, "export default () => { throw Error('reloaded') }");
  expect((await loadUserConfig({ cwd, fields: ['lint'] }))?.config.lint).toStrictEqual({
    extends: [{ env: { node: true }, rules: { a: ['error', { allow: ['x'] }] } }],
    env: { node: true },
    jsPlugins: [{ name: 'vite-plus', specifier: expect.stringMatching(/oxlint-plugin\.js$/) }],
    rules: {
      a: ['error', { allow: ['x'] }],
      b: ['error', { allow: ['x'] }],
      [VITEST_MATCHER_TYPES_RULE]: 'error',
    },
  });
});

it.each([
  [
    'direct object cycle',
    `
      const cycle = { node: true };
      cycle.self = cycle;
      export default () => ({ fmt: { semi: false }, lint: { env: cycle } });
    `,
  ],
  [
    'array cycle',
    `
      const arr = [];
      arr.push(arr);
      export default () => ({ fmt: { semi: false }, lint: { ignorePatterns: arr } });
    `,
  ],
  [
    'indirect cycle alongside a shared plain object',
    `
      const shared = { ok: true };
      const indirect = { shared };
      indirect.back = { shared, parent: indirect };
      export default () => ({ fmt: { semi: false }, lint: { globals: indirect } });
    `,
  ],
])('still rejects circular references (%s) without recursing infinitely', async (_name, source) => {
  await publish(source);
  writeFileSync(file, 'export default () => ({ fmt: { semi: true }, lint: { rules: {} } })');
  expect((await loadUserConfig({ cwd, fields: ['fmt'] }))?.config.fmt).toEqual({ semi: false });
  expect((await loadUserConfig({ cwd, fields: ['lint'] }))?.config.lint).toEqual({
    jsPlugins: [{ name: 'vite-plus', specifier: expect.stringMatching(/oxlint-plugin\.js$/) }],
    rules: { [VITEST_MATCHER_TYPES_RULE]: 'error' },
  });
});

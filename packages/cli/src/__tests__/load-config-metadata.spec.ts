import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { loadConfigMetadata } from '../load-config-metadata.ts';

let dir: string;
let file: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'vp-metadata-')));
  file = path.join(dir, 'vite.config.mjs');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it('only discovers configs in cwd and distinguishes a missing explicit path', async () => {
  const child = path.join(dir, 'app');
  mkdirSync(child);
  writeFileSync(file, 'export default { root: "relative", fmt: {} }');
  expect(await loadConfigMetadata({ cwd: child })).toBeUndefined();
  expect(await loadConfigMetadata({ cwd: dir })).toStrictEqual({
    path: file,
    config: { root: 'relative', fmt: {} },
  });
  for (const configFile of ['', 'missing.mjs', 'app']) {
    await expect(
      loadConfigMetadata({ cwd: dir, configFile, fields: ['lint'] }),
    ).rejects.toMatchObject({
      code: 'ERR_VP_CONFIG',
      cause: expect.anything(),
    });
  }
});

it('evaluates the config once, skips hooks and preserves field presence', async () => {
  writeFileSync(
    file,
    `
    import { writeFileSync } from 'node:fs';
    export default async (env) => {
      writeFileSync(new URL('./once', import.meta.url), 'once', { flag: 'wx' });
      return {
        plugins: [{
          name: 'change-tool-config',
          apply() { throw new Error('apply ran') },
          config(c) { c.fmt.semi = false; return { lint: {rules: {}} } },
          configResolved() { throw new Error('resolved ran') },
        }],
        fmt: { semi: true },
        check: undefined,
        get staged() { throw new Error('unrequested field') },
        run: env,
      };
    }
  `,
  );
  const metadata = await loadConfigMetadata({
    configFile: file,
    fields: ['fmt', 'lint', 'check', 'run'],
  });
  expect(metadata?.config).toStrictEqual({
    fmt: { semi: true },
    check: undefined,
    run: { command: 'build', mode: 'development', isSsrBuild: false, isPreview: false },
  });
});

it.each([
  ['vite.config.js', 'vite.config.ts'],
  ['vite.config.mjs', 'vite.config.mts'],
])(
  'does not run a TypeScript sibling when the explicit %s is missing',
  async (configFile, sibling) => {
    writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    writeFileSync(
      path.join(dir, sibling),
      `
      import { writeFileSync } from 'node:fs';
      writeFileSync(new URL('./ran', import.meta.url), 'ran');
      export default { fmt: { semi: false } };
      `,
    );
    await expect(
      loadConfigMetadata({ cwd: dir, configFile, fields: ['fmt'] }),
    ).rejects.toMatchObject({
      code: 'ERR_VP_CONFIG',
      message: expect.stringContaining(configFile),
    });
    expect(existsSync(path.join(dir, 'ran'))).toBe(false);
  },
);

it('passes configEnv to a config function without changing the host environment', async () => {
  vi.stubEnv('NODE_ENV', undefined);
  vi.stubEnv('VP_RESOLVING_CONFIG_METADATA', undefined);
  const cwd = process.cwd();
  writeFileSync(
    file,
    `export default ({ mode, command }) => Promise.resolve({
    root: [mode, command, process.env.NODE_ENV, process.env.VP_RESOLVING_CONFIG_METADATA].join('/')
  })`,
  );
  const result = await loadConfigMetadata({
    cwd: dir,
    configEnv: { mode: 'test', command: 'serve' },
  });
  expect(result?.config.root).toBe('test/serve//');
  expect(process.env.NODE_ENV).toBeUndefined();
  expect(process.env.VP_RESOLVING_CONFIG_METADATA).toBeUndefined();
  expect(process.cwd()).toBe(cwd);
});

it('propagates config failures with the original cause', async () => {
  writeFileSync(file, 'export default async () => { throw new Error("invalid config") }');
  await expect(loadConfigMetadata({ configFile: file, fields: ['fmt'] })).rejects.toMatchObject({
    code: 'ERR_VP_CONFIG',
    cause: expect.objectContaining({ message: 'invalid config' }),
  });
});

it('does not await unused plugin factories or leave rejected plugin promises unhandled', async () => {
  writeFileSync(
    file,
    `export default { plugins: [
    Promise.resolve([Promise.reject(new Error('plugin rejected'))]),
    {then(){throw new Error('loaded a deferred plugin')}},
  ], fmt: {} }`,
  );
  expect((await loadConfigMetadata({ configFile: file, fields: ['fmt'] }))?.config).toEqual({
    fmt: {},
  });
});

it('isolates concurrent reads and keeps cached plugin helpers usable by later builds', async () => {
  const entry = new URL('../../dist/config.js', import.meta.url);
  const main = new URL('../../dist/index.js', import.meta.url);
  const cjs = fileURLToPath(new URL('../../dist/index.cjs', import.meta.url));
  const helper = path.join(dir, 'node_modules', 'shared-config');
  mkdirSync(helper, { recursive: true });
  writeFileSync(path.join(helper, 'package.json'), '{"name":"shared-config","main":"index.cjs"}');
  writeFileSync(
    path.join(helper, 'index.cjs'),
    `
    const { lazyPlugins } = require(${JSON.stringify(cjs)});
    module.exports = lazyPlugins(() => {
      globalThis.factories++;
      return [{name:'cached-plugin'}];
    });
  `,
  );
  writeFileSync(
    file,
    `
    import plugins from 'shared-config';
    await globalThis.pause?.();
    export default { plugins, fmt: { semi: false } };
  `,
  );
  await expect(
    promisify(execFile)(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
    import assert from 'node:assert/strict';
    import { loadConfigMetadata } from ${JSON.stringify(entry.href)};
    import { lazyPlugins, resolveConfig } from ${JSON.stringify(main.href)};
    const configFile = ${JSON.stringify(file)};
    globalThis.factories = 0;
    let start, release;
    const started = new Promise(resolve => { start = resolve });
    globalThis.pause = () => new Promise(resolve => { release = resolve; start() });
    const pending = loadConfigMetadata({ configFile, fields: ['fmt'] });
    await started;
    assert.equal(globalThis.factories, 0);
    assert.equal(lazyPlugins(() => [{ name: 'concurrent' }])[0].name, 'concurrent');
    delete globalThis.pause;
    release();
    assert.deepEqual((await pending).config, { fmt: {semi:false} });
    assert.equal(globalThis.factories, 0);
    const resolved = await resolveConfig({configFile}, 'build');
    assert.ok(resolved.plugins.some(p => p.name === 'cached-plugin'));
    assert.equal(globalThis.factories, 1);
    await loadConfigMetadata({ configFile });
    assert.equal(globalThis.factories, 1);
  `,
      ],
      { cwd: dir, env: { ...process.env, VP_RESOLVING_CONFIG_METADATA: undefined } },
    ),
  ).resolves.toBeDefined();
});

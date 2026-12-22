import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Plugin, UserConfig } from 'vite';
import { build, createServer } from 'vite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { errorMessage } from '../../utils/error.ts';
import { callConfigHooks, integrationHooks } from '../integration-hooks.ts';
import { resolveTestConfig } from './test-config.ts';

const INIT_MODULE = '\0varlock-ssr-init';

const isExternal = (id: string) => id === 'vue';

describe('callConfigHooks', () => {
  it('merges the config of the hooks, and takes out the external ids', async () => {
    const seen: Array<UserConfig> = [];
    const plugins: Array<Plugin> = [
      { name: 'none' },
      { name: 'first', config: (config) => void seen.push(config) },
      {
        name: 'second',
        config: {
          order: 'pre',
          handler: async () => ({
            define: { A: '1' },
            build: { sourcemap: true, rollupOptions: { external: ['cloudflare:workers'] } },
          }),
        },
      },
    ];
    let result: Awaited<ReturnType<typeof callConfigHooks>> | undefined;
    const main: Plugin = {
      name: 'main',
      async config(config, env) {
        result = await callConfigHooks(this, plugins, config, env);
      },
    };
    const user = { envDir: 'env', plugins: [main] };
    await resolveTestConfig(user, { command: 'build', mode: 'production' });
    expect(result?.externals).toEqual(['cloudflare:workers']);
    expect(result?.config).toMatchObject({ define: { A: '1' }, build: { sourcemap: true } });
    expect(result?.config.build?.rollupOptions).not.toHaveProperty('external');
    // The integration warns about an `envDir`, which Vite+ supports.
    expect(seen).toMatchObject([{ envDir: undefined }]);
  });
});

describe('integrationHooks', () => {
  const plugins: Array<Plugin> = [
    { name: 'lifecycle', config() {} },
    {
      name: 'main',
      enforce: 'post',
      config() {},
      transform: () => undefined,
      resolveId: (id) => (id === INIT_MODULE ? id : undefined),
      load: (id) => (id === INIT_MODULE ? 'export const env = "the resolved env";' : undefined),
    },
  ];
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-hooks-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('has every hook but `config`', () => {
    const hooks = Object.keys(
      integrationHooks(plugins, { externals: [], serverInitHasSecrets: true }),
    );
    expect(hooks.toSorted()).toEqual(['load', 'renderChunk', 'resolveId', 'transform']);
  });

  it('uses the env of its config in each hook that writes values into the output', async () => {
    fs.writeFileSync(path.join(root, 'index.html'), '<script type="module" src="/a.js"></script>');
    fs.writeFileSync(path.join(root, 'a.js'), 'console.log(1);');
    let hasOwnEnv = false;
    const calls = new Set<string>();
    const record = (name: string) => () => void calls.add(`${name}: ${hasOwnEnv}`);
    const main: Plugin = {
      name: 'main',
      load: record('load'),
      transform: { handler: record('transform') },
      renderChunk: record('renderChunk'),
      transformIndexHtml: record('transformIndexHtml'),
    };
    const hooks = integrationHooks([main], {
      externals: [],
      serverInitHasSecrets: false,
      withOwnEnv(action) {
        hasOwnEnv = true;
        const result = action();
        hasOwnEnv = false;
        return result;
      },
    });
    await build({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [{ name: 'varlock', ...hooks }],
    });
    expect([...calls].toSorted()).toEqual([
      'load: true',
      'renderChunk: true',
      'transform: true',
      'transformIndexHtml: true',
    ]);
  });

  it('changes the module scripts of a page, which Vite takes out of it', async () => {
    const page = '<script type="module">window.api = "%ENV.VITE_API%";</script>';
    fs.writeFileSync(path.join(root, 'index.html'), page);
    const main: Plugin = {
      name: 'main',
      transformIndexHtml: (html) => html.replaceAll('%ENV.VITE_API%', 'https://api.test'),
    };
    const hooks = integrationHooks([main], { externals: [], serverInitHasSecrets: false });
    await build({
      root,
      configFile: false,
      logLevel: 'silent',
      build: { modulePreload: { polyfill: false } },
      plugins: [{ name: 'varlock', ...hooks }],
    });
    const assets = path.join(root, 'dist/assets');
    const [script] = fs.readdirSync(assets);
    expect(fs.readFileSync(path.join(assets, script), 'utf8')).toContain('https://api.test');
  });

  it('leaves the external ids out of a bundle, next to an `external` function', async () => {
    fs.writeFileSync(path.join(root, 'entry.mjs'), "import 'cloudflare:workers';\nimport 'vue';\n");
    const externals = ['cloudflare:workers'];
    const hooks = integrationHooks(plugins, { externals, serverInitHasSecrets: false });
    await build({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [{ name: 'varlock', ...hooks }],
      build: { ssr: 'entry.mjs', rolldownOptions: { external: isExternal } },
    });
    const output = fs.readFileSync(path.join(root, 'dist/entry.mjs'), 'utf8');
    expect(output.match(/import\s*"[^"]+"/g)).toEqual([
      'import "cloudflare:workers"',
      'import "vue"',
    ]);
  });

  it.each([
    ['', true, 'The browser cannot load the server init module of varlock'],
    [', unless it has no secrets', false, undefined],
  ])('keeps the server init module from the browser%s', async (_, serverInitHasSecrets, error) => {
    const hooks = integrationHooks(plugins, { externals: [], serverInitHasSecrets });
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { middlewareMode: true, ws: false },
      plugins: [{ name: 'varlock', ...hooks }],
    });
    try {
      const { client, ssr } = server.environments;
      expect((await ssr.transformRequest(INIT_MODULE))?.code).toContain('the resolved env');
      const failure = await client.transformRequest(INIT_MODULE).then(
        () => undefined,
        (error_: unknown) => errorMessage(error_),
      );
      expect(failure?.split(',')[0]).toBe(error);
    } finally {
      await server.close();
    }
  });
});

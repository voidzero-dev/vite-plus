import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ConfigMigration } from '../varlock/vite-config.ts';
import { migrateViteConfig } from '../varlock/vite-config.ts';

const PLUGIN_IMPORT = "import { varlockVitePlugin } from '@varlock/vite-integration';\n";
const DEFINE_CONFIG = "import { defineConfig } from 'vite-plus';\n";
const NOT_MOVABLE =
  'Vite+ adds the varlock integration too, so both run. The migration moves only calls in the `plugins` list of the config that all have the same options, with `ssrInjectMode` as the only one. Move `ssrInjectMode` to `dotenv: { ssrInjectMode }` and remove the calls, or set `dotenv: { schema: false }` to keep only yours. Vite+ then does not look for secrets in the client code and in the build output.';

/** A config with the plugin import and `config` as the argument of `defineConfig`. */
function configOf(config: string, imports = ''): string {
  return `${DEFINE_CONFIG}${PLUGIN_IMPORT}${imports}\nexport default defineConfig(${config});\n`;
}

/** A config with the lines `plugins` in the list of plugins. */
function configWithPlugins(plugins: string): string {
  return configOf(`{\n  plugins: [\n    ${plugins}\n  ],\n}`);
}

describe('migrateViteConfig', () => {
  let dir: string;

  function write(file: string, content: string): void {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }

  function migrate(source: string, packageNames: Array<string> = []): ConfigMigration {
    return migrateViteConfig(path.join(dir, 'vite.config.ts'), source, {
      dir,
      otherConfigs: [],
      packageNames: new Set(packageNames),
    });
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'vp-varlock-config-'));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    write('.env.schema', 'APP_PORT=5432\n');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('removes the call and the import with their lines', () => {
    const source = `import { defineConfig } from 'vite-plus';
import react from '@vitejs/plugin-react';
import {
  varlockVitePlugin,
} from '@varlock/vite-integration';

export default defineConfig({
  plugins: [
    react(),
    // The schema of the app
    varlockVitePlugin(),
  ],
});
`;
    expect(migrate(source)).toEqual({
      action: 'rewrite',
      source: `import { defineConfig } from 'vite-plus';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [
    react(),
    // The schema of the app
  ],
});
`,
    });
  });

  it.each([
    ['[a(), varlockVitePlugin()]', '[a()]'],
    ['[varlockVitePlugin(), a()]', '[a()]'],
    ['[a(), varlockVitePlugin(), b()]', '[a(), b()]'],
    ['[a(), varlockVitePlugin(), varlockVitePlugin()]', '[a()]'],
    ['[varlockVitePlugin(), a(), varlockVitePlugin()]', '[a()]'],
    ['[varlockVitePlugin({}), a()]', '[a()]'],
    ['[varlockVitePlugin() /* first, */, a()]', '[a()]'],
    ['[varlockVitePlugin() as Plugin, a()]', '[a()]'],
    ['[a(), [varlockVitePlugin(), b()]]', '[a(), [b()]]'],
    ['[...shared, cond && a(), varlockVitePlugin()]', '[...shared, cond && a()]'],
    ['[a(), varlockVitePlugin()] satisfies Array<Plugin>', '[a()] satisfies Array<Plugin>'],
  ])('removes the calls from %s', (plugins, expected) => {
    expect(migrate(configOf(`{ plugins: ${plugins} }`))).toEqual({
      action: 'rewrite',
      source: `${DEFINE_CONFIG}\nexport default defineConfig({ plugins: ${expected} });\n`,
    });
  });

  it.each([
    ['{ plugins: [varlockVitePlugin()] }', '{}'],
    ['{ plugins: [varlockVitePlugin()], base: "/" }', '{ base: "/" }'],
    ['{ base: "/", plugins: [varlockVitePlugin()] }', '{ base: "/" }'],
    [
      '{\n  plugins: [varlockVitePlugin()],\n  server: { port: 3000 },\n}',
      '{\n  server: { port: 3000 },\n}',
    ],
    ['() => ({ plugins: [varlockVitePlugin()] })', '() => ({})'],
    [
      'async () => {\n  return { plugins: [varlockVitePlugin()] } satisfies UserConfig;\n}',
      'async () => {\n  return {} satisfies UserConfig;\n}',
    ],
  ])('removes the plugins property without other plugins from %s', (config, expected) => {
    expect(migrate(configOf(config))).toEqual({
      action: 'rewrite',
      source: `${DEFINE_CONFIG}\nexport default defineConfig(${expected});\n`,
    });
  });

  it.each([
    ['a(), // A\n    varlockVitePlugin()', 'a() // A'],
    ['a(), // A\n    varlockVitePlugin() // Env', 'a() // A\n     // Env'],
    ['a(),\n    // Env\n    varlockVitePlugin()', 'a()\n    // Env'],
    ['a(), // A\n    varlockVitePlugin(), // Env', 'a(), // A\n    // Env'],
    ['a() /* A, */, varlockVitePlugin()', 'a() /* A, */'],
  ])('keeps the comments in a list with %j', (list, expected) => {
    expect(migrate(configWithPlugins(list))).toEqual({
      action: 'rewrite',
      source: configWithPlugins(expected).replace(PLUGIN_IMPORT, ''),
    });
  });

  it.each([
    [
      '{\n  // Keep the port in sync with compose.yml\n  // server: { port: 5000 },\n  plugins: [varlockVitePlugin()],\n}',
      '{\n  // Keep the port in sync with compose.yml\n  // server: { port: 5000 },\n}',
    ],
    [
      '{\n  plugins: [\n    varlockVitePlugin(),\n    // legacy(), // needs terser\n  ],\n  base: "/",\n}',
      '{\n  plugins: [\n    // legacy(), // needs terser\n  ],\n  base: "/",\n}',
    ],
    // These comments are about the call.
    [
      '{\n  plugins: [\n    varlockVitePlugin({\n      // no options\n    }), // Env\n  ],\n  base: "/",\n}',
      '{\n  base: "/",\n}',
    ],
    ['{\n  plugins: [varlockVitePlugin()], // Env\n}', '{}'],
  ])('keeps the comments on their own lines in %s', (config, expected) => {
    expect(migrate(configOf(config))).toEqual({
      action: 'rewrite',
      source: `${DEFINE_CONFIG}\nexport default defineConfig(${expected});\n`,
    });
  });

  it.each([
    [
      '{\n  plugins: [\n    a(),\n    varlockVitePlugin({ ssrInjectMode: "auto-load" }),\n  ],\n}',
      '{\n  dotenv: { ssrInjectMode: "auto-load" },\n  plugins: [\n    a(),\n  ],\n}',
    ],
    [
      "{\n  plugins: [\n    varlockVitePlugin({\n      ssrInjectMode: 'resolved-env',\n    }),\n  ],\n}",
      "{\n  dotenv: { ssrInjectMode: 'resolved-env' },\n}",
    ],
    [
      "{\n  plugins: [varlockVitePlugin({ ssrInjectMode: 'auto-load' }), varlockVitePlugin({ ssrInjectMode: 'auto-load' })],\n}",
      "{\n  dotenv: { ssrInjectMode: 'auto-load' },\n}",
    ],
  ])('moves ssrInjectMode to dotenv', (config, expected) => {
    expect(migrate(configOf(config))).toEqual({
      action: 'rewrite',
      source: `${DEFINE_CONFIG}\nexport default defineConfig(${expected});\n`,
    });
  });

  it('removes the calls from lazyPlugins, and its import when no plugin is left', () => {
    const lazy = (plugins: string) =>
      `import { defineConfig, lazyPlugins } from 'vite-plus';\n${PLUGIN_IMPORT}
export default defineConfig({
  plugins: lazyPlugins(() => [${plugins}]),
  server: { port: 3000 },
});
`;

    expect(migrate(lazy('a(), varlockVitePlugin()'))).toEqual({
      action: 'rewrite',
      source: lazy('a()').replace(PLUGIN_IMPORT, ''),
    });
    expect(migrate(lazy('varlockVitePlugin()'))).toEqual({
      action: 'rewrite',
      source: `${DEFINE_CONFIG}\nexport default defineConfig({\n  server: { port: 3000 },\n});\n`,
    });
  });

  it('follows an alias and a namespace import, and keeps the other imports', () => {
    const alias = `import { varlockVitePlugin as varlock, other } from '@varlock/vite-integration';
${DEFINE_CONFIG}export default defineConfig({ plugins: [varlock()], html: other });
`;
    expect(migrate(alias)).toEqual({
      action: 'rewrite',
      source: `import { other } from '@varlock/vite-integration';
${DEFINE_CONFIG}export default defineConfig({ html: other });
`,
    });

    const namespace = `import * as varlock from '@varlock/vite-integration';
${DEFINE_CONFIG}export default defineConfig({ plugins: [varlock.varlockVitePlugin(), a()] });
`;
    expect(migrate(namespace)).toEqual({
      action: 'rewrite',
      source: `${DEFINE_CONFIG}export default defineConfig({ plugins: [a()] });\n`,
    });
  });

  it.each([
    // Options that `dotenv` does not have, or that have no fixed value.
    '{ plugins: [varlockVitePlugin({ ssrInjectMode: mode })] }',
    "{ plugins: [varlockVitePlugin({ ssrInjectMode: 'auto-load', ...rest })] }",
    "{ plugins: [varlockVitePlugin({ ['ssrInjectMode']: 'auto-load' })] }",
    "{ plugins: [varlockVitePlugin({ ssrEntryModuleIds: ['a'] })] }",
    '{ plugins: [varlockVitePlugin(options)] }',
    // The config has `dotenv` already.
    "{ dotenv: {}, plugins: [varlockVitePlugin({ ssrInjectMode: 'auto-load' })] }",
    // `dotenv` would apply the options of one call to the other.
    "{ plugins: [varlockVitePlugin({ ssrInjectMode: 'auto-load' }), varlockVitePlugin()] }",
    // Vite+ would add its integration to the other branch too.
    '{ plugins: [cond && varlockVitePlugin()] }',
    '{ plugins: cond ? [varlockVitePlugin()] : [] }',
    // Calls that are not in the list.
    '{ plugins, extra: [varlockVitePlugin()] }',
    '{ plugins: [...varlockVitePlugin()] }',
    '{ plugins: [wrap(varlockVitePlugin())] }',
    '{ plugins: [wrap(varlockVitePlugin)] }',
    '{ plugins: lazyPlugins(() => [varlockVitePlugin()]) }',
    "async () => ({ plugins: [(await import('@varlock/vite-integration')).varlockVitePlugin()] })",
    "{ plugins: [require('@varlock/vite-integration').varlockVitePlugin()] }",
  ])('keeps the calls of %s', (config) => {
    expect(migrate(configOf(config))).toEqual({ action: 'keep', reason: NOT_MOVABLE });
  });

  it.each([
    '[a(), (varlockVitePlugin())]',
    '[(varlockVitePlugin()), a()]',
    '[a(), (varlockVitePlugin() as Plugin)]',
    '[a(), /** @type {Plugin} */ (varlockVitePlugin())]',
    '[a(), // A (first)\n(varlockVitePlugin())]',
  ])('keeps a call in parentheses in %s', (plugins) => {
    expect(migrate(configOf(`{ plugins: ${plugins} }`))).toEqual({
      action: 'keep',
      reason: expect.stringMatching(/^the migration cannot edit the config, so /),
    });
  });

  it.each([
    `${DEFINE_CONFIG}export default mergeConfig(base, defineConfig({ plugins: [varlockVitePlugin()] }));\n`,
    `${DEFINE_CONFIG}module.exports = defineConfig({ plugins: [varlockVitePlugin()] });\n`,
    // The module can export the `defineConfig` of `vite-plus`.
    `import { defineConfig } from '@acme/vite';\nexport default defineConfig({ plugins: [varlockVitePlugin()] });\n`,
  ])('keeps the calls when it cannot read the default export of %s', (config) => {
    expect(migrate(`${PLUGIN_IMPORT}${config}`)).toEqual({
      action: 'keep',
      reason:
        'the migration cannot read the default export of the config, so it cannot tell if Vite+ adds its varlock integration. If it does, both run: remove the call and its import, or set `dotenv: { schema: false }` to keep only yours. Vite+ then does not look for secrets in the client code and in the build output.',
    });
  });

  it.each(['vite', 'vitest/config'])('keeps the calls of a config from `%s`', (module) => {
    const config = configOf('{ plugins: [varlockVitePlugin()] }').replace('vite-plus', module);
    expect(migrate(config)).toEqual({
      action: 'keep',
      reason: expect.stringMatching(
        /^Vite\+ adds its varlock integration only to `defineConfig\(\.\.\.\)` from `vite-plus`, /,
      ),
    });
  });

  it('keeps the calls of a config that does not parse', () => {
    expect(migrate(`${PLUGIN_IMPORT}export default defineConfig({`)).toEqual({
      action: 'keep',
      reason: 'the migration cannot parse the config.',
    });
  });

  it('has nothing to do for a config that does not call the plugin or turns the schema off', () => {
    for (const source of [
      `${DEFINE_CONFIG}export default defineConfig({});\n`,
      `import type { VarlockPluginOptions } from '@varlock/vite-integration';\n${DEFINE_CONFIG}export default defineConfig({});\n`,
      configOf('{ dotenv: { schema: false }, plugins: [varlockVitePlugin()] }'),
    ]) {
      expect(migrate(source)).toEqual({ action: 'none' });
    }
  });

  describe('varlock/auto-load', () => {
    const AUTO_LOAD = "import 'varlock/auto-load';\n";

    /** The result for a config with `imports` that uses `port`. */
    function migratePort(imports: string, port = 'port', packageNames?: Array<string>) {
      const config = (plugin: string) => `{ ${plugin}server: { port: ${port} } }`;
      const result = migrate(
        configOf(config('plugins: [varlockVitePlugin()], '), imports),
        packageNames,
      );
      const expected = configOf(config(''), imports);
      return { result, expected: expected.replace(PLUGIN_IMPORT, AUTO_LOAD) };
    }

    it.each([
      { imports: '', port: 'process.env.APP_PORT', read: 'process.env.APP_PORT' },
      { imports: '', port: "process.env['APP_PORT']", read: 'process.env.APP_PORT' },
      { imports: '', port: 'process.env?.APP_PORT', read: 'process.env.APP_PORT' },
      { imports: '', port: '(process.env as Env).APP_PORT', read: 'process.env.APP_PORT' },
      { imports: '', port: '(process as any).env.APP_PORT', read: '(process as any).env.APP_PORT' },
      {
        imports: '',
        port: 'globalThis.process.env.APP_PORT',
        read: 'globalThis.process.env.APP_PORT',
      },
      { imports: '', port: 'import.meta.env.APP_PORT', read: 'import.meta.env.APP_PORT' },
      {
        imports: "import { env } from 'node:process';\n",
        port: 'env.APP_PORT',
        read: 'env.APP_PORT',
      },
      {
        imports: "import * as nodeProcess from 'node:process';\n",
        port: 'nodeProcess.env.APP_PORT',
        read: 'nodeProcess.env.APP_PORT',
      },
      {
        imports: "import nodeProcess from 'node:process';\n",
        port: 'nodeProcess.env.APP_PORT',
        read: 'nodeProcess.env.APP_PORT',
      },
      {
        imports: 'const { CI, APP_PORT: port } = process.env;\n',
        port: 'port',
        read: 'process.env.APP_PORT',
      },
      { imports: 'const { env } = process;\n', port: 'env.APP_PORT', read: 'env.APP_PORT' },
      {
        imports: 'const { env: variables } = process;\nconst { APP_PORT: port } = variables;\n',
        port: 'port',
        read: 'variables.APP_PORT',
      },
      {
        imports: 'const { env: { APP_PORT: port } } = process;\n',
        port: 'port',
        read: 'process.env.APP_PORT',
      },
      { imports: '', port: 'first(() => process.env.APP_PORT)', read: 'process.env.APP_PORT' },
      {
        imports: '',
        port: '({ get value() { return process.env.APP_PORT; } }).value',
        read: 'process.env.APP_PORT',
      },
      {
        imports: "process.env.APP_PORT = '4000';\n",
        port: 'process.env.APP_PORT',
        read: 'process.env.APP_PORT',
      },
    ])('takes the place of the import for $port with $imports', ({ imports, port, read }) => {
      const { result, expected } = migratePort(imports, port);

      expect(result).toEqual({
        action: 'rewrite',
        source: expected,
        autoLoad: { reason: `it reads \`${read}\``, unsure: false },
      });
    });

    it('takes the quotes and the semicolon of the import', () => {
      const source = `import { varlockVitePlugin } from "@varlock/vite-integration"
import { defineConfig } from "vite-plus"
import { ENV } from "varlock/env"

export default defineConfig({
  plugins: [varlockVitePlugin()],
  server: { port: ENV.APP_PORT },
})
`;
      expect(migrate(source)).toEqual({
        action: 'rewrite',
        source: `import "varlock/auto-load"
import { defineConfig } from "vite-plus"
import { ENV } from "varlock/env"

export default defineConfig({
  server: { port: ENV.APP_PORT },
})
`,
        autoLoad: { reason: 'it imports `varlock/env`', unsure: false },
      });
    });

    it.each([
      {
        name: 'a module that TypeScript finds without its extension',
        imports: "import { port } from './config';\n",
        files: {
          'config/index.ts': "export { port } from './env.js';\n",
          'config/env.ts': "export * from '../ports';\n",
          'ports.mts': 'export const port = Number(process.env.APP_PORT);\n',
        },
        reason: 'ports.mts reads `process.env.APP_PORT`',
      },
      {
        name: 'a dynamic import',
        imports: "const { port } = await import('./ports.ts');\n",
        files: { 'ports.ts': "export { ENV as port } from 'varlock/env';\n" },
        reason: 'ports.ts imports `varlock/env`',
      },
      {
        name: 'a call of require',
        imports: "const { port } = require('./ports.cjs');\n",
        files: { 'ports.cjs': 'exports.port = Number(process.env.APP_PORT);\n' },
        reason: 'ports.cjs reads `process.env.APP_PORT`',
      },
      {
        name: 'the Svelte config, which SvelteKit imports',
        imports: "import { sveltekit } from '@sveltejs/kit/vite';\nconst port = sveltekit();\n",
        files: {
          'svelte.config.js':
            'export default { kit: { paths: { base: process.env.APP_PORT } } };\n',
        },
        reason: 'svelte.config.js reads `process.env.APP_PORT`',
      },
      {
        name: 'the imports in package.json',
        imports: "import { port } from '#config/ports';\n",
        files: {
          'package.json': '{ "name": "app", "imports": { "#config/*": "./config/*.ts" } }\n',
          'config/ports.ts': 'export const port = Number(process.env.APP_PORT);\n',
        },
        reason: 'config/ports.ts reads `process.env.APP_PORT`',
      },
    ])('follows $name', ({ imports, files, reason }) => {
      for (const [file, content] of Object.entries(files)) {
        write(file, content);
      }
      const { result, expected } = migratePort(imports);

      expect(result).toEqual({
        action: 'rewrite',
        source: expected,
        autoLoad: { reason, unsure: false },
      });
    });

    it('follows the packages of the workspace, and no other package', () => {
      for (const name of ['@acme/config', 'other']) {
        const modules = path.join(dir, 'node_modules', name);
        write(
          `packages/${name}/package.json`,
          `{ "name": "${name}", "exports": "./src/index.ts" }\n`,
        );
        write(
          `packages/${name}/src/index.ts`,
          'export const port = Number(process.env.APP_PORT);\n',
        );
        fs.mkdirSync(path.dirname(modules), { recursive: true });
        // Windows needs no permission for a junction.
        fs.symlinkSync(path.join(dir, 'packages', name), modules, 'junction');
      }

      expect(
        migratePort("import { port } from '@acme/config';\n", 'port', ['@acme/config']).result,
      ).toMatchObject({
        autoLoad: {
          reason: 'packages/@acme/config/src/index.ts reads `process.env.APP_PORT`',
          unsure: false,
        },
      });
      // The migration knows only the packages of the workspace.
      expect(
        migratePort("import { port } from 'other';\n", 'port', ['@acme/config']).result,
      ).toEqual({
        action: 'rewrite',
        source: configOf('{ server: { port: port } }', "import { port } from 'other';\n").replace(
          PLUGIN_IMPORT,
          '',
        ),
      });
    });

    it.each([
      {
        imports: '',
        port: 'process.env[name]',
        reason: 'it uses `process.env` without a fixed variable name',
      },
      {
        imports: 'const { ...ports } = process.env;\n',
        port: 'ports.APP_PORT',
        reason: 'it uses `process.env` without a fixed variable name',
      },
      {
        imports: "import { env } from 'node:process';\n",
        port: 'parse({ ...env })',
        reason: 'it uses `env` without a fixed variable name',
      },
      {
        imports: "import { loadEnv } from 'vite-plus';\n",
        port: "loadEnv('development', '.', '').APP_PORT",
        reason: 'it calls `loadEnv`',
      },
      {
        imports: "process.env.APP_PORT ??= '4000';\n",
        port: '3000',
        reason: 'it reads and sets `process.env.APP_PORT`',
      },
      {
        imports: '',
        port: 'use({ transform(code) { return code + process.env.APP_PORT; } })',
        reason: 'it reads `process.env.APP_PORT` in the function `transform`',
      },
      {
        imports: '',
        port: "use({ 'on-start': async () => await run(() => process.env.APP_PORT) })",
        reason: 'it reads `process.env.APP_PORT` in the function `on-start`',
      },
      {
        imports: "import { port } from './generated.ts';\n",
        port: 'port',
        reason: 'it imports `./generated.ts`, which the migration cannot find',
      },
      {
        imports: "import { port } from '@acme/config/ports';\n",
        port: 'port',
        reason: 'it imports `@acme/config/ports`, which the migration cannot find',
      },
      {
        imports: 'const { port } = await import(`./ports/${mode}.ts`);\n',
        port: 'port',
        reason: 'it imports a module without a fixed name',
      },
      {
        imports: "import { port } from './broken.ts';\n",
        port: 'port',
        reason: 'the migration cannot parse broken.ts',
      },
    ])('is unsure for $reason', ({ imports, port, reason }) => {
      write('broken.ts', 'export const port = ;\n');
      const { result, expected } = migratePort(imports, port, ['@acme/config']);

      expect(result).toEqual({
        action: 'rewrite',
        source: expected,
        autoLoad: { reason, unsure: true },
      });
    });

    it('knows the variables of the other env files, and of those that loadPath names', () => {
      write('.env.local', 'LOCAL_PORT=4000\n');
      expect(migratePort('', 'process.env.LOCAL_PORT').result).toMatchObject({
        autoLoad: { reason: 'it reads `process.env.LOCAL_PORT`', unsure: false },
      });

      write('package.json', '{ "varlock": { "loadPath": ["./envs", "./shared/.env.schema"] } }\n');
      write('envs/.env.schema', 'WEB_PORT=4000\n');
      write('shared/.env.schema', 'API_PORT=4000\n');
      for (const name of ['WEB_PORT', 'API_PORT']) {
        expect(migratePort('', `process.env.${name}`).result).toMatchObject({
          autoLoad: { reason: `it reads \`process.env.${name}\``, unsure: false },
        });
      }
      expect(migratePort('', 'process.env.LOCAL_PORT').result).toMatchObject({
        autoLoad: undefined,
      });
    });

    describe('a source of the schema that the scan does not read', () => {
      const autoLoad = {
        reason:
          'it reads `process.env.PORT`, which a source that the migration does not read can set',
        unsure: true,
      };

      it.each([
        '# @import(./.env.shared)\n',
        '# @setValuesBulk(exec("node values.mjs"), createMissing=true)\n',
        '# @setValuesBulk(\n#   exec("node values.mjs"),\n#   createMissing = true,\n# )\n',
      ])('can be %j', (decorator) => {
        write('.env.schema', `${decorator}# ---\nAPP_PORT=5432\n`);

        expect(migratePort('', 'process.env.PORT').result).toMatchObject({ autoLoad });
      });

      it.each(['', ', createMissing=false'])(
        'is not a function that sets only the items%s',
        (option) => {
          const decorator = `# @setValuesBulk(exec("node values.mjs")${option})\n`;
          write('.env.schema', `${decorator}# ---\nAPP_PORT=5432\n`);

          expect(migratePort('', 'process.env.PORT').result).toEqual({
            action: 'rewrite',
            source: configOf('{ server: { port: process.env.PORT } }').replace(PLUGIN_IMPORT, ''),
          });
        },
      );

      // The test hangs when the scan opens the pipe, which has no writer.
      it.skipIf(process.platform === 'win32')('can be a named pipe', () => {
        execFileSync('mkfifo', [path.join(dir, '.env')]);

        expect(migratePort('', 'process.env.PORT').result).toMatchObject({ autoLoad });
        expect(migratePort('', '3000').result).not.toHaveProperty('autoLoad.reason');
      });
    });

    it('stops after 100 modules', () => {
      for (let index = 0; index < 100; index++) {
        write(`chain/m${index}.ts`, `export * from './m${index + 1}.ts';\n`);
      }
      write('chain/m100.ts', 'export const port = Number(process.env.APP_PORT);\n');

      expect(migratePort("import { port } from './chain/m0.ts';\n").result).toMatchObject({
        autoLoad: { reason: 'it imports more than 100 modules', unsure: true },
      });
      expect(migratePort("import { port } from './chain/m2.ts';\n").result).toMatchObject({
        autoLoad: { reason: 'chain/m100.ts reads `process.env.APP_PORT`', unsure: false },
      });
    });

    it('is not needed when the config reads no variable of the env files', () => {
      write('ports.ts', 'export const port = process.env.CI ? 4000 : 3000;\n');
      write('data.json', '{ "port": 3000 }\n');
      write('process.ts', 'export default { env: { APP_PORT: 3000 } };\n');
      for (const [imports, port] of [
        ['', 'process.env.PORT'],
        ["import { port } from './ports.ts';\n", 'port'],
        ["import { port } from './data.json' with { type: 'json' };\n", 'port'],
        ["import { sveltekit } from '@sveltejs/kit/vite';\n", '3000'],
        ["const { version } = require('./data.json');\n", '3000'],
        ["import type { ENV } from 'varlock/env';\n", '3000'],
        ["import type { Missing } from './missing.ts';\n", '3000'],
        ["import { env } from 'node:process';\nimport { loadEnv } from 'vite';\n", '3000'],
        ['const { env } = process;\nconst { env: other, version } = process;\n', '3000'],
        ["process.env.APP_PORT = '4000';\n(process.env as Env).APP_PORT = '4000';\n", '3000'],
        ["process.env[name] = '4000';\nprocess.env = {};\n", '3000'],
        ['delete process.env.APP_PORT;\n', '3000'],
        ["import process from './process.ts';\n", 'process.env.APP_PORT'],
        // The config loads the schema first already.
        ["import 'varlock/auto-load';\n", 'process.env.APP_PORT'],
      ] as const) {
        const { result, expected } = migratePort(imports, port);

        expect(result, imports).toEqual({
          action: 'rewrite',
          source: expected.replace(AUTO_LOAD, ''),
        });
      }
    });

    it('goes before an import of the integration that stays, which can be for types only', () => {
      const both = PLUGIN_IMPORT.replace('{ ', '{ type VarlockVitePluginOptions, ');
      const source = configOf(
        '{ plugins: [varlockVitePlugin()], server: { port: process.env.APP_PORT } }',
      ).replace(PLUGIN_IMPORT, both);

      expect(migrate(source)).toEqual({
        action: 'rewrite',
        source: source
          .replace(both, `${AUTO_LOAD}${both.replace(', varlockVitePlugin', '')}`)
          .replace('plugins: [varlockVitePlugin()], ', ''),
        autoLoad: { reason: 'it reads `process.env.APP_PORT`', unsure: false },
      });
    });

    it('is not added when the working directory has no schema', () => {
      // `varlock/auto-load` reads the schema of the working directory, as the import did.
      fs.rmSync(path.join(dir, '.env.schema'));
      write('app/.env.schema', 'APP_PORT=5432\n');
      const config = "{ root: 'app', server: { port: process.env.APP_PORT } }";

      expect(
        migrate(configOf(config.replace('server:', 'plugins: [varlockVitePlugin()], server:'))),
      ).toEqual({
        action: 'rewrite',
        source: configOf(config).replace(PLUGIN_IMPORT, ''),
      });
    });
  });
});

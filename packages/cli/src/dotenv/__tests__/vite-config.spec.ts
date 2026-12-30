import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EXAMPLE_ITEM } from '../varlock-draft.ts';
import {
  configExport,
  readProjectConfig,
  unloadedSchema,
  vitePlusIntegration,
} from '../vite-config.ts';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-config-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(name: string, content = '') {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), content);
}

const IMPORT = "import { defineConfig } from 'vite-plus';\n";

describe('configExport', () => {
  it('finds the config helpers of vite-plus in the default export', () => {
    for (const source of [
      `${IMPORT}export default defineConfig({ plugins: [] });\n`,
      "import { defineConfig as define } from 'vite-plus';\nexport default define(() => ({}));\n",
      "import { defineProject } from 'vite-plus';\nexport default defineProject({});\n",
      "import * as vp from 'vite-plus';\nexport default vp.defineConfig({});\n",
      `${IMPORT}import type { UserConfig } from 'vite';\nexport default (defineConfig({}) satisfies UserConfig);\n`,
      `${IMPORT}const config = defineConfig({});\nexport default config;\n`,
      `${IMPORT}const config = defineConfig({});\nexport { config as default };\n`,
      `${IMPORT}export default () => defineConfig({});\n`,
      `${IMPORT}export default async function () {\n  const plugins = [].map((x) => {\n    return x;\n  });\n  return defineConfig({ plugins });\n}\n`,
    ]) {
      expect(configExport('vite.config.ts', source), source).toEqual({
        kind: 'define-config',
        module: 'vite-plus',
      });
    }
  });

  it('names the module of another defineConfig', () => {
    for (const module of ['vite', 'vitest/config']) {
      const source = `import { defineConfig } from '${module}';\nexport default defineConfig({});\n`;
      expect(configExport('vite.config.ts', source)).toEqual({ kind: 'define-config', module });
    }
  });

  it('finds an export without defineConfig', () => {
    for (const source of [
      'export default { plugins: [] };\n',
      "import type { UserConfig } from 'vite-plus';\nexport default { plugins: [] } satisfies UserConfig;\n",
      "import type { UserConfig } from 'vite';\nconst config: UserConfig = {};\nexport default config;\n",
      'export default ({ mode }) => ({ define: { MODE: mode } });\n',
      'export default function () {\n  return {};\n}\n',
    ]) {
      expect(configExport('vite.config.ts', source), source).toEqual({ kind: 'plain' });
    }
  });

  it('does not guess for other shapes', () => {
    for (const source of [
      "import { defineConfig, mergeConfig } from 'vite-plus';\nexport default mergeConfig(defineConfig({}), {});\n",
      "import { withBase } from './base.ts';\nexport default withBase({});\n",
      "import config from './base.ts';\nexport default config;\n",
      'export default (mode) => {\n  if (mode) return {};\n  return { plugins: [] };\n};\n',
      'module.exports = { plugins: [] };\n',
    ]) {
      expect(configExport('vite.config.ts', source), source).toEqual({ kind: 'unknown' });
    }
  });
});

/** What Vite+ does with `defineConfig(config)`. */
function integration(config: string) {
  const file = path.join(dir, 'vite.config.ts');
  return vitePlusIntegration(file, `${IMPORT}export default defineConfig(${config});\n`, dir);
}

/** A config function with two configs: `first`, and one that turns the schema off. */
function branches(first: string): string {
  return `(env) => {\n  if (env.mode) return ${first};\n  return { dotenv: { schema: false } };\n}`;
}

/** Why the Vite commands do not load the schema with the config `source`. */
function reasonFor(name: string, source: string): string | undefined {
  write(name, source);
  return unloadedSchema(dir, readProjectConfig(dir))?.reason;
}

describe('vitePlusIntegration', () => {
  it('loads the schema of the root, else the one of the envDir', () => {
    const web = path.join(dir, 'web');
    const env = path.join(web, 'env');
    write('web/env/.env.schema');
    expect(integration("{ root: 'web', envDir: 'env' }")).toEqual({
      state: 'loads',
      root: web,
      schemaRoot: env,
    });
    write('web/.env.schema');
    expect(integration("{ root: 'web', envDir: 'env' }")).toEqual({
      state: 'loads',
      root: web,
      schemaRoot: web,
    });
  });

  it('names the directory of the env files without a schema', () => {
    write('.env.schema');
    expect(integration("{ root: 'web' }")).toEqual({
      state: 'no-schema',
      root: path.join(dir, 'web'),
      envDirectory: path.join(dir, 'web'),
    });
    expect(integration("{ root: 'web', envDir: false }")).toMatchObject({ state: 'no-schema' });
    expect(integration("{ root: import.meta.dirname, envDir: 'env' }")).toMatchObject({
      state: 'loads',
      schemaRoot: dir,
    });
  });

  it.each([
    "path.resolve(import.meta.dirname, 'web/env')",
    "resolve(__dirname, 'web', 'env')",
    "join(import.meta.dirname, './web', 'env')",
    "fileURLToPath(new URL('./web/env', import.meta.url))",
    "path.join(path.dirname(fileURLToPath(import.meta.url)), 'web/env')",
    "resolve('web/env')",
  ])('reads the directory %s', (directory) => {
    const env = path.join(dir, 'web/env');
    expect(integration(`{ envDir: ${directory} }`)).toMatchObject({ envDirectory: env });
    expect(integration(`{ root: ${directory} }`)).toMatchObject({ root: env });
    // `resolve()` starts in the working directory, also for a relative `envDir`.
    expect(integration(`{ root: 'app', envDir: ${directory} }`)).toMatchObject({
      root: path.join(dir, 'app'),
      envDirectory: env,
    });
  });

  it('is off only when each config turns it off', () => {
    expect(integration('{ dotenv: { schema: false } }')).toEqual({ state: 'off' });
    expect(integration('{ dotenv: { schema: true } }')).toMatchObject({ state: 'no-schema' });
    expect(integration(branches('{ dotenv: { schema: false } }'))).toEqual({ state: 'off' });
    expect(integration(branches('{}'))).toEqual({ state: 'unknown', option: 'dotenv' });
  });

  it('names the option that it cannot read', () => {
    expect(integration('{ dotenv }')).toEqual({ state: 'unknown', option: 'dotenv' });
    expect(integration('{ root: webRoot }')).toEqual({ state: 'unknown', option: 'root' });
    for (const envDir of [
      '`${dir}/env`',
      'resolve(root, "env")',
      'resolve(...parts)',
      'find("env")',
      'fileURLToPath(url)',
      'fileURLToPath(new URL("env", base))',
    ]) {
      expect(integration(`{ envDir: ${envDir} }`), envDir).toEqual({
        state: 'unknown',
        option: 'envDir',
      });
    }
    // A schema in the root wins over the `envDir`.
    write('.env.schema');
    expect(integration('{ envDir: `${dir}/env` }')).toMatchObject({ state: 'loads' });
  });
});

/** The prefixes that `vp dotenv init` reads from `defineConfig(<source>)`. */
function envPrefixes(source: string): ReadonlyArray<string> | undefined {
  write('vite.config.ts', `${IMPORT}export default defineConfig(${source});\n`);
  return readProjectConfig(dir)?.envPrefixes;
}

describe('readProjectConfig', () => {
  it('finds the prefixes in `envPrefix`', () => {
    expect(envPrefixes("{ envPrefix: 'REACT_APP_' }")).toEqual(['REACT_APP_']);
    // Vite looks for the start of a name, so the pattern of the Tauri template matches none.
    expect(envPrefixes("{ envPrefix: ['VITE_', 'TAURI_ENV_*'] }")).toEqual(['VITE_']);
    expect(envPrefixes("() => ({ envPrefix: ['APP_', 'WEB_'] as Array<string> })")).toEqual([
      'APP_',
      'WEB_',
    ]);
  });

  it('has none for a config without the option, or with another form of it', () => {
    for (const source of ['{}', '{ envPrefix }', "{ envPrefix: '' }", '{ envPrefix: [prefix] }']) {
      expect(envPrefixes(source), source).toEqual([]);
    }
    write('vite.config.ts', 'export default {\n');
    expect(readProjectConfig(dir)?.envPrefixes).toEqual([]);
  });
});

describe('unloadedSchema', () => {
  it('has nothing to say about a config that loads the schema', () => {
    write('.env.schema');
    expect(reasonFor('vite.config.ts', `${IMPORT}export default defineConfig({});\n`)).toBe(
      undefined,
    );
  });

  it('asks for a config from vite-plus', () => {
    expect(unloadedSchema(dir, undefined)).toEqual({
      reason: 'this project has no Vite config',
      fix: 'Add a vite.config.ts that exports `defineConfig({})` from `vite-plus`.',
      needsVitePlusConfig: true,
    });
    write(
      'vite.config.mjs',
      "import { defineConfig } from 'vite';\nexport default defineConfig({});\n",
    );
    expect(unloadedSchema(dir, readProjectConfig(dir))).toEqual({
      reason: 'vite.config.mjs gets `defineConfig` from `vite`',
      fix: 'Import it from `vite-plus` instead (`vp migrate` does that).',
      needsVitePlusConfig: true,
    });
    write('vite.config.mjs', 'export default {};\n');
    expect(unloadedSchema(dir, readProjectConfig(dir))).toMatchObject({
      reason: 'vite.config.mjs exports its config without `defineConfig`',
      needsVitePlusConfig: true,
    });
  });

  it('says nothing about a module that can return the defineConfig of vite-plus', () => {
    for (const module of ['vp', 'preset/vite-plus', './define-config.ts']) {
      const source = `import { defineConfig } from '${module}';\nexport default defineConfig({});\n`;
      expect(reasonFor('vite.config.ts', source), module).toBeUndefined();
    }
    for (const module of ['vitest/config', 'rolldown-vite', 'vite-plus/test/config']) {
      const source = `import { defineConfig } from '${module}';\nexport default defineConfig({});\n`;
      expect(reasonFor('vite.config.ts', source), module).toBe(
        `vite.config.ts gets \`defineConfig\` from \`${module}\``,
      );
    }
  });

  it('tells which schema the config loads in place of this one', () => {
    write('.env.schema');
    expect(
      reasonFor('vite.config.ts', `${IMPORT}export default defineConfig({ root: 'web' });\n`),
    ).toBe('vite.config.ts reads its env files from web');
    expect(unloadedSchema(dir, readProjectConfig(dir))?.fix).toBe(
      "Move .env.schema there, or set `envDir: '..'`.",
    );
    write('web/.env.schema');
    expect(unloadedSchema(dir, readProjectConfig(dir))?.reason).toBe(
      'the config in vite.config.ts loads web/.env.schema',
    );
    expect(
      reasonFor(
        'vite.config.ts',
        `${IMPORT}export default defineConfig({ dotenv: { schema: false } });\n`,
      ),
    ).toBe('vite.config.ts sets `dotenv.schema` to `false`');
  });

  it('asks for the removal of a draft that the config loads in place of this one', () => {
    write('env/.env.schema', 'PORT=3000\n');
    write('.env.schema', EXAMPLE_ITEM);
    write('vite.config.ts', `${IMPORT}export default defineConfig({ envDir: 'env' });\n`);
    expect(unloadedSchema(path.join(dir, 'env'), readProjectConfig(dir))).toEqual({
      reason: 'the config in ../vite.config.ts loads ../.env.schema',
      fix: 'Delete that file, which is a draft of `varlock init`.',
      needsVitePlusConfig: false,
    });
  });

  it.skipIf(process.platform === 'win32')('follows a link to the directory of the schema', () => {
    write('env/.env');
    fs.symlinkSync('env', path.join(dir, 'link'));
    write('vite.config.ts', `${IMPORT}export default defineConfig({ envDir: 'link' });\n`);
    expect(unloadedSchema(path.join(dir, 'env'), readProjectConfig(dir))).toBeUndefined();
    write('env/.env.schema');
    expect(unloadedSchema(path.join(dir, 'env'), readProjectConfig(dir))).toBeUndefined();
  });

  it('does not guess for a config that it cannot read', () => {
    for (const source of [
      "import config from './base.ts';\nexport default config;\n",
      `${IMPORT}export default defineConfig({ root: webRoot });\n`,
      'export default {\n',
    ]) {
      expect(reasonFor('vite.config.ts', source), source).toBeUndefined();
    }
  });
});

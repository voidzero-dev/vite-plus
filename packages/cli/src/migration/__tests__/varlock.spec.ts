import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { supportedVarlockRange } from '../../dotenv/varlock.ts';
import type { JsonObject } from '../../utils/json.ts';
import { readJsonFile } from '../../utils/json.ts';

vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  log: {
    info: vi.fn<typeof promptLog.info>(),
    success: vi.fn<typeof promptLog.success>(),
    warn: vi.fn<typeof promptLog.warn>(),
  },
}));

import { detectVarlockProject, migrateVarlockToVitePlus } from '../migrator/varlock.ts';
import { createMigrationReport } from '../report.ts';

const VITE_CONFIG = `import { defineConfig } from 'vite-plus';
import react from '@vitejs/plugin-react';
import { varlockVitePlugin } from '@varlock/vite-integration';

export default defineConfig({
  plugins: [
    react(),
    varlockVitePlugin(),
  ],
});
`;

const KEPT_DEPENDENCY =
  'Kept the @varlock/vite-integration dependency in package.json: vite.config.ts still uses it.';

const KEEP_YOURS =
  'set `dotenv: { schema: false }` to keep only yours. Vite+ then does not look for secrets in the client code and in the build output.';
const NOT_VITE_PLUS =
  'Kept varlockVitePlugin(...) in vite.config.ts: Vite+ adds its varlock integration only to `defineConfig(...)` from `vite-plus`, and this config does not use it. To move the call to Vite+, export the config through that `defineConfig`, then run `vp migrate --full`.';

/** The warning for a config that the migration cannot read. */
function unreadableWarning(value: string): string {
  return `Kept varlockVitePlugin(...) in vite.config.ts: the migration cannot read ${value} of the config, so it cannot tell if Vite+ adds its varlock integration. If it does, both run: remove the call and its import, or ${KEEP_YOURS}`;
}

/** The warning for `varlock/auto-load`, which the migration added because of `use`. */
function autoLoadWarning(use: string): string {
  return `Added \`import 'varlock/auto-load'\` to vite.config.ts: ${use} Commands that evaluate the config, such as \`vp check\`, can now fail when the env config is invalid.`;
}

/** A config with the plugin call, `imports` after the integration import, and `properties`. */
function configWithPlugin(properties: string, imports = ''): string {
  return `import { varlockVitePlugin } from '@varlock/vite-integration';
${imports}import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [varlockVitePlugin()],
  ${properties}
});
`;
}

/** A config with `plugins` in the wrapper that the rewrite of the config adds. */
function configWithWrapper(plugins: string): string {
  return `import { varlockVitePlugin } from '@varlock/vite-integration';
import { defineConfig, lazyPlugins } from 'vite-plus';

export default defineConfig({
  plugins: lazyPlugins(() => [${plugins}]),
});
`;
}

describe('migrateVarlockToVitePlus', () => {
  let dir: string;

  function write(file: string, content: string): void {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }

  function read(file: string): string {
    return fs.readFileSync(path.join(dir, file), 'utf8');
  }

  /** Run the migration and return its warnings. The detection must know if it changes something. */
  function migrate(): Array<string> {
    const report = createMigrationReport();
    const detected = detectVarlockProject(dir, undefined, { includeKeptUses: false });
    const { changed } = migrateVarlockToVitePlus(dir, undefined, report);
    expect(detected).toBe(changed);
    return report.warnings;
  }

  /** Write the config, run the migration, and expect only `warnings`: no change to the config or package.json. */
  function expectUnchanged(source: string, warnings: Array<string>): void {
    const manifest = read('package.json');
    write('vite.config.ts', source);

    expect(migrate()).toEqual(warnings);

    expect(read('vite.config.ts')).toBe(source);
    expect(read('package.json')).toBe(manifest);
  }

  /** Load the config in Node.js, with the packages in `node_modules`, and return its `server.port`. */
  function resolvedPort(): number {
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "const { default: config } = await import('./vite.config.ts'); console.log(config.server.port);",
      ],
      { cwd: dir, encoding: 'utf8', env: { ...process.env, VARLOCK_TELEMETRY_DISABLED: '1' } },
    );
    return Number(output.trim().split('\n').at(-1));
  }

  function packageJson(extra: JsonObject = {}): void {
    write(
      'package.json',
      `${JSON.stringify(
        {
          name: 'app',
          private: true,
          type: 'module',
          dependencies: { varlock: supportedVarlockRange() },
          devDependencies: { '@varlock/vite-integration': '^1.5.0', vite: '^7.0.0' },
          ...extra,
        },
        null,
        2,
      )}\n`,
    );
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'vp-migrate-varlock-'));
    // `vp migrate` runs in the project, and its warnings name files relative to it.
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    packageJson();
    write('vite.config.ts', VITE_CONFIG);
    write(
      '.env.schema',
      '# @defaultSensitive=false @currentEnv=$APP_ENV\n# @generateTsTypes(path=env.d.ts)\n# ---\nAPP_ENV=development\n',
    );
    write('src/main.ts', 'console.log(import.meta.env.MODE);\n');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('names the env files that only the Vite commands load', () => {
    write('.env.schema', '# @defaultSensitive=false\n# ---\nPORT=3000\n');
    write('.env.production', 'PORT=80\n');
    write('.env.test', 'PORT=81\n');
    // Both configs load the same schema.
    write('vitest.config.ts', VITE_CONFIG);
    const report = createMigrationReport();

    migrateVarlockToVitePlus(dir, undefined, report);

    expect(report.warnings).toEqual([
      'Before, `varlockVitePlugin()` loaded no env file of an environment, because .env.schema sets no `@currentEnv`. The Vite commands load .env.production and .env.test in the Vite mode of the same name. The `vp dotenv` commands load them with `--env`, as in `vp dotenv check --env production`.',
    ]);
  });

  it.each([
    { name: 'varlock.loadPath', entry: 'envs/.env.schema', schema: undefined, loadPath: './envs/' },
    {
      name: 'an import of the schema',
      entry: '.env.schema',
      schema: '# @import(./envs/)\n# ---\nA=1\n',
      loadPath: undefined,
    },
    {
      name: 'an import of some items',
      entry: '.env.schema',
      schema: '# @import(./envs/, pick=[PORT])\n# ---\nA=1\n',
      loadPath: undefined,
    },
    {
      name: 'an import with a condition',
      entry: '.env.schema',
      schema: '# @import(\n#   ./envs/,\n#   enabled=forEnv(staging),\n# )\n# ---\nA=1\n',
      loadPath: undefined,
    },
  ])('names the env files in the directory of $name', ({ entry, schema, loadPath }) => {
    fs.rmSync(path.join(dir, '.env.schema'));
    if (schema !== undefined) {
      write('.env.schema', schema);
    }
    packageJson(loadPath === undefined ? {} : { varlock: { loadPath } });
    write('envs/.env.schema', '# @defaultSensitive=false\n# ---\nPORT=3000\n');
    write('envs/.env.staging', 'PORT=80\n');

    expect(migrate()).toEqual([
      `Before, \`varlockVitePlugin()\` loaded no env file of an environment, because ${entry} sets no \`@currentEnv\`. The Vite commands load envs/.env.staging in the Vite mode of the same name. The \`vp dotenv\` commands load it with \`--env\`, as in \`vp dotenv check --env staging\`.`,
    ]);
  });

  it('names the env files in the directory of an import in an env file, and of a nested one', () => {
    write('.env.schema', '# @import(./shared/, omit=[HOST])\n# ---\nA=1\n');
    write('.env', '# @import(./more/)\n# ---\nA=2\n');
    write('shared/.env.schema', '# @import(../nested/)\n# ---\nPORT=3000\nHOST=\n');
    write('nested/.env.production', 'PORT=80\n');
    write('more/.env.production', 'PORT=81\n');
    // varlock loads neither of these.
    write(
      '.env.local',
      '# @import(./off/, enabled=false)\n# @import(./none/, allowMissing=true)\n',
    );
    write('off/.env.production', 'PORT=82\n');

    expect(migrate()).toEqual([
      expect.stringContaining(
        ' The Vite commands load nested/.env.production and more/.env.production in the Vite mode of the same name.',
      ),
    ]);
  });

  it.each([
    ['./shared/.env.shared, pick=[PORT]', '$APP_ENV'],
    ['./shared/.env.shared, omit=[APP_ENV]', '$APP_ENV'],
    ['./shared/.env.shared, enabled=$USE_SHARED', '$APP_ENV'],
    ['./shared/.env.shared, pick=[PORT]', '$VARLOCK_ENV'],
  ])('names the env files when `@import(%s)` does not select them', (target, variable) => {
    write('.env.schema', `# @import(${target})\n# ---\nAPP_ENV=\nUSE_SHARED=false\n`);
    write('shared/.env.shared', `# @currentEnv=${variable}\n# ---\nAPP_ENV=dev\nPORT=\n`);
    write('.env.production', 'PORT=80\n');

    expect(migrate()).toEqual([
      expect.stringContaining(' The Vite commands load .env.production in the Vite mode'),
    ]);
  });

  it('does not name the env files when the schema selects them', () => {
    write('.env.production', 'APP_ENV=production\n');
    expect(migrate()).toEqual([]);

    // One `@currentEnv` counts for all files of the schema.
    write('shared/.env.schema', read('.env.schema'));
    write('.env.schema', '# @import(./shared/.env.schema)\n# ---\nPORT=3000\n');
    write('vite.config.ts', VITE_CONFIG);
    expect(migrate()).toEqual([]);

    // Also the one of an import that has its variable.
    write('.env.schema', '# @import(./shared/, pick=[APP_ENV])\n# ---\nPORT=3000\n');
    write('vite.config.ts', VITE_CONFIG);
    expect(migrate()).toEqual([]);

    // Also the one of an env file that varlock always loads.
    write('.env.schema', '# @defaultSensitive=false\n# ---\nAPP_ENV=\n');
    write('.env', '# @currentEnv=$APP_ENV\n# ---\nAPP_ENV=dev\n');
    write('vite.config.ts', VITE_CONFIG);
    expect(migrate()).toEqual([]);
  });

  it('removes the plugin and the integration, and keeps varlock and the schema', () => {
    expect(detectVarlockProject(dir)).toBe(true);
    const schema = read('.env.schema');
    const report = createMigrationReport();

    expect(migrateVarlockToVitePlus(dir, undefined, report)).toEqual({
      changed: true,
      dependencyChanged: true,
    });

    expect(read('vite.config.ts')).not.toContain('varlock');
    expect(read('.env.schema')).toBe(schema);
    const pkg = readJsonFile(path.join(dir, 'package.json'));
    expect(pkg).toMatchObject({
      dependencies: { varlock: supportedVarlockRange() },
      devDependencies: { vite: '^7.0.0' },
    });
    expect(pkg.devDependencies).not.toHaveProperty('@varlock/vite-integration');
    expect(report.varlockMigrated).toBe(true);
    expect(report.warnings).toEqual([]);
    expect(detectVarlockProject(dir)).toBe(false);
  });

  it('warns about a varlock range that allows unsupported versions', () => {
    packageJson({ dependencies: { varlock: '^1.10.0' } });
    const report = createMigrationReport();

    migrateVarlockToVitePlus(dir, undefined, report);

    expect(readJsonFile(path.join(dir, 'package.json')).dependencies).toEqual({
      varlock: '^1.10.0',
    });
    expect(report.warnings).toEqual([
      `varlock ^1.10.0 in package.json allows versions that this version of Vite+ does not support (${supportedVarlockRange()}). Run \`vp add "varlock@${supportedVarlockRange()}"\`.`,
    ]);
  });

  it('names the add command for the root of a pnpm workspace', () => {
    packageJson({ dependencies: { varlock: '^1.10.0' }, devDependencies: { vite: '^7.0.0' } });
    write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n');
    write('apps/web/package.json', '{ "name": "web", "dependencies": { "varlock": "^1.10.0" } }\n');
    write('apps/web/vite.config.ts', VITE_CONFIG);
    write('apps/web/.env.schema', 'APP_ENV=development\n');
    const report = createMigrationReport();

    migrateVarlockToVitePlus(dir, [{ name: 'web', path: 'apps/web' }], report, {
      rootDir: dir,
      workspacePatterns: ['apps/*'],
      packageManager: 'pnpm',
      packageManagerVersion: '10.34.10',
    });

    const supported = supportedVarlockRange();
    expect(report.warnings).toEqual([
      `varlock ^1.10.0 in package.json allows versions that this version of Vite+ does not support (${supported}). Run \`vp add -w "varlock@${supported}"\`.`,
      `varlock ^1.10.0 in apps/web/package.json allows versions that this version of Vite+ does not support (${supported}). Run \`vp add "varlock@${supported}"\`.`,
    ]);
  });

  it('cleans the dependencies of a workspace in one run', () => {
    // The root declares the integration, and only the config of a package uses it.
    fs.rmSync(path.join(dir, 'vite.config.ts'));
    fs.rmSync(path.join(dir, '.env.schema'));
    write('apps/web/package.json', '{ "name": "web", "private": true }\n');
    write('apps/web/vite.config.mjs', VITE_CONFIG);
    write('apps/web/.env.schema', 'APP_ENV=development\n');
    const packages = [{ name: 'web', path: 'apps/web' }];
    const run = () => {
      const report = createMigrationReport();
      const detected = detectVarlockProject(dir, packages, { includeKeptUses: false });
      const result = migrateVarlockToVitePlus(dir, packages, report);
      expect(detected).toBe(result.changed);
      return { ...result, warnings: report.warnings };
    };

    expect(run()).toEqual({ changed: true, dependencyChanged: true, warnings: [] });

    expect(read('apps/web/vite.config.mjs')).not.toContain('varlock');
    const manifest = read('package.json');
    expect(readJsonFile(path.join(dir, 'package.json'))).toEqual({
      name: 'app',
      private: true,
      type: 'module',
      dependencies: { varlock: supportedVarlockRange() },
      devDependencies: { vite: '^7.0.0' },
    });
    expect(detectVarlockProject(dir, packages)).toBe(false);

    // A second run has nothing to do.
    expect(run()).toEqual({ changed: false, dependencyChanged: false, warnings: [] });
    expect(read('package.json')).toBe(manifest);
  });

  it('keeps the integration for a script that imports it', () => {
    write('vite.config.ts', configWithPlugin('').replaceAll(/.*varlock.*\n/gi, ''));
    write('scripts/env.ts', "import '@varlock/vite-integration';\n");
    const manifest = read('package.json');

    expect(migrate()).toEqual([
      'Kept the @varlock/vite-integration dependency in package.json: scripts/env.ts still uses it.',
    ]);
    expect(read('package.json')).toBe(manifest);

    fs.rmSync(path.join(dir, 'scripts'), { recursive: true });
    expect(migrate()).toEqual([]);
    expect(read('package.json')).not.toContain('@varlock/vite-integration');
  });

  it.each([
    ['build/plugins.ts', './build/plugins'],
    ['package.json', '#varlock'],
  ])('keeps the integration for a config that gets it through %s', (file, source) => {
    if (file === 'package.json') {
      packageJson({ imports: { [source]: '@varlock/vite-integration' } });
    } else {
      write(file, "export { varlockVitePlugin } from '@varlock/vite-integration';\n");
    }
    const config = VITE_CONFIG.replace("'@varlock/vite-integration'", `'${source}'`);

    expectUnchanged(config, [
      `Kept the @varlock/vite-integration dependency in package.json: ${file} still uses it.`,
    ]);
    expect(read('package.json')).toContain('"@varlock/vite-integration": "^1.5.0"');
  });

  it('adds varlock when the project had it only through the integration', () => {
    packageJson({ dependencies: { react: '^19.0.0' } });

    migrateVarlockToVitePlus(dir);

    const pkg = readJsonFile(path.join(dir, 'package.json'));
    expect(pkg.dependencies).toEqual({ react: '^19.0.0', varlock: supportedVarlockRange() });
    expect(pkg.devDependencies).not.toHaveProperty('@varlock/vite-integration');
  });

  it('moves ssrInjectMode from the plugin call to dotenv', () => {
    write(
      'vite.config.ts',
      VITE_CONFIG.replace(
        'varlockVitePlugin()',
        "varlockVitePlugin({ ssrInjectMode: 'resolved-env' })",
      ),
    );
    const report = createMigrationReport();

    migrateVarlockToVitePlus(dir, undefined, report);

    expect(read('vite.config.ts')).toBe(`import { defineConfig } from 'vite-plus';
import react from '@vitejs/plugin-react';

export default defineConfig({
  dotenv: { ssrInjectMode: 'resolved-env' },
  plugins: [
    react(),
  ],
});
`);
    expect(readJsonFile(path.join(dir, 'package.json')).devDependencies).not.toHaveProperty(
      '@varlock/vite-integration',
    );
    expect(report.warnings).toEqual([]);
  });

  it('warns about a plugin call whose options cannot move, and keeps the integration', () => {
    write(
      'vite.config.ts',
      VITE_CONFIG.replace(
        'varlockVitePlugin()',
        "varlockVitePlugin({ ssrInjectMode: 'resolved-env' })",
      ).replace(
        'export default defineConfig({\n',
        'export default defineConfig({\n  dotenv: {},\n',
      ),
    );
    const report = createMigrationReport();

    migrateVarlockToVitePlus(dir, undefined, report);

    expect(read('vite.config.ts')).toContain(
      "varlockVitePlugin({ ssrInjectMode: 'resolved-env' })",
    );
    expect(readJsonFile(path.join(dir, 'package.json'))).toMatchObject({
      devDependencies: { '@varlock/vite-integration': '^1.5.0' },
    });
    expect(report.warnings).toEqual([
      `Kept varlockVitePlugin(...) in vite.config.ts: Vite+ adds the varlock integration too, so both run. The migration moves only calls in the \`plugins\` list of the config that all have the same options, with \`ssrInjectMode\` as the only one. Move \`ssrInjectMode\` to \`dotenv: { ssrInjectMode }\` and remove the calls, or ${KEEP_YOURS}`,
      KEPT_DEPENDENCY,
    ]);
  });

  it('keeps the plugin when the config does not export the Vite+ defineConfig', () => {
    const plain = `import { varlockVitePlugin } from '@varlock/vite-integration';

export default { plugins: [varlockVitePlugin()] };
`;
    // The import rewrite runs first, and it leaves some imports of `vite`.
    for (const config of [plain, VITE_CONFIG.replace("from 'vite-plus'", "from 'vite'")]) {
      expectUnchanged(config, [NOT_VITE_PLUS, KEPT_DEPENDENCY]);
      expect(detectVarlockProject(dir)).toBe(true);
    }
    for (const config of [
      VITE_CONFIG.replace('export default defineConfig(', 'export default withBase('),
      VITE_CONFIG.replace("from 'vite-plus'", "from '@acme/vite'"),
    ]) {
      expectUnchanged(config, [unreadableWarning('the default export'), KEPT_DEPENDENCY]);
    }
  });

  it('removes the plugin from a config that exports defineConfig in another way', () => {
    const assigned = VITE_CONFIG.replace(
      'export default defineConfig(',
      'const config = defineConfig(',
    );
    for (const config of [
      `${assigned}export default config;\n`,
      `${assigned}export { config as default };\n`,
    ]) {
      write('vite.config.ts', config);

      migrateVarlockToVitePlus(dir);

      expect(read('vite.config.ts'), config).not.toContain('varlock');
    }
  });

  it('removes the plugin from a Vitest config', () => {
    // `vp test` loads it in place of the Vite config.
    write('vitest.config.mts', VITE_CONFIG);

    expect(migrate()).toEqual([]);

    expect(read('vite.config.ts')).not.toContain('varlock');
    expect(read('vitest.config.mts')).not.toContain('varlock');
    expect(readJsonFile(path.join(dir, 'package.json')).devDependencies).toEqual({
      vite: '^7.0.0',
    });
  });

  it('does not count a lazyPlugins wrapper that it removes', () => {
    for (const [plugins, count] of [
      ['varlockVitePlugin()', 0],
      ['a(), varlockVitePlugin()', 1],
    ] as const) {
      write('vite.config.ts', configWithWrapper(plugins));
      const report = createMigrationReport();
      report.wrappedPluginConfigCount = 1;

      migrateVarlockToVitePlus(dir, undefined, report);

      expect(read('vite.config.ts').includes('lazyPlugins')).toBe(count === 1);
      expect(report.wrappedPluginConfigCount).toBe(count);
    }
  });

  describe('a project where Vite+ does not add its integration', () => {
    it('keeps the plugin when the root of the config has no schema', () => {
      fs.rmSync(path.join(dir, '.env.schema'));
      expectUnchanged(VITE_CONFIG, [
        'Kept varlockVitePlugin(...) in vite.config.ts: the project directory has no .env.schema, so Vite+ adds no varlock integration, and the call stays the only one. To move it to Vite+, run `vp dotenv init` there, then `vp migrate --full`.',
        KEPT_DEPENDENCY,
      ]);
      expect(detectVarlockProject(dir)).toBe(true);

      // The schema of the project directory does not count for another root.
      write('.env.schema', 'APP_ENV=development\n');
      expectUnchanged(VITE_CONFIG.replace('plugins:', "root: 'app',\n  plugins:"), [
        'Kept varlockVitePlugin(...) in vite.config.ts: app has no .env.schema, so Vite+ adds no varlock integration, and the call stays the only one. To move it to Vite+, run `vp dotenv init` in app, then `vp migrate --full`.',
        KEPT_DEPENDENCY,
      ]);
    });

    it('removes the plugin when the root of the config has a schema', () => {
      const report = createMigrationReport();
      for (const [root, setup] of [
        ["'app'", () => write('app/.env.schema', 'APP_ENV=development\n')],
        [
          "path.join(import.meta.dirname, 'app')",
          () => write('app/.env.schema', 'APP_ENV=development\n'),
        ],
        ['import.meta.dirname', () => {}],
        ['__dirname', () => {}],
      ] as const) {
        fs.rmSync(path.join(dir, 'app'), { recursive: true, force: true });
        setup();
        write('vite.config.ts', VITE_CONFIG.replace('plugins:', `root: ${root},\n  plugins:`));

        migrateVarlockToVitePlus(dir, undefined, report);

        expect(read('vite.config.ts')).not.toContain('varlock');
      }
      expect(report.warnings).toEqual([]);
    });

    it('removes the plugin when package.json sets varlock.loadPath', () => {
      fs.rmSync(path.join(dir, '.env.schema'));
      packageJson({ varlock: { loadPath: './envs' } });

      expect(migrate()).toEqual([]);

      expect(read('vite.config.ts')).not.toContain('varlock');
    });

    it('keeps the plugin of a config that sets dotenv.schema to false, without a warning', () => {
      for (const call of [
        'varlockVitePlugin()',
        "varlockVitePlugin({ ssrEntryModuleIds: ['a'] })",
      ]) {
        expectUnchanged(
          VITE_CONFIG.replace('plugins:', 'dotenv: { schema: false },\n  plugins:').replace(
            'varlockVitePlugin()',
            call,
          ),
          [],
        );
        // The project chose its own integration, so `vp migrate` does not ask again.
        expect(detectVarlockProject(dir)).toBe(false);
      }
    });

    it('keeps the plugin when it cannot read root or dotenv', () => {
      for (const [properties, option] of [
        ['root: appRoot,', 'root'],
        ['root: path.join(import.meta.dirname, appName),', 'root'],
        ['dotenv: dotenvOptions,', 'dotenv'],
        ['dotenv: { schema: useVarlock },', 'dotenv'],
        ['dotenv: { ...dotenvOptions },', 'dotenv'],
      ] as const) {
        expectUnchanged(VITE_CONFIG.replace('plugins:', `${properties}\n  plugins:`), [
          unreadableWarning(`\`${option}\``),
          KEPT_DEPENDENCY,
        ]);
        expect(detectVarlockProject(dir)).toBe(true);
      }
      // A spread after the plugins can set both options.
      expectUnchanged(VITE_CONFIG.replace('  ],\n});', '  ],\n  ...base,\n});'), [
        unreadableWarning('`dotenv`'),
        KEPT_DEPENDENCY,
      ]);
    });

    it('reads the options that follow a spread', () => {
      write(
        'vite.config.ts',
        VITE_CONFIG.replace(
          'plugins:',
          "...base,\n  root: '.',\n  dotenv: { schema: 'auto' },\n  plugins:",
        ),
      );

      expect(migrate()).toEqual([]);

      expect(read('vite.config.ts')).not.toContain('varlock');
    });
  });

  describe('a config that reads env values', () => {
    beforeEach(() => {
      write('.env.schema', '# @defaultSensitive=false\n# ---\n\n# @type=port\nAPP_PORT=5432\n');
    });

    // The real packages run the varlock CLI through `node_modules/.bin`, which
    // needs a command shim on Windows.
    describe.skipIf(process.platform === 'win32')('with the real varlock packages', () => {
      beforeEach(() => {
        const modules = path.join(import.meta.dirname, '../../../node_modules');
        for (const name of ['varlock', '@varlock/vite-integration']) {
          const link = path.join(dir, 'node_modules', name);
          fs.mkdirSync(path.dirname(link), { recursive: true });
          fs.symlinkSync(fs.realpathSync(path.join(modules, name)), link);
        }
        fs.mkdirSync(path.join(dir, 'node_modules/.bin'));
        fs.symlinkSync('../varlock/bin/cli.js', path.join(dir, 'node_modules/.bin/varlock'));
        // The value does not depend on Vite, so `defineConfig` returns its input.
        write(
          'node_modules/vite-plus/package.json',
          '{ "name": "vite-plus", "type": "module", "exports": "./index.js" }\n',
        );
        write(
          'node_modules/vite-plus/index.js',
          'export const defineConfig = (config) => config;\n',
        );
      });

      it.each([
        {
          name: 'the config reads process.env',
          properties: 'server: { port: Number(process.env.APP_PORT ?? 3000) },',
          imports: '',
          modules: {},
          use: 'it reads `process.env.APP_PORT`',
        },
        {
          name: 'a local module reads process.env',
          properties: 'server: { port },',
          imports: "import { port } from './ports.ts';\n",
          modules: { 'ports.ts': 'export const port = Number(process.env.APP_PORT ?? 3000);\n' },
          use: 'ports.ts reads `process.env.APP_PORT`',
        },
        {
          name: 'a module of a local module reads varlock/env',
          properties: 'server: { port },',
          imports: "import { port } from './config/server.ts';\n",
          modules: {
            'config/server.ts': "export { port } from './env.ts';\n",
            'config/env.ts':
              "import { ENV } from 'varlock/env';\n\nexport const port = Number(ENV.APP_PORT ?? 3000);\n",
          },
          use: 'config/env.ts imports `varlock/env`',
        },
      ])(
        'keeps the value when $name',
        { timeout: 30_000 },
        ({ properties, imports, modules, use }) => {
          for (const [file, content] of Object.entries(modules)) {
            write(file, content);
          }
          write('vite.config.ts', configWithPlugin(properties, imports));
          expect(resolvedPort()).toBe(5432);

          expect(migrate()).toEqual([
            autoLoadWarning(`${use}, and Vite+ loads .env.schema only after the config.`),
          ]);

          expect(read('vite.config.ts')).not.toContain('@varlock/vite-integration');
          expect(resolvedPort()).toBe(5432);
        },
      );
    });

    it.each([
      { module: 'vitest.config.ts', port: 'process.env.APP_PORT', portOfModule: '3000' },
      { module: 'port.ts', port: 'port', portOfModule: 'process.env.APP_PORT' },
    ])('knows a Vitest config that imports the config, when $module reads the env', (options) => {
      const { module, port, portOfModule } = options;
      const vitestConfig = (viteConfig: string) => `${viteConfig}import { port } from './port.ts';
import { defineConfig, mergeConfig } from 'vitest/config';

export default mergeConfig(viteConfig, defineConfig({ test: { provide: { port: ${port} } } }));
`;
      write('port.ts', `export const port = ${portOfModule};\n`);
      write('vitest.config.ts', vitestConfig("import viteConfig from './vite.config.ts';\n"));

      expect(migrate()).toEqual([
        autoLoadWarning(
          `${module} reads \`process.env.APP_PORT\`, and Vite+ loads .env.schema only after the config.`,
        ),
      ]);
      expect(read('vite.config.ts')).toContain("import 'varlock/auto-load';\n");

      // A config that does not import this one never had the values.
      write('vite.config.ts', VITE_CONFIG);
      write('vitest.config.ts', vitestConfig('const viteConfig = {};\n'));
      expect(migrate()).toEqual([]);
    });

    it('says how to go on when it cannot tell what the config reads', () => {
      write('vite.config.ts', configWithPlugin('server: { port: Number(process.env[name]) },'));

      expect(migrate()).toEqual([
        `${autoLoadWarning('it uses `process.env` without a fixed variable name, so the migration cannot tell if the config needs values of .env.schema when it loads. Vite+ loads them only after the config.')} Remove the import if it needs none.`,
      ]);

      expect(read('vite.config.ts')).toContain("import 'varlock/auto-load';\n");
    });

    it('knows the packages of the workspace', () => {
      write(
        'vite.config.ts',
        configWithPlugin('server: { port },', "import { port } from '@acme/ports';\n"),
      );
      write('packages/ports/package.json', '{ "name": "@acme/ports" }\n');
      const report = createMigrationReport();

      migrateVarlockToVitePlus(dir, [{ name: '@acme/ports', path: 'packages/ports' }], report);

      expect(report.warnings).toEqual([
        expect.stringContaining('it imports `@acme/ports`, which the migration cannot find, so'),
      ]);
    });
  });
});

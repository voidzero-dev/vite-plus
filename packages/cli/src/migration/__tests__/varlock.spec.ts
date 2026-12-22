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

import {
  detectVarlockProject,
  migrateVarlockToVitePlus,
  removeVarlockVitePlugin,
} from '../migrator/varlock.ts';
import { createMigrationReport } from '../report.ts';

const VITE_CONFIG = `import { defineConfig } from 'vite';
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

/** The warning for a config whose `root` has no schema. */
function noSchemaWarning(root: string): string {
  return `Kept varlockVitePlugin(...) in vite.config.ts: Vite+ adds its varlock integration only when the root or the \`envDir\` of the config has .env.schema, or a package.json with \`varlock.loadPath\`, and ${root} has neither. The call stays the only integration. To move it to Vite+, run \`vp dotenv init\` in that directory, then \`vp migrate\` again.`;
}

/** The warning for a config whose `option` the migration cannot read. */
function unreadableWarning(option: string): string {
  return `Kept varlockVitePlugin(...) in vite.config.ts: the migration cannot read \`${option}\` of the config, so it cannot tell if Vite+ adds its varlock integration. Vite+ adds it when the root has .env.schema and \`dotenv.schema\` is not false. If it does, remove the call.`;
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

describe('removeVarlockVitePlugin', () => {
  it('removes the plugin call and its import', () => {
    expect(removeVarlockVitePlugin('vite.config.ts', VITE_CONFIG)).toEqual({
      source: `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [
    react(),
  ],
});
`,
      removed: 1,
      kept: 0,
    });
  });

  it('keeps the list punctuation on one line', () => {
    const imports = "import { varlockVitePlugin } from '@varlock/vite-integration';\n";
    expect(
      removeVarlockVitePlugin(
        'a.ts',
        `${imports}export default { plugins: [a(), varlockVitePlugin()] };\n`,
      ).source,
    ).toBe('export default { plugins: [a()] };\n');
    expect(
      removeVarlockVitePlugin(
        'a.ts',
        `${imports}export default { plugins: [varlockVitePlugin(), a()] };\n`,
      ).source,
    ).toBe('export default { plugins: [a()] };\n');
    expect(
      removeVarlockVitePlugin(
        'a.ts',
        `${imports}export default { plugins: [varlockVitePlugin()] };\n`,
      ).source,
    ).toBe('export default {};\n');
  });

  it('removes the plugins property when no plugin is left', () => {
    const source = `import { varlockVitePlugin } from '@varlock/vite-integration';
export default defineConfig({
  plugins: [varlockVitePlugin()],
  server: { port: 3000 },
});
`;
    expect(removeVarlockVitePlugin('vite.config.ts', source).source).toBe(
      'export default defineConfig({\n  server: { port: 3000 },\n});\n',
    );
  });

  it('follows an aliased import and keeps other imports from the package', () => {
    const source = `import { varlockVitePlugin as varlock, buildErrorPageHtml } from '@varlock/vite-integration';
export default { plugins: [varlock()], html: buildErrorPageHtml };
`;
    expect(removeVarlockVitePlugin('vite.config.ts', source).source).toBe(
      `import { buildErrorPageHtml } from '@varlock/vite-integration';
export default { html: buildErrorPageHtml };
`,
    );
  });

  it('keeps a call with options and its import', () => {
    const source = VITE_CONFIG.replace(
      'varlockVitePlugin()',
      "varlockVitePlugin({ ssrInjectMode: 'resolved-env' })",
    );
    expect(removeVarlockVitePlugin('vite.config.ts', source)).toEqual({
      source,
      removed: 0,
      kept: 1,
    });
  });

  it('removes a call whose only option is ssrInjectMode, and returns its options', () => {
    const source = VITE_CONFIG.replace(
      'varlockVitePlugin()',
      "varlockVitePlugin({ ssrInjectMode: 'resolved-env' })",
    );
    expect(removeVarlockVitePlugin('vite.config.ts', source, { moveOptions: true })).toEqual({
      source: removeVarlockVitePlugin('vite.config.ts', VITE_CONFIG).source,
      removed: 1,
      kept: 0,
      dotenvOptions: "{ ssrInjectMode: 'resolved-env' }",
    });
  });

  it('removes a call with an empty options object', () => {
    const source = VITE_CONFIG.replace('varlockVitePlugin()', 'varlockVitePlugin({})');
    expect(removeVarlockVitePlugin('vite.config.ts', source)).toMatchObject({
      removed: 1,
      kept: 0,
    });
  });

  it('keeps calls with options that dotenv cannot take', () => {
    for (const options of [
      '{ ssrInjectMode: mode }',
      "{ ssrInjectMode: 'resolved-env', ...rest }",
      "{ ['ssrInjectMode']: 'resolved-env' }",
      'options',
    ]) {
      const source = VITE_CONFIG.replace('varlockVitePlugin()', `varlockVitePlugin(${options})`);
      expect(removeVarlockVitePlugin('vite.config.ts', source, { moveOptions: true })).toEqual({
        source,
        removed: 0,
        kept: 1,
      });
    }
  });

  it('keeps all calls when their options differ', () => {
    const imports = "import { varlockVitePlugin } from '@varlock/vite-integration';\n";
    for (const plugins of [
      "[varlockVitePlugin({ ssrInjectMode: 'resolved-env' }), varlockVitePlugin({ ssrInjectMode: 'auto-load' })]",
      // A call without options would take the options of the other.
      "[varlockVitePlugin({ ssrInjectMode: 'resolved-env' }), varlockVitePlugin()]",
    ]) {
      const source = `${imports}export default { plugins: ${plugins} };\n`;
      expect(removeVarlockVitePlugin('vite.config.ts', source, { moveOptions: true })).toEqual({
        source,
        removed: 0,
        kept: 2,
      });
    }
  });

  it('keeps calls under a condition', () => {
    const imports = "import { varlockVitePlugin } from '@varlock/vite-integration';\n";
    for (const config of [
      // Moving the options would apply them to staging builds too.
      `defineConfig(({ mode }) => ({
  plugins: mode === 'production'
    ? [varlockVitePlugin({ ssrInjectMode: 'resolved-env' })]
    : [varlockVitePlugin()],
}))`,
      `defineConfig(({ mode }) => ({
  plugins: mode === 'production' ? [varlockVitePlugin()] : [],
}))`,
      `defineConfig(({ mode }) => {
  if (mode === 'production') {
    return { plugins: [varlockVitePlugin()] };
  }
  return {};
})`,
    ]) {
      const source = `${imports}export default ${config};\n`;
      expect(
        removeVarlockVitePlugin('vite.config.ts', source, { moveOptions: true }),
      ).toMatchObject({ source, removed: 0 });
    }
  });

  it('keeps a call outside the plugins list of the config, and the other calls', () => {
    const source = `import { varlockVitePlugin } from '@varlock/vite-integration';
const extra = [varlockVitePlugin()];
export default defineConfig({ plugins: [varlockVitePlugin()] });
`;
    expect(removeVarlockVitePlugin('vite.config.ts', source)).toEqual({
      source,
      removed: 0,
      kept: 2,
    });
  });

  it('keeps the import for a use other than a call', () => {
    const source = `import { varlockVitePlugin } from '@varlock/vite-integration';
const plugin = varlockVitePlugin;
export default defineConfig({ plugins: [plugin()] });
`;
    expect(removeVarlockVitePlugin('vite.config.ts', source)).toEqual({
      source,
      removed: 0,
      kept: 1,
    });
  });

  it('removes calls in two plugin lists of one config with the same options', () => {
    const source = `import { varlockVitePlugin } from '@varlock/vite-integration';
export default defineConfig({
  plugins: [varlockVitePlugin({ ssrInjectMode: 'resolved-env' })],
  worker: { plugins: () => [] },
});
`;
    expect(removeVarlockVitePlugin('vite.config.ts', source, { moveOptions: true })).toEqual({
      source: `export default defineConfig({
  worker: { plugins: () => [] },
});
`,
      removed: 1,
      kept: 0,
      dotenvOptions: "{ ssrInjectMode: 'resolved-env' }",
    });
  });

  it('puts varlock/auto-load in place of the import when the config reads varlock/env', () => {
    const source = `import { defineConfig } from 'vite-plus';
import { varlockVitePlugin } from "@varlock/vite-integration";
import { ENV } from 'varlock/env';

export default defineConfig({
  plugins: [varlockVitePlugin()],
  server: { port: ENV.PORT },
});
`;
    expect(removeVarlockVitePlugin('vite.config.ts', source).source)
      .toBe(`import { defineConfig } from 'vite-plus';
import "varlock/auto-load";
import { ENV } from 'varlock/env';

export default defineConfig({
  server: { port: ENV.PORT },
});
`);
    // A config that already loads the schema, or reads only types, needs no import.
    for (const other of [
      `${source}import 'varlock/auto-load';\n`,
      source.replace("import { ENV } from 'varlock/env'", "import type { ENV } from 'varlock/env'"),
    ]) {
      expect(removeVarlockVitePlugin('vite.config.ts', other).source).not.toContain(
        'import "varlock/auto-load"',
      );
    }
  });
});

describe('migrateVarlockToVitePlus', () => {
  let dir: string;

  function write(file: string, content: string): void {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }

  function read(file: string): string {
    return fs.readFileSync(path.join(dir, file), 'utf8');
  }

  /** Run the migration and return its warnings. */
  function migrate(): Array<string> {
    const report = createMigrationReport();
    migrateVarlockToVitePlus(dir, undefined, report);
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
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-migrate-varlock-'));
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
      `varlock ^1.10.0 in package.json allows versions that this version of Vite+ does not support (${supportedVarlockRange()}). Run \`vp add varlock@${supportedVarlockRange()}\`.`,
    ]);
  });

  it('names the add command for the root of a pnpm workspace', () => {
    packageJson({ dependencies: { varlock: '^1.10.0' }, devDependencies: { vite: '^7.0.0' } });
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
      `varlock ^1.10.0 in package.json allows versions that this version of Vite+ does not support (${supported}). Run \`vp add -w varlock@${supported}\`.`,
      `varlock ^1.10.0 in apps/web/package.json allows versions that this version of Vite+ does not support (${supported}). Run \`vp add varlock@${supported}\`.`,
    ]);
  });

  it('cleans the dependencies of a workspace in one run', () => {
    // The root declares the integration, and only the config of a package uses it.
    fs.rmSync(path.join(dir, 'vite.config.ts'));
    fs.rmSync(path.join(dir, '.env.schema'));
    write('apps/web/package.json', '{ "name": "web", "private": true }\n');
    write('apps/web/vite.config.mjs', VITE_CONFIG);
    write('apps/web/.env.schema', 'APP_ENV=development\n');
    const run = () => {
      const report = createMigrationReport();
      const result = migrateVarlockToVitePlus(dir, [{ name: 'web', path: 'apps/web' }], report);
      return { ...result, warnings: report.warnings };
    };

    expect(run()).toEqual({ changed: true, dependencyChanged: true, warnings: [] });

    expect(read('apps/web/vite.config.mjs')).not.toContain('varlock');
    const manifest = read('package.json');
    expect(readJsonFile(path.join(dir, 'package.json'))).toEqual({
      name: 'app',
      private: true,
      dependencies: { varlock: supportedVarlockRange() },
      devDependencies: { vite: '^7.0.0' },
    });
    expect(detectVarlockProject(dir, [{ name: 'web', path: 'apps/web' }])).toBe(false);

    // A second run has nothing to do.
    expect(run()).toEqual({ changed: false, dependencyChanged: false, warnings: [] });
    expect(read('package.json')).toBe(manifest);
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

    expect(read('vite.config.ts')).toBe(`import { defineConfig } from 'vite';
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

  it('moves options that span lines as one line, in an arrow callback config', () => {
    write(
      'vite.config.ts',
      `import { defineConfig } from 'vite';
import { varlockVitePlugin } from '@varlock/vite-integration';

export default defineConfig(() => ({
  plugins: [
    varlockVitePlugin({
      ssrInjectMode: "auto-load",
    }),
  ],
}));
`,
    );

    migrateVarlockToVitePlus(dir);

    expect(read('vite.config.ts')).toBe(`import { defineConfig } from 'vite';

export default defineConfig(() => ({
  dotenv: { ssrInjectMode: "auto-load" },
}));
`);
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
      'Kept varlockVitePlugin(...) in vite.config.ts: Vite+ adds the varlock integration itself, so both would run. The migration moves the calls only when each one is an item of the `plugins` list of the config and all pass the same options, with `ssrInjectMode` as the only one. Move `ssrInjectMode` to `dotenv: { ssrInjectMode }` and remove the calls, or set `dotenv: { schema: false }` to keep only yours.',
      'Kept the @varlock/vite-integration dependency in package.json: vite.config.ts still uses it.',
    ]);
  });

  it('keeps the plugin when the config does not export the Vite+ defineConfig', () => {
    const plain = `import { varlockVitePlugin } from '@varlock/vite-integration';

export default { plugins: [varlockVitePlugin()] };
`;
    for (const [config, extra] of [
      [plain, {}],
      [VITE_CONFIG.replace("from 'vite'", "from 'vite-plugin-helpers'"), {}],
      // The import rewrite keeps `vite` imports of a package that runs vite.
      [VITE_CONFIG, { dependencies: { varlock: supportedVarlockRange(), vite: '^7.0.0' } }],
      [VITE_CONFIG, { name: 'vite-plugin-env' }],
      [VITE_CONFIG.replace('export default defineConfig(', 'export default withBase('), {}],
    ] as const) {
      packageJson(extra);
      write('vite.config.ts', config);
      const report = createMigrationReport();

      migrateVarlockToVitePlus(dir, undefined, report);

      expect(read('vite.config.ts')).toBe(config);
      expect(report.warnings[0]).toBe(
        'Kept varlockVitePlugin(...) in vite.config.ts: Vite+ adds its varlock integration only to `export default defineConfig(...)` from `vite-plus`, and this config exports something else. To switch, export the config through `defineConfig` and remove the call.',
      );
    }
  });

  it('removes the plugin from a config that exports defineConfig from vite-plus or vitest/config', () => {
    const assigned = VITE_CONFIG.replace(
      'export default defineConfig(',
      'const config = defineConfig(',
    );
    for (const config of [
      VITE_CONFIG.replace("from 'vite'", "from 'vite-plus'"),
      VITE_CONFIG.replace("from 'vite'", "from 'vitest/config'"),
      `${assigned}export default config;\n`,
      `${assigned}export { config as default };\n`,
    ]) {
      write('vite.config.ts', config);

      migrateVarlockToVitePlus(dir);

      expect(read('vite.config.ts'), config).not.toContain('varlock');
    }
  });

  describe('a project where Vite+ does not add its integration', () => {
    it('keeps the plugin when the root of the config has no schema', () => {
      fs.rmSync(path.join(dir, '.env.schema'));
      expectUnchanged(VITE_CONFIG, [noSchemaWarning('the project directory'), KEPT_DEPENDENCY]);
      expect(detectVarlockProject(dir)).toBe(true);

      // The schema of the project directory does not count for another root.
      write('.env.schema', 'APP_ENV=development\n');
      expectUnchanged(VITE_CONFIG.replace('plugins:', "root: 'app',\n  plugins:"), [
        noSchemaWarning('app'),
        KEPT_DEPENDENCY,
      ]);
    });

    it('removes the plugin when the root of the config has a schema', () => {
      const report = createMigrationReport();
      for (const [root, setup] of [
        ["'app'", () => write('app/.env.schema', 'APP_ENV=development\n')],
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
        ["root: path.join(import.meta.dirname, 'app'),", 'root'],
        ['dotenv: dotenvOptions,', 'dotenv'],
        ['dotenv: { schema: useVarlock },', 'dotenv'],
        ['dotenv: { ...dotenvOptions },', 'dotenv'],
      ] as const) {
        expectUnchanged(VITE_CONFIG.replace('plugins:', `${properties}\n  plugins:`), [
          unreadableWarning(option),
          KEPT_DEPENDENCY,
        ]);
        expect(detectVarlockProject(dir)).toBe(true);
      }
      // A spread after the plugins can set both options.
      expectUnchanged(VITE_CONFIG.replace('  ],\n});', '  ],\n  ...base,\n});'), [
        unreadableWarning('dotenv'),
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
    const AUTO_LOAD = "import 'varlock/auto-load';";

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
        },
        {
          name: 'a local module reads process.env',
          properties: 'server: { port },',
          imports: "import { port } from './ports.ts';\n",
          modules: { 'ports.ts': 'export const port = Number(process.env.APP_PORT ?? 3000);\n' },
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
        },
      ])('keeps the value when $name', { timeout: 30_000 }, ({ properties, imports, modules }) => {
        for (const [file, content] of Object.entries(modules)) {
          write(file, content);
        }
        write('vite.config.ts', configWithPlugin(properties, imports));
        expect(resolvedPort()).toBe(5432);

        expect(migrate()).toEqual([]);

        expect(read('vite.config.ts')).not.toContain('@varlock/vite-integration');
        expect(resolvedPort()).toBe(5432);
      });
    });

    it('puts varlock/auto-load in place of the import for each read of a loaded variable', () => {
      write('.env.local', 'EXTRA_PORT=4000\n');
      for (const properties of [
        'server: { port: Number(process.env.APP_PORT) },',
        "server: { port: Number(process.env['APP_PORT']) },",
        'server: { port: Number(process.env?.APP_PORT) },',
        'server: { port: Number(import.meta.env.APP_PORT) },',
        // An env file next to the schema sets a variable that varlock loads too.
        'server: { port: Number(process.env.EXTRA_PORT) },',
      ]) {
        write('vite.config.ts', configWithPlugin(properties));

        expect(migrate()).toEqual([]);

        expect(read('vite.config.ts')).toBe(
          `${AUTO_LOAD}\nimport { defineConfig } from 'vite-plus';\n\nexport default defineConfig({\n  ${properties}\n});\n`,
        );
      }
    });

    it('resolves local modules as TypeScript does', () => {
      const imports = "import { port } from './config';\n";
      write('config/index.ts', "export { port } from './env.js';\n");
      write('config/env.ts', "export { port } from '../ports';\n");
      write('ports.mts', 'export const port = Number(process.env.APP_PORT);\n');
      write('vite.config.ts', configWithPlugin('server: { port },', imports));

      expect(migrate()).toEqual([]);

      expect(read('vite.config.ts')).toContain(`${AUTO_LOAD}\n${imports}`);
    });

    it('follows a destructured read', () => {
      write(
        'vite.config.ts',
        configWithPlugin('server: { port: Number(APP_PORT) },').replace(
          'export default',
          'const { APP_PORT, CI } = process.env;\n\nexport default',
        ),
      );

      expect(migrate()).toEqual([]);

      expect(read('vite.config.ts')).toContain(AUTO_LOAD);
    });

    it('adds no import when the config reads only other variables', () => {
      write('ports.ts', 'export const port = process.env.CI ? 4000 : 3000;\n');
      write(
        'vite.config.ts',
        configWithPlugin(
          'server: { port, open: !process.env.CI },',
          "import { port } from './ports.ts';\n",
        ).replace('export default', 'const { NODE_ENV } = process.env;\n\nexport default'),
      );

      expect(migrate()).toEqual([]);

      expect(read('vite.config.ts')).not.toContain('varlock');
    });

    it('adds the import with a warning when it cannot tell what the config reads', () => {
      write('names.ts', "export const port = Number(process.env[['APP', 'PORT'].join('_')]);\n");
      for (const [source, reason] of [
        [
          configWithPlugin('server: { port: Number(process.env[name]) },'),
          'vite.config.ts reads `process.env` with a computed key',
        ],
        [
          configWithPlugin('server: { port },', "import { port } from './names.ts';\n"),
          'names.ts reads `process.env` with a computed key',
        ],
        [
          configWithPlugin('define: { env: JSON.stringify({ ...process.env }) },'),
          'vite.config.ts uses the whole `process.env` object',
        ],
        [
          configWithPlugin('server: { port: Number(PORTS.APP_PORT) },').replace(
            'export default',
            'const { ...PORTS } = process.env;\n\nexport default',
          ),
          'vite.config.ts uses the whole `process.env` object',
        ],
        [
          configWithPlugin(
            'server: { port: Number(loadEnv("development", ".", "").APP_PORT) },',
          ).replace(
            "import { defineConfig } from 'vite-plus'",
            "import { defineConfig, loadEnv } from 'vite-plus'",
          ),
          'vite.config.ts calls `loadEnv`',
        ],
      ] as const) {
        write('vite.config.ts', source);

        expect(migrate()).toEqual([
          `Added \`import 'varlock/auto-load'\` to vite.config.ts: ${reason}, so the migration cannot tell if the config reads values of .env.schema before Vite+ loads them. The import loads them first, as the import of @varlock/vite-integration did. Remove it if the config reads none.`,
        ]);

        expect(read('vite.config.ts')).toContain(AUTO_LOAD);
        expect(read('vite.config.ts')).not.toContain('varlockVitePlugin');
      }
    });

    it('warns when the schema imports files that can declare the variable', () => {
      write(
        '.env.schema',
        '# @defaultSensitive=false\n# @import(./.env.shared)\n# ---\n\nAPP_PORT=5432\n',
      );
      write('vite.config.ts', configWithPlugin('server: { open: !process.env.CI },'));

      expect(migrate()).toEqual([
        expect.stringContaining(
          'vite.config.ts reads `process.env.CI`, and an env file imports other files, which can declare it, so the migration cannot tell',
        ),
      ]);

      expect(read('vite.config.ts')).toContain(AUTO_LOAD);
    });

    it('stops at 100 local modules, with a warning', () => {
      for (let index = 0; index < 100; index++) {
        write(`chain/m${index}.ts`, `export * from './m${index + 1}.ts';\n`);
      }
      write('chain/m100.ts', 'export const port = Number(process.env.APP_PORT);\n');
      write(
        'vite.config.ts',
        configWithPlugin('server: { port },', "import { port } from './chain/m0.ts';\n"),
      );

      expect(migrate()).toEqual([
        expect.stringContaining('vite.config.ts imports more than 100 local modules, so'),
      ]);

      expect(read('vite.config.ts')).toContain(AUTO_LOAD);
    });

    it('keeps an import of the integration that has another use', () => {
      const source = configWithPlugin('server: { port: Number(process.env.APP_PORT) },').replace(
        '{ varlockVitePlugin }',
        '{ varlockVitePlugin, other }',
      );
      write('vite.config.ts', `${source}\nconsole.log(other);\n`);

      expect(migrate()).toEqual([
        'Kept the @varlock/vite-integration dependency in package.json: vite.config.ts still uses it.',
      ]);

      // The import that stays loads the values, as before.
      expect(read('vite.config.ts')).not.toContain('auto-load');
    });
  });
});

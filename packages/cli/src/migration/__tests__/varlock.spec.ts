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

  it('keeps a second call with different options', () => {
    const source = `import { varlockVitePlugin } from '@varlock/vite-integration';
export default {
  plugins: [varlockVitePlugin({ ssrInjectMode: 'resolved-env' }), varlockVitePlugin({ ssrInjectMode: 'auto-load' })],
};
`;
    expect(removeVarlockVitePlugin('vite.config.ts', source, { moveOptions: true })).toEqual({
      source: `import { varlockVitePlugin } from '@varlock/vite-integration';
export default {
  plugins: [varlockVitePlugin({ ssrInjectMode: 'auto-load' })],
};
`,
      removed: 1,
      kept: 1,
      dotenvOptions: "{ ssrInjectMode: 'resolved-env' }",
    });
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

  function packageJson(extra: JsonObject = {}): void {
    write(
      'package.json',
      `${JSON.stringify(
        {
          name: 'app',
          private: true,
          dependencies: { varlock: '^1.25.0' },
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
      dependencies: { varlock: '^1.25.0' },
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
      'Kept varlockVitePlugin(...) in vite.config.ts: Vite+ adds the varlock integration itself, so both would run. Move `ssrInjectMode` to `dotenv: { ssrInjectMode }` and remove the call, or set `dotenv: { schema: false }` to keep only yours.',
      'Kept the @varlock/vite-integration dependency in package.json: vite.config.ts still uses it.',
    ]);
  });
});

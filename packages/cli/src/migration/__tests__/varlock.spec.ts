import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveVarlockPackage } from '../../dotenv/varlock.ts';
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
          dependencies: { varlock: '^1.20.0' },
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

  it('moves the setup to Vite+ and removes the varlock dependencies', () => {
    expect(detectVarlockProject(dir)).toBe(true);
    const report = createMigrationReport();

    expect(migrateVarlockToVitePlus(dir, undefined, report)).toEqual({
      changed: true,
      dependencyRemoved: true,
    });

    expect(read('vite.config.ts')).not.toContain('varlock');
    // The types also cover vite-plus/dotenv; sensitivity and environment stay as they were.
    expect(read('.env.schema')).toBe(
      '# @defaultSensitive=false @currentEnv=$APP_ENV\n# @plugin(vite-plus) @generateVitePlusTypes(path=env.d.ts)\n# ---\nAPP_ENV=development\n',
    );
    const pkg = readJsonFile(path.join(dir, 'package.json'));
    expect(pkg).not.toHaveProperty('dependencies');
    expect(pkg).toMatchObject({ devDependencies: { vite: '^7.0.0' } });
    expect(report.varlockMigrated).toBe(true);
    expect(report.warnings).toEqual([]);
    expect(detectVarlockProject(dir)).toBe(false);
  });

  it('keeps varlock for code that imports it, but not for its generated types', () => {
    write('src/env.ts', "export { ENV } from 'varlock/env';\n");
    write('env.d.ts', "import { ENV as _ENV } from 'varlock/env';\n");
    const report = createMigrationReport();

    migrateVarlockToVitePlus(dir, undefined, report);

    const pkg = readJsonFile(path.join(dir, 'package.json'));
    expect(pkg).toMatchObject({ dependencies: { varlock: '^1.20.0' } });
    expect(pkg.devDependencies).not.toHaveProperty('@varlock/vite-integration');
    expect(report.warnings).toEqual([
      `Kept the varlock dependency in package.json: src/env.ts still uses it. Keep it at ${resolveVarlockPackage().version}, the version that Vite+ bundles.`,
    ]);
  });

  it('keeps varlock for a framework component that imports it', () => {
    write('src/App.vue', "<script setup>\nimport { ENV } from 'varlock/env';\n</script>\n");
    const report = createMigrationReport();

    migrateVarlockToVitePlus(dir, undefined, report);

    expect(report.warnings).toEqual([
      expect.stringContaining(
        'Kept the varlock dependency in package.json: src/App.vue still uses it.',
      ),
    ]);
  });

  it('keeps varlock for scripts that run its CLI and for varlock plugins', () => {
    packageJson({ scripts: { start: 'varlock run -- node server.js' } });
    const report = createMigrationReport();
    migrateVarlockToVitePlus(dir, undefined, report);
    expect(report.warnings).toEqual([
      expect.stringContaining(
        'Kept the varlock dependency in package.json: `scripts` in package.json still uses it.',
      ),
    ]);

    packageJson();
    write('.husky/pre-commit', 'npx varlock load\n');
    const hook = createMigrationReport();
    migrateVarlockToVitePlus(dir, undefined, hook);
    expect(hook.warnings).toEqual([
      expect.stringContaining(
        'Kept the varlock dependency in package.json: .husky/pre-commit still uses it.',
      ),
    ]);
    fs.rmSync(path.join(dir, '.husky'), { recursive: true });

    packageJson({ dependencies: { varlock: '^1.20.0', '@varlock/1password-plugin': '^1.0.0' } });
    const second = createMigrationReport();
    migrateVarlockToVitePlus(dir, undefined, second);
    expect(second.warnings).toEqual([
      expect.stringContaining(
        'Kept the varlock dependency in package.json: @varlock/1password-plugin needs it.',
      ),
    ]);
  });

  it('warns about a plugin call with options and keeps the integration', () => {
    write(
      'vite.config.ts',
      VITE_CONFIG.replace(
        'varlockVitePlugin()',
        "varlockVitePlugin({ ssrInjectMode: 'resolved-env' })",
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
      'Kept varlockVitePlugin(...) in vite.config.ts: Vite+ adds the varlock integration without options, so both would run. Remove the call, or set `dotenv: { schema: false }` to keep only yours.',
      'Kept the @varlock/vite-integration dependency in package.json: vite.config.ts still uses it.',
    ]);
  });
});

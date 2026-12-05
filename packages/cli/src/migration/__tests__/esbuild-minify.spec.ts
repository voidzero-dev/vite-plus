import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { log as promptLog, select as promptSelect } from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@voidzero-dev/vite-plus-prompts', async (importOriginal) => {
  const mod = await importOriginal<{
    select: typeof promptSelect;
    log: typeof promptLog;
  }>();
  return {
    ...mod,
    select: vi.fn<typeof mod.select>(),
    log: { ...mod.log, info: vi.fn<typeof mod.log.info>(), warn: vi.fn<typeof mod.log.warn>() },
  };
});

import type { JsonObject } from '../../utils/json.ts';
import { readJsonFile } from '../../utils/json.ts';
import { resolvedEsbuildMinifiers } from '../compat/esbuild-minify.ts';
import type { EsbuildMinifierPlan } from '../migrator/esbuild-minify.ts';
import {
  confirmEsbuildMinifierMigration,
  detectEsbuildMinifiers,
  ESBUILD_DEPENDENCY_RANGE,
  migrateEsbuildMinifiers,
  warnUnhandledEsbuildMinifiers,
} from '../migrator/esbuild-minify.ts';
import { createMigrationReport } from '../report.ts';
import { fixtureObject, fixtureString } from './fixture-json.ts';

const mockSelect = vi.mocked(promptSelect);
const mockInfo = vi.mocked(promptLog.info);

let rootDir: string;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-esbuild-minify-'));
  mockSelect.mockReset();
  mockInfo.mockReset();
});

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function writeProject(
  config: string,
  options: { file?: string; packageJson?: JsonObject } = {},
): string {
  fs.writeFileSync(
    path.join(rootDir, 'package.json'),
    JSON.stringify(options.packageJson ?? { name: 'app', devDependencies: { vite: '^7.3.0' } }),
  );
  fs.writeFileSync(path.join(rootDir, options.file ?? 'vite.config.ts'), config);
  return rootDir;
}

function readConfig(file = 'vite.config.ts'): string {
  return fs.readFileSync(path.join(rootDir, file), 'utf8');
}

function migrate(config: string, options: { file?: string; keepEsbuild?: boolean } = {}) {
  writeProject(config, options);
  const report = createMigrationReport();
  migrateEsbuildMinifiers(rootDir, rootDir, options.keepEsbuild ?? false, report);
  return { config: readConfig(options.file), report };
}

describe('migrateEsbuildMinifiers', () => {
  it('switches a literal esbuild minifier to Oxc and keeps comments', () => {
    const { config, report } = migrate(`import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    // keep this comment
    minify: 'esbuild', // and this one
    sourcemap: true,
  },
});
`);

    expect(config).toBe(`import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    // keep this comment
    minify: true, // and this one
    sourcemap: true,
  },
});
`);
    expect(report.switchedEsbuildMinifierConfigCount).toBe(1);
    expect(report.switchedEsbuildMinifiers).toEqual(['minify']);
    expect(report.warnings).toEqual([]);
  });

  it.each([
    [
      'quoted keys and a const assertion',
      `import { defineConfig } from 'vite-plus';
export default defineConfig({ 'build': { "minify": 'esbuild' as const } });
`,
      `import { defineConfig } from 'vite-plus';
export default defineConfig({ 'build': { "minify": true } });
`,
    ],
    [
      'a plain object with satisfies',
      `import type { UserConfig } from 'vite';
export default { build: { minify: "esbuild" } } satisfies UserConfig;
`,
      `import type { UserConfig } from 'vite';
export default { build: { minify: true } } satisfies UserConfig;
`,
    ],
    [
      'a config function',
      `import { defineConfig } from 'vite';
export default defineConfig(({ mode }) => ({ base: mode, build: { minify: 'esbuild' } }));
`,
      `import { defineConfig } from 'vite';
export default defineConfig(({ mode }) => ({ base: mode, build: { minify: true } }));
`,
    ],
    [
      'an exported constant',
      `import { defineConfig } from 'vite';
const config = defineConfig({ build: { minify: 'esbuild' } });
export default config;
`,
      `import { defineConfig } from 'vite';
const config = defineConfig({ build: { minify: true } });
export default config;
`,
    ],
    [
      'a spread before the build options',
      `import { defineConfig } from 'vite';
const shared = { server: { port: 3000 } };
export default defineConfig({ ...shared, build: { ...{ outDir: 'out' }, minify: 'esbuild' } });
`,
      `import { defineConfig } from 'vite';
const shared = { server: { port: 3000 } };
export default defineConfig({ ...shared, build: { ...{ outDir: 'out' }, minify: true } });
`,
    ],
  ])('switches the minifier in %s', (_name, input, expected) => {
    expect(migrate(input).config).toBe(expected);
  });

  it('switches CSS and environment minifiers', () => {
    const { config, report } = migrate(`export default {
  build: { cssMinify: 'esbuild' },
  environments: { ssr: { build: { minify: 'esbuild' } } },
};
`);

    expect(config).toBe(`export default {
  build: { cssMinify: true },
  environments: { ssr: { build: { minify: true } } },
};
`);
    expect(report.switchedEsbuildMinifiers).toEqual(['minify', 'cssMinify']);
  });

  it('switches a CommonJS config', () => {
    const { config } = migrate(
      `const { defineConfig } = require('vite');
module.exports = { build: { minify: 'esbuild' } };
`,
      { file: 'vite.config.cjs' },
    );

    expect(config).toContain('minify: true');
  });

  it.each([
    [
      'an argument of an unknown helper',
      `function createConfig(options) { return options; }
export default createConfig({ build: { minify: 'esbuild' } });
`,
    ],
    [
      'a spread that can override build',
      `import { defineConfig } from 'vite';
import base from './base';
export default defineConfig({ build: { minify: 'esbuild' }, ...base });
`,
    ],
    [
      'a spread after the minifier',
      `const extra = {};
export default { build: { minify: 'esbuild', ...extra } };
`,
    ],
    [
      'a computed key',
      `const key = 'build';
export default { [key]: { minify: 'esbuild' } };
`,
    ],
    [
      'a defineConfig that is not from Vite',
      `import { defineConfig } from './config';
export default defineConfig({ build: { minify: 'esbuild' } });
`,
    ],
  ])('leaves %s unchanged', (_name, input) => {
    const { config, report } = migrate(input);

    expect(config).toBe(input);
    expect(report.switchedEsbuildMinifierConfigCount).toBe(0);
    expect(detectEsbuildMinifiers([rootDir], rootDir).size).toBe(0);
  });

  it('does not warn for a computed boolean minifier', () => {
    const input = `export default { build: { minify: process.env.MINIFY === 'true' } };
`;
    const { config, report } = migrate(input);

    expect(config).toBe(input);
    expect(report.warnings).toEqual([]);
  });

  it('warns for a computed minifier that can select esbuild', () => {
    const input = `import { defineConfig } from 'vite';
export default defineConfig(({ mode }) => ({
  build: { minify: mode === 'legacy' ? 'esbuild' : true },
}));
`;
    const { config, report } = migrate(input);

    expect(config).toBe(input);
    expect(report.warnings).toEqual([
      expect.stringContaining(
        "vite.config.ts: esbuild minification (`build.minify: 'esbuild'`) needs the `esbuild` package",
      ),
    ]);
  });

  it('warns that Oxc does not apply esbuild minify settings', () => {
    const { config, report } = migrate(`export default {
  esbuild: { jsx: 'automatic', drop: ['console'], mangleProps: /_$/ },
  build: { minify: 'esbuild' },
};
`);

    expect(config).toContain('minify: true');
    expect(report.warnings).toEqual([
      expect.stringContaining(
        'vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`, `esbuild.mangleProps`)',
      ),
    ]);
  });

  it('warns about unknown esbuild settings only when the JS minifier switches', () => {
    const settings = `const esbuildOptions = {};
export default { esbuild: esbuildOptions, build: { MINIFIER: 'esbuild' } };
`;

    expect(migrate(settings.replace('MINIFIER', 'cssMinify')).report.warnings).toEqual([]);
    expect(migrate(settings.replace('MINIFIER', 'minify')).report.warnings).toEqual([
      expect.stringContaining('the settings in the `esbuild` option'),
    ]);
  });

  it('adds esbuild to devDependencies when the user keeps it', () => {
    const input = `export default { build: { minify: 'esbuild' } };
`;
    writeProject(input, {
      packageJson: { name: 'app', devDependencies: { vite: '^7.3.0', typescript: '^5.9.0' } },
    });
    const report = createMigrationReport();

    migrateEsbuildMinifiers(rootDir, rootDir, true, report);

    expect(readConfig()).toBe(input);
    expect(readJsonFile(path.join(rootDir, 'package.json'))).toEqual({
      name: 'app',
      devDependencies: { vite: '^7.3.0', typescript: '^5.9.0', esbuild: ESBUILD_DEPENDENCY_RANGE },
    });
    expect(report.addedEsbuildDependency).toBe(true);
    expect(report.switchedEsbuildMinifierConfigCount).toBe(0);
  });

  it('inserts esbuild in order when devDependencies are sorted', () => {
    writeProject(`export default { build: { minify: 'esbuild' } };\n`, {
      packageJson: { devDependencies: { typescript: '^5.9.0', vite: '^7.3.0' } },
    });

    migrateEsbuildMinifiers(rootDir, rootDir, true);

    expect(
      Object.keys(
        fixtureObject(readJsonFile(path.join(rootDir, 'package.json')), 'devDependencies'),
      ),
    ).toEqual(['esbuild', 'typescript', 'vite']);
  });

  it('leaves projects that already declare esbuild unchanged', () => {
    const input = `export default { build: { minify: 'esbuild' } };
`;
    writeProject(input, {
      packageJson: { devDependencies: { esbuild: '^0.27.0', vite: '^7.3.0' } },
    });
    const report = createMigrationReport();

    migrateEsbuildMinifiers(rootDir, rootDir, false, report);

    expect(readConfig()).toBe(input);
    expect(detectEsbuildMinifiers([rootDir], rootDir).size).toBe(0);
    expect(report.warnings).toEqual([]);
  });

  it('checks esbuild in the workspace root for a workspace package', () => {
    fs.writeFileSync(
      path.join(rootDir, 'package.json'),
      JSON.stringify({ devDependencies: { esbuild: '^0.28.0' } }),
    );
    const packageDir = path.join(rootDir, 'packages', 'app');
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'app' }));
    fs.writeFileSync(
      path.join(packageDir, 'vite.config.ts'),
      `export default { build: { minify: 'esbuild' } };\n`,
    );

    expect(detectEsbuildMinifiers([rootDir, packageDir], rootDir).size).toBe(0);
  });
});

describe('detectEsbuildMinifiers', () => {
  it('records the literal options and esbuild settings for each project', () => {
    writeProject(`export default {
  esbuild: { pure: ['console.log'] },
  build: { minify: 'esbuild', cssMinify: 'lightningcss' },
  environments: { client: { build: { cssMinify: 'esbuild' } } },
};
`);

    expect(detectEsbuildMinifiers([rootDir], rootDir)).toEqual(
      new Map([
        [
          rootDir,
          {
            configPath: path.join(rootDir, 'vite.config.ts'),
            options: new Set(['minify', 'cssMinify']),
            paths: ['build.minify', 'environments.client.build.cssMinify'],
            esbuildSettings: ['pure'],
          },
        ],
      ]),
    );
  });
});

function detectDropConsoleProject(): EsbuildMinifierPlan['projects'] {
  writeProject(`export default {
  esbuild: { drop: ['console'] },
  build: { minify: 'esbuild' },
};
`);
  return detectEsbuildMinifiers([rootDir], rootDir);
}

describe('confirmEsbuildMinifierMigration', () => {
  it('does not ask without esbuild minifiers', async () => {
    expect(await confirmEsbuildMinifierMigration(new Map(), rootDir, true)).toBe(false);
    expect(mockSelect).not.toHaveBeenCalled();
    expect(mockInfo).not.toHaveBeenCalled();
  });

  it('switches to Oxc without a prompt in non-interactive mode', async () => {
    expect(await confirmEsbuildMinifierMigration(detectDropConsoleProject(), rootDir, false)).toBe(
      false,
    );
    expect(mockSelect).not.toHaveBeenCalled();
    expect(mockInfo).toHaveBeenCalledWith('esbuild minification detected. Switching to Oxc...');
  });

  it('defaults the prompt to Oxc and names the esbuild settings', async () => {
    mockSelect.mockResolvedValue('switch');

    expect(await confirmEsbuildMinifierMigration(detectDropConsoleProject(), rootDir, true)).toBe(
      false,
    );
    expect(mockSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringMatching(
          /Switch esbuild minification to Oxc\?[\s\S]*vite\.config\.ts sets build\.minify to 'esbuild'\.[\s\S]*Oxc does not apply esbuild\.drop\./,
        ),
        initialValue: 'switch',
        testId: 'esbuild-minify',
      }),
    );
  });

  it('keeps esbuild when the user selects it', async () => {
    mockSelect.mockResolvedValue('keep');

    expect(await confirmEsbuildMinifierMigration(detectDropConsoleProject(), rootDir, true)).toBe(
      true,
    );
  });
});

function minifyPlan(keepEsbuild: boolean): EsbuildMinifierPlan {
  return {
    projects: new Map([
      [
        rootDir,
        {
          configPath: path.join(rootDir, 'vite.config.ts'),
          options: new Set(['minify'] as const),
          paths: ['build.minify'],
          esbuildSettings: [],
        },
      ],
    ]),
    keepEsbuild,
  };
}

describe('warnUnhandledEsbuildMinifiers', () => {
  beforeEach(() => {
    writeProject(`export default {};\n`);
  });

  it('warns about resolved esbuild minifiers that the migration does not handle', () => {
    const report = createMigrationReport();

    warnUnhandledEsbuildMinifiers(
      rootDir,
      rootDir,
      ['minify', 'cssMinify'],
      minifyPlan(false),
      report,
    );

    expect(report.warnings).toEqual([
      expect.stringMatching(
        /^vite\.config\.ts: esbuild minification \(`build\.cssMinify: 'esbuild'`\) needs the `esbuild` package, which Vite 8 no longer installs\. Add `esbuild` to devDependencies, or set `build\.cssMinify` to `true` to use Lightning CSS\./,
      ),
    ]);
  });

  it('warns without a plan', () => {
    const report = createMigrationReport();

    warnUnhandledEsbuildMinifiers(rootDir, rootDir, ['minify'], undefined, report);

    expect(report.warnings).toHaveLength(1);
  });

  it('does not warn when the project keeps esbuild', () => {
    const report = createMigrationReport();

    warnUnhandledEsbuildMinifiers(
      rootDir,
      rootDir,
      ['minify', 'cssMinify'],
      minifyPlan(true),
      report,
    );

    expect(report.warnings).toEqual([]);
  });

  it('does not warn when the project declares esbuild', () => {
    writeProject(`export default {};\n`, { packageJson: { devDependencies: { esbuild: '*' } } });
    const report = createMigrationReport();

    warnUnhandledEsbuildMinifiers(rootDir, rootDir, ['minify'], undefined, report);

    expect(report.warnings).toEqual([]);
  });
});

describe('resolvedEsbuildMinifiers', () => {
  it('reads top-level and environment minifiers', () => {
    expect(
      resolvedEsbuildMinifiers({
        build: { minify: 'oxc', cssMinify: true },
        environments: {
          client: { build: { minify: 'oxc', cssMinify: 'esbuild' } },
          ssr: { build: { minify: 'esbuild', cssMinify: 'lightningcss' } },
        },
      }),
    ).toEqual(['minify', 'cssMinify']);
    expect(resolvedEsbuildMinifiers({ build: { minify: false } })).toEqual([]);
  });
});

describe('ESBUILD_DEPENDENCY_RANGE', () => {
  it('matches an alternative of the optional esbuild peer of vite-plus-core', () => {
    const core = readJsonFile(path.join(import.meta.dirname, '../../../../core/package.json'));
    const peerRange = fixtureString(core, 'peerDependencies', 'esbuild');
    expect(peerRange.split('||').map((range) => range.trim())).toContain(ESBUILD_DEPENDENCY_RANGE);
  });
});

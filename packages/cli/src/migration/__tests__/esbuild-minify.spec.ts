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
import type { ResolvedEsbuildMinify } from '../compat/esbuild-minify.ts';
import { resolvedEsbuildMinify } from '../compat/esbuild-minify.ts';
import type { EsbuildMinifierPlan } from '../migrator/esbuild-minify.ts';
import {
  confirmEsbuildMinifierMigration,
  detectEsbuildMinifiers,
  ESBUILD_DEPENDENCY_RANGE,
  migrateEsbuildMinifiers,
  reportEsbuildMinifiers,
  resolveBeforeEsbuildSwitch,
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

// Without `resolved`, the config worker failed and the report falls back to
// what the static scan found. `before` is the config before the switch.
function migrate(
  config: string,
  options: {
    file?: string;
    keepEsbuild?: boolean;
    resolved?: ResolvedEsbuildMinify;
    before?: ResolvedEsbuildMinify;
  } = {},
) {
  writeProject(config, options);
  const report = createMigrationReport();
  const migration = migrateEsbuildMinifiers(rootDir, rootDir, options.keepEsbuild ?? false, report);
  reportEsbuildMinifiers(rootDir, rootDir, migration, report, {
    before: options.before,
    after: options.resolved,
  });
  return { config: readConfig(options.file), report };
}

// A config where both minifiers select esbuild with the given `esbuild` option.
function minifierConfig(esbuild: string): string {
  return `export default {
  esbuild: ${esbuild},
  build: { minify: 'esbuild', cssMinify: 'esbuild' },
};
`;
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
    // The summary names the minifiers in a fixed order, so the report keeps
    // the order of the switched literals.
    expect(report.switchedEsbuildMinifiers).toEqual(['cssMinify', 'minify']);
  });

  it('warns about an esbuild minifier that remains after the switch', () => {
    const { config, report } = migrate(
      `const commonBuild = { minify: 'esbuild' };
export default {
  build: commonBuild,
  environments: { ssr: { build: { minify: 'esbuild' } } },
};
`,
      {
        resolved: {
          minifiers: [{ option: 'minify', topLevel: true, environments: ['client'] }],
          settings: [],
        },
      },
    );

    expect(config).toContain('build: commonBuild');
    expect(config).toContain('ssr: { build: { minify: true } }');
    expect(report.switchedEsbuildMinifiers).toEqual(['minify']);
    expect(report.warnings).toEqual([
      expect.stringContaining(
        "vite.config.ts: esbuild minification (`build.minify: 'esbuild'`) needs the `esbuild` package",
      ),
    ]);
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
    expect(detectEsbuildMinifiers([rootDir], rootDir)).toEqual([]);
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

  it('names the environment of a computed minifier', () => {
    const { report } = migrate(`export default ({ mode }) => ({
  environments: { ssr: { build: { minify: mode === 'legacy' ? 'esbuild' : true } } },
});
`);

    expect(report.warnings).toEqual([
      expect.stringMatching(
        /^vite\.config\.ts: esbuild minification \(`environments\.ssr\.build\.minify: 'esbuild'`\) needs the `esbuild` package, which Vite 8 no longer installs\. Add `esbuild` to devDependencies, or set `environments\.ssr\.build\.minify` to `true` to use Oxc\. See /,
      ),
    ]);
  });

  it('trusts the resolved production config over a computed minifier', () => {
    const input = `export default ({ mode }) => ({
  build: { minify: mode === 'development' ? 'esbuild' : true },
});
`;

    expect(migrate(input).report.warnings).toHaveLength(1);
    expect(migrate(input, { resolved: { minifiers: [], settings: [] } }).report.warnings).toEqual(
      [],
    );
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

  it('warns about unknown esbuild settings for each switched minifier', () => {
    const settings = `const esbuildOptions = {};
export default { esbuild: esbuildOptions, build: { MINIFIER: 'esbuild' } };
`;

    expect(migrate(settings.replace('MINIFIER', 'cssMinify')).report.warnings).toEqual([
      expect.stringContaining(
        'vite.config.ts: Lightning CSS does not apply esbuild minify settings that a spread or variable in this config can set.',
      ),
    ]);
    expect(migrate(settings.replace('MINIFIER', 'minify')).report.warnings).toEqual([
      expect.stringContaining(
        'vite.config.ts: Oxc does not apply esbuild minify settings that a spread or variable in this config can set.',
      ),
    ]);
  });

  it('reads the settings that a spread supplies from the resolved config', () => {
    const input = `const shared = { esbuild: { drop: ['console'] } };
export default { ...shared, build: { minify: 'esbuild' } };
`;

    expect(migrate(input).report.warnings).toEqual([
      expect.stringContaining(
        'Oxc does not apply esbuild minify settings that a spread or variable in this config can set.',
      ),
    ]);
    expect(
      migrate(input, { resolved: { minifiers: [], settings: ['drop'] } }).report.warnings,
    ).toEqual([
      expect.stringContaining(
        'vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`).',
      ),
    ]);
    expect(migrate(input, { resolved: { minifiers: [], settings: [] } }).report.warnings).toEqual(
      [],
    );
  });

  it('points the rollback advice to the environment literal that switched', () => {
    const { config, report } = migrate(`export default {
  esbuild: { drop: ['console'] },
  environments: { client: { build: { minify: 'esbuild' } } },
};
`);

    expect(config).toContain('client: { build: { minify: true } }');
    expect(report.warnings).toEqual([
      "vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`). Port them to `build.rolldownOptions.output.minify` where Oxc supports them, or set `environments.client.build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc",
    ]);
  });

  it('compares the minifier of each environment before and after the switch', () => {
    const { report } = migrate(
      `const shared = { build: { minify: 'esbuild' } };
export default {
  ...shared,
  esbuild: { drop: ['console'] },
  environments: { client: { build: { minify: 'esbuild' } }, ssr: {} },
};
`,
      {
        before: {
          minifiers: [{ option: 'minify', topLevel: true, environments: ['client', 'ssr'] }],
          settings: ['drop'],
        },
        resolved: {
          minifiers: [{ option: 'minify', topLevel: true, environments: ['ssr'] }],
          settings: ['drop'],
        },
      },
    );

    expect(report.warnings).toEqual([
      expect.stringMatching(
        /^vite\.config\.ts: esbuild minification \(`build\.minify: 'esbuild'`\) needs the `esbuild` package/,
      ),
      "vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`). Port them to `build.rolldownOptions.output.minify` where Oxc supports them, or set `environments.client.build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc",
    ]);
  });

  it('names every switched literal in the rollback advice', () => {
    const { report } = migrate(
      `export default {
  esbuild: { drop: ['console'] },
  build: { minify: 'esbuild' },
  environments: { client: { build: { minify: 'esbuild' } } },
};
`,
      {
        before: {
          minifiers: [{ option: 'minify', topLevel: true, environments: ['client', 'ssr'] }],
          settings: ['drop'],
        },
        resolved: { minifiers: [], settings: ['drop'] },
      },
    );

    expect(report.warnings).toEqual([
      expect.stringContaining(
        "or set `build.minify: 'esbuild'` and `environments.client.build.minify: 'esbuild'` again and add `esbuild` to devDependencies.",
      ),
    ]);
  });

  it('reads the settings that the config supplied before the switch', () => {
    const { report } = migrate(`export default { build: { minify: 'esbuild' } };\n`, {
      before: {
        minifiers: [{ option: 'minify', topLevel: true, environments: ['client', 'ssr'] }],
        settings: ['drop'],
      },
      resolved: { minifiers: [], settings: [] },
    });

    expect(report.warnings).toEqual([
      expect.stringMatching(
        /^vite\.config\.ts: Oxc does not apply the esbuild minify settings \(`esbuild\.drop`\)\./,
      ),
    ]);
  });

  it('names only the CSS settings when only the CSS minifier switches', () => {
    const { config, report } = migrate(
      `export default {
  esbuild: { legalComments: 'none', charset: 'ascii', drop: ['console'] },
  build: { cssMinify: 'esbuild' },
};
`,
      { resolved: { minifiers: [], settings: ['charset', 'drop'] } },
    );

    expect(config).toContain('cssMinify: true');
    expect(report.warnings).toEqual([
      expect.stringMatching(
        /^vite\.config\.ts: Lightning CSS does not apply the esbuild minify settings \(`esbuild\.legalComments`, `esbuild\.charset`\)\. Check the CSS output, or set `build\.cssMinify: 'esbuild'` again and add `esbuild` to devDependencies\./,
      ),
    ]);
  });

  it('points `esbuild.supported` to `build.target`', () => {
    expect(
      migrate(minifierConfig(`{ supported: { 'optional-chain': false } }`)).report.warnings,
    ).toEqual([
      "vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.supported`). Set `build.target` in place of `esbuild.supported`, or set `build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc",
    ]);
    expect(
      migrate(minifierConfig(`{ drop: ['console'], supported: { 'optional-chain': false } }`))
        .report.warnings,
    ).toEqual([
      "vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`, `esbuild.supported`). Set `build.target` in place of `esbuild.supported`, and port the other settings to `build.rolldownOptions.output.minify` where Oxc supports them. To keep esbuild, set `build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc",
    ]);
  });

  it('points `esbuild.banner` and `esbuild.footer` to the Rolldown output options', () => {
    expect(
      migrate(minifierConfig(`{ banner: '/*! Copyright */', footer: 'window.done = true;' }`))
        .report.warnings,
    ).toEqual([
      "vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.banner`, `esbuild.footer`). Set `build.rolldownOptions.output.postBanner` in place of `esbuild.banner` and `build.rolldownOptions.output.postFooter` in place of `esbuild.footer`, or set `build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc",
    ]);
    expect(
      migrate(minifierConfig(`{ drop: ['console'], banner: '/*! Copyright */' }`)).report.warnings,
    ).toEqual([
      "vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`, `esbuild.banner`). Set `build.rolldownOptions.output.postBanner` in place of `esbuild.banner`, and port the other settings to `build.rolldownOptions.output.minify` where Oxc supports them. To keep esbuild, set `build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc",
    ]);
  });

  it('points `esbuild.define` to the top-level `define` option', () => {
    expect(
      migrate(minifierConfig(`{ define: { APP_VERSION: JSON.stringify('1.2.3') } }`)).report
        .warnings,
    ).toEqual([
      "vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.define`). Set the top-level `define` option in place of `esbuild.define`, or set `build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc",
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

    migrateEsbuildMinifiers(rootDir, rootDir, true, createMigrationReport());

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
    expect(detectEsbuildMinifiers([rootDir], rootDir)).toEqual([]);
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

    expect(detectEsbuildMinifiers([rootDir, packageDir], rootDir)).toEqual([]);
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

    expect(detectEsbuildMinifiers([rootDir], rootDir)).toEqual([
      {
        configPath: path.join(rootDir, 'vite.config.ts'),
        literals: [
          { option: 'minify', path: 'build.minify' },
          { option: 'cssMinify', path: 'environments.client.build.cssMinify' },
        ],
        esbuildSettings: ['pure'],
        unknownEsbuildSettings: false,
      },
    ]);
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
    expect(await confirmEsbuildMinifierMigration([], rootDir, true)).toBe(false);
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

  it('names the CSS settings that Lightning CSS does not apply', async () => {
    mockSelect.mockResolvedValue('switch');
    writeProject(`export default {
  esbuild: { charset: 'ascii', drop: ['console'] },
  build: { cssMinify: 'esbuild' },
};
`);

    await confirmEsbuildMinifierMigration(
      detectEsbuildMinifiers([rootDir], rootDir),
      rootDir,
      true,
    );

    const [{ message }] = mockSelect.mock.calls[0];
    expect(message).toContain('Lightning CSS does not apply esbuild.charset.');
    expect(message).not.toContain('drop');
  });

  it('flags settings that a spread can supply', async () => {
    mockSelect.mockResolvedValue('switch');
    writeProject(`const shared = {};
export default { ...shared, build: { minify: 'esbuild' } };
`);

    await confirmEsbuildMinifierMigration(
      detectEsbuildMinifiers([rootDir], rootDir),
      rootDir,
      true,
    );

    const [{ message }] = mockSelect.mock.calls[0];
    expect(message).toContain(
      'Oxc does not apply esbuild minify settings that a spread or variable in the config can set.',
    );
  });

  it('keeps esbuild when the user selects it', async () => {
    mockSelect.mockResolvedValue('keep');

    expect(await confirmEsbuildMinifierMigration(detectDropConsoleProject(), rootDir, true)).toBe(
      true,
    );
  });
});

describe('reportEsbuildMinifiers', () => {
  beforeEach(() => {
    writeProject(`export default {};\n`);
  });

  it('warns about each esbuild minifier in the resolved config', () => {
    const report = createMigrationReport();

    reportEsbuildMinifiers(rootDir, rootDir, undefined, report, {
      after: {
        minifiers: [
          { option: 'minify', topLevel: true, environments: ['client', 'ssr'] },
          { option: 'cssMinify', topLevel: true, environments: ['client', 'ssr'] },
        ],
        settings: [],
      },
    });

    expect(report.warnings).toEqual([
      expect.stringMatching(
        /^vite\.config\.ts: esbuild minification \(`build\.minify: 'esbuild'`\)/,
      ),
      expect.stringMatching(
        /^vite\.config\.ts: esbuild minification \(`build\.cssMinify: 'esbuild'`\) needs the `esbuild` package, which Vite 8 no longer installs\. Add `esbuild` to devDependencies, or set `build\.cssMinify` to `true` to use Lightning CSS\. An environment that sets its own `build\.cssMinify` needs the same change\. See /,
      ),
    ]);
  });

  it('names the environment build that selects esbuild', () => {
    const report = createMigrationReport();

    reportEsbuildMinifiers(rootDir, rootDir, undefined, report, {
      after: {
        minifiers: [{ option: 'minify', topLevel: false, environments: ['client'] }],
        settings: [],
      },
    });

    expect(report.warnings).toEqual([
      "vite.config.ts: esbuild minification (`environments.client.build.minify: 'esbuild'`) needs the `esbuild` package, which Vite 8 no longer installs. Add `esbuild` to devDependencies, or set `environments.client.build.minify` to `true` to use Oxc. See https://vite.dev/guide/migration#javascript-minification-by-oxc",
    ]);
  });

  it('warns about settings when the switch of an imported config changes the minifier', () => {
    writeProject(`import shared from './shared.ts';
export default { ...shared, esbuild: { drop: ['console'] } };
`);
    const report = createMigrationReport();

    const migration = migrateEsbuildMinifiers(rootDir, rootDir, false, report);
    reportEsbuildMinifiers(rootDir, rootDir, migration, report, {
      before: {
        minifiers: [{ option: 'minify', topLevel: true, environments: ['client', 'ssr'] }],
        settings: ['drop'],
      },
      after: { minifiers: [], settings: ['drop'] },
    });

    expect(report.warnings).toEqual([
      "vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`). Port them to `build.rolldownOptions.output.minify` where Oxc supports them, or set `build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc",
    ]);
  });

  it('names the environment path that the switch changed in the rollback advice', () => {
    const report = createMigrationReport();

    reportEsbuildMinifiers(rootDir, rootDir, undefined, report, {
      before: {
        minifiers: [{ option: 'minify', topLevel: false, environments: ['client'] }],
        settings: ['drop'],
      },
      after: { minifiers: [], settings: ['drop'] },
    });

    expect(report.warnings).toEqual([
      expect.stringContaining(
        "or set `environments.client.build.minify: 'esbuild'` again and add `esbuild` to devDependencies.",
      ),
    ]);
  });

  it('does not warn about settings when the switch does not change the minifier', () => {
    const report = createMigrationReport();
    const resolved = { minifiers: [], settings: ['drop'] };

    reportEsbuildMinifiers(rootDir, rootDir, undefined, report, {
      before: resolved,
      after: resolved,
    });

    expect(report.warnings).toEqual([]);
  });

  it('does not warn when the worker cannot resolve the config', () => {
    const report = createMigrationReport();

    reportEsbuildMinifiers(rootDir, rootDir, undefined, report);

    expect(report.warnings).toEqual([]);
  });

  it('does not warn after the user keeps esbuild', () => {
    writeProject(`export default { build: { minify: 'esbuild' } };\n`);
    const report = createMigrationReport();

    const migration = migrateEsbuildMinifiers(rootDir, rootDir, true, report);
    reportEsbuildMinifiers(rootDir, rootDir, migration, report, {
      after: {
        minifiers: [{ option: 'minify', topLevel: true, environments: ['client'] }],
        settings: [],
      },
    });

    expect(report.warnings).toEqual([]);
  });

  it('does not warn when the project declares esbuild', () => {
    writeProject(`export default {};\n`, { packageJson: { devDependencies: { esbuild: '*' } } });
    const report = createMigrationReport();

    reportEsbuildMinifiers(rootDir, rootDir, undefined, report, {
      after: {
        minifiers: [{ option: 'minify', topLevel: true, environments: ['client'] }],
        settings: [],
      },
    });

    expect(report.warnings).toEqual([]);
  });
});

describe('reportEsbuildMinifiers for a project that declares esbuild', () => {
  it('warns about settings when an imported config switches its minifier', () => {
    writeProject(
      `import shared from './shared.ts';
export default { ...shared, esbuild: { drop: ['console'] } };
`,
      { packageJson: { devDependencies: { esbuild: '^0.28.0' } } },
    );
    const report = createMigrationReport();

    reportEsbuildMinifiers(
      rootDir,
      rootDir,
      migrateEsbuildMinifiers(rootDir, rootDir, false, report),
      report,
      {
        before: {
          minifiers: [{ option: 'minify', topLevel: true, environments: ['client', 'ssr'] }],
          settings: ['drop'],
        },
        after: { minifiers: [], settings: ['drop'] },
      },
    );

    expect(report.warnings).toEqual([
      "vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`). Port them to `build.rolldownOptions.output.minify` where Oxc supports them, or set `build.minify: 'esbuild'` again. See https://vite.dev/guide/migration#javascript-minification-by-oxc",
    ]);
  });
});

function rootPlan(keepEsbuild: boolean): EsbuildMinifierPlan {
  return {
    projects: detectEsbuildMinifiers([rootDir], rootDir),
    keepEsbuild,
  };
}

function resolveMock() {
  return vi.fn<(projectPath: string, index: number) => Promise<ResolvedEsbuildMinify>>(
    async () => ({ minifiers: [], settings: [] }),
  );
}

describe('resolveBeforeEsbuildSwitch', () => {
  it('resolves only the projects with a Vite config before a switch', async () => {
    writeProject(`export default { build: { minify: 'esbuild' } };\n`);
    const memberDir = path.join(rootDir, 'packages', 'member');
    fs.mkdirSync(memberDir, { recursive: true });
    fs.writeFileSync(path.join(memberDir, 'package.json'), '{}');
    const resolve = resolveMock();

    const before = await resolveBeforeEsbuildSwitch([rootDir, memberDir], rootPlan(false), resolve);

    expect(resolve.mock.calls).toEqual([[rootDir, 0]]);
    expect([...before.keys()]).toEqual([rootDir]);
  });

  it('does not resolve when the user keeps esbuild', async () => {
    writeProject(`export default { build: { minify: 'esbuild' } };\n`);
    const resolve = resolveMock();

    await resolveBeforeEsbuildSwitch([rootDir], rootPlan(true), resolve);

    expect(resolve).not.toHaveBeenCalled();
  });
});

describe('resolvedEsbuildMinify', () => {
  it('reads top-level and environment minifiers', () => {
    expect(
      resolvedEsbuildMinify({
        build: { minify: 'oxc', cssMinify: true },
        environments: {
          client: { build: { minify: 'oxc', cssMinify: 'esbuild' } },
          ssr: { build: { minify: 'esbuild', cssMinify: 'lightningcss' } },
        },
      }).minifiers,
    ).toEqual([
      { option: 'minify', topLevel: false, environments: ['ssr'] },
      { option: 'cssMinify', topLevel: false, environments: ['client'] },
    ]);
    expect(
      resolvedEsbuildMinify({
        build: { minify: 'esbuild' },
        environments: {
          client: { build: { minify: 'esbuild' } },
          ssr: { build: { minify: 'esbuild' } },
        },
      }).minifiers,
    ).toEqual([{ option: 'minify', topLevel: true, environments: ['client', 'ssr'] }]);
    // Without environments, the top-level value is the effective one.
    expect(resolvedEsbuildMinify({ build: { minify: 'esbuild' } }).minifiers).toEqual([
      { option: 'minify', topLevel: true, environments: [] },
    ]);
    expect(resolvedEsbuildMinify({ build: { minify: false } })).toEqual({
      minifiers: [],
      settings: [],
    });
  });

  it('skips a top-level minifier that every environment overrides', () => {
    expect(
      resolvedEsbuildMinify({
        build: { minify: 'esbuild' },
        environments: {
          client: { build: { minify: true } },
          ssr: { build: { minify: false } },
        },
      }).minifiers,
    ).toEqual([]);
  });

  it('reads every esbuild minify setting that the config supplies', () => {
    // The worker passes the `esbuild` option before Vite adds `charset` and
    // `legalComments`, so a value that matches a Vite default still counts.
    expect(
      resolvedEsbuildMinify({
        esbuild: {
          jsx: 'automatic',
          legalComments: 'none',
          drop: ['console'],
          pure: undefined,
          keepNames: true,
          banner: '/*! Copyright */',
          define: { APP_VERSION: '"1.2.3"' },
        },
      }).settings,
    ).toEqual(['legalComments', 'drop', 'keepNames', 'banner', 'define']);
    expect(
      resolvedEsbuildMinify({ esbuild: { charset: 'utf8', legalComments: 'eof' } }).settings,
    ).toEqual(['charset', 'legalComments']);
    expect(
      resolvedEsbuildMinify({ esbuild: { supported: { 'optional-chain': false } } }).settings,
    ).toEqual(['supported']);
    expect(resolvedEsbuildMinify({ esbuild: false }).settings).toEqual([]);
    expect(resolvedEsbuildMinify({}).settings).toEqual([]);
  });
});

describe('ESBUILD_DEPENDENCY_RANGE', () => {
  it('matches an alternative of the optional esbuild peer of vite-plus-core', () => {
    const core = readJsonFile(path.join(import.meta.dirname, '../../../../core/package.json'));
    const peerRange = fixtureString(core, 'peerDependencies', 'esbuild');
    expect(peerRange.split('||').map((range) => range.trim())).toContain(ESBUILD_DEPENDENCY_RANGE);
  });
});

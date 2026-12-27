import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDefaultVitePlusLintConfig } from '../../oxlint-plugin-config.ts';
import type { WorkspaceInfo } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import type { JsonObject } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import { spreadNote } from '../config-spread.ts';
import {
  finalizeExistingVitePlusFullConfigs,
  mergeTsdownConfigFile,
  retryPreservedOxlintConfigs,
  rewriteStandaloneProject,
} from '../migrator.ts';
import { createMigrationReport } from '../report.ts';

const SHARED = `export const shared = {
  fmt: { semi: true, tabWidth: 8 },
  lint: { rules: { 'no-alert': 'warn' } },
  pack: { entry: 'shared.ts' },
  staged: { '*.md': 'shared' },
};
`;
const SPREAD = `import { shared } from './shared.mjs';

export default {
  ...shared,
  server: { port: 3000 },
};
`;

type Config = Record<'fmt' | 'lint' | 'pack' | 'staged' | 'server', JsonObject | undefined> & {
  plugins?: Array<{ fmt: JsonObject }>;
  run?: JsonObject;
};

describe('Vite configs with a spread', () => {
  let project: string;
  let loads = 0;

  function write(filename: string, content: string | JsonObject) {
    fs.writeFileSync(
      path.join(project, filename),
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  }

  function read(filename: string) {
    return fs.readFileSync(path.join(project, filename), 'utf8');
  }

  /** The names that are still on disk. */
  function kept(...filenames: Array<string>) {
    return filenames.filter((filename) => fs.existsSync(path.join(project, filename)));
  }

  /** Run the migrated config, because the order of its properties decides which settings apply. */
  async function load(mode = 'production'): Promise<Config> {
    const url = pathToFileURL(path.join(project, 'vite.config.mjs'));
    const { default: config }: { default: Config | ((env: { mode: string }) => Config) } =
      await import(/* @vite-ignore */ `${url.href}?${loads++}`);
    return typeof config === 'function' ? config({ mode }) : config;
  }

  function workspace(): WorkspaceInfo {
    return {
      rootDir: project,
      isMonorepo: false,
      monorepoScope: '',
      workspacePatterns: [],
      parentDirs: [],
      packageManager: PackageManager.npm,
      packageManagerVersion: '11.0.0',
      downloadPackageManager: {
        name: PackageManager.npm,
        installDir: project,
        binPrefix: project,
        binPaths: {},
        packageName: 'npm',
        version: '11.0.0',
      },
      packages: [],
    };
  }

  function migrate(skipStagedMigration = true) {
    const report = createMigrationReport();
    rewriteStandaloneProject(project, workspace(), skipStagedMigration, true, report);
    return report;
  }

  /** The config step of `vp migrate --full` in a project that already uses Vite+. */
  function migrateFullAgain({ eslintMigrated = false, tsupMigrated = false } = {}) {
    const report = createMigrationReport();
    finalizeExistingVitePlusFullConfigs(workspace(), {
      eslintMigrated,
      prettierMigrated: false,
      tsupMigrated,
      mergeStandaloneOxc: true,
      report,
    });
    return report;
  }

  function review(configKey: string, source?: string) {
    const viteConfig = displayRelative(path.join(project, 'vite.config.mjs'));
    return spreadNote(viteConfig, configKey, source && displayRelative(path.join(project, source)));
  }

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-config-spread-'));
    write('package.json', { name: 'app', type: 'module', devDependencies: { vite: '^8.0.0' } });
    write('shared.mjs', SHARED);
    write('vite.config.mjs', SPREAD);
    fs.mkdirSync(path.join(project, 'node_modules/vite-plus'), { recursive: true });
    write('node_modules/vite-plus/package.json', { type: 'module', main: 'index.js' });
    write('node_modules/vite-plus/index.js', 'export const lazyPlugins = (plugins) => plugins();');
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  it('merges Oxc configs after the last spread and keeps them', async () => {
    write('.oxfmtrc.json', { semi: false });
    write('.oxlintrc.json', { rules: { 'no-console': 'error' } });
    const { warnings } = migrate();
    expect(await load()).toMatchObject({
      fmt: { semi: false },
      lint: { rules: { 'no-console': 'error' } },
      server: { port: 3000 },
    });
    expect(kept('.oxfmtrc.json', '.oxlintrc.json')).toEqual(['.oxfmtrc.json', '.oxlintrc.json']);
    expect(warnings).toEqual(
      expect.arrayContaining([review('fmt', '.oxfmtrc.json'), review('lint', '.oxlintrc.json')]),
    );
  });

  it('keeps the comment and the indentation of the spread', () => {
    write(
      'vite.config.mjs',
      `import { shared } from './shared.mjs';

export default {
  ...shared, // for all apps
  server: { port: 3000 },
}
`,
    );
    write('tsdown.config.json', '{\n  "entry": "src/index.ts"\n}\n');
    mergeTsdownConfigFile(project, true, createMigrationReport());
    expect(read('vite.config.mjs')).toBe(`// vp migrate: merged tsdown.config.json.
import { shared } from './shared.mjs';

export default {
  ...shared, // for all apps
  pack: {
    "entry": "src/index.ts"
  },
  server: { port: 3000 },
}
`);
  });

  it('keeps the flag of a script that selects a kept config', () => {
    write('.oxfmtrc.json', { semi: false });
    write('package.json', {
      name: 'app',
      type: 'module',
      scripts: { format: 'oxfmt -c .oxfmtrc.json src' },
      devDependencies: { vite: '^8.0.0', oxfmt: '^0.150.0' },
    });
    migrate();
    expect(JSON.parse(read('package.json')).scripts.format).toBe('vp fmt -c .oxfmtrc.json src');
    expect(kept('.oxfmtrc.json')).toEqual(['.oxfmtrc.json']);
  });

  it.each([
    ['a returned variable', '{ base: "/" }', ''],
    ['a variable without the keys', '{ define: { ...process.env } }', ''],
    ['another object', '{ base: "/" }', 'process.env = { ...process.env, ...{ TZ: "UTC" } };'],
    [
      'the tasks',
      `{
      run: {
          tasks: {
              fmt: {
                  command: 'vp fmt',
              },
              ...{},
              lint: 'vp lint',
              pack: 'vp pack',
          },
      },
  }`,
      '',
    ],
  ])('does not read %s as a shared config', async (_, config, statement) => {
    write(
      'vite.config.mjs',
      `const defineConfig = (config) => config;

export default defineConfig(({ mode }) => {
    ${statement}
    const config = ${config};
    return config;
});
`,
    );
    write('.oxfmtrc.json', { semi: false });
    write('.oxlintrc.json', { rules: { 'no-console': 'error' } });
    write('tsdown.config.json', { entry: 'src/index.ts' });
    const before = await load();
    const { warnings } = migrate();
    const migrated = await load();
    expect(migrated).toMatchObject({ fmt: { semi: false }, pack: { entry: 'src/index.ts' } });
    expect(migrated).toMatchObject(before);
    expect(JSON.stringify(migrated.run)).toBe(JSON.stringify(before.run));
    expect(kept('.oxfmtrc.json', '.oxlintrc.json', 'tsdown.config.json')).toEqual([]);
    expect(warnings).toEqual([]);
  });

  const DEFAULT_LINT = JSON.stringify(
    createDefaultVitePlusLintConfig({ includeTypeAwareDefaults: true }),
  );
  const OWN = `{
    fmt: { tabWidth: 8 },
    lint: { rules: { 'no-alert': 'error' } },
    pack: { entry: 'own.ts' },
    staged: { '*.md': 'own' },
  }`;

  const CONFIGS = ['.oxfmtrc.json', '.oxlintrc.json', 'tsdown.config.json', '.lintstagedrc.json'];

  function writeConfigs(statements: string) {
    write(
      'vite.config.mjs',
      `const defineConfig = (config) => config;

export default defineConfig(({ mode }) => {
${statements}
});
`,
    );
    write('.oxfmtrc.json', { semi: false });
    write('.oxlintrc.json', { rules: { 'no-console': 'error' } });
    write('tsdown.config.json', { entry: 'src/index.ts' });
    write('.lintstagedrc.json', { '*.js': 'eslint' });
  }

  /** Migrate the config function with four other configs, first in a new project, then with `--full`. */
  async function migrateWithOwnBlocks(statements: string) {
    const runs = [];
    write('package.json', {
      name: 'app',
      type: 'module',
      scripts: { lint: 'oxlint .', format: 'oxfmt' },
      devDependencies: { oxfmt: '^0.150.0', oxlint: '^1.80.0', vite: '^8.0.0' },
    });
    for (const run of [() => migrate(false), migrateFullAgain]) {
      writeConfigs(statements);
      const { warnings } = run();
      const { fmt, lint, pack, staged } = await load();
      runs.push({
        blocks: { fmt, lint, entry: pack?.entry, staged },
        kept: kept(...CONFIGS),
        manifest: read('package.json'),
        warnings,
      });
    }
    return runs;
  }

  it.each([
    ['a variable', `const config = ${OWN};\n  return config;`],
    [
      'a variable that changes',
      `let config = ${OWN};\n  config = { ...config };\n  return config;`,
    ],
    ['a changed value', `let config = {};\n  config = ${OWN};\n  return config;`],
    [
      'a condition with the blocks in each branch',
      `const config = mode === 'test' ? ${OWN} : ${OWN};\n  return config;`,
    ],
    [
      'an assignment',
      `const config = Object({});
  const own = ${OWN};
  config.fmt = own.fmt;
  config.lint = own.lint;
  config.pack = own.pack;
  config.staged = own.staged;
  return config;`,
    ],
    [
      'a variable after default blocks',
      `const config = ${OWN};\n  return { staged: {}, pack: {}, fmt: {}, lint: ${DEFAULT_LINT}, ...config };`,
    ],
  ])('keeps the blocks of %s as in a returned object', async (_, statements) => {
    const expected = await migrateWithOwnBlocks(`return ${OWN};`);
    expect(JSON.parse(expected[0].manifest).scripts).toMatchObject({
      lint: 'vp lint .',
      format: 'vp fmt',
    });
    expect(expected[1].warnings).toContainEqual(
      expect.stringMatching(/^Preserved .*\.oxlintrc\.json because .* already has a lint config/),
    );
    expect(await migrateWithOwnBlocks(statements)).toEqual(expected);
  });

  it.each([
    ['a condition', `const config = mode === 'test' ? ${OWN} : {};\n  return config;`],
    [
      'an assignment in a branch',
      `let config = {};\n  if (mode === 'test') {\n    config = ${OWN};\n  }\n  return config;`,
    ],
    [
      'an assignment of each key in a branch',
      `const config = {};
  const own = ${OWN};
  if (mode === 'test') {
    config.fmt = own.fmt;
    config.lint = own.lint;
    config.pack = own.pack;
    config.staged = own.staged;
  }
  return config;`,
    ],
    [
      'an assignment that removes them in a branch',
      `let config = ${OWN};\n  if (mode !== 'test') {\n    config = {};\n  }\n  return config;`,
    ],
    [
      'one of two returns',
      `const config = ${OWN};\n  if (mode !== 'test') {\n    return {};\n  }\n  return config;`,
    ],
  ])('merges into the paths without blocks for %s', async (_, statements) => {
    const own = {
      fmt: { tabWidth: 8 },
      lint: { rules: { 'no-alert': 'error' } },
      pack: { entry: 'own.ts' },
      staged: { '*.md': 'own' },
    };
    const merged = {
      fmt: { semi: false },
      lint: { rules: { 'no-console': 'error' } },
      pack: { entry: 'src/index.ts' },
      staged: { '*.js': 'eslint' },
    };
    writeConfigs(statements);
    expect(migrate(false).warnings).toEqual([]);
    expect(await load('test')).toMatchObject(own);
    expect(await load('production')).toMatchObject(merged);
    expect(kept(...CONFIGS)).toEqual([]);

    writeConfigs(statements);
    expect(migrateFullAgain().warnings).toEqual([]);
    expect(await load('test')).toMatchObject(own);
    expect(await load('production')).toMatchObject({ fmt: merged.fmt, lint: merged.lint });
    expect(kept('.oxfmtrc.json', '.oxlintrc.json')).toEqual([]);
  });

  it.each([
    ['each block', OWN],
    ['a lint block', "{ lint: { rules: { 'no-alert': 'error' } } }"],
    ['a staged block', "{ staged: { '*.md': 'own' } }"],
    ['a pack block', "{ pack: { entry: 'own.ts' } }"],
  ])('merges after the only spread of a returned object with %s', async (_, own) => {
    const run = async (returned: string, migrateProject: () => { warnings: Array<string> }) => {
      writeConfigs(`  const shared = ${own};\n  return ${returned};`);
      const { warnings } = migrateProject();
      const { fmt, lint, pack, staged } = await load();
      return { blocks: { fmt, lint, pack, staged }, kept: kept(...CONFIGS), warnings };
    };
    for (const migrateProject of [() => migrate(false), migrateFullAgain]) {
      const expected = await run("{ ...shared, base: '/' }", migrateProject);
      expect(expected.blocks).toMatchObject({
        fmt: { semi: false },
        lint: { rules: { 'no-console': 'error' } },
      });
      expect(await run('{ ...shared }', migrateProject)).toEqual(expected);
    }
  });

  it.each([
    ['{ ...shared }', /\{\s*fmt: \{\},\s*\.\.\.shared,\s*lint: /],
    ['shared', /\{\s*fmt: \{\},\s*\.\.\.shared,\s*\}/],
  ])('connects oxlint.config.ts for `return %s`', (returned, expected) => {
    fs.rmSync(path.join(project, 'vite.config.mjs'));
    write(
      'vite.config.ts',
      `import { defineConfig } from 'vite';

const shared = { lint: { rules: { 'no-alert': 'error' } } };

export default defineConfig(() => {
  return ${returned};
});
`,
    );
    write('oxlint.config.ts', "export default { rules: { 'no-console': 'error' } };\n");
    migrate();
    expect(read('vite.config.ts')).toMatch(expected);
  });

  it.each([
    [
      'a named export',
      'export const preview = defineConfig(',
      ');\n\nexport default defineConfig({});',
      false,
    ],
    [
      'an unused variable',
      'const preview = defineConfig(',
      ');\n\nexport default defineConfig({});',
      false,
    ],
    ['the default export', 'export default defineConfig(', ');', true],
    ['an exported variable', 'const config = defineConfig(', ');\n\nexport default config;', true],
    [
      'a renamed export',
      'const config = defineConfig(',
      ');\n\nexport { config as default };',
      true,
    ],
    [
      'a function that the default export calls',
      'function create() {\n  return defineConfig(',
      ');\n}\n\nexport default create();',
      true,
    ],
  ])('reads the returned pack block of %s', async (_, before, after, hasBlock) => {
    write(
      'vite.config.mjs',
      `const defineConfig = (config) => config;

${before}() => {
  const config = { pack: { entry: 'own.ts' } };
  return config;
}${after}
`,
    );
    write('tsdown.config.json', { entry: 'src/index.ts' });
    mergeTsdownConfigFile(project, true, createMigrationReport());
    expect((await load()).pack?.entry).toBe(hasBlock ? 'own.ts' : 'src/index.ts');
  });

  it('keeps the staged block of a returned variable with lint-staged in package.json', async () => {
    write(
      'vite.config.mjs',
      `const defineConfig = (config) => config;

export default defineConfig(() => {
  const config = ${OWN};
  return config;
});
`,
    );
    write('package.json', {
      name: 'app',
      type: 'module',
      devDependencies: { 'lint-staged': '^16.0.0', vite: '^8.0.0' },
      'lint-staged': { '*.js': 'eslint' },
    });
    const { warnings } = migrate(false);
    expect((await load()).staged).toEqual({ '*.md': 'own' });
    expect(warnings).toEqual([]);
  });

  it('keeps the lint block of a returned variable after other merges', async () => {
    write(
      'vite.config.mjs',
      `const defineConfig = (config) => config;

export default defineConfig(({ mode }) => {
  const config = {
    ...(mode === 'test' ? { base: '/test' } : {}),
    lint: { rules: { 'no-alert': 'error' } },
  };
  return config;
});
`,
    );
    write('.oxfmtrc.json', { semi: false });
    write('.lintstagedrc.json', { '*.js': 'eslint' });
    for (const run of [() => migrate(false), migrateFullAgain, migrateFullAgain]) {
      write('.oxlintrc.json', { rules: { 'no-console': 'error' } });
      run();
      expect(await load()).toMatchObject({ fmt: { semi: false }, staged: { '*.js': 'eslint' } });
      expect((await load()).lint).toEqual({ rules: { 'no-alert': 'error' } });
    }
  });

  it('keeps the lint block of a returned variable after default blocks', async () => {
    write(
      'vite.config.mjs',
      `const defineConfig = (config) => config;

export default defineConfig(({ mode }) => {
  const config = {
    ...(mode === 'test' ? { base: '/test' } : {}),
    lint: { rules: { 'no-alert': 'error' } },
  };
  return {
    fmt: {},
    lint: ${DEFAULT_LINT},
    ...config,
  };
});
`,
    );
    write('.oxfmtrc.json', { semi: false });
    write('.oxlintrc.json', { rules: { 'no-console': 'error' } });
    for (const run of [migrateFullAgain, migrateFullAgain]) {
      run();
      expect(await load()).toMatchObject({ fmt: { semi: false } });
      expect((await load()).lint).toEqual({ rules: { 'no-alert': 'error' } });
      expect(kept('.oxlintrc.json')).toEqual(['.oxlintrc.json']);
    }
  });

  it('does not change another object for oxlint.config.ts', () => {
    fs.rmSync(path.join(project, 'vite.config.mjs'));
    write(
      'vite.config.ts',
      `import { defineConfig } from 'vite';

import { shared } from './shared.mjs';

export default defineConfig({
    run: {
        tasks: {
            lint: {
                command: 'vp lint',
            },
            ...shared,
        },
    },
});
`,
    );
    write('oxlint.config.ts', "export default { rules: { 'no-console': 'error' } };\n");
    migrate();
    const migrated = read('vite.config.ts');
    expect(migrated).toContain("from './oxlint.config.js'");
    expect(migrated).toMatch(/lint: \{\s*command: 'vp lint',\s*\},\s*\.\.\.shared/);
  });

  it('does not delete the kept configs in a later run', () => {
    write('.oxfmtrc.json', { semi: false });
    write('.oxlintrc.json', { rules: { 'no-console': 'error' } });
    migrate();
    const migrated = read('vite.config.mjs');
    const report = migrateFullAgain();
    retryPreservedOxlintConfigs(project, true, report, []);
    expect(kept('.oxfmtrc.json', '.oxlintrc.json')).toEqual(['.oxfmtrc.json', '.oxlintrc.json']);
    expect(read('vite.config.mjs')).toBe(migrated);
    expect(report.warnings).toEqual([]);
  });

  it('keeps the default blocks before the spread', async () => {
    const { warnings } = migrate();
    const config = await load();
    expect(config.fmt).toEqual({ semi: true, tabWidth: 8 });
    expect(config.lint).toEqual({ rules: { 'no-alert': 'warn' } });
    expect(warnings).toEqual([]);
  });

  it('replaces a default block before the spread', async () => {
    migrate();
    write('.oxlintrc.json', { rules: { 'no-console': 'error' } });
    const { warnings } = migrateFullAgain({ eslintMigrated: true });
    expect((await load()).lint).toMatchObject({ rules: { 'no-console': 'error' } });
    expect(read('vite.config.mjs').match(/lint:/g)).toHaveLength(1);
    expect(kept('.oxlintrc.json')).toEqual(['.oxlintrc.json']);
    expect(warnings).toContainEqual(review('lint', '.oxlintrc.json'));
  });

  it.each([
    [
      'several spreads',
      `import { shared } from './shared.mjs';
export default { ...shared, server: {}, ...shared };`,
    ],
    [
      'a spread without a comma',
      `import { shared } from './shared.mjs';
export default { ...shared };`,
    ],
    [
      'a comment after the spread',
      `import { shared } from './shared.mjs';
export default {
  ...shared, // for all apps
};`,
    ],
    [
      'a comment before the comma',
      `import { shared } from './shared.mjs';
export default { ...shared /* for all apps */, server: {} };`,
    ],
    [
      'a function',
      `import { shared } from './shared.mjs';
import { defineConfig } from './define.mjs';
export default defineConfig(({ mode }) => {
  if (mode === 'test') {
    return { server: {} };
  }
  return { ...shared, mode };
});`,
    ],
    [
      'a returned variable',
      `import { shared } from './shared.mjs';
import { defineConfig } from './define.mjs';
export default defineConfig(() => {
  const config = { ...shared };
  return config;
});`,
    ],
    [
      'a variable that changes',
      `import { shared } from './shared.mjs';
import { defineConfig } from './define.mjs';
export default defineConfig(({ mode }) => {
  let config = { server: {} };
  if (mode === 'production') {
    config = { ...config, ...shared };
  }
  return config;
});`,
    ],
    [
      'a variable in the same file',
      `const shared = { fmt: { semi: true } };
export default { ...shared };`,
    ],
    [
      'the result of a function',
      `import { shared } from './shared.mjs';
import { defineConfig } from './define.mjs';
export default defineConfig(() => {
  const config = Object.assign({}, shared);
  return config;
});`,
    ],
    [
      'the same key in a plugin',
      `import { shared } from './shared.mjs';
export default { ...shared, plugins: [{ fmt: { name: 'plugin' }, ...shared }] };`,
    ],
  ])('supports %s', async (_, config) => {
    write('define.mjs', 'export const defineConfig = (config) => config;');
    write('vite.config.mjs', config);
    write(
      '.oxfmtrc.json',
      '{\n  // no semicolons\n  "semi": false // yet\n}\n/* as in the editor */\n',
    );
    const { warnings } = migrate();
    const migrated = await load();
    expect(migrated.fmt).toMatchObject({ semi: false });
    expect(migrated.plugins?.[0].fmt).toEqual(migrated.plugins && { semi: true, tabWidth: 8 });
    expect(read('vite.config.mjs').match(/for all apps/g)).toEqual(config.match(/for all apps/g));
    expect(kept('.oxfmtrc.json')).toEqual(['.oxfmtrc.json']);
    expect(warnings).toContainEqual(review('fmt', '.oxfmtrc.json'));
  });

  it('merges lint-staged rules after the spread', async () => {
    write('.lintstagedrc.json', { '*.js': 'eslint' });
    const { warnings } = migrate(false);
    expect((await load()).staged).toEqual({ '*.js': 'eslint' });
    expect(kept('.lintstagedrc.json')).toEqual(['.lintstagedrc.json']);
    expect(warnings).toContainEqual(review('staged', '.lintstagedrc.json'));
  });

  it('moves the lint-staged rules of package.json after the spread', async () => {
    write('package.json', {
      name: 'app',
      type: 'module',
      devDependencies: { vite: '^8.0.0' },
      'lint-staged': { '*.js': 'eslint' },
    });
    const { warnings } = migrate(false);
    expect((await load()).staged).toEqual({ '*.js': 'eslint' });
    expect(read('package.json')).not.toContain('lint-staged');
    expect(warnings).toContainEqual(review('staged'));
  });

  it('merges tsdown.config.json after the spread', async () => {
    write('tsdown.config.json', { entry: 'src/index.ts' });
    const report = createMigrationReport();
    expect(mergeTsdownConfigFile(project, true, report)).toBe(true);
    const migrated = read('vite.config.mjs');
    expect((await load()).pack).toEqual({ entry: 'src/index.ts' });
    expect(kept('tsdown.config.json')).toEqual(['tsdown.config.json']);
    expect(report.warnings).toEqual([review('pack', 'tsdown.config.json')]);
    // A later run
    const later = createMigrationReport();
    expect(mergeTsdownConfigFile(project, true, later)).toBe(false);
    expect(later.warnings).toEqual([]);
    expect(read('vite.config.mjs')).toBe(migrated);
    expect(kept('tsdown.config.json')).toEqual(['tsdown.config.json']);
    // Another package of the workspace uses tsup.
    expect(migrateFullAgain({ tsupMigrated: true }).warnings).toEqual([]);
    expect(kept('tsdown.config.json')).toEqual(['tsdown.config.json']);
  });

  it('keeps the tsdown.config.json that replaced a tsup config', async () => {
    write('tsdown.config.json', { entry: 'src/index.ts' });
    const { warnings } = migrateFullAgain({ tsupMigrated: true });
    expect((await load()).pack).toMatchObject({ entry: 'src/index.ts' });
    expect(kept('tsdown.config.json')).toEqual(['tsdown.config.json']);
    expect(warnings).toEqual([review('pack', 'tsdown.config.json')]);
  });

  it('imports tsdown.config.mjs after the spread', async () => {
    write('tsdown.config.mjs', "export default { entry: 'src/index.ts' };");
    const report = createMigrationReport();
    expect(mergeTsdownConfigFile(project, true, report)).toBe(true);
    expect((await load()).pack).toEqual({ entry: 'src/index.ts' });
    expect(report.warnings).toEqual([review('pack')]);
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { VITE_PLUS_VERSION, VITEST_VERSION } from '../../utils/constants.ts';
import { createMigrationReport } from '../report.ts';

// `collectToolchainVersionChanges` reads the bundled raw Vite version via
// `await import('../versions.js')`. In the built CLI that resolves to
// dist/versions.js (rewritten by the tsdown fix-versions-path plugin). In
// source-mode tests the file does not exist, so create a stub at the resolved
// source path (src/migration/versions.ts) for the duration of this spec.
const STUB_BUNDLED_VITE = '8.1.0';
const here = import.meta.dirname;
const versionsSourcePath = path.resolve(here, '../versions.ts');
const createdVersionsStub = !fs.existsSync(versionsSourcePath);
if (createdVersionsStub) {
  fs.writeFileSync(
    versionsSourcePath,
    `export const versions = ${JSON.stringify({ vite: STUB_BUNDLED_VITE, vitest: VITEST_VERSION })};\n`,
  );
}

const { collectToolchainVersionChanges, suggestCheckAfterVitePlusUpdate } =
  await import('../migrator.ts');

afterAll(() => {
  if (createdVersionsStub && fs.existsSync(versionsSourcePath)) {
    fs.rmSync(versionsSourcePath);
  }
});

describe('collectToolchainVersionChanges', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-toolchain-versions-'));
  });

  afterEach(() => {
    fs.rmSync(projectPath, { recursive: true, force: true });
  });

  function writeProject(): void {
    fs.writeFileSync(
      path.join(projectPath, 'package.json'),
      JSON.stringify(
        {
          name: 'upgrade-fixture',
          devDependencies: {
            'vite-plus': 'catalog:',
            vite: 'catalog:',
            vitest: 'catalog:',
            '@vitest/coverage-v8': 'catalog:',
            // Already on the target version: must be dropped (from === to).
            '@vitest/spy': 'catalog:',
          },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(projectPath, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - .',
        '',
        'catalog:',
        '  vite-plus: 0.1.21',
        '  vite: "npm:@voidzero-dev/vite-plus-core@0.1.21"',
        '  vitest: 3.2.4',
        "  '@vitest/coverage-v8': 3.2.4",
        `  '@vitest/spy': ${VITEST_VERSION}`,
        '',
      ].join('\n'),
    );
    // node_modules/vite is the Vite+ core alias, so the RAW vite version lives
    // in bundledVersions.vite (not `version`, which is the alias version).
    const viteDir = path.join(projectPath, 'node_modules', 'vite');
    fs.mkdirSync(viteDir, { recursive: true });
    fs.writeFileSync(
      path.join(viteDir, 'package.json'),
      JSON.stringify({
        name: '@voidzero-dev/vite-plus-core',
        version: '0.1.21',
        bundledVersions: { vite: '8.0.0' },
      }),
    );
  }

  it('captures toolchain version changes, resolving catalog refs and the raw vite alias', async () => {
    writeProject();

    const changes = await collectToolchainVersionChanges(projectPath);

    expect(changes).toEqual([
      { name: 'vite-plus', from: '0.1.21', to: VITE_PLUS_VERSION },
      { name: 'vite', from: '8.0.0', to: STUB_BUNDLED_VITE },
      { name: 'vitest', from: '3.2.4', to: VITEST_VERSION },
      { name: '@vitest/coverage-v8', from: '3.2.4', to: VITEST_VERSION },
    ]);
    // A package whose old value already equals the target is omitted.
    expect(changes.some((change) => change.name === '@vitest/spy')).toBe(false);
  });

  it('reads the RAW vite version from a real upstream vite install', async () => {
    writeProject();
    // Replace the alias stub with a real upstream vite package.json.
    fs.writeFileSync(
      path.join(projectPath, 'node_modules', 'vite', 'package.json'),
      JSON.stringify({ name: 'vite', version: '7.1.0' }),
    );

    const changes = await collectToolchainVersionChanges(projectPath);

    expect(changes).toContainEqual({ name: 'vite', from: '7.1.0', to: STUB_BUNDLED_VITE });
  });

  it('excludes @vitest/eslint-plugin and concretizes a legacy wrapper / range from', async () => {
    fs.writeFileSync(
      path.join(projectPath, 'package.json'),
      JSON.stringify({
        name: 'wrapper-fixture',
        devDependencies: {
          'vite-plus': '^0.1.21',
          vitest: 'npm:@voidzero-dev/vite-plus-test@^0.1.21',
          // Versions independently — never aligned, so never a "change".
          '@vitest/eslint-plugin': '^1.6.0',
          '@vitest/ui': '3.2.4',
        },
      }),
    );

    const changes = await collectToolchainVersionChanges(projectPath);

    expect(changes).toContainEqual({ name: 'vite-plus', from: '0.1.21', to: VITE_PLUS_VERSION });
    expect(changes).toContainEqual({ name: 'vitest', from: '0.1.21', to: VITEST_VERSION });
    expect(changes).toContainEqual({ name: '@vitest/ui', from: '3.2.4', to: VITEST_VERSION });
    expect(changes.some((change) => change.name === '@vitest/eslint-plugin')).toBe(false);
  });

  it('skips a preserved protocol-pinned vite-plus and an unused bare vitest', async () => {
    fs.writeFileSync(
      path.join(projectPath, 'package.json'),
      JSON.stringify({
        name: 'pin-fixture',
        devDependencies: {
          // A file: pin is preserved by the migrator (no version change).
          'vite-plus': 'file:../custom-vite-plus',
          // Bare, unused: removed by the migrator (not bumped).
          vitest: '^3.0.0',
        },
      }),
    );

    const changes = await collectToolchainVersionChanges(projectPath);

    expect(changes.some((change) => change.name === 'vite-plus')).toBe(false);
    expect(changes.some((change) => change.name === 'vitest')).toBe(false);
  });

  it('leaves vite `from` undefined when node_modules/vite is absent', async () => {
    writeProject();
    fs.rmSync(path.join(projectPath, 'node_modules'), { recursive: true, force: true });

    const changes = await collectToolchainVersionChanges(projectPath);

    expect(changes).toContainEqual({ name: 'vite', to: STUB_BUNDLED_VITE });
  });
});

describe('suggestCheckAfterVitePlusUpdate', () => {
  const initialCwd = process.cwd();
  const prettier = '{ "devDependencies": { "prettier": "^3.0.0" } }';
  const lintOff = 'export default { check: { lint: false } };';
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-suggest-check-'));
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(initialCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const releaseNotes = 'Release notes: https://github.com/voidzero-dev/vite-plus/releases';

  /** The steps for a project in `dir` that has Prettier and the workspace package `app`. */
  function suggest(
    files: Record<string, string>,
    { dir = '', name = 'vite-plus', shellDir = process.cwd(), prettier: outcome = '' } = {},
  ) {
    // On macOS and Windows, the temporary directory can have another name in `process.cwd()`.
    const rootDir = path.join(process.cwd(), dir);
    const project = { 'package.json': prettier, 'app/package.json': '{}', ...files };
    for (const [file, content] of Object.entries(project)) {
      fs.mkdirSync(path.dirname(path.join(rootDir, file)), { recursive: true });
      fs.writeFileSync(path.join(rootDir, file), content);
    }
    const report = createMigrationReport();
    report.dependencyUpgrades = [{ name, from: '0.1.21', to: '1.0.0' }];
    report.prettierConfigKept = outcome === 'kept';
    report.prettierMigrated = outcome === 'migrated';
    suggestCheckAfterVitePlusUpdate({ rootDir, workspacePatterns: ['app'] }, report, shellDir);
    return report.manualSteps;
  }

  it.each<[string, Record<string, string>]>([
    ['the project', { '.prettierrc': '{}' }],
    ['a workspace package', { 'app/.prettierrc': '{}' }],
    [
      'a workspace package through a script',
      { 'app/package.json': '{ "scripts": { "format": "prettier --write ." } }' },
    ],
    [
      'a project through combined short options',
      { 'package.json': '{ "scripts": { "format:check": "npx prettier -uc ." } }' },
    ],
    [
      'a workspace package next to Oxfmt',
      { 'app/.prettierrc': '{}', 'vite.config.ts': 'export default { fmt: { semi: false } };' },
    ],
    [
      'a project next to Oxfmt settings and the default hook',
      {
        'package.json': '{ "scripts": { "format": "npx prettier --write ." } }',
        'vite.config.ts': `export default {
          fmt: { singleQuote: true },
          staged: { '*': 'vp check --fix' },
        };`,
      },
    ],
    [
      'a project in a task',
      {
        'vite.config.ts': `export default {
          run: { tasks: { format: { command: 'prettier "**/*.+(js|ts)" --write' } } },
        };`,
      },
    ],
    [
      'a project with invalid scripts',
      { '.prettierrc': '{}', 'app/package.json': '{ "scripts": { "x": 1 } }' },
    ],
    [
      'staged files in the format of old lint-staged versions',
      { 'package.json': '{ "lint-staged": { "linters": { "*": ["prettier --write"] } } }' },
    ],
    [
      'a project with a second default hook in a comment',
      {
        'package.json': '{ "scripts": { "format": "npx prettier --write ." } }',
        'vite.config.ts': `export default {
          // staged: { '*': 'vp check --fix' },
          staged: { '*': 'vp check --fix' },
        };`,
      },
    ],
    [
      'a project with a comment about Oxfmt',
      { '.prettierrc': '{}', 'vite.config.ts': 'export default {}; // TODO: vp fmt or oxfmt' },
    ],
    [
      'staged files',
      { 'package.json': '{ "lint-staged": { "*": "prettier --write --ignore-unknown" } }' },
    ],
    ...['', 'app/'].flatMap((dir): Array<[string, Record<string, string>]> => {
      const rules = '{ "*.ts": "prettier --write --no-semi" }';
      return [
        [
          `the files of a rule in ${dir}package.json`,
          { [`${dir}package.json`]: `{ "lint-staged": ${rules} }` },
        ],
        [
          `the files of a rule in ${dir}.lintstagedrc.json`,
          { [`${dir}.lintstagedrc.json`]: rules },
        ],
        [`the files of a rule in ${dir}.lintstagedrc`, { [`${dir}.lintstagedrc`]: rules }],
        [
          `the files of a rule in ${dir}.lintstagedrc with YAML`,
          { [`${dir}.lintstagedrc`]: "'*.ts': prettier --write --no-semi\n" },
        ],
        [
          `the files of a rule in ${dir}lint-staged.config.js`,
          {
            [`${dir}lint-staged.config.js`]:
              "export default { '*.ts': (files) => `prettier --write ${files.join(' ')}` };",
          },
        ],
      ];
    }),
    [
      'a project without static settings',
      {
        '.prettierrc': '{}',
        'vite.config.ts': "import base from './base.ts';\nexport default { ...base };",
      },
    ],
    [
      'a project with the Oxfmt defaults in a conditional config',
      {
        '.prettierrc': '{}',
        'vite.config.ts': `import { defineConfig } from 'vite-plus';
        export default defineConfig(({ command }) => {
          if (command === 'serve') {
            return { fmt: {} };
          }
          return { fmt: { ignorePatterns: ['src/routeTree.gen.ts'] } };
        });`,
      },
    ],
    [
      'a project that only checks types',
      {
        '.prettierrc': '{}',
        'vite.config.ts': `export default {
          check: { lint: false },
          lint: { extends: [{ options: { typeAware: true } }], options: { typeCheck: true } },
        };`,
      },
    ],
  ])('skips formatting if Prettier formats %s', (_, files) => {
    expect(suggest(files)).toEqual([
      `Run \`vp check --fix --no-fmt\` for new lint issues.\n${releaseNotes}`,
    ]);
  });

  it('skips formatting if the migration kept Prettier', () => {
    const files = {
      '.prettierrc': '{}',
      'vite.config.ts': 'export default { fmt: { singleQuote: true } };',
    };
    expect(suggest(files, { prettier: 'kept' })).toEqual([
      `Run \`vp check --fix --no-fmt\` for new lint issues.\n${releaseNotes}`,
    ]);
  });

  it.each([
    ['the project', 'package.json', '--write', false],
    ['a workspace package', 'app/package.json', '-w', false],
    ['the project', 'package.json', '-uwl', false],
    ['the project', 'package.json', '-uc', true],
    ['the project', 'package.json', '--check', true],
    ['a workspace package', 'app/package.json', '--check', true],
  ])(
    'after the conversion, %s in %s with a kept `prettier %s` command formats with Oxfmt: %s',
    (_, file, option, formats) => {
      const scripts = { fmt: `prettier ${option} --check-ignore-pragma .` };
      const content = JSON.stringify({ scripts, devDependencies: { prettier: '^3.0.0' } });
      expect(suggest({ [file]: content }, { prettier: 'migrated' })).toEqual([
        formats
          ? `Run \`vp check --fix\` for new formatting or lint issues.\n${releaseNotes}`
          : `Run \`vp check --fix --no-fmt\` for new lint issues.\n${releaseNotes}`,
      ]);
    },
  );

  it.each([
    [
      'lint-staged.config.mjs',
      "export default { '*.ts': 'prettier --write' };",
      '// TODO: migrate to oxfmt',
      '--no-fmt',
    ],
    ['.lintstagedrc.yml', "'*.ts': prettier --write", "# '*.ts': vp fmt", '--no-fmt'],
    ['.lintstagedrc', "'*.ts': prettier --write", '# oxfmt', '--no-fmt'],
    [
      'lint-staged.config.mjs',
      "export default { '*.ts': 'eslint --fix' };",
      "// '*.ts': 'prettier --write',",
      '',
    ],
    ['.lintstagedrc.yml', "'*.ts': eslint --fix", "# '*.ts': prettier --write", ''],
  ])('ignores a comment in %s with %s: %s', (file, config, comment, option) => {
    const message = suggest({ [file]: `${config}\n` });
    expect(message).toEqual([expect.stringContaining(`\`vp check --fix ${option}`.trim() + '`')]);
    expect(suggest({ [file]: `${comment}\n${config}\n` })).toEqual(message);
  });

  it.each<[string, Record<string, string>]>([
    ['Prettier is only a dependency', {}],
    ['only a Prettier config is left', { 'package.json': '{}', 'app/.prettierrc': '{}' }],
    [
      'a script runs Oxfmt',
      {
        'package.json': `{
          "scripts": { "format": "vp fmt", "docs": "prettier --write docs" },
          "devDependencies": { "prettier": "^3.0.0" }
        }`,
      },
    ],
    [
      'a script runs an alias of Oxfmt',
      {
        'package.json': `{
          "scripts": { "format": "vp -C . format", "docs": "prettier --write docs" },
          "devDependencies": { "prettier": "^3.0.0" }
        }`,
      },
    ],
    [
      'lint-staged runs Oxfmt',
      {
        '.prettierrc': '{}',
        '.lintstagedrc.json': '{ "*.ts": "vp fmt", "*.md": "prettier --write" }',
      },
    ],
    [
      'lint-staged runs Oxfmt without Vite+',
      { '.lintstagedrc.json': '{ "*.ts": "npx oxfmt", "*.md": "prettier --write" }' },
    ],
    [
      'code only imports Prettier',
      {
        'package.json': `{
          "scripts": { "generate": "node generate.mjs" },
          "lint-staged": { "*": "vp check --fix" },
          "devDependencies": { "prettier": "^3.0.0" }
        }`,
        'generate.mjs': "import { format } from 'prettier';",
      },
    ],
    [
      'a task runs Oxfmt',
      {
        'package.json': '{ "scripts": { "format:docs": "prettier --write docs" } }',
        'vite.config.ts': "export default { run: { tasks: { format: { command: 'vp fmt' } } } };",
      },
    ],
    [
      'a script only has the name of Prettier',
      {
        'package.json':
          '{ "scripts": { "prettier": "turbo run prettier", "lint": "oxlint -c a.json" } }',
        'app/package.json': '{ "scripts": { "prettier": "vp fmt ." } }',
      },
    ],
    [
      'Prettier only formats the output of a generator',
      {
        'package.json':
          '{ "scripts": { "generate": "generate-types | prettier --parser typescript > a.d.ts" } }',
      },
    ],
    [
      'the project has Oxfmt settings',
      { '.prettierrc': '{}', 'vite.config.ts': 'export default { fmt: { semi: false } };' },
    ],
    [
      'the project imports its Oxfmt settings',
      {
        '.prettierrc': '{}',
        'vite.config.ts': "import fmt from './fmt.ts';\nexport default { fmt };",
      },
    ],
    ['only Oxfmt runs', { 'vite.config.ts': lintOff }],
  ])('keeps formatting if %s', (_, files) => {
    expect(suggest(files)).toEqual([
      `Run \`vp check --fix\` for new formatting or lint issues.\n${releaseNotes}`,
    ]);
  });

  it.each<[string, Record<string, string>]>([
    ['Prettier formats the project', { '.prettierrc': '{}', 'vite.config.ts': lintOff }],
    ['Prettier formats a package', { 'app/.prettierrc': '{}', 'vite.config.ts': lintOff }],
    [
      'formatting is off too',
      { 'vite.config.ts': 'export default { check: { fmt: false, lint: false } };' },
    ],
  ])('links only the release notes if lint is off and %s', (_, files) => {
    expect(suggest(files)).toEqual([`Review the formatting and lint changes.\n${releaseNotes}`]);
  });

  it('links only the release notes if `vp check` cannot read the Oxfmt settings', () => {
    const files = {
      'package.json': '{ "devDependencies": { "oxfmt": "^0.60.0" } }',
      '.oxfmtrc.json': '{ "semi": false }',
    };
    expect(suggest(files)).toEqual([`Review the formatting and lint changes.\n${releaseNotes}`]);
  });

  it.each<[string, Record<string, string>, string]>([
    ['my-app', {}, 'Run `vp -C my-app check --fix`'],
    ['my-app', { '.prettierrc': '{}' }, 'Run `vp -C my-app check --fix --no-fmt`'],
    ['apps/my app', {}, 'Run `vp -C "apps/my app" check --fix`'],
    ['@scope/app', {}, 'Run `vp -C ./@scope/app check --fix`'],
    ['$app', {}, 'In $app, run `vp check --fix`'],
  ])('points the command at %s', (dir, files, command) => {
    expect(suggest(files, { dir })).toEqual([expect.stringContaining(`${command} for new `)]);
  });

  it.each([
    ['..', 'my-app', 'Run `vp -C my-app check --fix`'],
    ['src', '.', 'Run `vp -C .. check --fix`'],
  ])(
    'names the project from the shell in %s if `-C` changed the directory',
    (shell, dir, command) => {
      const shellDir = path.resolve(dir, shell);
      fs.mkdirSync(dir, { recursive: true });
      process.chdir(dir);
      expect(suggest({}, { shellDir })).toEqual([expect.stringContaining(`${command} for new `)]);
    },
  );

  it('suggests nothing if vite-plus stays', () => {
    expect(suggest({}, { name: 'vitest' })).toEqual([]);
  });
});

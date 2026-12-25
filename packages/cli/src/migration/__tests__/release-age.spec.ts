import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PackageManager } from '../../types/index.ts';
import { readYamlFile } from '../../utils/yaml.ts';
import { rewriteReleaseAgeExclusions } from '../migrator/release-age.ts';
import { RELEASE_AGE_EXEMPT_PACKAGES } from '../migrator/shared.ts';
import { createMigrationReport } from '../report.ts';

interface Source {
  from: string;
  userFile: string;
  content?: string;
  /** Lines that the project's own file needs to select it. */
  extra?: string;
  env?: Record<string, string>;
}

let project: string;
let home: string;

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-release-age-'));
  project = path.join(root, 'project');
  home = path.join(root, 'home');
  fs.mkdirSync(project);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(project, 'package.json'), '{"name":"test"}');
  for (const name of Object.keys(process.env)) {
    if (/^p?npm_config_/i.test(name)) {
      vi.stubEnv(name, undefined);
    }
  }
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('XDG_CONFIG_HOME', undefined);
  vi.stubEnv('NPM_CONFIG_GLOBALCONFIG', path.join(home, 'no-global.npmrc'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(path.dirname(project), { recursive: true, force: true });
});

describe.each([
  {
    packageManager: PackageManager.npm,
    file: '.npmrc',
    gate: 'min-release-age=7\n',
    userHeader: '',
    list: (name: string) => `min-release-age-exclude[]=${name}\n`,
    sources: [
      { from: 'the user config', userFile: '.npmrc' },
      {
        from: 'the user config with `workspaces=true` in the project',
        userFile: '.npmrc',
        extra: 'workspaces=true\n',
      },
      {
        from: 'a user config that the project selects',
        userFile: 'enterprise.npmrc',
        extra: 'userconfig=../home/enterprise.npmrc\n',
      },
      {
        from: 'NPM_CONFIG_USERCONFIG',
        userFile: 'enterprise.npmrc',
        env: { NPM_CONFIG_USERCONFIG: '~/enterprise.npmrc' },
      },
      {
        from: 'NPM_CONFIG_GLOBALCONFIG',
        userFile: 'global.npmrc',
        env: { NPM_CONFIG_GLOBALCONFIG: '~/global.npmrc' },
      },
      {
        from: 'the environment',
        userFile: 'unused',
        env: { NPM_CONFIG_MIN_RELEASE_AGE_EXCLUDE: 'vite-plus' },
      },
    ] as Array<Source>,
  },
  {
    packageManager: PackageManager.bun,
    file: 'bunfig.toml',
    gate: '[install]\nminimumReleaseAge = 604800\n',
    userHeader: '[install]\n',
    list: (name: string) => `minimumReleaseAgeExcludes = ["${name}"]\n`,
    sources: [
      { from: 'the user config', userFile: '.bunfig.toml' },
      {
        from: 'a dotted key',
        userFile: '.bunfig.toml',
        content: 'install.minimumReleaseAgeExcludes = ["@acme/widget"]\n',
      },
      {
        from: 'an inline table',
        userFile: '.bunfig.toml',
        content: 'install = { minimumReleaseAgeExcludes = ["@acme/widget"] }\n',
      },
      {
        from: 'XDG_CONFIG_HOME',
        userFile: 'config/.bunfig.toml',
        env: { XDG_CONFIG_HOME: 'config' },
      },
    ] as Array<Source>,
  },
])(
  'release-age list of $packageManager',
  ({ packageManager, file, gate, userHeader, list, sources }) => {
    const read = () => fs.readFileSync(path.join(project, file), 'utf8');

    it.each(sources)('keeps the list from $from', ({ userFile, content, extra = '', env = {} }) => {
      const source = gate + extra;
      fs.writeFileSync(path.join(project, file), source);
      fs.mkdirSync(path.dirname(path.join(home, userFile)), { recursive: true });
      const inherited = packageManager === PackageManager.npm ? 'vite-plus' : '@acme/widget';
      fs.writeFileSync(path.join(home, userFile), content ?? userHeader + list(inherited));
      for (const [name, value] of Object.entries(env)) {
        vi.stubEnv(name, name === 'XDG_CONFIG_HOME' ? path.join(home, value) : value);
      }

      expect(rewriteReleaseAgeExclusions(project, packageManager, { dryRun: true })).toBe(false);
      const report = createMigrationReport();
      expect(rewriteReleaseAgeExclusions(project, packageManager, { report })).toBe(false);
      expect(read()).toBe(source);
      expect(report.warnings).toEqual([expect.stringContaining(`${file} is unchanged`)]);
      // A failed npm lookup also leaves the file unchanged, but reports every package as missing.
      expect(report.warnings[0]).not.toContain(inherited);
      expect(report.warnings[0]).toContain(
        packageManager === PackageManager.npm ? '@vitest/*' : 'minimumReleaseAgeExcludes',
      );
    });

    it('adds to the list of the project without the names of the user', () => {
      fs.writeFileSync(path.join(project, file), gate + list('vitest'));
      fs.writeFileSync(path.join(home, sources[0].userFile), userHeader + list('@acme/widget'));
      const report = createMigrationReport();
      expect(rewriteReleaseAgeExclusions(project, packageManager, { report })).toBe(true);
      expect(read()).toContain('vite-plus');
      expect(read()).not.toContain('@acme');
      expect(report.warnings).toEqual([]);
    });

    it('does not warn when the list of the user has all packages', () => {
      fs.writeFileSync(path.join(project, file), gate);
      rewriteReleaseAgeExclusions(project, packageManager);
      fs.renameSync(path.join(project, file), path.join(home, sources[0].userFile));
      fs.writeFileSync(path.join(project, file), gate);
      const report = createMigrationReport();
      expect(rewriteReleaseAgeExclusions(project, packageManager, { report })).toBe(false);
      expect(read()).toBe(gate);
      expect(report.warnings).toEqual([]);
    });

    it.runIf(packageManager === PackageManager.npm)(
      'keeps the file when npm cannot tell whether there is a list',
      () => {
        vi.stubEnv('NPM_CONFIG_WORKSPACE', 'member');
        fs.writeFileSync(path.join(project, file), gate);
        const report = createMigrationReport();
        expect(rewriteReleaseAgeExclusions(project, packageManager, { report })).toBe(false);
        expect(read()).toBe(gate);
        expect(report.warnings).toEqual([expect.stringContaining('add these packages')]);
      },
    );

    it('writes the first list when there is no other', () => {
      fs.writeFileSync(path.join(project, file), gate);
      expect(rewriteReleaseAgeExclusions(project, packageManager)).toBe(true);
      expect(read()).toContain('vite-plus');
    });
  },
);

interface PnpmFiles {
  npmrc?: string;
  yaml?: string;
}

/** Write a file of the user. The folders `home` and `config` are next to the project. */
function writeUserFile(file: string, content: string) {
  const root = path.dirname(project);
  vi.stubEnv('XDG_CONFIG_HOME', path.join(root, 'config'));
  fs.mkdirSync(path.join(root, 'config/pnpm'), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

/** Exempt the packages, and return the files. */
function exemptPnpm(
  pnpmVersion: string | undefined,
  { npmrc = '', yaml = '' }: PnpmFiles,
  // npm starts slowly, and it is only needed for the files in `home`.
  npm = fs.readdirSync(home).length > 0 ? 'npm' : 'missing-npm',
) {
  fs.writeFileSync(path.join(project, '.npmrc'), npmrc);
  fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), yaml);
  const report = createMigrationReport();
  const rewrite = (dryRun: boolean) =>
    rewriteReleaseAgeExclusions(project, PackageManager.pnpm, { dryRun, report, npm, pnpmVersion });
  const read = () => ({
    npmrc: fs.readFileSync(path.join(project, '.npmrc'), 'utf8'),
    yaml: fs.readFileSync(path.join(project, 'pnpm-workspace.yaml'), 'utf8'),
  });

  const pending = rewrite(true);
  expect(read()).toEqual({ npmrc, yaml });
  expect(rewrite(false)).toBe(pending);
  const files = read();
  expect(rewrite(true)).toBe(false);
  return {
    changed: pending,
    ...files,
    list: readYamlFile(path.join(project, 'pnpm-workspace.yaml'))?.minimumReleaseAgeExclude,
    warnings: report.warnings,
  };
}

describe('release-age list of pnpm', () => {
  const gate = 'minimum-release-age=1440\n';
  const own = 'minimum-release-age-exclude[]=@acme/*\n';
  const managed = [...RELEASE_AGE_EXEMPT_PACKAGES];

  it.each<[string | undefined, PnpmFiles]>([
    ['10.19.0', { npmrc: gate }],
    ['10.33.0+sha512.abc', { npmrc: gate }],
    ['<11', { npmrc: gate }],
    ['10.33.0', { npmrc: `\uFEFF${gate}` }],
    ['10.33.0', { npmrc: '"minimum-release-age" = "1440" ; one day\r\n' }],
    ['10.33.0', { npmrc: 'minimum-release-age=${AGE}\n' }],
    ['10.33.0', { npmrc: 'minimum-release-age[]=1440\nminimum-release-age=0\n' }],
    // pnpm ignores a list without brackets, unless it has a `*`.
    ['10.33.0', { npmrc: `${gate}minimum-release-age-exclude=next,@next/env\n` }],
    ['11.0.0-rc.1', { yaml: 'minimumReleaseAgeStrict: true\n' }],
    ['^12.0.0', { yaml: "minimumReleaseAgeStrict: 'true'\n" }],
    ['latest', { yaml: 'minimumReleaseAgeStrict: true\n' }],
    [undefined, { yaml: 'minimumReleaseAgeStrict: true\n' }],
    ['10.33.0', { yaml: 'minimumReleaseAge: 60\n' }],
    ['12.30.1', { yaml: 'minimumReleaseAge: ${AGE}\n' }],
  ])('adds the first list to pnpm-workspace.yaml for pnpm %s with %j', (version, files) => {
    const { npmrc, list, warnings } = exemptPnpm(version, files);

    expect(list).toEqual(managed);
    expect(npmrc).toBe(files.npmrc ?? '');
    expect(warnings).toEqual([]);
  });

  const yamlGate = 'minimumReleaseAge: 60\n';
  const ownYaml = 'minimumReleaseAgeExclude: ["@acme/*", vite-plus]\n';
  const ownRc = `${own}minimum-release-age-exclude[]=vite-plus\n`;

  it.each<[string, PnpmFiles, string, string]>([
    ['10.33.0', { npmrc: gate }, 'home/.npmrc', ownRc],
    ['10.33.0', { yaml: yamlGate }, 'home/.npmrc', ownRc],
    ['10.16.0', { yaml: yamlGate }, 'config/pnpm/rc', ownRc],
    ['11.25.0', { yaml: 'minimumReleaseAgeStrict: true\n' }, 'config/pnpm/config.yaml', ownYaml],
    ['12.30.1', { yaml: yamlGate }, 'config/pnpm/config.yaml', ownYaml],
    [
      '12.30.1',
      { yaml: `${yamlGate}minimumReleaseAgeExclude:\n` },
      'config/pnpm/config.yaml',
      ownYaml,
    ],
  ])(
    'keeps the list of the user for pnpm %s with %j and a list in %s',
    (version, files, file, content) => {
      writeUserFile(file, content);

      const { changed, warnings } = exemptPnpm(version, files);

      expect(changed).toBe(false);
      expect(warnings).toEqual([expect.stringContaining('to your own list: @voidzero-dev/*, ')]);

      const all = managed.map((name) =>
        file.endsWith('.yaml') ? `  - "${name}"\n` : `minimum-release-age-exclude[]=${name}\n`,
      );
      const header = file.endsWith('.yaml') ? 'minimumReleaseAgeExclude:\n' : '';
      writeUserFile(file, header + all.join(''));
      expect(exemptPnpm(version, files)).toMatchObject({ changed: false, warnings: [] });
    },
  );

  it.each<[string, PnpmFiles, string, string]>([
    // pnpm 10 and later versions read different files.
    ['12.30.1', { yaml: yamlGate }, 'home/.npmrc', ownRc],
    ['10.33.0', { yaml: yamlGate }, 'config/pnpm/config.yaml', ownYaml],
    // There are no names to keep.
    ['12.30.1', { yaml: yamlGate }, 'config/pnpm/config.yaml', 'minimumReleaseAgeExclude: [""]\n'],
    ['10.33.0', { yaml: yamlGate }, 'home/.npmrc', 'minimum-release-age-exclude=\n'],
    ['12.30.1', { yaml: yamlGate }, 'config/pnpm/config.yaml', '# minimumReleaseAgeExclude:\n'],
    ['11.25.0', { yaml: yamlGate }, 'config/pnpm/config.yaml', 'minimumReleaseAgeExclude:\n'],
    // pnpm reads the list only from this key at the top level.
    [
      '12.30.1',
      { yaml: yamlGate },
      'config/pnpm/config.yaml',
      'minimumReleaseAgeExcludePrune: true\n',
    ],
    [
      '12.30.1',
      { yaml: yamlGate },
      'config/pnpm/config.yaml',
      'globalPackagesConfig:\n  minimumReleaseAgeExclude: ["@acme/*"]\n',
    ],
    ['10.33.0', { yaml: yamlGate }, 'config/pnpm/rc', `[section]\n${ownRc}`],
    ['10.33.0', { yaml: yamlGate }, 'home/.npmrc', gate],
    // The project already hides the list of the user.
    ['10.33.0', { yaml: `${yamlGate}minimumReleaseAgeExclude:\n` }, 'home/.npmrc', ownRc],
    [
      '11.25.0',
      { yaml: `${yamlGate}minimumReleaseAgeExclude: []\n` },
      'config/pnpm/config.yaml',
      ownYaml,
    ],
  ])(
    'adds a list for pnpm %s with %j and %s that does not apply',
    (version, files, file, content) => {
      writeUserFile(file, content);

      expect(exemptPnpm(version, files)).toMatchObject({ list: managed, warnings: [] });
    },
  );

  it.each([
    ['12.22.0', 'config/pnpm/config.yaml', 'home/config.yaml'],
    ['12.23.0', 'home/config.yaml', 'config/pnpm/config.yaml'],
  ])('reads the config folder that pnpm %s uses with PNPM_CONFIG_HOME', (version, read, other) => {
    vi.stubEnv('PNPM_CONFIG_HOME', home);
    writeUserFile(other, ownYaml);
    expect(exemptPnpm(version, { yaml: yamlGate })).toMatchObject({ list: managed, warnings: [] });

    writeUserFile(read, 'own: &own { minimumReleaseAgeExclude: ["@acme/*"] }\n<<: *own\n');
    const { changed, warnings } = exemptPnpm(version, { yaml: yamlGate });

    expect(changed).toBe(false);
    expect(warnings).toHaveLength(1);
  });

  it.each([
    ['10.18.3', 'npm_config_minimum_release_age_exclude', '@acme/*', 1],
    ['10.33.0', 'npm_config_minimum_release_age_exclude', '@acme/*', 1],
    ['11.28.8', 'PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE', '["@acme/*"]', 1],
    ['12.30.1', 'pnpm_config_minimum_release_age_exclude', '["*"]', 0],
    // pnpm 12 ignores a value that is not an array.
    ['12.30.1', 'pnpm_config_minimum_release_age_exclude', '*', 1],
  ])('keeps the list in a variable for pnpm %s: %s=%s', (version, name, value, count) => {
    writeUserFile('home/.npmrc', '');
    vi.stubEnv(name, value);

    const { changed, warnings } = exemptPnpm(version, { yaml: yamlGate });

    expect(changed).toBe(false);
    expect(warnings).toHaveLength(count);
  });

  it.each([
    [
      '10.33.0',
      'config/pnpm/rc',
      `public-hoist-pattern[]=*\n${own}public-hoist-pattern[]=vitest\n`,
    ],
    [
      '12.30.1',
      'config/pnpm/config.yaml',
      `minimumReleaseAgeExclude:
# * and vitest

  - "@acme/*"
publicHoistPattern: ["*", vitest]
`,
    ],
    ['10.18.3', 'home/.npmrc', 'minimum-release-age-exclude=@acme/foo\n'],
    ['12.30.1', 'config/pnpm/config.yaml', 'minimumReleaseAgeExclude: [123]\n'],
    [
      '12.30.1',
      'config/pnpm/config.yaml',
      'minimumReleaseAge: 60\rminimumReleaseAgeExclude: ["@acme/*"]\r',
    ],
  ])('reads only the list of the user for pnpm %s in %s', (version, file, content) => {
    writeUserFile(file, content);

    const { changed, warnings } = exemptPnpm(version, { yaml: yamlGate });

    expect(changed).toBe(false);
    expect(warnings).toEqual([expect.stringContaining(managed.join(', '))]);
  });

  it.each([
    // Patterns work since pnpm 10.17.
    ['10.16.1', '[]=*', 1],
    ['10.17.0', '[]=*', 0],
    ['10.17.0', '[]=*\nminimum-release-age-exclude[]=!vite', 1],
    // Only pnpm knows what a value without brackets exempts.
    ['10.33.0', '=@acme/*', 1],
    ['10.33.0', '=${UNSET?}*', 1],
    ['10.33.0', '="#*"', 1],
  ])('does not hide a list of the user for pnpm %s: %s', (version, value, count) => {
    const list = `minimum-release-age-exclude${value}\n`;
    for (const file of ['home/.npmrc', 'config/pnpm/rc']) {
      writeUserFile(file, list);
      const { changed, warnings } = exemptPnpm(version, { yaml: yamlGate });

      expect(changed).toBe(false);
      expect(warnings).toHaveLength(count);
      fs.rmSync(path.join(path.dirname(project), file));
    }
  });

  it.each([
    ['10.33.0', own, 'config/pnpm/rc', 'minimum-release-age-exclude[]=*\n'],
    ['12.30.1', '', 'config/pnpm/config.yaml', 'minimumReleaseAgeExclude: ["*"]\n'],
  ])('warns when the user has two lists for pnpm %s', (version, npmrc, file, content) => {
    writeUserFile('home/.npmrc', npmrc);
    writeUserFile(file, content);
    vi.stubEnv('pnpm_config_minimum_release_age_exclude', '[]');

    const { changed, warnings } = exemptPnpm(version, { yaml: yamlGate });

    expect(changed).toBe(false);
    expect(warnings).toEqual([expect.stringContaining(managed.join(', '))]);
  });

  it.each([
    ['10.16.1', '@acme/foo,react'],
    ['10.33.0', '${EXCLUDE}'],
    ['10.33.0', '"#*"'],
  ])('does not hide an unclear value of the project for pnpm %s: %s', (version, value) => {
    const npmrc = `minimum-release-age-exclude=${value}\n`;
    const { changed, warnings } = exemptPnpm(version, { npmrc, yaml: yamlGate });

    expect(changed).toBe(false);
    expect(warnings).toEqual([expect.stringContaining(managed.join(', '))]);
  });

  it.each([
    ['the project', 'userconfig=../home/other.npmrc\n', {}],
    ['a variable', '', { npm_config_globalconfig: 'other.npmrc' }],
  ])('keeps the list in a file that %s selects for pnpm 10', (_name, npmrc, env) => {
    writeUserFile('home/other.npmrc', own);
    for (const [name, file] of Object.entries(env)) {
      vi.stubEnv(name, path.join(home, file));
    }

    const { changed, warnings } = exemptPnpm('10.33.0', { npmrc, yaml: yamlGate });

    expect(changed).toBe(false);
    expect(warnings).toHaveLength(1);
  });

  it.each([
    { name: 'with devEngines for another version', npm: 'npm' },
    { name: 'without npm', npm: 'missing-npm' },
  ])('keeps the list in .npmrc for pnpm 10 $name', ({ npm }) => {
    writeUserFile('home/.npmrc', own);
    fs.writeFileSync(
      path.join(project, 'package.json'),
      '{ "devEngines": { "packageManager": { "name": "pnpm", "version": "10.33.0" } } }',
    );

    expect(exemptPnpm('10.33.0', { yaml: yamlGate }, npm).changed).toBe(false);
  });

  it('ignores a user config that it cannot read', () => {
    fs.mkdirSync(path.join(home, '.npmrc'));
    writeUserFile('config/pnpm/config.yaml', '');
    fs.symlinkSync('rc', path.join(path.dirname(project), 'config/pnpm/rc'));

    expect(exemptPnpm('10.33.0', { yaml: yamlGate })).toMatchObject({
      list: managed,
      warnings: [],
    });
  });

  it.each<[string, PnpmFiles]>([
    ['10.33.0', { npmrc: gate }],
    ['11.25.0', { yaml: 'minimumReleaseAgeStrict: true\n' }],
  ])('adds to the list in pnpm-workspace.yaml for pnpm %s with %j', (version, files) => {
    const yaml = `${files.yaml ?? ''}minimumReleaseAgeExclude:\n  # Ours\n  - '@acme/*'\n`;
    const result = exemptPnpm(version, { npmrc: `${files.npmrc ?? ''}${own}`, yaml });

    expect(result.list).toEqual(['@acme/*', ...managed]);
    expect(result.yaml.startsWith(yaml)).toBe(true);
    expect(result.npmrc).toBe(`${files.npmrc ?? ''}${own}`);
  });

  it.each([
    { value: '', names: [] },
    { value: '~', names: [] },
    { value: '*own', names: ['@acme/*'] },
  ])('replaces the value "$value" and keeps its comments', ({ value, names }) => {
    const { list, yaml } = exemptPnpm('11.25.0', {
      yaml: `minimumReleaseAgeStrict: true
trust: &own ['@acme/*']
minimumReleaseAgeExclude: # Before
  # Above
  ${value} # After
`,
    });

    expect(list).toEqual([...names, ...managed]);
    expect(yaml.match(/#.*/g)).toEqual(['# Before', '# Above', '# After']);
  });

  it('keeps the comment above the next key when the value is empty', () => {
    const next = '# Fail on a wrong Node.js version\nengineStrict: true\n';
    const { yaml } = exemptPnpm('11.25.0', {
      yaml: `minimumReleaseAgeStrict: true\nminimumReleaseAgeExclude:\n${next}`,
    });

    expect(yaml).toContain('\n  # Fail on a wrong Node.js version\n\nengineStrict: true\n');
  });

  it('creates pnpm-workspace.yaml', () => {
    fs.writeFileSync(path.join(project, '.npmrc'), gate);

    expect(
      rewriteReleaseAgeExclusions(project, PackageManager.pnpm, { pnpmVersion: '10.33.0' }),
    ).toBe(true);
    expect(readYamlFile(path.join(project, 'pnpm-workspace.yaml'))).toEqual({
      minimumReleaseAgeExclude: managed,
    });
  });

  it.each<[string, PnpmFiles]>([
    ['10.33.0', { npmrc: `${own}${gate}`, yaml: '' }],
    ['10.16.0', { npmrc: own, yaml: 'minimumReleaseAge: 60\n' }],
  ])('adds to the list in .npmrc for pnpm %s with %j', (version, files) => {
    const { npmrc, yaml } = exemptPnpm(version, files);

    const added = managed.map((name) => `minimum-release-age-exclude[]=${name}\n`).join('');
    expect(npmrc).toBe(files.npmrc?.replace(own, `${own}${added}`));
    expect(yaml).toBe(files.yaml);
  });

  it.each<[string | undefined, PnpmFiles]>([
    // These versions reject the aliased `vite` even with a list.
    ['10.18.3', { npmrc: gate }],
    // These versions don't read the age in .npmrc.
    ['11.25.0', { npmrc: gate }],
    ['latest', { npmrc: gate }],
    [undefined, { npmrc: gate }],
    // Only pnpm 11 and later have a default age.
    ['10.33.0', { yaml: 'minimumReleaseAgeStrict: true\n' }],
    ['11.25.0', { yaml: 'minimumReleaseAgeStrict: false\n' }],
    ['10.33.0', { npmrc: `${gate}minimum-release-age=0 # off\n` }],
    ['10.33.0', { npmrc: 'minimum-release-age=true\n' }],
    ['10.33.0', { npmrc: `# ${gate}` }],
    ['10.33.0', { npmrc: `[foo]\n${gate}` }],
    // These values can exempt every package.
    ['10.33.0', { npmrc: `${gate}minimum-release-age-exclude=react,@acme/*\n` }],
    ['10.33.0', { npmrc: `${gate}minimum-release-age-exclude=!react\n` }],
    // The age in pnpm-workspace.yaml wins.
    ['10.33.0', { npmrc: gate, yaml: 'minimumReleaseAge: 0\n' }],
    // These versions do not know the setting.
    ['10.15.1', { yaml: 'minimumReleaseAge: 60\n' }],
    ['10.33.0', { npmrc: gate, yaml: 'minimumReleaseAgeExclude: react\n' }],
  ])('changes nothing for pnpm %s with %j', (version, files) => {
    expect(exemptPnpm(version, files).changed).toBe(false);
  });
});

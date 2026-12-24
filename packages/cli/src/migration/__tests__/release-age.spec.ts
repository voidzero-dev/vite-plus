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
    if (/^npm_config_/i.test(name)) {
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

/** Exempt the packages, and return the files. */
function exemptPnpm(pnpmVersion: string | undefined, { npmrc = '', yaml = '' }: PnpmFiles) {
  fs.writeFileSync(path.join(project, '.npmrc'), npmrc);
  fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), yaml);
  const rewrite = (dryRun: boolean) =>
    rewriteReleaseAgeExclusions(project, PackageManager.pnpm, { dryRun, pnpmVersion });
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
  };
}

describe('the pnpm gates outside minimumReleaseAge', () => {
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
  ])('adds the first list to pnpm-workspace.yaml for pnpm %s with %j', (version, files) => {
    const { npmrc, list } = exemptPnpm(version, files);

    expect(list).toEqual(managed);
    expect(npmrc).toBe(files.npmrc ?? '');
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

  it('adds to the list in .npmrc', () => {
    const { npmrc, yaml } = exemptPnpm('10.33.0', { npmrc: `${own}${gate}` });

    expect(npmrc).toBe(
      `${own}${managed.map((name) => `minimum-release-age-exclude[]=${name}\n`).join('')}${gate}`,
    );
    expect(yaml).toBe('');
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
    ['10.33.0', { npmrc: `${gate}minimum-release-age-exclude=\${EXCLUDE}\n` }],
    // The writer of pnpm-workspace.yaml handles the age there.
    ['10.33.0', { npmrc: gate, yaml: 'minimumReleaseAge: 0\n' }],
    ['10.33.0', { npmrc: gate, yaml: 'minimumReleaseAge: 60\n' }],
    ['10.33.0', { npmrc: gate, yaml: 'minimumReleaseAgeExclude: react\n' }],
  ])('changes nothing for pnpm %s with %j', (version, files) => {
    expect(exemptPnpm(version, files).changed).toBe(false);
  });
});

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

function pnpmrcExclusions(names: ReadonlyArray<string>): string {
  return names.map((name) => `minimum-release-age-exclude[]=${name}\n`).join('');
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
  npm = 'npm',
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
    ['>=10.19 <11', { npmrc: gate }],
    ['10.33.0', { npmrc: `\uFEFF${gate}` }],
    ['10.33.0', { npmrc: '"minimum-release-age" = "1440" ; one day\r\n' }],
    ['10.33.0', { npmrc: 'minimum-release-age=${AGE}\n' }],
    ['10.33.0', { npmrc: 'minimum-release-age[]=1440\nminimum-release-age=0\n' }],
    ['10.33.0', { npmrc: `${gate}minimum-release-age-exclude=\n` }],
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

  it.each([
    ['\u00a0minimum-release-age\u00a0=1440\n', true],
    [`\v${gate}`, true],
    ['${AGE_KEY}=1440\n', true],
    ['${OPTIONAL_AGE_KEY:-minimum-release-age}=1440\n', true],
    [String.raw`"\u006d${'${OPTIONAL_AGE_KEY:-inimum-release-age}'}"=1440` + '\n', true],
    ['${OPTIONAL_AGE_KEY-minimum-release-age}=1440\n', true],
    ['${EMPTY_AGE_KEY:-minimum-release-age}=1440\n', true],
    ['${EMPTY_AGE_KEY-minimum-release-age}=1440\n', false],
    ['${OPTIONAL_AGE_KEY}=1440\n', false],
    [`[section\n${gate}`, true],
    [` [section]\n${gate}`, true],
    [`[section] \n${gate}`, true],
    ['//${HOST}/:_authToken=${AGE_KEY}=1440\n', false],
  ])('finds a top-level .npmrc age setting in %j', (npmrc, hasAge) => {
    vi.stubEnv('AGE_KEY', 'minimum-release-age');
    vi.stubEnv('EMPTY_AGE_KEY', '');
    vi.stubEnv('OPTIONAL_AGE_KEY', undefined);
    vi.stubEnv('HOST', 'registry.example.invalid');

    expect(exemptPnpm('10.33.0', { npmrc })).toMatchObject({
      changed: hasAge,
      npmrc,
      list: hasAge ? managed : undefined,
      warnings: [],
    });
  });

  it('warns when a project .npmrc exclusion key comes from the environment', () => {
    vi.stubEnv('EXCLUSION_KEY', 'minimum-release-age-exclude');
    const npmrc = `${gate}\${EXCLUSION_KEY}[]=@acme/*\n`;

    expect(exemptPnpm('10.33.0', { npmrc })).toMatchObject({
      changed: false,
      npmrc,
      list: undefined,
      warnings: [expect.stringContaining(managed.join(', '))],
    });
  });

  const yamlGate = 'minimumReleaseAge: 60\n';
  const ownYaml = 'minimumReleaseAgeExclude: ["@acme/*", vite-plus]\n';
  const ownRc = `${own}minimum-release-age-exclude[]=vite-plus\n`;
  const pinYaml = 'minimumReleaseAgeExclude: ["@acme/*", "vite-plus@1.11.0"]\n';

  it.each<[string, PnpmFiles, string, string]>([
    ['10.33.0', { npmrc: gate }, 'home/.npmrc', ownRc],
    ['10.33.0', { yaml: yamlGate }, 'home/.npmrc', ownRc],
    ['10.33.0', { yaml: yamlGate }, 'config/pnpm/rc', ownRc],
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
      const expected = managed.slice(1);
      expect(warnings).toEqual([
        expect.stringContaining(`has these packages: ${expected.join(', ')}`),
      ]);
    },
  );

  const allRc = pnpmrcExclusions(managed);
  const allYaml = `minimumReleaseAgeExclude: ${JSON.stringify(managed)}\n`;

  it.each([
    ['10.17.0', ''],
    ['10.33.0', ''],
    // Without the variable, pnpm 10 ignores the whole file, but CI can set it.
    ['10.33.0', '//registry.npmjs.org/:_authToken=${MISSING_PNPM_ENV}\n'],
    ['10.33.0', 'store-dir-${MISSING_PNPM_ENV}=store\n'],
  ])('adds to the list in .npmrc for each age that pnpm %s uses with it (%j)', (version, line) => {
    vi.stubEnv('MISSING_PNPM_ENV', undefined);
    const added = allRc + (version === '10.17.0' ? pnpmrcExclusions(['vite']) : '');
    for (const [yaml, age] of [
      ['', gate],
      [yamlGate, ''],
    ]) {
      expect(exemptPnpm(version, { yaml, npmrc: age + own + line })).toMatchObject({
        npmrc: age + own + added + line,
        yaml,
        warnings: [],
      });
    }
  });

  it.each([
    ['NPM_CONFIG_USERCONFIG', 'home/other.npmrc'],
    ['NPM_CONFIG_GLOBALCONFIG', 'home/global.npmrc'],
  ])('warns if pnpm drops the file selected by %s', (setting, file) => {
    vi.stubEnv('MISSING_PNPM_ENV', undefined);
    vi.stubEnv(setting, path.join(path.dirname(project), file));
    writeUserFile(file, allRc + 'store-dir=${MISSING_PNPM_ENV}\n');
    expect(exemptPnpm('10.33.0', { yaml: yamlGate })).toMatchObject({
      changed: false,
      warnings: [expect.stringContaining(managed.join(', '))],
    });
  });

  it.each([
    ['home/.npmrc', undefined, '\n'],
    ['home/user.npmrc', 'NPM_CONFIG_USERCONFIG', '\n'],
    ['home/global.npmrc', 'NPM_CONFIG_GLOBALCONFIG', '\n'],
    ['home/.npmrc', undefined, '\r\n'],
  ])('writes the first list with an unset token in %s (%s, %j)', (file, setting, newline) => {
    vi.stubEnv('MISSING', undefined);
    if (setting) {
      vi.stubEnv(setting, path.join(path.dirname(project), file));
    }
    writeUserFile(file, '//registry.npmjs.org/:_authToken=${MISSING}' + newline);

    expect(exemptPnpm('10.33.0', { yaml: yamlGate })).toMatchObject({
      changed: true,
      list: managed,
      warnings: [],
    });
  });

  describe.each(['10.16.1', '10.33.0'])('pnpm %s', (version) => {
    it.each([
      ['.npmrc', ''],
      ['.npmrc', '""'],
      ['user.npmrc', ''],
      ['user.npmrc', '""'],
    ])(
      'preserves global exemptions with an unset token and an empty list in %s (%j)',
      (file, value) => {
        vi.stubEnv('MISSING', undefined);
        vi.stubEnv('NPM_CONFIG_GLOBALCONFIG', path.join(home, 'global.npmrc'));
        if (file === 'user.npmrc') {
          vi.stubEnv('NPM_CONFIG_USERCONFIG', path.join(home, file));
        }
        writeUserFile('home/global.npmrc', pnpmrcExclusions(['q']));
        writeUserFile(
          `home/${file}`,
          '//registry.npmjs.org/:_authToken=${MISSING}\n' +
            `minimum-release-age-exclude=${value}\n`,
        );

        expect(exemptPnpm(version, { yaml: yamlGate })).toMatchObject({
          changed: false,
          yaml: yamlGate,
          warnings: [expect.stringContaining('has these packages: vite-plus')],
        });
      },
    );
  });

  it.each(['project', 'user'])('warns when an empty %s rc entry masks the user rc list', (file) => {
    writeUserFile('config/pnpm/rc', allRc);
    const empty = 'minimum-release-age-exclude=""\n';
    if (file === 'user') {
      writeUserFile('home/.npmrc', empty);
    }
    expect(
      exemptPnpm('10.33.0', { yaml: yamlGate, npmrc: file === 'project' ? empty : '' }),
    ).toMatchObject({
      changed: false,
      warnings: [expect.stringContaining(managed.join(', '))],
    });
  });

  it.each([
    [
      '10.33.0',
      '.pnpmfile.cjs',
      'module.exports = { hooks: { updateConfig(config) { config.minimumReleaseAgeExclude ??= []; return config; } } };',
    ],
    [
      '10.33.0',
      '.pnpmfile.cjs',
      'const { readFileSync } = require("node:fs"); module.exports = { hooks: { updateConfig(config) { return { ...JSON.parse(readFileSync("policy.json", "utf8")), ...config }; } } };',
    ],
    ['10.33.0', '.pnpmfile.cjs', 'module.exports = require("./policy.cjs");'],
    ['10.33.0', '.pnpmfile.cjs', String.raw`module.exports = \u0072equire("./policy.cjs");`],
    ['10.33.0', '.pnpmfile.cjs', 'module.exports = require /* policy */ ("./policy.cjs");'],
    ['10.33.0', '.pnpmfile.cjs', 'module.exports = require(/* policy */ "./policy.cjs");'],
    ['10.33.0', '.pnpmfile.cjs', 'module.exports = require(policyPath);'],
    ['10.33.0', '.pnpmfile.cjs', 'module.exports = (require)("./policy.cjs");'],
    ['10.33.0', '.pnpmfile.cjs', 'module.exports = require?.("./policy.cjs");'],
    ['10.33.0', '.pnpmfile.cjs', 'const load = require;'],
    ['10.33.0', '.pnpmfile.cjs', 'const { createRequire } = require("node:module");'],
    ['10.33.0', '.pnpmfile.cjs', 'const = ;'],
    ['10.33.0', '.pnpmfile.cjs', 'const x = 1; const x = 2;'],
    [
      '11.22.0',
      '.pnpmfile.mjs',
      'import { createReadStream } from "node:fs"; export const hooks = { async updateConfig(config) { let text = ""; for await (const chunk of createReadStream("policy.json", "utf8")) text += chunk; return { ...JSON.parse(text), ...config }; } };',
    ],
    ['11.22.0', '.pnpmfile.mjs', 'export const { hooks } = await import("./policy.mjs");'],
    ['11.22.0', '.pnpmfile.mjs', 'await import /* policy */ ("./policy.mjs");'],
    ['11.22.0', '.pnpmfile.mjs', 'await import(/* policy */ `./policy.mjs`);'],
    ['11.22.0', '.pnpmfile.mjs', 'await import("node:path".slice(5));'],
    ['11.22.0', '.pnpmfile.mjs', 'import "./policy.mjs";'],
    ['11.22.0', '.pnpmfile.mjs', 'export { hooks } from /* policy */ "./policy.mjs";'],
  ])(
    'prints the exemption names for a new list or a pinned entry on pnpm %s when %s contains %s',
    (version, file, source) => {
      fs.writeFileSync(path.join(project, file), source + '\n');

      for (const yaml of [yamlGate, yamlGate + pinYaml]) {
        expect(exemptPnpm(version, { yaml })).toMatchObject({
          changed: false,
          yaml,
          warnings: [expect.stringContaining(managed.join(', '))],
        });
      }
      expect(exemptPnpm(version, { yaml: yamlGate + ownYaml })).toMatchObject({
        list: ['@acme/*', ...managed],
        warnings: [],
      });
    },
  );

  it.each([
    ['.pnpmfile.cjs', 'module.exports = { hooks: { updateConfig(config) { return config; } } };'],
    [
      '.pnpmfile.cjs',
      'const { existsSync } = require /* minimumReleaseAgeExclude */ ("node:fs"); module.exports = { hooks: { updateConfig(config) { return existsSync(".npmrc") ? { ...config, ignoreScripts: true } : config; } } };',
    ],
    ['.pnpmfile.mjs', 'await import( "node:path");'],
    ['.pnpmfile.mjs', 'import path from "node:path";'],
    ['.pnpmfile.mjs', 'export const hooks = { readPackage(pkg) { return pkg; } };'],
    ['.pnpmfile.cjs', '// require("./policy.cjs") sets minimumReleaseAgeExclude'],
    [
      '.pnpmfile.cjs',
      'const fs = require("fs"); const { version } = require("./package.json"); function readPackageHook(pkg) { fs.readFileSync("patches.json"); return pkg; } module.exports = { hooks: { readPackage: readPackageHook } };',
    ],
    [
      '.pnpmfile.cjs',
      'const path = require("path"); module.exports = { hooks: { readPackage: (pkg) => pkg, updateConfig: (config) => ({ ...config, storeDir: path.resolve("store") }) } };',
    ],
  ])('writes a first list when %s contains %s', (file, source) => {
    fs.writeFileSync(path.join(project, file), source + '\n');
    expect(exemptPnpm('12.30.1', { yaml: yamlGate })).toMatchObject({
      list: managed,
      warnings: [],
    });
  });

  it.each(['11.28.8', '12.30.1'])(
    'leaves the exact versions that pnpm %s adds for its default age',
    (version) => {
      const recorded = ['@voidzero-dev/vite-plus-core@8.4.5000', 'vite-plus@1.12.0'];
      const yaml = `minimumReleaseAgeExclude: ${JSON.stringify(recorded)}\n`;
      expect(exemptPnpm(version, { yaml })).toMatchObject({ changed: false, yaml, warnings: [] });
      // The install fails in strict mode, so it needs the names.
      expect(exemptPnpm(version, { yaml: `minimumReleaseAgeStrict: true\n${yaml}` }).list).toEqual(
        expect.arrayContaining([...recorded, 'vite-plus', '@vitest/*']),
      );
    },
  );

  it.each<[string, PnpmFiles]>([
    ['12.30.1', { yaml: 'globalPnpmfile: missing.mjs\n' }],
    ['10.33.0', { npmrc: 'pnpmfile=missing.cjs\n' }],
    ['12.30.1', { yaml: 'configDependencies: { "@acme/pnpm-plugin-policy": 1.0.0 }\n' }],
    ['12.30.1', { yaml: 'include: { "./other.yaml": "*" }\n' }],
    ['11.28.8', { yaml: '"${RELEASE_AGE_TEST_HOOK}": missing.cjs\n' }],
  ])('prints for a configured source on pnpm %s with %j', (version, { yaml = '', npmrc }) => {
    const workspace = yamlGate + yaml;
    expect(exemptPnpm(version, { yaml: workspace, npmrc })).toMatchObject({
      changed: false,
      yaml: workspace,
      warnings: [expect.stringContaining(managed.join(', '))],
    });
    expect(exemptPnpm(version, { yaml: workspace + ownYaml, npmrc })).toMatchObject({
      list: ['@acme/*', ...managed],
      warnings: [],
    });
  });

  it.each([
    'auditConfig: { pnpmfile: data }\n',
    // pnpm runs no hooks of this package.
    'configDependencies: { "@pnpm/trusted-deps": 0.1.0 }\n',
  ])('writes a first list next to %j', (setting) => {
    expect(exemptPnpm('12.30.1', { yaml: yamlGate + setting })).toMatchObject({
      list: managed,
      warnings: [],
    });
  });

  it.each([
    ['10.33.0', 'home/.npmrc', 'global-pnpmfile=missing.cjs\n'],
    ['10.33.0', 'config/pnpm/rc', 'pnpmfile=missing.cjs\n'],
    ['11.22.0', 'config/pnpm/config.yaml', 'globalPnpmfile: missing.mjs\n'],
    ['11.22.0', 'config/pnpm/config.yaml', 'include: { "./other.yaml": "*" }\n'],
    ['11.22.0', 'config/pnpm/config.yaml', '"${RELEASE_AGE_TEST_HOOK}": missing.cjs\n'],
  ])('prints for a configured source on pnpm %s in %s with %j', (version, file, content) => {
    writeUserFile(file, content);
    for (const yaml of [yamlGate, yamlGate + pinYaml]) {
      expect(exemptPnpm(version, { yaml })).toMatchObject({
        changed: false,
        yaml,
        warnings: [expect.stringContaining(managed.join(', '))],
      });
    }
    expect(exemptPnpm(version, { yaml: yamlGate + ownYaml })).toMatchObject({
      list: ['@acme/*', ...managed],
      warnings: [],
    });
  });

  it.each(['NPM_CONFIG_USERCONFIG', 'NPM_CONFIG_GLOBALCONFIG'])(
    'prints for an interpolated hook key in %s',
    (setting) => {
      vi.stubEnv('RELEASE_AGE_TEST_HOOK', undefined);
      vi.stubEnv(setting, path.join(home, 'policy.npmrc'));
      writeUserFile('home/policy.npmrc', '${RELEASE_AGE_TEST_HOOK:-global-pnpmfile}=missing.cjs\n');

      expect(exemptPnpm('10.33.0', { yaml: yamlGate })).toMatchObject({
        changed: false,
        yaml: yamlGate,
        warnings: [expect.stringContaining(managed.join(', '))],
      });
    },
  );

  it.each(['NPM_CONFIG_USERCONFIG', 'NPM_CONFIG_GLOBALCONFIG'])(
    'prints for an interpolated path in %s',
    (setting) => {
      vi.stubEnv(setting, path.join(home, '${RELEASE_AGE_TEST_RC:-policy.npmrc}'));

      expect(exemptPnpm('10.33.0', { yaml: yamlGate })).toMatchObject({
        changed: false,
        yaml: yamlGate,
        warnings: [expect.stringContaining(managed.join(', '))],
      });
    },
  );

  it.each(['pnpm_config_global_pnpmfile', 'NPM_CONFIG_PNPMFILE'])(
    'prints when %s is set to an empty value',
    (key) => {
      vi.stubEnv(key, '');
      expect(exemptPnpm('12.30.1', { yaml: yamlGate })).toMatchObject({
        changed: false,
        warnings: [expect.stringContaining(managed.join(', '))],
      });
      expect(exemptPnpm('12.30.1', { yaml: yamlGate + ownYaml })).toMatchObject({
        list: ['@acme/*', ...managed],
        warnings: [],
      });
    },
  );

  it.each(['vite-plus@1.11.0', '!vite-plus', '@acme/widget'])(
    'checks a complete inherited list with %s before the managed names',
    (name) => {
      writeUserFile('config/pnpm/rc', `minimum-release-age-exclude[]=${name}\n` + allRc);
      const { changed, warnings } = exemptPnpm('10.33.0', { yaml: yamlGate });
      const advice = expect.stringContaining(managed.join(', '));
      expect(changed).toBe(false);
      expect(warnings).toEqual(name === '@acme/widget' ? [] : [advice]);
    },
  );

  it('exempts exact Vitest packages when the project pins an unmanaged Vitest package', () => {
    const pin = '@vitest/eslint-plugin@1.6.11';
    const { list } = exemptPnpm('10.33.0', {
      yaml: `${yamlGate}minimumReleaseAgeExclude: ${JSON.stringify([pin])}\n`,
    });
    expect(list).toEqual(
      expect.arrayContaining([pin, '@vitest/utils', '@oxlint/*', '@voidzero-dev/*']),
    );
    expect(Array.isArray(list) && list[0]).toBe(pin);
    expect(list).not.toContain('@vitest/*');
    expect(list).not.toContain('@vitest/eslint-plugin');
  });

  it('is complete after pnpm removes the names that its lockfile does not have', () => {
    const settings = `${yamlGate}minimumReleaseAgeExcludePrune: true\n`;
    const toYaml = (names: ReadonlyArray<string>) =>
      `${settings}minimumReleaseAgeExclude: ${JSON.stringify(names)}\n`;
    const isPending = (names: ReadonlyArray<string>, locked: ReadonlyArray<string>) => {
      const packages = locked.map((name) => `  '${name}@1.0.0': {}\n`).join('');
      fs.writeFileSync(path.join(project, 'pnpm-lock.yaml'), `packages:\n${packages}`);
      fs.writeFileSync(path.join(project, 'pnpm-workspace.yaml'), toYaml(names));
      return rewriteReleaseAgeExclusions(project, PackageManager.pnpm, {
        dryRun: true,
        pnpmVersion: '12.30.1',
      });
    };
    const pin = '@vitest/eslint-plugin@1.6.28';
    const unused = ['@vitest/coverage-istanbul', '@vitest/web-worker'];
    const written = exemptPnpm('12.30.1', { yaml: toYaml([pin]) }).list;
    const list = Array.isArray(written) ? written.map(String) : [];
    expect(list).toEqual(expect.arrayContaining([pin, '@vitest/utils', ...unused]));

    const pruned = list.filter((name) => !unused.includes(name));
    const locked = pruned.filter((name) => name !== pin && !name.includes('*'));
    expect(isPending(pruned, locked)).toBe(false);
    // The project installs one of them.
    expect(isPending(pruned, [...locked, unused[0]])).toBe(true);
    // pnpm keeps patterns.
    expect(isPending(pruned.toSpliced(pruned.indexOf('@oxlint/*'), 1), locked)).toBe(true);
    // The lockfile is from before Vite+.
    expect(isPending([pin], ['vite'])).toBe(true);
  });

  it.each([
    { names: ['vite-plus', 'first', 'last'] },
    { names: ['first', 'vite-plus', 'last'] },
    { names: ['first', 'last', 'vite-plus'] },
  ])('appends the missing names after $names', ({ names }) => {
    const expected = [...names, ...managed.slice(1)];
    expect(
      exemptPnpm('10.33.0', {
        yaml: `${yamlGate}minimumReleaseAgeExclude: ${JSON.stringify(names)}\n`,
      }),
    ).toMatchObject({ list: expected, warnings: [] });
    expect(exemptPnpm('10.33.0', { npmrc: gate + pnpmrcExclusions(names) })).toMatchObject({
      npmrc: gate + pnpmrcExclusions(expected),
      warnings: [],
    });
  });

  it.each([
    ['10.33.0', ''],
    ['10.33.0 || 11.28.8', 'minimumReleaseAgeStrict: true\n'],
  ])('adds to the project .npmrc list alongside hook settings on pnpm %s', (version, yaml) => {
    vi.stubEnv('NPM_CONFIG_GLOBAL_PNPMFILE', 'global.cjs');
    const hook = 'pnpmfile=policy.cjs\n';
    expect(exemptPnpm(version, { yaml, npmrc: gate + own + hook })).toMatchObject({
      yaml,
      npmrc: gate + own + allRc + hook,
      warnings: [],
    });
  });

  it('prints the exemption names for an .npmrc list with a pin and a hook', () => {
    const npmrc = gate + pnpmrcExclusions(['q', 'oxfmt@0.30.0']) + 'pnpmfile=policy.cjs\n';
    expect(exemptPnpm('10.33.0', { npmrc })).toMatchObject({
      changed: false,
      npmrc,
      warnings: [expect.stringContaining(managed.join(', '))],
    });
  });

  it.each([
    { pin: 'oxfmt@0.30.0', early: 'oxfmt', tail: ['vite', 'oxfmt'] },
    { pin: '@oxc-project/types@0.103.0', early: '@oxc-project/*', tail: ['vite'] },
  ])('inserts only the exemption covering $pin before the pin', ({ pin, early, tail }) => {
    const foreign = 'foreign@1.0.0';
    const names = [foreign, pin, ...tail];
    const expected = [foreign, early, pin, ...tail, ...managed.filter((name) => name !== early)];
    const layouts: Array<[PnpmFiles, Array<string> | undefined, string]> = [
      [{ yaml: `${yamlGate}minimumReleaseAgeExclude: ${JSON.stringify(names)}\n` }, expected, ''],
      [{ npmrc: gate + pnpmrcExclusions(names) }, undefined, gate + pnpmrcExclusions(expected)],
    ];
    for (const [files, list, npmrc] of layouts) {
      expect(exemptPnpm('10.17.0', files)).toMatchObject({ list, npmrc, warnings: [] });
    }
  });

  it.each([
    ['10.16.1', 'home/.npmrc', allRc, 1],
    ['10.16.1 || 10.33.0', 'home/.npmrc', allRc, 1],
    ['10.33.0', 'home/.npmrc', allRc, 0],
    ['10.33.0', 'config/pnpm/rc', allRc, 0],
    ['11.28.8', 'config/pnpm/config.yaml', allYaml, 0],
    ['12.30.1', 'config/pnpm/config.yaml', allYaml, 0],
  ])(
    'handles all managed entries in a user list for pnpm %s in %s',
    (version, file, content, count) => {
      writeUserFile(file, content);

      const { changed, warnings } = exemptPnpm(version, { yaml: yamlGate });

      expect(changed).toBe(false);
      const warning = expect.stringContaining(
        version.startsWith('10.16.1') ? '@voidzero-dev/vite-plus-core' : 'vite-plus, ',
      );
      expect(warnings).toEqual(count === 0 ? [] : [warning]);
    },
  );

  it.each<[string, PnpmFiles, string, string]>([
    // pnpm 10 and later versions read different files.
    ['12.30.1', { yaml: yamlGate }, 'home/.npmrc', ownRc],
    ['10.33.0', { yaml: yamlGate }, 'config/pnpm/config.yaml', ownYaml],
    // There are no names to keep.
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
    ['10.33.0', { yaml: yamlGate }, 'config/pnpm/rc', `# ${own}; ${own}user=\${USER}\n`],
    [
      '10.33.0',
      { yaml: yamlGate },
      'config/pnpm/rc',
      'minimum-release-age-exclude-prune=true\nuser-agent=minimum-release-age-exclude\n',
    ],
    [
      '10.33.0',
      { yaml: yamlGate },
      'config/pnpm/rc',
      '${RELEASE_AGE_TEST_RC_KEY}=false\n${RELEASE_AGE_TEST_UNSET_KEY}[]=*\n',
    ],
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
      vi.stubEnv('RELEASE_AGE_TEST_RC_KEY', 'strict-peer-dependencies');
      vi.stubEnv('RELEASE_AGE_TEST_UNSET_KEY', undefined);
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
    ['11.28.8', 'XDG_CONFIG_HOME', 'pnpm/config.yaml'],
    ['12.30.1', 'PNPM_CONFIG_HOME', 'config.yaml'],
  ])('resolves a relative config folder for pnpm %s from the project', (version, env, file) => {
    const target = path.join(project, 'relative', file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, ownYaml);
    vi.stubEnv(env, 'relative');

    expect(exemptPnpm(version, { yaml: yamlGate })).toMatchObject({
      changed: false,
      yaml: yamlGate,
      warnings: [expect.stringContaining(managed.slice(1).join(', '))],
    });
  });

  it.each([
    ['10.18.3', 'npm_config_minimum_release_age_exclude', '@acme/*'],
    ['10.33.0', 'npm_config_minimum_release_age_exclude', '@acme/*'],
    ['11.28.8', 'PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE', JSON.stringify(managed)],
    ['12.30.1', 'pnpm_config_minimum_release_age_exclude', '["*"]'],
    ['12.30.1', 'pnpm_config_minimum_release_age_exclude', '["x,*"]'],
    ['12.30.1', 'pnpm_config_minimum_release_age_exclude', '[*]'],
    ['12.30.1', 'pnpm_config_minimum_release_age_exclude', '*'],
    ['12.30.1', 'pnpm_config_minimum_release_age_exclude', ''],
  ])('keeps the list in a variable for pnpm %s: %s=%s', (version, name, value) => {
    vi.stubEnv(name, value);

    const { changed, warnings } = exemptPnpm(version, { yaml: yamlGate });

    expect(changed).toBe(false);
    expect(warnings).toEqual([expect.stringContaining(managed.join(', '))]);
  });

  it.each([
    ['11.28.8', 'pnpm_config_minimum_release_age_exclude', '["foo"]', { yaml: yamlGate + ownYaml }],
    ['12.30.1', 'PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE', '[]', { yaml: yamlGate + ownYaml }],
    ['10.33.0', 'npm_config_minimum_release_age_exclude', 'foo', { yaml: yamlGate + ownYaml }],
  ] as const)('writes the workspace list for pnpm %s with %s=%s', (version, name, value, files) => {
    vi.stubEnv(name, value);

    expect(exemptPnpm(version, files)).toMatchObject({
      changed: true,
      list: ['@acme/*', ...managed],
      npmrc: '',
      warnings: [],
    });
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
    ['10.33.0', 'config/pnpm/rc', `[section] \n${ownRc}`],
    ['10.33.0', 'config/pnpm/rc', 'minimum-release-age-exclude[]="* "\n'],
    ['10.33.0', 'config/pnpm/rc', '${RELEASE_AGE_TEST_RC_KEY}[]=*\n'],
    ['10.33.0', 'config/pnpm/rc', 'minimum-${UNSET_RC_KEY:-release-age}-exclude[]=*\n'],
    ['10.33.0', 'config/pnpm/rc', '"minimum-release-age-exclude[]"=*\n'],
    ['10.33.0', 'config/pnpm/rc', '"\\u006dinimum-release-age-exclude[]"=*\n'],
    ['10.18.3', 'home/.npmrc', 'minimum-release-age-exclude=@acme/foo\n'],
    ['12.30.1', 'config/pnpm/config.yaml', 'minimumReleaseAgeExclude: [123]\n'],
    ['12.30.1', 'config/pnpm/config.yaml', 'minimumReleaseAgeExclude: [""]\n'],
    ['12.30.1', 'config/pnpm/config.yaml', 'minimumReleaseAgeExclude: []\n'],
    ['12.30.1', 'config/pnpm/config.yaml', 'minimumReleaseAgeExclude: [\n'],
    [
      '11.28.8',
      'config/pnpm/config.yaml',
      `pkg: &pkg "@acme/*"\nminimumReleaseAgeExclude: [${Array(125).fill('*pkg').join(', ')}]\n`,
    ],
    [
      '12.30.1',
      'config/pnpm/config.yaml',
      'minimumReleaseAge: 60\rminimumReleaseAgeExclude: ["@acme/*"]\r',
    ],
  ])('reads only the list of the user for pnpm %s in %s', (version, file, content) => {
    vi.stubEnv('RELEASE_AGE_TEST_RC_KEY', 'minimum-release-age-exclude');
    vi.stubEnv('UNSET_RC_KEY', undefined);
    writeUserFile(file, content);

    const { changed, warnings } = exemptPnpm(version, { yaml: yamlGate });

    expect(changed).toBe(false);
    const missing = content === `[section] \n${ownRc}` ? managed.slice(1) : managed;
    expect(warnings).toEqual([expect.stringContaining(missing.join(', '))]);
  });

  it('ignores an exclusion key inside a user rc section', () => {
    writeUserFile('config/pnpm/rc', `[section]\n${ownRc}`);

    expect(exemptPnpm('10.33.0', { yaml: yamlGate })).toMatchObject({
      list: managed,
      warnings: [],
    });
  });

  it.each([
    ['10.16.1', '[]=*'],
    ['10.17.0', '[]=*'],
    ['10.17.0', '[]=*\nminimum-release-age-exclude[]=!vite'],
    ['10.33.0', '=@acme/*'],
    ['10.33.0', '=${UNSET?}*'],
    ['10.33.0', '="#*"'],
    ['10.33.0', `[]=!vite\n${allRc}`],
  ])('does not hide a list of the user for pnpm %s: %s', (version, value) => {
    const list = `minimum-release-age-exclude${value}\n`;
    for (const file of ['home/.npmrc', 'config/pnpm/rc']) {
      writeUserFile(file, list);
      const { changed, warnings } = exemptPnpm(version, { yaml: yamlGate });

      expect(changed).toBe(false);
      const expected = version === '10.16.1' ? 'vite-plus, oxlint' : managed.join(', ');
      expect(warnings).toEqual([expect.stringContaining(expected)]);
      fs.rmSync(path.join(path.dirname(project), file));
    }
  });

  it.each([
    ['10.33.0', allRc, 'config/pnpm/rc', 'minimum-release-age-exclude[]=*\n'],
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
    ['10.16.1', '@types/is-number'],
    ['10.16.1', 'is-number-foo'],
    ['10.33.0', 'q'],
    ['10.33.0', 'lodash,q'],
    ['10.33.0', '@acme/q'],
    ['10.33.0', '${EXCLUDE}'],
    ['10.33.0', '"#*"'],
    ['10.33.0', '!react'],
  ])('does not hide an unclear value of the project for pnpm %s: %s', (version, value) => {
    const npmrc = `minimum-release-age-exclude=${value}\n`;
    const { changed, warnings } = exemptPnpm(version, { npmrc, yaml: yamlGate });

    expect(changed).toBe(false);
    const expected = version === '10.16.1' ? 'vite-plus, oxlint' : managed.join(', ');
    expect(warnings).toEqual([expect.stringContaining(expected)]);
  });

  it.each([
    ['10.16.1', ['!q']],
    ['10.17.1', ['*', '!*types', '!vite-plus']],
    ['10.18.3', ['vite-plus@1.11.0', '!vite-p*']],
    ['10.33.0', [...managed, '!q']],
    ['10.33.0', ['*@1.0.0']],
    ['11.28.8', [...managed, 'q-?@1.0.0']],
    ['12.30.1', ['@vitest/eslint-*@1.6.11']],
  ])('prints for an unclear project list on pnpm %s with %j', (version, names) => {
    const yaml = `${yamlGate}minimumReleaseAgeExclude: ${JSON.stringify(names)}\n`;
    const expected = version === '10.16.1' ? 'vite-plus, oxlint' : managed.join(', ');
    const warnings = [expect.stringContaining(`has these packages: ${expected}`)];
    const layouts: Array<PnpmFiles> = [{ yaml }];
    if (version.startsWith('10.')) {
      layouts.push({ npmrc: gate + pnpmrcExclusions(names) });
    }
    for (const files of layouts) {
      expect(exemptPnpm(version, files)).toMatchObject({ changed: false, ...files, warnings });
    }
  });

  it.each<[string, boolean, boolean?]>([
    ['10.19.0', true],
    ['10.33.0', true],
    ['11.1.1', true],
    ['11.22.0', true],
    ['11.23.0', false],
    ['12.30.1', false],
    ['11.23.0', false, true],
    ['12.30.1', false, true],
  ])(
    'orders Vite+ exemptions on pnpm %s (before the pins %s, hook %s)',
    (version, beforePin, hook) => {
      if (hook) {
        fs.writeFileSync(
          path.join(project, '.pnpmfile.cjs'),
          'module.exports = require("./policy.cjs");\n',
        );
      }
      const pinned = ['vite-plus@1.11.0', '@voidzero-dev/vite-plus-core@8.4.5000'];
      for (const names of [pinned, [...pinned, 'vite-plus']]) {
        expect(
          exemptPnpm(version, {
            yaml: `${yamlGate}minimumReleaseAgeExclude: ${JSON.stringify(names)}\n`,
          }),
        ).toMatchObject({
          list: beforePin
            ? ['vite-plus', '@voidzero-dev/*', ...names, ...managed.slice(2)]
            : [...names, ...managed.filter((name) => !names.includes(name))],
          warnings: [],
        });
      }
    },
  );

  it.each([
    ['10.28.0', '^10.16.0', []],
    ['10.28.0', '^10.18.0', ['oxfmt@0.84.0']],
    ['11.28.8', '>=11.0.0', ['vite-plus@1.12.0']],
    ['11.22.0', '^11.0.0', ['vite-plus@1.12.0']],
  ])('finds nothing to add after pnpm %s of the range %s', (version, range, names) => {
    const yaml = `${yamlGate}minimumReleaseAgeExclude: ${JSON.stringify(names)}\n`;
    expect(exemptPnpm(version, { yaml }).changed).toBe(true);
    expect(
      rewriteReleaseAgeExclusions(project, PackageManager.pnpm, {
        dryRun: true,
        pnpmVersion: range,
      }),
    ).toBe(false);
  });

  it('prints for pnpm 10.18 negations after an empty assignment', () => {
    const npmrc = `${gate}minimum-release-age-exclude=\nminimum-release-age-exclude[]=!is-number\n`;

    expect(exemptPnpm('10.18.3', { npmrc })).toMatchObject({
      changed: false,
      npmrc,
      warnings: [expect.stringContaining(managed.join(', '))],
    });
  });

  it('includes the project exclusions inherited through a YAML merge key', () => {
    const yaml = `${yamlGate}defaults: &defaults {minimumReleaseAgeExclude: [ours]}\n<<: *defaults\n`;

    expect(exemptPnpm('12.30.1', { yaml })).toMatchObject({
      list: ['ours', ...managed],
      warnings: [],
    });
  });

  it('adds exemptions without adding packages to other settings using the same anchor', () => {
    const yaml = `${yamlGate}minimumReleaseAgeExclude: &ours [&entry is-number]
original: &entry isolated
ignoredOptionalDependencies: *ours
publicHoistPattern: *ours
nodeLinker: *entry
`;

    expect(exemptPnpm('12.30.1', { yaml }).list).toEqual(['is-number', ...managed]);
    expect(readYamlFile(path.join(project, 'pnpm-workspace.yaml'))).toMatchObject({
      ignoredOptionalDependencies: ['is-number'],
      publicHoistPattern: ['is-number'],
      nodeLinker: 'isolated',
    });
  });

  it('reports the user list during a dry run with a migration report', () => {
    writeUserFile('config/pnpm/config.yaml', ownYaml);
    const workspace = path.join(project, 'pnpm-workspace.yaml');
    fs.writeFileSync(workspace, yamlGate);
    const report = createMigrationReport();

    expect(
      rewriteReleaseAgeExclusions(project, PackageManager.pnpm, {
        dryRun: true,
        pnpmVersion: '12.30.1',
        report,
      }),
    ).toBe(false);
    expect(report.warnings).toEqual([expect.stringContaining(managed.slice(1).join(', '))]);
    expect(fs.readFileSync(workspace, 'utf8')).toBe(yamlGate);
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

  it('keeps the list for pnpm 10 with devEngines for another version', () => {
    writeUserFile('home/.npmrc', own);
    fs.writeFileSync(
      path.join(project, 'package.json'),
      '{ "devEngines": { "packageManager": { "name": "pnpm", "version": "10.33.0" } } }',
    );

    expect(exemptPnpm('10.33.0', { yaml: yamlGate })).toMatchObject({
      changed: false,
      warnings: [expect.stringContaining(managed.join(', '))],
    });
  });

  it('keeps the list selected by userconfig when npm cannot read it', () => {
    writeUserFile('home/other.npmrc', own);
    vi.stubEnv('NPM_CONFIG_USERCONFIG', path.join(home, 'other.npmrc'));

    expect(exemptPnpm('10.33.0', { yaml: yamlGate }, 'missing-npm')).toMatchObject({
      changed: false,
      yaml: yamlGate,
      warnings: [expect.stringContaining(managed.join(', '))],
    });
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
    expect(result.yaml).toContain("  # Ours\n  - '@acme/*'\n");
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

  it.each([
    own.trimEnd(),
    '"minimum-release-age-exclude[]"="@acme/*"',
    String.raw`"\u006dinimum-release-age-exclude[]"="@acme/*"`,
  ])('appends after %s in .npmrc', (entry) => {
    const bom = '\uFEFF';
    const after = `# Gate\r\n${gate.trimEnd()}\r\n[unrelated]\r\n${own.trimEnd()}\r\n`;
    const source = `${bom}${entry}\r\n${after}`;
    const added = managed.map((name) => `minimum-release-age-exclude[]=${name}\r\n`).join('');

    expect(exemptPnpm('10.33.0', { npmrc: source })).toMatchObject({
      npmrc: `${bom}${entry}\r\n${added}${after}`,
      warnings: [],
    });
  });

  it('writes exact names for the pnpm 10.16 age gate', () => {
    const exact = ['vite', 'vite-plus', '@oxc-project/types', '@voidzero-dev/vite-plus-core'];
    const { list } = exemptPnpm('10.16.1', { yaml: yamlGate });
    const { npmrc } = exemptPnpm('10.16.1', { npmrc: gate + own });

    expect(list).toEqual(expect.arrayContaining(exact));
    expect(list).not.toContain('@oxc-project/*');
    expect(npmrc).toContain('minimum-release-age-exclude[]=@oxc-project/types');
    expect(npmrc).not.toContain('@oxc-project/*');
  });

  it('does not warn when a user list has all exact names for pnpm 10.16', () => {
    const { npmrc } = exemptPnpm('10.16.1', {
      npmrc: `${gate}minimum-release-age-exclude[]=ours\n`,
    });
    writeUserFile('home/.npmrc', npmrc);

    expect(exemptPnpm('10.16.1', { yaml: yamlGate })).toMatchObject({
      changed: false,
      warnings: [],
    });
  });

  it.each(['10.17.0', '10.18.3'])(
    'writes the vite alias for the pnpm %s .npmrc gate',
    (version) => {
      expect(exemptPnpm(version, { npmrc: gate })).toMatchObject({
        list: [...managed, 'vite'],
        warnings: [],
      });
    },
  );

  it.each<[string | undefined, PnpmFiles]>([
    // These versions don't read the age in .npmrc.
    ['11.25.0', { npmrc: gate }],
    ['latest', { npmrc: gate }],
    [undefined, { npmrc: gate }],
    // Only pnpm 11 and later have a default age.
    ['10.33.0', { yaml: 'minimumReleaseAgeStrict: true\n' }],
    ['11.25.0', { yaml: 'minimumReleaseAgeStrict: false\n' }],
    ['10.33.0', { yaml: ownYaml }],
    ['10.33.0', { npmrc: `${gate}minimum-release-age=0 # off\n` }],
    ['10.33.0', { npmrc: 'minimum-release-age=true\n' }],
    ['10.33.0', { npmrc: `# ${gate}` }],
    ['10.33.0', { npmrc: `[foo]\n${gate}` }],
    // The age in pnpm-workspace.yaml wins.
    ['10.33.0', { npmrc: gate, yaml: 'minimumReleaseAge: 0\n' }],
    // These versions do not know the setting.
    ['10.15.1', { yaml: 'minimumReleaseAge: 60\n' }],
    ['10.33.0', { npmrc: gate, yaml: 'minimumReleaseAgeExclude: react\n' }],
  ])('changes nothing for pnpm %s with %j', (version, files) => {
    expect(exemptPnpm(version, files).changed).toBe(false);
  });
});

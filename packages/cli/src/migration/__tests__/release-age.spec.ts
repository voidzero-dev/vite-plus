import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PackageManager } from '../../types/index.ts';
import { rewriteReleaseAgeExclusions } from '../migrator/release-age.ts';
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

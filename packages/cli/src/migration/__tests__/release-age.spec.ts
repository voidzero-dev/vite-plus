import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { PackageManager } from '../../types/index.ts';
import { inheritedReleaseAgeArgs } from '../migrator/release-age.ts';

let project: string;
let home: string;

beforeEach(() => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-release-age-'));
  home = path.join(project, 'home');
  fs.mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('XDG_CONFIG_HOME', undefined);
  vi.stubEnv('npm_config_userconfig', undefined);
  vi.stubEnv('NPM_CONFIG_USERCONFIG', undefined);
  vi.stubEnv('NPM_CONFIG_MIN_RELEASE_AGE_EXCLUDE', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(project, { recursive: true, force: true });
});

it.each([
  {
    packageManager: PackageManager.npm,
    file: '.npmrc',
    userFile: '.npmrc',
    list: (name: string) => `min-release-age-exclude[]=${name}\n`,
    args: ['--min-release-age-exclude=vite-plus', '--min-release-age-exclude=@acme/widget'],
  },
  {
    packageManager: PackageManager.bun,
    file: 'bunfig.toml',
    userFile: '.bunfig.toml',
    list: (name: string) => `[install]\nminimumReleaseAgeExcludes = ["${name}"]\n`,
    args: ['--minimum-release-age-excludes=vite-plus,@acme/widget'],
  },
])(
  'passes the $packageManager list of the user config to the install only when migration created the project list',
  ({ packageManager, file, userFile, list, args }) => {
    fs.writeFileSync(path.join(project, file), list('vite-plus'));
    expect(inheritedReleaseAgeArgs(project, packageManager)).toEqual([]);

    fs.writeFileSync(path.join(home, userFile), list('@acme/widget'));
    expect(inheritedReleaseAgeArgs(project, packageManager)).toEqual(args);

    fs.writeFileSync(path.join(project, file), list('my-package'));
    expect(inheritedReleaseAgeArgs(project, packageManager)).toEqual([]);
  },
);

it('reads the npm user config that NPM_CONFIG_USERCONFIG selects', () => {
  fs.writeFileSync(path.join(project, '.npmrc'), 'min-release-age-exclude[]=vite-plus\n');
  fs.writeFileSync(
    path.join(project, 'ci.npmrc'),
    'min-release-age-exclude[]=@acme/widget # internal\n',
  );
  vi.stubEnv('NPM_CONFIG_USERCONFIG', 'ci.npmrc');
  expect(inheritedReleaseAgeArgs(project, PackageManager.npm)).toEqual([
    '--min-release-age-exclude=vite-plus',
    '--min-release-age-exclude=@acme/widget',
  ]);

  vi.stubEnv('NPM_CONFIG_MIN_RELEASE_AGE_EXCLUDE', '@acme/*');
  expect(inheritedReleaseAgeArgs(project, PackageManager.npm)).toEqual([]);
});

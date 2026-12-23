import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { detectNewline } from 'detect-newline';
import { minimatch } from 'minimatch';

import { PackageManager } from '../../types/index.ts';
import { VITE_PLUS_CORE_NAME, resolveBundled } from '../../utils/constants.ts';
import { readJsonFile } from '../../utils/json.ts';
import { VITEST_EXACT_VERSION_PACKAGES } from '../../utils/vitest-ecosystem.ts';
import type { MigrationReport } from '../report.ts';
import type { DependencyBag } from './shared.ts';
import { RELEASE_AGE_EXEMPT_PACKAGES, releaseAgeEnabled, warnMigration } from './shared.ts';

const NPM_EXCLUSION_RE = /^[ \t]*min-release-age-exclude(?:\[\])?[ \t]*=(.*)$/gm;
const BUN_EXCLUSIONS_START_RE = /^[ \t]*["']?minimumReleaseAgeExcludes["']?[ \t]*=[ \t]*\[/m;

function readNpmExclusions(source: string): Set<string> {
  return new Set(
    Array.from(source.matchAll(NPM_EXCLUSION_RE), ([, value]) =>
      value
        .replace(/[#;].*/, '')
        .split(',')
        .map((name) => name.replaceAll(/["'\s]/g, '')),
    ).flat(),
  );
}

function readBunExclusions(source: string): Set<string> {
  const array = BUN_EXCLUSIONS_START_RE.exec(source);
  if (!array) {
    return new Set();
  }
  const start = array.index + array[0].length;
  const [existing] = source.slice(start).replaceAll(/#.*/g, '').split(']', 1);
  return new Set(Array.from(existing.matchAll(/["']([^"']+)["']/g), ([, name]) => name));
}

function addNpmExclusions(source: string): string {
  // npm uses the last value.
  const age = [...source.matchAll(/^[ \t]*min-release-age[ \t]*=(.*)$/gm)].at(-1);
  if (!age || !releaseAgeEnabled(age[1].replaceAll(/["']|[#;].*/g, ''))) {
    return source;
  }
  const existing = readNpmExclusions(source);
  const newline = detectNewline(source) ?? '\n';
  const lines = RELEASE_AGE_EXEMPT_PACKAGES.flatMap((name) =>
    existing.has(name) ? [] : `${newline}min-release-age-exclude[]=${name}`,
  );
  // A list line before a plain `min-release-age-exclude=` line changes what npm
  // reads from the plain one, so add the new lines after the project's own.
  const last = [...source.matchAll(NPM_EXCLUSION_RE)].at(-1) ?? age;
  const end = last.index + last[0].length;
  return source.slice(0, end) + lines.join('') + source.slice(end);
}

// Bun matches exact names only, so expand the scopes to the packages that the
// toolchain depends on, including the bindings for other platforms.
function collectBunExemptPackages(): Set<string> {
  const exactNames = RELEASE_AGE_EXEMPT_PACKAGES.filter((name) => !name.endsWith('/*'));
  const names = new Set<string>([
    ...exactNames,
    VITE_PLUS_CORE_NAME,
    ...VITEST_EXACT_VERSION_PACKAGES,
  ]);
  for (const name of exactNames) {
    const manifest = readJsonFile(resolveBundled(`${name}/package.json`)) as DependencyBag;
    for (const dependency of Object.keys({
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
    })) {
      if (RELEASE_AGE_EXEMPT_PACKAGES.some((pattern) => minimatch(dependency, pattern))) {
        names.add(dependency);
      }
    }
  }
  return names;
}

function addBunExclusions(source: string): string {
  const age = /^[ \t]*["']?minimumReleaseAge["']?[ \t]*=[ \t]*([^\s#]+).*$/m.exec(source);
  if (!age || !releaseAgeEnabled(age[1])) {
    return source;
  }
  const array = BUN_EXCLUSIONS_START_RE.exec(source);
  const start = array ? array.index + array[0].length : age.index + age[0].length;
  const names = readBunExclusions(source);
  const missing = [...collectBunExemptPackages()]
    .flatMap((name) => (names.has(name) ? [] : `"${name}", `))
    .join('');
  if (!missing) {
    return source;
  }
  // TOML allows the comma after the last item.
  const added = array
    ? missing
    : `${detectNewline(source) ?? '\n'}minimumReleaseAgeExcludes = [${missing}]`;
  return source.slice(0, start) + added + source.slice(start);
}

/** Whether npm or Bun reads a list from outside the project, such as from the user's own config. */
function inheritsExclusions(projectPath: string, isNpm: boolean): boolean {
  if (isNpm) {
    // npm knows every place that a config can come from.
    const { stdout } = spawnSync('npm', ['config', 'get', 'min-release-age-exclude'], {
      cwd: projectPath,
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    return !['', 'undefined', 'null'].includes(stdout?.trim() ?? '');
  }
  const configHome = process.env.XDG_CONFIG_HOME ?? '';
  const file = path.join(path.isAbsolute(configHome) ? configHome : os.homedir(), '.bunfig.toml');
  return (
    fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true &&
    readBunExclusions(fs.readFileSync(file, 'utf8')).size > 0
  );
}

/**
 * Exempt the Vite+-managed packages from the release-age gate that the project sets
 * in `.npmrc` or `bunfig.toml`. Returns whether the file changed, or would change
 * with `dryRun`. pnpm and Yarn keep their lists in the YAML files that their own
 * writers handle.
 */
export function rewriteReleaseAgeExclusions(
  projectPath: string,
  packageManager: PackageManager | undefined,
  { dryRun = false, report }: { dryRun?: boolean; report?: MigrationReport } = {},
): boolean {
  if (packageManager !== PackageManager.npm && packageManager !== PackageManager.bun) {
    return false;
  }
  const isNpm = packageManager === PackageManager.npm;
  const file = path.join(projectPath, isNpm ? '.npmrc' : 'bunfig.toml');
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
    return false;
  }
  const source = fs.readFileSync(file, 'utf8');
  const updated = isNpm ? addNpmExclusions(source) : addBunExclusions(source);
  if (updated === source) {
    return false;
  }
  // npm and Bun read one list only, so a first list in the project would hide the user's.
  const projectList = isNpm ? readNpmExclusions(source) : readBunExclusions(source);
  if (projectList.size === 0 && inheritsExclusions(projectPath, isNpm)) {
    if (!dryRun) {
      const [name, setting] = isNpm
        ? ['npm', 'min-release-age-exclude']
        : ['Bun', 'minimumReleaseAgeExcludes'];
      warnMigration(
        `${path.basename(file)} is unchanged, because ${name} reads one \`${setting}\` list only and you have one outside this project. If the install rejects a Vite+ package as too new, add the package to your list.`,
        report,
      );
    }
    return false;
  }
  if (!dryRun) {
    fs.writeFileSync(file, updated);
  }
  return true;
}

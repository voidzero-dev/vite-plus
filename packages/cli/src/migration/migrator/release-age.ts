import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import spawn from 'cross-spawn';
import { detectNewline } from 'detect-newline';
import { minimatch } from 'minimatch';

import { PackageManager } from '../../types/index.ts';
import { VITE_PLUS_CORE_NAME, resolveBundled } from '../../utils/constants.ts';
import { readJsonFile } from '../../utils/json.ts';
import { VITEST_EXACT_VERSION_PACKAGES } from '../../utils/vitest-ecosystem.ts';
import type { MigrationReport } from '../report.ts';
import { ensurePnpmReleaseAgeExemptions } from './catalog.ts';
import type { DependencyBag } from './shared.ts';
import { RELEASE_AGE_EXEMPT_PACKAGES, releaseAgeEnabled, warnMigration } from './shared.ts';

const NPM_EXCLUSION_RE = /^[ \t]*min-release-age-exclude(?:\[\])?[ \t]*=(.*)$/gm;
// Also matches `install.minimumReleaseAgeExcludes` and an inline `install` table.
const BUN_EXCLUSIONS_START_RE = /^[^#\n]*\bminimumReleaseAgeExcludes["']?[ \t]*=[ \t]*\[/m;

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

/** The list that npm reads for a project without its own, or `undefined` when npm cannot tell. */
function readInheritedNpmExclusions(projectPath: string, npm: string): Set<string> | undefined {
  // npm knows every place that a config can come from. Without `--no-workspaces`,
  // it refuses in a project that sets `workspaces=true`.
  const { status, stdout } = spawn.sync(
    npm,
    ['config', 'get', 'min-release-age-exclude', '--no-workspaces'],
    { cwd: projectPath, encoding: 'utf8', timeout: 10_000 },
  );
  if (status !== 0) {
    return undefined;
  }
  const value = stdout.trim();
  return new Set(['', 'undefined', 'null'].includes(value) ? [] : value.split(/[\s,]+/));
}

function readInheritedBunExclusions(): Set<string> {
  const configHome = process.env.XDG_CONFIG_HOME ?? '';
  const file = path.join(path.isAbsolute(configHome) ? configHome : os.homedir(), '.bunfig.toml');
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile()
    ? readBunExclusions(fs.readFileSync(file, 'utf8'))
    : new Set();
}

/**
 * Put the Vite+-managed exemptions for the project's release-age gate on disk
 * before a pre-rewrite `vp dlx` step installs a pinned tool through the
 * project's package manager (the `@oxlint/migrate` ESLint converter). pnpm
 * would otherwise quarantine the freshly published pin and abort the
 * migration. The rewrite phase writes the same exemptions again,
 * idempotently. Yarn keeps its own list in .yarnrc.yml, written with
 * version-dependent flags by its own writer and not handled here.
 */
export function ensureReleaseAgeExemptions(
  projectPath: string,
  packageManager: PackageManager | undefined,
  report?: MigrationReport,
): void {
  if (packageManager === PackageManager.pnpm) {
    ensurePnpmReleaseAgeExemptions(projectPath);
  } else if (packageManager === PackageManager.npm || packageManager === PackageManager.bun) {
    rewriteReleaseAgeExclusions(projectPath, packageManager, { report });
  }
}

/**
 * Exempt the Vite+-managed packages from the release-age gate that the project sets
 * in `.npmrc` or `bunfig.toml`. Returns whether the file changed, or would change
 * with `dryRun`. `npm` is the executable that installs the project. pnpm and Yarn
 * keep their lists in the YAML files that their own writers handle.
 */
export function rewriteReleaseAgeExclusions(
  projectPath: string,
  packageManager: PackageManager | undefined,
  {
    dryRun = false,
    report,
    npm = 'npm',
  }: { dryRun?: boolean; report?: MigrationReport; npm?: string } = {},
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
  const hasList = (isNpm ? readNpmExclusions(source) : readBunExclusions(source)).size > 0;
  let inherited: Set<string> | undefined = new Set();
  if (!hasList) {
    inherited = isNpm ? readInheritedNpmExclusions(projectPath, npm) : readInheritedBunExclusions();
  }
  if (inherited?.size !== 0) {
    const missing = [...(isNpm ? RELEASE_AGE_EXEMPT_PACKAGES : collectBunExemptPackages())].filter(
      (name) => !inherited?.has(name),
    );
    if (!dryRun && missing.length > 0) {
      const [name, setting, advice] = isNpm
        ? [
            'npm',
            'min-release-age-exclude',
            `To let new Vite+ versions through, add these packages to your own list: ${missing.join(', ')}`,
          ]
        : [
            'Bun',
            'minimumReleaseAgeExcludes',
            'If the install rejects packages as too new, add them to your own list.',
          ];
      warnMigration(
        `${path.basename(file)} is unchanged, because ${name} reads only one \`${setting}\` list, and one here would hide your own. ${advice}`,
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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import spawn from 'cross-spawn';
import { detectNewline } from 'detect-newline';
import { minimatch } from 'minimatch';
import { parseRange, rangesIntersect, tryParseRange } from 'verkit';
import { isAlias, isScalar, isSeq, parse as parseYaml } from 'yaml';

import { PackageManager } from '../../types/index.ts';
import { VITE_PLUS_CORE_NAME, resolveBundled } from '../../utils/constants.ts';
import { isJsonObject, parseJsonValue, readJsonFile } from '../../utils/json.ts';
import { VITEST_EXACT_VERSION_PACKAGES } from '../../utils/vitest-ecosystem.ts';
import { editYamlFile, isYamlMapping, readYamlFile, scalarString } from '../../utils/yaml.ts';
import type { MigrationReport } from '../report.ts';
import type { DependencyBag } from './shared.ts';
import { RELEASE_AGE_EXEMPT_PACKAGES, releaseAgeEnabled, warnMigration } from './shared.ts';

const PNPMRC_EXCLUSIONS = 'minimum-release-age-exclude';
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

/** What `npm config` prints in a project, or `undefined` when npm fails. */
function runNpmConfig(projectPath: string, npm: string, args: Array<string>): string | undefined {
  // npm knows every place that a config can come from. Without `--no-workspaces`, it refuses in a
  // project that sets `workspaces=true`, and without `--force` in one whose `devEngines` it
  // does not match.
  const { status, stdout } = spawn.sync(npm, ['config', ...args, '--no-workspaces', '--force'], {
    cwd: projectPath,
    encoding: 'utf8',
    timeout: 10_000,
  });
  return status === 0 ? stdout.trim() : undefined;
}

/** The list that npm reads for a project without its own, or `undefined` when npm cannot tell. */
function readInheritedNpmExclusions(projectPath: string, npm: string): Set<string> | undefined {
  const value = runNpmConfig(projectPath, npm, ['get', 'min-release-age-exclude']);
  if (value === undefined) {
    return undefined;
  }
  return new Set(['', 'undefined', 'null'].includes(value) ? [] : value.split(/[\s,]+/));
}

function readInheritedBunExclusions(): Set<string> {
  const configHome = process.env.XDG_CONFIG_HOME ?? '';
  const file = path.join(path.isAbsolute(configHome) ? configHome : os.homedir(), '.bunfig.toml');
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile()
    ? readBunExclusions(fs.readFileSync(file, 'utf8'))
    : new Set();
}

/** The lines that decide a setting in `.npmrc` when pnpm 10 reads it. */
function findPnpmrcSetting(source: string, setting: string) {
  // Lines after a `[section]` header are not settings.
  const [settings] = source.split(/^[ \t]*\[/m, 1);
  const line = new RegExp(`(?<=^\\uFEFF?)[ \\t]*["']?${setting}(\\[\\])?["']?[ \\t]*=(.*)$`, 'gm');
  const lines = Array.from(settings.matchAll(line), (match) => ({
    end: match.index + match[0].length,
    isList: match[1] !== undefined,
    raw: match[2].trim(),
    value: match[2].replaceAll(/["']|[#;].*/g, '').trim(),
  }));
  // A line replaces the one before it, until a line with `[]` turns the value into a list.
  const list = lines.findIndex(({ isList }) => isList);
  return {
    isList: list !== -1,
    lines: lines.slice(Math.max((list === -1 ? lines.length : list) - 1, 0)),
  };
}

/** The folder of the user's own pnpm config, as pnpm finds it. */
function getPnpmConfigDir(): string {
  const { LOCALAPPDATA, XDG_CONFIG_HOME } = process.env;
  if (XDG_CONFIG_HOME) {
    return path.join(XDG_CONFIG_HOME, 'pnpm');
  }
  if (process.platform === 'win32' && LOCALAPPDATA) {
    return path.join(LOCALAPPDATA, 'pnpm', 'config');
  }
  const parent = process.platform === 'darwin' ? 'Library/Preferences' : '.config';
  return path.join(os.homedir(), parent, 'pnpm');
}

function readFileIfExists(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** Whether `version`, which can also be a range, allows a pnpm version in `range`. */
function pnpmCanBeIn(version: string | undefined, range: string): boolean {
  // Without a version, or with a tag such as `latest`, the newest pnpm installs the project.
  const allowed = (version && tryParseRange(version)) || parseRange('>=11.0.0-0');
  return rangesIntersect(allowed, parseRange(range));
}

/** An exemption setting outside the project. */
interface UserExclusions {
  names: Array<string>;
  /** Whether the names are a list. pnpm reads other values in many ways. */
  isList: boolean;
}

/** The exemption setting in an `.npmrc` file, as far as the text shows it. */
function readPnpmrcExclusions(file: string): Array<UserExclusions> {
  const { isList, lines } = findPnpmrcSetting(readFileIfExists(file), PNPMRC_EXCLUSIONS);
  const isSet = lines.some(({ raw }) => !/^(?:$|""$|''$|[#;])/.test(raw));
  return isSet ? [{ isList, names: lines.map(({ value }) => value) }] : [];
}

/** The setting in the `.npmrc` files outside the project, or `undefined` when npm cannot tell. */
function readInheritedPnpmrcExclusions(
  projectPath: string,
  npm: string,
): Array<UserExclusions> | undefined {
  try {
    // Only the JSON shows whether the value is a list.
    const settings = parseJsonValue(runNpmConfig(projectPath, npm, ['list', '--json']) ?? '');
    const value = isJsonObject(settings) ? settings[PNPMRC_EXCLUSIONS] : undefined;
    const names = [value]
      .flat()
      .filter((name) => typeof name === 'string')
      .filter((name) => name !== '');
    return names.length > 0 ? [{ isList: Array.isArray(value), names }] : [];
  } catch {
    return undefined;
  }
}

/** The setting in a `config.yaml`, the file with the user's own settings for pnpm 11 and later. */
function readPnpmYamlExclusions(file: string): Array<UserExclusions> {
  try {
    // pnpm also ends a line at a carriage return alone.
    const source = readFileIfExists(file).replaceAll(/\r\n?/g, '\n');
    const settings: unknown = parseYaml(source, { merge: true });
    const list: unknown = isYamlMapping(settings) ? settings.minimumReleaseAgeExclude : undefined;
    // pnpm 12 reads a number or `true` as a name.
    const names = [list]
      .flat()
      .filter((name) => ['string', 'number', 'boolean'].includes(typeof name) && name !== '')
      .map(String);
    return names.length > 0 ? [{ isList: Array.isArray(list), names }] : [];
  } catch {
    // pnpm stops at an invalid file.
    return [];
  }
}

/** The setting in the environment, a JSON array or a name, which hides the one in `config.yaml`. */
function readPnpmVariable(): Array<UserExclusions> {
  const { pnpm_config_minimum_release_age_exclude, PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE } =
    process.env;
  const value = pnpm_config_minimum_release_age_exclude ?? PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE;
  if (value === undefined) {
    return [];
  }
  const names = value.split(/[\s"',[\]]+/).filter((name) => name !== '');
  return [{ isList: value.trimStart().startsWith('['), names }];
}

/** The settings that the user has outside the project. pnpm uses one of them. */
function readPnpmUserExclusions(
  projectPath: string,
  npm: string,
  pnpmVersion: string | undefined,
): Array<UserExclusions> {
  const configDir = getPnpmConfigDir();
  const found: Array<UserExclusions> = [];
  if (pnpmCanBeIn(pnpmVersion, '<11.0.0-0')) {
    // pnpm 10 reads the same `.npmrc` files as npm, and one of its own.
    found.push(
      ...(readInheritedPnpmrcExclusions(projectPath, npm) ??
        readPnpmrcExclusions(path.join(os.homedir(), '.npmrc'))),
      ...readPnpmrcExclusions(path.join(configDir, 'rc')),
    );
  }
  if (pnpmCanBeIn(pnpmVersion, '>=11.0.0-0')) {
    const { PNPM_CONFIG_HOME } = process.env;
    if (PNPM_CONFIG_HOME && pnpmCanBeIn(pnpmVersion, '>=12.23.0-0')) {
      found.push(...readPnpmYamlExclusions(path.join(PNPM_CONFIG_HOME, 'config.yaml')));
    }
    if (!PNPM_CONFIG_HOME || pnpmCanBeIn(pnpmVersion, '>=11.0.0-0 <12.23.0-0')) {
      found.push(...readPnpmYamlExclusions(path.join(configDir, 'config.yaml')));
    }
    found.push(...readPnpmVariable());
  }
  return found;
}

/** The packages that the settings of the user may not exempt. */
function findMissingUserExemptions(
  settings: ReadonlyArray<UserExclusions>,
  pnpmVersion: string | undefined,
): Array<string> {
  const [{ isList, names } = { isList: false, names: [] }] = settings;
  // Only a single list without `!` says for sure what pnpm exempts.
  if (settings.length > 1 || !isList || names.some((name) => name.startsWith('!'))) {
    return [...RELEASE_AGE_EXEMPT_PACKAGES];
  }
  // pnpm 10.16 does not know patterns.
  return names.includes('*') && pnpmCanBeIn(pnpmVersion, '>=10.17.0-0')
    ? []
    : RELEASE_AGE_EXEMPT_PACKAGES.filter((name) => !names.includes(name));
}

/**
 * The names that pnpm 10 reads from the `.npmrc` of the project, or `undefined` when the text does
 * not say for sure what it exempts.
 */
function readProjectPnpmrcNames(
  { isList, lines }: ReturnType<typeof findPnpmrcSetting>,
  pnpmVersion: string | undefined,
): Array<string> | undefined {
  const names = lines.map(({ value }) => value);
  if (isList || names.length === 0) {
    return names;
  }
  const [{ raw }] = lines;
  // Without `[]`, pnpm 10.19 and later compare each letter of the value with the package name. A
  // `*` or a `!` exempts every package. Other values do nothing. Older versions read one name.
  if (pnpmCanBeIn(pnpmVersion, '<10.19.0-0')) {
    return /^[\w@/.-]*$/.test(raw) ? names : undefined;
  }
  if (!/^[\w@/.,*!\s-]*$/.test(raw)) {
    return undefined;
  }
  return /[*!]/.test(raw) ? [...RELEASE_AGE_EXEMPT_PACKAGES] : [];
}

/** Exempt the packages from the pnpm gate that the project sets. */
function rewritePnpmExclusions(
  projectPath: string,
  {
    dryRun,
    report,
    npm,
    pnpmVersion,
  }: {
    dryRun: boolean;
    report: MigrationReport | undefined;
    npm: string;
    pnpmVersion: string | undefined;
  },
): boolean {
  const workspaceYaml = path.join(projectPath, 'pnpm-workspace.yaml');
  const settings = fs.existsSync(workspaceYaml) ? (readYamlFile(workspaceYaml) ?? {}) : {};
  const yamlAge = settings.minimumReleaseAge ?? undefined;
  const yamlList: unknown = settings.minimumReleaseAgeExclude;
  if (
    (yamlAge !== undefined && !releaseAgeEnabled(yamlAge)) ||
    (yamlList && !Array.isArray(yamlList))
  ) {
    return false;
  }
  // pnpm 10 reads each setting that `pnpm-workspace.yaml` does not set from `.npmrc`.
  const npmrc = path.join(projectPath, '.npmrc');
  const source = pnpmCanBeIn(pnpmVersion, '>=10.16.0 <11.0.0-0') ? readFileIfExists(npmrc) : '';
  if (yamlAge !== undefined) {
    if (!pnpmCanBeIn(pnpmVersion, '>=10.16.0')) {
      return false;
    }
  } else {
    // pnpm 11 and later use one day by default. `pnpm install` accepts newer versions if
    // it must, but fails with `minimumReleaseAgeStrict`.
    const strict =
      String(settings.minimumReleaseAgeStrict) === 'true' && pnpmCanBeIn(pnpmVersion, '>=11.0.0-0');
    // Versions before 10.19 reject the aliased `vite` even with an exemption.
    const npmrcAge =
      pnpmCanBeIn(pnpmVersion, '>=10.19.0 <11.0.0-0') &&
      findPnpmrcSetting(source, 'minimum-release-age').lines.some(
        ({ value }) => Number(value) > 0 || value.includes('${'),
      );
    if (!strict && !npmrcAge) {
      return false;
    }
  }

  const npmrcList = findPnpmrcSetting(source, PNPMRC_EXCLUSIONS);
  const usesNpmrcList = yamlList === undefined && npmrcList.isList;
  const npmrcNames = yamlList === undefined ? readProjectPnpmrcNames(npmrcList, pnpmVersion) : [];
  // pnpm reads one list only, so a first list in the project hides the one of the user. Before
  // pnpm 12, an empty key does that too.
  const isFirstList =
    npmrcList.lines.length === 0 &&
    (yamlList === undefined || (yamlList === null && pnpmCanBeIn(pnpmVersion, '>=12.0.0-0')));
  const hidden = isFirstList ? readPnpmUserExclusions(projectPath, npm, pnpmVersion) : [];
  if (npmrcNames === undefined || hidden.length > 0) {
    const names = findMissingUserExemptions(hidden, pnpmVersion);
    if (!dryRun && names.length > 0) {
      warnMigration(
        `Migration did not add \`minimumReleaseAgeExclude\` to pnpm-workspace.yaml, because pnpm reads only one list, and one here would hide your own. To let new Vite+ versions through, add these packages to your own list: ${names.join(', ')}`,
        report,
      );
    }
    return false;
  }
  const names: Array<unknown> = [yamlList ?? npmrcNames].flat();
  const missing = RELEASE_AGE_EXEMPT_PACKAGES.filter((name) => !names.includes(name));
  if (dryRun || missing.length === 0) {
    return missing.length > 0;
  }
  if (usesNpmrcList) {
    const newline = detectNewline(source) ?? '\n';
    const end = npmrcList.lines.at(-1)?.end;
    const added = missing.map((name) => `${newline}minimum-release-age-exclude[]=${name}`);
    fs.writeFileSync(npmrc, source.slice(0, end) + added.join('') + source.slice(end));
    return true;
  }
  if (!fs.existsSync(workspaceYaml)) {
    fs.writeFileSync(workspaceYaml, '');
  }
  editYamlFile(workspaceYaml, (doc) => {
    const list = doc.get('minimumReleaseAgeExclude', true);
    if (isSeq(list)) {
      list.items.push(...missing.map(scalarString));
      return;
    }
    const added = doc.createNode([...names, ...missing]);
    if (isScalar(list) || isAlias(list)) {
      if (isScalar(list) && list.source === '') {
        // An empty value can also have the comment above the next key.
        added.comment = list.comment;
      } else {
        added.commentBefore = [list.commentBefore, list.comment].filter(Boolean).join('\n');
      }
      added.anchor = list.anchor;
    }
    doc.set('minimumReleaseAgeExclude', added);
  });
  return true;
}

/**
 * Exempt the Vite+-managed packages from the release-age gate that the project sets.
 * Returns whether a file changed, or would change with `dryRun`. `npm` is the
 * executable that installs the project. The writer of `.yarnrc.yml` handles its own list.
 */
export function rewriteReleaseAgeExclusions(
  projectPath: string,
  packageManager: PackageManager | undefined,
  {
    dryRun = false,
    report,
    npm = 'npm',
    pnpmVersion,
  }: {
    dryRun?: boolean;
    report?: MigrationReport;
    npm?: string;
    pnpmVersion?: string;
  } = {},
): boolean {
  if (packageManager === PackageManager.pnpm) {
    return rewritePnpmExclusions(projectPath, { dryRun, report, npm, pnpmVersion });
  }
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

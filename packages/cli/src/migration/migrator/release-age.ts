import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { spawnSync } from 'cross-spawn';
import { detectNewline } from 'detect-newline';
import { parse as parseIni } from 'ini';
import { minimatch } from 'minimatch';
import { parseRange, rangesIntersect, tryParseRange } from 'verkit';
import { isAlias, isNode, isScalar, isSeq, parse as parseYaml, visit } from 'yaml';

import { parseSync } from '../../../binding/index.js';
import { PackageManager } from '../../types/index.ts';
import { VITE_PLUS_CORE_NAME, VITE_PLUS_NAME, resolveBundled } from '../../utils/constants.ts';
import { parseJsonObject } from '../../utils/json-value.ts';
import { readJsonFile } from '../../utils/json.ts';
import { VITEST_EXACT_VERSION_PACKAGES } from '../../utils/vitest-ecosystem.ts';
import type { YamlMapping } from '../../utils/yaml-value.ts';
import { editYamlFile, isYamlMapping, scalarString } from '../../utils/yaml.ts';
import { readLockedPackages } from '../install-result.ts';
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

// Expand the scopes to toolchain dependencies, including bindings for other platforms.
function collectExactExemptPackages(): Set<string> {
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
  const missing = [...collectExactExemptPackages()]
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
  const { status, stdout } = spawnSync(npm, ['config', ...args, '--no-workspaces', '--force'], {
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

const PNPMRC_VARIABLE = /(?<!\\)(\\*)\$\{([^${}]+)\}/g;

function expandPnpmrcKey(key: string, rejectUnset = false): string {
  return key.replaceAll(PNPMRC_VARIABLE, (token, escapes: string, expression: string) => {
    if (escapes.length % 2) {
      return token.slice((escapes.length + 1) / 2);
    }
    const [, name, colon, fallback] = /([^:-]+)(:?)-(.+)/.exec(expression) ?? ['', expression];
    const value = process.env[name];
    const expanded = colon && value === '' ? fallback : (value ?? fallback);
    if (rejectUnset && expanded === undefined) {
      throw new TypeError('Unresolved pnpm setting');
    }
    return expanded === undefined ? token : escapes.slice(escapes.length / 2) + expanded;
  });
}

function readPnpmrc(source: string, rejectUnset = false): ReturnType<typeof parseIni> | undefined {
  try {
    // pnpm 10's ini parser treats a section header with trailing space as a bare key.
    const settings = parseIni(source.replaceAll(/^\[[^\]\r\n]*\][^\S\r\n]+$/gm, ''));
    return Object.fromEntries(
      Object.entries(settings).map(([key, value]) => [
        expandPnpmrcKey(key, rejectUnset),
        rejectUnset && typeof value === 'string' ? expandPnpmrcKey(value, true) : value,
      ]),
    );
  } catch {
    return undefined;
  }
}

function insertPnpmrcExclusions(
  source: string,
  missing: ReadonlyArray<string>,
  expected: ReadonlyArray<unknown>,
  pin?: unknown,
): string | undefined {
  if (missing.length === 0) {
    return source;
  }
  const newline = detectNewline(source) ?? '\n';
  const added = missing.map((name) => `${PNPMRC_EXCLUSIONS}[]=${name}`).join(newline);
  const beforePin = pin !== undefined;
  const insertion = beforePin ? added + newline : newline + added;
  const bomLength = source.startsWith('\uFEFF') ? 1 : 0;
  const lines = [...source.matchAll(/[^\r\n]+/g)];
  for (const line of beforePin ? lines : lines.toReversed()) {
    const value: unknown = readPnpmrc(line[0])?.[PNPMRC_EXCLUSIONS];
    const entry: unknown = Array.isArray(value) ? value[0] : value;
    if (entry === undefined || (beforePin && entry !== pin)) {
      continue;
    }
    const offset = beforePin ? Math.max(line.index, bomLength) : line.index + line[0].length;
    const updated = source.slice(0, offset) + insertion + source.slice(offset);
    if (isDeepStrictEqual(readPnpmrc(updated)?.[PNPMRC_EXCLUSIONS], expected)) {
      return updated;
    }
  }
  return undefined;
}

/** The folder of the user's own pnpm config, as pnpm finds it. */
function getPnpmConfigDir(projectPath: string): string {
  const { LOCALAPPDATA, XDG_CONFIG_HOME } = process.env;
  if (XDG_CONFIG_HOME) {
    return path.resolve(projectPath, XDG_CONFIG_HOME, 'pnpm');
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

const isPnpmConfigSource = (key: string) => /^(?:pnpmfile|global[-_]?pnpmfile|include)$/i.test(key);

function yamlHasConfigSource(settings: YamlMapping): boolean {
  const { configDependencies } = settings;
  return (
    Object.keys(settings).some((key) => isPnpmConfigSource(key) || key.includes('${')) ||
    // pnpm runs the hooks of a config dependency only if its name marks it as a plugin.
    (isYamlMapping(configDependencies) &&
      Object.keys(configDependencies).some((name) =>
        /^(?:pnpm-plugin-|@pnpm\/plugin-|@.*\/pnpm-plugin-)/.test(name),
      ))
  );
}

const PNPMFILE_DATA_MODULE = String.raw`["'](?:(?:node:)?(?:path|url|os|process|fs(?:/promises)?|module)|[^"']+\.json)["']`;
// A pnpmfile can set the list directly, or load the hook that sets it from another module.
const PNPMFILE_LIST_RE = new RegExp(
  String.raw`minimumReleaseAgeExclude|\\u|\bcreateRequire\b|\brequire\b(?!\s*\(\s*${PNPMFILE_DATA_MODULE}\s*,?\s*\))|\bimport\s*\((?!\s*${PNPMFILE_DATA_MODULE}\s*[),])|\b(?:import|from)\s*(?!${PNPMFILE_DATA_MODULE})["']`,
);
// The `updateConfig` hook can take the list from a file.
const PNPMFILE_READ_RE = /\bopenAsBlob\b|\b(?:create)?[Rr]ead(?!Package)|\.json["']/;

function pnpmfileUsesExclusions(file: string): boolean {
  const source = readFileIfExists(file);
  const { comments, errors } = parseSync(file, source, { showSemanticErrors: true });
  const chars = source.split('');
  comments.forEach(({ start, end }) => chars.fill(' ', start, end));
  const code = chars.join('');
  return (
    errors.length > 0 ||
    PNPMFILE_LIST_RE.test(code) ||
    (code.includes('updateConfig') && PNPMFILE_READ_RE.test(code))
  );
}

/** Whether `version`, which can also be a range, allows a pnpm version in `range`. */
function pnpmCanBeIn(version: string | undefined, range: string): boolean {
  // Without a version, or with a tag such as `latest`, the newest pnpm installs the project.
  const allowed = (version && tryParseRange(version)) || parseRange('>=11.0.0-0');
  return rangesIntersect(allowed, parseRange(range));
}

function knownPnpmExclusions(value: unknown): Array<string> {
  const names: Array<unknown> = Array.isArray(value) ? value : [];
  return names.every((name): name is string => typeof name === 'string' && !/^!|.@/.test(name))
    ? names
    : [];
}

function readInheritedPnpmrcExclusions(
  projectPath: string,
  npm: string,
  hasRcList: boolean,
  projectList: unknown,
): Array<string> | undefined {
  try {
    const settings = parseJsonObject(runNpmConfig(projectPath, npm, ['list', '--json']) ?? '');
    // npm reports its own `include` default in the JSON output.
    const { userconfig, globalconfig, include: _npmInclude, ...config } = settings;
    const files = [userconfig, globalconfig].filter((file) => typeof file === 'string');
    if (
      Object.keys(config).some(isPnpmConfigSource) ||
      files.some((file) => {
        if (file.includes('${')) {
          return true;
        }
        const source = readFileIfExists(file);
        const rc = readPnpmrc(source);
        const list: unknown = rc?.[PNPMRC_EXCLUSIONS];
        return (
          !rc ||
          Object.keys(rc).some(isPnpmConfigSource) ||
          (list !== undefined && !readPnpmrc(source, true))
        );
      })
    ) {
      return [];
    }
    const value = settings[PNPMRC_EXCLUSIONS];
    return value === undefined ||
      (value === '' && !hasRcList) ||
      isDeepStrictEqual(value, projectList)
      ? undefined
      : knownPnpmExclusions(value);
  } catch {
    return [];
  }
}

function readPnpmYamlExclusions(file: string): Array<string> | undefined {
  try {
    // pnpm also ends a line at a carriage return alone.
    const source = readFileIfExists(file).replaceAll(/\r\n?/g, '\n');
    const parsed: unknown = parseYaml(source, { merge: true, maxAliasCount: -1 });
    const settings = isYamlMapping(parsed) ? parsed : {};
    if (yamlHasConfigSource(settings)) {
      return [];
    }
    const value = settings.minimumReleaseAgeExclude ?? undefined;
    return value === undefined ? undefined : knownPnpmExclusions(value);
  } catch {
    // Malformed user config blocks a first project list.
    return [];
  }
}

/** Return undefined when there is no inherited setting. Otherwise return the names known to be exempt. */
function readPnpmUserExclusions(
  projectPath: string,
  npm: string,
  pnpmVersion: string | undefined,
  projectList: unknown,
): Array<string> | undefined {
  const configDir = getPnpmConfigDir(projectPath);
  const found: Array<Array<string> | undefined> = [];
  if (pnpmCanBeIn(pnpmVersion, '<11.0.0-0')) {
    const rcSource = readFileIfExists(path.join(configDir, 'rc'));
    const rc = readPnpmrc(rcSource);
    const value: unknown = rc?.[PNPMRC_EXCLUSIONS];
    const hasRcList = value !== undefined && value !== '';
    found.push(readInheritedPnpmrcExclusions(projectPath, npm, hasRcList, projectList));
    if (!rc || Object.keys(rc).some(isPnpmConfigSource)) {
      found.push([]);
    } else if (hasRcList) {
      found.push(readPnpmrc(rcSource, true) ? knownPnpmExclusions(value) : []);
    }
  }
  if (pnpmCanBeIn(pnpmVersion, '>=11.0.0-0')) {
    if (
      (process.env.pnpm_config_minimum_release_age_exclude ??
        process.env.PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE) !== undefined
    ) {
      found.push([]);
    }
    const configHome = process.env.PNPM_CONFIG_HOME;
    if (configHome && pnpmCanBeIn(pnpmVersion, '>=12.23.0-0')) {
      found.push(readPnpmYamlExclusions(path.resolve(projectPath, configHome, 'config.yaml')));
    }
    if (!configHome || pnpmCanBeIn(pnpmVersion, '>=11.0.0-0 <12.23.0-0')) {
      found.push(readPnpmYamlExclusions(path.join(configDir, 'config.yaml')));
    }
  }
  const lists = found.filter((setting) => setting !== undefined);
  return lists.length > 1 ? [] : lists[0];
}

function rewritePnpmExclusions(
  projectPath: string,
  pnpmVersion: string | undefined,
  npm: string,
  dryRun: boolean,
  report?: MigrationReport,
): boolean {
  const workspaceYaml = path.join(projectPath, 'pnpm-workspace.yaml');
  const settings: unknown = fs.existsSync(workspaceYaml)
    ? parseYaml(fs.readFileSync(workspaceYaml, 'utf8'), { merge: true })
    : null;
  if (settings !== null && !isYamlMapping(settings)) {
    throw new TypeError(`Expected a YAML mapping in ${workspaceYaml}`);
  }
  const yamlAge = settings?.minimumReleaseAge ?? undefined;
  const yamlList: unknown = settings?.minimumReleaseAgeExclude;
  // pnpm 11 and later have a default age, which rejects a new release only in strict mode.
  // Otherwise pnpm installs it and adds its exact version to the list.
  const yamlGate =
    yamlAge === undefined
      ? String(settings?.minimumReleaseAgeStrict) === 'true' &&
        pnpmCanBeIn(pnpmVersion, '>=11.0.0-0')
      : releaseAgeEnabled(yamlAge) && pnpmCanBeIn(pnpmVersion, '>=10.16.0');
  if ((yamlAge !== undefined && !yamlGate) || (yamlList && !Array.isArray(yamlList))) {
    return false;
  }
  // pnpm 10 reads each setting that `pnpm-workspace.yaml` does not set from `.npmrc`.
  const npmrc = path.join(projectPath, '.npmrc');
  const hasYamlList = yamlGate && Array.isArray(yamlList);
  const source =
    !hasYamlList && pnpmCanBeIn(pnpmVersion, '>=10.16.0 <11.0.0-0') ? readFileIfExists(npmrc) : '';
  const rc = readPnpmrc(source);
  const rcList: unknown = rc?.[PNPMRC_EXCLUSIONS];
  const useNpmrc = yamlList === undefined && rcList !== undefined && rcList !== '';
  const rcAge = [rc?.['minimum-release-age']].flat().some((value) => {
    const age = typeof value === 'string' ? value.replace(/^"(.*)"$/, '$1') : '';
    return Number(age) > 0 || age.includes('${');
  });
  if (!yamlGate && !rcAge) {
    return false;
  }

  const configured = useNpmrc ? rcList : yamlList;
  const names: Array<unknown> = Array.isArray(configured) ? configured : [];
  const unclearList =
    (useNpmrc && !Array.isArray(rcList)) ||
    names.some((name) => typeof name === 'string' && /^!|^@?[^@*?]*[*?][^@]*@/.test(name));
  const pins = (unclearList ? [] : names).map((name) =>
    typeof name === 'string' ? /^((?:@[^@/\s]+\/)?[^!@/\s]+)@.+/.exec(name)?.[1] : undefined,
  );
  // Older versions need more. A write knows the exact version, but a check can have a range such
  // as `^10.16.0`. It then asks only for what every version in the range needs.
  const isBefore = (limit: string) =>
    pnpmCanBeIn(pnpmVersion, `<${limit}`) && !(dryRun && pnpmCanBeIn(pnpmVersion, `>=${limit}`));
  const legacy = isBefore('10.17.0-0');
  const exact = legacy || pins.some(Boolean) ? [...collectExactExemptPackages(), 'vite'] : [];
  const packages = legacy
    ? exact
    : [
        ...RELEASE_AGE_EXEMPT_PACKAGES.flatMap((pattern) =>
          pins.some((pin) => pin && !exact.includes(pin) && minimatch(pin, pattern))
            ? exact.filter((name) => minimatch(name, pattern))
            : [pattern],
        ),
        ...(isBefore('10.19.0-0') ? ['vite'] : []),
      ];
  // Before 11.23.0, pnpm stops at the first exclusion that matches the package name.
  const firstMatchWins = isBefore('11.23.0-0');
  const hasEarlierPin = (name: string, index = pins.length) =>
    firstMatchWins && pins.slice(0, index).some((pin) => pin && minimatch(pin, name));
  let missing = packages.filter((name) => {
    const index = names.indexOf(name);
    return index === -1 || hasEarlierPin(name, index);
  });
  if (dryRun && missing.length > 0 && String(settings?.minimumReleaseAgeExcludePrune) === 'true') {
    // After an install, pnpm removes the names that its lockfile does not have. Without them,
    // the list is still complete. A write adds them all, because it can come before the install
    // that locks new packages.
    const locked = readLockedPackages(projectPath, PackageManager.pnpm);
    if (locked?.has(VITE_PLUS_NAME)) {
      missing = missing.filter((name) => name.includes('*') || locked.has(name));
    }
  }
  if (!unclearList && missing.length === 0) {
    return false;
  }
  const beforePin = missing.filter((name) => hasEarlierPin(name));
  const index = pins.findIndex((pin) => pin && beforePin.some((name) => minimatch(pin, name)));
  const appended = missing.filter((name) => !beforePin.includes(name));
  const withPins = names.toSpliced(index, 0, ...beforePin);
  const merged = [...withPins, ...appended];
  const rcWithPins =
    useNpmrc && !unclearList && insertPnpmrcExclusions(source, beforePin, withPins, names[index]);
  const updated = rcWithPins && insertPnpmrcExclusions(rcWithPins, appended, merged);
  // Before pnpm 12, an empty YAML key also hides the user's list.
  const firstList =
    !useNpmrc &&
    (yamlList === undefined || (yamlList === null && pnpmCanBeIn(pnpmVersion, '>=12.0.0-0')));
  const checkPin = beforePin.length > 0;
  const checkSources = !unclearList && (firstList || checkPin);
  const projectRc =
    checkPin && hasYamlList && pnpmCanBeIn(pnpmVersion, '<11.0.0-0')
      ? readPnpmrc(readFileIfExists(npmrc))
      : rc;
  const otherSource =
    checkSources &&
    ((!projectRc && (checkPin || yamlList === undefined)) ||
      yamlHasConfigSource(settings ?? {}) ||
      Object.keys(projectRc ?? {}).some(isPnpmConfigSource) ||
      Object.keys(process.env).some((key) =>
        isPnpmConfigSource(/^(?:pnpm|npm)_config_(.+)$/i.exec(key)?.[1] ?? ''),
      ) ||
      ['.pnpmfile.cjs', '.pnpmfile.mjs'].some((file) =>
        pnpmfileUsesExclusions(path.join(projectPath, file)),
      ));
  const projectList: unknown = checkPin ? projectRc?.[PNPMRC_EXCLUSIONS] : undefined;
  const hidden =
    checkSources && !otherSource
      ? readPnpmUserExclusions(projectPath, npm, pnpmVersion, projectList)
      : undefined;
  if (unclearList || (useNpmrc && !updated) || otherSource || hidden) {
    const missingUserNames = packages.filter((name) => checkPin || !hidden?.includes(name));
    if ((!dryRun || report) && missingUserNames.length > 0) {
      warnMigration(
        `Migration did not add the Vite+ packages to \`minimumReleaseAgeExclude\`, because that could hide or break a list you already have. To let new Vite+ versions through, make sure your list has these packages: ${missingUserNames.join(', ')}`,
        report,
      );
    }
    return false;
  }
  if (dryRun) {
    return true;
  }
  if (updated) {
    fs.writeFileSync(npmrc, updated);
    return true;
  }
  if (!fs.existsSync(workspaceYaml)) {
    fs.writeFileSync(workspaceYaml, '');
  }
  editYamlFile(workspaceYaml, (doc) => {
    const list = doc.get('minimumReleaseAgeExclude', true);
    if (isSeq(list)) {
      if (list.anchor) {
        visit(doc, {
          Alias(_key, node) {
            return node.resolve(doc) === list ? doc.createNode(node.toJS(doc)) : undefined;
          },
        });
      }
      const [first] = list.items;
      if (index === 0 && isNode(first) && list.commentBefore) {
        first.commentBefore = [list.commentBefore, first.commentBefore].filter(Boolean).join('\n');
        list.commentBefore = undefined;
      }
      list.items.splice(index, 0, ...beforePin.map(scalarString));
      list.items.push(...appended.map(scalarString));
      return;
    }
    const added = doc.createNode(merged);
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
    return rewritePnpmExclusions(projectPath, pnpmVersion, npm, dryRun, report);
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
    const missing = [
      ...(isNpm ? RELEASE_AGE_EXEMPT_PACKAGES : collectExactExemptPackages()),
    ].filter((name) => !inherited?.has(name));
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

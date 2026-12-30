import fs from 'node:fs';
import path from 'node:path';

import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import { braceExpand } from 'minimatch';
import type { OxlintConfig } from 'oxlint';
import { coerce, isLessThan, satisfies, tryParse } from 'verkit';

import type { CatalogDependencyResolver } from '../../utils/catalog.ts';
import type { RunCommandOptions } from '../../utils/command.ts';
import { getVpCommand, runCommandSilently } from '../../utils/command.ts';
import {
  VITEST_VERSION,
  VITE_PLUS_OVERRIDE_PACKAGES,
  coreAliasVersion,
} from '../../utils/constants.ts';
import { isJsonObject, parseJsonObject } from '../../utils/json-value.ts';
import type { JsonObject, JsonValue } from '../../utils/json.ts';
import { isJsonFile, readJsonFile, readJsonValue } from '../../utils/json.ts';
import { detectPackageMetadata } from '../../utils/package.ts';
import { displayRelative } from '../../utils/path.ts';
import type { YamlMapping } from '../../utils/yaml.ts';
import { isYamlMapping } from '../../utils/yaml.ts';
import { SCRIPT_EXTENSIONS } from '../../vpx-script.ts';
import type { MigrationReport } from '../report.ts';
import { addManualStep, addMigrationWarning } from '../report.ts';

// Package-name patterns the migrator exempts from the package manager's release-age
// gate. Vite+ pins its toolchain to exact, sometimes freshly published, versions, so
// the gate would otherwise quarantine them and break `vp install`. `@oxc-project/*`
// has the runtime helpers and types that Vite+ depends on.
// Shared between the writers and the pending checks so they cannot drift.
export const RELEASE_AGE_EXEMPT_PACKAGES = [
  'vite-plus',
  '@voidzero-dev/*',
  'oxlint',
  '@oxlint/*',
  'tsrs',
  '@tsrs/*',
  'oxfmt',
  '@oxfmt/*',
  '@oxc-project/*',
  'vitest',
  '@vitest/*',
] as const;

// `0` (also quoted) turns the gate off and an empty value leaves it unset, so
// neither needs an exemption. pnpm and npm expand variables such as `${VAR}` with
// the install environment, which the migrator cannot know, so a value that is
// not a number keeps the exemptions.
export function releaseAgeEnabled(value: unknown): boolean {
  if (value === undefined || value === null) {
    return false;
  }
  const age = Number(value);
  return Number.isNaN(age) || age > 0;
}

/** The command that runs a migration tool with the package manager of the project. */
export function getMigrationToolCommand(
  spec: string,
  args: ReadonlyArray<string>,
): Pick<RunCommandOptions, 'command' | 'args' | 'envs'> {
  return {
    ...getVpCommand(['dlx', spec, ...args]),
    // With `lowest-direct` in the user's config, pnpm 12 selects the oldest release for `dlx`.
    envs: { ...process.env, PNPM_CONFIG_RESOLUTION_MODE: 'highest' },
  };
}

/**
 * Select the package spec that `vp dlx` runs for a migration tool.
 *
 * The bundled version does not run while a release-age gate blocks it, or when the tool has no
 * release for it yet. The range then lets the package manager select the newest release that it
 * accepts. The spec is an alias of the package to itself, because npm runs an older installed
 * copy that satisfies a plain range.
 *
 * `oldest` is the first release that has the options that the caller passes and writes a config
 * that the bundled tools accept.
 */
export async function resolveMigrationToolSpec(
  name: string,
  { bundled, oldest }: { bundled: string; oldest: string },
  cwd: string,
): Promise<string> {
  const bundledSpec = `${name}@${bundled}`;
  try {
    const { exitCode } = await runCommandSilently({
      ...getMigrationToolCommand(bundledSpec, ['--version']),
      cwd,
    });
    if (exitCode === 0) {
      return bundledSpec;
    }
  } catch {
    // The caller runs the tool with the range and reports the error.
  }
  return `${name}@npm:${name}@>=${oldest} <=${bundled}`;
}

export interface RetainedImportDependencies {
  /** Package directories that need a direct Vitest dependency. */
  vitest: ReadonlySet<string>;
  /** Declared bundled dependencies and peers to keep in each package directory. */
  bundled: ReadonlyMap<string, ReadonlySet<string>>;
  keptTools?: KeptOxcTools;
}

/**
 * The configs that a run still moves to Vite configs. The first migration takes `all`. A later run
 * retries the `pending` ones, and with `--full` it also takes those in the `root`.
 */
export type OxcMerges = 'all' | 'root' | 'pending' | 'none';

export const OXC_TOOL_NAMES: ReadonlySet<string> = new Set(['oxlint', 'oxfmt']);

/** The result of `findKeptOxcTools`. */
export interface KeptOxcTools {
  /** The tools (`oxlint`, `oxfmt`) that the commands in each project directory still need. */
  byProject: ReadonlyMap<string, ReadonlySet<string>>;
  /** The tools for a command in any directory of the workspace. */
  inDirectory: (dir: string) => ReadonlySet<string> | undefined;
  warnings: ReadonlyArray<string>;
}

export const DISABLED_IMPORT_RULE_CONFIG = JSON.stringify({ enabled: false, overrides: [] });

// Commands whose effects prevent literal analysis of later invocations.
export const SHELL_STATE_COMMANDS: ReadonlyArray<string> = [
  'cd',
  'pushd',
  'popd',
  '.',
  'source',
  'eval',
  'export',
  'set',
  'unset',
];
/** Those of them that stay in the directory. */
export const NON_CWD_SHELL_STATE_COMMANDS: ReadonlySet<string> = new Set([
  'export',
  'set',
  'unset',
]);

// Programs that run commands given as quoted arguments, and which arguments those are,
// judged by the argument before: every one for `concurrently "tsx watch a.ts" "vp dev"`,
// only the value of `-c` for a shell. Elsewhere, a quoted string is data, as for `echo`.
const shellCommand = (previous: string) => /^-[a-z]*c$/.test(previous);
export const COMMAND_LAUNCHERS = new Map<string, (previous: string) => boolean>([
  ['bash', shellCommand],
  ['concurrently', () => true],
  ['nodemon', (previous) => previous === '--exec' || previous === '-x'],
  ['sh', shellCommand],
  ['zsh', shellCommand],
]);

/** Locate the executable after a supported package-manager wrapper. */
export function getCommandStartIndex(argv: ReadonlyArray<string>): number {
  if (!['pnpm', 'npm', 'yarn', 'bun', 'npx', 'bunx'].includes(argv[0])) {
    return 0;
  }
  let start = 1;
  if (argv[start] === 'exec' || argv[start] === 'x' || argv[start] === 'dlx') {
    start++;
  }
  // `npx --yes tsx`: skip the install prompt flag.
  if (argv[start] === '-y' || argv[start] === '--yes') {
    start++;
  }
  if (argv[start] === '--') {
    start++;
  }
  return start;
}

// Scans that decide whether a removed tool is still used. Built output can still load
// it after migration, so skip only installed source and VCS metadata.
export const RETENTION_SCAN_SKIP_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
]);

// Script files and framework components whose code can import a replaced tool.
export const CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  ...SCRIPT_EXTENSIONS,
  '.astro',
  '.svelte',
  '.vue',
]);

// The start of a module reference, up to its specifier. A comment can come before the
// specifier, as in `import(/* @vite-ignore */ 'x')`.
export const MODULE_REFERENCE_START =
  /(?:\bfrom|\bimport|\bimport\.meta\.resolve|\brequire(?:\.resolve)?)\s*\(?\s*(?:\/\*[\s\S]*?\*\/\s*)*['"`]/
    .source;

// Oxlint does not inherit these fields through `extends`.
export const OXLINT_OWNER_CONFIG_KEYS = new Set(['env', 'globals', 'settings', 'ignorePatterns']);

export interface OxlintConfigFile {
  filename: string;
  config: OxlintConfig;
  extends: Array<OxlintConfigFile>;
  // Keep declared paths as well as canonical sources for JSON fallback cleanup.
  extendsPaths: Array<string>;
  // A dependency must use the same generated module in its owning workspace.
  shared?: boolean;
  // A committed or previously generated module that workspace consumers can reuse.
  modulePath?: string;
}

export interface OxlintConfigMigration {
  file: OxlintConfigFile;
  // Completion belongs to each workspace path, even when symlinks share a source.
  migrated?: boolean;
}

/**
 * The JSON configs to remove after the last merge. The value is the Vite config that received the
 * settings, or `undefined` when the Vite config already had its own block.
 */
export type MergedOxcConfigs = Map<string, string | undefined>;

export interface PreparedOxlintConfigs {
  merged?: MergedOxcConfigs;
  configs: Map<string, OxlintConfigMigration | Error>;
  installedPackageCounts?: Map<string, number>;
}

export interface OxlintModulePlan {
  configContent: string;
  imports: Array<string>;
  modules: Map<string, { file: OxlintConfigFile; content: string }>;
}

// All known lint-staged config file names.
// JSON-parseable ones come first so rewriteLintStagedConfigFile can rewrite them.
export const LINT_STAGED_JSON_CONFIG_FILES = ['.lintstagedrc.json', '.lintstagedrc'] as const;

export const LINT_STAGED_OTHER_CONFIG_FILES = [
  '.lintstagedrc.yaml',
  '.lintstagedrc.yml',
  '.lintstagedrc.mjs',
  'lint-staged.config.mjs',
  '.lintstagedrc.cjs',
  'lint-staged.config.cjs',
  '.lintstagedrc.js',
  'lint-staged.config.js',
  '.lintstagedrc.ts',
  'lint-staged.config.ts',
  '.lintstagedrc.mts',
  'lint-staged.config.mts',
  '.lintstagedrc.cts',
  'lint-staged.config.cts',
] as const;

export const LINT_STAGED_ALL_CONFIG_FILES = [
  ...LINT_STAGED_JSON_CONFIG_FILES,
  ...LINT_STAGED_OTHER_CONFIG_FILES,
] as const;

// packages that are replaced with vite-plus
export const REMOVE_PACKAGES = [
  'oxlint',
  'oxlint-tsgolint', // Older projects may still declare the previous lint backend.
  'oxfmt',
  'tsdown',
  '@vitest/browser',
  '@vitest/browser-preview',
] as const;

// A preserved import still needs its original dependency and catalog entry.
export function bundledPackagesToRemove(retained?: ReadonlySet<string>): ReadonlyArray<string> {
  return retained?.size ? REMOVE_PACKAGES.filter((name) => !retained.has(name)) : REMOVE_PACKAGES;
}

// WebDriverIO is community-maintained. The versioned v5 preflight ensures its
// minimum version and framework peer; generic reconciliation must not repin it.
export const WEBDRIVERIO_PROVIDER = '@vitest/browser-webdriverio';

export const PLAYWRIGHT_PROVIDER = '@vitest/browser-playwright';

// Official opt-in providers track the bundled Vitest version. Keep them in the
// user's dependencies, ensure their framework peers, and remove stale overrides.
export const OPT_IN_BROWSER_PROVIDERS = [PLAYWRIGHT_PROVIDER] as const;

// Provider names whose stale pnpm overrides / resolutions are dropped during
// migration: everything vite-plus owns (REMOVE_PACKAGES) plus the user-owned
// opt-in providers. The provider DEP is preserved, but a leftover
// override/resolution pin to another version would WIN over the direct dep and
// misalign the provider against the bundled vitest — so the stale forcing pin is
// dropped while the dependency itself stays installed. NOTE: catalog deletion
// uses REMOVE_PACKAGES (not this set) on purpose — a catalog entry is only a
// version *definition*, and deleting it could dangle a surviving `catalog:`
// reference (e.g. in peerDependencies) and break install.
export const PROVIDER_OVERRIDE_DROP_NAMES = [
  ...REMOVE_PACKAGES,
  ...OPT_IN_BROWSER_PROVIDERS,
] as const;

// When a browser provider package is removed, its runtime peer dependency
// must be preserved in devDependencies so browser tests continue to work.
export const BROWSER_PROVIDER_PEER_DEPS = {
  '@vitest/browser-playwright': 'playwright',
};

// Packages that include runtime peer as a dependency.
const RUNTIME_PEER_INCLUDED_BY = {
  playwright: ['@playwright/test'],
};

// A package's declared spec across all four dependency fields, or undefined.
export function findDeclaredSpec(pkg: DependencyBag, name: string): string | undefined {
  return (
    pkg.dependencies?.[name] ??
    pkg.devDependencies?.[name] ??
    pkg.peerDependencies?.[name] ??
    pkg.optionalDependencies?.[name]
  );
}

// A provider's runtime peer is available when declared directly or included by
// another declared package.
export function hasProviderPeerDependency(pkg: DependencyBag, runtimePeer: string): boolean {
  return (
    findDeclaredSpec(pkg, runtimePeer) !== undefined ||
    (lookupSetting(RUNTIME_PEER_INCLUDED_BY, runtimePeer) ?? []).some(
      (packageName) => findDeclaredSpec(pkg, packageName) !== undefined,
    )
  );
}

// Reuse an existing framework catalog entry without changing its version.
export function resolveProviderPeerSpec(
  peer: string,
  supportCatalog: boolean,
  catalogDependencyResolver?: CatalogDependencyResolver,
): string {
  return supportCatalog && catalogDependencyResolver?.('catalog:', peer) !== undefined
    ? 'catalog:'
    : '*';
}

// Browser-provider package names that, when present in the user's deps
// before migration, signal vitest browser mode even if no source file
// imports them. This covers config-only browser-mode setups (e.g.
// `test.browser.provider: 'playwright'` in `vite.config.ts`) where the
// provider package is declared in `devDependencies` but never `import`ed.
export const VITEST_BROWSER_DEP_NAMES = [
  '@vitest/browser',
  '@vitest/browser-preview',
  '@vitest/browser-playwright',
  '@vitest/browser-webdriverio',
] as const;

// Common case (`!usesVitest`): vite-plus consumes upstream vitest itself, so a
// lingering `vitest` entry — a managed pin, a stale `npm:@voidzero-dev/vite-plus-test@*`
// wrapper alias, or a `catalog:` reference — must be REMOVED from every sink so
// it arrives transitively through vite-plus and a future `vp update vite-plus`
// keeps it correct with no pin to drift. The `@vitest/*` family is left
// untouched (those are direct-usage signals handled elsewhere).
//
// The removal only applies when `vitest` is a key vite-plus actually manages in
// the active override config. When a caller-supplied `VP_OVERRIDE_PACKAGES`
// omits the `vitest` key (see the migration-vitest-unmanaged-override snap
// test), `vitest` is NOT managed, so a `vitest` entry there is the user's own
// and must be left untouched.
export const VITEST_IS_MANAGED_OVERRIDE = 'vitest' in VITE_PLUS_OVERRIDE_PACKAGES;

/**
 * pnpm before 10.2.0 applies the `vite@*` alias override to peer ranges too, so
 * every `vite` peer reads `vite@npm:@voidzero-dev/vite-plus-core@<version>` and
 * fails against the installed core. Those versions need the `vite` peer rule
 * whatever the core version. An unknown version counts as a current pnpm.
 */
const PNPM_PEERS_USE_ALIAS_TARGET_VERSION = '10.2.0';

function pnpmAppliesAliasOverrideToPeers(pnpmVersion: string | undefined): boolean {
  const version = pnpmVersion ? coerce(pnpmVersion) : null;
  return version !== null && isLessThan(version, PNPM_PEERS_USE_ALIAS_TARGET_VERSION);
}

/**
 * Whether pnpm still needs the managed `vite` peer rule (`allowAny: [vite]`,
 * `allowedVersions: { vite: '*' }`) for the given core alias.
 *
 * A stable core version encodes the bundled Vite version (`8.3.5000` bundles
 * Vite `8.3.5`, see rfcs/core-version-alignment.md). Package managers check
 * `vite` peer ranges against it correctly, so the rule would only hide real
 * incompatibilities. Every other spec still needs the rule: a preview
 * (`0.0.0-commit.<sha>`), a Vite+ prerelease (`8.4.0-vp.0` fails `^8.0.0`), a
 * `1.x` core from before the alignment, a dist-tag, or a `file:` or URL spec
 * whose version is unknown.
 *
 * Major 8 is the first aligned core major. `packages/tools/src/core-version.ts`
 * owns the version scheme; the CLI cannot import it, so keep the two in sync.
 */
export function vitePeerDependencyRuleRequired(
  viteSpec: string | undefined,
  pnpmVersion: string | undefined,
): boolean {
  if (pnpmAppliesAliasOverrideToPeers(pnpmVersion)) {
    return true;
  }
  const aliasVersion = coreAliasVersion(viteSpec);
  if (aliasVersion === undefined) {
    return true;
  }
  const version = tryParse(aliasVersion);
  return (
    !version ||
    version.major < 8 ||
    (version.prerelease?.length ?? 0) > 0 ||
    (version.build?.length ?? 0) > 0
  );
}

// Fallback specs used when normalizing a stale wrapper alias. Real user
// ranges (e.g. `vitest: ^3.0.0`) are preserved — only the wrapper alias is
// rewritten. For `vitest`, we substitute the vitest version vite-plus
// bundles so any `catalog:` reference the user still has resolves cleanly.
export const LEGACY_WRAPPER_FALLBACK_VERSIONS = {
  vitest: VITEST_VERSION,
};

/**
 * Managed pnpm override keys use an explicit `@*` range, not a bare package
 * name: `vite@*`, not `vite`.
 *
 * pnpm applies overrides through a read-package hook. The hook replaces the
 * declared spec on every manifest, importer manifests included, before
 * resolution runs. A bare override key has no range, and pnpm treats a key with
 * no range as a match for every declared spec. That includes `catalog:`. An
 * importer that declares `vite: "catalog:"` therefore loses its link to the
 * catalog during resolution, and `pnpm update` then writes the resolved core
 * alias into that importer's package.json (issue #2309).
 *
 * The `@*` range keeps the override on the declared semver ranges that
 * transitive and peer `vite` declarations use. Those declarations are the
 * reason this override exists. The range leaves `catalog:` specs alone, because
 * `catalog:` is not a valid semver range, so pnpm's `isIntersectingRange`
 * rejects it before it compares anything. The installed result does not change:
 * an importer that references the catalog already resolves to the aliased core
 * through its catalog entry.
 *
 * Known gap on pnpm 9 to 11: a declaration that pins an EXACT prerelease, such
 * as `vite: "8.0.0-beta.18"`, escapes the override. pnpm compares with
 * `semver.intersects(declaredSpec, keyRange)`. That call is asymmetric for
 * prereleases: it returns false for an exact prerelease against a wildcard
 * range. The reversed argument order returns true. No range string avoids
 * this, because node-semver only admits a prerelease when a comparator carries
 * the same version tuple. A prerelease RANGE such as `^8.0.0-beta.1` still
 * matches. pnpm 12 matches the exact form too. A bare key would cover this
 * case, but a bare key is what clobbers `catalog:` specs. Below pnpm 12,
 * prerelease coverage and `catalog:` safety cannot both hold.
 *
 * This applies to pnpm only. npm and bun `overrides`, and yarn `resolutions`,
 * keep bare keys. Those package managers have no `catalog:` importer specs to
 * lose. Bun catalogs live in package.json, and bun resolves them before it
 * applies overrides.
 */
export function pnpmOverrideKey(dependencyName: string): string {
  return `${dependencyName}@*`;
}

/**
 * How a sink spells its managed override keys. pnpm's `overrides` use the
 * range-qualified form ({@link pnpmOverrideKey}). Every other sink uses the bare
 * package name.
 *
 * A pnpm sink that still holds a bare managed key predates the #2309 fix. Such a
 * key reads as unsatisfied on purpose, so the next migration rewrites it.
 */
export type ManagedOverrideKeyStyle = 'bare' | 'pnpm-ranged';

export function managedOverrideKey(
  dependencyName: string,
  keyStyle: ManagedOverrideKeyStyle,
): string {
  return keyStyle === 'pnpm-ranged' ? pnpmOverrideKey(dependencyName) : dependencyName;
}

export type PackageJsonDependencyField =
  | 'devDependencies'
  | 'dependencies'
  | 'peerDependencies'
  | 'optionalDependencies';

export function warnMigration(message: string, report?: MigrationReport) {
  addMigrationWarning(report, message);
  if (!report) {
    promptLog.warn(message);
  }
}

export function infoMigration(message: string, report?: MigrationReport) {
  addManualStep(report, message);
  if (!report) {
    promptLog.info(message);
  }
}

export function removeMigratedConfigFile(
  configPath: string,
  report?: MigrationReport,
  silent = false,
): void {
  if (!fs.existsSync(configPath)) {
    return;
  }
  fs.unlinkSync(configPath);
  if (report) {
    report.removedConfigCount++;
  }
  if (!silent) {
    promptLog.success(`✔ Removed ${displayRelative(configPath)}`);
  }
}

export function checkViteVersion(projectPath: string): boolean {
  return checkPackageVersion(projectPath, 'vite', '7.0.0');
}

export function checkVitestVersion(projectPath: string): boolean {
  return checkPackageVersion(projectPath, 'vitest', '4.0.0');
}

// electron-vite 6.0.0 is the first stable release that supports Vite 8. On Vite 8,
// electron-vite 5 can bundle Electron's npm package when main or preload sets
// `build.rollupOptions`.
export function checkElectronViteVersion(projectPaths: ReadonlyArray<string>): boolean {
  return projectPaths.every((dir) => {
    const pkg = readPackageJsonIfExists(path.join(dir, 'package.json'));
    const declared =
      pkg?.dependencies?.['electron-vite'] ?? pkg?.devDependencies?.['electron-vite'];
    return declared === undefined || checkPackageVersion(dir, 'electron-vite', '6.0.0');
  });
}

/**
 * Check the package version is supported by auto migration
 * @param projectPath - The path to the project
 * @param name - The name of the package
 * @param minVersion - The minimum version of the package
 * @returns true if the package version is supported by auto migration
 */
function checkPackageVersion(projectPath: string, name: string, minVersion: string): boolean {
  const metadata = detectPackageMetadata(projectPath, name);
  if (!metadata || metadata.name !== name) {
    return true;
  }
  if (metadata.version && satisfies(metadata.version, `<${minVersion}`)) {
    const packageJsonFilePath = path.join(projectPath, 'package.json');
    promptLog.error(
      `✘ ${name}@${metadata.version} in ${displayRelative(packageJsonFilePath)} is not supported by auto migration`,
    );
    promptLog.info(`Please upgrade ${name} to version >=${minVersion} first`);
    return false;
  }
  return true;
}

export type PnpmPeerDependencyRules = {
  allowAny?: Array<string>;
  allowedVersions?: Record<string, string>;
  [key: string]: JsonValue | undefined;
};

export type PnpmPackageJsonSettings = {
  overrides?: Record<string, string>;
  peerDependencyRules?: PnpmPeerDependencyRules;
  allowBuilds?: Record<string, boolean>;
  onlyBuiltDependencies?: Array<string>;
  [key: string]: JsonValue | undefined;
};

export function isPlainRecord(value: JsonValue | undefined): value is JsonObject;
export function isPlainRecord(value: unknown): value is YamlMapping;
export function isPlainRecord(value: unknown): value is YamlMapping {
  return isYamlMapping(value);
}

// `@oxlint/migrate` keeps this plugin, and the Prettier migration removes its rule.
export const PRETTIER_ESLINT_PLUGIN = 'eslint-plugin-prettier';

export type DependencyBag = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

/** Count declarations so removing one dependency does not hide a sibling's copy. */
export function updateInstalledPackageCounts(
  counts: Map<string, number>,
  pkg: DependencyBag,
  delta: 1 | -1,
): void {
  // Peer dependencies alone do not make a plugin available to Oxlint.
  for (const deps of [pkg.devDependencies, pkg.dependencies, pkg.optionalDependencies]) {
    if (!isJsonObject(deps)) {
      continue;
    }
    for (const name of Object.keys(deps)) {
      const count = (counts.get(name) ?? 0) + delta;
      if (count > 0) {
        counts.set(name, count);
      } else {
        counts.delete(name);
      }
    }
  }
}

/** The closest directory with a package.json, or the file system root. */
export function findPackageDir(dir: string): string {
  while (!fs.existsSync(path.join(dir, 'package.json')) && dir !== path.dirname(dir)) {
    dir = path.dirname(dir);
  }
  return dir;
}

export function readPackageJsonIfExists(packageJsonPath: string): DependencyBag | undefined {
  if (!fs.existsSync(packageJsonPath)) {
    return undefined;
  }
  try {
    return readJsonFile(packageJsonPath);
  } catch {
    return undefined;
  }
}

/** The commands in a scripts or lint-staged record. */
export function recordCommands(record: JsonValue | undefined): Array<string> {
  if (!isPlainRecord(record)) {
    return [];
  }
  return Object.values(record)
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .filter((command): command is string => typeof command === 'string');
}

export function lintStagedJsonFiles(dir: string): Array<string> {
  return LINT_STAGED_JSON_CONFIG_FILES.flatMap((name) => {
    const file = path.join(dir, name);
    return fs.existsSync(file) && isJsonFile(file) ? [file] : [];
  });
}

/** The scripts or the lint-staged rules of a package. */
export interface CommandRecord {
  file: string;
  /** The field of package.json. A lint-staged config file has none. */
  field?: 'scripts' | 'lint-staged';
  record: JsonObject;
}

/** Read the scripts and lint-staged rules of the package in `dir`, also from JSON config files. */
export function readCommandRecords(dir: string): Array<CommandRecord> {
  const packageJsonPath = path.join(dir, 'package.json');
  const pkg: JsonObject | undefined = readPackageJsonIfExists(packageJsonPath);
  return [
    ...(['scripts', 'lint-staged'] as const).map((field) => ({
      file: packageJsonPath,
      field,
      record: pkg?.[field],
    })),
    ...lintStagedJsonFiles(dir).map((file) => ({ file, record: readJsonValue(file) })),
  ].flatMap(({ record, ...source }) => (isPlainRecord(record) ? [{ ...source, record }] : []));
}

/** The name of a script or lint-staged rule in a message. */
export const commandName = (
  { file, field }: { file: string; field?: string },
  key: string,
  rootDir: string,
): string => `${[displayRelative(file, rootDir), field].filter(Boolean).join(' ')} "${key}"`;

const toBraces = (options: Array<string>) =>
  options.length > 1 ? `{${options.join(',')}}` : options[0];

/**
 * The file types and names in a lint-staged pattern, such as `*.js` and `*.wxs` for
 * `src/**\/*.{js,wxs}`. A pattern such as `*` has none.
 */
export function listFileTypes(pattern: string): Array<string> {
  // `!dist/**` only leaves files out.
  if (/^!(?!\()/.test(pattern)) {
    return [];
  }
  let braces = pattern
    .replaceAll(/\s/g, '')
    .replaceAll(/\[(\w+)\]/g, (_, letters: string) => toBraces(letters.split('')));
  // Replace the inner groups first, as in `@(js|ts?(x))`.
  for (let previous = ''; previous !== braces;) {
    previous = braces;
    braces = braces.replaceAll(
      /([?*@+]?)(?<!!)\(([^()]*)\)/g,
      (_, quantifier: string, options: string) =>
        toBraces([...(/[?*]/.test(quantifier) ? [''] : []), ...options.split('|')]),
    );
  }
  const types = braceExpand(braces).map((file) =>
    path.posix.basename(file).replace(/^.*[*?[\](){}!]/, '*'),
  );
  // `*.?([cm])[jt]s?(x)` also gives `*.mtsx`, which no tool supports.
  return [...new Set(types)].filter((type) => !/^\*[^.]*$|\.[cm][jt]sx$/.test(type));
}

export function pinnedPackageManagerVersion(pkg: {
  packageManager?: string;
  devEngines?: { packageManager?: unknown };
}): string | undefined {
  if (typeof pkg.packageManager === 'string') {
    const separator = pkg.packageManager.indexOf('@');
    if (separator !== -1) {
      return pkg.packageManager.slice(separator + 1);
    }
  }
  const devEngine = pkg.devEngines?.packageManager;
  if (
    typeof devEngine === 'object' &&
    devEngine !== null &&
    !Array.isArray(devEngine) &&
    'version' in devEngine &&
    typeof devEngine.version === 'string'
  ) {
    return devEngine.version;
  }
  return undefined;
}

// pnpm v10 introduced the map-shaped `allowBuilds` and removed the implicit
// "build everything" default; v9 (>= 9.5) gates builds via the list-shaped
// `onlyBuiltDependencies`. Both live in pnpm-workspace.yaml or in
// `package.json`'s `pnpm` field — vp migrate writes to whichever sink the
// rest of the migration is already touching.
export function pnpmMajor(version: string | undefined): number | undefined {
  return version ? coerce(version)?.major : undefined;
}

export const OXLINT_PLUGINS_PACKAGE = '@oxlint/plugins';

const OXLINT_PLUGIN_API_PACKAGES = ['oxlint', OXLINT_PLUGINS_PACKAGE] as const;

// A package that declares either at runtime owns the Oxlint JS-plugin authoring API as a published contract.
export function packageOwnsOxlintApi(pkg: DependencyBag): boolean {
  return OXLINT_PLUGIN_API_PACKAGES.some((name) => declaresRuntimeDependency(pkg, name));
}

/**
 * Vite+ replaces only a devDependency. A package that also lists it in
 * `dependencies`, `optionalDependencies`, or `peerDependencies` publishes or
 * runs it, and its consumers may not use Vite+.
 */
export function declaresRuntimeDependency(pkg: DependencyBag, name: string): boolean {
  return (
    pkg.dependencies?.[name] !== undefined ||
    pkg.optionalDependencies?.[name] !== undefined ||
    pkg.peerDependencies?.[name] !== undefined
  );
}

/** Whether the package at `projectPath` declares `name` at runtime and so keeps that tool. */
export function packageDeclaresRuntimeDependency(projectPath: string, name: string): boolean {
  const pkg = readPackageJsonIfExists(path.join(projectPath, 'package.json'));
  return !!pkg && declaresRuntimeDependency(pkg, name);
}

/**
 * Remove a devDependency that Vite+ replaces. Returns whether it was removed.
 * `@types/<X>` is kept while `<X>` is declared at runtime, since the package
 * still type-checks against it.
 */
export function removeReplacedDevDependency(pkg: DependencyBag, name: string): boolean {
  const typedName = name.startsWith('@types/') ? name.slice('@types/'.length) : undefined;
  if (
    pkg.devDependencies?.[name] === undefined ||
    declaresRuntimeDependency(pkg, name) ||
    (typedName !== undefined && declaresRuntimeDependency(pkg, typedName))
  ) {
    return false;
  }
  delete pkg.devDependencies[name];
  return true;
}

/**
 * Remove the bundled packages that Vite+ replaces, except those that preserved
 * imports and commands need. Returns whether the package lists any of them as a
 * devDependency, kept or not: its rewritten scripts and imports need Vite+.
 */
export function removeBundledDevDependencies(
  pkg: DependencyBag,
  retained: ReadonlySet<string> | undefined,
): boolean {
  let declared = false;
  for (const name of REMOVE_PACKAGES) {
    declared ||= pkg.devDependencies?.[name] !== undefined;
    // A kept `catalog:` reference still resolves because `collectCatalogAdditions` keeps its entry.
    if (!retained?.has(name) && !declaresRuntimeDependency(pkg, name)) {
      delete pkg.devDependencies?.[name];
    }
  }
  return declared;
}

/**
 * Capture plugin owners before manifest edits, so the import rewriter can
 * preserve their upstream API imports after those edits.
 */
export function collectOxlintOwnerDirs(
  rootDir: string,
  packages?: ReadonlyArray<{ path: string }>,
): Array<string> {
  const owners: Array<string> = [];
  const candidates = [rootDir, ...(packages ?? []).map((pkg) => path.join(rootDir, pkg.path))];
  for (const dir of candidates) {
    const pkg = readPackageJsonIfExists(path.join(dir, 'package.json'));
    if (pkg && packageOwnsOxlintApi(pkg)) {
      owners.push(dir);
    }
  }
  return owners;
}

// String keys come from project files and need not name a supported tool.
export function lookupSetting<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

type NativeScriptRewrite = (serialized: string) => string | null | undefined;
type Scripts = Record<string, string>;
type StagedCommands = Record<string, string | Array<string>>;

// The native script rewriters change strings in place and preserve all other
// JSON values, including non-command entries in user-authored configuration.
export function rewriteScriptMap(
  commands: Scripts,
  rewrite: NativeScriptRewrite,
): Scripts | undefined;
export function rewriteScriptMap(
  commands: StagedCommands,
  rewrite: NativeScriptRewrite,
): StagedCommands | undefined;
export function rewriteScriptMap(
  commands: JsonObject,
  rewrite: NativeScriptRewrite,
): JsonObject | undefined;
export function rewriteScriptMap(
  commands: JsonObject,
  rewrite: NativeScriptRewrite,
): JsonObject | undefined {
  const updated = rewrite(JSON.stringify(commands));
  return updated ? parseJsonObject(updated) : undefined;
}

/** Rewrite the command fields that both ESLint and Prettier can appear in. */
export function rewritePackageScriptFields(
  pkg: { scripts?: Scripts; 'lint-staged'?: StagedCommands },
  rewrite: NativeScriptRewrite,
  rewriteStaged = rewrite,
): boolean {
  const scripts = pkg.scripts && rewriteScriptMap(pkg.scripts, rewrite);
  if (scripts) {
    pkg.scripts = scripts;
  }
  const staged = pkg['lint-staged'] && rewriteScriptMap(pkg['lint-staged'], rewriteStaged);
  if (staged) {
    pkg['lint-staged'] = staged;
  }
  return Boolean(scripts || staged);
}

export function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function isExistingDirectory(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

export function isDynamicShellPath(value: string): boolean {
  return value.includes('$') || value.includes('`') || value.includes('%');
}

/** The directory after `cd` with these arguments, or `undefined` if they do not tell it. */
export function resolveCdDirectory(
  args: ReadonlyArray<string>,
  currentCwd: string | undefined,
): string | undefined {
  let i = 0;
  while (args[i] === '-L' || args[i] === '-P') {
    i++;
  }
  if (args[i] === '--') {
    i++;
  }
  const dirArg = args[i];
  if (
    dirArg === undefined ||
    i + 1 < args.length ||
    dirArg === '-' ||
    dirArg.startsWith('~') ||
    isDynamicShellPath(dirArg)
  ) {
    return undefined;
  }
  const dir = dirArg.replaceAll('\\', '/');
  if (path.isAbsolute(dir)) {
    return path.resolve(dir);
  }
  return currentCwd === undefined ? undefined : path.resolve(currentCwd, dir);
}

export function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

export function isAllAsciiDigits(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    if (!isAsciiDigit(value.charCodeAt(i))) {
      return false;
    }
  }
  return true;
}

export function isEnvAssignment(token: string): boolean {
  const eqIndex = token.indexOf('=');
  if (eqIndex <= 0) {
    return false;
  }
  const first = token.charCodeAt(0);
  if (!isAsciiLetter(first) && first !== 95) {
    return false;
  }
  for (let i = 1; i < eqIndex; i++) {
    const code = token.charCodeAt(i);
    if (!isAsciiLetter(code) && !isAsciiDigit(code) && code !== 95) {
      return false;
    }
  }
  return true;
}

export function isShellCommandFlag(arg: string): boolean {
  if (arg.length < 2 || arg[0] !== '-' || !arg.endsWith('c')) {
    return false;
  }
  for (let i = 1; i < arg.length; i++) {
    const code = arg.charCodeAt(i);
    if (code < 97 || code > 122) {
      return false;
    }
  }
  return true;
}

export function commandBaseName(command: string): string {
  const normalized = command.replaceAll('\\', '/');
  const slashIndex = normalized.lastIndexOf('/');
  return slashIndex === -1 ? normalized : normalized.slice(slashIndex + 1);
}

export function matchesCommandName(token: string, name: string): boolean {
  const base = commandBaseName(token);
  return base === name || base === `${name}.cmd` || base === `${name}.exe`;
}

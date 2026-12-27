import path from 'node:path';

import { coerce, normalizeRange, satisfies } from 'verkit';

import type { WorkspacePackage } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import { versionAtLeast } from '../../utils/catalog.ts';
import { isJsonObject } from '../../utils/json-value.ts';
import type { JsonObject } from '../../utils/json.ts';
import { readJsonFile, writeJsonFile } from '../../utils/json.ts';
import { detectPackageMetadata } from '../../utils/package.ts';
import { editYamlFile, scalarString } from '../../utils/yaml.ts';
import {
  createCatalogDependencyResolver,
  getWorkspaceProjectPaths,
  pnpmSupportsWorkspaceSettings,
  readPnpmWorkspaceOverrides,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import type { DependencyBag } from './shared.ts';
import { readPackageJsonIfExists, warnMigration } from './shared.ts';

// VitePress 1.6 depends on this range, and every earlier 1.x release accepts it.
const VITE_RANGE = '^5.4.14';

// VitePress 1 depends on `@vitejs/plugin-vue` 5, which loads Vite itself.
const VUE_PLUGIN = '@vitejs/plugin-vue';

type NpmLockPackages = Record<
  string,
  DependencyBag & {
    version?: string;
    peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  }
>;

function readJsonIfValid(file: string): {
  version?: string;
  overrides?: JsonObject;
  packages?: NpmLockPackages;
} {
  try {
    return readJsonFile(file);
  } catch {
    return {};
  }
}

function readNpmLock(rootDir: string): NpmLockPackages {
  return readJsonIfValid(path.join(rootDir, 'package-lock.json')).packages ?? {};
}

function npmLockKey(rootDir: string, dir: string, name: string): string {
  const installPath = path.join(dir, 'node_modules', name);
  return path.relative(rootDir, installPath).replaceAll('\\', '/');
}

/**
 * Whether VitePress 1 and its Vue plugin are the only packages in the npm lockfile that use a
 * Vite below 7, and `keepVitePress1Vite` can keep Vite 5 for them. npm often installs that copy
 * at the root, although no package.json lists it.
 */
export function onlyVitePress1UsesOldVite(
  rootDir: string,
  packageManager: PackageManager | undefined,
  packageManagerVersion: string | undefined,
  packages: Array<WorkspacePackage> | undefined,
): boolean {
  if (packageManager !== PackageManager.npm) {
    return false;
  }
  const vitePress1 = findVitePress1(rootDir, packageManager, packageManagerVersion, packages);
  const locked = readNpmLock(rootDir);
  const entries = Object.entries(locked);
  if (!vitePress1 || vitePress1.problem || entries.length === 0) {
    return false;
  }
  const viteMajor = (dir: string) => {
    let from = dir;
    // Look in the parent folders, as Node.js does.
    while (from !== '.' && !locked[path.posix.join(from, 'node_modules/vite')]) {
      from = path.posix.dirname(from);
    }
    return coerce(locked[path.posix.join(from, 'node_modules/vite')]?.version ?? '')?.major;
  };
  return entries.every(([dir, pkg]) => {
    const needsVite =
      [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies].some(
        (deps) => deps?.vite,
      ) ||
      // npm rejects an override for any dependency of the root package.json, also an optional peer.
      (pkg.peerDependencies?.vite && (dir === '' || !pkg.peerDependenciesMeta?.vite?.optional));
    const major = needsVite ? viteMajor(dir) : undefined;
    return (
      major === undefined ||
      major >= 7 ||
      // Many prereleases of VitePress 1 need an older Vite.
      (major >= 5 &&
        ((dir.endsWith(`node_modules/${VUE_PLUGIN}`) && pkg.version?.startsWith('5.')) ||
          (dir.endsWith('node_modules/vitepress') && pkg.version?.startsWith('1.'))))
    );
  });
}

/** The major version that a range in a package.json selects. */
function selectedMajor(spec: string | undefined, resolved: string | undefined): number | undefined {
  const range = spec?.replace(/^npm:.+@/, '');
  // After a branch switch, the install can still hold a version outside the declared range.
  const useResolved =
    resolved &&
    (!range || !normalizeRange(range) || satisfies(resolved, range, { includePrerelease: true }));
  return coerce(useResolved ? resolved : (range ?? ''))?.major;
}

/** Whether the project already chose a Vite for VitePress, in any form its package manager has. */
function hasVitePressRule(overrides: JsonObject): boolean {
  return Object.entries(overrides).some(
    ([key, value]) =>
      /(^|\/)vitepress(@.+)?[>/]vite(@.+)?$/.test(key) ||
      (/^vitepress(@|$)/.test(key) && isJsonObject(value) && value.vite !== undefined),
  );
}

/**
 * With the rule for VitePress 1 in place, find the copies of its Vue plugin that npm
 * would keep next to the managed Vite, by the lockfile or the install.
 */
export function findMisplacedVuePlugins(
  rootDir: string,
  projectPaths: Array<string>,
): Array<string> {
  const { overrides = {} } = readJsonIfValid(path.join(rootDir, 'package.json'));
  if (!hasVitePressRule(overrides)) {
    return [];
  }
  const locked = readNpmLock(rootDir);
  return projectPaths.flatMap((dir) => {
    const installPath = path.join(dir, 'node_modules', VUE_PLUGIN);
    const { version } =
      locked[npmLockKey(rootDir, dir, VUE_PLUGIN)] ??
      readJsonIfValid(path.join(installPath, 'package.json'));
    return version?.startsWith('5.') ? [installPath] : [];
  });
}

/**
 * Whether a package.json lists VitePress 1, and what stops the package manager from keeping
 * Vite 5 for it.
 */
function findVitePress1(
  rootDir: string,
  packageManager: PackageManager,
  packageManagerVersion: string | undefined,
  packages: Array<WorkspacePackage> | undefined,
): { problem?: string } | undefined {
  const version = packageManagerVersion ?? '';
  const resolveCatalog = createCatalogDependencyResolver(rootDir, packageManager, version);
  const projectPaths = getWorkspaceProjectPaths({ rootDir, packages });
  const locked = packageManager === PackageManager.npm ? readNpmLock(rootDir) : {};
  // A package that lists a dependency in several fields uses the first of `fields`.
  const collectMajors = (name: string, fields: ReadonlyArray<keyof DependencyBag>) =>
    new Set(
      projectPaths.flatMap((dir) => {
        const pkg = readPackageJsonIfExists(path.join(dir, 'package.json'));
        const version =
          locked[npmLockKey(rootDir, dir, name)]?.version ??
          locked[npmLockKey(rootDir, rootDir, name)]?.version ??
          detectPackageMetadata(dir, name)?.version;
        const declared = fields.map((field) => pkg?.[field]?.[name]).find(Boolean);
        const spec = declared?.startsWith('catalog:') ? resolveCatalog?.(declared, name) : declared;
        return (declared && selectedMajor(spec, version)) || [];
      }),
    );
  const majors = collectMajors('vitepress', [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
  ]);
  if (!majors.has(1)) {
    return undefined;
  }

  const upgrade = 'Its build can fail until you upgrade to VitePress 2 (`vitepress@next`).';
  let problem: string | undefined;
  if (packageManager === PackageManager.yarn) {
    // Yarn uses the first resolution that matches, and `vp fmt` sorts `vite` before `vitepress/vite`.
    problem = `Yarn cannot keep Vite 5 for it. ${upgrade}`;
  } else if (
    packageManager === PackageManager.bun &&
    !versionAtLeast(version, '1.4.0', ['default', 'latest', 'canary'])
  ) {
    problem =
      'Bun before 1.4.0 cannot keep Vite 5 for it. Upgrade Bun, then run `vp migrate` again.';
  } else if (packageManager !== PackageManager.pnpm && majors.size > 1) {
    problem = `${packageManager} cannot keep Vite 5 for only one of the VitePress versions in this workspace. ${upgrade}`;
  } else if (
    packageManager === PackageManager.npm &&
    // The order in which npm prefers them.
    collectMajors(VUE_PLUGIN, [
      'devDependencies',
      'optionalDependencies',
      'dependencies',
      'peerDependencies',
    ]).has(5)
  ) {
    // npm can share that copy with VitePress, and then every later install fails with ERESOLVE.
    problem =
      'npm cannot keep Vite 5 for it next to `@vitejs/plugin-vue` 5. Upgrade `@vitejs/plugin-vue` to 6, then run `vp migrate` again.';
  }
  return { problem };
}

/**
 * Let VitePress 1 keep Vite 5 next to the managed `vite` override. It supports no
 * later Vite: on Vite 8 its build fails, unless another package installs esbuild.
 * Where the package manager cannot do that, warn. `manualWarnings` receives the
 * warning also with `dryRun`, for a project that needs no other change.
 * Returns whether a file changed, or would change with `dryRun`.
 */
export function keepVitePress1Vite(
  rootDir: string,
  packageManager: PackageManager | undefined,
  packageManagerVersion: string | undefined,
  packages: Array<WorkspacePackage> | undefined,
  {
    dryRun = false,
    report,
    manualWarnings,
  }: { dryRun?: boolean; report?: MigrationReport; manualWarnings?: Array<string> } = {},
): boolean {
  if (!packageManager) {
    return false;
  }
  const version = packageManagerVersion ?? '';
  const vitePress1 = findVitePress1(rootDir, packageManager, version, packages);
  if (!vitePress1) {
    return false;
  }

  const isPnpm = packageManager === PackageManager.pnpm;
  if (isPnpm && pnpmSupportsWorkspaceSettings(version)) {
    if (hasVitePressRule(readPnpmWorkspaceOverrides(rootDir) ?? {})) {
      return false;
    }
    if (!dryRun) {
      editYamlFile(path.join(rootDir, 'pnpm-workspace.yaml'), (doc) => {
        doc.setIn(['overrides', scalarString('vitepress@1>vite')], scalarString(VITE_RANGE));
      });
    }
    return true;
  }

  const packageJsonPath = path.join(rootDir, 'package.json');
  const pkg = readJsonFile(packageJsonPath);
  const owner = isPnpm ? (isJsonObject(pkg.pnpm) ? pkg.pnpm : {}) : pkg;
  const field = packageManager === PackageManager.yarn ? 'resolutions' : 'overrides';
  const overrides = isJsonObject(owner[field]) ? owner[field] : {};
  if (hasVitePressRule(overrides)) {
    return false;
  }

  if (vitePress1.problem) {
    const warning = `VitePress 1 does not support Vite 8, and ${vitePress1.problem}`;
    manualWarnings?.push(warning);
    if (!dryRun) {
      warnMigration(warning, report);
    }
    return false;
  }

  if (isPnpm) {
    owner.overrides = { ...overrides, 'vitepress@1>vite': VITE_RANGE };
    pkg.pnpm = owner;
  } else {
    // A string pins VitePress itself, which npm and Bun write as `.` next to nested rules.
    const key = Object.keys(overrides).find((name) => /^vitepress(@|$)/.test(name)) ?? 'vitepress';
    const own = overrides[key];
    const nested = isJsonObject(own) ? own : own === undefined ? {} : { '.': own };
    pkg.overrides = { ...overrides, [key]: { ...nested, vite: VITE_RANGE } };
  }
  if (!dryRun) {
    writeJsonFile(packageJsonPath, pkg);
  }
  return true;
}

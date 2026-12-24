import path from 'node:path';

import { coerce } from 'verkit';

import type { WorkspacePackage } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import { versionAtLeast } from '../../utils/catalog.ts';
import { isJsonObject } from '../../utils/json-value.ts';
import type { JsonObject } from '../../utils/json.ts';
import { readJsonFile, writeJsonFile } from '../../utils/json.ts';
import { detectPackageMetadata } from '../../utils/package.ts';
import { editYamlFile, scalarString } from '../../utils/yaml.ts';
import type { MigrationReport } from '../report.ts';
import {
  createCatalogDependencyResolver,
  pnpmSupportsWorkspaceSettings,
  readPnpmWorkspaceOverrides,
} from './catalog.ts';
import { readPackageJsonIfExists, warnMigration } from './shared.ts';
import { getWorkspaceProjectPaths } from './source-scan.ts';

// VitePress 1.6 depends on this range, and every earlier 1.x release accepts it.
const VITE_RANGE = '^5.4.14';

/** Whether the project already chose a Vite for VitePress, in any form its package manager has. */
function hasVitePressRule(overrides: JsonObject): boolean {
  return Object.entries(overrides).some(
    ([key, value]) =>
      /(^|\/)vitepress(@.+)?[>/]vite(@.+)?$/.test(key) ||
      (/^vitepress(@|$)/.test(key) && isJsonObject(value) && value.vite !== undefined),
  );
}

/**
 * Let VitePress 1 keep Vite 5 next to the managed `vite` override. It supports no
 * later Vite: on Vite 8 its build fails, unless another package installs esbuild.
 * Where the package manager cannot do that, warn.
 * Returns whether a file changed, or would change with `dryRun`.
 */
export function keepVitePress1Vite(
  rootDir: string,
  packageManager: PackageManager | undefined,
  packageManagerVersion: string | undefined,
  packages: Array<WorkspacePackage> | undefined,
  { dryRun = false, report }: { dryRun?: boolean; report?: MigrationReport } = {},
): boolean {
  if (!packageManager) {
    return false;
  }
  const version = packageManagerVersion ?? '';
  const resolveCatalog = createCatalogDependencyResolver(rootDir, packageManager, version);
  const majors = new Set<number>();
  for (const dir of getWorkspaceProjectPaths({ rootDir, packages })) {
    const pkg = readPackageJsonIfExists(path.join(dir, 'package.json'));
    const spec = pkg?.dependencies?.vitepress ?? pkg?.devDependencies?.vitepress;
    const vitepress =
      spec &&
      coerce(
        detectPackageMetadata(dir, 'vitepress')?.version ??
          resolveCatalog?.(spec, 'vitepress') ??
          spec,
      );
    if (vitepress) {
      majors.add(vitepress.major);
    }
  }
  if (!majors.has(1)) {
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
  } else if (!isPnpm && majors.size > 1) {
    problem = `${packageManager} cannot keep Vite 5 for only one of the VitePress versions in this workspace. ${upgrade}`;
  }
  if (problem) {
    if (!dryRun) {
      warnMigration(`VitePress 1 does not support Vite 8, and ${problem}`, report);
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

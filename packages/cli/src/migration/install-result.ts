import fs from 'node:fs';
import path from 'node:path';

import { parseAllDocuments } from 'yaml';

import { PackageManager } from '../types/index.ts';
import { detectGatedBuilds, stripPackageVersion } from '../utils/approve-builds.ts';
import { isJsonObject, readJsonFile } from '../utils/json.ts';
import type { CommandRunSummary } from '../utils/prompts.ts';
import { warnMsg } from '../utils/terminal.ts';
import { isYamlMapping, readYamlFile } from '../utils/yaml.ts';
import type { MigrationReport } from './report.ts';

/**
 * Reconcile a CommandRunSummary from `runViteInstall` with the migration's
 * duration counter and exit-code state. `runViteInstall` returns
 * `{ status: 'failed', exitCode }` without throwing; treating that as a success
 * (incrementing duration unconditionally) would let the migration claim
 * "Dependencies installed" while node_modules is desynced from the just-mutated
 * package.json. This helper centralizes the right handling: credit duration on
 * success, warn + flip exitCode on failure, stay silent on skip.
 */
export function handleInstallResult(
  installSummary: CommandRunSummary,
  rootDir: string,
  report: MigrationReport,
  // The pre-migration "initial" install is best-effort: the migration proceeds
  // regardless of its outcome, and a post-migration "final" install runs with
  // `--force` / `--no-frozen-lockfile` as the authoritative recovery. Only that
  // final install's failure should flip `process.exitCode` so a successful
  // recovery yields exit 0; the initial failure is still surfaced via
  // `report.warnings` + the warn message.
  options?: { propagateExitCode?: boolean },
): number {
  if (installSummary.status === 'installed') {
    // pnpm 10 and Yarn report a skipped build only on the install that adds
    // the package, so keep every report until `reconcilePendingBuilds`.
    for (const name of installSummary.pendingBuilds ?? []) {
      if (!report.pendingBuilds.includes(name)) {
        report.pendingBuilds.push(name);
      }
    }
    return installSummary.durationMs;
  }
  if (installSummary.status === 'failed') {
    const exitCode = installSummary.exitCode ?? 1;
    const message = `Dependency installation failed (exit code ${exitCode}). Run \`vp install\` manually in ${rootDir} to resync node_modules.`;
    warnMsg(message);
    report.warnings.push(message);
    if (options?.propagateExitCode !== false) {
      process.exitCode = exitCode;
    }
    return 0;
  }
  return 0;
}

/**
 * After the last install of a migration, keep only the builds that still need
 * a decision. An earlier install can report a package that the migration then
 * removed (Vite 7 brings esbuild, the Vite+ core does not) or approved
 * (WebdriverIO drivers). Read the remaining packages from the lockfile of the
 * last install. The `node_modules` tree is no proof, because pnpm keeps removed
 * packages in `node_modules/.pnpm` until `modulesCacheMaxAge` passes. Bun
 * prints only a count, so ask Bun for the names. Without a successful install,
 * the state is unknown and nothing is reported.
 */
export async function reconcilePendingBuilds(
  installSummary: CommandRunSummary,
  report: MigrationReport,
  packageManager: PackageManager | undefined,
  rootDir: string,
): Promise<void> {
  if (installSummary.status !== 'installed') {
    report.pendingBuilds = [];
    return;
  }
  if (packageManager === PackageManager.bun) {
    report.pendingBuilds = await detectGatedBuilds(rootDir, packageManager, undefined);
    return;
  }
  const locked = readLockedPackageNames(rootDir, packageManager);
  const approved =
    packageManager === PackageManager.pnpm ? readApprovedPnpmBuilds(rootDir) : new Set();
  report.pendingBuilds = report.pendingBuilds.filter(
    (name) => !approved.has(name) && (!locked || locked.has(name)),
  );
}

function readFileIfExists<T>(file: string, read: (file: string) => T): T | undefined {
  try {
    return read(file);
  } catch {
    return undefined;
  }
}

/** `@scope/name@1.0.0` and `name@file:a.tgz` both start with the package name. */
function nameFromSpecifier(specifier: string): string {
  const at = specifier.indexOf('@', specifier.startsWith('@') ? 1 : 0);
  return at > 0 ? specifier.slice(0, at) : specifier;
}

/**
 * Read the package names in the lockfile, or undefined when the lockfile is
 * missing or unknown. Only pnpm >= 10, npm >= 12, and Yarn Berry skip build
 * scripts, so only their lockfile formats matter here.
 */
function readLockedPackageNames(
  rootDir: string,
  packageManager: PackageManager | undefined,
): Set<string> | undefined {
  if (packageManager === PackageManager.pnpm) {
    // pnpm 12 writes its own version into a first YAML document.
    const documents = readFileIfExists(path.join(rootDir, 'pnpm-lock.yaml'), (file) =>
      Array.from(parseAllDocuments(fs.readFileSync(file, 'utf8'))),
    );
    if (!documents?.length || documents.some((document) => document.errors.length > 0)) {
      return undefined;
    }
    return new Set(
      documents.flatMap((document) => {
        const lock: unknown = document.toJS();
        const packages = isYamlMapping(lock) ? lock.packages : undefined;
        return isYamlMapping(packages) ? Object.keys(packages).map(nameFromSpecifier) : [];
      }),
    );
  }
  if (packageManager === PackageManager.npm) {
    const shrinkwrap = path.join(rootDir, 'npm-shrinkwrap.json');
    const lock = readFileIfExists(
      fs.existsSync(shrinkwrap) ? shrinkwrap : path.join(rootDir, 'package-lock.json'),
      readJsonFile,
    );
    const packages = lock?.packages;
    if (!isJsonObject(packages)) {
      return undefined;
    }
    // Keys are install paths such as `node_modules/vite/node_modules/esbuild`.
    const names = new Set<string>();
    for (const key of Object.keys(packages)) {
      const at = key.lastIndexOf('node_modules/');
      if (at !== -1) {
        names.add(key.slice(at + 'node_modules/'.length));
      }
    }
    return names;
  }
  if (packageManager === PackageManager.yarn) {
    const lock = readFileIfExists(path.join(rootDir, 'yarn.lock'), readYamlFile);
    // Yarn Classic writes no metadata entry and never skips build scripts.
    if (!lock || !Object.hasOwn(lock, '__metadata')) {
      return undefined;
    }
    // Each entry resolves to a locator such as `esbuild@npm:0.25.0`.
    const names = new Set<string>();
    for (const entry of Object.values(lock)) {
      if (isYamlMapping(entry) && typeof entry.resolution === 'string') {
        names.add(nameFromSpecifier(entry.resolution));
      }
    }
    return names;
  }
  return undefined;
}

function readApprovedPnpmBuilds(rootDir: string): Set<string> {
  const approved = new Set<string>();
  const addSettings = (settings: unknown) => {
    if (!isYamlMapping(settings)) {
      return;
    }
    const { allowBuilds, onlyBuiltDependencies } = settings;
    if (isYamlMapping(allowBuilds)) {
      for (const [key, value] of Object.entries(allowBuilds)) {
        if (value === true) {
          approved.add(stripPackageVersion(key));
        }
      }
    }
    if (Array.isArray(onlyBuiltDependencies)) {
      for (const name of onlyBuiltDependencies) {
        if (typeof name === 'string') {
          approved.add(name);
        }
      }
    }
  };
  addSettings(readFileIfExists(path.join(rootDir, 'pnpm-workspace.yaml'), readYamlFile));
  addSettings(readFileIfExists(path.join(rootDir, 'package.json'), readJsonFile)?.pnpm);
  return approved;
}

/**
 * Describe the builds that still need an approval decision after migration and
 * how to decide them with this package manager. The migration itself succeeds.
 */
export function formatPendingBuildsWarning(
  pendingBuilds: ReadonlyArray<string>,
  packageManager: string,
): string | undefined {
  if (pendingBuilds.length === 0) {
    return undefined;
  }
  const names = pendingBuilds.join(', ');
  const skipped = `${packageManager} skipped build scripts for ${names}.`;
  // yarn has no `approve-builds` command.
  if (packageManager === PackageManager.yarn) {
    return `${skipped} To run them, set \`dependenciesMeta.<package>.built: true\` in the root package.json and run \`vp install\`.`;
  }
  // npm and bun need the package names. pnpm opens a picker without them.
  if (packageManager === PackageManager.npm || packageManager === PackageManager.bun) {
    return `${skipped} Run \`vp pm approve-builds ${pendingBuilds.join(' ')}\` to approve them.`;
  }
  return `${skipped} Run \`vp pm approve-builds\` to approve or deny them.`;
}

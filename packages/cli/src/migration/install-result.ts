import fs from 'node:fs';
import path from 'node:path';

import { parseAllDocuments } from 'yaml';

import { PackageManager } from '../types/index.ts';
import { approveBuildsCommand, detectGatedBuilds } from '../utils/approve-builds.ts';
import { isJsonObject, readJsonFile } from '../utils/json.ts';
import { splitPackageSpecifier } from '../utils/package.ts';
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
    report.pendingBuilds = [
      ...new Set([...report.pendingBuilds, ...(installSummary.pendingBuilds ?? [])]),
    ];
    return installSummary.durationMs;
  }
  if (installSummary.status === 'failed') {
    const exitCode = installSummary.exitCode ?? 1;
    const blocks = installSummary.releaseAgeBlocks ?? [];
    // Another `vp install` fails too, until the policy accepts a release. npm reports a version
    // that does not exist in the same way, so the text must be true for that case too.
    const nextStep =
      blocks.length > 0
        ? `Your release-age policy accepts no release of ${blocks.join(', ')}. If the release is new, wait until the policy accepts it, or exempt the package. Then run \`vp install\` in ${rootDir}.`
        : `Run \`vp install\` manually in ${rootDir} to resync node_modules.`;
    const message = `Dependency installation failed (exit code ${exitCode}). ${nextStep}`;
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
 * a decision. The final install's own report is current. An earlier install
 * can report a package that the migration then removed (Vite 7 brings esbuild,
 * the Vite+ core does not) or approved (WebdriverIO drivers), so check those
 * reports against the lockfile of the last install. The `node_modules` tree is
 * no proof, because pnpm keeps removed packages in `node_modules/.pnpm` until
 * `modulesCacheMaxAge` passes. Bun prints only a count, so ask Bun for the
 * names. Without a successful install, the state is unknown and nothing is
 * reported.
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
  const current = new Set(installSummary.pendingBuilds);
  if (report.pendingBuilds.every((name) => current.has(name))) {
    return;
  }
  const locked = readLockedPackages(rootDir, packageManager);
  const approvals =
    packageManager === PackageManager.pnpm ? readPnpmBuildApprovals(rootDir) : undefined;
  report.pendingBuilds = report.pendingBuilds.filter(
    (name) =>
      current.has(name) ||
      ((!locked || locked.has(name)) && !coversVersions(approvals?.get(name), locked?.get(name))),
  );
}

/** Package names, each with the versions or sources that the lockfile resolves. */
type LockedPackages = Map<string, Set<string>>;

/** Package names, each with its approved versions, or `true` for every version. */
type BuildApprovals = Map<string, Set<string> | true>;

function readFileIfExists<T>(file: string, read: (file: string) => T): T | undefined {
  try {
    return read(file);
  } catch {
    return undefined;
  }
}

function addLocked(locked: LockedPackages, name: string, version: unknown) {
  const versions = locked.get(name) ?? new Set();
  if (typeof version === 'string' && version) {
    versions.add(version);
  }
  locked.set(name, versions);
}

/**
 * Read the packages in the lockfile, or undefined when the lockfile is missing
 * or unknown. Only pnpm >= 10, npm >= 12, and Yarn Berry skip build scripts, so
 * only their lockfile formats matter here.
 */
function readLockedPackages(
  rootDir: string,
  packageManager: PackageManager | undefined,
): LockedPackages | undefined {
  const locked: LockedPackages = new Map();
  if (packageManager === PackageManager.pnpm) {
    // pnpm 12 writes its own version into a first YAML document.
    const documents = readFileIfExists(path.join(rootDir, 'pnpm-lock.yaml'), (file) =>
      Array.from(parseAllDocuments(fs.readFileSync(file, 'utf8'))),
    );
    if (!documents?.length || documents.some((document) => document.errors.length > 0)) {
      return undefined;
    }
    for (const document of documents) {
      const lock: unknown = document.toJS();
      const packages = isYamlMapping(lock) ? lock.packages : undefined;
      for (const key of isYamlMapping(packages) ? Object.keys(packages) : []) {
        const { name, version } = splitPackageSpecifier(key);
        addLocked(locked, name, version);
      }
    }
    return locked;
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
    // An `npm:` alias installs under the alias path, and `name` keeps the real
    // package name that npm reports and approves.
    for (const [key, entry] of Object.entries(packages)) {
      const at = key.lastIndexOf('node_modules/');
      if (at === -1 || !isJsonObject(entry)) {
        continue;
      }
      const name =
        typeof entry.name === 'string' ? entry.name : key.slice(at + 'node_modules/'.length);
      addLocked(locked, name, entry.version);
    }
    return locked;
  }
  if (packageManager === PackageManager.yarn) {
    const lock = readFileIfExists(path.join(rootDir, 'yarn.lock'), readYamlFile);
    // Yarn Classic writes no metadata entry and never skips build scripts.
    if (!lock || !Object.hasOwn(lock, '__metadata')) {
      return undefined;
    }
    // Each entry resolves to a locator such as `esbuild@npm:0.25.0`.
    for (const entry of Object.values(lock)) {
      if (isYamlMapping(entry) && typeof entry.resolution === 'string') {
        const { name, version } = splitPackageSpecifier(entry.resolution);
        addLocked(locked, name, version);
      }
    }
    return locked;
  }
  return undefined;
}

/**
 * Read pnpm build approvals: `esbuild`, `esbuild@0.28.2`, or
 * `esbuild@0.27.7 || 0.28.2`. A version-specific approval leaves the build
 * scripts of other versions blocked.
 */
function readPnpmBuildApprovals(rootDir: string): BuildApprovals {
  const approvals: BuildApprovals = new Map();
  const approve = (specifier: string) => {
    const { name, version } = splitPackageSpecifier(specifier);
    const versions = version
      .split('||')
      .map((part) => part.trim())
      .filter(Boolean);
    const approved = approvals.get(name);
    if (versions.length === 0 || approved === true) {
      approvals.set(name, true);
    } else {
      approvals.set(name, new Set([...(approved ?? []), ...versions]));
    }
  };
  const addSettings = (settings: unknown) => {
    if (!isYamlMapping(settings)) {
      return;
    }
    const { allowBuilds, onlyBuiltDependencies } = settings;
    if (isYamlMapping(allowBuilds)) {
      for (const [specifier, value] of Object.entries(allowBuilds)) {
        if (value === true) {
          approve(specifier);
        }
      }
    }
    if (Array.isArray(onlyBuiltDependencies)) {
      for (const specifier of onlyBuiltDependencies) {
        if (typeof specifier === 'string') {
          approve(specifier);
        }
      }
    }
  };
  addSettings(readFileIfExists(path.join(rootDir, 'pnpm-workspace.yaml'), readYamlFile));
  addSettings(readFileIfExists(path.join(rootDir, 'package.json'), readJsonFile)?.pnpm);
  return approvals;
}

/** Without known versions, only an approval for every version counts. */
function coversVersions(
  approval: Set<string> | true | undefined,
  versions: Set<string> | undefined,
): boolean {
  if (approval === true) {
    return true;
  }
  if (!approval || !versions?.size) {
    return false;
  }
  return Array.from(versions).every((version) => approval.has(version));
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
  // The pnpm picker can also deny builds.
  const decision = packageManager === PackageManager.pnpm ? 'approve or deny them' : 'approve them';
  return `${skipped} Run \`${approveBuildsCommand(pendingBuilds, packageManager)}\` to ${decision}.`;
}

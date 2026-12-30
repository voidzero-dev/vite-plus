import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { coerce } from 'verkit';
import { isScalar, isSeq, YAMLSeq } from 'yaml';

import type { WorkspacePackage } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import { createCatalogDependencyResolverFromCatalogs } from '../../utils/catalog.ts';
import { VITE_PLUS_NAME, VITE_PLUS_VERSION } from '../../utils/constants.ts';
import { readJsonFile, writeJsonFile } from '../../utils/json.ts';
import { editYamlFile, readYamlFile, scalarString } from '../../utils/yaml.ts';
import type { PackageSourceScanCache } from '../migrator.ts';
import { overridesSatisfyVitePlus, rewriteCatalog, usesWebdriverioProvider } from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import type { DependencyBag } from './shared.ts';
import {
  RELEASE_AGE_EXEMPT_PACKAGES,
  WEBDRIVERIO_PROVIDER,
  findDeclaredSpec,
  readPackageJsonIfExists,
  warnMigration,
} from './shared.ts';

// Webdriverio is the runtime peer that drags `edgedriver` / `geckodriver` in.
const WEBDRIVERIO_PEER_DEP = 'webdriverio';

// Dependencies whose presence before migration signals the user will end up
// with WebDriverIO. Both the community provider and its framework need driver
// postinstalls, regardless of which one the project declares directly.
const WEBDRIVERIO_ALLOW_SIGNAL_DEPS = [WEBDRIVERIO_PEER_DEP, WEBDRIVERIO_PROVIDER] as const;

// A standalone WebDriverIO installation does not use Vitest's browser package.
// Only the provider (or its legacy imports) needs the shared browser override.
export function workspaceUsesWebdriverioProvider(
  rootDir: string,
  packages?: Array<WorkspacePackage>,
  sourceScans?: PackageSourceScanCache,
): boolean {
  return [rootDir, ...(packages ?? []).map((pkg) => path.join(rootDir, pkg.path))].some((dir) => {
    const pkg = readPackageJsonIfExists(path.join(dir, 'package.json'));
    return Boolean(
      (pkg && findDeclaredSpec(pkg, WEBDRIVERIO_PROVIDER)) ||
      usesWebdriverioProvider(dir, sourceScans),
    );
  });
}

export function hasOwnWebdriverioDependency(pkg: DependencyBag): boolean {
  for (const name of WEBDRIVERIO_ALLOW_SIGNAL_DEPS) {
    if (
      pkg.dependencies?.[name] ??
      pkg.devDependencies?.[name] ??
      pkg.optionalDependencies?.[name] ??
      pkg.peerDependencies?.[name]
    ) {
      return true;
    }
  }
  return false;
}

export function workspaceUsesWebdriverio(
  rootDir: string,
  packages: Array<WorkspacePackage> | undefined,
  sourceScans?: PackageSourceScanCache,
): boolean {
  const rootPkg = readPackageJsonIfExists(path.join(rootDir, 'package.json'));
  if (rootPkg && hasOwnWebdriverioDependency(rootPkg)) {
    return true;
  }
  // Source-only signal: a package may target the webdriverio provider purely
  // through imports (e.g. `vite-plus/test/browser-webdriverio`) without a
  // declared dep yet. Allow driver builds when the user installs the provider.
  if (usesWebdriverioProvider(rootDir, sourceScans)) {
    return true;
  }
  if (!packages) {
    return false;
  }
  for (const pkg of packages) {
    const packageDir = path.join(rootDir, pkg.path);
    const subPkg = readPackageJsonIfExists(path.join(packageDir, 'package.json'));
    if (subPkg && hasOwnWebdriverioDependency(subPkg)) {
      return true;
    }
    if (usesWebdriverioProvider(packageDir, sourceScans)) {
      return true;
    }
  }
  return false;
}

// Read a SINGLE directory's `.yarnrc.yml` scalar value for `key` (or undefined when
// the file/key is absent or non-string). Malformed YAML throws inside `readYamlFile`,
// so guard with try/catch — a broken ancestor rc must not abort the migration.
//
// Values are taken VERBATIM: Yarn's `${VAR}` / `${VAR:-default}` string interpolation
// is NOT evaluated. An interpolated `nmHoistingLimits`/`nodeLinker` therefore won't
// match the literal `'workspaces'`/`'node-modules'` the caller compares against, so the
// hoisting fix conservatively does NOTHING for it — a no-op (and never a spurious
// mutation), the same outcome as a repo with no hoisting handling at all. Faithfully
// evaluating Yarn interpolation would mean reimplementing Yarn's config loader (or
// shelling out to `yarn config get`, a fragile pre-install process dependency), which
// is out of scope for this best-effort safety net.
//
// The filename is the literal `.yarnrc.yml`, not Yarn's `YARN_RC_FILENAME`-renamed rc.
// `YARN_RC_FILENAME` support is intentionally out of scope: the rest of the Yarn
// migration (catalog/`nodeLinker`/`npmPreapprovedPackages` writes in `rewriteYarnrcYml`
// et al.) only ever writes `.yarnrc.yml`, so reading a renamed rc here would be a
// partial, inconsistent treatment — and a repo with `YARN_RC_FILENAME` set cannot be
// migrated at all until the write path also honours it (a separate, larger change).
// Keeping reads and writes on the same `.yarnrc.yml` is the consistent behaviour.
function readYarnrcValue(dir: string, key: string): string | undefined {
  const yarnrcYmlPath = path.join(dir, '.yarnrc.yml');
  if (!fs.existsSync(yarnrcYmlPath)) {
    return undefined;
  }
  try {
    const doc = readYamlFile(yarnrcYmlPath);
    const value = doc?.[key];
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

// Resolve the EFFECTIVE value Yarn would apply for a config `key` (and its
// `YARN_<KEY>` env override) for a project rooted at `workspaceRootDir`, matching
// Yarn 4.17 precedence (all verified with `yarn config get`):
//   1. the `YARN_*` environment variable wins over every `.yarnrc.yml` (e.g.
//      `YARN_NM_HOISTING_LIMITS`, `YARN_NODE_LINKER`);
//   2. otherwise Yarn merges `.yarnrc.yml` across the project root AND its ancestor
//      directories, the CLOSEST file that defines the key winning — so a key set only
//      in an ancestor rc is in effect, while a workspace-root value overrides it.
// So check the env var, then walk UP from the workspace root, then finally the home
// `~/.yarnrc.yml`, returning the first DEFINED value; undefined when none set it (the
// caller applies Yarn's default). The ancestor walk starts AT the workspace root,
// never below it — a sub-workspace's own `.yarnrc.yml` is not part of Yarn's
// install-time config resolution and must not shadow the root.
//
// The home rc is consulted LAST (lowest precedence, below the project/ancestor chain
// — verified with Yarn 4.17: a project-root value beats the home value). For a project
// UNDER $HOME the ancestor walk already passed through $HOME, so the explicit read is
// redundant; it matters for projects OUTSIDE $HOME (e.g. devcontainers/Codespaces
// mount the repo under /workspaces while $HOME is /home/<user>), where Yarn still
// reads the home rc and the ancestor walk would otherwise miss it.
function resolveEffectiveYarnConfigValue(
  workspaceRootDir: string,
  key: string,
  envVar: string,
): string | undefined {
  const fromEnv = process.env[envVar]?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  let dir = path.resolve(workspaceRootDir);
  for (;;) {
    const value = readYarnrcValue(dir, key);
    if (value !== undefined) {
      return value;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  const home = os.homedir();
  return home ? readYarnrcValue(home, key) : undefined;
}

export interface YarnPnpDetection {
  source: 'environment' | 'configuration' | 'default';
}

/**
 * Detect Yarn Plug'n'Play using the same precedence Yarn applies to
 * `nodeLinker`. Yarn 2+ defaults to PnP when no value is configured, while
 * Yarn Classic defaults to node_modules. Unknown/`latest` Yarn versions are
 * treated as modern because that is the version `vp` will provision.
 */
export function detectYarnPnpMode(
  projectPath: string,
  yarnVersion: string,
): YarnPnpDetection | undefined {
  const coercedVersion = coerce(yarnVersion);
  if (coercedVersion?.major === 1) {
    return undefined;
  }

  const environmentLinker = process.env.YARN_NODE_LINKER?.trim();
  if (environmentLinker) {
    return environmentLinker.toLowerCase() === 'pnp' ? { source: 'environment' } : undefined;
  }

  const configuredLinker = resolveEffectiveYarnConfigValue(
    projectPath,
    'nodeLinker',
    'YARN_NODE_LINKER',
  );
  if (configuredLinker) {
    return configuredLinker.toLowerCase() === 'pnp' ? { source: 'configuration' } : undefined;
  }

  return { source: 'default' };
}

/** Set the project-local Yarn linker while preserving every other rc setting. */
export function configureYarnNodeModulesMode(projectPath: string): boolean {
  const yarnrcYmlPath = path.join(projectPath, '.yarnrc.yml');
  const before = fs.existsSync(yarnrcYmlPath) ? fs.readFileSync(yarnrcYmlPath, 'utf8') : undefined;
  if (before === undefined) {
    fs.writeFileSync(yarnrcYmlPath, '');
  }
  editYamlFile(yarnrcYmlPath, (doc) => {
    doc.set('nodeLinker', 'node-modules');
  });
  return before !== fs.readFileSync(yarnrcYmlPath, 'utf8');
}

// True when `dir`'s package.json declares a `workspaces` field — i.e. `dir` is a
// workspace (Yarn project) root. `workspaces` may be an array or an object
// (`{ packages: [...] }`); both are truthy.
function dirIsWorkspaceRoot(dir: string): boolean {
  const pkgJsonPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) {
    return false;
  }
  try {
    const pkg = readJsonFile(pkgJsonPath) as { workspaces?: unknown };
    return pkg.workspaces !== undefined && pkg.workspaces !== null;
  } catch {
    return false;
  }
}

// Walk up from a workspace directory to the nearest ancestor that IS a workspace
// root (its package.json declares `workspaces`) — the real Yarn project root — and
// return that directory plus the EFFECTIVE `nmHoistingLimits` and `nodeLinker`
// resolved across env + the `.yarnrc.yml` chain at and above that root. Keying on the
// workspace-root marker (NOT the nearest `.yarnrc.yml`) is deliberate: a package-local
// `.yarnrc.yml` written under a sub-package (e.g. by `vp create` / install) must not
// shadow the real root's limit, while a limit set in an ancestor `.yarnrc.yml` above
// the root is still honoured (Yarn merges the ancestor chain). This lets
// `rewriteMonorepoProject` discover the layout for ANY caller without it being
// threaded as an argument (the omitted-arg path was a missed-auto-fix bug class), and
// lets the caller tell whether the workspace it is rewriting IS the root (the root's
// deps already hoist to the top, so it must never be opted out). `nodeLinker` gates
// the fix: `nmHoistingLimits` only splits packages under the `node-modules` linker, so
// a PnP project (Yarn's default) is left untouched. undefined when no workspace root
// is found up to the filesystem root.
export function findYarnWorkspaceHoisting(
  startDir: string,
): { rootDir: string; limit: string | undefined; nodeLinker: string | undefined } | undefined {
  let dir = path.resolve(startDir);
  for (;;) {
    if (dirIsWorkspaceRoot(dir)) {
      return {
        rootDir: dir,
        limit: resolveEffectiveYarnConfigValue(dir, 'nmHoistingLimits', 'YARN_NM_HOISTING_LIMITS'),
        nodeLinker: resolveEffectiveYarnConfigValue(dir, 'nodeLinker', 'YARN_NODE_LINKER'),
      };
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

// Opt a single workspace OUT of the INHERITED root `nmHoistingLimits` isolation by
// setting its own `installConfig.hoistingLimits: none`, so its `vite-plus` (and
// thus the bundled `vitest` family) hoists to the single shared root copy the
// runner bin resolves to. Scoped to workspaces the migration adds `vite-plus` to,
// so unrelated workspaces are untouched. `none` is Yarn's DEFAULT hoisting
// behaviour, so this only re-enables ordinary deduping — it never force-promotes a
// conflicting version to root.
//
// Only relaxes the INHERITED root limit: if the workspace already carries an
// EXPLICIT `installConfig.hoistingLimits` we leave it as-is. Overwriting it would
// clobber an intentional per-workspace invariant (e.g. a React Native `example`
// that isolates its whole tree for Metro and happens to also use Vite+ for tests),
// and that field governs the workspace's ENTIRE dependency tree, not just the
// vitest family. Idempotent: a no-op when any explicit value is already present.
function setYarnWorkspaceHoistingOptOut(pkg: {
  installConfig?: { hoistingLimits?: string };
}): void {
  if (pkg.installConfig?.hoistingLimits !== undefined) {
    return;
  }
  pkg.installConfig = { ...pkg.installConfig, hoistingLimits: 'none' };
}

// Resolve the Yarn workspace-hoisting isolation for a workspace that now depends on
// `vite-plus`. `rootLimit` is the effective `nmHoistingLimits` and `nodeLinker` the
// effective linker (both undefined for non-Yarn repos or an unset key). Either
// auto-fixes the workspace (mutating `pkg`) or, when the split cannot be fixed from
// package.json, warns so the migration never reports success while `vp test` is still
// known-broken.
export function applyYarnWorkspaceHoistingFix(
  pkg: { installConfig?: { hoistingLimits?: string } },
  rootLimit: string | undefined,
  nodeLinker: string | undefined,
  workspaceLabel: string,
  report?: MigrationReport,
): void {
  // `nmHoistingLimits`/`installConfig.hoistingLimits` only govern the `node-modules`
  // linker — they physically isolate copies there. Under Plug'n'Play (Yarn's DEFAULT
  // when `nodeLinker` is unset) resolution is virtual: no duplicate `@vitest/runner`
  // can exist, so neither the auto-fix nor the warning applies. Writing an opt-out
  // there would be a spurious source mutation that weakens isolation if the repo later
  // switches linkers, so skip everything unless the linker is `node-modules`.
  if (nodeLinker !== 'node-modules') {
    return;
  }
  // `workspaces` isolation with no explicit per-workspace limit is the one layout a
  // `none` opt-out deduplicates — fix it silently.
  if (rootLimit === 'workspaces' && pkg.installConfig?.hoistingLimits === undefined) {
    setYarnWorkspaceHoistingOptOut(pkg);
    return;
  }
  // Layouts we must NOT (or cannot) auto-fix, but which still isolate this
  // workspace's `vitest`/`vite-plus` copy so `vp test` can crash with a split
  // `@vitest/runner`:
  //   - the INHERITED root `dependencies` limit (a `none` opt-out does not dedupe
  //     it — verified), and
  //   - the workspace's OWN explicit isolating `installConfig.hoistingLimits`
  //     (`workspaces`/`dependencies`), which isolates it regardless of the root
  //     value (incl. root unset or `none`) and is intentional, so it is preserved
  //     rather than clobbered.
  // Surface a manual step for both rather than report a silently broken migration.
  const explicit = pkg.installConfig?.hoistingLimits;
  const isolatedByRoot = rootLimit === 'dependencies';
  const isolatedByWorkspace = explicit === 'workspaces' || explicit === 'dependencies';
  if (isolatedByRoot || isolatedByWorkspace) {
    warnMigration(
      `Yarn workspace "${workspaceLabel}" isolates dependency hoisting ` +
        `(hoistingLimits: ${explicit ?? rootLimit}), so it keeps its own ` +
        `\`vitest\`/\`vite-plus\` copy and \`vp test\` may crash with a split ` +
        `\`@vitest/runner\`. Dedupe them to a single copy — relax this workspace's ` +
        `hoisting isolation or pin one \`vitest\` for the workspace.`,
      report,
    );
  }
}

/**
 * Whether the scripts of a workspace package use `vp` but only the root installs it.
 *
 * Yarn 2 and later do not offer a script the commands of the root. The other package
 * managers do. A package that Yarn isolates is left out, because migration can end the
 * isolation of a package with `vite-plus`.
 */
export function yarnScriptsNeedVitePlus(
  pkg: DependencyBag & {
    scripts?: Record<string, string>;
    installConfig?: { hoistingLimits?: string };
  },
  packageManagerVersion: string | undefined,
  rootHoistingLimit: string | undefined,
): boolean {
  return (
    // A name such as `latest` stands for a modern release.
    (coerce(packageManagerVersion ?? '')?.major ?? 2) >= 2 &&
    [rootHoistingLimit, pkg.installConfig?.hoistingLimits].every(
      (limit) => (limit ?? 'none') === 'none',
    ) &&
    [pkg.devDependencies, pkg.dependencies, pkg.optionalDependencies].every(
      (dependencies) => dependencies?.[VITE_PLUS_NAME] === undefined,
    ) &&
    Object.values(pkg.scripts ?? {}).some((script) =>
      /(?:^|[\s;&|("'`])vp[rx]?(?:[\s;&|)"'`]|$)/.test(script),
    )
  );
}

/** Add `vite-plus` to the packages that `yarnScriptsNeedVitePlus` finds, with the spec of the root. */
export function addVitePlusForYarnScripts(
  rootDir: string,
  packages: Array<WorkspacePackage> | undefined,
  packageManagerVersion: string,
): boolean {
  const rootPkg = readPackageJsonIfExists(path.join(rootDir, 'package.json'));
  const spec = rootPkg && findDeclaredSpec(rootPkg, VITE_PLUS_NAME);
  // A relative path means another file in the folder of a package.
  if (!spec || /^(?:file|link):(?!\/)/.test(spec)) {
    return false;
  }
  const limit = findYarnWorkspaceHoisting(rootDir)?.limit;
  let changed = false;
  for (const { path: packagePath } of packages ?? []) {
    const packageJsonPath = path.join(rootDir, packagePath, 'package.json');
    const pkg = readPackageJsonIfExists(packageJsonPath);
    if (pkg && yarnScriptsNeedVitePlus(pkg, packageManagerVersion, limit)) {
      writeJsonFile(packageJsonPath, {
        ...pkg,
        devDependencies: { ...pkg.devDependencies, [VITE_PLUS_NAME]: spec },
      });
      changed = true;
    }
  }
  return changed;
}

/**
 * Rewrite .yarnrc.yml to add vite-plus dependencies
 * @param projectPath - The path to the project
 */
export function rewriteYarnrcYml(
  projectPath: string,
  usesVitest: boolean,
  vitestEcosystemPackages: ReadonlySet<string>,
  catalogAdditions: ReadonlySet<string> = new Set(),
  // Yarn catalogs require Yarn >= 4.10.0 (`yarnSupportsCatalog`). When the
  // project resolves to an older Yarn the managed packages live in package.json
  // `resolutions` instead, so no `catalog`/`catalogs` field is written here.
  supportCatalog: boolean,
  supportPreapproved: boolean,
): void {
  const yarnrcYmlPath = path.join(projectPath, '.yarnrc.yml');
  if (!fs.existsSync(yarnrcYmlPath)) {
    fs.writeFileSync(yarnrcYmlPath, '');
  }

  editYamlFile(yarnrcYmlPath, (doc) => {
    if (!doc.has('nodeLinker')) {
      doc.set('nodeLinker', 'node-modules');
    }
    // Yarn 4.15 and newer reject packages younger than one day by default
    // (`npmMinimalAgeGate`), so preapprove the toolchain even when the project
    // sets no gate. Keep the project's own entries.
    if (supportPreapproved) {
      const current = doc.getIn(['npmPreapprovedPackages']);
      const npmPreapprovedPackages = isSeq(current) ? current : new YAMLSeq();
      const existingPreapproved = new Set(
        npmPreapprovedPackages.items.map((item: unknown) =>
          isScalar(item) ? item.value : undefined,
        ),
      );
      for (const pkg of RELEASE_AGE_EXEMPT_PACKAGES) {
        if (!existingPreapproved.has(pkg)) {
          npmPreapprovedPackages.add(scalarString(pkg));
        }
      }
      doc.setIn(['npmPreapprovedPackages'], npmPreapprovedPackages);
    }
    // catalog (Yarn >= 4.10.0 only)
    if (supportCatalog) {
      rewriteCatalog(
        doc,
        usesVitest,
        vitestEcosystemPackages,
        catalogAdditions,
        PackageManager.yarn,
      );
    }
  });
}

export function yarnrcSatisfiesVitePlus(
  projectPath: string,
  usesVitest: boolean,
  // When false (Yarn < 4.10.0), the managed packages are pinned through
  // package.json `resolutions` rather than a `.yarnrc.yml` catalog, so only the
  // `nodeLinker` setup is required here (a catalog is neither expected nor checked).
  supportCatalog: boolean,
  supportPreapproved: boolean,
): boolean {
  const yarnrcYmlPath = path.join(projectPath, '.yarnrc.yml');
  if (!fs.existsSync(yarnrcYmlPath)) {
    return false;
  }
  const doc = readYamlFile(yarnrcYmlPath) as {
    nodeLinker?: string;
    npmPreapprovedPackages?: Array<string>;
    catalog?: Record<string, string>;
    catalogs?: Record<string, Record<string, string>>;
  } | null;
  if (!doc) {
    return false;
  }
  // Mirror `rewriteYarnrcYml`: the rc is not satisfied until every exempt entry
  // is present, otherwise an otherwise-current project takes the early "already
  // Vite+" path and never gets the exemptions.
  const preapproved = new Set(
    Array.isArray(doc.npmPreapprovedPackages) ? doc.npmPreapprovedPackages : [],
  );
  const npmPreapprovedSatisfied =
    !supportPreapproved || RELEASE_AGE_EXEMPT_PACKAGES.every((pkg) => preapproved.has(pkg));
  if (!supportCatalog) {
    return Object.hasOwn(doc, 'nodeLinker') && npmPreapprovedSatisfied;
  }
  const resolver = createCatalogDependencyResolverFromCatalogs(
    doc?.catalog,
    doc?.catalogs,
    PackageManager.yarn,
  );
  const catalogName = resolver.preferredCatalogSpec.slice('catalog:'.length);
  const managedCatalog = catalogName ? doc?.catalogs?.[catalogName] : doc?.catalog;
  return (
    Object.hasOwn(doc, 'nodeLinker') &&
    npmPreapprovedSatisfied &&
    overridesSatisfyVitePlus(managedCatalog, usesVitest) &&
    (VITE_PLUS_VERSION.startsWith('file:') ||
      resolver(resolver.preferredCatalogSpec, VITE_PLUS_NAME) === VITE_PLUS_VERSION)
  );
}

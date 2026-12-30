import fs from 'node:fs';
import path from 'node:path';

import { isMap } from 'yaml';

import type { WorkspacePackage } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import type { CatalogDependencyResolver } from '../../utils/catalog.ts';
import {
  VITEST_VERSION,
  VITE_PLUS_NAME,
  VITE_PLUS_OVERRIDE_PACKAGES,
} from '../../utils/constants.ts';
import { isObjectValue } from '../../utils/json-value.ts';
import type { JsonObject } from '../../utils/json.ts';
import { readJsonFile } from '../../utils/json.ts';
import { extractOverrideTargetName } from '../../utils/package-overrides.ts';
import { detectPackageMetadata } from '../../utils/package.ts';
import { isAlignableVitestEcosystemPackage } from '../../utils/vitest-ecosystem.ts';
import type { BootstrapPackageJson, PackageSourceScanCache } from '../migrator.ts';
import {
  bootstrapProjectPaths,
  getCatalogDependencySpec,
  hasNuxtTestUtilsDependency,
  sourceTreeReferencesRetainedVitestModule,
  usesVitestBrowserMode,
} from '../migrator.ts';
import type {
  DependencyBag,
  ManagedOverrideKeyStyle,
  PackageJsonDependencyField,
  PnpmPeerDependencyRules,
} from './shared.ts';
import {
  BROWSER_PROVIDER_PEER_DEPS,
  LEGACY_WRAPPER_FALLBACK_VERSIONS,
  OPT_IN_BROWSER_PROVIDERS,
  PROVIDER_OVERRIDE_DROP_NAMES,
  REMOVE_PACKAGES,
  VITEST_BROWSER_DEP_NAMES,
  VITEST_IS_MANAGED_OVERRIDE,
  hasProviderPeerDependency,
  isPlainRecord,
  lookupSetting,
  pnpmOverrideKey,
  resolveProviderPeerSpec,
  vitePeerDependencyRuleRequired,
} from './shared.ts';

// Official packages that do not declare a required `vitest` peer. Keep them
// aligned when a project lists them directly, but do not add a direct vitest
// merely because they are present.
export const VITEST_DIRECT_USAGE_EXCLUDED = new Set([
  '@vitest/eslint-plugin',
  '@vitest/expect',
  '@vitest/mocker',
  '@vitest/pretty-format',
  '@vitest/runner',
  '@vitest/snapshot',
  '@vitest/spy',
  '@vitest/utils',
  '@vitest/ws-client',
]);

export { isAlignableVitestEcosystemPackage } from '../../utils/vitest-ecosystem.ts';

// True iff a pnpm.overrides key's target (after stripping selector and
// version suffixes) is a provider whose stale pin must be dropped (see
// PROVIDER_OVERRIDE_DROP_NAMES). Shared by the JSON-object and YAMLMap
// variants below.
function isRemovePackageOverrideKey(key: string): boolean {
  return (PROVIDER_OVERRIDE_DROP_NAMES as ReadonlyArray<string>).includes(
    extractOverrideTargetName(key),
  );
}

// Strip a trailing `@version`/range from a selector segment and keep its scope.
// Mirrors the version-suffix peeling in `extractOverrideTargetName`: the version
// `@` follows the name (after the `/` of a scoped name); the leading scope `@`
// is never a version separator.
function stripSegmentVersion(segment: string): string {
  const nameStart = segment.startsWith('@') ? segment.indexOf('/') + 1 : 0;
  const versionAt = segment.indexOf('@', nameStart);
  return versionAt > 0 ? segment.slice(0, versionAt) : segment;
}

// True iff a single parent-NAME glob segment matches the given literal package
// name. `*` matches any run of characters; all other glob/regex metacharacters
// are escaped. Used for the concrete ancestor segments of a selector.
function parentGlobMatchesName(glob: string, name: string): boolean {
  const pattern = glob
    .split('*')
    .map((part) => part.replaceAll(/[.+?^${}()|[\]\\]/g, String.raw`\$&`))
    .join('.*');
  return new RegExp(`^${pattern}$`).test(name);
}

// True iff an ancestor segment (literal or glob) matches the given package name.
function ancestorSegmentMatches(segment: string, name: string): boolean {
  return segment.includes('*') ? parentGlobMatchesName(segment, name) : segment === name;
}

// Provider names that sit on vite-plus's OWN dependency path and can therefore
// appear as ANCESTORS of a pin that still constrains vite-plus's provider
// subtree: pnpm/yarn parent selectors are not root-anchored, so a chain like
// `@vitest/browser-preview>@vitest/browser` forces the provider's child
// everywhere that provider appears — including under vite-plus's own direct
// provider dep. Only the vite-plus-supplied `@vitest/browser*` members of
// REMOVE_PACKAGES qualify; the user-owned opt-in providers (webdriverio,
// playwright) are deliberately NOT included — vite-plus no longer ships them, so
// a `@vitest/browser-playwright>…` chain constrains the user's own provider
// subtree, not vite-plus's (see the ACCEPTED EDGE note below).
const OWNED_PROVIDER_ANCESTOR_NAMES = (REMOVE_PACKAGES as ReadonlyArray<string>).filter((name) =>
  name.startsWith('@vitest/'),
);

// True iff a selector's PARENT chain reaches vite-plus's OWN direct provider dep.
// The subtree migration protects is `<root> → vite-plus → @vitest/provider → …`;
// since vite-plus is a direct dependency of the project, a parent chain reaches
// that subtree iff it glob-matches a path along it:
//   - `**` segments match zero-or-more ancestors, so they are ignored here;
//   - the FIRST remaining concrete ancestor may glob-match `vite-plus`
//     (`vite-plus`, `vite-*`, `*`);
//   - every OTHER concrete ancestor must glob-match a vite-plus-owned provider
//     (`@vitest/browser*`), because un-anchored selectors such as
//     `@vitest/browser-playwright>@vitest/browser` still constrain the
//     provider's children under vite-plus.
// Any chain carrying a SPECIFIC unrelated ancestor (`some-parent>vite-plus`,
// `some-parent/**`, `some-parent/vite-*`, `some-app>@vitest/browser-playwright`)
// constrains a different subtree and does NOT touch the root vite-plus provider,
// so it is preserved. A chain of only `**` (`**`, `**/**`) is global and matches.
function parentChainReachesVitePlus(segments: Array<string>): boolean {
  const concrete = segments.filter((segment) => segment !== '**');
  let index = 0;
  if (concrete.length > 0 && ancestorSegmentMatches(concrete[0], VITE_PLUS_NAME)) {
    index = 1;
  }
  for (; index < concrete.length; index += 1) {
    const segment = concrete[index];
    if (!OWNED_PROVIDER_ANCESTOR_NAMES.some((name) => ancestorSegmentMatches(segment, name))) {
      return false;
    }
  }
  return true;
}

// Extract the ordered PARENT chain of an override/resolution key — the ancestor
// segments above the forced TARGET — or `null` when the key has no parent
// selector (a bare/versioned global pin). Each segment's own `@version`/range is
// stripped and scoped names (`@scope/name`) are kept whole; glob segments (`**`,
// `vite-*`) are preserved verbatim for `parentChainReachesVitePlus`.
//
// Mirrors `extractOverrideTargetName`'s grammar so target and parent stay
// consistent (see that function for the full delimiter rationale):
//   - pnpm `a>b>child`: every `>`-separated prefix is a parent level (`a`, `b`);
//     pnpm has no globs, so a chain of length > 1 always carries a specific
//     ancestor.
//   - yarn `from/descriptor`: the descriptor is the trailing 1 (unscoped) or 2
//     (scoped) segments; the remaining leading `/`-segments are the `from` chain,
//     with scoped ancestors (`@scope/name`) rejoined.
//   - bare/versioned names (`pkg`, `@scope/pkg`, `pkg@4`) have NO parent → `null`.
export function extractOverrideParentSegments(key: string): Array<string> | null {
  let rest = key.trim();
  // Peel every pnpm `>` parent level. pnpm splits at a `>` whose preceding char
  // is NOT space, `|`, or `@` (its DELIMITER_REGEX), so semver comparators like
  // `pkg@>=4` are not mistaken for a parent selector.
  const pnpmParents: Array<string> = [];
  for (let delim = rest.search(/[^ |@]>/); delim !== -1; delim = rest.search(/[^ |@]>/)) {
    pnpmParents.push(stripSegmentVersion(rest.slice(0, delim + 1).trim()));
    rest = rest.slice(delim + 2).trim();
  }
  if (pnpmParents.length > 0) {
    return pnpmParents;
  }
  // No pnpm parent — check for a yarn `from/descriptor` selector. `rest` is the
  // child (target) descriptor; only a `/` beyond a single scoped name leaves a
  // leading `from` (parent) chain.
  if (!rest.includes('/')) {
    return null;
  }
  const segments = rest.split('/');
  // The trailing descriptor occupies the last 2 segments when it is a scoped
  // name (second-to-last segment starts with `@`), else the last 1.
  const descriptorIsScoped = segments.at(-2)?.startsWith('@') ?? false;
  const descriptorSegmentCount = descriptorIsScoped ? 2 : 1;
  const rawParents = segments.slice(0, segments.length - descriptorSegmentCount);
  if (rawParents.length === 0) {
    // The whole key was a bare scoped name (`@scope/pkg`) — no parent selector.
    return null;
  }
  // Rejoin scoped ancestors (`@scope` + `name`) and strip each segment's version.
  const parents: Array<string> = [];
  for (let i = 0; i < rawParents.length; i += 1) {
    const segment = rawParents[i];
    if (segment.startsWith('@') && i + 1 < rawParents.length) {
      parents.push(stripSegmentVersion(`${segment}/${rawParents[i + 1]}`));
      i += 1;
    } else {
      parents.push(stripSegmentVersion(segment));
    }
  }
  return parents;
}

// True iff a provider override/resolution key (target ∈
// PROVIDER_OVERRIDE_DROP_NAMES) should be dropped because the pin would affect
// vite-plus's OWN direct provider dep. The pin reaches that dep iff its parent
// selector is:
//   1. ABSENT — bare/versioned global pin (`@vitest/browser-playwright`,
//      `@vitest/browser-playwright@4`).
//   2. a chain that glob-matches a path along the vite-plus provider subtree: a
//      pure glob (`**/...`, `*/...`), a name glob matching vite-plus
//      (`vite-*/...`), the literal `vite-plus` (`vite-plus>...`, `vite-plus/...`),
//      `**`-padded variants (`**/vite-plus/...`), or a chain whose remaining
//      ancestors are vite-plus-owned providers — un-anchored selectors such as
//      `@vitest/browser-preview>@vitest/browser` or nested npm
//      `{ "@vitest/browser-preview": { "@vitest/browser": … } }` still force
//      the provider's children under vite-plus. See
//      `parentChainReachesVitePlus`.
// A selector carrying a SPECIFIC unrelated ancestor anywhere in its chain
// (`some-app>@vitest/...`, `some-parent/@vitest/...`, `a>vite-plus>@vitest/...`,
// `some-parent/**/@vitest/...`, `some-parent/vite-*/@vitest/...`) or a mere
// wildcard RANGE on a specific parent (`parent@*/...`) only constrains that
// parent's subtree and is preserved. The parent chain comes from the KEY STRING
// for flat pnpm/yarn selectors; for npm/bun NESTED objects it is accumulated from
// the enclosing keys by `dropRemovePackageOverrideKeys` and passed in via
// `ancestorChain`, so a nested `{ a: { vite-plus: { provider } } }` is treated
// exactly like the flat `a>vite-plus>provider` (both preserved).
//
// ACCEPTED EDGE: reachability is judged from `vite-plus` only. A pnpm selector
// whose parent is the project's OWN (root/workspace) package name — which keeps
// an opt-in provider as a direct dep after migration, e.g.
// `my-app>@vitest/browser-webdriverio` or `my-app>@vitest/browser-playwright` —
// is therefore preserved even though it could re-pin that direct dep. Likewise a
// chain parented by an opt-in provider itself (`@vitest/browser-playwright>…`)
// constrains the USER's provider subtree, not vite-plus's, so it is preserved
// (the opt-in providers are excluded from OWNED_PROVIDER_ANCESTOR_NAMES).
// Dropping these would require threading importer names through this pass; per
// PR #1588 this is left as a known, visible (the pin stays in the manifest)
// limitation rather than risk over-deleting genuinely unrelated transitive
// selectors (the behavior the posted P2 review asked us to keep).
function providerKeyReachesVitePlus(key: string, ancestorChain: Array<string>): boolean {
  if (!isRemovePackageOverrideKey(key)) {
    return false;
  }
  const keyParents = extractOverrideParentSegments(key) ?? [];
  return parentChainReachesVitePlus([...ancestorChain, ...keyParents]);
}

// Flat-selector entry point (no enclosing object nesting): used by the
// pnpm-workspace YAML sweep, where each key carries its whole parent chain.
export function shouldDropProviderOverrideKey(key: string): boolean {
  return providerKeyReachesVitePlus(key, []);
}

// The ancestor segments a key contributes when the recursion descends into its
// object value: the key's own embedded selector parents followed by its target
// package name (version-stripped). For a plain npm/bun nested key (`a`) this is
// just `[a]`, so the accumulated chain mirrors a flat pnpm/yarn parent chain.
function childChainContribution(key: string): Array<string> {
  const parents = extractOverrideParentSegments(key) ?? [];
  return [...parents, extractOverrideTargetName(key)];
}

// Drop override keys whose target is a drop-listed provider AND whose pin would
// reach vite-plus's OWN direct provider dep — the edge `<root> → vite-plus →
// @vitest/provider`. Covers bare, versioned, global-glob and `vite-plus`-parent
// shapes that exact-key matching would miss. A pin scoped under a SPECIFIC
// non-vite-plus parent (pnpm `some-app>@vitest/...`, yarn `some-parent/@vitest/...`,
// or the npm/bun nested `{ "some-pkg": { "@vitest/...": "x" } }`) only constrains
// that parent's subtree and is PRESERVED.
//
// The decision is uniform across sinks: a provider pin is dropped iff its FULL
// ancestor chain reaches the root vite-plus edge (see `parentChainReachesVitePlus`).
// For flat pnpm/yarn selectors the whole chain lives in the KEY STRING; for npm/bun
// nested objects it is accumulated here from the enclosing object keys
// (`ancestorChain`) — so `{ "a": { "vite-plus": { provider } } }` is treated like
// the flat `a>vite-plus>provider` (both PRESERVED: vite-plus sits under `a`, not at
// the root). A long-form provider override (`{ "@vitest/browser-playwright": { ".":
// "x", "other": "y" } }`) has its own version pin (`.`) dropped while unrelated
// children (`other`) are kept. A parent we EMPTY by dropping its last pin is pruned
// so no meaningless `{}` is left; user-authored empties and untouched maps are kept.
// (pnpm/yarn override values are flat strings, so the recursion is inert for those
// sinks.) Returns whether any key/pin was removed.
export function dropRemovePackageOverrideKeys(
  overrides: JsonObject | undefined,
  ancestorChain: Array<string> = [],
): boolean {
  if (!overrides) {
    return false;
  }
  let removed = false;
  for (const key of Object.keys(overrides)) {
    const value = overrides[key];
    const child = isObjectValue(value) ? value : undefined;
    if (providerKeyReachesVitePlus(key, ancestorChain)) {
      if (child) {
        // Long-form provider override: drop the provider's own version pin (`.`)
        // but keep any unrelated child overrides scoped under it; still descend
        // (with the provider appended to the chain) for any deeper root pin.
        let changed = false;
        if ('.' in child) {
          delete child['.'];
          changed = true;
        }
        if (
          dropRemovePackageOverrideKeys(child, [...ancestorChain, ...childChainContribution(key)])
        ) {
          changed = true;
        }
        if (Object.keys(child).length === 0) {
          delete overrides[key];
          changed = true;
        }
        if (changed) {
          removed = true;
        }
      } else {
        delete overrides[key];
        removed = true;
      }
      continue;
    }
    if (child) {
      // Not a root-vite-plus provider pin here: descend with the chain extended by
      // this key so a deeper pin sees its full ancestor path; prune the parent only
      // if the descent emptied it.
      if (
        dropRemovePackageOverrideKeys(child, [...ancestorChain, ...childChainContribution(key)])
      ) {
        removed = true;
        if (Object.keys(child).length === 0) {
          delete overrides[key];
        }
      }
    }
  }
  return removed;
}

// The managed override/catalog packages vite-plus writes and the detector
// requires. `vite` is ALWAYS managed (aliased to vite-plus-core). `vitest` is
// managed ONLY when the project uses vitest DIRECTLY — vite-plus consumes
// upstream vitest itself, so a non-vitest project gets it transitively through
// vite-plus and must NOT carry a managed `vitest` pin (which would drift on a
// future `vp update vite-plus`). When `usesVitest` is false the common-case
// removal logic ACTIVELY strips any lingering `vitest` entry.
export function managedOverridePackages(
  usesVitest: boolean,
  usesWebdriverioProvider = false,
): Record<string, string> {
  // Drop only `vitest`; every other managed key (e.g. `vite`, and in
  // force-override/CI mode the `@voidzero-dev/vite-plus-core` file: alias) stays.
  const managed = usesVitest
    ? VITE_PLUS_OVERRIDE_PACKAGES
    : Object.fromEntries(
        Object.entries(VITE_PLUS_OVERRIDE_PACKAGES).filter(([key]) => key !== 'vitest'),
      );
  // The community provider uses a range for @vitest/browser. An old lockfile
  // can retain a different browser version than the bundled runner. Align the
  // official browser package without synchronizing the community provider.
  return usesWebdriverioProvider && VITEST_IS_MANAGED_OVERRIDE
    ? { ...managed, '@vitest/browser': VITEST_VERSION }
    : managed;
}

function removePackageJsonVitestPin(overrides: JsonObject): boolean {
  const vitest = overrides.vitest;
  if (!isPlainRecord(vitest)) {
    return removeManagedVitestEntry(overrides);
  }
  if (!VITEST_IS_MANAGED_OVERRIDE || typeof vitest['.'] !== 'string') {
    return false;
  }
  const children = { ...vitest };
  delete children['.'];
  if (Object.keys(children).length > 0) {
    overrides.vitest = children;
  } else {
    delete overrides.vitest;
  }
  return true;
}

// In npm and Bun's object form, "." overrides the package itself. All other keys
// constrain its children and must survive a change to the package's own pin.
export function ensurePackageJsonOverrides(
  overrides: JsonObject | undefined,
  managed: Record<string, string>,
  selectSpec?: (name: string, current: string | undefined, target: string) => string,
) {
  const next = { ...overrides };
  let changed = !('vitest' in managed) && removePackageJsonVitestPin(next);

  for (const [name, target] of Object.entries(managed)) {
    const entry = next[name];
    const nested = isPlainRecord(entry);
    const current = nested ? entry['.'] : entry;
    const spec =
      selectSpec?.(name, typeof current === 'string' ? current : undefined, target) ?? target;
    if (current !== spec) {
      next[name] = nested ? { ...entry, '.': spec } : spec;
      changed = true;
    }
  }
  return { overrides: next, changed };
}

// True iff a dependency field lists a vitest ecosystem package — any name that
// contains `vitest` other than bare `vitest` itself (e.g. `@vitest/coverage-v8`,
// `@vitest/browser-playwright`, `vitest-browser-svelte`). A bare `vitest`
// dependency alone is deliberately NOT a signal — a prior migration may have
// injected it transitively-redundantly, so it must not keep the project pinned
// to a managed `vitest`. This mirrors the `isVitestAdjacent` signal used later
// when deciding to inject a direct `vitest`, so the two stay consistent.
function projectListsVitestEcosystemDep(pkg: {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}): boolean {
  // Peer declarations do not install the package in this project; its consumer
  // is responsible for satisfying that package's peers.
  const dependencyGroups = [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies];
  return dependencyGroups.some((deps) =>
    deps
      ? Object.keys(deps).some(
          (name) =>
            name !== 'vitest' &&
            name.includes('vitest') &&
            // Excluded official packages either have no vitest peer or (for the
            // ESLint plugin) only an optional `vitest: *` peer. Neither needs a
            // direct install or workspace-wide override.
            !VITEST_DIRECT_USAGE_EXCLUDED.has(name),
        )
      : false,
  );
}

// Bundled or migration-replaced dev tools that never declare a required
// `vitest` peer. Tool migrations (for example `tsdown-migrate --no-install`)
// can add them to `devDependencies` before `node_modules` is updated, and
// migration strips them from `devDependencies` unless they are also runtime
// dependencies. Skipping their metadata lookup when dev-only avoids falsely
// triggering the unknown-metadata fallback.
const MIGRATED_NON_VITEST_DEV_TOOLS: ReadonlySet<string> = new Set([
  ...REMOVE_PACKAGES.filter((name) => !name.includes('vitest')),
  'tsup',
  'tsx',
  'oxnode',
]);

// Detect installed dependencies whose package metadata declares a required
// Vitest peer. Package names are not authoritative: integrations such as
// `vite-plugin-gherkin` require Vitest without containing "vitest" in their
// own name. Optional peers do not require package-local provisioning.
export function projectListsRequiredVitestPeer(
  projectPath: string,
  pkg: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  },
): boolean {
  const installGroups = [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies];
  const hasExistingVitest = installGroups.some(
    (dependencies) => dependencies?.vitest !== undefined,
  );
  const dependencyNames = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);
  dependencyNames.delete('vitest');
  dependencyNames.delete('vite');
  dependencyNames.delete(VITE_PLUS_NAME);
  for (const name of VITEST_DIRECT_USAGE_EXCLUDED) {
    dependencyNames.delete(name);
  }
  for (const name of MIGRATED_NON_VITEST_DEV_TOOLS) {
    if (pkg.dependencies?.[name] === undefined && pkg.optionalDependencies?.[name] === undefined) {
      dependencyNames.delete(name);
    }
  }
  let metadataUnavailable = false;

  for (const name of dependencyNames) {
    const metadata = detectPackageMetadata(projectPath, name);
    if (!metadata) {
      metadataUnavailable = true;
      continue;
    }
    try {
      const installedPkg = readJsonFile(path.join(metadata.path, 'package.json')) as {
        peerDependencies?: Record<string, string>;
        peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      };
      if (
        typeof installedPkg.peerDependencies?.vitest === 'string' &&
        installedPkg.peerDependenciesMeta?.vitest?.optional !== true
      ) {
        return true;
      }
    } catch {
      metadataUnavailable = true;
    }
  }
  // Clean checkouts and PnP projects may lack node_modules. If the user
  // already carries a direct Vitest while any dependency's peer contract is
  // unknown, preserve it rather than risk removing the provider for an
  // arbitrary integration such as vite-plugin-gherkin. A later migration with
  // complete metadata can safely remove a genuinely redundant pin.
  return metadataUnavailable && hasExistingVitest;
}

// True iff the project uses vitest DIRECTLY — via its own runtime dependency, a
// dependency that is expected to have a required vitest peer (see
// `projectListsVitestEcosystemDep`), an
// upstream `vitest` module specifier, a package-level @nuxt/test-utils
// compatibility boundary, or vitest browser mode. Drives
// whether the migration keeps `vitest` managed or removes it entirely; the
// browser-mode arm keeps it aligned with the direct-`vitest` injection below so
// an injected `catalog:` spec never dangles against a vitest-less catalog.
export function projectUsesVitestDirectly(
  projectPath: string,
  pkg: {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  },
  // Lazily computed when omitted, after the cheap ecosystem-dep check below
  // short-circuits. Avoids the dependency scan when the project already lists
  // a vitest-ecosystem dep.
  requiredVitestPeer?: boolean,
  preserveNuxtVitestImports = true,
  // The scan that the source checks below share with the other readers of the
  // same phase.
  sourceScans?: PackageSourceScanCache,
): boolean {
  return (
    pkg.dependencies?.vitest !== undefined ||
    projectListsVitestEcosystemDep(pkg) ||
    (requiredVitestPeer ?? projectListsRequiredVitestPeer(projectPath, pkg)) ||
    // Browser packages declared only as peers still become direct installs:
    // rewritePackageJson/reconcileVitePlusBootstrapPackage promote opt-in
    // providers into devDependencies and treat the bundled browser packages as
    // browser-mode intent. Account for that promotion before shared
    // catalog/override ownership is decided, otherwise the promoted provider's
    // exact Vitest peer is left unsatisfied under strict pnpm/Yarn layouts.
    VITEST_BROWSER_DEP_NAMES.some((name) => pkg.peerDependencies?.[name] !== undefined) ||
    sourceTreeReferencesRetainedVitestModule(projectPath, sourceScans) ||
    (preserveNuxtVitestImports && hasNuxtTestUtilsDependency(pkg)) ||
    usesVitestBrowserMode(projectPath, sourceScans)
  );
}

// Remove a managed `vitest` key from a flat string-valued record (dependency
// field, npm/bun overrides, yarn resolutions, pnpm.overrides, a catalog object).
// Only a STRING value is removed: a managed pin, `catalog:` reference, or wrapper
// alias is always a string, whereas a nested object value (npm/bun `overrides`)
// is a user override scoped under `vitest` and must be left intact. Returns true
// iff an entry was removed.
//
// `keyStyle` selects which spellings count as managed. Only a pnpm override sink
// spells the managed key `vitest@*` (see `pnpmOverrideKey`), and such a sink can
// hold either spelling. A project migrated before the #2309 fix holds the bare
// key. A project migrated after it holds the ranged key. Every other sink stays
// `bare`. npm also accepts a range in an override key, so a user-authored
// `"vitest@*"` in npm `overrides` belongs to the user. Do not delete it.
export function removeManagedVitestEntry(
  record: JsonObject | undefined,
  keyStyle: ManagedOverrideKeyStyle = 'bare',
): boolean {
  if (!VITEST_IS_MANAGED_OVERRIDE || !record) {
    return false;
  }
  let removed = false;
  for (const key of managedVitestOverrideKeys(keyStyle)) {
    if (typeof record[key] === 'string') {
      delete record[key];
      removed = true;
    }
  }
  return removed;
}

// Remove a managed `vitest` scalar key from a YAMLMap (pnpm-workspace.yaml
// `overrides`, `catalog`, and each named `catalogs` entry). Only the `overrides`
// map uses the range-qualified spelling. `catalog`, `catalogs`, and
// `allowedVersions` key on plain package names, so they stay `bare`.
export function removeYamlMapVitestEntry(
  map: unknown,
  keyStyle: ManagedOverrideKeyStyle = 'bare',
): void {
  if (!VITEST_IS_MANAGED_OVERRIDE || !isMap(map)) {
    return;
  }
  for (const key of managedVitestOverrideKeys(keyStyle)) {
    map.delete(key);
  }
}

// The managed spellings of the `vitest` override key: `vitest` everywhere, plus
// `vitest@*` in a pnpm override sink (see `pnpmOverrideKey`). Exact key
// equality keeps selector-scoped keys such as `some-app>vitest` out, and, in
// bare sinks, a user-authored ranged key too.
function managedVitestOverrideKeys(keyStyle: ManagedOverrideKeyStyle): Array<string> {
  return keyStyle === 'pnpm-ranged' ? ['vitest', pnpmOverrideKey('vitest')] : ['vitest'];
}

/** The pnpm peerDependencyRules keys for one migration step. */
export interface PnpmPeerDependencyRuleKeys {
  /** Keys that migration writes to `allowAny` and `allowedVersions` as `'*'`. */
  managed: Array<string>;
  /** Keys that migration removes. */
  stale: Array<string>;
}

// The pnpm peerDependencyRules keys vite-plus manages and removes. The managed
// keys are the managed override keys except `vitest`, and except `vite` once
// its core alias satisfies `vite` peer ranges on this pnpm version (see
// `vitePeerDependencyRuleRequired`). The stale keys are:
// - `vitest`, a lingering rule from the `@voidzero-dev/vite-plus-test` wrapper.
//   The managed `vitest` is the real package at the bundled version. Where the
//   `vitest@*` override exists, pnpm also applies it to `vitest` peer ranges, so
//   the rule has no effect. Elsewhere it only hides real incompatibilities.
// - `vite`, when the rule is not required. Then it only hides real
//   incompatibilities.
// Migration cannot tell whether an earlier migration or the user wrote a stale
// entry. Both rules existed only to accept a wrapper or alias version, so both
// go.
export function pnpmPeerDependencyRuleKeys(
  pnpmVersion: string | undefined,
): PnpmPeerDependencyRuleKeys {
  const viteRuleRequired = vitePeerDependencyRuleRequired(
    VITE_PLUS_OVERRIDE_PACKAGES.vite,
    pnpmVersion,
  );
  const managed = Object.keys(VITE_PLUS_OVERRIDE_PACKAGES).filter(
    (key) => key !== 'vitest' && (viteRuleRequired || key !== 'vite'),
  );
  const stale: Array<string> = [];
  if (VITEST_IS_MANAGED_OVERRIDE) {
    stale.push('vitest');
  }
  if (!viteRuleRequired) {
    stale.push('vite');
  }
  return { managed, stale };
}

// Whether migration wrote this `allowedVersions` value for a stale key. It only
// ever wrote `'*'`, so another range is the user's own constraint and stays.
export function isManagedAllowedVersion(value: unknown): boolean {
  return value === '*';
}

// Whether pnpm peerDependencyRules hold a stale `allowAny` or `allowedVersions`
// entry for one of `staleKeys`. Works on both the package.json
// `pnpm.peerDependencyRules` JSON shape and the same shape read back from
// pnpm-workspace.yaml.
export function peerDependencyRulesHaveStaleEntry(
  rules: { allowAny?: unknown; allowedVersions?: unknown } | null | undefined,
  staleKeys: ReadonlyArray<string>,
): boolean {
  return (
    (Array.isArray(rules?.allowAny) &&
      rules.allowAny.some((key: unknown) => typeof key === 'string' && staleKeys.includes(key))) ||
    (isPlainRecord(rules?.allowedVersions) &&
      Object.entries(rules.allowedVersions).some(
        ([key, value]) => staleKeys.includes(key) && isManagedAllowedVersion(value),
      ))
  );
}

// Re-derive the managed pnpm peerDependencyRules on top of the package.json
// `pnpm.peerDependencyRules` shape. Returns the new rules, or `undefined` when
// no rule remains so the caller can drop the field. Does not mutate `rules`.
export function mergeManagedPnpmPeerDependencyRules(
  rules: PnpmPeerDependencyRules | undefined,
  { managed, stale }: PnpmPeerDependencyRuleKeys,
): PnpmPeerDependencyRules | undefined {
  const allowAny = [
    ...new Set([
      ...(Array.isArray(rules?.allowAny) ? rules.allowAny : []).filter(
        (key) => !stale.includes(key),
      ),
      ...managed,
    ]),
  ];
  const allowedVersions = {
    ...Object.fromEntries(
      Object.entries(rules?.allowedVersions ?? {}).filter(
        ([key, value]) => !(stale.includes(key) && isManagedAllowedVersion(value)),
      ),
    ),
    ...Object.fromEntries(managed.map((key) => [key, '*'])),
  };
  const next: PnpmPeerDependencyRules = { ...rules, allowAny, allowedVersions };
  if (allowAny.length === 0) {
    delete next.allowAny;
  }
  if (Object.keys(allowedVersions).length === 0) {
    delete next.allowedVersions;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

// Legacy wrapper package names that may appear as the target of override
// aliases left over from earlier vite-plus migrations. `@voidzero-dev/vite-plus-test`
// was deleted; any catalog/override entry still pointing at it is stale.
const LEGACY_WRAPPER_PACKAGE_NAMES = ['@voidzero-dev/vite-plus-test'] as const;

export function isLegacyWrapperSpec(value: unknown): boolean {
  // A wrapper spec is always a flat string range; npm/bun `overrides` may hold
  // nested object values, which can never themselves be a wrapper alias (the
  // recursion in `pruneLegacyWrapperAliases` descends into those).
  if (typeof value !== 'string' || !value) {
    return false;
  }
  for (const name of LEGACY_WRAPPER_PACKAGE_NAMES) {
    if (value === `npm:${name}` || value.startsWith(`npm:${name}@`)) {
      return true;
    }
  }
  return false;
}

/**
 * Rewrite or remove keys whose value points at a deleted vite-plus wrapper.
 * When a fallback exists for the key (e.g. `vitest`), the value is replaced
 * so existing `catalog:` references continue to resolve. Otherwise the key
 * is dropped entirely. Returns true iff any entry was changed.
 *
 * npm/bun `overrides` may nest an object of scoped overrides under a parent
 * key (e.g. `{ "some-parent": { "vitest": "npm:@voidzero-dev/vite-plus-test@latest" } }`),
 * so object values are recursed into; a parent emptied by pruning is dropped so
 * no `{}` is left behind. Flat maps (pnpm `overrides`, yarn `resolutions`,
 * catalogs) hold only string values, where the recursion is inert.
 */
export function pruneLegacyWrapperAliases(record: JsonObject | undefined): boolean {
  if (!record) {
    return false;
  }
  let mutated = false;
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (isObjectValue(value)) {
      if (pruneLegacyWrapperAliases(value)) {
        mutated = true;
        if (Object.keys(value).length === 0) {
          delete record[key];
        }
      }
      continue;
    }
    if (isLegacyWrapperSpec(value)) {
      const fallback = lookupSetting(LEGACY_WRAPPER_FALLBACK_VERSIONS, key);
      if (fallback !== undefined) {
        record[key] = fallback;
      } else {
        delete record[key];
      }
      mutated = true;
    }
  }
  return mutated;
}

export function getAlignedVitestEcosystemDependencySpec(
  current: string,
  dependencyName: string,
  dependencyField: PackageJsonDependencyField,
  packageManager: PackageManager,
  supportCatalog: boolean,
  catalogDependencyResolver?: CatalogDependencyResolver,
): string {
  // #2005: prefer a `catalog:` reference for an aligned @vitest/* whenever the
  // package manager supports catalogs — mirroring how `vitest` itself is
  // catalog-ized — so the toolchain and its ecosystem share one catalog source
  // of truth. rewriteCatalog adds the matching catalog entry (keyed on the
  // catalog owning `vitest`), keeping the two writers consistent and idempotent.
  return getCatalogDependencySpec(current, VITEST_VERSION, supportCatalog, {
    dependencyField,
    dependencyName,
    packageManager,
    catalogDependencyResolver,
    preferredCatalogSpec: catalogDependencyResolver?.preferredCatalogSpec,
  });
}

// Align every declared official `@vitest/*` package with the bundled Vitest.
// Prefer an existing default or named catalog entry when the package manager
// supports catalogs; otherwise use the concrete bundled version. Returns true
// if any package.json spec changed. Catalog values are reconciled separately by
// the package-manager config writers above.
export function alignVitestEcosystemPackages(
  pkg: BootstrapPackageJson,
  packageManager: PackageManager,
  supportCatalog: boolean,
  catalogDependencyResolver?: CatalogDependencyResolver,
): boolean {
  if (!VITEST_IS_MANAGED_OVERRIDE) {
    return false;
  }
  const dependencyGroups: Array<{
    dependencyField: PackageJsonDependencyField;
    dependencies: Record<string, string> | undefined;
  }> = [
    { dependencyField: 'devDependencies', dependencies: pkg.devDependencies },
    { dependencyField: 'dependencies', dependencies: pkg.dependencies },
    { dependencyField: 'optionalDependencies', dependencies: pkg.optionalDependencies },
  ];
  let changed = false;
  for (const { dependencyField, dependencies } of dependencyGroups) {
    if (!dependencies) {
      continue;
    }
    for (const name of Object.keys(dependencies)) {
      if (!isAlignableVitestEcosystemPackage(name)) {
        continue;
      }
      const aligned = getAlignedVitestEcosystemDependencySpec(
        dependencies[name],
        name,
        dependencyField,
        packageManager,
        supportCatalog,
        catalogDependencyResolver,
      );
      if (dependencies[name] !== aligned) {
        dependencies[name] = aligned;
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * Official opt-in providers remain project dependencies. Align their versions with bundled
 * Vitest and ensure the framework peer that each shim requires. Community providers are not
 * included. Returns whether the package uses a provider.
 */
export function reconcileOptInBrowserProviders(
  pkg: DependencyBag,
  providerSourceModes: Partial<Record<string, boolean>> | undefined,
  {
    packageManager,
    supportCatalog,
    catalogDependencyResolver,
    catalogAdditions,
  }: {
    packageManager: PackageManager;
    supportCatalog: boolean;
    catalogDependencyResolver?: CatalogDependencyResolver;
    catalogAdditions: ReadonlySet<string>;
  },
): boolean {
  let usesAnyProvider = false;
  for (const provider of OPT_IN_BROWSER_PROVIDERS) {
    // The provider must be INSTALLED (in deps/devDeps/optionalDeps, not merely a
    // peer) for the rewritten `vite-plus/test/browser-<provider>` import to
    // resolve. Normalize an existing install-group declaration to the bundled
    // vitest version in place; otherwise — a source-only or peer-only user —
    // inject it into devDeps.
    const field = (['devDependencies', 'dependencies', 'optionalDependencies'] as const).find(
      (name) => pkg[name]?.[provider] !== undefined,
    );
    if (
      !field &&
      !providerSourceModes?.[provider] &&
      pkg.peerDependencies?.[provider] === undefined
    ) {
      continue;
    }
    usesAnyProvider = true;
    const dependencies = field && pkg[field];
    if (dependencies) {
      if (VITEST_IS_MANAGED_OVERRIDE) {
        // When the workspace catalog is gaining this provider (another package
        // uses it source-only), reference the catalog entry — excluding standalone
        // bun, which has no catalog — instead of pinning a concrete version that
        // would leave the entry unused. Otherwise align it normally. See #2005.
        dependencies[provider] = getAlignedVitestEcosystemDependencySpec(
          dependencies[provider],
          provider,
          field,
          packageManager,
          catalogAdditions.has(provider)
            ? supportCatalog && packageManager !== PackageManager.bun
            : supportCatalog,
          catalogDependencyResolver,
        );
      }
    } else {
      pkg.devDependencies ??= {};
      pkg.devDependencies[provider] = getCatalogDependencySpec(
        undefined,
        VITEST_VERSION,
        supportCatalog && packageManager !== PackageManager.bun,
        { preferredCatalogSpec: catalogDependencyResolver?.preferredCatalogSpec },
      );
    }
    const peer = BROWSER_PROVIDER_PEER_DEPS[provider];
    if (!hasProviderPeerDependency(pkg, peer)) {
      pkg.devDependencies ??= {};
      pkg.devDependencies[peer] = resolveProviderPeerSpec(
        peer,
        supportCatalog,
        catalogDependencyResolver,
      );
    }
  }
  return usesAnyProvider;
}

export function vitestEcosystemCatalogReferencesPending(
  pkg: BootstrapPackageJson,
  catalogDependencyResolver?: CatalogDependencyResolver,
): boolean {
  if (!VITEST_IS_MANAGED_OVERRIDE || !catalogDependencyResolver) {
    return false;
  }
  for (const dependencies of [pkg.devDependencies, pkg.dependencies, pkg.optionalDependencies]) {
    if (!dependencies) {
      continue;
    }
    for (const [name, spec] of Object.entries(dependencies)) {
      if (
        isAlignableVitestEcosystemPackage(name) &&
        spec.startsWith('catalog:') &&
        catalogDependencyResolver(spec, name) !== VITEST_VERSION
      ) {
        return true;
      }
    }
  }
  return false;
}

export function collectVitestEcosystemInstallDependencyNames(
  rootDir: string,
  packages?: Array<WorkspacePackage>,
): Set<string> {
  const names = new Set<string>();
  for (const packagePath of bootstrapProjectPaths(rootDir, packages)) {
    const packageJsonPath = path.join(packagePath, 'package.json');
    if (!fs.existsSync(packageJsonPath)) {
      continue;
    }
    const pkg = readJsonFile(packageJsonPath) as BootstrapPackageJson;
    for (const dependencies of [pkg.devDependencies, pkg.dependencies, pkg.optionalDependencies]) {
      for (const name of Object.keys(dependencies ?? {})) {
        if (isAlignableVitestEcosystemPackage(name)) {
          names.add(name);
        }
      }
    }
  }
  return names;
}

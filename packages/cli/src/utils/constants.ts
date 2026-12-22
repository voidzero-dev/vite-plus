import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import corePkg from '../../../core/package.json' with { type: 'json' };
import cliPkg from '../../package.json' with { type: 'json' };
import { parseJsonValue, isStringRecord } from './json-value.ts';

export const VITE_PLUS_NAME = 'vite-plus';
export const VITE_PLUS_VERSION = process.env.VP_VERSION || cliPkg.version;
export const VITE_PLUS_CORE_NAME = '@voidzero-dev/vite-plus-core';
// Projects and the CLI alias `vite` to the core: `vite: npm:@voidzero-dev/vite-plus-core@<version>`.
export const VITE_PLUS_CORE_ALIAS_PREFIX = `npm:${VITE_PLUS_CORE_NAME}@`;

/** Returns the version of a core alias spec, or `undefined` for any other spec. */
export function coreAliasVersion(spec: string | undefined): string | undefined {
  return spec?.startsWith(VITE_PLUS_CORE_ALIAS_PREFIX)
    ? spec.slice(VITE_PLUS_CORE_ALIAS_PREFIX.length)
    : undefined;
}

// The core version encodes the bundled Vite version (rfcs/core-version-alignment.md),
// so it differs from the vite-plus version. Release, preview, and local CI builds
// set the core manifest version before the build, so this is the packed version.
export const VITE_PLUS_CORE_VERSION = corePkg.version;

// Mirrors Vite's DEFAULT_CONFIG_FILES order so readers and writers target the same file.
export const VITE_CONFIG_FILES = [
  'vite.config.js',
  'vite.config.mjs',
  'vite.config.ts',
  'vite.config.cjs',
  'vite.config.mts',
  'vite.config.cts',
] as const;

export const VITEST_CONFIG_FILES = [
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.cts',
  'vitest.config.js',
  'vitest.config.mjs',
  'vitest.config.cjs',
] as const;

export const VITEST_VERSION = '5.1.2';

// `vp migrate` sets this variable for its installs and applies the agent choice
// itself. A `vp config` call from a project lifecycle script then does nothing:
// it cannot undo `--no-agent` or a plain upgrade, and it cannot fail on a stale
// Vitest alias that migration fixes before its last install. Migration also
// sets `HUSKY=0`, which keeps both Husky and `vp config` from installing hooks.
export const SKIP_LIFECYCLE_CONFIG_ENV = 'VP_SKIP_LIFECYCLE_CONFIG';

// The TypeScript release that `vp migrate` installs for native declaration emit.
// The dependency upgrade keeps it at the stable release that the bundled
// rolldown-plugin-dts accepts, or else at the newest accepted rc or beta release.
export const NATIVE_DTS_TYPESCRIPT_VERSION = '7.1.2';

// Exact action release used by generated workflows and the @v1 migration.
// The Renovate custom manager keeps this value current.
export const SETUP_VP_VERSION = 'v1.23.1';

export const TSDOWN_MIGRATION_SKILL_URL =
  'https://github.com/rolldown/tsdown/blob/main/skills/tsdown-migrate/SKILL.md';

function parseOverridePackages(text: string): Record<string, string> {
  const value = parseJsonValue(text);
  if (!isStringRecord(value)) {
    throw new TypeError('VP_OVERRIDE_PACKAGES must map package names to version strings');
  }
  return value;
}

export const VITE_PLUS_OVERRIDE_PACKAGES: Record<string, string> = process.env.VP_OVERRIDE_PACKAGES
  ? parseOverridePackages(process.env.VP_OVERRIDE_PACKAGES)
  : {
      vite: `${VITE_PLUS_CORE_ALIAS_PREFIX}${VITE_PLUS_CORE_VERSION}`,
      // The runner inlines its assertion and runner state. Its remaining
      // official dependencies use exact versions; community providers and
      // Istanbul internals have their own version ranges.
      // Coverage providers (`@vitest/coverage-v8` / `-istanbul`) are vitest PEER
      // deps the project installs and versions itself — vite-plus never adds,
      // pins, or overrides them. The runtime guard in `define-config.ts` only
      // fail-fasts when an installed provider's version skews from the bundled
      // vitest (Vitest would otherwise silently run mixed versions).
      vitest: VITEST_VERSION,
    };

/**
 * Package-name patterns the migrator exempts from a package manager's
 * "minimum release age" gate (pnpm `minimumReleaseAgeExclude` / Yarn
 * `npmPreapprovedPackages`).
 *
 * Vite+ pins `vitest` to an exact, sometimes freshly published version, and the
 * in-tree `@vitest/*` siblings install transitively at that same version, so an
 * age gate would otherwise quarantine the Vite+-managed family and break
 * `vp install`. The `@vitest/*` glob also covers the optional `@vitest/browser-*`
 * peers the migrator pins for browser projects. This does NOT pin or manage any
 * package — it only lets the chosen versions through the user's gate, including
 * the `@vitest/coverage-*` version the coverage guard asks the user to align to
 * the bundled vitest.
 */
export const VITEST_AGE_GATE_EXEMPT_PACKAGES = ['vitest', '@vitest/*'] as const;

/**
 * When VP_FORCE_MIGRATE is set, force full dependency rewriting
 * even for projects already using vite-plus. Used by ecosystem CI to
 * override dependencies with locally built tgz packages.
 */
export function isForceOverrideMode(): boolean {
  return process.env.VP_FORCE_MIGRATE === '1';
}

const require = createRequire(import.meta.url);

// Oxc loads config through the Vite+ API. Always use the CLI's own dependencies.
export function resolveOxcBin(tool: 'oxlint' | 'oxfmt'): string {
  const manifest = require.resolve(`${tool}/package.json`);
  return join(dirname(manifest), 'bin', tool);
}

/**
 * Prefer the CLI's dependency and allow a project fallback. In particular,
 * `vp test` should run the same Vitest instance as the `vite-plus/test` shims
 * so that the runner and the imported `vi` and `expect` share internal state.
 */
export function resolveBundled(path: string): string {
  return require.resolve(path, {
    paths: [import.meta.dirname, process.cwd()],
  });
}

export const BASEURL_TSCONFIG_WARNING =
  'Skipped typeAware/typeCheck: a tsconfig file contains baseUrl which is not yet supported by the oxlint type checker.\n' +
  '  Run `vp dlx @andrewbranch/ts5to6 --fixBaseUrl <tsconfig path>` to remove baseUrl from your tsconfig.';

export const BASEURL_TSCONFIG_FIX_PACKAGE = '@andrewbranch/ts5to6';
export const BASEURL_TSCONFIG_FIX_FLAG = '--fixBaseUrl';
export const BASEURL_TSCONFIG_FIX_DEFAULT_TARGET = '.';

export function createBaseUrlTsconfigFixArgs(target = BASEURL_TSCONFIG_FIX_DEFAULT_TARGET) {
  return [BASEURL_TSCONFIG_FIX_FLAG, target] as const;
}

export const DEFAULT_ENVS = {
  // Provide Node.js runtime information for oxfmt's telemetry/compatibility
  JS_RUNTIME_VERSION: process.versions.node,
  JS_RUNTIME_NAME: process.release.name,
  // Indicate that vite-plus is the package manager
  NODE_PACKAGE_MANAGER: 'vite-plus',
} as const;

// Env var set while `vite.config.ts` is loaded only to read a config block, not
// to run the Vite pipeline. `lazyPlugins` skips the user's plugin factory while
// it is `'1'`. Single source of truth shared by `withConfigMetadataResolution`
// (in-process) and the oxlint/oxfmt resolvers (which load the config in
// a subprocess).
export const CONFIG_METADATA_ENV = 'VP_RESOLVING_CONFIG_METADATA';

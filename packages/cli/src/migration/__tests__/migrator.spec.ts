import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { build as buildPack } from '#tsdown';
import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import type { OxlintConfig } from 'oxlint';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseAllDocuments, parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { readLiteralConfig, rewriteScripts } from '../../../binding/index.js';
import { hookScript } from '../../config/hooks.ts';
import { loadUserConfig } from '../../load-user-config.ts';
import type { WorkspaceInfo } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import {
  SETUP_VP_VERSION,
  VITE_PLUS_OVERRIDE_PACKAGES,
  VITEST_VERSION,
} from '../../utils/constants.ts';
import type { JsonObject } from '../../utils/json.ts';
import { editJsonFile, readJsonFile as readJson } from '../../utils/json.ts';
import type { RetainedImportDependencies } from '../migrator/shared.ts';
import { DISABLED_IMPORT_RULE_CONFIG } from '../migrator/shared.ts';
import type { MigrationReport } from '../report.ts';
import { applyMigrationExitCode, createMigrationReport } from '../report.ts';
import { fixtureObject, fixtureString } from './fixture-json.ts';

// Mock VITE_PLUS_VERSION to a stable value for snapshot tests.
// When tests run via `vp test`, the env var is injected with the actual version,
// which would cause snapshot mismatches.
vi.mock(import('../../utils/constants.ts'), async (importOriginal) => {
  const mod = await importOriginal();
  return {
    ...mod,
    VITE_PLUS_VERSION: 'latest',
    VITE_PLUS_OVERRIDE_PACKAGES: {
      ...mod.VITE_PLUS_OVERRIDE_PACKAGES,
      vite: 'npm:@voidzero-dev/vite-plus-core@latest',
    },
  };
});

const {
  ensurePnpmVitestVitePeer,
  rewritePackageJson,
  createCatalogDependencyResolver,
  rewriteStandaloneProject,
  rewriteMonorepo,
  rewriteMonorepoProject,
  detectPendingCoreMigration,
  getScriptRulesYaml,
  readPrepareRulesYaml,
  readRulesYaml,
  wouldPreMigrationInstallPruneRunningCli,
  hasStandaloneOxcConfigs,
  finalizeExistingVitePlusFullConfigs,
  projectListsRequiredVitestPeer,
  detectVitePlusBootstrapPending,
  UNKNOWN_PACKAGE_MANAGER_VERSION,
  addVitePlusForYarnScripts,
  ensureVitePlusBootstrap,
  createPackageSourceScanCache,
  collectProjectDependencyNames,
  collectProviderSourceModes,
  collectRetainedImportDependencies,
  sourceTreeReferencesRetainedVitestModule,
  usesVitestBrowserMode,
  usesWebdriverioProvider,
  finalizeCoreMigrationForExistingVitePlus,
  detectNodeVersionManagerFile,
  migrateNodeVersionManagerFile,
  migrateSetupVpVersion,
  detectFramework,
  hasFrameworkShim,
  addFrameworkShim,
  injectCreateDefaultTemplate,
  injectFmtDefaults,
  injectLintTypeCheckDefaults,
  ignoreTanStackRouteTrees,
  ensureSvelteRuneGlobals,
  mergeViteConfigFiles,
  mergeTsdownConfigFile,
  oxlintMigrationMarker,
  resolveOxlintConfigExtends,
  migrateEslintToOxlint,
  rewriteEslintPackageJson,
  collectInstalledPackageCounts,
  reportRemovedExtends,
  restoreJsPlugins,
  sanitizeMigratedOxlintConfig,
  detectIncompatibleEslintIntegration,
  checkElectronViteVersion,
  hasExistingViteHooksPolicy,
  isViteHooksSetupComplete,
  installGitHooks,
  mergeStagedConfigToViteConfig,
  preflightGitHooksSetup,
  shouldSkipStagedMigrationForHooks,
  detectLegacyGitHooksMigrationCandidate,
  detectYarnPnpMode,
  configureYarnNodeModulesMode,
  pnpmSupportsWorkspaceSettings,
  pnpmOverrideKey,
  setPackageManager,
} = await import('../migrator.ts');

// pnpm's managed override keys are range-qualified so they never rewrite an
// importer's `catalog:` spec (issue #2309). npm/bun `overrides` and yarn
// `resolutions` keep bare package-name keys.
const PNPM_VITE_OVERRIDE_KEY = pnpmOverrideKey('vite');
const PNPM_VITEST_OVERRIDE_KEY = pnpmOverrideKey('vitest');

const PROJECT_REWRITE_OPTIONS = { skipStagedMigration: true, silent: true };

const { collectMigrationSetupPlan } = await import('../setup-plan.ts');

describe('pnpm workspace settings support', () => {
  it.each([
    ['10.5.0', false],
    ['10.6.1', false],
    ['10.6.2', true],
    ['10.33.0', true],
    ['11.0.0', true],
    ['latest', true],
  ])('detects support for pnpm %s', (version, expected) => {
    expect(pnpmSupportsWorkspaceSettings(version)).toBe(expected);
  });
});

describe('Yarn PnP migration preflight', () => {
  let tmpDir: string;
  const savedEnv: Record<string, string | undefined> = {};
  const isolatedEnv = ['HOME', 'USERPROFILE', 'YARN_NODE_LINKER'] as const;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-yarn-pnp-'));
    for (const key of isolatedEnv) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    const cleanHome = path.join(tmpDir, '.home');
    fs.mkdirSync(cleanHome);
    process.env.HOME = cleanHome;
    process.env.USERPROFILE = cleanHome;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const key of isolatedEnv) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  it('detects explicit and implicit Yarn Berry PnP modes', () => {
    fs.writeFileSync(path.join(tmpDir, '.yarnrc.yml'), 'nodeLinker: pnp\n');
    expect(detectYarnPnpMode(tmpDir, '4.12.0')).toEqual({ source: 'configuration' });

    fs.rmSync(path.join(tmpDir, '.yarnrc.yml'));
    expect(detectYarnPnpMode(tmpDir, '4.12.0')).toEqual({ source: 'default' });
    expect(detectYarnPnpMode(tmpDir, 'latest')).toEqual({ source: 'default' });
  });

  it('does not classify Yarn Classic or node-modules configuration as PnP', () => {
    expect(detectYarnPnpMode(tmpDir, '1.22.22')).toBeUndefined();
    fs.writeFileSync(path.join(tmpDir, '.yarnrc.yml'), 'nodeLinker: pnp\n');
    expect(detectYarnPnpMode(tmpDir, '1.22.22')).toBeUndefined();

    fs.rmSync(path.join(tmpDir, '.yarnrc.yml'));
    process.env.YARN_NODE_LINKER = 'pnp';
    expect(detectYarnPnpMode(tmpDir, '1.22.22')).toBeUndefined();

    delete process.env.YARN_NODE_LINKER;
    fs.writeFileSync(path.join(tmpDir, '.yarnrc.yml'), 'nodeLinker: node-modules\n');
    expect(detectYarnPnpMode(tmpDir, '4.12.0')).toBeUndefined();
  });

  it('honours YARN_NODE_LINKER over project configuration', () => {
    fs.writeFileSync(path.join(tmpDir, '.yarnrc.yml'), 'nodeLinker: node-modules\n');
    process.env.YARN_NODE_LINKER = 'pnp';
    expect(detectYarnPnpMode(tmpDir, '4.12.0')).toEqual({ source: 'environment' });

    process.env.YARN_NODE_LINKER = 'node-modules';
    fs.writeFileSync(path.join(tmpDir, '.yarnrc.yml'), 'nodeLinker: pnp\n');
    expect(detectYarnPnpMode(tmpDir, '4.12.0')).toBeUndefined();
  });

  it('converts the project rc without discarding other settings and is idempotent', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.yarnrc.yml'),
      'nodeLinker: pnp\nnmHoistingLimits: workspaces\ncatalog:\n  react: ^19.0.0\n',
    );

    expect(configureYarnNodeModulesMode(tmpDir)).toBe(true);
    expect(readYamlObject(path.join(tmpDir, '.yarnrc.yml'))).toEqual({
      nodeLinker: 'node-modules',
      nmHoistingLimits: 'workspaces',
      catalog: { react: '^19.0.0' },
    });
    expect(configureYarnNodeModulesMode(tmpDir)).toBe(false);
  });
});

describe('rewritePackageJson', () => {
  it('should rewrite package.json scripts and extract staged config', async () => {
    const pkg = {
      scripts: {
        test: 'vitest',
        test_run: 'vitest run && vitest --ui',
        lint: 'oxlint',
        lint_config: 'oxlint --config .oxlint.json',
        lint_type_aware: 'oxlint --type-aware',
        fmt: 'oxfmt',
        fmt_config: 'oxfmt --config .oxfmt.json',
        pack: 'tsdown',
        pack_watch: 'tsdown --watch',
        unmigrated_pack: 'tsup --config tsup.config.ts',
        preview: 'vite preview',
        optimize: 'vite optimize',
        build: 'pnpm install && vite build -r && vite run build --watch && tsdown && tsc || exit 1',
        dev: 'vite',
        dev_cjs: 'VITE_CJS_IGNORE_WARNING=true vite',
        dev_cjs_cross_env: 'cross-env VITE_CJS_IGNORE_WARNING=true vite',
        version: 'vite --version',
        version_short: 'vite -v',
        dev_help: 'vite --help && vite -h',
        dev_port: 'vite --port 3000',
        dev_host: 'vite --host 0.0.0.0',
        dev_open: 'vite --open',
        dev_verbose: 'vite --verbose',
        dev_debug: 'vite --debug',
        dev_trace: 'vite --trace',
        dev_profile: 'vite --profile',
        dev_stats: 'vite --stats',
        dev_analyze: 'vite --analyze',
        wrapped_dev: 'bunx --bun vite',
        wrapped_build: 'bunx --bun vite build',
        wrapped_preview: 'bunx --bun vite preview',
        wrapped_test: 'bunx --bun vitest run',
        wrapped_lint: 'bunx --bun oxlint --type-aware',
        wrapped_fmt: 'bunx --bun oxfmt --check .',
        wrapped_pack: 'bunx --bun tsdown --watch',
        wrapped_staged: 'bunx --bun lint-staged',
        wrapped_nested_dev: 'NODE_ENV=development portless --tailscale run bunx --bun vite',
        wrapped_nested_test: 'dotenv -e .env.test -- bunx --bun vitest run',
        wrapped_unrelated: 'bunx --bun playwright test',
        ready: 'oxlint --fix --type-aware && vitest run && tsdown && oxfmt --fix',
        ready_env:
          'NODE_ENV=test FOO=bar oxlint --fix --type-aware && NODE_ENV=test FOO=bar vitest run && NODE_ENV=test FOO=bar tsdown && NODE_ENV=test FOO=bar oxfmt --fix',
        ready_new:
          'vite install && vite fmt && vite lint --type-aware && vite test -r && vite build -r',
      },
      'lint-staged': {
        '*.js': ['oxlint --fix --type-aware', 'oxfmt --fix'],
        '*.ts': 'oxfmt --fix',
      },
    };
    const extractedStagedConfig = rewritePackageJson(pkg, PackageManager.npm);
    // lint-staged and vite-staged keys should be removed from pkg
    expect(pkg).toMatchSnapshot('package manifest');
    // Extracted config should have rewritten commands
    expect(extractedStagedConfig).toMatchSnapshot('staged commands');
  });

  it('preserves other JSON values alongside rewritten scripts and staged commands', () => {
    const pkg: JsonObject = {
      scripts: { dev: 'vite', metadata: { enabled: true } },
      'lint-staged': { '*.ts': ['oxfmt --fix', null], metadata: 1 },
    };

    const staged = rewritePackageJson(pkg, PackageManager.npm);

    expect(pkg.scripts).toEqual({ dev: 'vp dev', metadata: { enabled: true } });
    expect(staged).toEqual({ '*.ts': ['vp fmt --fix', null], metadata: 1 });
  });

  it.each([
    ['standalone project', PackageManager.pnpm, false, 'latest'],
    ['pnpm monorepo project', PackageManager.pnpm, true, 'catalog:'],
    ['npm monorepo project', PackageManager.npm, true, 'latest'],
    ['yarn monorepo project', PackageManager.yarn, true, 'catalog:'],
  ])(
    'should rewrite devDependencies and dependencies on %s',
    (_, packageManager, isMonorepo, vitePlusSpec) => {
      const pkg = {
        devDependencies: {
          oxlint: '1.0.0',
          oxfmt: '1.0.0',
        },
        dependencies: {
          foo: '1.0.0',
          tsdown: '1.0.0',
        },
      };
      rewritePackageJson(pkg, packageManager, isMonorepo);
      expect(pkg).toEqual({
        dependencies: { foo: '1.0.0', tsdown: '1.0.0' },
        devDependencies: { 'vite-plus': vitePlusSpec },
      });
    },
  );

  it('preserves named catalog dependency specs in monorepo projects', async () => {
    const pkg = {
      devDependencies: {
        vite: 'catalog:vite7',
        vitest: 'catalog:',
      },
      dependencies: {
        vitest: 'catalog:test',
      },
    };

    rewritePackageJson(pkg, PackageManager.pnpm, true);

    expect(pkg.devDependencies.vite).toBe('catalog:vite7');
    expect(pkg.devDependencies.vitest).toBe('catalog:');
    expect(pkg.dependencies.vitest).toBe('catalog:test');
    expect((pkg.devDependencies as Record<string, string>)['vite-plus']).toBe('catalog:');
  });

  it('normalizes a pre-existing pinned vite-plus to `catalog:` in catalog-supporting monorepos', async () => {
    const pkg = {
      devDependencies: {
        'vite-plus': '^0.1.20',
      },
    };

    rewritePackageJson(pkg, PackageManager.pnpm, true);

    expect(pkg.devDependencies['vite-plus']).toBe('catalog:');
  });

  it('re-pins a pre-existing plain vite-plus on npm monorepo projects', async () => {
    // Without catalogs, siblings stay aligned through the concrete version, as
    // the upgrade path already does.
    const pkg = {
      devDependencies: {
        'vite-plus': '^0.1.20',
      },
    };

    rewritePackageJson(pkg, PackageManager.npm, true);

    expect(pkg.devDependencies['vite-plus']).toBe('latest');
  });

  it('normalizes a pre-existing pinned vite-plus on yarn/bun monorepo projects', async () => {
    for (const pm of [PackageManager.yarn, PackageManager.bun]) {
      const pkg = { devDependencies: { 'vite-plus': '^0.1.20' } };
      rewritePackageJson(pkg, pm, true);
      expect(pkg.devDependencies['vite-plus']).toBe('catalog:');
    }
  });

  // PR #1891 review: the vitest-injection fallback must honor the same
  // VITEST_DIRECT_USAGE_EXCLUDED filter as usesVitestDirectly, otherwise an
  // excluded @vitest/* package drives a `vitest: catalog:` spec while the
  // catalog omits `vitest` — a dangling reference that breaks `pnpm install`.
  it('does not inject a direct vitest for an excluded @vitest/* dep', () => {
    const pkg = {
      // oxlint is a managed tool → needVitePlus → the injection guard runs.
      // @vitest/eslint-plugin is in VITEST_DIRECT_USAGE_EXCLUDED (a lint plugin,
      // not a direct vitest consumer), so no direct vitest should be added.
      devDependencies: { oxlint: '1.0.0', '@vitest/eslint-plugin': '1.0.0' },
    };
    rewritePackageJson(pkg, PackageManager.pnpm, true);
    expect(fixtureObject(pkg, 'devDependencies').vitest).toBeUndefined();
  });

  // PR #1891 review: a @nuxt/test-utils package keeps its `from 'vitest'`
  // imports (preserveNuxtVitestImports), which need a package-local vitest under
  // strict pnpm/Yarn layouts where vite-plus's transitive vitest is not visible.
  it('injects a direct vitest for a Nuxt test-utils package', () => {
    const pkg = {
      devDependencies: { '@nuxt/test-utils': '3.0.0' },
    };
    rewritePackageJson(pkg, PackageManager.pnpm, true);
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], 'catalog:');
  });

  // Vite+ now supplies its own Vite alias. The #1932 install-layout and cache
  // regression is covered by the migration_pnpm_vite_identity CLI fixture.
  describe('pnpm Vite dependencies', () => {
    it.each([
      [undefined, true],
      ['latest', true],
      ['11.17.0', true],
      ['11.18.0-rc.0', true],
      ['11.18.0', false],
      ['12.11.2+sha512.abc', false],
      ['^12.0.0', false],
      ['^11.18.0 || ^12.0.0', false],
      ['^11.17.0', true],
      ['^10 || ^12', true],
    ] as const)('supplies the Vitest peer on pnpm %s: %s', (version, needsPeer) => {
      const pkg = { devDependencies: { vitest: 'catalog:' } };
      ensurePnpmVitestVitePeer(pkg, PackageManager.pnpm, version, true);
      expect('vite' in pkg.devDependencies).toBe(needsPeer);
    });

    it.each([
      [true, { vite: 'catalog:', vitest: 'catalog:' }],
      [false, { vite: VITE_PLUS_OVERRIDE_PACKAGES.vite, vitest: VITEST_VERSION }],
    ] as const)(
      'supplies the Vite peer for a direct Vitest install (catalogs: %s)',
      (catalogs, expectedDependencies) => {
        const pkg = { devDependencies: { '@cloudflare/vitest-plugin': '1.8.4' } };
        rewritePackageJson(pkg, PackageManager.pnpm, catalogs);
        expect(pkg.devDependencies).toMatchObject(expectedDependencies);
      },
    );

    it('does not add `vite` just because a package depends on vite-plus', () => {
      const sub = {
        devDependencies: { 'vite-plus': 'catalog:' },
      };
      rewritePackageJson(sub, PackageManager.pnpm, true);
      expect(sub.devDependencies).toEqual({ 'vite-plus': 'catalog:' });

      // Standalone consumers do not need a project-level alias either.
      const standalone = {
        devDependencies: { 'vite-plus': 'latest' },
      };
      rewritePackageJson(standalone, PackageManager.pnpm);
      expect(standalone.devDependencies).toEqual({ 'vite-plus': 'latest' });
    });

    it('does not add a direct `vite` for npm/yarn/bun (they dedupe via overrides/resolutions)', () => {
      for (const pm of [PackageManager.npm, PackageManager.yarn, PackageManager.bun]) {
        const pkg = {
          devDependencies: { 'vite-plus': pm === PackageManager.npm ? '^0.1.20' : 'catalog:' },
        };
        rewritePackageJson(pkg, pm, true);
        expect(fixtureObject(pkg, 'devDependencies').vite).toBeUndefined();
      }
    });

    it('does not add `vite` for a pnpm package that does not depend on vite-plus', () => {
      const pkg = {
        devDependencies: { typescript: '^5' },
      };
      rewritePackageJson(pkg, PackageManager.pnpm, true);
      expect(fixtureObject(pkg, 'devDependencies').vite).toBeUndefined();
    });

    it('keeps an existing direct `vite` instead of overwriting it under pnpm', () => {
      const pkg = {
        devDependencies: { 'vite-plus': 'catalog:', vite: 'catalog:vite7' },
      };
      rewritePackageJson(pkg, PackageManager.pnpm, true);
      expect(pkg.devDependencies.vite).toBe('catalog:vite7');
    });

    it('does not inject a direct vite when vite is only a peerDependency under pnpm', () => {
      // A vite plugin that pins `vite` as a peer must keep its own contract;
      // injecting vite-plus-core as a concrete devDep would conflict with it.
      const pkg = {
        devDependencies: { 'vite-plus': 'catalog:', vitest: 'catalog:' },
        peerDependencies: { vite: '^6.0.0' },
      };
      rewritePackageJson(pkg, PackageManager.pnpm, true);
      expect(fixtureObject(pkg, 'devDependencies').vite).toBeUndefined();
      expect(pkg.peerDependencies.vite).toBe('^6.0.0');
    });

    it('does not add a second vite when an empty-string vite spec is already declared under pnpm', () => {
      const pkg = {
        dependencies: { vite: '' },
        devDependencies: { 'vite-plus': 'catalog:', vitest: 'catalog:' },
      };
      rewritePackageJson(pkg, PackageManager.pnpm, true);
      expect(fixtureObject(pkg, 'devDependencies').vite).toBeUndefined();
    });
  });

  it('preserves protocol-prefixed vite-plus specs (catalog:named, workspace:, link:, github:) in catalog-supporting monorepos', async () => {
    for (const existing of [
      'catalog:next',
      'workspace:*',
      'link:../vite-plus',
      'github:fork/vite-plus',
      'npm:@scope/vite-plus@^1.0.0',
    ]) {
      const pkg = { devDependencies: { 'vite-plus': existing } };
      rewritePackageJson(pkg, PackageManager.pnpm, true);
      expect(pkg.devDependencies['vite-plus']).toBe(existing);
    }
  });

  it('adds a direct vitest for a vitest-adjacent dep even when vite-plus is already present', async () => {
    // `vitest-browser-svelte` declares a NON-optional `vitest` peer. Even though
    // `vite-plus` is already here (bundling vitest transitively), a strict pnpm /
    // Yarn PnP layout won't expose that transitive vitest to the package root, so
    // the peer can't resolve. The migrator must pin a direct `vitest` regardless of
    // whether `vite-plus` is already present.
    const pkg = {
      devDependencies: {
        'vite-plus': '^0.1.20',
        'vitest-browser-svelte': '^1.0.0',
      },
    };

    rewritePackageJson(pkg, PackageManager.pnpm, true);

    expect(pkg.devDependencies['vite-plus']).toBe('catalog:');
    expect((pkg.devDependencies as Record<string, string>).vitest).toBe('catalog:');
  });

  it('does not auto-add vitest on a genuine normalize pass (no browser mode, no vitest-adjacent dep)', async () => {
    // vite-plus present, nothing vitest-adjacent, no browser mode -> nothing to
    // pin. needDirectVitest stays false and the package is left untouched beyond
    // the vite-plus spec normalization.
    const pkg = {
      devDependencies: {
        'vite-plus': '^0.1.20',
        '@scope/some-plugin': '^1.0.0',
      },
    };

    rewritePackageJson(pkg, PackageManager.pnpm, true);

    expect(pkg.devDependencies['vite-plus']).toBe('catalog:');
    expect((pkg.devDependencies as Record<string, string>).vitest).toBeUndefined();
  });

  it('uses default catalog specs for non-catalog dependency specs in monorepo projects', async () => {
    const pkg = {
      devDependencies: {
        vite: '^7.0.0',
      },
      dependencies: {
        vitest: '^4.0.0',
      },
    };

    rewritePackageJson(pkg, PackageManager.yarn, true);

    expect(pkg.devDependencies.vite).toBe('catalog:');
    // vitest is a managed override key — non-catalog specs are rewritten to
    // `catalog:` so the override is resolved through the catalog.
    expect(pkg.dependencies.vitest).toBe('catalog:');
    expect((pkg.devDependencies as Record<string, string>)['vite-plus']).toBe('catalog:');
  });

  it('uses override specs for yarn optional dependencies in monorepo projects', async () => {
    const pkg = {
      devDependencies: {
        vite: '^7.0.0',
      },
      optionalDependencies: {
        vite: '^7.0.0',
        vitest: 'catalog:test',
      },
    };

    rewritePackageJson(pkg, PackageManager.yarn, true);

    expect(pkg.devDependencies.vite).toBe('catalog:');
    expect(pkg.optionalDependencies.vite).toBe('npm:@voidzero-dev/vite-plus-core@latest');
    // vitest is now a managed override key — yarn optional deps receive the
    // literal override version so the resolution doesn't depend on catalog
    // lookup at the optionalDependency site.
    expect(pkg.optionalDependencies.vitest).toBe(VITEST_VERSION);
    expect((pkg.devDependencies as Record<string, string>)['vite-plus']).toBe('catalog:');
  });

  it('rewrites peer and optional dependency catalog specs in monorepo projects', async () => {
    const pkg = {
      peerDependencies: {
        vite: 'catalog:vite7',
        tsdown: 'catalog:build',
      },
      optionalDependencies: {
        vitest: 'catalog:test',
        oxlint: 'catalog:build',
      },
    };

    rewritePackageJson(pkg, PackageManager.pnpm, true);

    expect(pkg.peerDependencies.vite).toBe('*');
    expect(pkg.peerDependencies).toHaveProperty('tsdown');
    expect(pkg.optionalDependencies.vitest).toBe('catalog:test');
    expect(pkg.optionalDependencies).toHaveProperty('oxlint');
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:');
  });

  it('preserves peer dependency ranges', async () => {
    const pkg = {
      peerDependencies: {
        vite: '^7.0.0',
        vitest: '^4.0.0',
      },
      optionalDependencies: {
        vite: '^7.0.0',
      },
    };

    rewritePackageJson(pkg, PackageManager.pnpm, true);

    expect(pkg.peerDependencies.vite).toBe('^7.0.0');
    expect(pkg.peerDependencies.vitest).toBe('^4.0.0');
    expect(pkg.optionalDependencies.vite).toBe('catalog:');
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:');

    const npmPkg = {
      peerDependencies: {
        vite: '^7.0.0',
      },
      optionalDependencies: {
        vite: '^7.0.0',
      },
    };

    rewritePackageJson(npmPkg, PackageManager.npm);

    expect(npmPkg.peerDependencies.vite).toBe('^7.0.0');
    expect(npmPkg.optionalDependencies.vite).toBe('npm:@voidzero-dev/vite-plus-core@latest');
  });

  it('adds local vitest when only a peer vitest exists for vitest-adjacent packages', async () => {
    const pkg = {
      dependencies: {
        'vitest-browser-svelte': '^1.0.0',
      },
      peerDependencies: {
        vitest: '^4.0.0',
      },
    };

    rewritePackageJson(pkg, PackageManager.pnpm, true);

    expect(pkg.peerDependencies.vitest).toBe('^4.0.0');
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], 'catalog:');
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:');
  });

  it('keeps and normalizes @vitest/browser-playwright and ensures the playwright peer', async () => {
    // Playwright is opt-in: vite-plus no longer bundles the provider at runtime
    // (its `playwright` peer is non-optional), so the migration KEEPS the user's
    // declared `@vitest/browser-playwright` (version-normalized to the bundled
    // vitest version) and ensures its runtime framework peer `playwright`.
    // `@vitest/browser` stays in REMOVE_PACKAGES and is still stripped.
    const pkg = {
      devDependencies: {
        '@vitest/browser': '^4.0.0',
        '@vitest/browser-playwright': '^4.0.0',
        vitest: '^4.0.0',
      },
    };
    rewritePackageJson(pkg, PackageManager.pnpm);
    // Standalone (supportCatalog=false) → concrete pinned spec.
    expect(pkg.devDependencies).toHaveProperty('@vitest/browser-playwright', VITEST_VERSION);
    expect(pkg.devDependencies).toHaveProperty('playwright', '*');
    expect(pkg.devDependencies).not.toHaveProperty('@vitest/browser');
  });

  it('does not add playwright when @playwright/test already provides it', () => {
    // `@playwright/test` has a dependency on `playwright`,
    // so adding a second direct dependency is redundant.
    const pkg = {
      devDependencies: {
        '@vitest/browser-playwright': '^4.0.0',
        '@playwright/test': '1.60.0',
        vitest: '^4.0.0',
      },
    };
    rewritePackageJson(pkg, PackageManager.pnpm);
    expect(pkg.devDependencies).not.toHaveProperty('playwright');
  });

  it('injects a direct vite devDependency for an npm project that uses an opt-in browser provider', async () => {
    // npm's flat node_modules cannot dedupe the provider's own
    // `@vitest/browser → @vitest/mocker` subtree against the one vite-plus
    // bundles, leaving several nested `@vitest/mocker` copies. The `vite`
    // override only lands inside the `vitest` subtree, so the nested mockers
    // can't resolve their (optional) `vite` peer and `@vitest/mocker/dist/node.js`
    // throws `ERR_MODULE_NOT_FOUND: Cannot find package 'vite'` at config load.
    // A direct `vite` devDep (= the override target) forces npm to hoist a
    // single top-level `node_modules/vite` every nested mocker resolves.
    const pkg = {
      devDependencies: {
        '@vitest/browser-playwright': '^4.0.0',
        playwright: '^1.60.0',
        vitest: '^4.0.0',
      },
    };
    rewritePackageJson(pkg, PackageManager.npm);
    expect(pkg.devDependencies).toHaveProperty('vite', VITE_PLUS_OVERRIDE_PACKAGES.vite);
    // The injected `vite` must land in SORTED position (oxfmt sorts package.json
    // and `vp migrate` has no later format pass), so it sits before `vitest`
    // rather than being appended after it.
    const keys = Object.keys(fixtureObject(pkg, 'devDependencies'));
    expect(keys.indexOf('vite')).toBeLessThan(keys.indexOf('vitest'));
    expect(keys.slice(0, 3)).toEqual(['@vitest/browser-playwright', 'playwright', 'vite']);
  });

  it('does not inject a direct vite devDependency for npm projects without a browser provider', async () => {
    // Node-mode projects dedupe cleanly (a single hoisted `@vitest/mocker`
    // next to a top-level `vite`), so the migration must not add a direct
    // `vite` dep — leaving non-browser consumers untouched.
    const pkg = {
      devDependencies: {
        vitest: '^4.0.0',
      },
    };
    rewritePackageJson(pkg, PackageManager.npm);
    expect(pkg.devDependencies).not.toHaveProperty('vite');
  });

  it.each([
    [PackageManager.pnpm, VITE_PLUS_OVERRIDE_PACKAGES.vite],
    [PackageManager.yarn, undefined],
    [PackageManager.bun, undefined],
  ] as const)('rewrites the Vite peer for a %s browser project', (pm, vite) => {
    const pkg = {
      devDependencies: {
        '@vitest/browser-playwright': '^4.0.0',
        playwright: '^1.60.0',
        vitest: '^4.0.0',
      },
    };
    rewritePackageJson(pkg, pm);
    expect(fixtureObject(pkg, 'devDependencies').vite).toBe(vite);
  });

  it('normalizes a pre-existing direct vite dep to the override target for an npm provider project', async () => {
    // A pre-existing direct `vite` is already normalized to the override target
    // by the `VITE_PLUS_OVERRIDE_PACKAGES` loop (vite-plus replaces `vite` with
    // its bundled core). The provider workaround must not duplicate or clobber
    // it — the single direct `vite` stays pointed at the override target.
    const pkg = {
      devDependencies: {
        '@vitest/browser-playwright': '^4.0.0',
        playwright: '^1.60.0',
        vite: '^7.0.0',
        vitest: '^4.0.0',
      },
    };
    rewritePackageJson(pkg, PackageManager.npm);
    expect(pkg.devDependencies).toHaveProperty('vite', VITE_PLUS_OVERRIDE_PACKAGES.vite);
  });

  it('preserves the community provider version without injecting its framework peer', async () => {
    const pkg = {
      devDependencies: {
        '@vitest/browser': '^4.0.0',
        '@vitest/browser-webdriverio': '^4.0.0',
        vitest: '^4.0.0',
      },
    };
    rewritePackageJson(pkg, PackageManager.pnpm);
    expect(pkg.devDependencies).toHaveProperty('@vitest/browser-webdriverio', '^4.0.0');
    expect(pkg.devDependencies).not.toHaveProperty('webdriverio');
    expect(pkg.devDependencies).not.toHaveProperty('@vitest/browser');
  });

  it('should not overwrite playwright if already in devDependencies', async () => {
    const pkg = {
      devDependencies: {
        '@vitest/browser-playwright': '^4.0.0',
        playwright: '^1.40.0',
        vitest: '^4.0.0',
      },
    };
    rewritePackageJson(pkg, PackageManager.pnpm);
    expect(pkg.devDependencies).toHaveProperty('playwright', '^1.40.0');
  });

  it('should not add playwright if already in dependencies', async () => {
    const pkg = {
      dependencies: {
        playwright: '^1.40.0',
      },
      devDependencies: {
        '@vitest/browser-playwright': '^4.0.0',
        vitest: '^4.0.0',
      },
    };
    rewritePackageJson(pkg, PackageManager.pnpm);
    expect(pkg.dependencies).toHaveProperty('playwright', '^1.40.0');
    expect(pkg.devDependencies).not.toHaveProperty('playwright');
  });

  it('adds a direct vitest devDependency when the package uses browser mode', async () => {
    // A package that drives vitest browser mode but has no direct vitest dep
    // (e.g. it only imports `vite-plus/test/browser-playwright`). `@vitest/browser`
    // needs `vitest` resolvable from the package root, so the migration must
    // pin it as a direct devDependency.
    const pkg = {
      devDependencies: {
        playwright: '^1.58.0',
      },
    };
    rewritePackageJson(pkg, PackageManager.pnpm, true, { vitestBrowserMode: true });
    expect(pkg.devDependencies).toHaveProperty('vitest', 'catalog:');
    expect(pkg.devDependencies).toHaveProperty('vite-plus', 'catalog:');
  });

  it('uses a concrete vitest version for browser mode in non-catalog package managers', async () => {
    const pkg = {
      devDependencies: {
        playwright: '^1.58.0',
      },
    };
    rewritePackageJson(pkg, PackageManager.npm, false, { vitestBrowserMode: true });
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], VITEST_VERSION);
  });

  it('does not overwrite an existing direct vitest dep in browser mode', async () => {
    const pkg = {
      devDependencies: {
        vitest: '^4.0.0',
      },
    };
    rewritePackageJson(pkg, PackageManager.pnpm, true, { vitestBrowserMode: true });
    // existing direct dep is normalized through the override path, not replaced
    expect(pkg.devDependencies.vitest).toBe('catalog:');
  });

  it('does not add vitest when browser mode is not detected', async () => {
    const pkg = {
      devDependencies: {
        vite: '^7.0.0',
      },
    };
    rewritePackageJson(pkg, PackageManager.pnpm, true, { vitestBrowserMode: false });
    expect(pkg.devDependencies).not.toHaveProperty('vitest');
  });

  it('adds a direct vitest dep when a browser provider is declared but not source-imported', async () => {
    // Config-only browser mode: vitest is enabled via `vite.config.ts`
    // (e.g. `test.browser.provider: 'playwright'`) and the provider package is
    // declared in devDependencies, but no source file `import`s it. The
    // source-scan signal (`usesVitestBrowserMode`) is therefore false; the
    // dep declaration in the original package.json must still drive the
    // direct-`vitest` injection so the browser optimizer can resolve `vitest`
    // from the package root under pnpm strict / Yarn PnP.
    const pkg = {
      devDependencies: {
        '@vitest/browser': '^4.1.7',
        '@vitest/browser-playwright': '^4.1.7',
      },
    };
    rewritePackageJson(pkg, PackageManager.pnpm, true, { vitestBrowserMode: false });
    expect(pkg.devDependencies).toHaveProperty('vitest', 'catalog:');
    expect(pkg.devDependencies).toHaveProperty('vite-plus', 'catalog:');
    // The base `@vitest/browser` is still stripped (bundled by vite-plus).
    expect(pkg.devDependencies).not.toHaveProperty('@vitest/browser');
    // Playwright is opt-in: vite-plus keeps it in the user's deps; under a
    // catalog-managed toolchain (supportCatalog=true) it is catalog-ized. #2005
    expect(pkg.devDependencies).toHaveProperty('@vitest/browser-playwright', 'catalog:');
    // The provider's runtime peer dep is preserved.
    expect(pkg.devDependencies).toHaveProperty('playwright', '*');
  });

  // A published package can list tsdown or oxlint at runtime so its consumers
  // can run them without installing Vite+. Migration must keep those commands.
  it.each(['dependencies', 'optionalDependencies', 'peerDependencies'] as const)(
    'keeps tsdown and oxlint commands when they are declared in %s',
    (field) => {
      const pkg = {
        [field]: { tsdown: '^0.23.0', oxlint: '^1.0.0' },
        scripts: { build: 'tsdown', lint: 'oxlint .' },
        'lint-staged': { '*.ts': 'oxlint --fix' },
      };
      const staged = rewritePackageJson(pkg, PackageManager.pnpm);
      expect(pkg.scripts).toEqual({ build: 'tsdown', lint: 'oxlint .' });
      expect(staged).toEqual({ '*.ts': 'oxlint --fix' });
      expect(pkg[field]).toEqual({ tsdown: '^0.23.0', oxlint: '^1.0.0' });
      expect(pkg).not.toHaveProperty(['devDependencies', 'vite-plus']);
    },
  );

  it.each([
    ['tsdown', 'vp lint --fix && tsdown'],
    ['oxlint', 'oxlint --fix && vp pack'],
  ])(
    'still rewrites other commands in a script that keeps a runtime %s invocation',
    (tool, ready) => {
      const pkg = {
        dependencies: { [tool]: '*' },
        scripts: { ready: 'oxlint --fix && tsdown' },
      };
      rewritePackageJson(pkg, PackageManager.pnpm);
      expect(pkg.scripts).toEqual({ ready });
      expect(pkg.dependencies).toEqual({ [tool]: '*' });
    },
  );

  it('rewrites tsdown and oxlint scripts when they are only devDependencies', () => {
    const pkg = {
      devDependencies: { tsdown: '^0.23.0', oxlint: '^1.0.0' },
      scripts: { build: 'tsdown', lint: 'oxlint .' },
    };
    rewritePackageJson(pkg, PackageManager.pnpm);
    expect(pkg).toEqual({
      scripts: { build: 'vp pack', lint: 'vp lint .' },
      devDependencies: { 'vite-plus': 'latest' },
    });
  });

  // A published package can list oxfmt at runtime so its consumers can run
  // `oxfmt` without installing Vite+. Migration must keep that script.
  it.each(['dependencies', 'optionalDependencies', 'peerDependencies'] as const)(
    'keeps oxfmt scripts when oxfmt is declared in %s',
    (field) => {
      const pkg = {
        [field]: { oxfmt: '^0.30.0' },
        scripts: { format: 'oxfmt .' },
      };
      rewritePackageJson(pkg, PackageManager.pnpm);
      expect(pkg.scripts).toEqual({ format: 'oxfmt .' });
      expect(pkg[field]).toEqual({ oxfmt: '^0.30.0' });
      expect(pkg).not.toHaveProperty(['devDependencies', 'vite-plus']);
    },
  );

  it('still rewrites other commands in a script that keeps a runtime oxfmt invocation', () => {
    const pkg = {
      dependencies: { oxfmt: '^0.30.0' },
      scripts: { ready: 'oxlint --fix && oxfmt --fix' },
    };
    rewritePackageJson(pkg, PackageManager.pnpm);
    expect(pkg.scripts).toEqual({ ready: 'vp lint --fix && oxfmt --fix' });
    expect(pkg.dependencies).toEqual({ oxfmt: '^0.30.0' });
  });

  it('rewrites oxfmt scripts when oxfmt is only a devDependency', () => {
    const pkg = {
      devDependencies: { oxfmt: '^0.30.0' },
      scripts: { format: 'oxfmt .' },
    };
    rewritePackageJson(pkg, PackageManager.pnpm);
    expect(pkg).toEqual({
      scripts: { format: 'vp fmt .' },
      devDependencies: { 'vite-plus': 'latest' },
    });
  });
});

const workspaceRootScripts = {
  dev: 'vite --port 3000',
  build: 'tsc && vite build',
  // An existing `vp` command stays.
  ci: 'vp build && vite build',
  ui: 'cd packages/ui && vite build',
};

const migratedWorkspaceRootScripts = (vp: string) => ({
  dev: 'vp dev --port 3000',
  build: `tsc && ${vp} build`,
  ci: `vp build && ${vp} build`,
  ui: 'cd packages/ui && vp build',
});

// In a workspace root, `vp build` without arguments can pick another package.
describe('Vite scripts in a workspace root', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-workspace-root-scripts-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each([
    { name: 'names a root whose plugin supplies the entry', vp: 'vp -C .' },
    {
      name: 'names the root if `defaultPackage` is another package',
      vp: 'vp -C .',
      hasDefaultPackage: true,
    },
    {
      name: 'names the root if pnpm settings move out of package.json',
      vp: 'vp -C .',
      packageManager: PackageManager.pnpm,
      settings: { pnpm: { overrides: { react: '19.0.0' } } },
    },
    { name: 'keeps the root implicit if it has an index.html', vp: 'vp', hasIndex: true },
    { name: 'keeps the root implicit without other packages', vp: 'vp', members: [] },
  ])('$name', ({ vp, hasDefaultPackage, hasIndex, members = ['ui'], ...options }) => {
    const { packageManager = PackageManager.npm, settings } = options;
    const scripts = workspaceRootScripts;
    const root = { name: 'root', private: true, workspaces: ['packages/*'], scripts };
    writePkgAt(tmpDir, { ...root, ...settings });
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      `import { sveltekit } from '@sveltejs/kit/vite';
export default { ${hasDefaultPackage ? "defaultPackage: './packages/ui', " : ''}plugins: [sveltekit()] };
`,
    );
    if (hasDefaultPackage || hasIndex) {
      fs.writeFileSync(path.join(tmpDir, 'index.html'), '');
    }
    for (const member of members) {
      writePkgAt(path.join(tmpDir, 'packages', member), { name: member, scripts });
    }
    const workspace = {
      ...makeWorkspaceInfo(tmpDir, packageManager),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: members.map((member) => ({ name: member, path: `packages/${member}` })),
    };
    const readScripts = (directory: string) =>
      readJson(path.join(tmpDir, directory, 'package.json')).scripts;

    rewriteMonorepo(workspace, true, true);
    expect(readScripts('.')).toEqual(migratedWorkspaceRootScripts(vp));
    for (const member of members) {
      expect(readScripts(`packages/${member}`)).toEqual(migratedWorkspaceRootScripts('vp'));
    }

    // The same in a project that already uses Vite+.
    writePkgAt(tmpDir, root);
    finalizeCoreMigrationForExistingVitePlus(workspace, true);
    expect(readScripts('.')).toEqual(migratedWorkspaceRootScripts(vp));
  });
});

describe('runtime tsdown scripts in a workspace', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-runtime-tsdown-scripts-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Migration adds no `vite-plus` to a package that keeps tsdown, so a
  // rewritten `vp pack` would not run when the subpackage is used on its own.
  it('keeps a runtime tsdown script in a subpackage and still rewrites a devDependency-only one', () => {
    writePkgAt(tmpDir, {
      name: 'root',
      private: true,
      workspaces: ['packages/*'],
      devDependencies: { 'vite-plus': 'latest' },
    });
    writePkgAt(path.join(tmpDir, 'packages/library'), {
      name: 'library',
      dependencies: { tsdown: '^0.23.0' },
      scripts: { build: 'tsdown' },
    });
    writePkgAt(path.join(tmpDir, 'packages/app'), {
      name: 'app',
      devDependencies: { tsdown: '^0.23.0' },
      scripts: { build: 'tsdown' },
    });
    const workspace = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: [
        { name: 'library', path: 'packages/library' },
        { name: 'app', path: 'packages/app' },
      ],
    };

    rewriteMonorepo(workspace, true, true);

    const library = readJson(path.join(tmpDir, 'packages/library/package.json'));
    expect(library.scripts).toEqual({ build: 'tsdown' });
    expect(library.dependencies).toEqual({ tsdown: '^0.23.0' });
    expect(library).not.toHaveProperty(['devDependencies', 'vite-plus']);

    const app = readJson(path.join(tmpDir, 'packages/app/package.json'));
    expect(app.scripts).toEqual({ build: 'vp pack' });
    expect(app.devDependencies).toEqual({ 'vite-plus': 'catalog:' });
  });

  const defaultConfig = {
    build: 'tsc && tsdown --config ./tsdown.config.ts --minify',
    dev: 'NODE_ENV=dev tsdown -c tsdown.config.mts --watch & tsc -w',
  };
  it.each([
    {
      name: 'removes tsdown when scripts name only the default config file',
      scripts: defaultConfig,
      expected: { build: 'tsc && vp pack --minify', dev: 'NODE_ENV=dev vp pack --watch & tsc -w' },
      tsdown: {},
    },
    {
      name: 'keeps tsdown and its catalog entry for a script with another config file',
      scripts: { build: defaultConfig.build, umd: 'tsdown --config tsdown.umd.config.ts' },
      expected: { build: 'tsc && vp pack --minify', umd: 'tsdown --config tsdown.umd.config.ts' },
      tsdown: { tsdown: 'catalog:' },
    },
    {
      name: 'keeps tsdown and the option behind a command that migration does not rewrite',
      scripts: { build: 'env NODE_ENV=production tsdown --config tsdown.config.ts' },
      expected: { build: 'env NODE_ENV=production tsdown --config tsdown.config.ts' },
      tsdown: { tsdown: 'catalog:' },
    },
  ])('$name', ({ scripts, expected, tsdown }) => {
    writePkgAt(tmpDir, { name: 'root', private: true });
    const workspaceFile = path.join(tmpDir, 'pnpm-workspace.yaml');
    fs.writeFileSync(workspaceFile, 'packages:\n  - packages/*\ncatalog:\n  tsdown: ^0.23.0\n');
    const library = path.join(tmpDir, 'packages/library');
    writePkgAt(library, { name: 'library', devDependencies: { tsdown: 'catalog:' }, scripts });
    const workspace = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: [{ name: 'library', path: 'packages/library' }],
    };

    rewriteMonorepo(workspace, true, true);

    expect(readJson(path.join(library, 'package.json'))).toMatchObject({
      scripts: expected,
      devDependencies: { ...tsdown, 'vite-plus': 'catalog:' },
    });
    expect(fs.readFileSync(workspaceFile, 'utf8').includes('tsdown: ^0.23.0')).toBe(
      'tsdown' in tsdown,
    );
  });

  // `vp pack` has no `--config` option and would bundle the config file itself.
  it.each([
    'tsdown --config-loader native -c benchmark/tsdown.config.ts',
    'tsdown --config=tsdown.umd.config.ts > build.log',
    'concurrently "tsdown --config tsdown.umd.config.ts --watch" "tsc -w"',
    'concurrently "node gen.js && tsdown --config tsdown.umd.config.ts --watch" "tsc -w"',
    'pnpm exec tsdown --config tsdown.umd.config.ts',
    // The config argument also shows a command behind a program that migration does not know.
    'tsc-watch --onSuccess "tsdown -c tsdown.umd.config.ts"',
    'tsc-watch --onSuccess "./node_modules/.bin/tsdown -c tsdown.umd.config.ts"',
    'nodemon --exec="tsdown --minify --config=tsdown.umd.config.ts"',
    'env-cmd -f .env tsdown -c tsdown.umd.config.ts',
    'env-cmd -f .env tsdown -c tsdown.umd.config.ts --on-success "node a.js && node b.js"',
    'env-cmd -f .env tsdown --on-success "node a.js && node b.js" -c tsdown.umd.config.ts',
    'tsc-watch --onSuccess \'tsdown --on-success "node a.js; node b.js" -c tsdown.umd.config.ts\'',
    "node -e \"require('child_process').execSync('tsdown -c tsdown.umd.config.ts')\"",
    // Migration does not rewrite these commands.
    'env NODE_ENV=production tsdown',
    'command tsdown',
    'npx tsdown --minify',
    'pnpm exec tsdown',
    'concurrently "tsdown --watch" "tsc -w"',
    'chokidar "src/**" -c "tsdown --minify"',
    'chokidar "src/**" -c "tsdown"',
    'node node_modules/tsdown/dist/run.mjs',
  ])('keeps `%s` and its dependency', (other) => {
    writePkgAt(tmpDir, {
      name: 'library',
      devDependencies: { tsdown: '^0.23.0' },
      scripts: { build: 'tsdown', other: `oxlint && ${other}` },
    });
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);
    expect(readJson(path.join(tmpDir, 'package.json'))).toMatchObject({
      scripts: { build: 'vp pack', other: `vp lint && ${other}` },
      devDependencies: { tsdown: '^0.23.0', 'vite-plus': expect.any(String) },
    });
  });

  it.each([
    ['tsdown && tsdown --config other.ts', 'vp pack && tsdown --config other.ts'],
    ['tsdown -c other.ts; bunx tsdown --minify', 'tsdown -c other.ts; bunx vp pack --minify'],
    [
      'cross-env A=1 tsdown || tsdown "--config=b c.ts"',
      'cross-env A=1 vp pack || tsdown "--config=b c.ts"',
    ],
    [
      '(tsdown $A | tee log) && tsdown $A -c other.ts',
      '(vp pack $A | tee log) && tsdown $A -c other.ts',
    ],
  ])('moves only the command without a config file in `%s` to `vp pack`', (build, expected) => {
    const devDependencies = { tsdown: '^0.15.12' };
    writePkgAt(tmpDir, { name: 'library', devDependencies, scripts: { build } });
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);
    expect(readJson(path.join(tmpDir, 'package.json'))).toMatchObject({
      scripts: { build: expected },
      devDependencies,
    });
  });

  it.each([
    'npm run tsdown',
    'echo tsdown',
    'vp run build -- tsdown',
    'tsdown-migrate --help',
    'env-cmd tsdown-migrate --on-success "a && b" -c other.json',
    'env-cmd echo tsdown && node "a && b.js" -c other.json',
  ])('removes tsdown when `%s` only names it', (other) => {
    writePkgAt(tmpDir, {
      name: 'library',
      devDependencies: { tsdown: '^0.23.0' },
      scripts: { tsdown: 'tsdown --minify', other },
    });
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.scripts).toEqual({ tsdown: 'vp pack --minify', other });
    expect(pkg.devDependencies).not.toHaveProperty('tsdown');
  });

  // Migration does not rewrite a task or a lint-staged config file.
  it.each([
    [
      'vite.config.ts',
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({ run: { tasks: { lib: { command: 'tsdown' } } } });\n",
    ],
    ['.lintstagedrc.json', '{ "src/**": "env NODE_ENV=production tsdown" }\n'],
  ])('keeps the tsdown and the JSON config that a command in %s uses', (name, content) => {
    const devDependencies = { tsdown: '^0.23.0', 'vite-plus': 'latest' };
    writePkgAt(tmpDir, { name: 'library', devDependencies, scripts: { build: 'tsdown' } });
    fs.writeFileSync(path.join(tmpDir, name), content);
    fs.writeFileSync(path.join(tmpDir, 'tsdown.config.json'), '{ "minify": true }');
    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.npm);

    const retained = collectRetainedImportDependencies(workspace, undefined);
    finalizeCoreMigrationForExistingVitePlus(workspace, true);
    ensureVitePlusBootstrap(workspace, undefined, retained);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.scripts).toEqual({ build: 'vp pack' });
    expect(pkg.devDependencies).toHaveProperty('tsdown', '^0.23.0');
    expect(fs.existsSync(path.join(tmpDir, 'tsdown.config.json'))).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain('minify');
  });

  it.each(
    [
      'tsc-watch --onSuccess "./node_modules/.bin/tsdown -c tsdown.config.json"',
      'env-cmd tsdown --on-success "node a.js && node b.js" -c tsdown.config.json',
    ].flatMap((dev) => [
      { dev, isFirst: true },
      { dev, isFirst: false },
    ]),
  )('keeps the binary and the config in `$dev` (first migration: $isFirst)', ({ dev, isFirst }) => {
    writePkgAt(tmpDir, {
      name: 'library',
      devDependencies: { tsdown: '^0.23.0', ...(isFirst ? null : { 'vite-plus': 'latest' }) },
      scripts: { build: 'tsdown', dev },
    });
    fs.writeFileSync(path.join(tmpDir, 'tsdown.config.json'), '{ "minify": true }');
    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.npm);

    if (isFirst) {
      rewriteStandaloneProject(tmpDir, workspace, true, true);
    } else {
      const retained = collectRetainedImportDependencies(workspace, undefined);
      finalizeCoreMigrationForExistingVitePlus(workspace, true);
      ensureVitePlusBootstrap(workspace, undefined, retained);
    }

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.scripts).toEqual({ build: 'vp pack', dev });
    expect(pkg.devDependencies).toHaveProperty('tsdown', '^0.23.0');
    expect(fs.existsSync(path.join(tmpDir, 'tsdown.config.json'))).toBe(true);
  });

  it.each([
    ['env -u DEBUG', true],
    ['vp build', false],
  ])('checks the arguments that `vp run` passes to the script `%s`', (script, isKept) => {
    writePkgAt(tmpDir, {
      name: 'library',
      devDependencies: { oxlint: '^1.70.0' },
      scripts: { 'with-env': script, check: 'vp run with-env -- oxlint --version' },
    });
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);
    const { devDependencies } = readJson(path.join(tmpDir, 'package.json'));
    expect('oxlint' in fixtureObject(devDependencies)).toBe(isKept);
  });

  // `vp run` passes the arguments to a task in the Vite config too.
  it.each([
    [`{ command: 'env -u DEBUG' }`, 'vp run with-env -- oxlint index.js', true],
    [`['node gen.js', 'env -u DEBUG']`, 'vp run with-env oxlint index.js', true],
    [`'env -u DEBUG'`, 'vp run --concurrency-limit 2 with-env -- oxlint index.js', true],
    [`'env -u DEBUG'`, 'vp run --remote-cache off --log=grouped with-env oxlint .', true],
    [`'env -u DEBUG'`, 'vp run other -- oxlint index.js', false],
    [`'vp build'`, 'vp run with-env -- oxlint index.js', false],
  ])('with the task %s, checks the arguments in `%s`', (task, check, isKept) => {
    writePkgAt(tmpDir, {
      name: 'library',
      devDependencies: { oxlint: '^1.70.0' },
      scripts: { check },
    });
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      `import { defineConfig } from 'vite-plus';\nexport default defineConfig({ run: { tasks: { 'with-env': ${task} } } });\n`,
    );
    fs.writeFileSync(path.join(tmpDir, '.oxlintrc.json'), '{ "rules": { "no-console": "error" } }');
    const report = createMigrationReport();
    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.npm);
    rewriteStandaloneProject(tmpDir, workspace, true, true, report);
    const { scripts, devDependencies } = readJson(path.join(tmpDir, 'package.json'));
    expect(scripts).toEqual({ check });
    expect('oxlint' in fixtureObject(devDependencies)).toBe(isKept);
    expect(fs.existsSync(path.join(tmpDir, '.oxlintrc.json'))).toBe(isKept);
    // The message names the file that the user must change.
    expect(
      report.warnings.join('\n').includes('.oxlintrc.json, still in use by package.json'),
    ).toBe(isKept);
  });

  it('keeps the tsdown that lint-staged runs in a Git hook', () => {
    const devDependencies = { tsdown: '^0.23.0', 'lint-staged': '^16.0.0', 'vite-plus': 'latest' };
    writePkgAt(tmpDir, {
      name: 'library',
      devDependencies,
      scripts: { build: 'tsdown' },
      'lint-staged': { 'src/**': 'tsdown' },
    });
    fs.mkdirSync(path.join(tmpDir, '.husky'));
    fs.writeFileSync(path.join(tmpDir, '.husky/pre-commit'), 'npx lint-staged\n');
    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.npm);

    const retainsTsdown = (keepsHooks: boolean) =>
      collectRetainedImportDependencies(workspace, undefined, undefined, { keepsHooks })
        .bundled.get(tmpDir)
        ?.has('tsdown') === true;

    expect(retainsTsdown(true)).toBe(true);
    // The rule becomes `vp pack` when Vite+ hooks replace the Git hooks.
    expect(retainsTsdown(false)).toBe(false);
  });

  it.each([
    { dev: 'chokidar "src/**" -c "tsdown --minify"', own: {} },
    { dev: 'cd $(git rev-parse --show-toplevel) && tsdown', own: { tsdown: '^0.23.0' } },
  ])('keeps the tsdown of the root for `$dev` in a package', ({ dev, own }) => {
    const devDependencies = { tsdown: '^0.23.0', 'vite-plus': 'latest' };
    writePkgAt(tmpDir, { name: 'root', private: true, devDependencies });
    writePkgAt(path.join(tmpDir, 'packages/web'), {
      name: 'web',
      scripts: { dev },
      devDependencies: own,
    });
    fs.writeFileSync(path.join(tmpDir, 'tsdown.config.json'), '{ "entry": "src/index.ts" }');

    finalizeExistingVitePlusFullConfigs(
      {
        ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [{ name: 'web', path: 'packages/web' }],
      },
      { eslintMigrated: false, prettierMigrated: false, tsupMigrated: true },
    );

    expect(readJson(path.join(tmpDir, 'package.json')).devDependencies).toEqual(devDependencies);
  });

  // The `node_modules/.bin` of the package stays on the `PATH`.
  it.each([
    'cd ../.. && command tsdown --version',
    'cd ../.. && concurrently "c8 tsdown > build.log" "vp dev"',
    'cd ../.. && c8 tsdown > $LOG',
  ])('keeps the tsdown of the package that runs `%s`', (build) => {
    writePkgAt(tmpDir, { name: 'root', private: true, devDependencies: { 'vite-plus': 'latest' } });
    const lib = path.join(tmpDir, 'packages/lib');
    const devDependencies = { tsdown: '^0.23.0' };
    writePkgAt(lib, { name: 'lib', scripts: { build }, devDependencies });
    fs.writeFileSync(path.join(lib, 'tsdown.config.ts'), 'export default {};\n');

    finalizeExistingVitePlusFullConfigs(
      {
        ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [{ name: 'lib', path: 'packages/lib' }],
      },
      { eslintMigrated: false, prettierMigrated: false, tsupMigrated: true },
    );

    expect(readJson(path.join(lib, 'package.json'))).toMatchObject({
      scripts: { build },
      devDependencies,
    });
  });

  it('keeps the JSON config in the package where a command of the root runs tsdown', () => {
    const devDependencies = { 'vite-plus': 'latest' };
    writePkgAt(tmpDir, { name: 'root', private: true, devDependencies });
    const web = path.join(tmpDir, 'packages/web');
    writePkgAt(web, { name: 'web', devDependencies: { tsdown: '^0.23.0' } });
    fs.writeFileSync(
      path.join(tmpDir, '.lintstagedrc.json'),
      '{ "packages/web/**": "pnpm --filter web exec tsdown" }\n',
    );
    const jsonConfigs = [web, tmpDir].map((dir) => path.join(dir, 'tsdown.config.json'));
    for (const file of jsonConfigs) {
      fs.writeFileSync(file, '{ "entry": "src/index.ts" }');
    }

    finalizeCoreMigrationForExistingVitePlus(
      {
        ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [{ name: 'web', path: 'packages/web' }],
      },
      true,
    );

    expect(fs.existsSync(jsonConfigs[0])).toBe(true);
  });

  it('keeps the tsdown and the JSON configs that kept scripts use', () => {
    writePkgAt(tmpDir, { name: 'root', private: true, devDependencies: { tsdown: '^0.23.0' } });
    const library = path.join(tmpDir, 'packages/library');
    const scripts = {
      migrate: 'tsdown-migrate -c tsdown.config.json',
      watch: 'concurrently "tsdown --config tsdown.config.json --watch" "tsc -w"',
      umd: 'tsdown --config ../../tsdown.config.json',
    };
    writePkgAt(library, { name: 'library', scripts });
    const jsonConfigs = [library, tmpDir].map((dir) => path.join(dir, 'tsdown.config.json'));
    for (const file of jsonConfigs) {
      fs.writeFileSync(file, '{ "entry": "src/index.ts" }');
    }

    rewriteMonorepo(
      {
        ...makeWorkspaceInfo(tmpDir, PackageManager.npm),
        isMonorepo: true,
        workspacePatterns: ['packages/*'],
        packages: [{ name: 'library', path: 'packages/library' }],
      },
      true,
      true,
    );

    expect(readJson(path.join(tmpDir, 'package.json')).devDependencies).toMatchObject({
      tsdown: '^0.23.0',
    });
    expect(readJson(path.join(library, 'package.json')).scripts).toMatchObject(scripts);
    expect(jsonConfigs.map((file) => fs.existsSync(file))).toEqual([true, true]);
  });

  const umd = 'tsdown --config tsdown.umd.config.ts';
  it.each([
    { name: 'a standalone project', packages: [] },
    { name: 'a workspace that lists its root', packages: ['.', 'packages/library'] },
  ])('keeps tsdown for such a script when $name upgrades', ({ packages }) => {
    const devDependencies = { tsdown: '^0.23.0', 'vite-plus': '1.0.0' };
    writePkgAt(tmpDir, { name: 'root', devDependencies });
    writePkgAt(path.join(tmpDir, packages.at(-1) ?? '.'), {
      name: 'library',
      scripts: { umd },
      ...(packages.length === 0 && { devDependencies }),
    });
    const workspace = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.npm),
      packages: packages.map((dir) => ({ name: dir, path: dir })),
    };
    const retained = collectRetainedImportDependencies(workspace, undefined);
    ensureVitePlusBootstrap(workspace, undefined, retained);
    expect(readJson(path.join(tmpDir, 'package.json')).devDependencies).toMatchObject({
      tsdown: '^0.23.0',
    });
  });

  it.each([
    { config: '.', root: 'tsdown', library: umd, kept: false },
    { config: 'packages/library', root: umd, library: 'tsdown', kept: false },
    {
      config: 'packages/library',
      root: 'tsdown -c packages/library/tsdown.config.json',
      library: 'tsdown',
      kept: true,
    },
    { config: '.', root: 'tsdown', kept: false },
    { config: '.', root: `tsdown && ${umd}`, kept: true },
    { config: '.', root: 'node node_modules/.bin/tsdown -c tsdown.config.json', kept: true },
  ])('finishes in one run: $config JSON, root `$root`, library `$library`', (testCase) => {
    const { config, root, library, kept } = testCase;
    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.npm);
    const devDependencies = { tsdown: '^0.23.0' };
    writePkgAt(tmpDir, { name: 'root', scripts: { build: root }, devDependencies });
    if (library) {
      const pkg = { name: 'library', scripts: { build: library }, devDependencies };
      writePkgAt(path.join(tmpDir, 'packages/library'), pkg);
      workspace.packages = [{ name: 'library', path: 'packages/library' }];
    }
    const jsonConfig = path.join(tmpDir, config, 'tsdown.config.json');
    fs.writeFileSync(jsonConfig, '{ "minify": true }');
    const readTree = () =>
      new Map(
        fs.readdirSync(tmpDir, { recursive: true, encoding: 'utf8' }).flatMap((file) => {
          const filePath = path.join(tmpDir, file);
          return fs.statSync(filePath).isFile() ? [[file, fs.readFileSync(filePath, 'utf8')]] : [];
        }),
      );

    if (library) {
      rewriteMonorepo(workspace, true, true);
    } else {
      rewriteStandaloneProject(tmpDir, workspace, true, true);
    }
    expect(fs.existsSync(jsonConfig)).toBe(kept);
    const migrated = readTree();
    const retained = collectRetainedImportDependencies(workspace, undefined);
    finalizeCoreMigrationForExistingVitePlus(workspace, true);
    ensureVitePlusBootstrap(workspace, undefined, retained);
    expect(readTree()).toEqual(migrated);
  });
});

describe('runtime oxfmt scripts in a workspace', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-runtime-oxfmt-scripts-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // A root `vite-plus` can put `vp` on PATH in the monorepo, which hides a
  // rewritten `vp fmt` when the subpackage is used on its own.
  it('keeps a runtime oxfmt script in a subpackage and still rewrites a devDependency-only one', () => {
    writePkgAt(tmpDir, {
      name: 'root',
      private: true,
      workspaces: ['packages/*'],
      devDependencies: { 'vite-plus': 'latest' },
    });
    writePkgAt(path.join(tmpDir, 'packages/formatter'), {
      name: 'formatter',
      dependencies: { oxfmt: '^0.30.0' },
      scripts: { format: 'oxfmt .' },
    });
    writePkgAt(path.join(tmpDir, 'packages/app'), {
      name: 'app',
      devDependencies: { oxfmt: '^0.30.0' },
      scripts: { format: 'oxfmt .' },
    });
    const workspace = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: [
        { name: 'formatter', path: 'packages/formatter' },
        { name: 'app', path: 'packages/app' },
      ],
    };

    rewriteMonorepo(workspace, true, true);

    const formatter = readJson(path.join(tmpDir, 'packages/formatter/package.json'));
    expect(formatter.scripts).toEqual({ format: 'oxfmt .' });
    expect(formatter.dependencies).toEqual({ oxfmt: '^0.30.0' });
    expect(formatter).not.toHaveProperty(['devDependencies', 'vite-plus']);

    const app = readJson(path.join(tmpDir, 'packages/app/package.json'));
    expect(app.scripts).toEqual({ format: 'vp fmt .' });
    expect(app.devDependencies).toEqual({ 'vite-plus': 'catalog:' });
  });
});

describe('runtime tools keep their standalone configs', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-runtime-tool-configs-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // The kept `tsdown`, `oxlint`, or `oxfmt` script still reads the standalone config.
  it.each([
    ['tsdown', 'tsdown.config.ts', "export default { entry: ['src/index.ts'] };\n"],
    ['tsdown', 'tsdown.config.json', '{ "entry": ["src/index.ts"] }\n'],
    ['oxlint', '.oxlintrc.json', '{ "rules": { "eqeqeq": "error" } }\n'],
    ['oxfmt', '.oxfmtrc.json', '{ "printWidth": 120 }\n'],
  ])('keeps %s config %s when the tool is a runtime dependency', (tool, filename, content) => {
    writePkgAt(tmpDir, {
      name: 'library',
      dependencies: { [tool]: '*' },
      devDependencies: { vite: '^7.0.0' },
    });
    fs.writeFileSync(path.join(tmpDir, filename), content);

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    expect(fs.readFileSync(path.join(tmpDir, filename), 'utf8')).toBe(content);
    const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
    const viteConfig = fs.existsSync(viteConfigPath) ? fs.readFileSync(viteConfigPath, 'utf8') : '';
    expect(viteConfig).not.toContain('src/index.ts');
    expect(viteConfig).not.toContain('eqeqeq');
    expect(viteConfig).not.toContain('printWidth');
    expect(viteConfig).not.toContain('tsdown.config');
  });

  it.each([
    ['tsdown', 'tsdown.config.json', '{ "entry": ["src/index.ts"] }\n', 'src/index.ts'],
    ['oxlint', '.oxlintrc.json', '{ "rules": { "eqeqeq": "error" } }\n', 'eqeqeq'],
    ['oxfmt', '.oxfmtrc.json', '{ "printWidth": 120 }\n', 'printWidth'],
  ])(
    'merges %s config %s when the tool is only a devDependency',
    (tool, filename, content, merged) => {
      writePkgAt(tmpDir, { name: 'app', devDependencies: { [tool]: '*', vite: '^7.0.0' } });
      fs.writeFileSync(path.join(tmpDir, filename), content);

      rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

      expect(fs.existsSync(path.join(tmpDir, filename))).toBe(false);
      expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(merged);
    },
  );

  it('keeps a runtime tsdown config in an existing Vite+ project', () => {
    writePkgAt(tmpDir, {
      name: 'library',
      optionalDependencies: { tsdown: '*' },
      devDependencies: { 'vite-plus': 'latest' },
    });
    const tsdownConfig =
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({});\n";
    fs.writeFileSync(path.join(tmpDir, 'tsdown.config.ts'), tsdownConfig);

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    expect(finalizeCoreMigrationForExistingVitePlus(workspaceInfo, true)).toMatchObject({
      tsdownConfig: false,
    });

    expect(fs.readFileSync(path.join(tmpDir, 'tsdown.config.ts'), 'utf8')).toBe(tsdownConfig);
    expect(fs.existsSync(path.join(tmpDir, 'vite.config.ts'))).toBe(false);
  });

  it.each<[string, string, Array<string>, (workspaceInfo: WorkspaceInfo) => void]>([
    [
      'a standalone project',
      'vite',
      [],
      (workspaceInfo) => rewriteStandaloneProject(tmpDir, workspaceInfo, true, true),
    ],
    [
      'a workspace',
      'vite',
      ['packages/app'],
      (workspaceInfo) => rewriteMonorepo(workspaceInfo, true, true),
    ],
    [
      'an existing Vite+ workspace',
      'vite-plus',
      ['packages/app'],
      (workspaceInfo) => finalizeCoreMigrationForExistingVitePlus(workspaceInfo, true),
    ],
  ])('leaves a package outside %s unchanged', (_name, tool, packages, migrate) => {
    const source = "import { format } from 'oxfmt';\n";
    const covered = ['.', ...packages];
    for (const dir of [...covered, 'fixtures']) {
      writePkgAt(path.join(tmpDir, dir), { devDependencies: { [tool]: '*', oxfmt: '*' } });
      fs.writeFileSync(path.join(tmpDir, dir, 'format.ts'), source);
    }
    const manifest = fs.readFileSync(path.join(tmpDir, 'fixtures/package.json'), 'utf8');

    migrate({
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      packages: packages.map((dir) => ({ name: path.basename(dir), path: dir })),
    });

    expect(fs.readFileSync(path.join(tmpDir, 'fixtures/package.json'), 'utf8')).toBe(manifest);
    expect(fs.readFileSync(path.join(tmpDir, 'fixtures/format.ts'), 'utf8')).toBe(source);
    for (const dir of covered) {
      expect(fs.readFileSync(path.join(tmpDir, dir, 'format.ts'), 'utf8')).toBe(
        source.replace('oxfmt', 'vite-plus/fmt'),
      );
    }
  });

  it('keeps a runtime oxfmt command in a standalone lint-staged config', () => {
    writePkgAt(tmpDir, {
      name: 'library',
      scripts: { format: 'oxfmt' },
      dependencies: { oxfmt: '*' },
      devDependencies: { 'lint-staged': '^16.2.7', vite: '^7.0.0' },
    });
    fs.writeFileSync(
      path.join(tmpDir, '.lintstagedrc.json'),
      JSON.stringify({ '*.ts': 'oxfmt', '*.js': 'oxlint --fix' }),
    );

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), false, true);

    expect(readJson(path.join(tmpDir, 'package.json')).scripts).toEqual({ format: 'oxfmt' });
    expect(fs.existsSync(path.join(tmpDir, '.lintstagedrc.json'))).toBe(false);
    const viteConfig = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toContain('"*.ts": "oxfmt"');
    expect(viteConfig).toContain('"*.js": "vp lint --fix"');
  });
});

describe('rewriteEslintPackageJson', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-eslint-cleanup-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writePkg(pkg: JsonObject): string {
    const pkgPath = path.join(tmpDir, 'package.json');
    fs.writeFileSync(pkgPath, JSON.stringify(pkg));
    return pkgPath;
  }

  function writeWorkspaceFile(filename: string, content: string): string {
    const filePath = path.join(tmpDir, filename);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
    return filePath;
  }

  function writePackages(manifests: Record<string, Record<string, string>>): void {
    for (const [dir, devDependencies] of Object.entries(manifests)) {
      writeWorkspaceFile(`${dir}/package.json`, JSON.stringify({ devDependencies }));
    }
  }

  function installPackage(name: string, manifest: JsonObject = {}, dir = '.'): void {
    writeWorkspaceFile(
      `${dir}/node_modules/${name}/package.json`,
      JSON.stringify({ name, version: '1.0.0', ...manifest }),
    );
  }

  // Each project maps `#lint` to another plugin.
  function writeImportMaps(plugins: Record<string, string>): Array<string> {
    return Object.entries(plugins).map(([dir, plugin]) => {
      writeWorkspaceFile(`node_modules/${plugin}/package.json`, JSON.stringify({ name: plugin }));
      writeWorkspaceFile(`node_modules/${plugin}/index.js`, '');
      return writeWorkspaceFile(
        `${dir}/package.json`,
        JSON.stringify({
          imports: { '#lint': plugin },
          devDependencies: { [plugin]: '^1.0.0', 'eslint-plugin-unused': '^1.0.0' },
        }),
      );
    });
  }

  it('removes eslint, eslint-plugin-*, eslint-config-*, typescript-eslint, @typescript-eslint/*', () => {
    const pkgPath = writePkg({
      devDependencies: {
        eslint: '^9.0.0',
        'eslint-plugin-vue': '^10.0.0',
        'eslint-plugin-react': '^7.0.0',
        'eslint-config-airbnb': '^19.0.0',
        'typescript-eslint': '^8.0.0',
        '@typescript-eslint/parser': '^8.0.0',
        '@typescript-eslint/eslint-plugin': '^8.0.0',
        vite: '^7.0.0',
      },
      dependencies: {
        'eslint-plugin-import': '^2.0.0',
        vue: '^3.5.0',
      },
    });
    rewriteEslintPackageJson(pkgPath);
    const pkg = readJson(pkgPath);
    expect(pkg.devDependencies).toEqual({ vite: '^7.0.0' });
    expect(pkg.dependencies).toEqual({ 'eslint-plugin-import': '^2.0.0', vue: '^3.5.0' });
  });

  it('removes scoped ESLint plugin/config packages (e.g. @vue/eslint-config-typescript)', () => {
    const pkgPath = writePkg({
      devDependencies: {
        '@vue/eslint-config-typescript': '^13.0.0',
        '@nuxt/eslint-config': '^0.5.0',
        '@stylistic/eslint-plugin': '^2.0.0',
        '@stylistic/eslint-plugin-ts': '^2.0.0',
        '@vitest/eslint-plugin': '^1.0.0',
        keepme: '^1.0.0',
      },
    });
    rewriteEslintPackageJson(pkgPath);
    const pkg = readJson(pkgPath);
    expect(pkg.devDependencies).toEqual({ keepme: '^1.0.0' });
  });

  it('removes @eslint/*, @eslint-community/*, and @angular-eslint/* scope packages', () => {
    const pkgPath = writePkg({
      devDependencies: {
        eslint: '^9.0.0',
        '@eslint/js': '^9.0.0',
        '@eslint/eslintrc': '^3.0.0',
        '@eslint/compat': '^1.0.0',
        '@eslint-community/eslint-utils': '^4.0.0',
        '@eslint-community/regexpp': '^4.0.0',
        '@angular-eslint/template-parser': '^18.0.0',
        '@angular-eslint/builder': '^18.0.0',
        keepme: '^1.0.0',
      },
    });
    rewriteEslintPackageJson(pkgPath);
    const pkg = readJson(pkgPath);
    expect(pkg.devDependencies).toEqual({ keepme: '^1.0.0' });
  });

  it('removes ESLint formatter and helper packages', () => {
    const pkgPath = writePkg({
      devDependencies: {
        eslint: '^9.0.0',
        'eslint-formatter-pretty': '^6.0.0',
        'eslint-formatter-gitlab': '^5.0.0',
        eslintrc: '^2.0.0',
        'eslint-utils': '^3.0.0',
        'eslint-visitor-keys': '^4.0.0',
        'eslint-scope': '^8.0.0',
        'eslint-define-config': '^2.0.0',
        'eslint-doc-generator': '^2.0.0',
        keepme: '^1.0.0',
      },
    });
    rewriteEslintPackageJson(pkgPath);
    const pkg = readJson(pkgPath);
    expect(pkg.devDependencies).toEqual({ keepme: '^1.0.0' });
  });

  it('does NOT remove framework-ESLint integrations (e.g. @nuxt/eslint) — those short-circuit migration upstream', () => {
    // The skip path in `bin.ts` prevents `rewriteEslintPackageJson` from
    // being called when `@nuxt/eslint` is present, so this function
    // doesn't need to (and shouldn't) know about it.
    const pkgPath = writePkg({
      devDependencies: {
        eslint: '^9.0.0',
        '@nuxt/eslint': '^1.0.0',
      },
    });
    rewriteEslintPackageJson(pkgPath);
    const pkg = readJson(pkgPath);
    expect(pkg.devDependencies).toEqual({ '@nuxt/eslint': '^1.0.0' });
  });

  it('preserves reusable @typescript-eslint/* AST libraries (utils, typescript-estree, etc.)', () => {
    const pkgPath = writePkg({
      devDependencies: {
        eslint: '^9.0.0',
        '@typescript-eslint/parser': '^8.0.0',
        '@typescript-eslint/eslint-plugin': '^8.0.0',
        '@typescript-eslint/rule-tester': '^8.0.0',
        '@typescript-eslint/utils': '^8.0.0',
        '@typescript-eslint/typescript-estree': '^8.0.0',
        '@typescript-eslint/scope-manager': '^8.0.0',
        '@typescript-eslint/types': '^8.0.0',
        vite: '^7.0.0',
      },
    });
    rewriteEslintPackageJson(pkgPath);
    const pkg = readJson(pkgPath);
    expect(pkg.devDependencies).toEqual({
      '@typescript-eslint/utils': '^8.0.0',
      '@typescript-eslint/typescript-estree': '^8.0.0',
      '@typescript-eslint/scope-manager': '^8.0.0',
      '@typescript-eslint/types': '^8.0.0',
      vite: '^7.0.0',
    });
  });

  it('removes @types/<X> packages symmetrically with their runtime counterparts', () => {
    const pkgPath = writePkg({
      devDependencies: {
        eslint: '^9.0.0',
        '@types/eslint': '^9.0.0',
        '@types/eslint-plugin-foo': '^1.0.0',
        '@types/eslint-config-bar': '^1.0.0',
        // Type-only counterpart of an ESLint plugin should also go.
        '@types/eslint-scope': '^3.0.0',
        // Unrelated @types should stay.
        '@types/node': '^22.0.0',
      },
    });
    rewriteEslintPackageJson(pkgPath);
    const pkg = readJson(pkgPath);
    expect(pkg.devDependencies).toEqual({ '@types/node': '^22.0.0' });
  });

  // An ESLint plugin package tests its rules with the ESLint its consumers provide.
  it('keeps ESLint packages that the project also declares at runtime', () => {
    const pkg = {
      peerDependencies: { eslint: '>=9' },
      optionalDependencies: { '@typescript-eslint/parser': '^8.0.0' },
      devDependencies: {
        eslint: '^9.0.0',
        '@typescript-eslint/parser': '^8.0.0',
        'eslint-plugin-vue': '^10.0.0',
        vite: '^7.0.0',
      },
    };
    const pkgPath = writePkg(pkg);
    rewriteEslintPackageJson(pkgPath);
    expect(readJson(pkgPath)).toEqual({
      ...pkg,
      devDependencies: {
        eslint: '^9.0.0',
        '@typescript-eslint/parser': '^8.0.0',
        vite: '^7.0.0',
      },
    });
  });

  it('keeps @types/eslint while the project declares eslint at runtime', () => {
    const pkg = {
      peerDependencies: { eslint: '>=9' },
      devDependencies: { eslint: '^9.0.0', '@types/eslint': '^9.0.0' },
    };
    const pkgPath = writePkg(pkg);
    rewriteEslintPackageJson(pkgPath);
    expect(readJson(pkgPath)).toEqual(pkg);
  });

  it('deletes the dependency field entirely when our cleanup emptied it', () => {
    const pkgPath = writePkg({
      devDependencies: {
        eslint: '^9.0.0',
        'eslint-plugin-import': '^2.0.0',
      },
      dependencies: { 'eslint-config-airbnb': '^19.0.0' },
    });
    rewriteEslintPackageJson(pkgPath);
    const pkg = readJson(pkgPath);
    expect(pkg.devDependencies).toBeUndefined();
    expect(pkg.dependencies).toEqual({ 'eslint-config-airbnb': '^19.0.0' });
  });

  it('preserves unrelated dependencies (e.g. @vitejs/plugin-vue, vue, vite, @nuxt/kit)', () => {
    const pkgPath = writePkg({
      devDependencies: {
        eslint: '^9.0.0',
        '@vitejs/plugin-vue': '^6.0.0',
        '@vue/runtime-core': '^3.5.0',
        '@nuxt/kit': '^3.13.0',
        vite: '^7.0.0',
      },
    });
    rewriteEslintPackageJson(pkgPath);
    const pkg = readJson(pkgPath);
    expect(pkg.devDependencies).toEqual({
      '@vitejs/plugin-vue': '^6.0.0',
      '@vue/runtime-core': '^3.5.0',
      '@nuxt/kit': '^3.13.0',
      vite: '^7.0.0',
    });
  });

  it('no-ops when package.json has no eslint-ecosystem deps', () => {
    const pkgPath = writePkg({
      devDependencies: { vite: '^7.0.0' },
    });
    const before = fs.readFileSync(pkgPath, 'utf8');
    rewriteEslintPackageJson(pkgPath);
    const after = fs.readFileSync(pkgPath, 'utf8');
    expect(after).toBe(before);
  });

  it('preserves packages referenced in lint.jsPlugins (so the generated config still loads)', () => {
    // When @oxlint/migrate translates a real ESLint plugin into a
    // lint.jsPlugins reference, Oxlint will `import()` the package at
    // lint time. If we strip it from package.json the lint config we
    // just generated is invalidated. The preserved set guards
    // against that.
    const pkgPath = writePkg({
      devDependencies: {
        eslint: '^9.0.0',
        'eslint-plugin-vue': '^10.0.0',
        'eslint-plugin-import-x': '^4.0.0',
        'eslint-plugin-react': '^7.37.0',
        '@stylistic/eslint-plugin': '^2.0.0',
        '@typescript-eslint/parser': '^8.0.0',
        vite: '^7.0.0',
      },
    });
    rewriteEslintPackageJson(
      pkgPath,
      new Set(['eslint-plugin-vue', 'eslint-plugin-import-x', '@stylistic/eslint-plugin']),
    );
    const pkg = readJson(pkgPath);
    expect(pkg.devDependencies).toEqual({
      // Preserved (in jsPlugins set, so Oxlint will load them):
      'eslint-plugin-vue': '^10.0.0',
      'eslint-plugin-import-x': '^4.0.0',
      '@stylistic/eslint-plugin': '^2.0.0',
      // Removed (no jsPlugins reference, normal cleanup):
      // 'eslint': stripped
      // 'eslint-plugin-react': stripped
      // '@typescript-eslint/parser': stripped
      vite: '^7.0.0',
    });
  });

  it('preserved names override every cleanup pattern (named, prefix, scope, regex)', () => {
    // Stress-test each branch of isEslintEcosystemDep against the
    // preserve set so a future contributor adding a new cleanup branch
    // can't accidentally bypass the carve-out.
    const pkgPath = writePkg({
      devDependencies: {
        eslint: '^9.0.0', // named match in ESLINT_ECOSYSTEM_NAMES
        'eslint-plugin-foo': '^1.0.0', // prefix match
        '@eslint/js': '^9.0.0', // scope match
        '@scope/eslint-plugin-bar': '^1.0.0', // scoped regex match
        keepme: '^1.0.0',
      },
    });
    rewriteEslintPackageJson(
      pkgPath,
      new Set(['eslint', 'eslint-plugin-foo', '@eslint/js', '@scope/eslint-plugin-bar']),
    );
    const pkg = readJson(pkgPath);
    expect(pkg.devDependencies).toEqual({
      eslint: '^9.0.0',
      'eslint-plugin-foo': '^1.0.0',
      '@eslint/js': '^9.0.0',
      '@scope/eslint-plugin-bar': '^1.0.0',
      keepme: '^1.0.0',
    });
  });

  it('preserves only the names that the caller passes', () => {
    // Sanity: an empty preserve set behaves identically to the default
    // (no carve-out), so the new parameter can't accidentally weaken
    // the cleanup for existing callers.
    const pkgPath = writePkg({
      devDependencies: {
        eslint: '^9.0.0',
        'eslint-plugin-foo': '^1.0.0',
        vite: '^7.0.0',
      },
    });
    rewriteEslintPackageJson(pkgPath, new Set());
    const pkg = readJson(pkgPath);
    expect(pkg.devDependencies).toEqual({ vite: '^7.0.0' });
  });

  it('keeps ESLint packages that files other than ESLint configs import', async () => {
    const pkgPath = writePkg({
      devDependencies: { eslint: '^9.0.0', '@eslint/js': '^9.0.0', 'typescript-eslint': '^8.0.0' },
    });
    fs.writeFileSync(
      path.join(tmpDir, 'eslint.config.js'),
      "import js from '@eslint/js';\nimport tseslint from 'typescript-eslint';\n",
    );
    const pluginDir = path.join(tmpDir, 'packages/plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({
        devDependencies: {
          '@types/eslint': '^9.0.0',
          '@typescript-eslint/rule-tester': '^8.0.0',
          eslint: '^9.0.0',
          'eslint-plugin-import': '^2.0.0',
        },
      }),
    );
    fs.writeFileSync(
      path.join(pluginDir, 'eslint.config.js'),
      "import importPlugin from 'eslint-plugin-import';\n",
    );
    fs.writeFileSync(
      path.join(pluginDir, 'rule.test.ts'),
      "import type { Rule } from 'eslint';\nimport { RuleTester } from '@typescript-eslint/rule-tester';\n",
    );
    const report = createMigrationReport();

    await migrateEslintToOxlint(
      tmpDir,
      false,
      undefined,
      [{ name: 'plugin', path: 'packages/plugin' }],
      { silent: true, report },
    );

    expect(readJson(pkgPath).devDependencies).toBeUndefined();
    expect(readJson(path.join(pluginDir, 'package.json')).devDependencies).toEqual({
      '@types/eslint': '^9.0.0',
      '@typescript-eslint/rule-tester': '^8.0.0',
      eslint: '^9.0.0',
    });
    expect(report.warnings).toEqual([
      expect.stringMatching(
        /^Kept devDependencies in .*plugin\/package\.json .*: eslint \(.*\), @types\/eslint \(.*\), @typescript-eslint\/rule-tester \(.*rule\.test\.ts\)\./,
      ),
    ]);
  });

  it.each([
    { type: '*.json', result: 'covers it', kept: true },
    { type: '*.yml', result: 'covers some of the files', kept: true },
    { type: '*.css', result: 'does not cover it', kept: false },
    { type: '*.md', result: 'cannot be loaded', kept: true },
  ])('handles a rule for $type if the ESLint config $result', async ({ type, kept }) => {
    const pattern = type.replace(/\w+$/, '{ts,$&}');
    const pkg = {
      scripts: { lint: 'eslint .' },
      devDependencies: { eslint: '^9.0.0', 'eslint-plugin-jsonc': '^2.0.0' },
      'lint-staged': { [pattern]: ['eslint --fix'], '*.vue': 'eslint --fix' },
    };
    const pkgPath = writePkg(pkg);
    const configPath = path.join(tmpDir, 'eslint.config.js');
    fs.writeFileSync(
      configPath,
      "export default [{ files: ['src/locales/*.yml'] }, { files: ['**/*.js'] }];\n",
    );
    installPackage('eslint');
    writeWorkspaceFile(
      'node_modules/eslint/bin/eslint.js',
      "console.log({ 'file.json': '{}', 'file.md': process.exit }[process.argv[3]]?.(2));",
    );
    const report = createMigrationReport();

    await migrateEslintToOxlint(tmpDir, false, undefined, undefined, { silent: true, report });

    const converted = 'vp lint --no-error-on-unmatched-pattern --fix';
    expect(readJson(pkgPath)).toEqual({
      scripts: { lint: 'vp lint .' },
      ...(kept && { devDependencies: pkg.devDependencies }),
      'lint-staged': { [pattern]: [kept ? 'eslint --fix' : converted], '*.vue': converted },
    });
    expect(fs.existsSync(configPath)).toBe(kept);
    expect(report.warnings).toEqual(
      kept
        ? [
            `Kept eslint and its config for package.json lint-staged "${pattern}", because vp lint does not support ${type} files.`,
          ]
        : [],
    );
  });

  it.each([
    ['pnpm exec eslint .', 'pnpm exec eslint .'],
    ['eslint src && npx eslint test', 'vp lint src && npx eslint test'],
  ])('keeps eslint and its config for %j', async (command, script) => {
    const devDependencies = { eslint: '^9.0.0', 'eslint-plugin-jsonc': '^2.0.0' };
    const pkgPath = writePkg({
      scripts: { lint: command },
      devDependencies,
      'lint-staged': { '*.ts': 'npx eslint --fix' },
    });
    const configPath = path.join(tmpDir, 'eslint.config.js');
    fs.writeFileSync(configPath, 'export default [];\n');
    const report = createMigrationReport();

    await migrateEslintToOxlint(tmpDir, false, undefined, undefined, { silent: true, report });

    expect(readJson(pkgPath)).toEqual({
      scripts: { lint: script },
      devDependencies,
      'lint-staged': { '*.ts': 'npx eslint --fix' },
    });
    expect(fs.existsSync(configPath)).toBe(true);
    expect(report.warnings).toEqual(
      ['scripts "lint"', 'lint-staged "*.ts"'].map(
        (name) =>
          `Kept eslint and its config for package.json ${name}, because vp lint does not automatically replace eslint in this command.`,
      ),
    );
  });

  it.each([
    'eslint-plugin-acme/oxlint',
    './node_modules/eslint-plugin-acme/dist/index.js',
    'file:///repo/node_modules/.pnpm/eslint-plugin-acme@1.0.0/node_modules/eslint-plugin-acme/index.js',
    './import-map.js',
    './import-map.cjs',
    './lint/path.js',
  ])('keeps the package that jsPlugins loads as %s', async (specifier) => {
    const pkgPath = writePkg({
      imports: { '#acme': 'eslint-plugin-acme' },
      devDependencies: { eslint: '^9.0.0', 'eslint-plugin-acme': '^1.0.0' },
    });
    fs.mkdirSync(path.join(tmpDir, 'lint'));
    fs.writeFileSync(path.join(tmpDir, 'import-map.js'), "export { default } from '#acme';\n");
    fs.writeFileSync(path.join(tmpDir, 'import-map.cjs'), "module.exports = require('#acme');\n");
    fs.writeFileSync(
      path.join(tmpDir, 'lint/path.js'),
      "export { default } from '../node_modules/eslint-plugin-acme/index.js';\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, '.oxlintrc.json'),
      JSON.stringify({ jsPlugins: [specifier] }),
    );
    installPackage('eslint-plugin-acme');

    await migrateEslintToOxlint(tmpDir, false, undefined, undefined, { silent: true });

    expect(readJson(pkgPath).devDependencies).toEqual({ 'eslint-plugin-acme': '^1.0.0' });
  });

  it.each([
    ['', true],
    [' before the dependencies are installed', false],
  ])(
    'keeps the packages that jsPlugins loads through an import map%s',
    async (_when, installed) => {
      const pkgPath = writePkg({
        imports: {
          '#acme': 'eslint-plugin-acme',
          '#linked': { node: '@acme/eslint-plugin/oxlint' },
          '#local': './lint.js',
        },
        devDependencies: {
          '@acme/eslint-plugin': 'file:./tools/lint',
          eslint: '^9.0.0',
          'eslint-plugin-acme': '^1.0.0',
          'eslint-plugin-unused': '^1.0.0',
        },
      });
      if (installed) {
        for (const [dir, name] of [
          ['node_modules/eslint-plugin-acme', 'eslint-plugin-acme'],
          ['node_modules/eslint-plugin-unused', 'eslint-plugin-unused'],
          ['tools/lint', '@acme/eslint-plugin'],
        ]) {
          fs.mkdirSync(path.join(tmpDir, dir), { recursive: true });
          fs.writeFileSync(path.join(tmpDir, dir, 'package.json'), JSON.stringify({ name }));
          fs.writeFileSync(path.join(tmpDir, dir, 'index.js'), '');
          fs.writeFileSync(path.join(tmpDir, dir, 'oxlint.js'), '');
        }
        fs.mkdirSync(path.join(tmpDir, 'node_modules/@acme'));
        fs.symlinkSync(
          path.join(tmpDir, 'tools/lint'),
          path.join(tmpDir, 'node_modules/@acme/eslint-plugin'),
          'junction',
        );
      }
      fs.writeFileSync(path.join(tmpDir, 'lint.js'), '');
      fs.writeFileSync(
        path.join(tmpDir, '.oxlintrc.json'),
        JSON.stringify({
          jsPlugins: ['#acme', '#local'],
          overrides: [{ files: ['*.js'], jsPlugins: [{ name: 'linked', specifier: '#linked' }] }],
        }),
      );

      await migrateEslintToOxlint(tmpDir, false, undefined, undefined, { silent: true });

      expect(readJson(pkgPath).devDependencies).toEqual({
        // The peers of the plugins are unknown before an install.
        ...(!installed && { eslint: '^9.0.0' }),
        '@acme/eslint-plugin': 'file:./tools/lint',
        'eslint-plugin-acme': '^1.0.0',
      });
    },
  );

  it.each([
    ['the root', '.', 'eslint-plugin-kumo'],
    ['the root, through an import map', '.', '#lint'],
    ['a workspace package', 'packages/a', 'eslint-plugin-kumo'],
    ['a workspace package, through an import map', 'packages/a', '#lint'],
  ])('keeps the JS plugin of a base config of %s before an install', async (_, dir, specifier) => {
    writePkg({ devDependencies: { eslint: '^9.0.0' } });
    const pkgPath = writeWorkspaceFile(
      `${dir}/package.json`,
      JSON.stringify({
        imports: { '#lint': { node: 'eslint-plugin-kumo/oxlint' } },
        devDependencies: {
          eslint: '^9.0.0',
          'eslint-plugin-kumo': '^1.0.0',
          'eslint-plugin-unused': '^1.0.0',
        },
      }),
    );
    writeWorkspaceFile('eslint.config.js', 'export default [];');
    writeWorkspaceFile(`${dir}/.oxlintrc.json`, JSON.stringify({ extends: ['./config/a.json'] }));
    writeWorkspaceFile(`${dir}/config/a.json`, JSON.stringify({ extends: ['./b.json'] }));
    writeWorkspaceFile(`${dir}/config/b.json`, JSON.stringify({ jsPlugins: [specifier] }));

    await migrateEslintToOxlint(tmpDir, false, undefined, [{ name: 'a', path: 'packages/a' }], {
      silent: true,
    });

    // The peers of the plugin are unknown, so `eslint` stays.
    expect(readJson(pkgPath).devDependencies).toEqual({
      eslint: '^9.0.0',
      'eslint-plugin-kumo': '^1.0.0',
    });
    expect(fs.existsSync(path.join(tmpDir, 'eslint.config.js'))).toBe(false);
  });

  describe('with a JS plugin that has peer dependencies', () => {
    const packages = [
      { name: 'a', path: 'packages/a' },
      { name: 'b', path: 'packages/b' },
    ];

    async function migrate(...dirs: Array<string>) {
      const report = createMigrationReport();
      await migrateEslintToOxlint(tmpDir, false, undefined, packages, { silent: true, report });
      expect(report.warnings).toEqual([]);
      return {
        devDependencies: dirs.map(
          (dir) => readJson(path.join(tmpDir, dir, 'package.json')).devDependencies,
        ),
        eslintPeers: report.eslintPeers,
      };
    }

    it('keeps a required peer in the package that declares the plugin', async () => {
      writePackages({
        '.': { eslint: '9.39.5' },
        'packages/a': {
          '@typescript-eslint/eslint-plugin': '^8.0.0',
          '@types/eslint': '^9.0.0',
          eslint: '9.39.5',
          'eslint-plugin-kumo': '^1.0.0',
        },
        'packages/b': { eslint: '9.39.5' },
      });
      writeWorkspaceFile(
        'packages/a/.oxlintrc.json',
        JSON.stringify({ jsPlugins: ['eslint-plugin-kumo'] }),
      );
      installPackage(
        'eslint-plugin-kumo',
        {
          peerDependencies: { '@typescript-eslint/eslint-plugin': '^8.0.0', eslint: '^9.0.0' },
          peerDependenciesMeta: { '@typescript-eslint/eslint-plugin': { optional: true } },
        },
        'packages/a',
      );

      await expect(migrate('.', 'packages/a', 'packages/b')).resolves.toEqual({
        devDependencies: [
          undefined,
          { eslint: '9.39.5', 'eslint-plugin-kumo': '^1.0.0' },
          undefined,
        ],
        eslintPeers: [
          { dir: path.join(tmpDir, 'packages/a'), name: 'eslint', plugins: ['eslint-plugin-kumo'] },
        ],
      });
    });

    it.each([
      ['the root', '.', 'packages/b'],
      ['another package if the root does not list it', 'packages/b', '.'],
    ])('keeps a required peer of %s', async (_, supplier, other) => {
      writePackages({
        '.': {},
        'packages/a': { 'eslint-plugin-kumo': '^1.0.0' },
        'packages/b': supplier === '.' ? { eslint: '^9.0.0' } : {},
        [supplier]: { eslint: '^9.0.0' },
      });
      writeWorkspaceFile(
        'packages/a/.oxlintrc.json',
        JSON.stringify({ jsPlugins: ['eslint-plugin-kumo'] }),
      );
      installPackage('eslint-plugin-kumo', { peerDependencies: { eslint: '^9.0.0' } });

      const { devDependencies } = await migrate(supplier, other);
      expect(devDependencies[0]).toEqual({ eslint: '^9.0.0' });
      expect(devDependencies[1] ?? {}).toEqual({});
    });

    it('keeps the required peers of a required peer', async () => {
      writePackages({
        '.': {
          '@typescript-eslint/parser': '^8.0.0',
          eslint: '^9.0.0',
          'eslint-config-acme': '^1.0.0',
          'eslint-plugin-kumo': '^1.0.0',
        },
      });
      writeWorkspaceFile('.oxlintrc.json', JSON.stringify({ jsPlugins: ['eslint-plugin-kumo'] }));
      installPackage('eslint-plugin-kumo', {
        peerDependencies: { '@typescript-eslint/parser': '^8.0.0', typescript: '*' },
      });
      installPackage('@typescript-eslint/parser', {
        peerDependencies: { '@typescript-eslint/parser': '*', eslint: '^9.0.0' },
      });

      const { devDependencies, eslintPeers } = await migrate('.');
      expect(devDependencies).toEqual([
        {
          '@typescript-eslint/parser': '^8.0.0',
          eslint: '^9.0.0',
          'eslint-plugin-kumo': '^1.0.0',
        },
      ]);
      expect(eslintPeers.map(({ name, plugins }) => [name, plugins])).toEqual([
        ['@typescript-eslint/parser', ['eslint-plugin-kumo']],
        ['eslint', ['eslint-plugin-kumo']],
      ]);
    });

    it.each([
      ['has only optional peers', { eslint: '^9.0.0' }, { eslint: { optional: true } }, false],
      ['has no peers', undefined, undefined, false],
      ['is not installed', undefined, undefined, true],
    ])('for a plugin that %s', async (_, peerDependencies, peerDependenciesMeta, keepsEslint) => {
      writePackages({ '.': { eslint: '^9.0.0', 'eslint-plugin-kumo': '^1.0.0' } });
      writeWorkspaceFile(
        'vite.config.ts',
        "import kumo from 'vite-plugin-kumo';\nexport default { plugins: [kumo()], lint: { jsPlugins: ['eslint-plugin-kumo'] } };",
      );
      if (!keepsEslint) {
        installPackage('eslint-plugin-kumo', {
          ...(peerDependencies && { peerDependencies }),
          ...(peerDependenciesMeta && { peerDependenciesMeta }),
        });
      }

      await expect(migrate('.')).resolves.toMatchObject({
        devDependencies: [
          { ...(keepsEslint && { eslint: '^9.0.0' }), 'eslint-plugin-kumo': '^1.0.0' },
        ],
        eslintPeers: keepsEslint ? [{ name: 'eslint', plugins: ['eslint-plugin-kumo'] }] : [],
      });
    });

    it.each([
      ['an ES module', "export { default } from 'eslint-plugin-kumo';", true],
      ['a CommonJS file', "module.exports = require('eslint-plugin-kumo');", true],
      ['a plugin that is not installed', "export { default } from 'eslint-plugin-kumo';", false],
    ])('keeps a plugin that a local file re-exports: %s', async (_, source, isInstalled) => {
      const kumo = { eslint: '^9.0.0', 'eslint-plugin-kumo': '^1.0.0' };
      const devDependencies = { ...kumo, 'eslint-plugin-unused': '^1.0.0' };
      writePackages({ '.': {}, 'packages/a': devDependencies, 'packages/b': devDependencies });
      writeWorkspaceFile(
        'packages/a/.oxlintrc.json',
        JSON.stringify({ jsPlugins: ['./lint/plugin.js'] }),
      );
      writeWorkspaceFile(
        'packages/b/vite.config.ts',
        "export default { lint: { jsPlugins: ['./lint/plugin.js'] } };",
      );
      for (const dir of ['packages/a', 'packages/b']) {
        writeWorkspaceFile(`${dir}/lint/plugin.js`, source);
        if (isInstalled) {
          installPackage('eslint-plugin-kumo', { peerDependencies: { eslint: '^9.0.0' } }, dir);
          writeWorkspaceFile(`${dir}/node_modules/eslint-plugin-kumo/index.js`, '');
        }
      }

      await expect(migrate('packages/a', 'packages/b')).resolves.toEqual({
        devDependencies: [kumo, kumo],
        eslintPeers: ['packages/a', 'packages/b'].map((dir) => ({
          dir: path.join(tmpDir, dir),
          name: 'eslint',
          plugins: ['eslint-plugin-kumo'],
        })),
      });
    });

    it('does not report a peer that is also a JS plugin', async () => {
      const devDependencies = { '@acme/eslint-plugin': '^1.0.0', 'eslint-plugin-kumo': '^1.0.0' };
      writePackages({ '.': devDependencies });
      writeWorkspaceFile(
        '.oxlintrc.json',
        JSON.stringify({ jsPlugins: ['eslint-plugin-kumo', '@acme/eslint-plugin'] }),
      );
      installPackage('@acme/eslint-plugin');
      installPackage('eslint-plugin-kumo', { peerDependencies: { '@acme/eslint-plugin': '*' } });

      await expect(migrate('.')).resolves.toEqual({
        devDependencies: [devDependencies],
        eslintPeers: [],
      });
    });

    it('does not count an unknown package that a source file only mentions', async () => {
      writePackages({ '.': { eslint: '^9.0.0', 'vite-plugin-kumo': '^1.0.0' } });
      writeWorkspaceFile(
        'vite.config.ts',
        "import kumo from 'vite-plugin-kumo';\nexport default { plugins: [kumo()], lint: { jsPlugins: ['./lint.js'] } };",
      );

      await expect(migrate('.')).resolves.toEqual({
        devDependencies: [{ 'vite-plugin-kumo': '^1.0.0' }],
        eslintPeers: [],
      });
    });
  });

  describe('with an Oxlint config in a workspace package', () => {
    const packages = [{ name: 'a', path: 'packages/a' }];

    it.each(['.oxlintrc.json', '.oxlintrc.jsonc'])(
      'keeps the JS plugin packages of %s',
      async (configFile) => {
        const rootPkgPath = writePkg({
          devDependencies: { eslint: '^9.0.0', 'eslint-plugin-hoisted': '^1.0.0' },
        });
        const memberPkgPath = writeWorkspaceFile(
          'packages/a/package.json',
          JSON.stringify({
            devDependencies: {
              eslint: '^9.0.0',
              'eslint-plugin-kumo': '^1.0.0',
              'eslint-plugin-override': '^1.0.0',
              'eslint-plugin-unused': '^1.0.0',
            },
          }),
        );
        writeWorkspaceFile(
          `packages/a/${configFile}`,
          `{
            // The root installs the hoisted plugin.
            "jsPlugins": ["eslint-plugin-kumo", "eslint-plugin-hoisted"],
            "rules": { "kumo/no-foo": "error" },
            "overrides": [{ "files": ["*.ts"], "jsPlugins": ["eslint-plugin-override"] }]
          }`,
        );
        for (const name of ['hoisted', 'kumo', 'override']) {
          installPackage(`eslint-plugin-${name}`);
        }

        await migrateEslintToOxlint(tmpDir, false, undefined, packages, { silent: true });

        expect(readJson(rootPkgPath).devDependencies).toEqual({
          'eslint-plugin-hoisted': '^1.0.0',
        });
        expect(readJson(memberPkgPath).devDependencies).toEqual({
          'eslint-plugin-kumo': '^1.0.0',
          'eslint-plugin-override': '^1.0.0',
        });
      },
    );

    it('keeps the JS plugin packages of the files in `extends`', async () => {
      writePkg({ devDependencies: { eslint: '^9.0.0' } });
      const memberPkgPath = writeWorkspaceFile(
        'packages/a/package.json',
        JSON.stringify({
          devDependencies: {
            'eslint-plugin-base': '^1.0.0',
            'eslint-plugin-kumo': '^1.0.0',
            'eslint-plugin-unused': '^1.0.0',
          },
        }),
      );
      writeWorkspaceFile(
        'configs/base.json',
        JSON.stringify({ overrides: [{ files: ['*.ts'], jsPlugins: ['eslint-plugin-base'] }] }),
      );
      writeWorkspaceFile('configs/shared.json', JSON.stringify({ extends: ['./base.json'] }));
      writeWorkspaceFile(
        'packages/a/.oxlintrc.json',
        JSON.stringify({
          extends: ['../../configs/shared.json'],
          jsPlugins: ['eslint-plugin-kumo'],
        }),
      );

      await migrateEslintToOxlint(tmpDir, false, undefined, packages, { silent: true });

      expect(readJson(memberPkgPath).devDependencies).toEqual({
        'eslint-plugin-base': '^1.0.0',
        'eslint-plugin-kumo': '^1.0.0',
      });
    });

    it.each([
      [
        'extends a missing file',
        { extends: ['./missing.json'], jsPlugins: ['eslint-plugin-kumo'] },
      ],
      ['has an invalid entry', { jsPlugins: ['eslint-plugin-kumo', null] }],
    ])('keeps the JS plugin packages of a config that %s', async (_, config) => {
      writePkg({ devDependencies: { eslint: '^9.0.0' } });
      const memberPkgPath = writeWorkspaceFile(
        'packages/a/package.json',
        JSON.stringify({ devDependencies: { 'eslint-plugin-kumo': '^1.0.0' } }),
      );
      writeWorkspaceFile('packages/a/.oxlintrc.json', JSON.stringify(config));

      await migrateEslintToOxlint(tmpDir, false, undefined, packages, { silent: true });

      expect(readJson(memberPkgPath).devDependencies).toEqual({ 'eslint-plugin-kumo': '^1.0.0' });
    });

    it('keeps a linked root package that only the config of a workspace package loads', async () => {
      const rootPkgPath = writePkg({
        name: 'root',
        workspaces: ['packages/*'],
        devDependencies: { eslint: '^9.0.0', 'eslint-plugin-acme': 'file:./tools/plugin' },
      });
      writeWorkspaceFile(
        'tools/plugin/package.json',
        JSON.stringify({ name: 'eslint-plugin-acme', main: 'index.js' }),
      );
      writeWorkspaceFile('tools/plugin/index.js', 'module.exports = { rules: {} };');
      fs.mkdirSync(path.join(tmpDir, 'node_modules'));
      fs.symlinkSync(
        path.join(tmpDir, 'tools/plugin'),
        path.join(tmpDir, 'node_modules/eslint-plugin-acme'),
        'junction',
      );
      writeWorkspaceFile('packages/a/package.json', JSON.stringify({ name: 'a' }));
      writeWorkspaceFile(
        'packages/a/.oxlintrc.json',
        JSON.stringify({
          jsPlugins: ['eslint-plugin-acme'],
          rules: { 'acme/no-foo': 'error' },
        }),
      );
      const viteConfigPath = writeWorkspaceFile(
        'packages/a/vite.config.ts',
        "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({});\n",
      );
      const report = createMigrationReport();

      await migrateEslintToOxlint(tmpDir, false, undefined, packages, { silent: true, report });
      mergeViteConfigFiles(path.join(tmpDir, 'packages/a'), true, report, packages, tmpDir);

      expect(readJson(rootPkgPath).devDependencies).toEqual({
        'eslint-plugin-acme': 'file:./tools/plugin',
      });
      const viteConfig = fs.readFileSync(viteConfigPath, 'utf8');
      expect(viteConfig).toContain('"eslint-plugin-acme"');
      expect(viteConfig).toContain('"acme/no-foo": "error"');
      expect(report.warnings).toEqual([]);
    });

    it.each(['vite.config.ts', 'packages/a/vite.config.ts'])(
      'keeps the JS plugin packages of the lint block in %s',
      async (configFile) => {
        writePkg({ devDependencies: { eslint: '^9.0.0' } });
        const memberPkgPath = writeWorkspaceFile(
          'packages/a/package.json',
          JSON.stringify({
            devDependencies: {
              '@acme/eslint-plugin': '^1.0.0',
              eslint: '^9.0.0',
              'eslint-plugin-kumo': '^1.0.0',
              'eslint-plugin-local': '^1.0.0',
              'eslint-plugin-react-hooks': '^5.2.0',
              'eslint-plugin-unused': '^1.0.0',
              'typescript-eslint': '^8.0.0',
            },
          }),
        );
        writeWorkspaceFile(
          configFile,
          `import { defineConfig } from 'vite-plus';
          export default defineConfig({
            lint: {
              plugins: ['eslint', 'typescript-eslint', 'eslint-plugin-react-hooks'],
              jsPlugins: [
                process.env.CI ? 'eslint-plugin-kumo' : 'eslint-plugin-local',
                { name: 'acme', specifier: '@acme/eslint-plugin/oxlint' },
              ],
              rules: {
                'kumo/no-foo': 'error',
                // Oxlint reads this prefix as the native react plugin.
                'eslint-plugin-react-hooks/exhaustive-deps': 'error',
              },
            },
          });`,
        );
        for (const name of ['@acme/eslint-plugin', 'eslint-plugin-kumo', 'eslint-plugin-local']) {
          installPackage(name);
        }
        installPackage('eslint-plugin-react-hooks', { peerDependencies: { eslint: '^9.0.0' } });
        const report = createMigrationReport();

        await migrateEslintToOxlint(tmpDir, false, undefined, packages, { silent: true, report });

        expect(readJson(memberPkgPath).devDependencies).toEqual({
          '@acme/eslint-plugin': '^1.0.0',
          'eslint-plugin-kumo': '^1.0.0',
          'eslint-plugin-local': '^1.0.0',
        });
        expect(report.warnings).toEqual([]);
      },
    );

    it('keeps the JS plugin packages of a shared lint module in each package', async () => {
      writePkg({ devDependencies: { eslint: '^9.0.0' } });
      const pkgPaths = ['a', 'shared'].map((name) =>
        writeWorkspaceFile(
          `packages/${name}/package.json`,
          JSON.stringify({ devDependencies: { 'eslint-plugin-react-hooks': '^5.2.0' } }),
        ),
      );
      writeWorkspaceFile(
        'packages/shared/lint.ts',
        "const plugin = 'eslint-plugin-react-hooks';\nexport const shared = { jsPlugins: [plugin] };",
      );
      writeWorkspaceFile(
        'packages/a/vite.config.ts',
        "import { shared } from '../shared/lint';\nexport default { lint: { extends: [shared] } };",
      );

      await migrateEslintToOxlint(
        tmpDir,
        false,
        undefined,
        [...packages, { name: 'shared', path: 'packages/shared' }],
        { silent: true },
      );

      // Oxlint loads the plugin from the package that uses the module.
      for (const pkgPath of pkgPaths) {
        expect(readJson(pkgPath).devDependencies).toEqual({
          'eslint-plugin-react-hooks': '^5.2.0',
        });
      }
    });

    it('resolves an import map from the directory of each JSON config', async () => {
      const pkgPaths = writeImportMaps({
        '.': 'eslint-plugin-root',
        'packages/a': 'eslint-plugin-kumo',
        'packages/b': 'eslint-plugin-other',
      });
      writeWorkspaceFile('configs/base.json', JSON.stringify({ jsPlugins: ['#lint'] }));
      writeWorkspaceFile(
        'packages/a/.oxlintrc.json',
        JSON.stringify({
          extends: ['../../configs/base.json'],
          overrides: [{ files: ['*.ts'], jsPlugins: ['#lint'] }],
        }),
      );

      await migrateEslintToOxlint(
        tmpDir,
        false,
        undefined,
        [...packages, { name: 'b', path: 'packages/b' }],
        { silent: true },
      );

      expect(pkgPaths.map((pkgPath) => readJson(pkgPath).devDependencies)).toEqual([
        { 'eslint-plugin-root': '^1.0.0' },
        { 'eslint-plugin-kumo': '^1.0.0' },
        undefined,
      ]);
    });

    it('resolves an import map from each package that can use a lint module', async () => {
      writePkg({ devDependencies: { eslint: '^9.0.0' } });
      const pkgPaths = writeImportMaps({
        'packages/a': 'eslint-plugin-kumo',
        'packages/b': '@acme/eslint-plugin',
      });
      writeWorkspaceFile('configs/lint.ts', "export const shared = { jsPlugins: ['#lint'] };");
      for (const name of ['a', 'b']) {
        writeWorkspaceFile(
          `packages/${name}/vite.config.ts`,
          "import { shared } from '../../configs/lint';\nexport default { lint: { extends: [shared] } };",
        );
      }

      await migrateEslintToOxlint(
        tmpDir,
        false,
        undefined,
        [...packages, { name: 'b', path: 'packages/b' }],
        { silent: true },
      );

      expect(pkgPaths.map((pkgPath) => readJson(pkgPath).devDependencies)).toEqual([
        { 'eslint-plugin-kumo': '^1.0.0' },
        { '@acme/eslint-plugin': '^1.0.0' },
      ]);
    });
  });
});

describe('repair of the config that @oxlint/migrate --merge writes', () => {
  let tmpDir: string;
  const files = ['**/*.js'];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-merged-oxlint-config-'));
    fs.mkdirSync(path.join(tmpDir, 'config'));
    for (const name of ['template', 'config/inherited']) {
      fs.writeFileSync(
        path.join(tmpDir, `${name}.js`),
        `export default { meta: { name: '${path.basename(name)}' } };\n`,
      );
    }
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'eslint-plugin-house',
        imports: { '#acme': 'eslint-plugin-acme', '#house': './house.js' },
        devDependencies: { 'eslint-plugin-acme': '^1.0.0' },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'house.js'),
      "export { default } from 'eslint-plugin-acme';\n",
    );
    for (const [file, source] of Object.entries({
      'eslint-plugin-acme/index.js': 'module.exports = createPlugin();\n',
      'eslint-plugin-acme/ox.js': "module.exports = { meta: { name: 'acme-ox' } };\n",
      'eslint-plugin-outer/index.js': "module.exports = require('eslint-plugin-acme');\n",
    })) {
      const filePath = path.join(tmpDir, 'node_modules', file);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, source);
    }
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each<{ title: string; existing: JsonObject; generated: JsonObject; expected: JsonObject }>([
    {
      title: 'restores the entries that the tool removed',
      existing: {
        jsPlugins: ['./missing.js', './template.js', { name: 'custom', specifier: '#lint' }],
      },
      generated: { jsPlugins: ['eslint-plugin-new', './new.js'] },
      expected: {
        jsPlugins: [
          'eslint-plugin-new',
          './new.js',
          './missing.js',
          './template.js',
          { name: 'custom', specifier: '#lint' },
        ],
      },
    },
    {
      title: 'replaces a guessed package that has the name of an existing entry',
      existing: { jsPlugins: ['./template.js', { name: 'custom', specifier: '#lint' }] },
      generated: {
        jsPlugins: [
          { name: 'custom', specifier: '#lint' },
          'eslint-plugin-template',
          'eslint-plugin-custom',
          '@acme/eslint-plugin-custom',
        ],
      },
      expected: {
        jsPlugins: [
          { name: 'custom', specifier: '#lint' },
          '@acme/eslint-plugin-custom',
          './template.js',
        ],
      },
    },
    {
      title: 'replaces a guessed package in an override',
      existing: { jsPlugins: ['./template.js'] },
      generated: {
        overrides: [{ files, jsPlugins: ['eslint-plugin-template', 'eslint-plugin-new'] }],
      },
      expected: {
        jsPlugins: ['./template.js'],
        overrides: [{ files, jsPlugins: ['eslint-plugin-new'] }],
      },
    },
    {
      title: 'replaces a guessed package that has the name of an entry in an override',
      existing: { overrides: [{ files, jsPlugins: ['./template.js'] }] },
      generated: {
        jsPlugins: ['eslint-plugin-template'],
        overrides: [{ files, jsPlugins: ['./template.js'] }],
      },
      expected: { jsPlugins: [], overrides: [{ files, jsPlugins: ['./template.js'] }] },
    },
    {
      title: 'keeps an existing package, because its code can have another name',
      existing: { jsPlugins: ['eslint-plugin-template', './template.js'] },
      generated: { jsPlugins: ['eslint-plugin-template'] },
      expected: { jsPlugins: ['eslint-plugin-template', './template.js'] },
    },
    {
      title: 'replaces a package that an existing entry loads with an alias',
      existing: { jsPlugins: [{ name: 'custom', specifier: 'eslint-plugin-acme' }] },
      generated: { overrides: [{ files, jsPlugins: ['eslint-plugin-acme'] }] },
      expected: {
        jsPlugins: [{ name: 'custom', specifier: 'eslint-plugin-acme' }],
        overrides: [{ files, jsPlugins: [] }],
      },
    },
    {
      title: 'replaces a guessed package that has the name of an existing package',
      existing: { jsPlugins: ['oxlint-plugin-acme'] },
      generated: { jsPlugins: ['eslint-plugin-acme'] },
      expected: { jsPlugins: ['oxlint-plugin-acme'] },
    },
    {
      title: 'replaces a guessed package if the rules of the existing config show its name',
      existing: { jsPlugins: ['./unread.js'], overrides: [{ files, rules: { 'acme/a': 'off' } }] },
      generated: { jsPlugins: ['eslint-plugin-acme', 'eslint-plugin-new'] },
      expected: { jsPlugins: ['eslint-plugin-new', './unread.js'] },
    },
    {
      title: 'replaces a guessed package if the extended files have no JS plugins',
      existing: {
        extends: ['./rules.json'],
        jsPlugins: ['./unread.js'],
        rules: { 'acme/a': 'error' },
      },
      generated: { jsPlugins: ['eslint-plugin-acme'] },
      expected: { jsPlugins: ['./unread.js'] },
    },
    {
      title: 'keeps a package if a plugin of an extended file can provide the rules',
      existing: {
        extends: ['./plugins.json'],
        jsPlugins: ['./unread.js'],
        rules: { 'acme/a': 'error' },
      },
      generated: { jsPlugins: ['eslint-plugin-acme'] },
      expected: { jsPlugins: ['eslint-plugin-acme', './unread.js'] },
    },
    {
      title: 'replaces a package that an existing entry loads with an alias and an import map',
      existing: { jsPlugins: [{ name: 'custom', specifier: '#acme' }] },
      generated: { jsPlugins: ['eslint-plugin-acme'] },
      expected: { jsPlugins: [{ name: 'custom', specifier: '#acme' }] },
    },
    {
      title: 'keeps a package that an import map entry loads under the name of the project',
      existing: { jsPlugins: ['#house'], rules: { 'house/a': 'error' } },
      generated: { jsPlugins: ['eslint-plugin-acme'] },
      expected: { jsPlugins: ['eslint-plugin-acme', '#house'] },
    },
    {
      title: 'replaces a guessed package if no plugin of an extended file has its name',
      existing: {
        extends: ['./template.json'],
        jsPlugins: ['./unread.js'],
        rules: { 'template/a': 'error', 'acme/a': 'error' },
      },
      generated: { jsPlugins: ['eslint-plugin-acme', 'eslint-plugin-template'] },
      expected: { jsPlugins: ['eslint-plugin-template', './unread.js'] },
    },
    {
      title: 'replaces a guessed package if an extended file loads the same plugin',
      existing: {
        extends: ['./plugins.json'],
        jsPlugins: ['oxlint-plugin-odd', 'eslint-plugin-acme'],
        rules: { 'house/a': 'error' },
      },
      generated: { jsPlugins: ['eslint-plugin-acme', 'eslint-plugin-house'] },
      expected: { jsPlugins: ['eslint-plugin-acme', 'oxlint-plugin-odd'] },
    },
    {
      title: 'ignores an override with an invalid shape',
      existing: { jsPlugins: ['./template.js'] },
      generated: { overrides: [{ files, jsPlugins: './template.js' }] },
      expected: {
        jsPlugins: ['./template.js'],
        overrides: [{ files, jsPlugins: './template.js' }],
      },
    },
  ])('$title', ({ existing, generated, expected }) => {
    const filePath = path.join(tmpDir, '.oxlintrc.json');
    const rules = { 'template/no-foo': 'error' };
    fs.writeFileSync(path.join(tmpDir, 'rules.json'), '{"rules":{"no-alert":"error"}}');
    fs.writeFileSync(path.join(tmpDir, 'plugins.json'), '{"jsPlugins":["eslint-plugin-acme"]}');
    fs.writeFileSync(path.join(tmpDir, 'template.json'), '{"jsPlugins":["./template.js"]}');
    fs.writeFileSync(filePath, JSON.stringify({ ...generated, rules }));

    restoreJsPlugins(tmpDir, existing);

    expect(readJson(filePath)).toEqual({ ...expected, rules });
  });

  it.each([
    ['a re-export', "export { default } from 'eslint-plugin-acme';\n"],
    [
      'a named import',
      "export { default as x } from 'x';\nimport { default as p } from 'eslint-plugin-acme';\nexport default p;\n",
    ],
    [
      'a renamed export',
      "import plugin from 'eslint-plugin-acme';\nexport { plugin as default };\n",
    ],
    [
      'a default export before a named export',
      "import plugin from 'eslint-plugin-acme';\nexport default plugin;\nconst other = 1;\nexport { other };\n",
    ],
    ['require', "module.exports = require('eslint-plugin-acme');\n"],
    [
      'a required constant',
      "const plugin = require('eslint-plugin-acme');\nmodule.exports = plugin;\n",
    ],
    [
      'a chain of constants',
      "import acme from 'eslint-plugin-acme';\nconst plugin = acme;\nexport default plugin;\n",
    ],
    ['a chain of files', "export { default } from './require.cjs';\n"],
    ['an import map', "export { default } from '#acme';\n"],
  ])('replaces a package that an existing file exports through %s', (_description, source) => {
    const filePath = path.join(tmpDir, '.oxlintrc.json');
    fs.writeFileSync(path.join(tmpDir, 'lint.js'), source);
    fs.writeFileSync(
      path.join(tmpDir, 'require.cjs'),
      "module.exports = require('eslint-plugin-acme');\n",
    );
    fs.writeFileSync(filePath, JSON.stringify({ jsPlugins: ['eslint-plugin-acme'] }));
    const report = createMigrationReport();

    restoreJsPlugins(tmpDir, { jsPlugins: ['./lint.js'] }, undefined, report);

    expect(readJson(filePath)).toEqual({ jsPlugins: ['./lint.js'] });
    expect(report.warnings).toEqual([]);
  });

  it.each([
    [
      'another export of the package',
      "export { recommended as default } from 'eslint-plugin-acme';\n",
    ],
    ['a wrapped package', "import acme from 'eslint-plugin-acme';\nexport default rename(acme);\n"],
    ['a subpath with another plugin', "export { default } from 'eslint-plugin-acme/ox.js';\n"],
    ['a file that re-exports itself', "export { default } from './lint.ts';\n"],
  ])('keeps a package if an existing file exports %s', (_description, source) => {
    const filePath = path.join(tmpDir, '.oxlintrc.json');
    fs.writeFileSync(path.join(tmpDir, 'lint.ts'), source);
    fs.writeFileSync(filePath, JSON.stringify({ jsPlugins: ['eslint-plugin-acme'] }));

    restoreJsPlugins(tmpDir, { jsPlugins: ['./lint.ts'] });

    expect(readJson(filePath)).toEqual({ jsPlugins: ['eslint-plugin-acme', './lint.ts'] });
  });

  it('keeps a package if an alias entry loads a file that re-exports it', () => {
    const filePath = path.join(tmpDir, '.oxlintrc.json');
    const alias = { name: 'custom', specifier: './lint.js' };
    fs.writeFileSync(
      path.join(tmpDir, 'lint.js'),
      "export { default } from 'eslint-plugin-acme';\n",
    );
    fs.writeFileSync(filePath, JSON.stringify({ jsPlugins: ['eslint-plugin-acme'] }));

    restoreJsPlugins(tmpDir, { jsPlugins: [alias] });

    expect(readJson(filePath)).toEqual({ jsPlugins: ['eslint-plugin-acme', alias] });
  });

  it.each<[string, JsonObject]>([
    ['an existing file', { jsPlugins: ['./house.js'] }],
    [
      'an alias in an override',
      { overrides: [{ files, jsPlugins: [{ name: 'custom', specifier: 'eslint-plugin-acme' }] }] },
    ],
  ])('reports a package that %s loads and no package.json lists', (_description, existing) => {
    const filePath = path.join(tmpDir, '.oxlintrc.json');
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');
    const linked = [{ name: 'eslint-plugin-acme', path: 'tools/lint' }];
    const message =
      'JS plugins in .oxlintrc.json load eslint-plugin-acme, but no package.json in this workspace lists it. ' +
      'Oxlint does not start if the next install removes the package. Install each package (e.g. `vp install <name>`).';

    for (const [packages, warnings] of [
      [[], [message]],
      [linked, []],
    ] as const) {
      const report = createMigrationReport();
      // The tool names the package only if the ESLint config uses one of its rules.
      fs.writeFileSync(filePath, JSON.stringify({ overrides: existing.overrides }));

      restoreJsPlugins(tmpDir, existing, [...packages], report);

      expect(readJson(filePath)).toEqual(existing);
      expect(report.warnings).toEqual(warnings);
    }
  });

  it.each<[string, OxlintConfig['rules']]>([
    ['a copy', { 'acme/a': 'error' }],
    ['a link', {}],
  ])('replaces a package if a workspace package has %s of it', (type, rules) => {
    const filePath = path.join(tmpDir, '.oxlintrc.json');
    const installed = path.join(tmpDir, 'node_modules/eslint-plugin-acme');
    const nested = path.join(tmpDir, 'packages/lint/node_modules/eslint-plugin-acme');
    fs.mkdirSync(path.dirname(nested), { recursive: true });
    if (type === 'a link') {
      fs.symlinkSync(installed, nested, 'junction');
    } else {
      fs.cpSync(installed, nested, { recursive: true });
    }
    fs.copyFileSync(path.join(tmpDir, 'house.js'), path.join(tmpDir, 'packages/lint/index.js'));
    fs.writeFileSync(filePath, JSON.stringify({ jsPlugins: ['eslint-plugin-acme'] }));
    const jsPlugins = ['./packages/lint/index.js'];
    const report = createMigrationReport();

    restoreJsPlugins(tmpDir, { jsPlugins, rules }, undefined, report);

    expect(readJson(filePath)).toEqual({ jsPlugins });
    expect(report.warnings).toEqual([]);
  });

  it('reports a replaced package that the project lists', () => {
    const filePath = path.join(tmpDir, '.oxlintrc.json');
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ devDependencies: { 'eslint-plugin-template': '^1.0.0' } }),
    );
    fs.writeFileSync(
      filePath,
      JSON.stringify({ jsPlugins: ['eslint-plugin-template', 'eslint-plugin-custom'] }),
    );
    const report = createMigrationReport();

    restoreJsPlugins(
      tmpDir,
      { jsPlugins: ['./template.js', { name: 'custom', specifier: '#lint' }] },
      undefined,
      report,
    );

    expect(readJson(filePath)).toEqual({
      jsPlugins: ['./template.js', { name: 'custom', specifier: '#lint' }],
    });
    expect(report.warnings).toEqual([
      'Removed eslint-plugin-template from the generated lint config, because another JS plugin in .oxlintrc.json has the same name. ' +
        'Oxlint does not load two plugins with the same name, and it does not start if a rule is not in the plugin. ' +
        'Remove the rules that the other plugin does not provide.',
    ]);
  });

  it('reports removed extends and removes the rules of their JS plugins', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'config/base.json'),
      JSON.stringify({
        extends: ['./nested.json'],
        jsPlugins: ['./inherited.js', '@acme/eslint-plugin', '@acme/eslint-plugin-react'],
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'config/nested.json'),
      JSON.stringify({
        overrides: [
          {
            files,
            jsPlugins: ['../template.js', { name: 'nested', specifier: './inherited.js' }],
          },
        ],
      }),
    );
    const filePath = path.join(tmpDir, '.oxlintrc.json');
    const rules = { 'no-alert': 'error', 'react/jsx-key': 'error', 'template/a': 'error' };
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        jsPlugins: ['./template.js'],
        rules: { ...rules, 'inherited/a': ['error', {}], 'nested/off': 'off' },
        overrides: [{ files, rules: { 'acme/a': 'warn', 'unknown/a': 'error' } }],
      }),
    );
    const report = createMigrationReport();

    reportRemovedExtends(
      tmpDir,
      { extends: ['./config/missing.json', './config/base.json'] },
      report,
    );

    expect(readJson(filePath)).toEqual({
      jsPlugins: ['./template.js'],
      rules,
      overrides: [{ files, rules: { 'unknown/a': 'error' } }],
    });
    expect(report.warnings).toEqual([
      '`@oxlint/migrate` removed `extends` from .oxlintrc.json: ./config/missing.json, ./config/base.json. ' +
        'The config no longer uses the rules of these files. ' +
        'The migration also removed the rules that need their JS plugins: inherited/a, acme/a. ' +
        'Merge the rules that you need into `lint` in vite.config.ts.',
    ]);
  });

  it.each<{
    title: string;
    base: JsonObject;
    existing?: JsonObject;
    generated: JsonObject;
    expected: JsonObject;
  }>([
    {
      title: 'keeps a rule if the package of a remaining entry suggests its plugin',
      base: { jsPlugins: [{ name: 'acme', specifier: './inherited.js' }] },
      generated: { jsPlugins: ['@acme/eslint-plugin'], rules: { 'acme/a': 'error' } },
      expected: { 'acme/a': 'error' },
    },
    {
      title: 'removes a rule if the remaining package provides the rules of its scope',
      base: { jsPlugins: [{ name: 'acme', specifier: '@acme/eslint-plugin' }] },
      generated: {
        jsPlugins: ['@acme/eslint-plugin'],
        rules: { '@acme/a': 'error', 'acme/a': 'error' },
      },
      expected: { '@acme/a': 'error' },
    },
    {
      title: 'keeps a rule if only packages suggest the plugin and a remaining name is unknown',
      base: { jsPlugins: ['@acme/eslint-plugin'] },
      generated: { jsPlugins: ['./unknown.js'], rules: { 'acme/a': 'error' } },
      expected: { 'acme/a': 'error' },
    },
    {
      title: 'removes a rule if an extended file names the plugin and a remaining name is unknown',
      base: { jsPlugins: ['./inherited.js'] },
      generated: { jsPlugins: ['./unknown.js'], rules: { 'inherited/a': 'error' } },
      expected: {},
    },
    {
      title: 'removes a rule if an extended file uses its plugin and all names are unknown',
      base: { jsPlugins: ['./unread.js'], overrides: [{ files, rules: { 'house/a': 'error' } }] },
      generated: {
        jsPlugins: ['./unknown.js'],
        rules: { 'house/a': 'error', 'team/a': 'error' },
      },
      expected: { 'team/a': 'error' },
    },
    {
      title: 'removes a rule if an extended file re-exports its plugin',
      base: { jsPlugins: ['./index.js'] },
      generated: { jsPlugins: ['@acme/eslint-plugin'], rules: { 'inherited/a': 'error' } },
      expected: {},
    },
    {
      title: 'removes a rule if an extended file re-exports its plugin from a package',
      base: { jsPlugins: ['./package.js'] },
      generated: { jsPlugins: ['@acme/eslint-plugin'], rules: { 'acme-ox/a': 'error' } },
      expected: {},
    },
    {
      title: 'removes a rule if an extended file changes the name of an imported plugin',
      base: { jsPlugins: ['./renamed.js'], rules: { 'house/a': 'warn' } },
      generated: { jsPlugins: ['@acme/eslint-plugin'], rules: { 'house/a': 'error' } },
      expected: {},
    },
    {
      title: 'removes a rule if an extended file changes the name of its own plugin',
      base: { jsPlugins: ['./changed.js'], rules: { 'house/a': 'warn' } },
      generated: { jsPlugins: ['@acme/eslint-plugin'], rules: { 'house/a': 'error' } },
      expected: {},
    },
    {
      title: 'removes a rule if an extended file also exports its re-exported plugin by name',
      base: { jsPlugins: ['./named.js'] },
      generated: { jsPlugins: ['@acme/eslint-plugin'], rules: { 'inherited/a': 'error' } },
      expected: {},
    },
    {
      title: 'keeps a rule if the existing config loads the same plugin',
      base: { jsPlugins: ['./computed.js'], rules: { 'house/a': 'warn' } },
      existing: { jsPlugins: ['./config/computed.js'] },
      generated: { jsPlugins: ['./config/computed.js'], rules: { 'house/a': 'error' } },
      expected: { 'house/a': 'error' },
    },
    {
      title: 'keeps a rule of a remaining plugin that an extended file only configures',
      base: { jsPlugins: ['./changed.js'], rules: { 'inherited/a': 'warn', 'odd/a': 'off' } },
      generated: {
        jsPlugins: ['@acme/oxlint-rules'],
        rules: { 'inherited/a': 'error', 'odd/a': 'error' },
      },
      expected: { 'odd/a': 'error' },
    },
    {
      title: 'keeps a rule if a plugin shows its name and a remaining name is unknown',
      base: { jsPlugins: ['./changed.js'], rules: { 'house/a': 'warn' } },
      generated: { jsPlugins: ['./unknown.js'], rules: { 'house/a': 'error' } },
      expected: { 'house/a': 'error' },
    },
    {
      title: 'removes a rule if a package of an extended file re-exports its plugin',
      base: { jsPlugins: ['eslint-plugin-outer'] },
      generated: { jsPlugins: ['@acme/eslint-plugin'], rules: { 'outer/a': 'error' } },
      expected: {},
    },
    {
      title: 'ignores an extended file with an invalid entry',
      base: { jsPlugins: [null] },
      generated: { rules: { 'no-alert': 'error' } },
      expected: { 'no-alert': 'error' },
    },
  ])('$title', ({ base, existing, generated, expected }) => {
    const filePath = path.join(tmpDir, '.oxlintrc.json');
    for (const [name, source] of Object.entries({
      index: "export { default } from './inherited.js';\n",
      named: "import plugin from './inherited.js';\nexport { plugin };\nexport default plugin;\n",
      package: "export { default } from 'eslint-plugin-acme/ox.js';\n",
      changed:
        "const plugin = { meta: { name: 'inherited' } };\nplugin.meta.name = 'house';\nexport default plugin;\n",
      computed: 'export default createPlugin();\n',
      renamed:
        "import plugin from './inherited.js';\nplugin.meta.name = 'house';\nexport default plugin;\n",
    })) {
      fs.writeFileSync(path.join(tmpDir, `config/${name}.js`), source);
    }
    fs.writeFileSync(path.join(tmpDir, 'config/base.json'), JSON.stringify(base));
    fs.writeFileSync(filePath, JSON.stringify(generated));

    reportRemovedExtends(
      tmpDir,
      { ...existing, extends: ['./config/base.json'] },
      createMigrationReport(),
    );

    expect(readJson(filePath)).toEqual({ ...generated, rules: expected });
  });

  it.each([
    ['the existing config has no extends', {}, {}],
    [
      'the tool keeps extends',
      { extends: ['./config/base.json'] },
      { extends: ['./config/base.json'] },
    ],
  ])('reports no removed extends if %s', (_when, existing, generated) => {
    const filePath = path.join(tmpDir, '.oxlintrc.json');
    const config = { ...generated, rules: { 'inherited/a': 'error' } };
    fs.writeFileSync(filePath, JSON.stringify(config));
    fs.writeFileSync(
      path.join(tmpDir, 'config/base.json'),
      JSON.stringify({ jsPlugins: ['./inherited.js'] }),
    );
    const report = createMigrationReport();

    reportRemovedExtends(tmpDir, existing, report);

    expect(readJson(filePath)).toEqual(config);
    expect(report.warnings).toEqual([]);
  });
});

describe('collectInstalledPackageCounts', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-collect-installed-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeRootPkg(pkg: JsonObject): void {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify(pkg));
  }

  it('includes packages from dependencies, devDependencies, and optionalDependencies', () => {
    writeRootPkg({
      dependencies: { 'pkg-dep': '^1.0.0' },
      devDependencies: { 'pkg-dev': '^1.0.0' },
      optionalDependencies: { 'pkg-opt': '^1.0.0' },
    });
    const counts = collectInstalledPackageCounts(tmpDir);
    expect(counts.get('pkg-dep')).toBe(1);
    expect(counts.get('pkg-dev')).toBe(1);
    expect(counts.get('pkg-opt')).toBe(1);
  });

  it('excludes peer-only packages and drops their JS plugins', () => {
    // A package's own peerDependencies are NOT installed in its
    // node_modules (the consumer must provide them). A jsPlugin that
    // exists only as a peer is therefore not actually loadable, so the
    // availability check must not treat it as installed.
    writeRootPkg({
      devDependencies: { vite: '^7.0.0' },
      peerDependencies: { 'eslint-plugin-only-peer': '^1.0.0' },
    });
    const counts = collectInstalledPackageCounts(tmpDir);
    expect(counts.has('eslint-plugin-only-peer')).toBe(false);
    expect(counts.get('vite')).toBe(1);

    const config = { jsPlugins: ['eslint-plugin-only-peer'] };
    sanitizeMigratedOxlintConfig(config, counts, tmpDir);
    expect(config.jsPlugins).toEqual([]);
  });
});

describe('sanitizeMigratedOxlintConfig', () => {
  it('removes missing generated plugins without discarding inherited or local plugin rules', () => {
    const inherited = { jsPlugins: ['./base-plugin.mjs'] };
    const config: OxlintConfig = {
      extends: [inherited],
      jsPlugins: ['eslint-plugin-missing', './local-plugin.mjs', 'eslint-plugin-installed/subpath'],
      rules: {
        'missing/custom': 'error',
        'base/custom': 'warn',
        'local/custom': 'error',
        'installed/custom': 'error',
        'no-debugger': 'error',
      },
      overrides: [
        {
          files: ['**/*.test.js'],
          jsPlugins: ['eslint-plugin-override-missing'],
          rules: {
            'missing/custom': 'warn',
            'override-missing/custom': 'error',
            'base/custom': 'off',
          },
        },
        {
          files: ['**/*.local.js'],
          jsPlugins: [{ name: 'replacement', specifier: './replacement.mjs' }],
          rules: { 'replacement/custom': 'error' },
        },
      ],
    };
    const report = createMigrationReport();

    sanitizeMigratedOxlintConfig(
      config,
      new Set(['eslint-plugin-installed']),
      os.tmpdir(),
      report,
      { usesExtends: true },
    );

    expect(config.extends).toEqual([inherited]);
    expect(config.jsPlugins).toEqual(['./local-plugin.mjs', 'eslint-plugin-installed/subpath']);
    expect(config.rules).toEqual({
      'base/custom': 'warn',
      'local/custom': 'error',
      'installed/custom': 'error',
      'no-debugger': 'error',
    });
    expect(config.overrides![0].jsPlugins).toEqual([]);
    expect(config.overrides![0].rules).toEqual({ 'base/custom': 'off' });
    expect(config.overrides![1].rules).toEqual({ 'replacement/custom': 'error' });
    expect(report.warnings).toHaveLength(2);
    expect(report.warnings[0]).toContain('eslint-plugin-missing, eslint-plugin-override-missing');
    expect(report.warnings[1]).toContain('missing/custom, override-missing/custom.');
  });

  it('removes unsupported rules', () => {
    const config: OxlintConfig = {
      rules: {
        // unsupported
        camelcase: 'error',
        // supported
        'no-console': 'error',
      },
    };
    const report = createMigrationReport();

    sanitizeMigratedOxlintConfig(config, new Set(), os.tmpdir(), report);

    expect(config.rules).toEqual({ 'no-console': 'error' });
    expect(report.warnings).toEqual([
      'Stripped unsupported Oxlint rule(s) from the generated lint config: camelcase. ' +
        'These rule(s) are not available in Oxlint.',
    ]);
  });

  it('preserves Oxlint rules', () => {
    const rules = {
      'eslint/no-console': 'error',
      '@typescript-eslint/no-unused-vars': 'error',
      'typescript/no-unused-vars': 'error',
      'typescript-eslint/no-unused-vars': 'error',
      'typescript_eslint/no-unused-vars': 'error',
      'react-hooks/rules-of-hooks': 'error',
      'react_hooks/rules-of-hooks': 'error',
      'deepscan/no-barrel-file': 'error',
      'import-x/no-cycle': 'error',
      'jsx_a11y/alt-text': 'error',
      'jsx-a11y-x/alt-text': 'error',
      'jsx_a11y-x/alt-text': 'error',
      'react_perf/jsx-no-new-object-as-prop': 'error',
      '@next/next/no-img-element': 'error',
      'filename-case': 'error',
    } as const;
    const config: OxlintConfig = {
      rules: { ...rules },
    };

    sanitizeMigratedOxlintConfig(config, new Set(), os.tmpdir());

    expect(config.rules).toEqual(rules);
  });

  // Oxlint takes these plugin names from the plugin code, so the specifier does not show them.
  it.each<[string, OxlintConfig]>([
    ['a local file', { jsPlugins: ['./lint/acme.js'], rules: { 'acme/no-foo': 'error' } }],
    [
      'an absolute path',
      { jsPlugins: [path.resolve('lint/acme.js')], rules: { 'acme/no-foo': 'error' } },
    ],
    [
      'a package that shares its suffix with a native plugin',
      {
        jsPlugins: ['@acme/eslint-plugin-react'],
        rules: { 'react/jsx-key': 'error', 'acme-react/no-foo': 'error' },
      },
    ],
    [
      'a scoped package',
      { jsPlugins: ['@acme/eslint-plugin'], rules: { 'acme/no-foo': 'error', '@acme/x': 'off' } },
    ],
    [
      'a package with another name',
      { jsPlugins: ['acme-rules'], rules: { 'custom/no-foo': 'error' } },
    ],
    [
      'a package subpath',
      { jsPlugins: ['@acme/eslint-plugin/oxlint'], rules: { 'custom/no-foo': 'error' } },
    ],
    [
      'a plugin next to a plugin that matches its own rules',
      {
        jsPlugins: ['eslint-plugin-boundaries', './lint/acme.js'],
        rules: { 'boundaries/group/entry': 'error', 'acme/no-foo': 'error' },
      },
    ],
    [
      'a plugin in another layer',
      {
        rules: { 'acme/no-foo': 'error' },
        overrides: [
          { files: ['a/**'], jsPlugins: [{ name: 'acme', specifier: './lint/acme.js' }] },
          { files: ['b/**'], rules: { 'acme/no-foo': 'off' } },
        ],
      },
    ],
  ])('keeps rules that %s can provide', (_description, config) => {
    const report = createMigrationReport();
    const expected = structuredClone(config);

    sanitizeMigratedOxlintConfig(
      config,
      new Set([
        '@acme/eslint-plugin',
        '@acme/eslint-plugin-react',
        'acme-rules',
        'eslint-plugin-boundaries',
      ]),
      os.tmpdir(),
      report,
    );

    expect(config).toEqual(expected);
    expect(report.warnings).toEqual([]);
  });

  // `@oxlint/migrate` can write rules under an ESLint alias that no entry provides.
  it.each<[string, OxlintConfig['jsPlugins'], number]>([
    ['no plugin remains', [], 1],
    ['every plugin matches its own rules', ['eslint-plugin-boundaries'], 1],
    ['every plugin has an alias', [{ name: 'acme', specifier: './lint/acme.js' }], 1],
    ['only the Prettier plugin has no rules', ['eslint-plugin-prettier'], 1],
    ['its package is missing', ['./lint/acme.js', 'eslint-plugin-tw'], 2],
    ['its scoped package is missing', ['./lint/acme.js', '@acme/eslint-plugin-tw'], 2],
    ['the package of its subpath is missing', ['./lint/acme.js', 'eslint-plugin-tw/oxlint'], 2],
  ])('removes and reports rules when %s', (_description, jsPlugins, warnings) => {
    const config: OxlintConfig = {
      jsPlugins,
      rules: { 'tw/no-foo': 'error' },
      overrides: [
        { files: ['*.ts'], rules: { 'tw/no-bar': ['warn', { max: 1 }], 'tw/no-baz': 'off' } },
        { files: ['src/**'], rules: { 'boundaries/entry': 'error' } },
      ],
    };
    const report = createMigrationReport();

    sanitizeMigratedOxlintConfig(
      config,
      new Set(['eslint-plugin-boundaries', 'eslint-plugin-prettier']),
      os.tmpdir(),
      report,
    );

    expect(config.rules).not.toHaveProperty('tw/no-foo');
    expect(config.overrides![0].rules).toEqual({});
    expect(report.warnings).toHaveLength(warnings);
    expect(report.warnings.at(-1)).toContain(' tw/no-foo, tw/no-bar');
    expect(report.warnings.at(-1)).not.toContain('tw/no-baz');
  });

  it('does not report disabled rules that no plugin provides', () => {
    const config: OxlintConfig = {
      rules: { 'tw/a': 'off', 'tw/b': 0, 'tw/c': ['off'], 'tw/d': 'allow' },
    };
    const report = createMigrationReport();

    sanitizeMigratedOxlintConfig(config, new Set(), os.tmpdir(), report);

    expect(config.rules).toEqual({});
    expect(report.warnings).toEqual([]);
  });

  it('keeps the rules of a missing package when another entry provides them', () => {
    const config: OxlintConfig = {
      jsPlugins: ['eslint-plugin-tw', { name: 'tw', specifier: './lint/tw.js' }],
      rules: { 'tw/no-foo': 'error' },
    };
    const report = createMigrationReport();

    sanitizeMigratedOxlintConfig(config, new Set(), os.tmpdir(), report);

    expect(config).toEqual({
      jsPlugins: [{ name: 'tw', specifier: './lint/tw.js' }],
      rules: { 'tw/no-foo': 'error' },
    });
    expect(report.warnings).toEqual([expect.stringContaining('eslint-plugin-tw.')]);
  });

  // A name that explains a rule, or that the plugin code cannot change, leaves the `perf` rule
  // without a provider.
  it.each<[string, string, Array<string>]>([
    [
      'a literal name',
      "throw new Error('the migration must not run plugins');\n" +
        "const plugin = { meta: { name: 'acme' }, rules: {} };\nexport default plugin;\n",
      ['acme/no-foo'],
    ],
    [
      'a literal name in a CommonJS wrapper',
      "const meta = { name: 'eslint-plugin-acme' };\nmodule.exports = definePlugin({ meta });\n",
      ['acme/no-foo'],
    ],
    [
      'a literal name in a plugin that refers to itself',
      "const plugin = { meta: { name: 'acme' }, configs: {}, rules: {} };\n" +
        'Object.assign(plugin.configs, { recommended: { plugins: { acme: plugin } } });\n' +
        'export default plugin;\n',
      ['acme/no-foo'],
    ],
    [
      'a name that changes at run time',
      "const meta = { name: 'stale' };\nmeta.name = ['ac', 'me'].join('');\nexport default { meta };\n",
      ['acme/no-foo', 'perf/prefer-date-now'],
    ],
    [
      'a name that a wrapper replaces',
      "export default rename({ meta: { name: 'stale' } }, 'acme');\n",
      ['acme/no-foo', 'perf/prefer-date-now'],
    ],
    [
      'a name that a CommonJS module replaces after the export',
      "module.exports = { meta: { name: 'stale' } };\nmodule.exports.meta.name = 'acme';\n",
      ['acme/no-foo', 'perf/prefer-date-now'],
    ],
    ['the literal name of an ES module', "export default { meta: { name: 'other' } };\n", []],
    [
      'the literal name of a CommonJS module',
      "module.exports = { meta: { name: 'other' } };\n",
      [],
    ],
  ])('assigns rules to a local plugin with %s', (_description, source, rules) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-local-plugin-'));
    try {
      fs.writeFileSync(path.join(root, 'acme.js'), source);
      const config: OxlintConfig = {
        rules: { 'acme/no-foo': 'warn', 'perf/prefer-date-now': 'error' },
        overrides: [
          { files: ['**/*.js'], jsPlugins: ['./acme.js'], rules: { 'acme/no-foo': 'error' } },
        ],
      };
      const report = createMigrationReport();

      sanitizeMigratedOxlintConfig(config, new Set(), root, report);

      expect(Object.keys(config.rules!)).toEqual(rules);
      expect(config.overrides![0].jsPlugins).toEqual(['./acme.js']);
      expect(config.overrides![0].rules).toEqual(rules.length ? { 'acme/no-foo': 'error' } : {});
      expect(report.warnings).toHaveLength(rules.length === 2 ? 0 : 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each<[string, string, Array<string>]>([
    ['a file with a literal name', "export { default } from './plugin.js';\n", ['acme/no-foo']],
    ['a file with another literal name', "export { default } from './stale.js';\n", []],
    [
      'a file and changes its name',
      "import plugin from './stale.js';\nplugin.meta.name = 'acme';\nexport default plugin;\n",
      ['acme/no-foo', 'perf/prefer-date-now'],
    ],
    [
      'a package that does not show the name',
      "export { default } from '@acme/eslint-plugin';\n",
      ['acme/no-foo', 'perf/prefer-date-now'],
    ],
  ])('assigns rules to a local plugin that re-exports %s', (_description, source, rules) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-local-plugin-'));
    try {
      fs.writeFileSync(path.join(root, 'index.js'), source);
      for (const [file, name] of Object.entries({ plugin: 'acme', stale: 'stale' })) {
        fs.writeFileSync(
          path.join(root, `${file}.js`),
          `export default { meta: { name: '${name}' }, rules: {} };\n`,
        );
      }
      const config: OxlintConfig = {
        jsPlugins: ['./index.js'],
        rules: { 'acme/no-foo': 'warn', 'perf/prefer-date-now': 'error' },
      };

      sanitizeMigratedOxlintConfig(config, new Set(), root, createMigrationReport());

      expect(config.jsPlugins).toEqual(['./index.js']);
      expect(Object.keys(config.rules!)).toEqual(rules);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps the rules of a missing package when a local plugin has its name', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-local-plugin-'));
    try {
      fs.writeFileSync(path.join(root, 'acme.js'), "export default { meta: { name: 'acme' } };\n");
      const config: OxlintConfig = {
        jsPlugins: ['eslint-plugin-acme'],
        rules: { 'acme/no-foo': 'warn' },
        overrides: [
          { files: ['**/*.js'], jsPlugins: ['./acme.js'], rules: { 'acme/no-foo': 'error' } },
        ],
      };
      const expected = { ...structuredClone(config), jsPlugins: [] };
      const report = createMigrationReport();

      sanitizeMigratedOxlintConfig(config, new Set(), root, report);

      expect(config).toEqual(expected);
      expect(report.warnings).toEqual([expect.stringContaining(' eslint-plugin-acme.')]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps project files that an import map or a file URL names', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-local-plugin-'));
    try {
      // The `node_modules` directory above the project does not make its files a package.
      const root = path.join(tmpDir, 'node_modules/demo-app');
      fs.mkdirSync(root, { recursive: true });
      const plugin = path.join(root, 'acme.js');
      fs.writeFileSync(plugin, "export default { meta: { name: 'acme' } };\n");
      fs.writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify({ name: 'demo', imports: { '#lint/*': './*.js' } }),
      );
      const config: OxlintConfig = {
        jsPlugins: ['#lint/acme', pathToFileURL(plugin).href, '#missing'],
        rules: { 'acme/no-foo': 'error', 'perf/prefer-date-now': 'error' },
      };
      const jsPlugins = config.jsPlugins!.slice(0, 2);

      sanitizeMigratedOxlintConfig(config, new Set(), root);

      expect(config).toEqual({ jsPlugins, rules: { 'acme/no-foo': 'error' } });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.each(['./lint', './lint/index', './lint/index.js'])(
    'reads the name of the local plugin that Oxlint loads for %s',
    (specifier) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-local-plugin-'));
      try {
        fs.mkdirSync(path.join(root, 'lint'));
        fs.writeFileSync(
          path.join(root, 'lint/index.js'),
          "export default { meta: { name: 'acme' } };\n",
        );
        const config: OxlintConfig = {
          jsPlugins: [specifier],
          rules: { 'acme/no-foo': 'error', 'custom/no-foo': 'error' },
        };

        sanitizeMigratedOxlintConfig(config, new Set(), root);

        expect(config).toEqual({ jsPlugins: [specifier], rules: { 'acme/no-foo': 'error' } });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // An existing Vite+ project merges its configs before it installs dependencies.
  it.each([
    ['a listed package in an import map', '#lint', 'listed'],
    ['a file in an import map that is not built yet', '#built', 'acme'],
    ['a linked workspace package', 'eslint-plugin-linked', 'linked'],
    ['a linked workspace package in an import map', '#linked', 'linked'],
    ['a plugin that is not built yet and refers to itself', 'eslint-plugin-self', 'self'],
  ])('keeps %s if the target is not on disk', (_description, specifier, name) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-not-installed-'));
    try {
      fs.writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify({
          name: 'eslint-plugin-self',
          exports: './dist/index.js',
          imports: {
            '#lint': { node: 'eslint-plugin-listed/oxlint' },
            '#built': './dist/lint.js',
            '#linked': 'eslint-plugin-linked',
          },
        }),
      );
      const configDir = path.join(root, 'config');
      fs.mkdirSync(configDir);
      const config: OxlintConfig = {
        jsPlugins: [specifier, 'eslint-plugin-unlisted'],
        rules: { [`${name}/no-foo`]: 'error', 'unlisted/no-foo': 'error' },
      };

      sanitizeMigratedOxlintConfig(
        config,
        new Set(['eslint-plugin-listed']),
        configDir,
        undefined,
        {
          workspacePackages: new Set(['eslint-plugin-linked']),
          linksWorkspacePackages: true,
        },
      );

      expect(config).toEqual({
        jsPlugins: [specifier],
        rules: { [`${name}/no-foo`]: 'error' },
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes a plugin that refers to itself without `exports`', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-self-reference-'));
    try {
      fs.writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify({ name: 'eslint-plugin-self', main: './index.js' }),
      );
      fs.writeFileSync(path.join(root, 'index.js'), 'export default {};\n');
      const config: OxlintConfig = {
        jsPlugins: ['eslint-plugin-self'],
        rules: { 'self/no-foo': 'error' },
      };

      sanitizeMigratedOxlintConfig(config, new Set(), root);

      expect(config).toEqual({ jsPlugins: [], rules: {} });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([true, false])(
    'keeps a package that an import map names only if a package.json lists it: %s',
    (isListed) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-import-map-'));
      try {
        const packageDir = path.join(root, 'node_modules/eslint-plugin-acme');
        fs.mkdirSync(packageDir, { recursive: true });
        fs.writeFileSync(path.join(packageDir, 'package.json'), '{"name":"eslint-plugin-acme"}');
        fs.writeFileSync(path.join(packageDir, 'index.js'), '');
        fs.writeFileSync(
          path.join(root, 'package.json'),
          JSON.stringify({ name: 'demo', imports: { '#lint': 'eslint-plugin-acme' } }),
        );
        // The name of this plugin is not known, so only the missing package shows that the
        // `acme` rule has no provider.
        fs.writeFileSync(path.join(root, 'other.js'), "export { default } from './impl.js';\n");
        const config: OxlintConfig = {
          jsPlugins: ['#lint', './other.js'],
          rules: { 'acme/no-foo': 'error', 'other/no-foo': 'error' },
        };
        const expected = isListed
          ? structuredClone(config)
          : { jsPlugins: ['./other.js'], rules: { 'other/no-foo': 'error' } };
        const report = createMigrationReport();

        sanitizeMigratedOxlintConfig(
          config,
          new Set(isListed ? ['eslint-plugin-acme'] : []),
          root,
          report,
        );

        expect(config).toEqual(expected);
        expect(report.warnings).toHaveLength(isListed ? 0 : 2);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('keeps a linked workspace plugin that no package.json lists', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-linked-plugin-')));
    try {
      for (const [dir, name] of [
        ['packages/lint', '@acme/lint'],
        // The next install can remove these packages.
        ['tools/lint', 'eslint-plugin-linked'],
        ['node_modules/eslint-plugin-hoisted', 'eslint-plugin-hoisted'],
      ]) {
        fs.mkdirSync(path.join(root, dir), { recursive: true });
        fs.writeFileSync(path.join(root, dir, 'package.json'), JSON.stringify({ name }));
        fs.writeFileSync(path.join(root, dir, 'index.js'), '');
      }
      fs.mkdirSync(path.join(root, 'node_modules/@acme'));
      for (const [target, link] of [
        ['packages/lint', '@acme/lint'],
        ['tools/lint', 'eslint-plugin-linked'],
      ]) {
        fs.symlinkSync(path.join(root, target), path.join(root, 'node_modules', link), 'junction');
      }
      const config: OxlintConfig = {
        jsPlugins: ['@acme/lint', 'eslint-plugin-linked', 'eslint-plugin-hoisted'],
        rules: { 'acme/no-foo': 'error', 'linked/no-foo': 'error', 'hoisted/no-foo': 'error' },
      };

      sanitizeMigratedOxlintConfig(config, new Set(), root, undefined, {
        workspacePackages: new Set(['@acme/lint']),
      });

      expect(config).toEqual({ jsPlugins: ['@acme/lint'], rules: { 'acme/no-foo': 'error' } });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // The type of `lint.plugins` has only the native names, so an alias fails the type check of
  // vite.config.ts.
  it.each([false, true])('writes native plugin names in plugins (extends: %s)', (usesExtends) => {
    const config: OxlintConfig = JSON.parse(`{
      "jsPlugins": ["eslint-plugin-acme"],
      "plugins": ["eslint-plugin-react", "react-hooks", "import-x", "@typescript-eslint", "@next/next", "acme"],
      "rules": { "acme/no-foo": "error" },
      "overrides": [{ "files": ["*.ts"], "plugins": ["jsx-a11y-x", "custom"] }]
    }`);
    const report = createMigrationReport();

    sanitizeMigratedOxlintConfig(config, new Set(['eslint-plugin-acme']), os.tmpdir(), report, {
      usesExtends,
    });

    expect(config.plugins).toEqual(['react', 'import', 'typescript', 'nextjs']);
    expect(config.overrides![0].plugins).toEqual(['jsx-a11y']);
    expect(config.rules).toEqual({ 'acme/no-foo': 'error' });
    expect(report.warnings).toEqual([expect.stringContaining('acme, custom.')]);
  });
});

describe('ensureSvelteRuneGlobals', () => {
  it('adds all built-in runes to Svelte overrides', () => {
    const config: OxlintConfig = {
      overrides: [{ files: ['*.svelte', '**/*.svelte.ts'] }],
    };

    ensureSvelteRuneGlobals(config);

    expect(config.overrides?.[0]?.globals).toEqual({
      $state: 'readonly',
      $derived: 'readonly',
      $effect: 'readonly',
      $props: 'readonly',
      $bindable: 'readonly',
      $inspect: 'readonly',
      $host: 'readonly',
    });
  });

  it('preserves existing globals and explicit rune values', () => {
    const config: OxlintConfig = {
      overrides: [
        {
          files: ['**/*.svelte'],
          globals: { customGlobal: 'writable', $state: 'writable' },
        },
      ],
    };

    ensureSvelteRuneGlobals(config);

    expect(config.overrides?.[0]?.globals).toMatchObject({
      customGlobal: 'writable',
      $state: 'writable',
      $props: 'readonly',
    });
  });

  it('detects Svelte in brace-expanded override patterns', () => {
    const config: OxlintConfig = {
      overrides: [{ files: ['**/*.{js,ts,svelte}'] }],
    };

    ensureSvelteRuneGlobals(config);

    expect(config.overrides?.[0]?.globals).toMatchObject({
      $props: 'readonly',
    });
  });

  it('does not modify unrelated or negated-only overrides', () => {
    const config: OxlintConfig = {
      overrides: [{ files: ['**/*.ts'] }, { files: ['!**/*.svelte'] }],
    };

    ensureSvelteRuneGlobals(config);

    expect(config.overrides).toEqual([{ files: ['**/*.ts'] }, { files: ['!**/*.svelte'] }]);
  });
});

describe('mergeViteConfigFiles — Svelte rune globals', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-svelte-runes-'));
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'test' }));
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({});\n",
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('merges built-in rune globals into the final lint config', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.oxlintrc.json'),
      JSON.stringify({
        overrides: [
          {
            files: ['**/*.{js,ts,svelte}'],
            globals: { customGlobal: 'writable' },
          },
        ],
      }),
    );

    mergeViteConfigFiles(tmpDir, true);

    const viteConfig = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toMatch(/["']\$props["']\s*:\s*["']readonly["']/);
    expect(viteConfig).toMatch(/["']\$host["']\s*:\s*["']readonly["']/);
    expect(viteConfig).toMatch(/["']customGlobal["']\s*:\s*["']writable["']/);
    expect(fs.existsSync(path.join(tmpDir, '.oxlintrc.json'))).toBe(false);
  });
});

function writePkgAt(dir: string, pkg: JsonObject): string {
  fs.mkdirSync(dir, { recursive: true });
  const packageJsonPath = path.join(dir, 'package.json');
  fs.writeFileSync(packageJsonPath, JSON.stringify(pkg));
  return packageJsonPath;
}

describe('detectIncompatibleEslintIntegration', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-incompat-eslint-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns "@nuxt/eslint" when listed in devDependencies', () => {
    writePkgAt(tmpDir, { devDependencies: { '@nuxt/eslint': '^1.0.0' } });
    expect(detectIncompatibleEslintIntegration(tmpDir)).toBe('@nuxt/eslint');
  });

  it('returns "@nuxt/eslint" when listed in dependencies', () => {
    writePkgAt(tmpDir, { dependencies: { '@nuxt/eslint': '^1.0.0' } });
    expect(detectIncompatibleEslintIntegration(tmpDir)).toBe('@nuxt/eslint');
  });

  it('detects when @nuxt/eslint lives in a workspace package, not the root', () => {
    writePkgAt(tmpDir, { name: 'root' });
    writePkgAt(path.join(tmpDir, 'packages/app'), {
      name: 'app',
      devDependencies: { '@nuxt/eslint': '^1.0.0' },
    });
    expect(
      detectIncompatibleEslintIntegration(tmpDir, [{ name: 'app', path: 'packages/app' }]),
    ).toBe('@nuxt/eslint');
  });

  it('returns undefined when @nuxt/eslint is absent', () => {
    writePkgAt(tmpDir, {
      devDependencies: { eslint: '^9.0.0', '@nuxt/kit': '^3.0.0' },
    });
    expect(detectIncompatibleEslintIntegration(tmpDir)).toBeUndefined();
  });

  it('returns undefined when package.json is missing', () => {
    expect(detectIncompatibleEslintIntegration(tmpDir)).toBeUndefined();
  });
});

function installElectronVite(dir: string, version: string) {
  writePkgAt(path.join(dir, 'node_modules/electron-vite'), { name: 'electron-vite', version });
}

describe('checkElectronViteVersion', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-electron-vite-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects an installed electron-vite before 6.0.0 that the package lists', () => {
    writePkgAt(tmpDir, { devDependencies: { 'electron-vite': '^5.0.0' } });
    installElectronVite(tmpDir, '5.0.0');
    expect(checkElectronViteVersion([tmpDir])).toBe(false);
  });

  it('accepts electron-vite 6 and projects without electron-vite', () => {
    writePkgAt(tmpDir, { devDependencies: { 'electron-vite': '^6.0.0' } });
    installElectronVite(tmpDir, '6.0.0');
    expect(checkElectronViteVersion([tmpDir])).toBe(true);
    writePkgAt(tmpDir, {});
    expect(checkElectronViteVersion([tmpDir])).toBe(true);
  });

  it('checks the workspace package that lists electron-vite', () => {
    writePkgAt(tmpDir, { name: 'root' });
    installElectronVite(tmpDir, '5.0.0');
    const appDir = path.join(tmpDir, 'apps/desktop');
    writePkgAt(appDir, { name: 'desktop', devDependencies: { 'electron-vite': '^5.0.0' } });
    expect(checkElectronViteVersion([tmpDir])).toBe(true);
    expect(checkElectronViteVersion([tmpDir, appDir])).toBe(false);
  });
});

describe('setPackageManager', () => {
  let tmpDir: string;

  const downloadResult = {
    name: 'pnpm',
    installDir: '/tmp/install',
    binPrefix: '/tmp/install/bin',
    binPaths: {},
    packageName: 'pnpm',
    version: '11.5.1',
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const readPkg = () => readJson(path.join(tmpDir, 'package.json'));

  it('writes devEngines.packageManager when neither field exists', () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'x' }, null, 2));
    setPackageManager(tmpDir, downloadResult);
    expect(readPkg().devEngines).toEqual({
      packageManager: { name: 'pnpm', version: '11.5.1', onFail: 'download' },
    });
  });

  it('keeps an existing packageManager field untouched', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'x', packageManager: 'npm@10.5.0' }, null, 2),
    );
    setPackageManager(tmpDir, downloadResult);
    const pkg = readPkg();
    expect(pkg.packageManager).toBe('npm@10.5.0');
    expect(pkg.devEngines).toBeUndefined();
  });

  it('preserves an existing devEngines.runtime entry', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify(
        { name: 'x', devEngines: { runtime: { name: 'node', version: '^24.0.0' } } },
        null,
        2,
      ),
    );
    setPackageManager(tmpDir, downloadResult);
    expect(readPkg().devEngines).toEqual({
      runtime: { name: 'node', version: '^24.0.0' },
      packageManager: { name: 'pnpm', version: '11.5.1', onFail: 'download' },
    });
  });

  it('replaces a malformed devEngines value instead of spreading it', () => {
    // spreading a string would corrupt the field with numeric index keys
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'x', devEngines: 'oops' }, null, 2),
    );
    setPackageManager(tmpDir, downloadResult);
    expect(readPkg().devEngines).toEqual({
      packageManager: { name: 'pnpm', version: '11.5.1', onFail: 'download' },
    });
  });
});

describe('migrateSetupVpVersion', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-setup-vp-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('updates exact v1 references in workflows and composite actions', () => {
    const workflowsDir = path.join(tmpDir, '.github', 'workflows');
    const actionDir = path.join(tmpDir, '.github', 'actions', 'setup');
    fs.mkdirSync(path.join(workflowsDir, 'nested.yml'), { recursive: true });
    fs.mkdirSync(actionDir, { recursive: true });

    const workflowPath = path.join(workflowsDir, 'ci.yml');
    fs.writeFileSync(
      workflowPath,
      [
        'steps:',
        '  - uses: voidzero-dev/setup-vp@v1',
        "  - uses: 'voidzero-dev/setup-vp@v1' # keep this comment",
        '  - uses: "voidzero-dev/setup-vp@v1"',
        '  - uses: voidzero-dev/setup-vp@v1.16.1',
        '  - uses: voidzero-dev/setup-vp@v10',
        '  - uses: voidzero-dev/setup-vp@313600b',
        '  # - uses: voidzero-dev/setup-vp@v1',
        '',
      ].join('\r\n'),
    );
    const actionPath = path.join(actionDir, 'action.yaml');
    fs.writeFileSync(
      actionPath,
      'runs:\n  using: composite\n  steps:\n    - uses : voidzero-dev/setup-vp@v1\n',
    );
    const nestedWorkflowPath = path.join(workflowsDir, 'nested.yml', 'ignored.yml');
    fs.writeFileSync(nestedWorkflowPath, '- uses: voidzero-dev/setup-vp@v1\n');
    const report = createMigrationReport();

    const updatedFiles = migrateSetupVpVersion(tmpDir, report).map((filePath) =>
      filePath.split(path.sep).join('/'),
    );

    expect(updatedFiles).toHaveLength(2);
    expect(updatedFiles).toEqual(
      expect.arrayContaining(['.github/workflows/ci.yml', '.github/actions/setup/action.yaml']),
    );
    expect(fs.readFileSync(workflowPath, 'utf8')).toBe(
      [
        'steps:',
        `  - uses: voidzero-dev/setup-vp@${SETUP_VP_VERSION}`,
        `  - uses: 'voidzero-dev/setup-vp@${SETUP_VP_VERSION}' # keep this comment`,
        `  - uses: "voidzero-dev/setup-vp@${SETUP_VP_VERSION}"`,
        '  - uses: voidzero-dev/setup-vp@v1.16.1',
        '  - uses: voidzero-dev/setup-vp@v10',
        '  - uses: voidzero-dev/setup-vp@313600b',
        '  # - uses: voidzero-dev/setup-vp@v1',
        '',
      ].join('\r\n'),
    );
    expect(fs.readFileSync(actionPath, 'utf8')).toContain(
      `uses : voidzero-dev/setup-vp@${SETUP_VP_VERSION}`,
    );
    expect(fs.readFileSync(nestedWorkflowPath, 'utf8')).toContain('setup-vp@v1');
    expect(report.setupVpVersionUpdatedFileCount).toBe(2);

    expect(migrateSetupVpVersion(tmpDir, report)).toEqual([]);
    expect(report.setupVpVersionUpdatedFileCount).toBe(2);
  });

  it('updates composite actions elsewhere under .github and stays within that directory', () => {
    const actionPath = path.join(tmpDir, '.github', 'ci', 'actions', 'setup', 'action.yml');
    const nonCompositePath = path.join(
      tmpDir,
      '.github',
      'ci',
      'actions',
      'javascript',
      'action.yml',
    );
    const outsideScopePath = path.join(tmpDir, 'ci', 'actions', 'outside-scope', 'action.yml');
    const compositeAction =
      'runs:\n  using: composite\n  steps:\n    - uses: voidzero-dev/setup-vp@v1\n';
    const nonCompositeAction = [
      'inputs:',
      '  example:',
      '    description: Example workflow text',
      '    default: |',
      '      - uses: voidzero-dev/setup-vp@v1',
      'runs:',
      '  using: node20',
      '  main: index.js',
      '',
    ].join('\n');

    fs.mkdirSync(path.dirname(actionPath), { recursive: true });
    fs.mkdirSync(path.dirname(nonCompositePath), { recursive: true });
    fs.mkdirSync(path.dirname(outsideScopePath), { recursive: true });
    fs.writeFileSync(actionPath, compositeAction);
    fs.writeFileSync(nonCompositePath, nonCompositeAction);
    fs.writeFileSync(outsideScopePath, compositeAction);
    const report = createMigrationReport();

    const updatedFiles = migrateSetupVpVersion(tmpDir, report).map((filePath) =>
      filePath.split(path.sep).join('/'),
    );

    expect(updatedFiles).toEqual(['.github/ci/actions/setup/action.yml']);
    expect(fs.readFileSync(actionPath, 'utf8')).toContain(
      `uses: voidzero-dev/setup-vp@${SETUP_VP_VERSION}`,
    );
    expect(fs.readFileSync(nonCompositePath, 'utf8')).toBe(nonCompositeAction);
    expect(fs.readFileSync(outsideScopePath, 'utf8')).toBe(compositeAction);
    expect(report.setupVpVersionUpdatedFileCount).toBe(1);
  });
});

describe('detectNodeVersionManagerFile', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns undefined when no version files found', () => {
    expect(detectNodeVersionManagerFile(tmpDir)).toBeUndefined();
  });

  it('returns undefined when .node-version already exists', () => {
    fs.writeFileSync(path.join(tmpDir, '.node-version'), '20.5.0\n');
    fs.writeFileSync(path.join(tmpDir, '.nvmrc'), 'v20.5.0\n');
    expect(detectNodeVersionManagerFile(tmpDir)).toBeUndefined();
  });

  it('detects volta node in package.json', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ volta: { node: '20.5.0' } }),
    );
    expect(detectNodeVersionManagerFile(tmpDir)).toEqual({
      file: 'package.json',
      voltaNodeVersion: '20.5.0',
    });
  });

  it('returns undefined when .nvmrc exists even with volta', () => {
    fs.writeFileSync(path.join(tmpDir, '.nvmrc'), 'v20.5.0\n');
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ volta: { node: '18.0.0' } }),
    );
    expect(detectNodeVersionManagerFile(tmpDir)).toBeUndefined();
  });

  it('returns undefined when .node-version already exists even with volta', () => {
    fs.writeFileSync(path.join(tmpDir, '.node-version'), '20.5.0\n');
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ volta: { node: '20.5.0' } }),
    );
    expect(detectNodeVersionManagerFile(tmpDir)).toBeUndefined();
  });
});

describe('migrateNodeVersionManagerFile', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('migrates volta node version to .node-version', () => {
    const ok = migrateNodeVersionManagerFile(tmpDir, {
      file: 'package.json',
      voltaNodeVersion: '20.5.0',
    });
    expect(ok).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, '.node-version'), 'utf8')).toBe('20.5.0\n');
  });

  it('sets nodeVersionFileMigrated and manualSteps in report for volta migration', () => {
    const report = createMigrationReport();
    migrateNodeVersionManagerFile(
      tmpDir,
      { file: 'package.json', voltaNodeVersion: '20.5.0' },
      report,
    );
    expect(report.nodeVersionFileMigrated).toBe(true);
    expect(report.manualSteps).toContain('Remove the "volta" field from package.json');
  });

  it('normalizes volta.node "lts" to "lts/*"', () => {
    const ok = migrateNodeVersionManagerFile(tmpDir, {
      file: 'package.json',
      voltaNodeVersion: 'lts',
    });
    expect(ok).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, '.node-version'), 'utf8')).toBe('lts/*\n');
  });

  it('returns false and warns when volta.node is a partial version', () => {
    const report = createMigrationReport();
    const ok = migrateNodeVersionManagerFile(
      tmpDir,
      { file: 'package.json', voltaNodeVersion: '20' },
      report,
    );
    expect(ok).toBe(false);
    expect(report.warnings.length).toBe(1);
    expect(fs.existsSync(path.join(tmpDir, '.node-version'))).toBe(false);
  });
});

function makeWorkspaceInfo(
  rootDir: string,
  packageManager: PackageManager,
  version = '10.33.0',
): WorkspaceInfo {
  return {
    rootDir,
    isMonorepo: false,
    monorepoScope: '',
    workspacePatterns: [],
    parentDirs: [],
    packageManager,
    packageManagerVersion: version,
    downloadPackageManager: {
      name: packageManager,
      installDir: '/tmp',
      binPrefix: '/tmp/bin',
      binPaths: {},
      packageName: packageManager,
      version,
    },
    packages: [],
  };
}

function checkBootstrapPass(workspace: WorkspaceInfo, expectedChange: boolean): void {
  const { rootDir, packageManager, packages, packageManagerVersion } = workspace;
  const pending = detectVitePlusBootstrapPending(
    rootDir,
    packageManager,
    packages,
    packageManagerVersion,
  );
  expect(pending).toBe(expectedChange);
  expect(ensureVitePlusBootstrap(workspace).changed).toBe(expectedChange);
}

describe('first migration preserves pnpm workspace membership', () => {
  let project: string;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-workspace-members-'));
    fs.writeFileSync(
      path.join(project, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        workspaces: ['packages/*', '!packages/fixtures'],
      }),
    );
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  it.each([undefined, 'catalog:\n  example: ^1.0.0\n'])(
    'writes detected globs when the workspace file has no packages: %s',
    (existing) => {
      const workspaceFile = path.join(project, 'pnpm-workspace.yaml');
      if (existing !== undefined) {
        fs.writeFileSync(workspaceFile, existing);
      }
      const workspace = makeWorkspaceInfo(project, PackageManager.pnpm, '11.24.0');
      workspace.isMonorepo = true;
      workspace.workspacePatterns = ['packages/*', '!packages/fixtures'];

      rewriteMonorepo(workspace, true, true);

      expect(readYamlObject(workspaceFile).packages).toEqual(workspace.workspacePatterns);
      expect(readYamlObject(workspaceFile).catalog).toMatchObject(
        existing ? { example: '^1.0.0' } : {},
      );
      const migrated = fs.readFileSync(workspaceFile, 'utf8');
      rewriteMonorepo(workspace, true, true);
      expect(fs.readFileSync(workspaceFile, 'utf8')).toBe(migrated);
    },
  );

  it('preserves an existing packages field', () => {
    const workspaceFile = path.join(project, 'pnpm-workspace.yaml');
    fs.writeFileSync(workspaceFile, 'packages:\n  - apps/*\n');
    const workspace = makeWorkspaceInfo(project, PackageManager.pnpm);
    workspace.isMonorepo = true;
    workspace.workspacePatterns = ['packages/*'];

    rewriteMonorepo(workspace, true, true);

    expect(readYamlObject(workspaceFile).packages).toEqual(['apps/*']);
  });
});

function readYaml(filePath: string): string {
  return fs.readFileSync(filePath, 'utf8');
}

function readYamlObject(filePath: string): JsonObject {
  return fixtureObject(parseYaml(readYaml(filePath)));
}

function overrideFile(manager: PackageManager, version: string) {
  return manager === PackageManager.pnpm && pnpmSupportsWorkspaceSettings(version)
    ? 'pnpm-workspace.yaml'
    : 'package.json';
}
function overrideMap(pkg: JsonObject, manager: PackageManager, version: string) {
  if (manager === PackageManager.pnpm && !pnpmSupportsWorkspaceSettings(version)) {
    return fixtureObject(pkg.pnpm).overrides;
  }
  return fixtureObject(pkg[manager === PackageManager.yarn ? 'resolutions' : 'overrides']);
}

describe('a project that declares no package manager', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-undeclared-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // The migration writes settings for the release that runs. The next run knows only `default`.
  const releases = [
    [PackageManager.pnpm, '11.24.0'],
    [PackageManager.npm, '11.0.0'],
    [PackageManager.yarn, '4.19.0'],
    [PackageManager.yarn, '3.8.7'],
    [PackageManager.bun, '1.4.4'],
  ] as const;
  const manifests = [
    ['Vite', { devDependencies: { vite: '^7.0.0' } }],
    ['Vitest without Vite', { devDependencies: { '@vitest/coverage-v8': '^4.0.0' } }],
  ] as const;

  it.each(
    releases.flatMap(([manager, version]) =>
      manifests.flatMap(([name, manifest]) =>
        [false, true].map((isMonorepo) => ({ manager, version, name, manifest, isMonorepo })),
      ),
    ),
  )(
    'is up to date after a migration with $manager $version, $name, and isMonorepo: $isMonorepo',
    ({ manager, version, manifest, isMonorepo }) => {
      const workspace = {
        ...makeWorkspaceInfo(tmpDir, manager, version),
        isMonorepo,
        workspacePatterns: isMonorepo ? ['packages/*'] : [],
        packages: isMonorepo ? [{ name: 'app', path: 'packages/app' }] : [],
      };
      const file = path.join(tmpDir, 'package.json');
      if (isMonorepo) {
        fs.writeFileSync(file, JSON.stringify({ name: 'root', workspaces: ['packages/*'] }));
        fs.mkdirSync(path.join(tmpDir, 'packages/app'), { recursive: true });
        fs.writeFileSync(
          path.join(tmpDir, 'packages/app/package.json'),
          JSON.stringify({ name: 'app', ...manifest }),
        );
        rewriteMonorepo(workspace, true, true);
      } else {
        fs.writeFileSync(file, JSON.stringify({ name: 'app', ...manifest }));
        rewriteStandaloneProject(tmpDir, workspace, true, true);
      }
      ensureVitePlusBootstrap(workspace);
      const pending = (release: string) =>
        detectVitePlusBootstrapPending(tmpDir, manager, workspace.packages, release);
      expect(pending(version)).toBe(false);
      expect(pending('default')).toBe(false);
      // An unknown release can be too old for `catalog:`.
      expect(pending(UNKNOWN_PACKAGE_MANAGER_VERSION)).toBe(
        fs.readFileSync(file, 'utf8').includes('"catalog:"'),
      );

      const pkg = readJson(file);
      fixtureObject(pkg.devDependencies)['vite-plus'] = '1.0.0';
      fs.writeFileSync(file, JSON.stringify(pkg));
      expect(pending('default')).toBe(true);
    },
  );

  it('reads `catalogs.default` as the default catalog of the latest Bun', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        workspaces: { packages: ['packages/*'], catalogs: { default: { vite: '^7.0.0' } } },
        devDependencies: { vite: 'catalog:' },
      }),
    );
    const workspace = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.bun, '1.4.4'),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
    };
    rewriteMonorepo(workspace, true, true);
    ensureVitePlusBootstrap(workspace);

    const pending = (release: string) =>
      detectVitePlusBootstrapPending(tmpDir, PackageManager.bun, [], release);
    expect(pending('1.4.4')).toBe(false);
    expect(pending('default')).toBe(false);
  });
});

describe('WebDriverIO browser overrides', () => {
  let tmpDir: string;
  const provider = '@vitest/browser-webdriverio';
  const browser = '@vitest/browser';
  const managers = [
    [PackageManager.pnpm, '10.33.0'],
    [PackageManager.pnpm, '10.5.0'],
    [PackageManager.pnpm, '9.4.0'],
    [PackageManager.npm, '11.0.0'],
    [PackageManager.yarn, '4.11.0'],
    [PackageManager.bun, '1.3.11'],
  ] as const;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-browser-override-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function readOverrides(manager: PackageManager, version: string) {
    const file = overrideFile(manager, version);
    const pkg = file.endsWith('.yaml')
      ? readYamlObject(path.join(tmpDir, file))
      : readJson(path.join(tmpDir, file));
    return overrideMap(pkg, manager, version);
  }

  it.each(managers)('adds and repairs the override on %s %s', (manager, version) => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { [provider]: '^5.2.0', [browser]: '5.0.0' },
      }),
    );
    const workspace = makeWorkspaceInfo(tmpDir, manager, version);
    rewriteStandaloneProject(tmpDir, workspace, true, true);
    const key = manager === PackageManager.pnpm ? pnpmOverrideKey(browser) : browser;
    expect(readOverrides(manager, version)).toHaveProperty([key], VITEST_VERSION);
    expect(
      fixtureObject(readJson(path.join(tmpDir, 'package.json')).devDependencies)[provider],
    ).toBe('^5.2.0');
    expect(detectVitePlusBootstrapPending(tmpDir, manager, [], version)).toBe(false);

    // Only this override is stale: it must trigger existing-Vite+ reconciliation.
    const file = path.join(tmpDir, overrideFile(manager, version));
    const pkg = file.endsWith('.yaml') ? readYamlObject(file) : readJson(file);
    fixtureObject(overrideMap(pkg, manager, version))[key] = '5.0.0';
    fs.writeFileSync(file, JSON.stringify(pkg));
    expect(detectVitePlusBootstrapPending(tmpDir, manager, [], version)).toBe(true);
    expect(ensureVitePlusBootstrap(workspace).changed).toBe(true);
    expect(readOverrides(manager, version)).toHaveProperty([key], VITEST_VERSION);
    expect(detectVitePlusBootstrapPending(tmpDir, manager, [], version)).toBe(false);
    expect(ensureVitePlusBootstrap(workspace).changed).toBe(false);
  });

  it.each(managers)('detects the provider in a workspace member on %s %s', (manager, version) => {
    fs.mkdirSync(path.join(tmpDir, 'packages/browser'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'packages/browser/package.json'),
      JSON.stringify({ name: 'browser', devDependencies: { [provider]: '5.0.0' } }),
    );
    const workspace = {
      ...makeWorkspaceInfo(tmpDir, manager, version),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: [{ name: 'browser', path: 'packages/browser' }],
    };
    rewriteMonorepo(workspace, true, true);
    const key = manager === PackageManager.pnpm ? pnpmOverrideKey(browser) : browser;
    expect(readOverrides(manager, version)).toHaveProperty([key], VITEST_VERSION);
    // Reconcile workspace package-manager fields, then check repeat-run stability.
    ensureVitePlusBootstrap(workspace);
    expect(readOverrides(manager, version)).toHaveProperty([key], VITEST_VERSION);
    expect(detectVitePlusBootstrapPending(tmpDir, manager, workspace.packages, version)).toBe(
      false,
    );
    expect(ensureVitePlusBootstrap(workspace).changed).toBe(false);
  });

  it.each(managers)(
    'does not add the override for standalone webdriverio on %s %s',
    (manager, version) => {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ name: 'test', devDependencies: { webdriverio: '^9' } }),
      );
      rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, manager, version), true, true);
      expect(readOverrides(manager, version)).not.toHaveProperty(browser);
      expect(readOverrides(manager, version)).not.toHaveProperty(pnpmOverrideKey(browser));
    },
  );
});

describe('ensureVitePlusBootstrap', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-bootstrap-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('adds missing npm overrides without introducing a package manager pin', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { 'vite-plus': 'latest' } }),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(true);

    const report = createMigrationReport();
    const result = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.npm), report);

    expect(result.changed).toBe(true);
    expect(report.packageManagerBootstrapConfigured).toBe(true);
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(false);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(fixtureObject(pkg, 'overrides').vite).toContain('@voidzero-dev/vite-plus-core');
    // Common case (no @vitest/* dep, no vitest source): `vitest` is NOT managed —
    // it arrives transitively through vite-plus, so no override is written.
    expect(fixtureObject(pkg, 'overrides').vitest).toBeUndefined();
    expect(pkg.devEngines).toBeUndefined();
  });

  it('creates the pnpm-workspace.yaml catalog on a standalone pnpm 9.5-10.6.1 upgrade and converges', () => {
    // Existing-Vite+ standalone project, pnpm 10.5.0: catalogs are supported
    // (>= 9.5.0) so the reconcile rewrites the toolchain deps to `catalog:`,
    // but no pnpm-workspace.yaml exists yet. The catalog entries MUST be
    // created or the post-migration install cannot resolve `catalog:`.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        packageManager: 'pnpm@10.5.0',
        devDependencies: { 'vite-plus': '^0.1.24' },
      }),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm, [], '10.5.0')).toBe(true);

    const result = ensureVitePlusBootstrap(
      makeWorkspaceInfo(tmpDir, PackageManager.pnpm, '10.5.0'),
    );
    expect(result.changed).toBe(true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:');
    expect(fixtureObject(pkg, 'devDependencies').vite).toBeUndefined();
    const workspaceYaml = readYaml(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspaceYaml).toContain('vite-plus:');
    expect(workspaceYaml).toContain('@voidzero-dev/vite-plus-core');

    // A fully migrated project must converge to the "already using Vite+"
    // fast exit instead of re-running the bootstrap forever.
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm, [], '10.5.0')).toBe(false);
  });

  it('adds the direct bun `vite` edge as `catalog:` (not the concrete core alias) so the vitest peer resolves on a WORKSPACE upgrade', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        // A non-empty `workspaces` makes this a real bun workspace, where bun
        // resolves `catalog:` references. A standalone bun project (no
        // `workspaces`) must NOT use catalogs — covered by the test below.
        workspaces: ['packages/*'],
        devDependencies: { 'vite-plus': 'latest', vitest: '4.1.9' },
        overrides: { vite: 'npm:@voidzero-dev/vite-plus-core@0.1.0' },
        devEngines: {
          packageManager: { name: 'bun', version: '1.2.0', onFail: 'download' },
        },
      }),
    );

    const result = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.bun));

    expect(result.changed).toBe(true);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    // Bun needs `vite` as a DIRECT dependency for vitest's `vite` peer to resolve
    // before overrides apply (oven-sh/bun#8406). A `catalog:` edge satisfies that
    // (catalog refs resolve during the dependency-graph build) and keeps the
    // direct edge consistent with the catalog/override sinks instead of leaking a
    // concrete alias. Verified on bun 1.3.11.
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], 'catalog:');
    // The injected `vite` must land in SORTED position (oxfmt sorts package.json
    // and `vp migrate` has no later format pass), i.e. before the existing
    // `vite-plus` entry rather than appended after it.
    const devKeys = Object.keys(fixtureObject(pkg, 'devDependencies'));
    expect(devKeys).toEqual([...devKeys].toSorted());
    // The direct `vite` edge is inserted before the existing `vite-plus` entry.
    // (A non-managed direct `vitest` is removed in this common case, arriving
    // transitively through vite-plus.)
    expect(devKeys).toEqual(['vite', 'vite-plus']);
    // The bootstrap path writes a bun catalog mapping `vite` -> vite-plus-core,
    // so the `catalog:` direct edge resolves to the managed core build.
    expect(fixtureObject(pkg, 'catalog').vite).toContain('@voidzero-dev/vite-plus-core');
  });

  it('keeps a bun WORKSPACE `catalog:` override instead of inlining it against a stale catalog', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        workspaces: ['packages/*'],
        devDependencies: { 'vite-plus': 'catalog:' },
        overrides: { vite: 'catalog:' },
        catalog: {
          vite: 'npm:@voidzero-dev/vite-plus-core@0.1.0',
          'vite-plus': '0.1.0',
        },
        devEngines: {
          packageManager: { name: 'bun', version: '1.2.0', onFail: 'download' },
        },
      }),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.bun));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['overrides', 'vite'], 'catalog:');
    // The catalog is rewritten off the stale core@0.1.0 alias.
    expect(fixtureObject(pkg, 'catalog').vite).toContain('@voidzero-dev/vite-plus-core');
    expect(fixtureObject(pkg, 'catalog').vite).not.toContain('@0.1.0');
  });

  it('keeps a STANDALONE bun project on concrete specs (no `catalog:`, no catalog field) on upgrade', () => {
    // Regression for the OneSignal-Website-SDK upgrade: a standalone
    // (non-workspace) bun project already on Vite+ with concrete specs. Bun
    // resolves `catalog:` references ONLY inside a workspace (a root
    // package.json with a `workspaces` field), so converting these edges to
    // `catalog:` and writing a top-level `catalog` field makes `bun install`
    // abort with "vite@catalog: failed to resolve". The upgrade path must keep
    // every managed spec concrete and write NO catalog field, mirroring the
    // fresh standalone path (rewriteBunCatalog runs only on monorepo roots). A
    // direct `@vitest/coverage-v8` dep keeps vitest a direct-usage signal so the
    // managed `vitest` spec survives (and must stay concrete, not `catalog:`).
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'standalone-bun',
        devDependencies: {
          '@vitest/coverage-v8': '4.1.9',
          vite: 'npm:@voidzero-dev/vite-plus-core@0.1.24',
          'vite-plus': '0.1.24',
          vitest: '4.1.9',
        },
        overrides: {
          vite: 'npm:@voidzero-dev/vite-plus-core@0.1.24',
          vitest: '4.1.9',
        },
        devEngines: {
          packageManager: { name: 'bun', version: '1.2.0', onFail: 'download' },
        },
      }),
    );

    const result = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.bun));
    expect(result.changed).toBe(true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    // No bun catalog field is written for a standalone (non-workspace) project,
    // and no `workspaces` field is fabricated.
    expect(pkg.catalog).toBeUndefined();
    expect(pkg.workspaces).toBeUndefined();
    // Managed install specs re-pin to the active toolchain target and stay
    // concrete: `vite` via the core alias, `vite-plus` at the version, `vitest`
    // at the bundled version.
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], VITE_PLUS_OVERRIDE_PACKAGES.vite);
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'latest');
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], VITEST_VERSION);
    // Overrides stay concrete too (bun resolves these regardless, but a
    // `catalog:` override would still dangle without a catalog).
    expect(pkg).toHaveProperty(['overrides', 'vite'], VITE_PLUS_OVERRIDE_PACKAGES.vite);
    expect(pkg).toHaveProperty(['overrides', 'vitest'], VITEST_VERSION);
    // Nothing collapses to a dangling `catalog:` reference.
    for (const spec of [
      ...Object.values(fixtureObject(pkg, 'devDependencies')),
      ...Object.values(fixtureObject(pkg, 'overrides')),
    ]) {
      expect(spec).not.toMatch(/^catalog:/);
    }
    // A second pass is a no-op: the standalone project is already settled.
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.bun)).toBe(false);
  });

  it.each([
    { alias: VITE_PLUS_OVERRIDE_PACKAGES.vite, pending: false },
    { alias: 'npm:@voidzero-dev/vite-plus-core@0.1.0', pending: true },
  ])('preserves nested Bun overrides on upgrade from $alias', ({ alias, pending }) => {
    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.bun, '1.4.5');
    const packageJsonPath = writePkgAt(tmpDir, {
      name: 'app',
      devDependencies: { vite: VITE_PLUS_OVERRIDE_PACKAGES.vite, 'vite-plus': 'latest' },
      overrides: { vite: { '.': alias, postcss: '8.5.32' } },
    });

    for (const changed of [pending, false]) {
      checkBootstrapPass(workspace, changed);
      expect(readJson(packageJsonPath).overrides).toEqual({
        vite: { '.': VITE_PLUS_OVERRIDE_PACKAGES.vite, postcss: '8.5.32' },
      });
    }
  });

  it('keeps the named catalog reference in nested Bun overrides when its alias changes', () => {
    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.bun, '1.4.5');
    const packageJsonPath = writePkgAt(tmpDir, {
      name: 'app',
      workspaces: ['packages/*'],
      devDependencies: { vite: 'catalog:', 'vite-plus': 'catalog:' },
      catalog: { vite: VITE_PLUS_OVERRIDE_PACKAGES.vite, 'vite-plus': 'latest' },
      catalogs: { build: { vite: 'npm:@voidzero-dev/vite-plus-core@0.1.0' } },
      overrides: { vite: { '.': 'catalog:build', postcss: '8.5.32' } },
    });

    for (const changed of [true, false]) {
      checkBootstrapPass(workspace, changed);
      const pkg = readJson(packageJsonPath);
      expect(pkg.overrides).toEqual({ vite: { '.': 'catalog:build', postcss: '8.5.32' } });
      expect(pkg.catalogs).toEqual({ build: { vite: VITE_PLUS_OVERRIDE_PACKAGES.vite } });
    }
  });

  it('keeps `catalog:` specs in a bun project whose `workspaces.packages` is empty (#3375)', () => {
    // Bun resolves catalogs whenever the root has a `workspaces` field, even an
    // empty one, so a single-package project may keep its toolchain there. A
    // `workspaces.catalog` resolves on every catalog-capable bun, including 1.2.14.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'bun-root-catalog',
        devDependencies: { vite: 'catalog:', 'vite-plus': 'catalog:' },
        overrides: { vite: 'catalog:' },
        workspaces: {
          packages: [],
          catalog: { vite: VITE_PLUS_OVERRIDE_PACKAGES.vite, 'vite-plus': 'latest' },
        },
        devEngines: {
          packageManager: { name: 'bun', version: '1.2.14', onFail: 'download' },
        },
      }),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.bun)).toBe(false);
    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.bun, '1.2.14'));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.devDependencies).toEqual({ vite: 'catalog:', 'vite-plus': 'catalog:' });
    expect(pkg.overrides).toEqual({ vite: 'catalog:' });
  });

  it.each(['1.2.14', '1.3.14', '1.4.0'])(
    'keeps split default catalogs resolvable when migrating Bun %s',
    (version) => {
      const file = path.join(tmpDir, 'package.json');
      fs.writeFileSync(
        file,
        JSON.stringify({
          name: 'bun-split-default',
          packageManager: `bun@${version}`,
          devDependencies: { vite: 'catalog:', react: 'catalog:default' },
          workspaces: {
            packages: [],
            catalog: { vite: '^8.0.0' },
            catalogs: { default: { react: '^19.0.0' } },
          },
        }),
      );
      const workspace = makeWorkspaceInfo(tmpDir, PackageManager.bun, version);
      rewriteMonorepo(workspace, true);
      const pkg = readJson(file);
      const merged = version === '1.4.0';
      expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:');
      expect(pkg).toHaveProperty(['devDependencies', 'react'], 'catalog:default');
      expect(fixtureObject(pkg, 'workspaces', 'catalog')['vite-plus']).toBe(
        merged ? undefined : 'latest',
      );
      expect(pkg).toHaveProperty(
        ['workspaces', 'catalogs', 'default'],
        merged ? { react: '^19.0.0', 'vite-plus': 'latest' } : { react: '^19.0.0' },
      );
      const resolver = createCatalogDependencyResolver(tmpDir, PackageManager.bun, version)!;
      expect(resolver('catalog:', 'vite-plus')).toBe('latest');
      expect(resolver('catalog:', 'react')).toBe(merged ? '^19.0.0' : undefined);
      const before = fs.readFileSync(file, 'utf8');
      rewriteMonorepo(workspace, true);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
    },
  );

  it.each(['1.2.14', '1.3.14', '1.4.0'])(
    'reconciles a named default catalog with the correct reference on Bun %s',
    (version) => {
      const file = path.join(tmpDir, 'package.json');
      fs.writeFileSync(
        file,
        JSON.stringify({
          name: 'bun-named-default',
          packageManager: `bun@${version}`,
          devDependencies: { vite: 'catalog:default', 'vite-plus': '0.3.2' },
          workspaces: {
            packages: [],
            catalogs: { default: { vite: '^8.0.0', 'vite-plus': '0.3.2' } },
          },
        }),
      );
      const workspace = makeWorkspaceInfo(tmpDir, PackageManager.bun, version);
      ensureVitePlusBootstrap(workspace);
      const pkg = readJson(file);
      expect(pkg).toHaveProperty(
        ['devDependencies', 'vite-plus'],
        version === '1.4.0' ? 'catalog:' : 'catalog:default',
      );
      expect(fixtureObject(pkg, 'workspaces').catalog).toBeUndefined();
      const resolver = createCatalogDependencyResolver(tmpDir, PackageManager.bun, version)!;
      expect(resolver(fixtureString(pkg, 'devDependencies', 'vite-plus'), 'vite-plus')).toBe(
        'latest',
      );
      expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.bun)).toBe(false);
      const before = fs.readFileSync(file, 'utf8');
      ensureVitePlusBootstrap(workspace);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
    },
  );

  it.each([
    ['1.3.14', 'root'],
    ['1.3.14', 'nested'],
    ['1.4.0', 'root'],
    ['1.4.0', 'nested'],
  ])('fills a missing named-default entry on Bun %s in %s catalogs', (version, location) => {
    const file = path.join(tmpDir, 'package.json');
    const catalogs = {
      catalog: { vite: '^8.0.0' },
      catalogs: { default: { 'vite-plus': '0.3.2' } },
    };
    fs.writeFileSync(
      file,
      JSON.stringify({
        name: 'bun-split-toolchain',
        packageManager: `bun@${version}`,
        devDependencies: { 'vite-plus': 'catalog:default' },
        ...(location === 'nested'
          ? { workspaces: { packages: [], ...catalogs } }
          : { workspaces: [], ...catalogs }),
      }),
    );
    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.bun, version));
    const pkg = readJson(file);
    const active = location === 'nested' ? pkg.workspaces : pkg;
    expect(active).toHaveProperty(['catalog', 'vite'], VITE_PLUS_OVERRIDE_PACKAGES.vite);
    expect(fixtureObject(active, 'catalogs', 'default')['vite']).toBe(
      version === '1.4.0' ? undefined : VITE_PLUS_OVERRIDE_PACKAGES.vite,
    );
    const resolver = createCatalogDependencyResolver(tmpDir, PackageManager.bun)!;
    expect(resolver(fixtureString(pkg, 'devDependencies', 'vite'), 'vite')).toBe(
      VITE_PLUS_OVERRIDE_PACKAGES.vite,
    );
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.bun)).toBe(false);
  });

  it('adds a missing @vitest/* entry to the bun catalog it now references', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'bun-coverage',
        devDependencies: {
          '@vitest/coverage-v8': '4.1.9',
          vite: 'catalog:',
          'vite-plus': 'catalog:',
        },
        overrides: { vite: 'catalog:' },
        workspaces: {
          packages: [],
          catalog: { vite: VITE_PLUS_OVERRIDE_PACKAGES.vite, 'vite-plus': '0.1.20' },
        },
      }),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.bun, '1.4.4'));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/coverage-v8'], 'catalog:');
    expect(pkg).toHaveProperty(['workspaces', 'catalog', '@vitest/coverage-v8'], VITEST_VERSION);
  });

  it('adds an excluded @vitest/* utility to the bun catalog without a vitest entry', () => {
    // `@vitest/utils` does not count as direct Vitest usage, so the catalog gets
    // no `vitest` entry, but the dependency still becomes `catalog:`.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'bun-utils',
        devDependencies: { '@vitest/utils': '4.1.9', vite: 'catalog:', 'vite-plus': 'catalog:' },
        overrides: { vite: 'catalog:' },
        workspaces: {
          packages: [],
          catalog: { vite: VITE_PLUS_OVERRIDE_PACKAGES.vite, 'vite-plus': '0.1.20' },
        },
      }),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.bun, '1.2.20'));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/utils'], 'catalog:');
    expect(fixtureObject(pkg, 'workspaces', 'catalog').vitest).toBeUndefined();
    expect(pkg).toHaveProperty(['workspaces', 'catalog', '@vitest/utils'], VITEST_VERSION);
  });

  it('adds an excluded @vitest/* utility to the pnpm catalog without a vitest entry', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'pnpm-utils',
        devDependencies: { '@vitest/utils': '4.1.9', vite: 'catalog:', 'vite-plus': 'catalog:' },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      `catalog:\n  vite: '${VITE_PLUS_OVERRIDE_PACKAGES.vite}'\n  vite-plus: 0.1.20\noverrides:\n  vite: 'catalog:'\n`,
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm, '10.33.0'));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    const workspace = fixtureObject(
      parseYaml(fs.readFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'utf8')),
    );
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/utils'], 'catalog:');
    expect(fixtureObject(workspace, 'catalog').vitest).toBeUndefined();
    expect(workspace).toHaveProperty(['catalog', '@vitest/utils'], VITEST_VERSION);
  });

  it('adds vite-plus to the named bun catalog its new reference points at', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'bun-named-catalog',
        devDependencies: { vite: 'catalog:build', 'vite-plus': '^0.1.20' },
        overrides: { vite: 'catalog:build' },
        workspaces: {
          packages: [],
          catalogs: { build: { vite: VITE_PLUS_OVERRIDE_PACKAGES.vite } },
        },
      }),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.bun, '1.4.4'));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:build');
    expect(pkg).toHaveProperty(['workspaces', 'catalogs', 'build', 'vite-plus'], 'latest');
    expect(fixtureObject(pkg, 'workspaces').catalog).toBeUndefined();
  });

  it('reports a stale bun catalog vite-plus value as pending', () => {
    // The `catalog:` spec itself looks current, so only the catalog value shows
    // that vite-plus still needs the upgrade.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'bun-stale-catalog',
        devDependencies: { vite: 'catalog:', 'vite-plus': 'catalog:' },
        overrides: { vite: 'catalog:' },
        workspaces: {
          packages: [],
          catalog: { vite: VITE_PLUS_OVERRIDE_PACKAGES.vite, 'vite-plus': '0.1.20' },
        },
        devEngines: {
          packageManager: { name: 'bun', version: '1.4.4', onFail: 'download' },
        },
      }),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.bun)).toBe(true);
    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.bun, '1.4.4'));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(fixtureObject(pkg, 'workspaces', 'catalog')['vite-plus']).not.toBe('0.1.20');
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.bun)).toBe(false);
  });

  it('keeps concrete specs on bun < 1.2.21, which ignores a top-level catalog', () => {
    // Without an existing `workspaces.catalog`, rewriteBunCatalog would write a
    // top-level `catalog`, which bun 1.2.14 to 1.2.20 cannot resolve.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'old-bun',
        workspaces: [],
        devDependencies: { vite: VITE_PLUS_OVERRIDE_PACKAGES.vite, 'vite-plus': 'latest' },
        devEngines: {
          packageManager: { name: 'bun', version: '1.2.20', onFail: 'download' },
        },
      }),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.bun, '1.2.20'));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.devDependencies).toEqual({
      vite: VITE_PLUS_OVERRIDE_PACKAGES.vite,
      'vite-plus': 'latest',
    });
    expect(pkg.catalog).toBeUndefined();
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.bun)).toBe(false);
  });

  it('rewrites a STANDALONE bun `catalog:` override to the concrete core alias (catalogs unsupported)', () => {
    // Regression: a standalone (non-workspace) bun project already on Vite+ that
    // carries `overrides.vite: "catalog:"` plus a matching top-level `catalog`.
    // Bun resolves `catalog:` ONLY inside a workspace, so on a standalone project
    // the catalog field is dead and `bun install --force` aborts on
    // `vite@catalog:`. The catalog-aware bun resolver must NOT be consulted when
    // catalogs are unsupported (`supportCatalog === false`) — otherwise the
    // `catalog:` override resolves through the catalog and is treated as already
    // satisfied, leaving it dangling. It must instead be rewritten to the
    // concrete `@voidzero-dev/vite-plus-core` alias, mirroring the direct `vite`
    // edge on the standalone path.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'standalone-bun-catalog-override',
        devDependencies: {
          vite: VITE_PLUS_OVERRIDE_PACKAGES.vite,
          'vite-plus': 'latest',
        },
        overrides: { vite: 'catalog:' },
        catalog: { vite: VITE_PLUS_OVERRIDE_PACKAGES.vite },
        devEngines: {
          packageManager: { name: 'bun', version: '1.2.0', onFail: 'download' },
        },
      }),
    );

    // Detection must not accept the dangling `catalog:` override as satisfied via
    // the unsupported catalog resolver: the project is still pending.
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.bun)).toBe(true);

    const result = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.bun));
    expect(result.changed).toBe(true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    // The `catalog:` override is rewritten to the concrete core alias so
    // `bun install --force` resolves it without a workspace catalog.
    expect(pkg).toHaveProperty(['overrides', 'vite'], VITE_PLUS_OVERRIDE_PACKAGES.vite);
    expect(fixtureObject(pkg, 'overrides').vite).not.toMatch(/^catalog:/);

    // Settled afterward: a second detect pass is a no-op.
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.bun)).toBe(false);
  });

  it('injects a SORTED direct `vite` edge for an npm opt-in-provider project on upgrade', () => {
    // npm has no catalog, so the direct `vite` edge an opt-in browser provider
    // needs (so nested `@vitest/mocker` copies resolve a single hoisted `vite`)
    // is the concrete core alias. It must land before the existing `vite-plus`
    // entry, not be appended after it (oxfmt sorts package.json; `vp migrate`
    // has no later format pass, so an out-of-order key fails a follow-up
    // `vp check`).
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: {
          '@vitest/browser-playwright': '^4.0.0',
          playwright: '^1.60.0',
          'vite-plus': 'latest',
          vitest: '4.1.9',
        },
      }),
    );

    const result = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.npm));

    expect(result.changed).toBe(true);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], VITE_PLUS_OVERRIDE_PACKAGES.vite);
    const devKeys = Object.keys(fixtureObject(pkg, 'devDependencies'));
    expect(devKeys).toEqual([...devKeys].toSorted());
    expect(devKeys.indexOf('vite')).toBeLessThan(devKeys.indexOf('vite-plus'));
  });

  it('does not add a direct Vite dependency to an already-Vite+ pnpm root on upgrade', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'catalog:' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.devDependencies).toEqual({ 'vite-plus': 'catalog:' });
  });

  it('repairs a missing Vite peer on a previously migrated pnpm Vitest project', () => {
    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.pnpm, '10.26.2');
    const manifest = writePkgAt(tmpDir, {
      name: 'worker',
      devDependencies: {
        '@cloudflare/vitest-plugin': '1.8.4',
        'vite-plus': 'catalog:',
        vitest: 'catalog:',
      },
    });
    ensureVitePlusBootstrap(workspace);
    const pkg = readJson(manifest);
    delete fixtureObject(pkg, 'devDependencies').vite;
    writePkgAt(tmpDir, pkg);

    checkBootstrapPass(workspace, true);
    expect(readJson(manifest)).toHaveProperty(['devDependencies', 'vite'], 'catalog:');
    checkBootstrapPass(workspace, false);
  });

  it('removes the stale vitest wrapper override for a non-vitest npm project', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'latest' },
        overrides: {
          vite: 'npm:@voidzero-dev/vite-plus-core@0.1.0',
          vitest: 'npm:@voidzero-dev/vite-plus-test@0.1.0',
        },
        devEngines: {
          packageManager: { name: 'npm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(true);
    const result = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.npm));

    // Both managed aliases must match the active toolchain target. Keeping the
    // old core alias while rewriting a direct `vite` dependency causes npm's
    // EOVERRIDE error. The project does NOT use vitest directly (no @vitest/*
    // dep, no vitest source), so the stale deleted wrapper override is removed.
    expect(result.changed).toBe(true);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['overrides', 'vite'], 'npm:@voidzero-dev/vite-plus-core@latest');
    const overrides = fixtureObject(pkg, 'overrides');
    expect(overrides.vitest).toBeUndefined();
    expect(overrides['@vitest/expect']).toBeUndefined();
    expect(overrides['@vitest/coverage-v8']).toBeUndefined();
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(false);
  });

  it('adds the Vite alias to a nested npm override and preserves its child overrides', () => {
    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.npm);
    const rollup = { '.': '^4.0.0', fsevents: '^2.3.3' };
    const vitest = { '@vitest/expect': '4.0.0' };
    const packageJsonPath = writePkgAt(tmpDir, {
      name: 'test',
      devDependencies: { 'vite-plus': 'latest' },
      overrides: { vite: { rollup }, vitest },
    });

    checkBootstrapPass(workspace, true);
    expect(readJson(packageJsonPath).overrides).toEqual({
      vite: { '.': VITE_PLUS_OVERRIDE_PACKAGES.vite, rollup },
      vitest,
    });
    checkBootstrapPass(workspace, false);
  });

  it.each([
    {
      usage: 'with Vitest coverage',
      devDependencies: { vitest: VITEST_VERSION, '@vitest/coverage-v8': VITEST_VERSION },
      expected: { '.': VITEST_VERSION, '@vitest/expect': '4.0.0' },
    },
    {
      usage: 'without direct Vitest usage',
      devDependencies: {},
      expected: { '@vitest/expect': '4.0.0' },
    },
  ])('reconciles a stale nested npm vitest override $usage', ({ devDependencies, expected }) => {
    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.npm);
    const packageJsonPath = writePkgAt(tmpDir, {
      name: 'test',
      devDependencies: { 'vite-plus': 'latest', ...devDependencies },
      overrides: {
        vite: VITE_PLUS_OVERRIDE_PACKAGES.vite,
        vitest: { '.': 'npm:@voidzero-dev/vite-plus-test@0.1.0', '@vitest/expect': '4.0.0' },
      },
    });

    checkBootstrapPass(workspace, true);
    expect(readJson(packageJsonPath).overrides).toEqual({
      vite: VITE_PLUS_OVERRIDE_PACKAGES.vite,
      vitest: expected,
    });
    checkBootstrapPass(workspace, false);
  });

  it('replaces protocol-pinned migration targets in force-override mode', () => {
    const savedForceMigrate = process.env.VP_FORCE_MIGRATE;
    process.env.VP_FORCE_MIGRATE = '1';
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'test',
          devDependencies: {
            'vite-plus': 'https://pkg.pr.new/voidzero-dev/vite-plus@old',
            vite: 'https://pkg.pr.new/voidzero-dev/vite-plus/@voidzero-dev/vite-plus-core@old',
          },
          overrides: {
            vite: 'https://pkg.pr.new/voidzero-dev/vite-plus/@voidzero-dev/vite-plus-core@old',
          },
          devEngines: {
            packageManager: { name: 'npm', version: '10.33.0', onFail: 'download' },
          },
        }),
      );

      expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(true);
      ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.npm));

      const pkg = readJson(path.join(tmpDir, 'package.json'));
      expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'latest');
      expect(pkg).toHaveProperty(
        ['devDependencies', 'vite'],
        'npm:@voidzero-dev/vite-plus-core@latest',
      );
      expect(pkg).toHaveProperty(['overrides', 'vite'], 'npm:@voidzero-dev/vite-plus-core@latest');
      expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(false);
    } finally {
      if (savedForceMigrate === undefined) {
        delete process.env.VP_FORCE_MIGRATE;
      } else {
        process.env.VP_FORCE_MIGRATE = savedForceMigrate;
      }
    }
  });

  it('rewrites direct npm Vite dependencies before adding overrides', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'latest', vite: '^7.0.0' },
        dependencies: { vitest: '^3.0.0' },
        overrides: {
          vite: 'npm:@voidzero-dev/vite-plus-core@latest',
          vitest: 'npm:@voidzero-dev/vite-plus-test@latest',
        },
        devEngines: {
          packageManager: { name: 'npm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(true);
    const result = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.npm));

    expect(result.changed).toBe(true);
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(false);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(
      ['devDependencies', 'vite'],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );
    expect(fixtureObject(pkg, 'dependencies').vitest).toBe(VITEST_VERSION);
  });

  it('normalizes catalog vite-plus pins for npm projects', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'catalog:' },
        overrides: {
          vite: 'npm:@voidzero-dev/vite-plus-core@latest',
          vitest: 'npm:@voidzero-dev/vite-plus-test@latest',
        },
        devEngines: {
          packageManager: { name: 'npm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(true);
    const result = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.npm));

    expect(result.changed).toBe(true);
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(false);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'latest');
  });

  it('adds missing pnpm workspace overrides without writing optional setup files', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { 'vite-plus': 'catalog:' } }),
    );

    const result = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    expect(result.changed).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'pnpm-workspace.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'AGENTS.md'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, '.vite-hooks'))).toBe(false);
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  it('allows pkg.pr.new transitive URLs in pnpm workspace config and is idempotent', () => {
    const savedForceMigrate = process.env.VP_FORCE_MIGRATE;
    const savedViteOverride = VITE_PLUS_OVERRIDE_PACKAGES.vite;
    const viteOverride =
      'https://pkg.pr.new/voidzero-dev/vite-plus/@voidzero-dev/vite-plus-core@0c515e3fbf5c140db35280d700df0bd600838617';
    process.env.VP_FORCE_MIGRATE = '1';
    VITE_PLUS_OVERRIDE_PACKAGES.vite = viteOverride;
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'test',
          devDependencies: { 'vite-plus': 'catalog:' },
          devEngines: {
            packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
          },
        }),
      );
      fs.writeFileSync(
        path.join(tmpDir, 'pnpm-workspace.yaml'),
        [
          'blockExoticSubdeps: true',
          'catalog:',
          `  vite: '${viteOverride}'`,
          '  vite-plus: latest',
          'overrides:',
          "  vite: 'catalog:'",
          'peerDependencyRules:',
          '  allowAny:',
          '    - vite',
          '  allowedVersions:',
          "    vite: '*'",
        ].join('\n'),
      );

      expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(true);
      const first = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

      expect(first.packageManagerConfig).toBe(true);
      expect(readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml')).blockExoticSubdeps).toBe(
        false,
      );
      expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
      expect(ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm)).changed).toBe(
        false,
      );
    } finally {
      VITE_PLUS_OVERRIDE_PACKAGES.vite = savedViteOverride;
      if (savedForceMigrate === undefined) {
        delete process.env.VP_FORCE_MIGRATE;
      } else {
        process.env.VP_FORCE_MIGRATE = savedForceMigrate;
      }
    }
  });

  it('survives scalar-valued peerDependencyRules entries in pnpm-workspace.yaml', () => {
    // `allowAny: react` (scalar instead of a list) is malformed but must not
    // crash the migration mid-write; the scalar is folded into the rebuilt
    // sequence and a malformed `allowedVersions` scalar is replaced.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'latest' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      ['peerDependencyRules:', '  allowAny: react', '  allowedVersions: react'].join('\n'),
    );

    expect(() =>
      ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm)),
    ).not.toThrow();

    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    const allowAny = fixtureObject(workspace, 'peerDependencyRules').allowAny;
    expect(allowAny).toContain('react');
    expect(allowAny).toContain('vite');
    expect(workspace).toHaveProperty(['peerDependencyRules', 'allowedVersions', 'vite'], '*');
  });

  it('detects missing pnpm workspace catalog entry for vite-plus', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'catalog:' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        '  vitest: npm:@voidzero-dev/vite-plus-test@latest',
        'overrides:',
        "  vite: 'catalog:'",
        "  vitest: 'catalog:'",
        'peerDependencyRules:',
        '  allowAny:',
        '    - vite',
        '    - vitest',
        '  allowedVersions:',
        "    vite: '*'",
        "    vitest: '*'",
      ].join('\n'),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(true);
    const result = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    expect(result.changed).toBe(true);
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace).toHaveProperty(['catalog', 'vite-plus'], 'latest');
  });

  it('removes bundled tools and the old lint backend from the manifest and catalog of an existing pnpm project', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: {
          oxfmt: 'catalog:',
          oxlint: 'catalog:',
          'oxlint-tsgolint': 'catalog:',
          tsdown: 'catalog:',
          'vite-plus': 'catalog:',
        },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        '  oxfmt: ^0.1.0',
        '  oxlint: ^1.0.0',
        '  oxlint-tsgolint: ^1.0.0',
        '  tsdown: ^0.10.0',
        '  vite-plus: latest',
      ].join('\n'),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    const devDependencies = fixtureObject(pkg, 'devDependencies');
    expect(devDependencies.oxfmt).toBeUndefined();
    expect(devDependencies.oxlint).toBeUndefined();
    expect(devDependencies['oxlint-tsgolint']).toBeUndefined();
    expect(devDependencies.tsdown).toBeUndefined();
    // vite-plus itself stays a managed catalog dependency.
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:');

    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    const catalog = fixtureObject(workspace, 'catalog');
    expect(catalog.oxfmt).toBeUndefined();
    expect(catalog.oxlint).toBeUndefined();
    expect(catalog['oxlint-tsgolint']).toBeUndefined();
    expect(catalog.tsdown).toBeUndefined();
  });

  it('reconciles stale pnpm-workspace.yaml overrides when package.json has an empty pnpm field (urllib shape)', () => {
    // urllib 0.1.x shape: an empty `pnpm: {}` in package.json AND a committed
    // pnpm-workspace.yaml whose overrides pin vite/vitest to the deleted
    // @voidzero-dev/vite-plus-test wrapper. The empty `pnpm: {}` is truthy, so the
    // bootstrap used to take the package.json path and IGNORE the workspace.yaml,
    // leaving the dead wrapper override in place (and a second, conflicting
    // override source in package.json). Because a pnpm-workspace.yaml exists, the
    // workspace.yaml is the real config location and must be reconciled.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'urllib',
        devDependencies: {
          '@vitest/coverage-v8': '^4.1.8',
          vite: 'npm:@voidzero-dev/vite-plus-core@^0.1.24',
          'vite-plus': '^0.1.24',
          vitest: 'npm:@voidzero-dev/vite-plus-test@^0.1.24',
        },
        pnpm: {},
        devEngines: {
          packageManager: { name: 'pnpm', version: '11.7.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'overrides:',
        "  vite: 'npm:@voidzero-dev/vite-plus-core@^0.1.24'",
        "  vitest: 'npm:@voidzero-dev/vite-plus-test@^0.1.24'",
        'peerDependencyRules:',
        '  allowAny:',
        '    - vite',
        '    - vitest',
      ].join('\n'),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    // The deleted wrapper alias must no longer survive in the workspace.yaml.
    const workspaceRaw = fs.readFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'utf8');
    expect(workspaceRaw).not.toContain('@voidzero-dev/vite-plus-test');
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], 'catalog:');
    expect(JSON.stringify(pkg)).not.toContain('@voidzero-dev/vite-plus-test');

    // And the project must not be left pending (no stale wrapper override anywhere).
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  it('aligns coverage providers to the bundled vitest version (urllib coverage-v8 symptom)', () => {
    // A coverage provider is a project-installed peer that Vitest pins to an
    // exact runner version; a skewed copy makes Vitest run mixed versions. The
    // upgrade must bump it to the bundled vitest version, not leave it behind.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: {
          'vite-plus': 'latest',
          '@vitest/coverage-v8': '^4.1.8',
        },
        overrides: {
          vite: 'npm:@voidzero-dev/vite-plus-core@latest',
          vitest: 'npm:@voidzero-dev/vite-plus-test@latest',
        },
        devEngines: {
          packageManager: { name: 'npm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(true);
    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.npm));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/coverage-v8'], VITEST_VERSION);
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], VITEST_VERSION);
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(false);
  });

  it('aligns the full @vitest/* ecosystem (ui, web-worker) but leaves @vitest/eslint-plugin alone', () => {
    // Every official @vitest/* package carries an exact `vitest` peer, so each
    // must match the bundled vitest. @vitest/eslint-plugin versions on its own
    // line (`vitest: *` peer) and must NOT be pinned to the vitest version.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: {
          'vite-plus': 'latest',
          '@vitest/ui': '^4.1.0',
          '@vitest/web-worker': '^4.1.0',
          '@vitest/eslint-plugin': '^1.0.0',
        },
        overrides: {
          vite: 'npm:@voidzero-dev/vite-plus-core@latest',
        },
        devEngines: {
          packageManager: { name: 'npm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.npm));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/ui'], VITEST_VERSION);
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/web-worker'], VITEST_VERSION);
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/eslint-plugin'], '^1.0.0');
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], VITEST_VERSION);
  });

  it('prefers existing catalogs for Vitest ecosystem packages and catalog-izes the rest', () => {
    const appDir = path.join(tmpDir, 'packages/app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        devDependencies: { 'vite-plus': 'catalog:' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({
        name: 'app',
        devDependencies: {
          // Reproduce the output from the prior migration: the package was
          // hard-pinned even though the default catalog already owned it.
          '@vitest/coverage-istanbul': VITEST_VERSION,
          '@vitest/ui': 'catalog:test',
          '@vitest/web-worker': '^4.1.0',
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - packages/*',
        'catalog:',
        '  vite-plus: latest',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        `  vitest: ${VITEST_VERSION}`,
        "  '@vitest/coverage-istanbul': 4.1.4",
        'catalogs:',
        '  test:',
        "    '@vitest/ui': 4.1.4",
        'blockExoticSubdeps: false',
        'overrides:',
        "  vite: 'catalog:'",
        "  vitest: 'catalog:'",
        'peerDependencyRules:',
        '  allowAny: [vite, vitest]',
        '  allowedVersions:',
        "    vite: '*'",
        "    vitest: '*'",
        '',
      ].join('\n'),
    );
    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: [{ name: 'app', path: 'packages/app' }],
    };

    expect(
      detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm, workspaceInfo.packages),
    ).toBe(true);
    ensureVitePlusBootstrap(workspaceInfo);

    const pkg = readJson(path.join(appDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/coverage-istanbul'], 'catalog:');
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/ui'], 'catalog:test');
    // #2005: web-worker had no prior catalog entry; it is catalog-ized into the default catalog.
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/web-worker'], 'catalog:');

    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace).toHaveProperty(['catalog', '@vitest/coverage-istanbul'], VITEST_VERSION);
    expect(workspace).toHaveProperty(['catalog', '@vitest/web-worker'], VITEST_VERSION);
    expect(workspace).toHaveProperty(['catalogs', 'test', '@vitest/ui'], VITEST_VERSION);
    expect(
      detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm, workspaceInfo.packages),
    ).toBe(false);
  });

  it('keeps catalog: refs and rewrites the catalog when it uses legacy wrapper aliases (varlet #10)', () => {
    const appDir = path.join(tmpDir, 'packages/app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        devDependencies: { 'vite-plus': 'catalog:' },
        pnpm: { overrides: { vite: 'catalog:', vitest: 'catalog:' } },
        devEngines: { packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' } },
      }),
    );
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({
        name: 'app',
        devDependencies: {
          '@vitest/coverage-istanbul': 'catalog:',
          typescript: 'catalog:',
          vitest: 'catalog:',
          vue: 'catalog:',
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - packages/*',
        'catalog:',
        '  typescript: 5.6.3',
        '  vue: 3.5.21',
        "  vite: 'npm:@voidzero-dev/vite-plus-core@0.1.18'",
        "  vitest: 'npm:@voidzero-dev/vite-plus-test@0.1.18'",
        '  vite-plus: 0.1.18',
        "  '@vitest/coverage-istanbul': 4.1.4",
        '',
      ].join('\n'),
    );

    ensureVitePlusBootstrap({
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: [{ name: 'app', path: 'packages/app' }],
    });

    const appPkg = readJson(path.join(appDir, 'package.json'));
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    // The vitest-ecosystem refs stay `catalog:` (catalogs are supported here — the
    // sibling typescript/vue refs are untouched), rather than being inlined to a
    // concrete pin.
    expect(appPkg).toHaveProperty(['devDependencies', 'vitest'], 'catalog:');
    expect(appPkg).toHaveProperty(['devDependencies', '@vitest/coverage-istanbul'], 'catalog:');
    expect(appPkg).toHaveProperty(['devDependencies', 'typescript'], 'catalog:');
    // The catalog ENTRIES are rewritten: the legacy vitest wrapper alias becomes
    // upstream vitest, @vitest/coverage-istanbul aligns to it, and the vite alias
    // advances to the managed core target.
    expect(workspace).toHaveProperty(['catalog', 'vitest'], VITEST_VERSION);
    expect(workspace).toHaveProperty(['catalog', '@vitest/coverage-istanbul'], VITEST_VERSION);
    expect(workspace).toHaveProperty(
      ['catalog', 'vite'],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );
  });

  it('keeps vite-plus catalog: without adding vite for a vite-plus consumer (varlet-cli #10)', () => {
    // packages/varlet-cli lists `vite-plus: catalog:` in dependencies and has no
    // vite; retain its catalog reference without adding an unused dependency.
    const cliDir = path.join(tmpDir, 'packages/cli');
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        devDependencies: { 'vite-plus': 'catalog:' },
        devEngines: { packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' } },
      }),
    );
    fs.writeFileSync(
      path.join(cliDir, 'package.json'),
      JSON.stringify({ name: 'cli', dependencies: { 'vite-plus': 'catalog:' } }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - packages/*',
        'catalog:',
        "  vite: 'npm:@voidzero-dev/vite-plus-core@0.1.18'",
        '  vite-plus: 0.1.18',
        'overrides:',
        "  vite: 'catalog:'",
        'peerDependencyRules:',
        '  allowAny: [vite]',
        '  allowedVersions:',
        "    vite: '*'",
        '',
      ].join('\n'),
    );

    ensureVitePlusBootstrap({
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: [{ name: 'cli', path: 'packages/cli' }],
    });

    const cliPkg = readJson(path.join(cliDir, 'package.json'));
    // vite-plus stays catalog: (not inlined to the concrete toolchain version).
    expect(cliPkg).toHaveProperty(['dependencies', 'vite-plus'], 'catalog:');
    expect(fixtureObject(cliPkg.devDependencies ?? {}).vite).toBeUndefined();
  });

  it('keeps toolchain catalog: refs on a pnpm 9.5-10.6.1 catalog project (varlet-import-resolver #10)', () => {
    const pkgDir = path.join(tmpDir, 'packages/import-resolver');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        devDependencies: { 'vite-plus': 'catalog:' },
        devEngines: { packageManager: { name: 'pnpm', version: '9.15.9', onFail: 'download' } },
      }),
    );
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({
        name: 'import-resolver',
        devDependencies: { '@types/node': 'catalog:', 'vite-plus': 'catalog:' },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - packages/*',
        'catalog:',
        "  '@types/node': ^20.19.0",
        "  vite: 'npm:@voidzero-dev/vite-plus-core@0.1.18'",
        '  vite-plus: 0.1.18',
        'overrides:',
        "  vite: 'catalog:'",
        '',
      ].join('\n'),
    );

    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: [{ name: 'import-resolver', path: 'packages/import-resolver' }],
    };
    workspaceInfo.downloadPackageManager = {
      ...workspaceInfo.downloadPackageManager,
      version: '9.15.9',
    };
    ensureVitePlusBootstrap(workspaceInfo);

    const pkg = readJson(path.join(pkgDir, 'package.json'));
    // pnpm 9.15.9 supports catalogs (>= 9.5.0), so the reconciled toolchain edges
    // stay catalog: rather than being inlined to the concrete toolchain version.
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:');
    expect(fixtureObject(pkg, 'devDependencies').vite).toBeUndefined();
    expect(pkg).toHaveProperty(['devDependencies', '@types/node'], 'catalog:');
  });

  it('pins the toolchain to concrete on pnpm < 9.5.0 (catalogs unsupported)', () => {
    // pnpm added catalogs in 9.5.0; below that they cannot resolve, so the
    // reconciled toolchain edges must stay concrete rather than `catalog:`.
    const pkgDir = path.join(tmpDir, 'packages/import-resolver');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        devDependencies: { 'vite-plus': 'catalog:' },
        devEngines: { packageManager: { name: 'pnpm', version: '9.4.0', onFail: 'download' } },
      }),
    );
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({
        name: 'import-resolver',
        devDependencies: { '@types/node': 'catalog:', 'vite-plus': 'catalog:' },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - packages/*',
        'catalog:',
        "  '@types/node': ^20.19.0",
        "  vite: 'npm:@voidzero-dev/vite-plus-core@0.1.18'",
        '  vite-plus: 0.1.18',
        'overrides:',
        "  vite: 'catalog:'",
        '',
      ].join('\n'),
    );

    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: [{ name: 'import-resolver', path: 'packages/import-resolver' }],
    };
    workspaceInfo.downloadPackageManager = {
      ...workspaceInfo.downloadPackageManager,
      version: '9.4.0',
    };
    ensureVitePlusBootstrap(workspaceInfo);

    const pkg = readJson(path.join(pkgDir, 'package.json'));
    // 9.4.0 < 9.5.0: the existing toolchain edge is concrete.
    expect(fixtureObject(pkg, 'devDependencies')['vite-plus']).not.toBe('catalog:');
    expect(fixtureObject(pkg, 'devDependencies').vite).toBeUndefined();
    // Untouched non-toolchain catalog refs are left as-is.
    expect(pkg).toHaveProperty(['devDependencies', '@types/node'], 'catalog:');
  });

  it('rewrites the catalog and keeps pnpm.overrides catalog: below pnpm 10.6.2 (varlet #10)', () => {
    // pnpm 9.5-10.6.1: catalogs work (>= 9.5.0) but settings stay in package.json
    // (< 10.6.2). The catalog must still be rewritten off the stale vite-plus-test
    // wrapper, and package.json pnpm.overrides that reference it stay `catalog:`.
    const appDir = path.join(tmpDir, 'packages/app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'varlet',
        private: true,
        devDependencies: { 'vite-plus': 'catalog:', vitest: 'catalog:' },
        pnpm: { overrides: { vite: 'catalog:', vitest: 'catalog:' } },
        devEngines: { packageManager: { name: 'pnpm', version: '9.15.9', onFail: 'download' } },
      }),
    );
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'app', devDependencies: { vitest: 'catalog:' } }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - packages/*',
        'catalog:',
        "  vite: 'npm:@voidzero-dev/vite-plus-core@0.1.18'",
        "  vitest: 'npm:@voidzero-dev/vite-plus-test@0.1.18'",
        '  vite-plus: 0.1.18',
        '',
      ].join('\n'),
    );
    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: [{ name: 'app', path: 'packages/app' }],
    };
    workspaceInfo.downloadPackageManager = {
      ...workspaceInfo.downloadPackageManager,
      version: '9.15.9',
    };
    ensureVitePlusBootstrap(workspaceInfo);

    const rootPkg = readJson(path.join(tmpDir, 'package.json')) as {
      pnpm?: { overrides?: Record<string, string> };
    };
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml')) as {
      catalog?: Record<string, string>;
    };
    // The vite override stays `catalog:` (settings remain in package.json below 10.6.2).
    expect(rootPkg.pnpm?.overrides?.[PNPM_VITE_OVERRIDE_KEY]).toBe('catalog:');
    // The catalog entries are rewritten off the stale 0.1.18 wrappers.
    expect(workspace.catalog?.vite).toBe('npm:@voidzero-dev/vite-plus-core@latest');
    expect(workspace.catalog?.['vite-plus']).toBe('latest');
  });

  it('does not align deprecated @vitest/coverage-c8 to a nonexistent Vitest 4 version', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: {
          'vite-plus': 'latest',
          '@vitest/coverage-c8': '^0.33.0',
        },
        overrides: {
          vite: 'npm:@voidzero-dev/vite-plus-core@latest',
        },
        devEngines: {
          packageManager: { name: 'npm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.npm));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/coverage-c8'], '^0.33.0');
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], VITEST_VERSION);
  });

  it('detects a required Vitest peer only after switching from Yarn PnP to node_modules', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: {
          'vite-plus': 'latest',
          'vite-plugin-gherkin': '0.2.0',
        },
        resolutions: {
          vite: 'npm:@voidzero-dev/vite-plus-core@latest',
        },
        devEngines: {
          packageManager: { name: 'yarn', version: '4.12.0', onFail: 'download' },
        },
      }),
    );
    const pluginDir = path.join(tmpDir, '.yarn/cache/vite-plugin-gherkin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({
        name: 'vite-plugin-gherkin',
        version: '0.2.0',
        exports: { '.': './index.js' },
        peerDependencies: { vitest: '^4.1.0' },
      }),
    );
    fs.writeFileSync(path.join(pluginDir, 'index.js'), 'module.exports = {};\n');
    fs.writeFileSync(
      path.join(tmpDir, '.pnp.cjs'),
      [
        "const path = require('node:path');",
        'module.exports = {',
        '  resolveToUnqualified(request) {',
        "    if (request !== 'vite-plugin-gherkin') throw new Error('not found');",
        "    return path.join(__dirname, '.yarn/cache/vite-plugin-gherkin');",
        '  },',
        '};',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(tmpDir, '.yarnrc.yml'), 'nodeLinker: pnp\n');

    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.yarn, '4.12.0');
    checkBootstrapPass(workspace, true);
    const beforeInstall = readJson(path.join(tmpDir, 'package.json'));
    expect(beforeInstall).not.toHaveProperty(['devDependencies', 'vitest']);
    expect(beforeInstall).not.toHaveProperty(['resolutions', 'vitest']);
    checkBootstrapPass(workspace, false);

    configureYarnNodeModulesMode(tmpDir);
    fs.renameSync(path.join(tmpDir, '.yarn/cache'), path.join(tmpDir, 'node_modules'));
    checkBootstrapPass(workspace, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], 'catalog:');
    expect(pkg).toHaveProperty(['resolutions', 'vitest'], VITEST_VERSION);
    checkBootstrapPass(workspace, false);
  });

  it('preserves existing Vitest when dependency peer metadata is unavailable', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: {
          'vite-plus': 'latest',
          'vite-plugin-gherkin': '0.2.0',
          vitest: '^4.1.0',
        },
        overrides: {
          vite: 'npm:@voidzero-dev/vite-plus-core@latest',
          vitest: '^4.1.0',
        },
        devEngines: {
          packageManager: { name: 'npm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );

    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.npm);
    checkBootstrapPass(workspace, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], VITEST_VERSION);
    expect(pkg).toHaveProperty(['overrides', 'vitest'], VITEST_VERSION);
    checkBootstrapPass(workspace, false);
  });

  it.each([
    {
      name: 'compilerOptions.types',
      writeReference: (projectPath: string) =>
        fs.writeFileSync(
          path.join(projectPath, 'tsconfig.json'),
          JSON.stringify({ compilerOptions: { types: ['vitest/globals'] } }),
        ),
    },
    {
      name: 'nested compilerOptions.types',
      writeReference: (projectPath: string) => {
        const configDir = path.join(projectPath, 'config');
        fs.mkdirSync(configDir);
        fs.writeFileSync(
          path.join(configDir, 'tsconfig.test.json'),
          JSON.stringify({ compilerOptions: { types: ['vitest/globals'] } }),
        );
      },
    },
    {
      name: 'types in a script-only config',
      writeReference: (projectPath: string) => {
        const pkg = readJson(path.join(projectPath, 'package.json'));
        writePkgAt(projectPath, {
          ...pkg,
          scripts: { typecheck: 'tsc -p tsconfig.unit.test.json' },
        });
        fs.writeFileSync(
          path.join(projectPath, 'tsconfig.unit.test.json'),
          JSON.stringify({ compilerOptions: { types: ['vitest/globals'] } }),
        );
      },
    },
    {
      name: 'vitest/package.json',
      writeReference: (projectPath: string) =>
        fs.writeFileSync(
          path.join(projectPath, 'version.ts'),
          "import metadata from 'vitest/package.json';\nconsole.log(metadata.version);\n",
        ),
    },
    {
      name: 'require.resolve',
      writeReference: (projectPath: string) =>
        fs.writeFileSync(
          path.join(projectPath, 'resolve.cjs'),
          "module.exports = require.resolve('vitest');\n",
        ),
    },
  ])('keeps package-local Vitest for retained $name references', ({ writeReference }) => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'latest' },
        overrides: { vite: 'npm:@voidzero-dev/vite-plus-core@latest' },
        devEngines: {
          packageManager: { name: 'npm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    writeReference(tmpDir);

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.npm));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], VITEST_VERSION);
    expect(pkg).toHaveProperty(['overrides', 'vitest'], VITEST_VERSION);
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(false);
  });

  it('does not treat @vitest/eslint-plugin as runner usage', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: {
          'vite-plus': 'latest',
          '@vitest/eslint-plugin': '^1.6.0',
          '@vitest/utils': '^4.1.8',
          vitest: '4.1.8',
        },
        overrides: {
          vite: 'npm:@voidzero-dev/vite-plus-core@latest',
          vitest: '4.1.8',
        },
        devEngines: {
          packageManager: { name: 'npm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'eslint.config.js'),
      "import vitest from '@vitest/eslint-plugin';\nimport { diff } from '@vitest/utils';\nexport default [vitest.configs.recommended, diff];\n",
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.npm));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/eslint-plugin'], '^1.6.0');
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/utils'], VITEST_VERSION);
    expect(fixtureObject(pkg, 'devDependencies').vitest).toBeUndefined();
    expect(fixtureObject(pkg, 'overrides').vitest).toBeUndefined();
  });

  it('keeps a declared browser peer range on the first migration', () => {
    const peerDependencies = { '@vitest/browser-preview': '^4 || ^5' };
    writePkgAt(tmpDir, { name: 'test-plugin', peerDependencies });
    fs.writeFileSync(
      path.join(tmpDir, 'index.ts'),
      "export { preview } from '@vitest/browser-preview';",
    );

    rewriteStandaloneProject(
      tmpDir,
      makeWorkspaceInfo(tmpDir, PackageManager.npm),
      true,
      true,
      undefined,
      DISABLED_IMPORT_RULE_CONFIG,
    );

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.peerDependencies).toEqual(peerDependencies);
    expect(pkg).not.toHaveProperty(['devDependencies', '@vitest/browser-preview']);
  });

  // The kept browser package still supplies its own imports. Other Vitest imports move to Vite+.
  it.each([
    ['@vitest/browser', 'peerDependencies'],
    ['@vitest/browser-preview', 'optionalDependencies'],
  ])('keeps re-exports of %s when it is declared in %s', (name, field) => {
    writePkgAt(tmpDir, { name: 'test-plugin', [field]: { [name]: '^4 || ^5' } });
    const indexPath = path.join(tmpDir, 'index.ts');
    fs.writeFileSync(indexPath, `export * from '${name}';\nexport { expect } from 'vitest';\n`);

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    expect(fs.readFileSync(indexPath, 'utf8')).toBe(
      `export * from '${name}';\nexport { expect } from 'vite-plus/test';\n`,
    );
    expect(readJson(path.join(tmpDir, 'package.json'))).toHaveProperty([field, name]);
  });

  it('repairs a missing Vitest dependency only in the workspace that keeps the import', () => {
    const templateDir = path.join(tmpDir, 'templates/starter');
    writePkgAt(tmpDir, { private: true, devDependencies: { 'vite-plus': 'catalog:' } });
    writePkgAt(templateDir, { name: 'starter' });
    const workspace = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['templates/*'],
      packages: [{ name: 'starter', path: 'templates/starter' }],
    };
    const pending = (owners?: RetainedImportDependencies) =>
      detectVitePlusBootstrapPending(
        tmpDir,
        workspace.packageManager,
        workspace.packages,
        workspace.packageManagerVersion,
        owners,
      );

    ensureVitePlusBootstrap(workspace);
    expect(pending()).toBe(false);

    const owners = { vitest: new Set([templateDir]), bundled: new Map<string, Set<string>>() };
    expect(pending(owners)).toBe(true);
    ensureVitePlusBootstrap(workspace, undefined, owners);
    expect(readJson(path.join(templateDir, 'package.json'))).toHaveProperty(
      'devDependencies.vitest',
      'catalog:',
    );
    expect(readJson(path.join(tmpDir, 'package.json'))).not.toHaveProperty(
      'devDependencies.vitest',
    );
    expect(readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'))).toHaveProperty(
      'catalog.vitest',
      VITEST_VERSION,
    );
    expect(pending(owners)).toBe(false);
  });

  it.each([
    [PackageManager.pnpm, '10.33.0', 'pnpm-workspace.yaml', readYamlObject],
    [PackageManager.yarn, '4.11.0', '.yarnrc.yml', readYamlObject],
    [PackageManager.bun, '1.4.4', 'package.json', readJson],
  ] as const)(
    'keeps retained browser dependencies and peer ranges in a named %s catalog',
    (manager, version, file, readCatalog) => {
      const browser = '@vitest/browser';
      const preview = '@vitest/browser-preview';
      const peerRange = '^4 || ^5';
      const catalogFile = path.join(tmpDir, file);
      const templateDir = path.join(tmpDir, 'templates/starter');
      const catalogs = {
        tools: { [browser]: '^4.0.0', [preview]: peerRange, 'vite-plus': 'latest' },
      };
      const workspace = {
        ...makeWorkspaceInfo(tmpDir, manager, version),
        isMonorepo: true,
        workspacePatterns: ['templates/*'],
        packages: [{ name: 'starter', path: 'templates/starter' }],
      };
      writePkgAt(tmpDir, {
        name: 'root',
        private: true,
        workspaces: workspace.workspacePatterns,
        ...(manager === PackageManager.bun ? { catalogs } : undefined),
      });
      if (manager !== PackageManager.bun) {
        fs.writeFileSync(catalogFile, JSON.stringify({ catalogs }));
      }
      writePkgAt(templateDir, {
        name: 'starter',
        dependencies: { [browser]: 'catalog:tools' },
        peerDependencies: { [preview]: 'catalog:tools' },
      });
      const retained = {
        vitest: new Set<string>(),
        bundled: new Map([[templateDir, new Set([browser, preview])]]),
      };

      ensureVitePlusBootstrap(workspace, undefined, retained);

      const result = readCatalog(catalogFile);
      expect(result).toHaveProperty(['catalogs', 'tools', browser], VITEST_VERSION);
      expect(result).toHaveProperty(['catalogs', 'tools', preview], peerRange);
      expect(readJson(path.join(templateDir, 'package.json'))).toMatchObject({
        dependencies: { [browser]: 'catalog:tools' },
        peerDependencies: { [preview]: 'catalog:tools' },
      });
      expect(
        detectVitePlusBootstrapPending(tmpDir, manager, workspace.packages, version, retained),
      ).toBe(false);
    },
  );

  it('reconciles vitest and vite-plus in the workspace package that needs them', () => {
    const appDir = path.join(tmpDir, 'packages/app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        devDependencies: { 'vite-plus': 'catalog:' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({
        name: 'app',
        devDependencies: {
          'vite-plus': '^0.1.24',
          vitest: 'npm:@voidzero-dev/vite-plus-test@^0.1.24',
          '@vitest/ui': '^4.1.8',
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - packages/*',
        'catalog:',
        '  vite-plus: latest',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        'overrides:',
        "  vite: 'catalog:'",
        'peerDependencyRules:',
        '  allowAny: [vite]',
        '  allowedVersions:',
        "    vite: '*'",
        '',
      ].join('\n'),
    );
    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: [{ name: 'app', path: 'packages/app' }],
    };

    expect(
      detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm, workspaceInfo.packages),
    ).toBe(true);
    ensureVitePlusBootstrap(workspaceInfo);

    const rootPkg = readJson(path.join(tmpDir, 'package.json'));
    const appPkg = readJson(path.join(appDir, 'package.json'));
    expect(fixtureObject(rootPkg, 'devDependencies').vitest).toBeUndefined();
    expect(appPkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:');
    expect(appPkg).toHaveProperty(['devDependencies', '@vitest/ui'], 'catalog:');
    expect(appPkg).toHaveProperty(['devDependencies', 'vitest'], 'catalog:');
    expect(JSON.stringify(appPkg)).not.toContain('@voidzero-dev/vite-plus-test');
    expect(
      detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm, workspaceInfo.packages),
    ).toBe(false);
  });

  it('reports pending when a workspace package pins vite-plus to a stale named catalog', () => {
    const appDir = path.join(tmpDir, 'packages/app');
    fs.mkdirSync(appDir, { recursive: true });
    // Root is already up to date through the default catalog (vite-plus: latest).
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        devDependencies: { vite: 'catalog:', 'vite-plus': 'catalog:' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    // The workspace package pins vite-plus to a DIFFERENT named catalog whose
    // entry still points at an old Vite+. A root-only pending check would miss it.
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({
        name: 'app',
        devDependencies: { vite: 'catalog:', 'vite-plus': 'catalog:legacy' },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - packages/*',
        'catalog:',
        '  vite-plus: latest',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        'catalogs:',
        '  legacy:',
        '    vite-plus: 0.1.24',
        '    vite: npm:@voidzero-dev/vite-plus-core@latest',
        'overrides:',
        "  vite: 'catalog:'",
        'peerDependencyRules:',
        '  allowAny: [vite]',
        '  allowedVersions:',
        "    vite: '*'",
        '',
      ].join('\n'),
    );
    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: [{ name: 'app', path: 'packages/app' }],
    };

    // The stale `catalog:legacy` reference in the workspace package must keep the
    // bootstrap pending even though the root manifest's default catalog is current.
    expect(
      detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm, workspaceInfo.packages),
    ).toBe(true);

    ensureVitePlusBootstrap(workspaceInfo);

    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace).toHaveProperty(['catalogs', 'legacy', 'vite-plus'], 'latest');
    expect(
      detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm, workspaceInfo.packages),
    ).toBe(false);
  });

  it('restores an opt-in browser provider used only through a Vite+ shim', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'browser-app',
        devDependencies: { 'vite-plus': 'catalog:' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      [
        "import { defineConfig } from 'vite-plus';",
        "import { playwright } from 'vite-plus/test/browser-playwright';",
        'export default defineConfig({ test: { browser: { enabled: true, provider: playwright() } } });',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        '  vite-plus: latest',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        'overrides:',
        "  vite: 'catalog:'",
        'peerDependencyRules:',
        '  allowAny: [vite]',
        '  allowedVersions:',
        "    vite: '*'",
        '',
      ].join('\n'),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(true);
    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/browser-playwright'], 'catalog:');
    expect(pkg).toHaveProperty(['devDependencies', 'playwright'], '*');
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], 'catalog:');
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace).toHaveProperty(['catalog', '@vitest/browser-playwright'], VITEST_VERSION);
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  it('does not add playwright on upgrade when @playwright/test already provides it', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'browser-app',
        devDependencies: {
          '@playwright/test': '1.60.0',
          'vite-plus': 'catalog:',
        },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      [
        "import { defineConfig } from 'vite-plus';",
        "import { playwright } from 'vite-plus/test/browser-playwright';",
        'export default defineConfig({ test: { browser: { enabled: true, provider: playwright() } } });',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        '  vite-plus: latest',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        'overrides:',
        "  vite: 'catalog:'",
        'peerDependencyRules:',
        '  allowAny: [vite]',
        '  allowedVersions:',
        "    vite: '*'",
        '',
      ].join('\n'),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(true);
    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.devDependencies).not.toHaveProperty('playwright');
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], 'catalog:');
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/browser-playwright'], 'catalog:');
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  it('references the catalog for an installed browser provider the injection adds to the catalog', () => {
    // #2005: a workspace package uses `@vitest/browser-playwright` only through a
    // Vite+ shim (no dep), so migration ADDS the provider to the default catalog.
    // The root package that ALSO declares it (concretely) must then reference that
    // catalog entry — leaving it concrete makes the freshly-added catalog entry
    // dead/unused.
    const appDir = path.join(tmpDir, 'packages/app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        devDependencies: {
          'vite-plus': 'catalog:',
          '@vitest/browser-playwright': '^4.0.0',
          playwright: '^1.60.0',
          vitest: 'catalog:',
        },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({
        name: 'app',
        devDependencies: { 'vite-plus': 'catalog:', vitest: 'catalog:' },
      }),
    );
    fs.writeFileSync(
      path.join(appDir, 'vite.config.ts'),
      [
        "import { defineConfig } from 'vite-plus';",
        "import { playwright } from 'vite-plus/test/browser-playwright';",
        'export default defineConfig({ test: { browser: { enabled: true, provider: playwright() } } });',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - packages/*',
        'catalog:',
        '  vite-plus: latest',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        `  vitest: ${VITEST_VERSION}`,
        'overrides:',
        "  vite: 'catalog:'",
        'peerDependencyRules:',
        '  allowAny: [vite]',
        '  allowedVersions:',
        "    vite: '*'",
        '',
      ].join('\n'),
    );

    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: [{ name: 'app', path: 'packages/app' }],
    };
    ensureVitePlusBootstrap(workspaceInfo);

    const rootPkg = readJson(path.join(tmpDir, 'package.json'));
    const appPkg = readJson(path.join(appDir, 'package.json'));
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    // The catalog gains the provider (added because the workspace uses it
    // source-only), so BOTH the injected (workspace) and the pre-installed (root)
    // specs must reference the catalog, not a concrete version.
    expect(workspace).toHaveProperty(['catalog', '@vitest/browser-playwright'], VITEST_VERSION);
    expect(rootPkg).toHaveProperty(['devDependencies', '@vitest/browser-playwright'], 'catalog:');
    expect(appPkg).toHaveProperty(['devDependencies', '@vitest/browser-playwright'], 'catalog:');
    expect(rootPkg).toHaveProperty(['devDependencies', 'playwright'], '^1.60.0');
    expect(rootPkg).toHaveProperty(['devDependencies', 'vitest'], 'catalog:');
  });

  it('resolves a Vitest peer catalog before removing its managed catalog entry', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'peer-library',
        devDependencies: { 'vite-plus': 'catalog:' },
        peerDependencies: { vitest: 'catalog:test' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        '  vite-plus: latest',
        'catalogs:',
        '  test:',
        '    vitest: ^4.0.0',
        'overrides:',
        "  vite: 'catalog:'",
        'peerDependencyRules:',
        '  allowAny: [vite]',
        '  allowedVersions:',
        "    vite: '*'",
        '',
      ].join('\n'),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(true);
    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['peerDependencies', 'vitest'], '^4.0.0');
    expect(fixtureObject(pkg, 'devDependencies').vitest).toBeUndefined();
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(fixtureObject(workspace, 'catalogs', 'test').vitest).toBeUndefined();
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  it('keeps Vitest managed when promoting a peer-only browser provider', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'browser-library',
        devDependencies: { 'vite-plus': 'catalog:' },
        peerDependencies: { '@vitest/browser-playwright': '^4.0.0' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        '  vite-plus: latest',
        'overrides:',
        "  vite: 'catalog:'",
        'peerDependencyRules:',
        '  allowAny: [vite]',
        '  allowedVersions:',
        "    vite: '*'",
        '',
      ].join('\n'),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['peerDependencies', '@vitest/browser-playwright'], '^4.0.0');
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/browser-playwright'], 'catalog:');
    expect(pkg).toHaveProperty(['devDependencies', 'playwright'], '*');
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], 'catalog:');
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace).toHaveProperty(['catalog', '@vitest/browser-playwright'], VITEST_VERSION);
    expect(workspace).toHaveProperty(['catalog', 'vitest'], VITEST_VERSION);
    expect(workspace).toHaveProperty(['overrides', PNPM_VITEST_OVERRIDE_KEY], 'catalog:');
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  it('rewrites whitespace-tolerant Vitest directives without leaving rerun mutations', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'typed-library',
        devDependencies: { vite: '^7.0.0', vitest: '^4.0.0' },
      }),
    );
    fs.writeFileSync(path.join(tmpDir, 'env.d.ts'), '/// <reference types = "vitest" />\n');
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        '  vite-plus: latest',
        'overrides:',
        "  vite: 'catalog:'",
        'peerDependencyRules:',
        '  allowAny: [vite]',
        '  allowedVersions:',
        "    vite: '*'",
        '',
      ].join('\n'),
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    rewriteStandaloneProject(tmpDir, workspaceInfo, true, true);

    const firstPackageJson = fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8');
    const firstWorkspace = fs.readFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'utf8');
    const firstDirective = fs.readFileSync(path.join(tmpDir, 'env.d.ts'), 'utf8');

    expect(firstPackageJson).not.toContain('"vitest"');
    expect(firstWorkspace).not.toContain('vitest:');
    expect(firstDirective).toContain('types = "vite-plus/test"');

    rewriteStandaloneProject(tmpDir, workspaceInfo, true, true);
    expect(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8')).toBe(firstPackageJson);
    expect(fs.readFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'utf8')).toBe(firstWorkspace);
    expect(fs.readFileSync(path.join(tmpDir, 'env.d.ts'), 'utf8')).toBe(firstDirective);
  });

  it('does not remain pending for an object-valued nested Vitest override', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'nested-override',
        devDependencies: { 'vite-plus': 'latest' },
        overrides: {
          vite: 'npm:@voidzero-dev/vite-plus-core@latest',
          vitest: { '@vitest/runner': '4.0.0' },
        },
        devEngines: {
          packageManager: { name: 'npm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(false);
    const result = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.npm));
    expect(result.changed).toBe(false);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['overrides', 'vitest'], { '@vitest/runner': '4.0.0' });
  });

  it('removes a stale vitest wrapper override for a common-case npm project (no @vitest/* dep, no vitest source)', () => {
    // v0.2.1 spec: vite-plus consumes upstream vitest directly, so a project that
    // does NOT use vitest directly must NOT carry a managed `vitest` override —
    // it arrives transitively through vite-plus. A pre-existing stale wrapper
    // override (`npm:@voidzero-dev/vite-plus-test@*`) is REMOVED entirely while
    // the `vite` alias stays. The bootstrap is idempotent: a second detect is
    // false.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'latest' },
        overrides: {
          vite: 'npm:@voidzero-dev/vite-plus-core@latest',
          vitest: 'npm:@voidzero-dev/vite-plus-test@latest',
        },
        devEngines: {
          packageManager: { name: 'npm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(true);
    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.npm));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(fixtureObject(pkg, 'overrides').vitest).toBeUndefined();
    expect(pkg).toHaveProperty(['overrides', 'vite'], 'npm:@voidzero-dev/vite-plus-core@latest');
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(false);
  });

  it('keeps vitest managed for a direct-usage npm project (@vitest/coverage-v8) and aligns coverage', () => {
    // The project lists `@vitest/coverage-v8`, so it USES vitest directly: the
    // managed `vitest` override is kept (re-pinned to the bundled vitest version,
    // off the stale wrapper) AND the coverage provider is aligned to that version.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: {
          'vite-plus': 'latest',
          '@vitest/coverage-v8': '^4.1.8',
        },
        overrides: {
          vite: 'npm:@voidzero-dev/vite-plus-core@latest',
          vitest: 'npm:@voidzero-dev/vite-plus-test@latest',
        },
        devEngines: {
          packageManager: { name: 'npm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(true);
    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.npm));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    // vitest stays managed (the stale wrapper is re-pinned to the bundled version).
    expect(pkg).toHaveProperty(['overrides', 'vitest'], VITEST_VERSION);
    // Coverage provider aligned to the same bundled vitest version.
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/coverage-v8'], VITEST_VERSION);
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(false);
  });

  it('removes managed vitest catalog/override/peer entries from pnpm-workspace.yaml in the common case', () => {
    // pnpm-workspace.yaml common-case removal: a project with no @vitest/* dep
    // and no vitest source must have every managed `vitest` entry (catalog,
    // override, peer rule) stripped from the workspace file so vitest resolves
    // transitively through vite-plus.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'catalog:' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        '  vitest: npm:@voidzero-dev/vite-plus-test@latest',
        '  vite-plus: latest',
        'overrides:',
        "  vite: 'catalog:'",
        "  vitest: 'catalog:'",
        'peerDependencyRules:',
        '  allowAny:',
        '    - vite',
        '    - vitest',
        '  allowedVersions:',
        "    vite: '*'",
        "    vitest: '*'",
        '',
      ].join('\n'),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(true);
    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    // Managed `vitest` is gone from every sink; `vite` stays managed.
    expect(fixtureObject(workspace, 'catalog').vitest).toBeUndefined();
    expect(workspace).toHaveProperty(
      ['catalog', 'vite'],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );
    expect(fixtureObject(workspace, 'overrides')[PNPM_VITEST_OVERRIDE_KEY]).toBeUndefined();
    expect(fixtureObject(workspace, 'overrides').vitest).toBeUndefined();
    expect(workspace).toHaveProperty(['overrides', PNPM_VITE_OVERRIDE_KEY], 'catalog:');
    expect(workspace).toHaveProperty(['peerDependencyRules', 'allowAny'], ['vite']);
    expect(workspace).toHaveProperty(['peerDependencyRules', 'allowedVersions'], { vite: '*' });
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  it('re-pins a behind vite-plus spec so the upgrade moves off the old version (urllib)', () => {
    // urllib pinned vite-plus to a concrete 0.1.x range. A spec that stays at
    // ^0.1.24 keeps the lockfile on the old resolution; the upgrade must re-pin
    // it to the migrating toolchain target (here the mocked VITE_PLUS_VERSION
    // 'latest', materialized as `catalog:` in a pnpm-workspace.yaml project) so
    // the reinstall resolves the new version.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'urllib',
        devDependencies: {
          'vite-plus': '^0.1.24',
          vite: 'npm:@voidzero-dev/vite-plus-core@^0.1.24',
          vitest: 'npm:@voidzero-dev/vite-plus-test@^0.1.24',
        },
        pnpm: {},
        devEngines: {
          packageManager: { name: 'pnpm', version: '11.7.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'overrides:',
        "  vite: 'npm:@voidzero-dev/vite-plus-core@^0.1.24'",
        "  vitest: 'npm:@voidzero-dev/vite-plus-test@^0.1.24'",
      ].join('\n'),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    // vite-plus must no longer be pinned to the old 0.1.x range.
    expect(fixtureObject(pkg, 'devDependencies')['vite-plus']).not.toContain('0.1.24');
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  it('removes an empty pnpm field and creates pnpm-workspace.yaml on pnpm 10.6.2+', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        dependencies: { 'vite-plus': 'latest' },
        pnpm: {},
      }),
    );

    const result = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    expect(result.changed).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'pnpm-workspace.yaml'))).toBe(true);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    // vite-plus was declared in `dependencies`, so it is normalized in place
    // (to `catalog:`) and not duplicated into `devDependencies`.
    expect(pkg).toHaveProperty(['dependencies', 'vite-plus'], 'catalog:');
    expect(fixtureObject(pkg.devDependencies ?? {})['vite-plus']).toBeUndefined();
    expect(pkg.pnpm).toBeUndefined();
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace).toHaveProperty(['catalog', 'vite-plus'], 'latest');
    expect(workspace).toHaveProperty(['overrides', PNPM_VITE_OVERRIDE_KEY], 'catalog:');
  });

  it('moves existing pnpm settings to pnpm-workspace.yaml', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'catalog:' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
        pnpm: {
          overrides: {
            vite: 'npm:@voidzero-dev/vite-plus-core@latest',
            vitest: 'npm:@voidzero-dev/vite-plus-test@latest',
          },
          onlyBuiltDependencies: ['esbuild'],
          packageExtensions: {
            'some-package@*': { peerDependencies: { react: '*' } },
          },
          patchedDependencies: {
            'is-odd@3.0.1': 'patches/is-odd.patch',
          },
          peerDependencyRules: {
            allowAny: ['vite', 'vitest'],
            allowedVersions: { vite: '*', vitest: '*' },
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'overrides:',
        '  react: 18.3.1',
        'onlyBuiltDependencies:',
        '  - sharp',
        'packageExtensions:',
        "  'other-package@*':",
        '    peerDependencies:',
        "      vue: '*'",
        'patchedDependencies:',
        '  is-even@1.0.0: patches/is-even.patch',
        'peerDependencyRules:',
        '  allowAny:',
        '    - react',
        '  allowedVersions:',
        "    react: '*'",
        '',
      ].join('\n'),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(true);
    const result = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    expect(result.changed).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'pnpm-workspace.yaml'))).toBe(true);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:');
    expect(pkg.pnpm).toBeUndefined();
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace.onlyBuiltDependencies).toEqual(['sharp', 'esbuild']);
    expect(workspace.packageExtensions).toEqual({
      'other-package@*': { peerDependencies: { vue: '*' } },
      'some-package@*': { peerDependencies: { react: '*' } },
    });
    expect(workspace.patchedDependencies).toEqual({
      'is-even@1.0.0': 'patches/is-even.patch',
      'is-odd@3.0.1': 'patches/is-odd.patch',
    });
    expect(workspace).toHaveProperty(['overrides', 'react'], '18.3.1');
    expect(workspace).toHaveProperty(['peerDependencyRules', 'allowAny'], ['react', 'vite']);
    expect(workspace).toHaveProperty(['peerDependencyRules', 'allowedVersions'], {
      react: '*',
      vite: '*',
    });
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  it('keeps pnpm settings in package.json before pnpm 10.6.2', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'latest' },
        pnpm: {
          overrides: { react: '18.3.1' },
          peerDependencyRules: { allowAny: ['react'] },
        },
      }),
    );
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.packageManagerVersion = '10.6.1';
    workspaceInfo.downloadPackageManager.version = '10.6.1';

    ensureVitePlusBootstrap(workspaceInfo);

    // Catalogs are supported from 9.5.0, so the reconcile rewrites the
    // toolchain deps to `catalog:` and the catalog itself MUST be written
    // (creating pnpm-workspace.yaml when missing) or the install cannot
    // resolve them. The pnpm SETTINGS still stay in package.json.
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace).toHaveProperty(['catalog', 'vite-plus'], 'latest');
    expect(workspace.overrides).toBeUndefined();
    expect(workspace.peerDependencyRules).toBeUndefined();
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['pnpm', 'overrides', 'react'], '18.3.1');
    expect(pkg).toHaveProperty(
      ['pnpm', 'overrides', PNPM_VITE_OVERRIDE_KEY],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );
    expect(pkg).toHaveProperty(['pnpm', 'peerDependencyRules', 'allowAny'], ['react', 'vite']);
  });

  it('preserves unknown package.json pnpm keys while moving supported settings', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'latest' },
        pnpm: {
          app: { target: 'desktop' },
          overrides: { react: '18.3.1' },
        },
      }),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.pnpm).toEqual({ app: { target: 'desktop' } });
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace).toHaveProperty(['overrides', 'react'], '18.3.1');
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  it('keeps catalog vite-plus pins outside devDependencies while moving pnpm settings', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        dependencies: { 'vite-plus': 'catalog:' },
        optionalDependencies: { 'vite-plus': 'catalog:' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
        pnpm: {
          overrides: {
            vite: 'npm:@voidzero-dev/vite-plus-core@latest',
            vitest: 'npm:@voidzero-dev/vite-plus-test@latest',
          },
          peerDependencyRules: {
            allowAny: ['vite', 'vitest'],
            allowedVersions: { vite: '*', vitest: '*' },
          },
        },
      }),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(true);
    const result = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    expect(result.changed).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'pnpm-workspace.yaml'))).toBe(true);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    // vite-plus already lives in `dependencies` (and `optionalDependencies`), so
    // it is kept in place and not duplicated into `devDependencies`.
    expect(fixtureObject(pkg.devDependencies ?? {})['vite-plus']).toBeUndefined();
    expect(pkg).toHaveProperty(['dependencies', 'vite-plus'], 'catalog:');
    expect(pkg).toHaveProperty(['optionalDependencies', 'vite-plus'], 'catalog:');
    expect(pkg.pnpm).toBeUndefined();
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  it('uses workspace catalog settings for pnpm 10.6.2+ monorepos', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        dependencies: { 'vite-plus': 'latest' },
        pnpm: {},
      }),
    );

    const result = ensureVitePlusBootstrap({
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
    });

    expect(result.changed).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'pnpm-workspace.yaml'))).toBe(true);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    // vite-plus was declared in `dependencies`, so it is normalized in place
    // (to `catalog:`) and not duplicated into `devDependencies`.
    expect(pkg).toHaveProperty(['dependencies', 'vite-plus'], 'catalog:');
    expect(fixtureObject(pkg.devDependencies ?? {})['vite-plus']).toBeUndefined();
    expect(pkg.pnpm).toBeUndefined();
  });

  it('normalizes yarn monorepo dependency specs through the shared catalog', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'latest', vite: '^7.0.0' },
        devEngines: {
          // Yarn >= 4.10.0 is required for the `catalog:` protocol this test exercises.
          packageManager: { name: 'yarn', version: '4.12.0', onFail: 'download' },
        },
      }),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.yarn)).toBe(true);
    const result = ensureVitePlusBootstrap({
      ...makeWorkspaceInfo(tmpDir, PackageManager.yarn),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
    });

    expect(result.changed).toBe(true);
    expect(result.packageManagerConfig).toBe(true);
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.yarn)).toBe(false);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], 'catalog:');
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:');
    expect(pkg).toHaveProperty(['resolutions', 'vite'], 'npm:@voidzero-dev/vite-plus-core@latest');
    const yarnrc = readYamlObject(path.join(tmpDir, '.yarnrc.yml'));
    expect(yarnrc.nodeLinker).toBe('node-modules');
    expect(yarnrc).toHaveProperty(['catalog', 'vite'], 'npm:@voidzero-dev/vite-plus-core@latest');
    // Common case (no @vitest/* dep, no vitest source): `vitest` is not managed,
    // so no catalog entry is written for it.
    expect(fixtureObject(yarnrc, 'catalog').vitest).toBeUndefined();
    expect(yarnrc).toHaveProperty(['catalog', 'vite-plus'], 'latest');
  });

  it('completes missing pnpm workspace peer dependency rules', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'catalog:' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        '  vitest: npm:@voidzero-dev/vite-plus-test@latest',
        '  vite-plus: latest',
        'overrides:',
        "  vite: 'catalog:'",
        "  vitest: 'catalog:'",
        '',
      ].join('\n'),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(true);
    const result = ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    expect(result.changed).toBe(true);
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
    // Common case (no @vitest/* dep, no vitest source): the pre-existing managed
    // `vitest` catalog/override/peer entries are REMOVED — only `vite` stays
    // managed. vitest arrives transitively through vite-plus.
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(fixtureObject(workspace, 'catalog').vitest).toBeUndefined();
    expect(fixtureObject(workspace, 'overrides').vitest).toBeUndefined();
    expect(workspace).toHaveProperty(['peerDependencyRules', 'allowAny'], ['vite']);
    expect(workspace).toHaveProperty(['peerDependencyRules', 'allowedVersions'], {
      vite: '*',
    });
  });

  it('exempts the vitest family from a pnpm minimumReleaseAge gate, preserving existing entries', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'catalog:' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        '  vitest: npm:@voidzero-dev/vite-plus-test@latest',
        'minimumReleaseAge: 1440',
        'minimumReleaseAgeExclude:',
        '  - my-internal-pkg',
        '',
      ].join('\n'),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    // Vite+ pins a possibly-fresh vitest; its family must bypass the gate.
    expect(workspace.minimumReleaseAgeExclude).toContain('vitest');
    expect(workspace.minimumReleaseAgeExclude).toContain('@vitest/*');
    expect(workspace.minimumReleaseAgeExclude).toContain('tsrs');
    expect(workspace.minimumReleaseAgeExclude).toContain('@tsrs/*');
    expect(workspace.minimumReleaseAgeExclude).toContain('@oxc-project/*');
    // The user's own entry and the vite-plus/ox families are preserved.
    expect(workspace.minimumReleaseAgeExclude).toContain('my-internal-pkg');
    expect(workspace.minimumReleaseAgeExclude).toContain('vite-plus');
  });

  it('does not add minimumReleaseAgeExclude when the pnpm age gate is absent', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'catalog:' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        '  vitest: npm:@voidzero-dev/vite-plus-test@latest',
        '',
      ].join('\n'),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml')) as {
      minimumReleaseAgeExclude?: Array<string>;
    };
    // No gate present → we never introduce the exclude list.
    expect(workspace.minimumReleaseAgeExclude).toBeUndefined();
  });

  it.each([
    { value: '0', exempted: false },
    { value: "'0'", exempted: false },
    { value: 'null', exempted: false },
    // pnpm expands these with the install environment.
    { value: '${MIN_AGE:-1440}', exempted: true },
    { value: '${MIN_AGE:-0}', exempted: true },
    { value: '${MIN_AGE}', exempted: true },
  ])(
    'adds minimumReleaseAgeExclude for minimumReleaseAge: $value: $exempted',
    ({ value, exempted }) => {
      writePkgAt(tmpDir, {
        name: 'test',
        devDependencies: { 'vite-plus': 'catalog:' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      });
      const workspacePath = path.join(tmpDir, 'pnpm-workspace.yaml');
      fs.writeFileSync(
        workspacePath,
        [
          'catalog:',
          '  vite: npm:@voidzero-dev/vite-plus-core@latest',
          '  vitest: npm:@voidzero-dev/vite-plus-test@latest',
          `minimumReleaseAge: ${value}`,
          '',
        ].join('\n'),
      );

      ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

      expect('minimumReleaseAgeExclude' in readYamlObject(workspacePath)).toBe(exempted);
    },
  );

  it.each([
    { name: 'no exceptions', excludes: undefined },
    { name: 'existing exceptions', excludes: ['example@1.0.0', 'tsrs@7.1.0-beta.tsrs5'] },
  ])('preserves pnpm no-downgrade with $name', ({ excludes }) => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'latest' },
        packageManager: 'pnpm@11.22.0',
      }),
    );
    const workspacePath = path.join(tmpDir, 'pnpm-workspace.yaml');
    fs.writeFileSync(
      workspacePath,
      stringifyYaml({ trustPolicy: 'no-downgrade', trustPolicyExclude: excludes }),
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    ensureVitePlusBootstrap(workspaceInfo);

    const workspace = readYamlObject(workspacePath);
    expect(workspace.trustPolicy).toBe('no-downgrade');
    expect(workspace.trustPolicyExclude).toEqual(excludes);
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
    expect(ensureVitePlusBootstrap(workspaceInfo).changed).toBe(false);
  });

  it('exempts the toolchain from the npm release-age gate in a migrated project', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      '{"name":"test","packageManager":"npm@11.17.0"}',
    );
    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.npm, '11.17.0');
    rewriteStandaloneProject(tmpDir, workspace, true, true);
    const npmrcPath = path.join(tmpDir, '.npmrc');
    fs.writeFileSync(
      npmrcPath,
      [
        'min-release-age = 7',
        'min-release-age-exclude = "vite-plus, @voidzero-dev/*"',
        'min-release-age-exclude[]=my-package',
        'fund=false',
      ].join('\r\n'),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(true);
    expect(ensureVitePlusBootstrap(workspace).packageManagerConfig).toBe(true);
    expect(fs.readFileSync(npmrcPath, 'utf8')).toBe(
      [
        'min-release-age = 7',
        'min-release-age-exclude = "vite-plus, @voidzero-dev/*"',
        'min-release-age-exclude[]=my-package',
        'min-release-age-exclude[]=oxlint',
        'min-release-age-exclude[]=@oxlint/*',
        'min-release-age-exclude[]=tsrs',
        'min-release-age-exclude[]=@tsrs/*',
        'min-release-age-exclude[]=oxfmt',
        'min-release-age-exclude[]=@oxfmt/*',
        'min-release-age-exclude[]=@oxc-project/*',
        'min-release-age-exclude[]=vitest',
        'min-release-age-exclude[]=@vitest/*',
        'fund=false',
      ].join('\r\n'),
    );
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.npm)).toBe(false);
  });

  it.each([
    [PackageManager.npm, '.npmrc', 'fund=false\n# min-release-age=7\n'],
    [PackageManager.npm, '.npmrc', 'min-release-age=7\nmin-release-age=0# off\n'],
    [PackageManager.bun, 'bunfig.toml', '[install]\nexact = true\n'],
    [PackageManager.bun, 'bunfig.toml', '[install]\nminimumReleaseAge = 0 # off\n'],
  ])('leaves %s config without a release-age gate alone', (packageManager, file, source) => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"test"}');
    fs.writeFileSync(path.join(tmpDir, file), source);
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, packageManager), true, true);
    expect(fs.readFileSync(path.join(tmpDir, file), 'utf8')).toBe(source);
  });

  it.each([
    ['', ''],
    ['minimumReleaseAgeExcludes = [', '"vite-plus", "my-package"]\n'],
    ['minimumReleaseAgeExcludes = [', '\n  # Ours [team]\n  "my-package",\n]\n'],
  ])('exempts the toolchain from the Bun release-age gate (%j, %j)', (key, rest) => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      '{"name":"test","devDependencies":{"vite":"^8.0.0"}}',
    );
    const bunfigPath = path.join(tmpDir, 'bunfig.toml');
    const header = '[install]\nminimumReleaseAge = 604800 # one week\n';
    const nextSection = '[run]\nbun = true\n';
    fs.writeFileSync(bunfigPath, header + key + rest + nextSection);
    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.bun);

    rewriteStandaloneProject(tmpDir, workspace, true, true);
    const migrated = fs.readFileSync(bunfigPath, 'utf8');
    expect(migrated.startsWith(`${header}minimumReleaseAgeExcludes = ["`)).toBe(true);
    expect(migrated.endsWith((rest || ']\n') + nextSection)).toBe(true);
    // Bun does not support globs.
    expect(migrated).not.toContain('/*');
    for (const name of [
      'vite-plus',
      '@voidzero-dev/vite-plus-core',
      '@oxlint/binding-linux-x64-gnu',
      '@oxfmt/binding-win32-x64-msvc',
      '@oxc-project/runtime',
      '@oxc-project/types',
      '@vitest/web-worker',
    ]) {
      expect(migrated.split(`"${name}"`)).toHaveLength(2);
    }
    expect(ensureVitePlusBootstrap(workspace).packageManagerConfig).toBe(false);
    expect(fs.readFileSync(bunfigPath, 'utf8')).toBe(migrated);
  });

  it('merges the toolchain into an existing yarn npmPreapprovedPackages list', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'latest' },
        devEngines: {
          packageManager: { name: 'yarn', version: '4.0.0', onFail: 'download' },
        },
      }),
    );
    // A project that already preapproves private packages must keep them.
    fs.writeFileSync(
      path.join(tmpDir, '.yarnrc.yml'),
      ['npmPreapprovedPackages:', '  - "@my-org/*"', ''].join('\n'),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.yarn));

    const yarnrc = readYamlObject(path.join(tmpDir, '.yarnrc.yml'));
    expect(yarnrc.npmPreapprovedPackages).toContain('@my-org/*');
    expect(yarnrc.npmPreapprovedPackages).toContain('vite-plus');
    expect(yarnrc.npmPreapprovedPackages).toContain('@oxlint/*');
    expect(yarnrc.npmPreapprovedPackages).toContain('@oxc-project/*');
    expect(yarnrc.npmPreapprovedPackages).toContain('vitest');
    expect(yarnrc.npmPreapprovedPackages).toContain('@vitest/*');
  });

  it('preserves package.json workspace patterns when creating pnpm-workspace.yaml', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        workspaces: ['packages/*'],
        devDependencies: { 'vite-plus': 'catalog:' },
      }),
    );

    const result = ensureVitePlusBootstrap({
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
    });

    expect(result.changed).toBe(true);
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace.packages).toEqual(['packages/*']);
  });

  it('writes catalog specs during the first standalone Yarn migration', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', vitest: '^4.0.0' },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'example.spec.ts'),
      "import { expect, it } from 'vitest';\nit('works', () => expect(true).toBe(true));\n",
    );
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.yarn);

    rewriteStandaloneProject(tmpDir, workspaceInfo, true, true);

    const firstPackageJson = fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8');
    const firstYarnrc = fs.readFileSync(path.join(tmpDir, '.yarnrc.yml'), 'utf8');
    const pkg = fixtureObject(JSON.parse(firstPackageJson));
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], 'catalog:');
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:');
    expect(fixtureObject(pkg, 'devDependencies').vitest).toBeUndefined();
    expect(pkg.devEngines).toBeUndefined();
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.yarn)).toBe(false);

    rewriteStandaloneProject(tmpDir, workspaceInfo, true, true);
    expect(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8')).toBe(firstPackageJson);
    expect(fs.readFileSync(path.join(tmpDir, '.yarnrc.yml'), 'utf8')).toBe(firstYarnrc);
  });

  // Finding 1: rewriteYarnrcYml ALWAYS writes the vitest age-gate exemptions to
  // npmPreapprovedPackages, but yarnrcSatisfiesVitePlus never checked them, so an
  // otherwise-current Yarn project that lacked them took the "already Vite+" path
  // and never got the exemptions -> hardened-mode install rejects fresh vitest.
  it('treats a yarn project missing the npmPreapprovedPackages vitest exemptions as pending', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { 'vite-plus': 'catalog:' },
        resolutions: { vite: 'npm:@voidzero-dev/vite-plus-core@latest' },
        devEngines: {
          packageManager: { name: 'yarn', version: '4.12.0', onFail: 'download' },
        },
      }),
    );
    // Current catalog + nodeLinker, but NO npmPreapprovedPackages exemptions.
    fs.writeFileSync(
      path.join(tmpDir, '.yarnrc.yml'),
      [
        'nodeLinker: node-modules',
        'catalog:',
        '  vite-plus: latest',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        '',
      ].join('\n'),
    );

    // Missing exemptions -> still pending (so they get written).
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.yarn)).toBe(true);

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.yarn));

    const yarnrc = readYamlObject(path.join(tmpDir, '.yarnrc.yml'));
    expect(yarnrc.npmPreapprovedPackages).toContain('vitest');
    expect(yarnrc.npmPreapprovedPackages).toContain('@vitest/*');
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.yarn)).toBe(false);
  });

  it('keeps npmPreapprovedPackages out of a yarn project below 4.10.0', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        packageManager: 'yarn@3.6.0',
        devDependencies: { 'vite-plus': 'latest' },
      }),
    );

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.yarn, '3.6.0'));

    expect(readYamlObject(path.join(tmpDir, '.yarnrc.yml'))).toEqual({
      nodeLinker: 'node-modules',
    });
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.yarn)).toBe(false);
  });

  // Finding 2: the migration adds the Vite+/vitest exemptions to
  // minimumReleaseAgeExclude when minimumReleaseAge is configured, but the pnpm
  // workspace pending check never inspected minimumReleaseAgeExclude, so an
  // otherwise-current workspace skipped the fix and `pnpm install` could reject a
  // freshly pinned version.
  it('treats a pnpm workspace missing the minimumReleaseAge exemptions as pending', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: 'catalog:', 'vite-plus': 'catalog:' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        '  vite-plus: latest',
        'overrides:',
        "  vite: 'catalog:'",
        'peerDependencyRules:',
        '  allowAny: [vite]',
        '  allowedVersions:',
        "    vite: '*'",
        // The age gate is configured, but the exemptions are missing.
        'minimumReleaseAge: 1440',
        '',
      ].join('\n'),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(true);

    ensureVitePlusBootstrap(makeWorkspaceInfo(tmpDir, PackageManager.pnpm));

    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace.minimumReleaseAgeExclude).toContain('vitest');
    expect(workspace.minimumReleaseAgeExclude).toContain('@vitest/*');
    expect(workspace.minimumReleaseAgeExclude).toContain('vite-plus');
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  // Issue #3601: with the gate off, a workspace without the exemptions is
  // current, so a second `vp migrate` must not add them back.
  it.each([
    { value: '0', pending: false },
    { value: '${MIN_AGE:-1440}', pending: true },
  ])(
    'reports pending=$pending without the exemptions for minimumReleaseAge: $value',
    ({ value, pending }) => {
      writePkgAt(tmpDir, {
        name: 'test',
        devDependencies: { 'vite-plus': 'catalog:' },
        devEngines: {
          packageManager: { name: 'pnpm', version: '10.33.0', onFail: 'download' },
        },
      });
      const workspacePath = path.join(tmpDir, 'pnpm-workspace.yaml');
      fs.writeFileSync(workspacePath, `minimumReleaseAge: ${value}\n`);
      const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
      ensureVitePlusBootstrap(workspaceInfo);

      const workspace = readYamlObject(workspacePath);
      delete workspace.minimumReleaseAgeExclude;
      fs.writeFileSync(workspacePath, stringifyYaml(workspace));

      checkBootstrapPass(workspaceInfo, pending);
      expect('minimumReleaseAgeExclude' in readYamlObject(workspacePath)).toBe(pending);
    },
  );

  // Finding 4: the bun reconcile injected a direct `vite` devDependency into EVERY
  // workspace package lacking one (for oven-sh/bun#8406), dirtying unrelated
  // workspaces that do not depend on vite-plus/vitest/a browser provider. The
  // injection must be gated to packages that actually need it.
  it('does not inject a direct `vite` edge into an unrelated bun workspace package', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        workspaces: ['packages/*'],
        devDependencies: { 'vite-plus': 'latest' },
        overrides: { vite: 'npm:@voidzero-dev/vite-plus-core@latest' },
        devEngines: {
          packageManager: { name: 'bun', version: '1.2.0', onFail: 'download' },
        },
      }),
    );
    // A workspace that depends on vite-plus -> still needs the bun direct vite edge.
    const libDir = path.join(tmpDir, 'packages', 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'package.json'),
      JSON.stringify({ name: '@scope/lib', devDependencies: { 'vite-plus': 'latest' } }),
    );
    // A workspace with no vite-plus/vitest/provider signal -> must stay untouched.
    const utilDir = path.join(tmpDir, 'packages', 'util');
    fs.mkdirSync(utilDir, { recursive: true });
    const utilJson = JSON.stringify({
      name: '@scope/util',
      dependencies: { 'left-pad': '^1.0.0' },
    });
    fs.writeFileSync(path.join(utilDir, 'package.json'), utilJson);

    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.bun),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: [
        { name: '@scope/lib', path: 'packages/lib' },
        { name: '@scope/util', path: 'packages/util' },
      ],
    };
    ensureVitePlusBootstrap(workspaceInfo);

    // The vite-plus-depending workspace still gets the direct vite edge.
    const libPkg = readJson(path.join(libDir, 'package.json'));
    expect(libPkg).toHaveProperty(['devDependencies', 'vite'], 'catalog:');

    // The unrelated workspace is left exactly as written (no injected vite).
    const utilPkg = readJson(path.join(utilDir, 'package.json')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(utilPkg.devDependencies?.vite).toBeUndefined();
    expect(utilPkg.dependencies?.vite).toBeUndefined();
    expect(fs.readFileSync(path.join(utilDir, 'package.json'), 'utf8')).toBe(utilJson);
  });
});

describe('ensureVitePlusBootstrap yarn workspace hoisting', () => {
  let tmpDir: string;
  const savedEnv: Record<string, string | undefined> = {};
  // The Yarn-hoisting resolver consults these at highest precedence; clear them so
  // an ambient value can't override the fixture `.yarnrc.yml` and make the test
  // non-hermetic. HOME/USERPROFILE redirect the lowest-precedence home rc lookup.
  const ISOLATED_ENV = [
    'HOME',
    'USERPROFILE',
    'YARN_NODE_LINKER',
    'YARN_NM_HOISTING_LIMITS',
  ] as const;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-bootstrap-yarn-hoist-'));
    for (const key of ISOLATED_ENV) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    const cleanHome = path.join(tmpDir, '.home');
    fs.mkdirSync(cleanHome, { recursive: true });
    process.env.HOME = cleanHome;
    process.env.USERPROFILE = cleanHome;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const key of ISOLATED_ENV) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  // Finding 3: the bootstrap pending check only simulated
  // reconcileVitePlusBootstrapPackage and ignored the Yarn workspace-hoisting
  // opt-out. An existing Vite+ Yarn monorepo on `node-modules` +
  // `nmHoistingLimits: workspaces` whose vite-plus workspace lacked
  // `installConfig.hoistingLimits: none` was reported "already using Vite+" and
  // never got the opt-out, leaving the split `@vitest/runner` layout.
  it('opts a vite-plus yarn workspace out of nmHoistingLimits on the bootstrap path', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        workspaces: ['packages/*'],
        devDependencies: { vite: 'catalog:', 'vite-plus': 'catalog:' },
        resolutions: { vite: 'npm:@voidzero-dev/vite-plus-core@latest' },
        devEngines: {
          packageManager: { name: 'yarn', version: '4.12.0', onFail: 'download' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.yarnrc.yml'),
      [
        'nodeLinker: node-modules',
        'nmHoistingLimits: workspaces',
        'npmPreapprovedPackages:',
        '  - vitest',
        '  - "@vitest/*"',
        'catalog:',
        '  vite-plus: latest',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        '',
      ].join('\n'),
    );
    // A vite-plus workspace WITHOUT the hoisting opt-out -> needs it.
    const libDir = path.join(tmpDir, 'packages', 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'package.json'),
      JSON.stringify({ name: '@scope/lib', devDependencies: { 'vite-plus': 'catalog:' } }),
    );

    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.yarn),
      isMonorepo: true,
      workspacePatterns: ['packages/*'],
      packages: [{ name: '@scope/lib', path: 'packages/lib' }],
    };

    // The only pending reason is the missing hoisting opt-out.
    expect(
      detectVitePlusBootstrapPending(tmpDir, PackageManager.yarn, workspaceInfo.packages, '4.12.0'),
    ).toBe(true);

    ensureVitePlusBootstrap(workspaceInfo);

    const libPkg = readJson(path.join(libDir, 'package.json')) as {
      installConfig?: { hoistingLimits?: string };
    };
    expect(libPkg.installConfig?.hoistingLimits).toBe('none');
    expect(
      detectVitePlusBootstrapPending(tmpDir, PackageManager.yarn, workspaceInfo.packages, '4.12.0'),
    ).toBe(false);
  });
});

describe('yarn catalog version gating', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-yarn-catalog-gate-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function yarnWorkspaceInfo(version: string) {
    const info = makeWorkspaceInfo(tmpDir, PackageManager.yarn);
    info.packageManagerVersion = version;
    info.downloadPackageManager = { ...info.downloadPackageManager, version };
    return info;
  }

  // Yarn 2 and later do not offer a script the commands that the workspace root installs.
  it.each([
    [PackageManager.yarn, '4.12.0', 'vp lint src', 'catalog:'],
    [PackageManager.yarn, '4.12.0', 'CI=1 vp check && vpr build', 'catalog:'],
    [PackageManager.yarn, '4.12.0', 'vpx run.ts', 'catalog:'],
    [PackageManager.yarn, '4.12.0', 'concurrently "vp lint" "tsc -w"', 'catalog:'],
    [PackageManager.yarn, '4.12.0', 'eslint -c vp.config.js', undefined],
    [PackageManager.yarn, '1.22.22', 'vp lint src', undefined],
    [PackageManager.npm, '11.6.0', 'vp lint src', undefined],
    [PackageManager.pnpm, '10.26.0', 'vp lint src', undefined],
  ])('gives a package vite-plus for its scripts: %s %s `%s`', (manager, version, script, spec) => {
    const packageJson = path.join(tmpDir, 'package.json');
    fs.writeFileSync(packageJson, JSON.stringify({ name: 'ui', scripts: { task: script } }));

    rewriteMonorepoProject(tmpDir, manager, {
      ...PROJECT_REWRITE_OPTIONS,
      packageManagerVersion: version,
    });

    const pkg: { devDependencies?: Record<string, string> } = readJson(packageJson);
    expect(pkg.devDependencies?.['vite-plus']).toBe(spec);
  });

  // A React Native app can read files from its own `node_modules`.
  it.each([
    ['', {}, 'catalog:'],
    ['', { optionalDependencies: { 'vite-plus': 'catalog:' } }, undefined],
    ['', { installConfig: { hoistingLimits: 'workspaces' } }, undefined],
    ['nmHoistingLimits: workspaces\n', {}, undefined],
    ['nmHoistingLimits: dependencies\n', { installConfig: { hoistingLimits: 'none' } }, undefined],
  ])('gives only shared packages vite-plus for their scripts: %j %j', (yarnrc, fields, spec) => {
    const appPackageJson = path.join(tmpDir, 'packages/app/package.json');
    const write = () =>
      fs.writeFileSync(
        appPackageJson,
        JSON.stringify({ name: 'app', scripts: { lint: 'vp lint' }, ...fields }),
      );
    const addedSpec = () => {
      const pkg: { devDependencies?: Record<string, string> } = readJson(appPackageJson);
      return pkg.devDependencies?.['vite-plus'];
    };
    fs.mkdirSync(path.dirname(appPackageJson), { recursive: true });
    write();
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
    );
    fs.writeFileSync(path.join(tmpDir, '.yarnrc.yml'), `nodeLinker: node-modules\n${yarnrc}`);
    const packages = [{ name: 'app', path: 'packages/app' }];
    const report = createMigrationReport();

    rewriteMonorepo(
      { ...yarnWorkspaceInfo('4.12.0'), isMonorepo: true, packages },
      true,
      true,
      report,
    );
    expect(addedSpec()).toBe(spec);
    expect(report.warnings).toEqual([]);

    // A tool migration in a project that already uses Vite+.
    write();
    expect(addVitePlusForYarnScripts(tmpDir, packages, '4.12.0')).toBe(spec !== undefined);
    expect(addedSpec()).toBe(spec);
    expect(addVitePlusForYarnScripts(tmpDir, packages, '4.12.0')).toBe(false);

    write();
    editJsonFile(path.join(tmpDir, 'package.json'), (pkg) => ({
      ...pkg,
      devDependencies: { 'vite-plus': 'file:./vite-plus.tgz' },
    }));
    expect(addVitePlusForYarnScripts(tmpDir, packages, '4.12.0')).toBe(false);
  });

  it('writes concrete specs (no catalog) for a standalone Yarn project below 4.10.0', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );

    // Yarn's `catalog:` protocol ships by default only from Yarn 4.10.0. A
    // project resolving to an older Yarn (e.g. 3.x, which `vp migrate` does NOT
    // auto-upgrade) cannot resolve `catalog:` references, so migration must fall
    // back to concrete specs exactly like the non-catalog (npm) path.
    rewriteStandaloneProject(tmpDir, yarnWorkspaceInfo('3.6.0'), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'latest');
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], VITE_PLUS_OVERRIDE_PACKAGES.vite);
    expect(pkg).toHaveProperty(['resolutions', 'vite'], VITE_PLUS_OVERRIDE_PACKAGES.vite);

    // No catalog field is written into .yarnrc.yml; nodeLinker is still set.
    const yarnrc = readYamlObject(path.join(tmpDir, '.yarnrc.yml'));
    expect(yarnrc.catalog).toBeUndefined();
    expect(yarnrc.catalogs).toBeUndefined();
    expect(yarnrc.nodeLinker).toBe('node-modules');

    // Idempotent: the project is fully migrated under the same below-floor version.
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.yarn, undefined, '3.6.0')).toBe(
      false,
    );
  });

  it('still uses catalog specs for a standalone Yarn project at 4.10.0+', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );

    rewriteStandaloneProject(tmpDir, yarnWorkspaceInfo('4.12.0'), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:');
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], 'catalog:');

    const yarnrc = readYamlObject(path.join(tmpDir, '.yarnrc.yml'));
    expect(yarnrc).toHaveProperty(['catalog', 'vite'], VITE_PLUS_OVERRIDE_PACKAGES.vite);

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.yarn, undefined, '4.12.0')).toBe(
      false,
    );
  });

  it('writes concrete specs for a Yarn monorepo below 4.10.0', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
    );
    const appDir = path.join(tmpDir, 'packages', 'app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'app', devDependencies: { vite: '^7.0.0' } }),
    );

    const workspaceInfo = yarnWorkspaceInfo('3.6.0');
    workspaceInfo.isMonorepo = true;
    workspaceInfo.packages = [{ name: 'app', path: 'packages/app' }];

    rewriteMonorepo(workspaceInfo, true);

    const appPkg = readJson(path.join(appDir, 'package.json'));
    // Below 4.10.0 → concrete edges, never `catalog:` references.
    expect(appPkg).toHaveProperty(['devDependencies', 'vite-plus'], 'latest');
    expect(appPkg).toHaveProperty(['devDependencies', 'vite'], VITE_PLUS_OVERRIDE_PACKAGES.vite);

    const yarnrc = readYamlObject(path.join(tmpDir, '.yarnrc.yml'));
    expect(yarnrc.catalog).toBeUndefined();
    expect(yarnrc.catalogs).toBeUndefined();
  });

  it('still uses catalog specs for a Yarn monorepo at 4.10.0+', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
    );
    const appDir = path.join(tmpDir, 'packages', 'app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'app', devDependencies: { vite: '^7.0.0' } }),
    );

    const workspaceInfo = yarnWorkspaceInfo('4.12.0');
    workspaceInfo.isMonorepo = true;
    workspaceInfo.packages = [{ name: 'app', path: 'packages/app' }];

    rewriteMonorepo(workspaceInfo, true);

    const appPkg = readJson(path.join(appDir, 'package.json'));
    expect(appPkg).toHaveProperty(['devDependencies', 'vite'], 'catalog:');
    const yarnrc = readYamlObject(path.join(tmpDir, '.yarnrc.yml'));
    expect(yarnrc).toHaveProperty(['catalog', 'vite'], VITE_PLUS_OVERRIDE_PACKAGES.vite);
  });
});

describe('rewriteStandaloneProject pnpm workspace yaml', () => {
  let tmpDir: string;
  const savedEnv: Record<string, string | undefined> = {};
  // Env keys the Yarn-hoisting resolver consults at HIGHEST precedence. Clear them in
  // setup so an ambient `YARN_NODE_LINKER=pnp` (etc.) in the runner's environment can't
  // override the fixture `.yarnrc.yml` values and make these tests non-hermetic; the
  // env-precedence tests set them explicitly. `HOME`/`USERPROFILE` both matter because
  // `os.homedir()` reads `HOME` on POSIX but `USERPROFILE` on Windows — set both so the
  // home-rc lookup is redirected on every platform.
  const ISOLATED_ENV = [
    'HOME',
    'USERPROFILE',
    'YARN_NODE_LINKER',
    'YARN_NM_HOISTING_LIMITS',
  ] as const;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-pnpm-'));
    for (const key of ISOLATED_ENV) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    // Point Yarn's home `.yarnrc.yml` (the lowest-precedence config source the resolver
    // consults) at a clean, empty dir so these tests can't read a contributor's real
    // ~/.yarnrc.yml. Tests that need a home rc set the home env vars themselves.
    const cleanHome = path.join(tmpDir, '.home');
    fs.mkdirSync(cleanHome, { recursive: true });
    process.env.HOME = cleanHome;
    process.env.USERPROFILE = cleanHome;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const key of ISOLATED_ENV) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  it('creates pnpm-workspace.yaml when no existing pnpm config in package.json', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    // pnpm-workspace.yaml should be created
    expect(fs.existsSync(path.join(tmpDir, 'pnpm-workspace.yaml'))).toBe(true);
    const yaml = readYaml(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(yaml).toContain('overrides:');
    expect(yaml).toContain('peerDependencyRules:');
    expect(yaml).toContain('catalog:');
    expect(readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml')).packages).toBeUndefined();

    // package.json should not have pnpm section
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.pnpm).toBeUndefined();

    // devDependencies should use catalog:
    const devDeps = fixtureObject(pkg.devDependencies);
    expect(devDeps.vite).toBe('catalog:');
    expect(devDeps['vite-plus']).toBe('catalog:');

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);
    expect(readYaml(path.join(tmpDir, 'pnpm-workspace.yaml'))).toBe(yaml);
  });

  it.each<[string, Array<string> | undefined]>([
    ['9.15.9', ['.']],
    ['10.4.1', ['.']],
    ['10.5.0', undefined],
    ['10.6.1', undefined],
    ['12.15.0', undefined],
  ])(
    'uses resolved pnpm %s to decide whether the root package is required',
    (version, packages) => {
      fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'test' }));
      const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm, 'latest');
      workspaceInfo.downloadPackageManager.version = version;

      rewriteStandaloneProject(tmpDir, workspaceInfo, true, true);
      const workspacePath = path.join(tmpDir, 'pnpm-workspace.yaml');
      expect(readYamlObject(workspacePath).packages).toEqual(packages);

      const firstMigration = readYaml(workspacePath);
      rewriteStandaloneProject(tmpDir, workspaceInfo, true, true);
      expect(readYaml(workspacePath)).toBe(firstMigration);
    },
  );

  it.each(['10.4.1', '12.15.0'])('preserves existing workspace patterns on pnpm %s', (version) => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'test' }));
    const workspacePath = path.join(tmpDir, 'pnpm-workspace.yaml');
    fs.writeFileSync(workspacePath, 'packages:\n  - packages/*\n');

    rewriteStandaloneProject(
      tmpDir,
      makeWorkspaceInfo(tmpDir, PackageManager.pnpm, version),
      true,
      true,
    );

    expect(readYamlObject(workspacePath).packages).toEqual(['packages/*']);
  });

  it('does not create a workspace file solely to declare an older pnpm root package', () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'test' }));

    rewriteStandaloneProject(
      tmpDir,
      makeWorkspaceInfo(tmpDir, PackageManager.pnpm, '8.15.9'),
      true,
      true,
    );

    expect(fs.existsSync(path.join(tmpDir, 'pnpm-workspace.yaml'))).toBe(false);
  });

  // PR #1891 review (P1): pnpm 9.5.0-10.6.1 supports catalogs (>= 9.5.0) but not
  // moving settings to pnpm-workspace.yaml (< 10.6.2). The toolchain edges are
  // rewritten to `catalog:` regardless, so the catalog ENTRIES must still be
  // written to pnpm-workspace.yaml or the install cannot resolve them.
  it('writes the catalog to pnpm-workspace.yaml for a standalone project on pnpm 9.5-10.6.1', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.packageManagerVersion = '9.15.9';
    workspaceInfo.downloadPackageManager.version = '9.15.9';
    rewriteStandaloneProject(tmpDir, workspaceInfo, true, true);

    // package.json emits catalog: specs (this part already works today).
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    const devDeps = fixtureObject(pkg.devDependencies);
    expect(devDeps.vite).toBe('catalog:');
    expect(devDeps['vite-plus']).toBe('catalog:');

    // The catalog backing those specs must exist. Below 10.6.2 the pnpm settings
    // stay in package.json, so the workspace file holds only the catalog.
    expect(fs.existsSync(path.join(tmpDir, 'pnpm-workspace.yaml'))).toBe(true);
    const yaml = readYaml(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(yaml).toContain('catalog:');
    expect(yaml).toContain('vite-plus:');
    expect(yaml).not.toContain('overrides:');
    expect(readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml')).packages).toEqual(['.']);
  });

  it('does not duplicate vite-plus into devDependencies when it already lives in dependencies', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        dependencies: { 'vite-plus': '0.1.20' },
        devDependencies: { vite: '^7.0.0' },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);
    const pkg = readJson(path.join(tmpDir, 'package.json')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.devDependencies?.['vite-plus']).toBeUndefined();
    expect(pkg.dependencies?.['vite-plus']).toBe('catalog:');
  });

  it('moves existing pnpm config into pnpm-workspace.yaml on pnpm 10.6.2+', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
        pnpm: {
          overrides: { 'some-pkg': '1.0.0' },
          onlyBuiltDependencies: ['esbuild'],
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    expect(fs.existsSync(path.join(tmpDir, 'pnpm-workspace.yaml'))).toBe(true);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.pnpm).toBeUndefined();
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    const overrides = workspace.overrides;
    expect(overrides).toHaveProperty(['some-pkg'], '1.0.0');
    expect(overrides).toHaveProperty([PNPM_VITE_OVERRIDE_KEY], 'catalog:');
    // Common case (no @vitest/* dep, no vitest source): `vitest` is not managed,
    // so no override is written — it arrives transitively through vite-plus.
    expect(fixtureObject(overrides)[PNPM_VITEST_OVERRIDE_KEY]).toBeUndefined();
    expect(fixtureObject(overrides).vitest).toBeUndefined();

    // peerDependencyRules should be present
    expect(workspace.peerDependencyRules).toEqual({
      allowAny: ['vite'],
      allowedVersions: { vite: '*' },
    });
    expect(workspace.onlyBuiltDependencies).toEqual(['esbuild']);
  });

  it('preserves custom peerDependencyRules when migrating to pnpm-workspace.yaml', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
        pnpm: {
          peerDependencyRules: {
            allowAny: ['react', 'vite'],
            allowedVersions: { react: '*', vite: '*' },
            ignoreMissing: ['@types/node'],
          },
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.pnpm).toBeUndefined();
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    const rules = workspace.peerDependencyRules;
    // Custom entries preserved, Vite entries merged (vitest is no longer
    // injected as it's not a managed override key anymore).
    expect(rules).toHaveProperty(['allowAny'], expect.arrayContaining(['react', 'vite']));
    // ignoreMissing preserved
    expect(rules).toHaveProperty(['ignoreMissing'], ['@types/node']);
  });

  it('writes vite overrides with catalog references to pnpm-workspace.yaml', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const yaml = readYaml(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(yaml).toContain(`${PNPM_VITE_OVERRIDE_KEY}: 'catalog:'`);
    // Common case (no @vitest/* dep, no vitest source): `vitest` is not managed,
    // so no `vitest` override is written — it arrives transitively through
    // vite-plus.
    expect(yaml).not.toContain('vitest');
  });

  it('range-qualifies managed pnpm override keys so `vp up` keeps `catalog:` (#2309)', () => {
    // pnpm applies overrides by REPLACING the declared spec on every manifest,
    // importers included. A bare `vite` key has no range and so matches even a
    // `catalog:` spec, which strips the catalog provenance and makes
    // `pnpm update` write the resolved core alias into package.json. `vite@*`
    // matches every real semver range (what transitive/peer `vite` uses) and
    // never `catalog:`, which is not a valid range.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(PNPM_VITE_OVERRIDE_KEY).toBe('vite@*');
    expect(Object.keys(fixtureObject(workspace, 'overrides'))).toEqual([PNPM_VITE_OVERRIDE_KEY]);
    expect(workspace).toHaveProperty(['overrides', PNPM_VITE_OVERRIDE_KEY], 'catalog:');
    // The importer keeps referencing the catalog: that is what the override key
    // must no longer be able to rewrite.
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], 'catalog:');
  });

  it('drops a pre-#2309 bare managed pnpm override key when adding the ranged one', () => {
    // Leaving both keys in place would restore the clobbering match, so the bare
    // key hands its `catalog:<name>` choice over and is removed.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: 'catalog:' } }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'overrides:',
        "  vite: 'catalog:'",
        '  react: 18.3.1',
        'catalog:',
        '  vite: npm:@voidzero-dev/vite-plus-core@latest',
        '',
      ].join('\n'),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace).toHaveProperty(['overrides', PNPM_VITE_OVERRIDE_KEY], 'catalog:');
    expect(workspace.overrides).not.toHaveProperty('vite');
    // Unrelated user overrides are untouched — the rewrite only re-keys managed
    // entries.
    expect(workspace).toHaveProperty(['overrides', 'react'], '18.3.1');
    // A project still on the bare key must read as pending so one `vp migrate`
    // repairs it; once re-keyed it converges.
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  it('re-keys pnpm.overrides in a monorepo root below pnpm 10.6.2 (#2309 review P1)', () => {
    // `rewriteMonorepo` routes root settings through `rewriteRootWorkspacePackageJson`,
    // a different writer from the standalone path. A bare key left there still
    // matches child `catalog:` declarations workspace-wide.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'pnpm9-monorepo',
        workspaces: ['packages/*'],
        devDependencies: { vite: 'catalog:' },
        pnpm: { overrides: { vite: 'catalog:', react: '^18.0.0' } },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      ['packages:', '  - packages/*', 'catalog:', '  vite: ^7.0.0', ''].join('\n'),
    );

    rewriteMonorepo(makeWorkspaceInfo(tmpDir, PackageManager.pnpm, '9.15.9'), true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['pnpm', 'overrides', PNPM_VITE_OVERRIDE_KEY], 'catalog:');
    expect(fixtureObject(pkg, 'pnpm').overrides).not.toHaveProperty('vite');
    expect(pkg).toHaveProperty(['pnpm', 'overrides', 'react'], '^18.0.0');
  });

  it('carries a legacy named-catalog override value onto the ranged key (#2309 review P2)', () => {
    // The re-key step must keep the override on the user's named catalog. It
    // must not write the concrete managed alias instead.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'pnpm9-standalone',
        devDependencies: { vite: 'catalog:toolchain' },
        pnpm: { overrides: { vite: 'catalog:toolchain' } },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      ['catalogs:', '  toolchain:', '    vite: ^7.0.0', ''].join('\n'),
    );

    rewriteStandaloneProject(
      tmpDir,
      makeWorkspaceInfo(tmpDir, PackageManager.pnpm, '9.15.9'),
      true,
      true,
    );

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['pnpm', 'overrides', PNPM_VITE_OVERRIDE_KEY], 'catalog:toolchain');
    expect(fixtureObject(pkg, 'pnpm').overrides).not.toHaveProperty('vite');
  });

  it('treats a leftover bare key as pending beside a valid ranged key (#2309 review P2)', () => {
    // A hand-edited or partially repaired project can hold both spellings. The
    // bare key still matches `catalog:` importer specs, so the already-migrated
    // fast path must not skip the rewrite that deletes it.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);

    // Re-introduce the pre-#2309 bare key next to the ranged key.
    const workspacePath = path.join(tmpDir, 'pnpm-workspace.yaml');
    fs.writeFileSync(
      workspacePath,
      fs
        .readFileSync(workspacePath, 'utf8')
        .replace('overrides:\n', "overrides:\n  vite: 'catalog:'\n"),
    );

    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(true);

    // One more migrate run drops the bare key and converges again.
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace.overrides).not.toHaveProperty('vite');
    expect(workspace).toHaveProperty(['overrides', PNPM_VITE_OVERRIDE_KEY], 'catalog:');
  });

  it('leaves a user-authored ranged npm override alone (#2309 review P2)', () => {
    // npm accepts a range in an override key too, but vite-plus manages only
    // the BARE key there. A `vitest@*` entry in npm `overrides` is the user's
    // own and must survive the managed-vitest sweep.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'npm-project',
        devDependencies: { vite: '^7.0.0' },
        overrides: { 'vitest@*': '3.2.4' },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['overrides', 'vitest@*'], '3.2.4');
  });

  it('rewrites named catalogs in pnpm-workspace.yaml without adding new entries', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: 'catalog:vite7' },
        peerDependencies: {
          vite: 'catalog:vite7',
          vitest: 'catalog:',
          tsdown: 'catalog:test',
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'overrides:',
        '  vite: catalog:vite7',
        'catalog:',
        '  vitest: ^4.0.0',
        'catalogs:',
        '  vite7:',
        '    react: ^18.0.0',
        '    vite: ^7.0.0',
        '    vite-plus: ^0.0.0',
        '  test:',
        '    vitest: ^4.0.0',
        '    tsdown: ^0.1.0',
        '',
      ].join('\n'),
    );

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    // A pre-#2309 bare key hands its named-catalog choice to the range-qualified
    // key and is dropped, so only one managed `vite` override remains.
    expect(yaml).toHaveProperty(['overrides', PNPM_VITE_OVERRIDE_KEY], 'catalog:vite7');
    expect(fixtureObject(yaml, 'overrides').vite).toBeUndefined();
    // Common case (no @vitest/* dep, no vitest source): `vitest` is not managed,
    // so no override is added and the pre-existing managed `vitest` catalog
    // entries (default + named) are REMOVED — it arrives transitively through
    // vite-plus.
    expect(fixtureObject(yaml, 'overrides')[PNPM_VITEST_OVERRIDE_KEY]).toBeUndefined();
    expect(fixtureObject(yaml, 'overrides').vitest).toBeUndefined();
    expect(fixtureObject(yaml.catalog ?? {}).vitest).toBeUndefined();
    expect(yaml).toHaveProperty(
      ['catalogs', 'vite7', 'vite'],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );
    expect(yaml).toHaveProperty(['catalogs', 'vite7', 'react'], '^18.0.0');
    expect(yaml).toHaveProperty(['catalogs', 'vite7', 'vite-plus'], 'latest');
    const testCatalog = fixtureObject(yaml, 'catalogs', 'test');
    expect(testCatalog.vitest).toBeUndefined();
    // The tsdown peer survives migration, so its catalog entry does too.
    expect(testCatalog.tsdown).toBe('^0.1.0');
    expect(testCatalog['vite-plus']).toBeUndefined();

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], 'catalog:vite7');
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:vite7');
    expect(pkg).toHaveProperty(['peerDependencies', 'vite'], '^7.0.0');
    // Peer declarations do not keep the managed catalog alive. Resolve the
    // catalog entry to its public range before pruning it so the peer cannot
    // dangle after migration.
    expect(pkg).toHaveProperty(['peerDependencies', 'vitest'], '^4.0.0');
    expect(pkg).toHaveProperty(['peerDependencies', 'tsdown'], 'catalog:test');
  });

  // A tsdown plugin builds and tests against the tsdown its consumers provide.
  it('keeps a bundled package that the project also declares as a peer', () => {
    const packageJsonPath = path.join(tmpDir, 'package.json');
    fs.writeFileSync(
      packageJsonPath,
      JSON.stringify({
        name: 'tsdown-plugin-example',
        peerDependencies: { tsdown: '^0.23.0' },
        devDependencies: { tsdown: '^0.23.0' },
      }),
    );
    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);

    rewriteStandaloneProject(tmpDir, workspace, true, true);

    const pkg = readJson(packageJsonPath);
    expect(pkg.peerDependencies).toEqual({ tsdown: '^0.23.0' });
    expect(pkg.devDependencies).toEqual({ tsdown: '^0.23.0', 'vite-plus': 'catalog:' });
    checkBootstrapPass(workspace, false);
    expect(readJson(packageJsonPath)).toEqual(pkg);
  });

  // Vitest alignment turns the range into `catalog:`, so the kept runtime dependency needs its catalog entry.
  it('adds a catalog entry for an aligned bundled package kept at runtime', () => {
    const packageJsonPath = path.join(tmpDir, 'package.json');
    writePkgAt(tmpDir, { name: 'test', dependencies: { '@vitest/browser-preview': '^4.1.0' } });
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'catalog:\n  vite: ^7.0.0\n');
    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);

    rewriteStandaloneProject(tmpDir, workspace, true, true);

    const pkg = readJson(packageJsonPath);
    expect(pkg).toHaveProperty(['dependencies', '@vitest/browser-preview'], 'catalog:');
    expect(readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'))).toHaveProperty(
      ['catalog', '@vitest/browser-preview'],
      VITEST_VERSION,
    );
    checkBootstrapPass(workspace, false);
    expect(readJson(packageJsonPath)).toEqual(pkg);
  });

  it('reuses catalogs.default without creating a duplicate top-level catalog', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'rari-shaped-workspace',
        devDependencies: {
          vite: 'catalog:build',
          'vite-plus': 'catalog:build',
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalogs:',
        '  build:',
        '    vite: ^8.0.0',
        '    vite-plus: ^0.2.0',
        '  default:',
        '    rari: ^0.14.12',
        '',
      ].join('\n'),
    );

    const savedForceMigrate = process.env.VP_FORCE_MIGRATE;
    process.env.VP_FORCE_MIGRATE = '1';
    try {
      rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);
    } finally {
      if (savedForceMigrate === undefined) {
        delete process.env.VP_FORCE_MIGRATE;
      } else {
        process.env.VP_FORCE_MIGRATE = savedForceMigrate;
      }
    }

    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    const pkg = readJson(path.join(tmpDir, 'package.json'));

    expect(workspace.catalog).toBeUndefined();
    expect(workspace).toHaveProperty(['catalogs', 'default'], { rari: '^0.14.12' });
    expect(workspace).toHaveProperty(
      ['catalogs', 'build', 'vite'],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );
    expect(workspace).toHaveProperty(['catalogs', 'build', 'vite-plus'], 'latest');
    expect(workspace).toHaveProperty(['overrides', PNPM_VITE_OVERRIDE_KEY], 'catalog:build');
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], 'catalog:build');
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:build');
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  it.each([
    ['legacy', 'default'],
    ['default', 'legacy'],
  ])('keeps pnpm catalog references resolvable when %s precedes %s', (first, second) => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'catalog-order-workspace',
        devDependencies: { vite: 'catalog:legacy' },
      }),
    );
    const contents = [
      'packages: [packages/*]',
      'catalogs:',
      `  ${first}:`,
      '    vite: ^8.0.0',
      `  ${second}:`,
      '    vite: ^8.0.0',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), contents);
    const expectedSpec = first === 'default' ? 'catalog:' : `catalog:${first}`;
    const resolver = createCatalogDependencyResolver(tmpDir, PackageManager.pnpm)!;
    expect(resolver.preferredCatalogSpec).toBe(expectedSpec);

    rewriteMonorepo(makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], 'catalog:legacy');
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], expectedSpec);
    const migratedResolver = createCatalogDependencyResolver(tmpDir, PackageManager.pnpm)!;
    expect(migratedResolver(fixtureString(pkg, 'devDependencies', 'vite-plus'), 'vite-plus')).toBe(
      'latest',
    );
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace.catalog).toBeUndefined();
    expect(fixtureObject(workspace, 'catalogs', second)['vite-plus']).toBeUndefined();
  });

  it('writes managed dependencies into an active catalogs.default definition', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'default-catalog-workspace',
        devDependencies: {
          vite: 'catalog:',
          'vite-plus': 'catalog:',
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalogs:',
        '  default:',
        '    react: ^19.0.0',
        '    vite: ^8.0.0',
        '    vite-plus: ^0.2.0',
        '',
      ].join('\n'),
    );

    const savedForceMigrate = process.env.VP_FORCE_MIGRATE;
    process.env.VP_FORCE_MIGRATE = '1';
    try {
      rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);
    } finally {
      if (savedForceMigrate === undefined) {
        delete process.env.VP_FORCE_MIGRATE;
      } else {
        process.env.VP_FORCE_MIGRATE = savedForceMigrate;
      }
    }

    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));

    expect(workspace.catalog).toBeUndefined();
    expect(workspace).toHaveProperty(['catalogs', 'default', 'react'], '^19.0.0');
    expect(workspace).toHaveProperty(
      ['catalogs', 'default', 'vite'],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );
    expect(workspace).toHaveProperty(['catalogs', 'default', 'vite-plus'], 'latest');
    expect(workspace).toHaveProperty(['overrides', PNPM_VITE_OVERRIDE_KEY], 'catalog:');
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  it('reuses a named-only Vite stack catalog without creating a default catalog', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'vize-shaped-workspace',
        devDependencies: {
          vite: 'catalog:vite-stack',
          'vite-plus': 'catalog:vite-stack',
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalogs:',
        '  repo-tooling:',
        '    prettier: 3.8.3',
        '  vite-stack:',
        '    vite: npm:@voidzero-dev/vite-plus-core@0.1.21',
        '    vitest: npm:@voidzero-dev/vite-plus-test@0.1.21',
        '    vite-plus: 0.1.21',
        '',
      ].join('\n'),
    );

    const savedForceMigrate = process.env.VP_FORCE_MIGRATE;
    process.env.VP_FORCE_MIGRATE = '1';
    try {
      rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);
    } finally {
      if (savedForceMigrate === undefined) {
        delete process.env.VP_FORCE_MIGRATE;
      } else {
        process.env.VP_FORCE_MIGRATE = savedForceMigrate;
      }
    }

    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    const pkg = readJson(path.join(tmpDir, 'package.json'));

    expect(workspace.catalog).toBeUndefined();
    expect(workspace).toHaveProperty(['catalogs', 'repo-tooling'], { prettier: '3.8.3' });
    expect(workspace).toHaveProperty(
      ['catalogs', 'vite-stack', 'vite'],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );
    expect(workspace).toHaveProperty(['catalogs', 'vite-stack', 'vite-plus'], 'latest');
    expect(workspace).toHaveProperty(['overrides', PNPM_VITE_OVERRIDE_KEY], 'catalog:vite-stack');
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], 'catalog:vite-stack');
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:vite-stack');
    expect(detectVitePlusBootstrapPending(tmpDir, PackageManager.pnpm)).toBe(false);
  });

  it('drops only global/vite-plus-parent selector-shaped REMOVE_PACKAGES overrides after moving pnpm config', () => {
    // Project starts with its pnpm config in package.json (`pkg.pnpm.overrides`).
    // A selector-shaped provider key is stripped only when it would re-pin
    // vite-plus's OWN provider dep — a versioned global pin or a `vite-plus`
    // parent. A provider selector scoped under a SPECIFIC non-vite-plus parent
    // (`some-app>@vitest/browser-playwright`) only constrains that parent's
    // subtree and is preserved.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
        pnpm: {
          overrides: {
            'vite-plus>@vitest/browser-playwright': '^4.0.0',
            'some-app>@vitest/browser-playwright': '^4.0.0',
            'a>vite-plus>@vitest/browser-playwright': '^4.0.0',
            '@vitest/browser-playwright@4': '4.1.7',
            // `@vitest/browser-preview` stays in REMOVE_PACKAGES, so it remains a
            // vite-plus-OWNED provider ancestor: an un-anchored chain through it
            // still constrains vite-plus's own `@vitest/browser` dep — dropped.
            '@vitest/browser-preview>@vitest/browser': '4.0.0',
            'vite-plus>@vitest/browser-preview>@vitest/browser': '4.0.0',
            'some-app>@vitest/browser-preview>@vitest/browser': '4.0.0',
            // Playwright is now opt-in (NOT owned by vite-plus), so an un-anchored
            // chain PARENTED by playwright constrains the user's own provider
            // subtree, not vite-plus's — PRESERVED.
            '@vitest/browser-playwright>@vitest/browser': '4.0.0',
            'vite-plus>@vitest/browser-playwright>@vitest/browser': '4.0.0',
            'other>foo': '1.0.0',
          },
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json')) as { pnpm?: unknown };
    expect(pkg.pnpm).toBeUndefined();
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    const overrides = workspace.overrides;
    // Playwright-as-TARGET: vite-plus parent and versioned global pin reach
    // vite-plus's own (now direct-dep) provider — dropped.
    expect(overrides).not.toHaveProperty('vite-plus>@vitest/browser-playwright');
    expect(overrides).not.toHaveProperty('@vitest/browser-playwright@4');
    // An OWNED-provider ancestor (`@vitest/browser-preview`) still constrains
    // vite-plus's provider subtree (selectors are not root-anchored), with or
    // without an explicit vite-plus prefix — dropped.
    expect(overrides).not.toHaveProperty('@vitest/browser-preview>@vitest/browser');
    expect(overrides).not.toHaveProperty('vite-plus>@vitest/browser-preview>@vitest/browser');
    // Provider-as-TARGET selector scoped under a SPECIFIC non-vite-plus parent —
    // PRESERVED.
    expect(overrides).toHaveProperty(['some-app>@vitest/browser-playwright'], '^4.0.0');
    expect(overrides).toHaveProperty(['some-app>@vitest/browser-preview>@vitest/browser'], '4.0.0');
    // Playwright is opt-in (not a vite-plus-owned ancestor), so a chain PARENTED
    // by it constrains the user's own subtree — PRESERVED even with a vite-plus
    // prefix above it.
    expect(overrides).toHaveProperty(['@vitest/browser-playwright>@vitest/browser'], '4.0.0');
    expect(overrides).toHaveProperty(
      ['vite-plus>@vitest/browser-playwright>@vitest/browser'],
      '4.0.0',
    );
    // A chain with an outer non-vite-plus ancestor (`a>vite-plus>…`) requires
    // vite-plus to sit UNDER `a`, so it never matches the root vite-plus edge —
    // PRESERVED.
    expect(overrides).toHaveProperty(['a>vite-plus>@vitest/browser-playwright'], '^4.0.0');
    // Unrelated selector keys must survive.
    expect(overrides).toHaveProperty(['other>foo'], '1.0.0');
  });

  it('drops a vite-plus-scoped provider pin and prunes the emptied vite-plus parent', () => {
    // A provider pin nested under a `vite-plus` parent forces vite-plus's own
    // (now direct-dep) provider, so it must be dropped. Removing the sole pin
    // empties the `vite-plus` parent, which is then pruned.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
        overrides: {
          'vite-plus': { '@vitest/browser-playwright': '4.0.0' },
          // An OWNED-provider parent (`@vitest/browser-preview`, still bundled by
          // vite-plus) reaches vite-plus's provider subtree even without an
          // explicit vite-plus level — its child pin is dropped and the emptied
          // parent pruned with it.
          '@vitest/browser-preview': { '@vitest/browser': '4.0.0' },
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json')) as {
      overrides?: JsonObject;
    };
    const overrides = pkg.overrides ?? {};
    // `vite-plus` parent (with playwright-as-target child) is dropped and pruned.
    expect(overrides).not.toHaveProperty('vite-plus');
    // Owned-provider parent emptied by dropping its child pin is pruned too.
    expect(overrides).not.toHaveProperty('@vitest/browser-preview');
  });

  it.each(['standalone', 'workspace'])(
    'preserves nested npm overrides during a fresh %s migration',
    (layout) => {
      const workspace = makeWorkspaceInfo(tmpDir, PackageManager.npm);
      workspace.isMonorepo = layout === 'workspace';
      const packageJsonPath = writePkgAt(tmpDir, {
        name: 'app',
        workspaces: workspace.isMonorepo ? ['packages/*'] : undefined,
        devDependencies: { vite: '^7.0.0', '@vitest/coverage-v8': '^4.0.0' },
        overrides: {
          vite: { rollup: { picomatch: '^4.0.0' } },
          vitest: { '.': '^4.0.0', chai: '^5.0.0' },
        },
      });

      if (workspace.isMonorepo) {
        rewriteMonorepo(workspace, true, true);
      } else {
        rewriteStandaloneProject(tmpDir, workspace, true, true);
      }

      expect(readJson(packageJsonPath).overrides).toEqual({
        vite: { '.': VITE_PLUS_OVERRIDE_PACKAGES.vite, rollup: { picomatch: '^4.0.0' } },
        vitest: { '.': VITEST_VERSION, chai: '^5.0.0' },
      });
    },
  );

  it('preserves a provider override scoped under an unrelated parent', () => {
    // npm/bun nested overrides are SCOPED: a provider pin under `some-pkg`
    // forces the provider only within some-pkg's subtree, NOT vite-plus's own
    // provider dep. Deleting it would be silent loss of the user's unrelated
    // override, so it (and its parent) must survive untouched.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
        overrides: {
          'some-pkg': { '@vitest/browser-playwright': '4.0.0' },
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json')) as {
      overrides?: Record<string, Record<string, string>>;
    };
    const overrides = pkg.overrides ?? {};
    expect(overrides).toHaveProperty('some-pkg');
    expect(overrides['some-pkg']['@vitest/browser-playwright']).toBe('4.0.0');
  });

  it('aligns already-declared coverage providers without adding provider overrides', () => {
    // Coverage providers have an exact vitest peer and must match the runner.
    // Align their dependency specs directly; no provider override is needed.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: {
          vite: '^7.0.0',
          vitest: '^4.0.0',
          '@vitest/coverage-v8': '^4.0.0',
          '@vitest/coverage-istanbul': '^4.0.0',
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/coverage-v8'], VITEST_VERSION);
    expect(pkg).toHaveProperty(['devDependencies', '@vitest/coverage-istanbul'], VITEST_VERSION);
    // vitest itself is still pinned to the bundled version.
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], VITEST_VERSION);
    // …and coverage is never written into the override sink.
    const overrides = pkg.overrides ?? {};
    expect(fixtureObject(overrides)['@vitest/coverage-v8']).toBeUndefined();
    expect(fixtureObject(overrides)['@vitest/coverage-istanbul']).toBeUndefined();
  });

  it('removes direct vitest in the same pass that rewrites ordinary vitest imports', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', vitest: '^4.0.0' },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'example.spec.ts'),
      "import { expect, it } from 'vitest';\nit('works', () => expect(true).toBe(true));\n",
    );

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(fixtureObject(pkg, 'devDependencies').vitest).toBeUndefined();
    expect(fixtureObject(pkg, 'overrides').vitest).toBeUndefined();
    expect(fs.readFileSync(path.join(tmpDir, 'example.spec.ts'), 'utf8')).toContain(
      "from 'vite-plus/test'",
    );
  });

  it('preserves all upstream Vitest imports in a Nuxt test-utils package', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'nuxt-project',
        devDependencies: {
          vite: '^7.0.0',
          vitest: '^4.0.0',
          '@nuxt/test-utils': '^4.0.3',
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'nuxt.spec.ts'),
      [
        "import { vi } from 'vitest';",
        "import { defineConfig } from 'vitest/config';",
        "import { mockNuxtImport } from '@nuxt/test-utils/runtime';",
        '',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(tmpDir, 'unit.spec.ts'), "import { expect } from 'vitest';\n");
    const report = createMigrationReport();

    rewriteStandaloneProject(
      tmpDir,
      makeWorkspaceInfo(tmpDir, PackageManager.npm),
      true,
      true,
      report,
    );

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vitest'], VITEST_VERSION);
    expect(pkg).toHaveProperty(['overrides', 'vitest'], VITEST_VERSION);
    const nuxtTest = fs.readFileSync(path.join(tmpDir, 'nuxt.spec.ts'), 'utf8');
    expect(nuxtTest).toContain("from 'vitest'");
    expect(nuxtTest).toContain("from 'vitest/config'");
    expect(fs.readFileSync(path.join(tmpDir, 'unit.spec.ts'), 'utf8')).toContain("from 'vitest'");
    expect(report.preservedUpstreamVitestImportFileCount).toBe(2);
  });

  it('does not add a coverage provider the project never declared', () => {
    // A project that uses vitest WITHOUT a coverage provider must not have one
    // injected by the migration — the user installs it only if they need it.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', vitest: '^4.0.0' },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(fixtureObject(pkg, 'devDependencies')['@vitest/coverage-v8']).toBeUndefined();
    expect(fixtureObject(pkg, 'devDependencies')['@vitest/coverage-istanbul']).toBeUndefined();
  });

  it('drops a vite-plus-scoped provider pin while keeping non-provider siblings', () => {
    // Inside a `vite-plus` subtree only the provider pin is dropped; an
    // unrelated sibling (`lodash`) keeps the `vite-plus` parent alive.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
        overrides: {
          'vite-plus': { '@vitest/browser-playwright': '4.0.0', lodash: '4.17.0' },
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json')) as {
      overrides?: Record<string, Record<string, string>>;
    };
    const overrides = pkg.overrides ?? {};
    expect(overrides).toHaveProperty('vite-plus');
    expect(overrides['vite-plus']).not.toHaveProperty('@vitest/browser-playwright');
    expect(overrides['vite-plus'].lodash).toBe('4.17.0');
  });

  it('drops a top-level global provider pin', () => {
    // A TOP-LEVEL provider pin is a global override that reaches vite-plus's
    // bundled copy, so it must be dropped (regression guard).
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
        overrides: {
          '@vitest/browser-playwright': '4.0.0',
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json')) as {
      overrides?: JsonObject;
    };
    const overrides = pkg.overrides ?? {};
    expect(overrides).not.toHaveProperty('@vitest/browser-playwright');
  });

  it('drops a long-form top-level provider self-pin but keeps unrelated children', () => {
    // A long-form provider override pins the provider's own version via the `.`
    // self-key; that pin is dropped (it reaches vite-plus's bundled copy) while
    // unrelated scoped children (`bar`) are preserved.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
        overrides: {
          '@vitest/browser-playwright': { '.': '4.0.0', bar: '1.0.0' },
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json')) as {
      overrides?: Record<string, Record<string, string>>;
    };
    const overrides = pkg.overrides ?? {};
    expect(overrides).toHaveProperty('@vitest/browser-playwright');
    const provider = overrides['@vitest/browser-playwright'];
    // The provider's own version pin (`.`) is dropped; the `.` self-key must
    // be asserted via `in` (Jest's `toHaveProperty('.')` treats `.` as a path
    // separator and would not match the literal key).
    expect('.' in provider).toBe(false);
    expect(provider.bar).toBe('1.0.0');
  });

  it('preserves a provider pin nested under an outer non-vite-plus ancestor', () => {
    // `{ a: { vite-plus: { provider } } }` forces the provider only for the
    // vite-plus instance that sits UNDER `a` — NOT the project's own (root)
    // vite-plus direct dep. It is the npm/bun nested equivalent of the flat pnpm
    // `a>vite-plus>provider` chain, so (like that chain) it must be PRESERVED.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
        overrides: {
          a: { 'vite-plus': { '@vitest/browser-playwright': '4.0.0' } },
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json')) as {
      overrides?: Record<string, Record<string, Record<string, string>>>;
    };
    const overrides = pkg.overrides ?? {};
    expect(overrides).toHaveProperty('a');
    expect(overrides.a['vite-plus']['@vitest/browser-playwright']).toBe('4.0.0');
  });

  it('drops a root vite-plus provider pin nested one level deep and prunes the parent', () => {
    // `{ vite-plus: { provider } }` forces the provider as a direct dep of the
    // root vite-plus, so it IS dropped; the emptied `vite-plus` parent is pruned.
    // Contrast the outer-ancestor case above — only a single-segment `vite-plus`
    // chain reaches the protected edge.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
        overrides: {
          'vite-plus': { '@vitest/browser-playwright': { '.': '4.0.0' } },
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json')) as {
      overrides?: JsonObject;
    };
    const overrides = pkg.overrides ?? {};
    expect(overrides).not.toHaveProperty('vite-plus');
  });

  it('preserves a deep provider override under unrelated parents', () => {
    // No `vite-plus` parent anywhere on the path: the provider pin is the
    // user's scoped override (`a > b > provider`) and must survive fully.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
        overrides: {
          a: { b: { '@vitest/browser-playwright': '4.0.0' } },
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json')) as {
      overrides?: Record<string, Record<string, Record<string, string>>>;
    };
    const overrides = pkg.overrides ?? {};
    expect(overrides).toHaveProperty('a');
    expect(overrides.a).toHaveProperty('b');
    expect(overrides.a.b['@vitest/browser-playwright']).toBe('4.0.0');
  });

  it('does not over-delete a non-provider override scoped under vite-plus', () => {
    // A non-provider pin (`lodash`) under `vite-plus` is a legitimate user
    // override; descending into the `vite-plus` subtree must leave it untouched.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
        overrides: {
          'vite-plus': { lodash: '4.17.0' },
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json')) as {
      overrides?: Record<string, Record<string, string>>;
    };
    const overrides = pkg.overrides ?? {};
    expect(overrides).toHaveProperty('vite-plus');
    expect(overrides['vite-plus'].lodash).toBe('4.17.0');
  });

  it('leaves a user-authored pre-existing empty override object untouched', () => {
    // We only prune parents WE empty by dropping provider pins. A parent the
    // user authored as already-empty must be preserved as-is even when an
    // unrelated top-level provider key is dropped in the same pass.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
        overrides: {
          'some-pkg': {},
          '@vitest/browser-playwright': '4.0.0',
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json')) as {
      overrides?: JsonObject;
    };
    const overrides = pkg.overrides ?? {};
    expect(overrides).not.toHaveProperty('@vitest/browser-playwright');
    expect(overrides).toHaveProperty('some-pkg');
    expect(overrides['some-pkg']).toEqual({});
  });

  it.each(['standalone', 'workspace'])(
    'preserves nested Bun overrides during a fresh %s migration and the following upgrade',
    (layout) => {
      const workspace = makeWorkspaceInfo(tmpDir, PackageManager.bun, '1.4.5');
      workspace.isMonorepo = layout === 'workspace';
      const packageJsonPath = writePkgAt(tmpDir, {
        name: 'app',
        workspaces: workspace.isMonorepo ? ['packages/*'] : undefined,
        devDependencies: { vite: '^7.0.0' },
        overrides: { vite: { postcss: '8.5.32' }, vitest: { '@vitest/runner': '4.0.0' } },
      });

      if (workspace.isMonorepo) {
        rewriteMonorepo(workspace, true, true);
      } else {
        rewriteStandaloneProject(tmpDir, workspace, true, true);
      }

      const expected = {
        vite: {
          '.': workspace.isMonorepo ? 'catalog:' : VITE_PLUS_OVERRIDE_PACKAGES.vite,
          postcss: '8.5.32',
        },
        vitest: { '@vitest/runner': '4.0.0' },
      };
      expect(readJson(packageJsonPath).overrides).toEqual(expected);
      checkBootstrapPass(workspace, false);
      expect(readJson(packageJsonPath).overrides).toEqual(expected);
    },
  );

  it('drops stale @vitest/browser* overrides from pnpm-workspace.yaml', () => {
    // The migration moves provider packages out of project manifests and adds
    // them as direct vite-plus deps. A pre-existing workspace override pinning
    // an old provider version would then force vite-plus's own provider dep to
    // an incompatible version against the bundled vitest.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - packages/*',
        'overrides:',
        "  '@vitest/browser-playwright': 4.0.0",
        "  '@vitest/browser-webdriverio': 4.0.0",
        "  '@vitest/browser-playwright@4': 4.0.0",
        "  'vite-plus>@vitest/browser-playwright': 4.0.0",
        "  'some-app>@vitest/browser-playwright': 4.0.0",
        '  some-other-pkg: 1.0.0',
        "  'unrelated>some-other-pkg': 1.0.0",
        '',
      ].join('\n'),
    );

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    // Playwright is opt-in: vite-plus keeps it in the user's deps pinned to the
    // bundled vitest version, but a stale override pinning an old version (as a
    // TARGET — bare/versioned/global pin, or a `vite-plus`-parented selector)
    // would win over that direct dep and misalign the provider against bundled
    // vitest — so the stale override is dropped (the dep stays installed, the pin
    // does not).
    expect(yaml.overrides).not.toHaveProperty('@vitest/browser-playwright');
    expect(yaml.overrides).not.toHaveProperty('@vitest/browser-playwright@4');
    expect(yaml.overrides).not.toHaveProperty('vite-plus>@vitest/browser-playwright');
    // A provider-as-TARGET selector scoped under a SPECIFIC non-vite-plus parent
    // only constrains that parent's subtree, so it is PRESERVED.
    expect(yaml).toHaveProperty(['overrides', 'some-app>@vitest/browser-playwright'], '4.0.0');
    // Community provider overrides remain user-owned.
    expect(yaml).toHaveProperty(['overrides', '@vitest/browser-webdriverio'], '4.0.0');
    expect(yaml).toHaveProperty(['overrides', 'some-other-pkg'], '1.0.0');
    expect(yaml).toHaveProperty(['overrides', 'unrelated>some-other-pkg'], '1.0.0');
  });

  it('removes ADJACENT `dependency>vite` override selectors from pnpm-workspace.yaml', () => {
    // A selector like `vite-plugin-svgr>vite` force-installs upstream vite under
    // that dependency; the migration strips it so vite-plus's own `vite` override
    // binds it to vite-plus-core instead. Two ADJACENT `...>vite` selectors must
    // BOTH be removed — deleting one must not let the next shift into the iterated
    // slot and survive (delete-while-iterating regression).
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - packages/*',
        'overrides:',
        "  '@vitejs/plugin-react>vite': 'npm:vite@7.0.12'",
        "  'vite-plugin-svgr>vite': 'npm:vite@7.0.12'",
        '  some-other-pkg: 1.0.0',
        '',
      ].join('\n'),
    );

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    // BOTH adjacent `...>vite` selectors must be gone. The second one survived
    // before the fix because the first's deletion shifted it into the slot the
    // `for...of` had already advanced past.
    expect(yaml.overrides).not.toHaveProperty('@vitejs/plugin-react>vite');
    expect(yaml.overrides).not.toHaveProperty('vite-plugin-svgr>vite');
    // The managed `vite` override stays and unrelated selectors survive.
    expect(yaml.overrides).toHaveProperty(PNPM_VITE_OVERRIDE_KEY);
    expect(yaml).toHaveProperty(['overrides', 'some-other-pkg'], '1.0.0');
  });

  it('adds a direct vitest dep when a vite config enables browser mode', () => {
    // A package whose vite config imports a browser provider but has no direct
    // vitest dep — `@vitest/browser` needs `vitest` resolvable from the package
    // root, so the migration must pin it. Mirrors the vibe-dashboard regression.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { playwright: '^1.58.0' } }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      [
        "import { playwright } from 'vite-plus/test/browser-playwright';",
        "import { defineConfig } from 'vite-plus';",
        'export default defineConfig({',
        '  test: { browser: { enabled: true, provider: playwright() } },',
        '});',
        '',
      ].join('\n'),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    const devDeps = fixtureObject(pkg.devDependencies);
    expect(devDeps.vitest).toBe('catalog:');
    expect(devDeps['vite-plus']).toBe('catalog:');
  });

  it('detects browser mode from a test file when the config has no hint', () => {
    // Browser config can live in a workspace-referenced config under any name;
    // the source scan also catches `@vitest/browser*` imports in test files.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
    fs.mkdirSync(path.join(tmpDir, 'src', '__tests__'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'src', '__tests__', 'app.test.ts'),
      "import { page } from '@vitest/browser/context';\n",
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const devDeps = fixtureObject(readJson(path.join(tmpDir, 'package.json')).devDependencies);
    expect(devDeps.vitest).toBe('catalog:');
  });

  // Published browser surfaces whose specifier carries NO `vite-plus/test/browser`
  // substring must still be detected as browser mode, so migration pins the
  // direct `vitest` the optimizer needs resolvable from the package root under
  // pnpm strict / Yarn PnP. Two families:
  //   - the bare browser shims `vite-plus/test/{client,context,locators,matchers,
  //     utils}` (build.ts createBareBrowserShims; the rewriter flattens four of
  //     them, `context` is the published bare export), and
  //   - the generated plugin shims `vite-plus/test/plugins/browser*` (build.ts
  //     PLUGIN_SHIM_ENTRIES) sitting under a `/plugins/` segment, and
  //   - the published internal shim `vite-plus/test/internal/browser`
  //     (re-exports `vitest/internal/browser`).
  // Each is a browser surface yet a package importing only one of them with no
  // `@vitest/browser*` dep must get a direct `vitest` (and must NOT gain an
  // injected `@vitest/browser`).
  for (const subpath of [
    'client',
    'context',
    'locators',
    'matchers',
    'utils',
    'plugins/browser',
    'plugins/browser-context',
    'plugins/browser-playwright',
    'internal/browser',
  ] as const) {
    it(`detects browser mode from the published \`vite-plus/test/${subpath}\` shim`, () => {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
      );
      fs.mkdirSync(path.join(tmpDir, 'src', '__tests__'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'src', '__tests__', 'app.test.ts'),
        `import { thing } from 'vite-plus/test/${subpath}';\n`,
      );
      rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

      const devDeps = fixtureObject(readJson(path.join(tmpDir, 'package.json')).devDependencies);
      // Browser mode pins a direct `vitest`…
      expect(devDeps.vitest).toBe('catalog:');
      // …but must NOT inject any browser/provider dep the source never asked for.
      expect(devDeps).not.toHaveProperty('@vitest/browser');
    });
  }

  it.each([
    '@vitest/browser-webdriverio',
    'vite-plus/test/browser-webdriverio',
    'vite-plus/test/browser/providers/webdriverio',
    'vite-plus/test/plugins/browser-webdriverio',
    'vitest/browser-webdriverio',
    'vitest/browser/providers/webdriverio',
    'vitest/plugins/browser-webdriverio',
  ])('restores %s without selecting a community provider version', (specifier) => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      "import { webdriverio } from '" + specifier + "';\nexport default {};\n",
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.devDependencies).not.toHaveProperty('@vitest/browser-webdriverio');
    expect(pkg.devDependencies).not.toHaveProperty('webdriverio');
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
      "from '@vitest/browser-webdriverio'",
    );
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace.catalog).not.toHaveProperty('@vitest/browser-webdriverio');
  });

  it('injects the playwright provider + peer from a source-only vitest config', () => {
    // Opt-in provider: vite-plus no longer bundles `@vitest/browser-playwright`
    // at runtime (its `playwright` peer is non-optional). A project that imports
    // it in source with NO declared dep must have the provider injected into its
    // own deps (pinned to the bundled vitest version) plus the `playwright`
    // framework peer. (Playwright has no edgedriver/geckodriver postinstall, so
    // — unlike webdriverio — it does not touch allowBuilds.)
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vitest.config.ts'),
      [
        "import { playwright } from '@vitest/browser-playwright';",
        "import { defineConfig } from 'vite-plus';",
        'export default defineConfig({',
        '  test: { browser: { enabled: true, provider: playwright() } },',
        '});',
        '',
      ].join('\n'),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const devDeps = fixtureObject(readJson(path.join(tmpDir, 'package.json')).devDependencies);
    expect(devDeps).toHaveProperty('@vitest/browser-playwright', 'catalog:');
    expect(devDeps.playwright).toBe('*');
    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(yaml).toHaveProperty(['catalog', '@vitest/browser-playwright'], VITEST_VERSION);
  });

  it.each([
    ['playwright', 'browser-playwright'],
    ['playwright', 'browser/providers/playwright'],
    ['playwright', 'plugins/browser-playwright'],
  ] as const)(
    'injects the %s provider before rewriting the legacy vitest/%s import',
    (provider, subpath) => {
      const legacySpecifier = `vitest/${subpath}`;
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'test',
          devDependencies: {
            vite: '^7.0.0',
            vitest: 'npm:@voidzero-dev/vite-plus-test@0.1.24',
          },
        }),
      );
      fs.writeFileSync(
        path.join(tmpDir, 'vite.config.ts'),
        [
          `import { ${provider} } from '${legacySpecifier}';`,
          "import { defineConfig } from 'vite-plus';",
          'export default defineConfig({',
          `  test: { browser: { enabled: true, provider: ${provider}() } },`,
          '});',
          '',
        ].join('\n'),
      );

      rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

      const devDeps = fixtureObject(readJson(path.join(tmpDir, 'package.json')).devDependencies);
      expect(devDeps[`@vitest/browser-${provider}`]).toBe('catalog:');
      expect(devDeps[provider]).toBe('*');
      expect(devDeps.vitest).toBe('catalog:');
      const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
      expect(workspace).toHaveProperty(['catalog', `@vitest/browser-${provider}`], VITEST_VERSION);
      expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
        `from 'vite-plus/test/${subpath}'`,
      );
    },
  );

  it('injects the provider before rewriting a legacy provider import at a monorepo root', () => {
    // Regression for vue-core: the root manifest is rewritten before imports,
    // so the legacy vite-plus-test alias path must be recognized during the
    // initial source scan.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        devDependencies: {
          playwright: '^1.56.1',
          vite: 'catalog:',
          vitest: 'npm:@voidzero-dev/vite-plus-test@0.1.24',
        },
      }),
    );
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      [
        "import { playwright } from 'vitest/browser-playwright';",
        "import { defineConfig } from 'vite-plus';",
        'export default defineConfig({',
        '  test: { browser: { enabled: true, provider: playwright() } },',
        '});',
        '',
      ].join('\n'),
    );

    rewriteMonorepo(
      {
        ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
        isMonorepo: true,
        workspacePatterns: ['packages/*'],
      },
      true,
      true,
    );

    const devDeps = fixtureObject(readJson(path.join(tmpDir, 'package.json')).devDependencies);
    expect(devDeps['@vitest/browser-playwright']).toBe('catalog:');
    expect(devDeps.playwright).toBe('^1.56.1');
    expect(devDeps.vitest).toBe('catalog:');
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace).toHaveProperty(['catalog', '@vitest/browser-playwright'], VITEST_VERSION);
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
      "from 'vite-plus/test/browser-playwright'",
    );
  });

  it('injects the playwright provider on a re-run from the migrated provider-subpath import', () => {
    // Re-running migration on an ALREADY-migrated project: the import rewriter
    // maps `@vitest/browser-playwright/provider` to
    // `vite-plus/test/browser/providers/playwright`, so an already-migrated
    // source can contain that subpath form. The playwright source scan must
    // recognize it, or the re-run would skip injecting the (no-longer-bundled)
    // provider and the import would break under pnpm strict / Yarn PnP.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vitest.config.ts'),
      [
        "import { playwright } from 'vite-plus/test/browser/providers/playwright';",
        "import { defineConfig } from 'vite-plus';",
        'export default defineConfig({',
        '  test: { browser: { enabled: true, provider: playwright() } },',
        '});',
        '',
      ].join('\n'),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const devDeps = fixtureObject(readJson(path.join(tmpDir, 'package.json')).devDependencies);
    expect(devDeps).toHaveProperty('@vitest/browser-playwright', 'catalog:');
    expect(devDeps.playwright).toBe('*');
    const workspace = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(workspace).toHaveProperty(['catalog', '@vitest/browser-playwright'], VITEST_VERSION);
  });

  it('keeps a peer-only catalog webdriverio provider resolvable (no dangling catalog reference)', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
        peerDependencies: { '@vitest/browser-webdriverio': 'catalog:' },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - packages/*',
        'catalog:',
        "  '@vitest/browser-webdriverio': 4.0.0",
        '',
      ].join('\n'),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    const devDeps = fixtureObject(pkg.devDependencies);
    expect(devDeps).not.toHaveProperty('@vitest/browser-webdriverio');
    expect(devDeps).not.toHaveProperty('webdriverio');
    expect(fixtureObject(pkg.peerDependencies)['@vitest/browser-webdriverio']).toBe('catalog:');
    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(yaml).toHaveProperty(['catalog', '@vitest/browser-webdriverio'], '4.0.0');
    expect(yaml).toHaveProperty(['catalog', 'vitest'], VITEST_VERSION);
    expect(yaml).toHaveProperty(['allowBuilds', 'edgedriver'], true);
    expect(yaml).toHaveProperty(['allowBuilds', 'geckodriver'], true);
  });

  it('preserves community WebDriverIO dependency versions and overrides', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', '@vitest/browser-webdriverio': '^4.0.0' },
        overrides: { '@vitest/browser-webdriverio': '4.0.0', 'some-other-pkg': '1.0.0' },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    const overrides = fixtureObject(pkg.overrides);
    expect(overrides['@vitest/browser-webdriverio']).toBe('4.0.0');
    expect(overrides['some-other-pkg']).toBe('1.0.0');
    const devDeps = fixtureObject(pkg.devDependencies);
    expect(devDeps['@vitest/browser-webdriverio']).toBe('^4.0.0');
    expect(devDeps).not.toHaveProperty('webdriverio');
  });

  it('drops a stale npm @vitest/browser-playwright override that would conflict with the kept provider', () => {
    // Playwright is opt-in and KEPT as a direct
    // dep (not stripped), so a stale `overrides` pin to a different version would
    // EOVERRIDE-conflict with the migrated bundled provider version. The
    // migration must prune it before normalizing the provider dep.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', '@vitest/browser-playwright': '^4.0.0' },
        overrides: { '@vitest/browser-playwright': '4.0.0', 'some-other-pkg': '1.0.0' },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    const overrides = fixtureObject(pkg.overrides);
    expect(overrides).not.toHaveProperty('@vitest/browser-playwright');
    expect(overrides['some-other-pkg']).toBe('1.0.0');
    const devDeps = fixtureObject(pkg.devDependencies);
    expect(devDeps['@vitest/browser-playwright']).toBe(VITEST_VERSION);
    expect(devDeps.playwright).toBe('*');
  });

  it('drops a stale @vitest/browser-playwright override pinned with a COMPARATOR range', () => {
    // A `name@range` override key may use a semver comparator (`@>=4`, `@>4`,
    // `@<5`). The `>` MUST NOT be mistaken for a pnpm `parent>child` selector
    // (pnpm's own delimiter rule excludes a `>` preceded by `@`), or the key's
    // target is parsed incorrectly and the stale pin survives, forcing the
    // provider off the migrated bundled-version dep. A comparator-range key for an
    // unrelated package must still be preserved.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', '@vitest/browser-playwright': '^4.0.0' },
        overrides: {
          '@vitest/browser-playwright@>=4': '4.0.0',
          'some-other-pkg@>=1': '1.0.0',
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    const overrides = fixtureObject(pkg.overrides);
    expect(overrides).not.toHaveProperty('@vitest/browser-playwright@>=4');
    // Unrelated comparator-range override preserved.
    expect(overrides['some-other-pkg@>=1']).toBe('1.0.0');
    const devDeps = fixtureObject(pkg.devDependencies);
    expect(devDeps['@vitest/browser-playwright']).toBe(VITEST_VERSION);
    expect(devDeps.playwright).toBe('*');
  });

  it('drops a stale yarn @vitest/browser-playwright resolution that would force the wrong provider version', () => {
    // Same hazard as npm, via yarn `resolutions`: a leftover pin would force the
    // stale provider over the migrated, bundled-vitest-aligned dep.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', '@vitest/browser-playwright': '^4.0.0' },
        resolutions: { '@vitest/browser-playwright': '4.0.0', 'some-other-pkg': '1.0.0' },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.yarn), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    const resolutions = fixtureObject(pkg.resolutions);
    expect(resolutions).not.toHaveProperty('@vitest/browser-playwright');
    expect(resolutions['some-other-pkg']).toBe('1.0.0');
    const devDeps = fixtureObject(pkg.devDependencies);
    expect(devDeps['@vitest/browser-playwright']).toBe('catalog:');
    expect(devDeps.playwright).toBe('*');
    // #2005: the catalog: ref is backed by a .yarnrc.yml catalog entry (not dangling).
    const yarnrc = readYamlObject(path.join(tmpDir, '.yarnrc.yml')) as {
      catalog?: Record<string, string>;
    };
    expect(yarnrc.catalog?.['@vitest/browser-playwright']).toBe(VITEST_VERSION);
  });

  it('drops only global/glob/vite-plus-parent yarn SELECTOR-shaped @vitest/browser-playwright resolutions', () => {
    // Yarn resolutions commonly use selector shapes (glob `**/pkg`, nested
    // `parent/pkg`). A pin is pruned only when it would reach vite-plus's OWN
    // direct provider dep — i.e. a versioned global pin, a NAME glob that matches
    // vite-plus (`**`, `vite-*`), or a parent that is literally `vite-plus`. A
    // selector scoped under a SPECIFIC non-vite-plus parent — including a
    // wildcard RANGE on that parent (`parent@*`, `parent@workspace:*`) or a name
    // glob that does NOT match vite-plus (`react-*`) — only constrains that
    // parent's subtree and is preserved (over-reaching would silently change
    // that parent's resolved transitive provider).
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', '@vitest/browser-playwright': '^4.0.0' },
        resolutions: {
          '**/@vitest/browser-playwright': '4.0.0',
          'vite-*/@vitest/browser-playwright': '4.0.0',
          'vite-plus/@vitest/browser-playwright': '4.0.0',
          '**/vite-plus/@vitest/browser-playwright': '4.0.0',
          'some-parent/@vitest/browser-playwright': '4.0.0',
          'react-*/@vitest/browser-playwright': '4.0.0',
          'parent@*/@vitest/browser-playwright': '4.0.0',
          'parent@workspace:*/@vitest/browser-playwright': '4.0.0',
          'some-parent/**/@vitest/browser-playwright': '4.0.0',
          'some-parent/vite-*/@vitest/browser-playwright': '4.0.0',
          '@vitest/browser-playwright@4': '4.0.0',
          '**/some-other-pkg': '1.0.0',
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.yarn), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    const resolutions = fixtureObject(pkg.resolutions);
    // Glob parent matches all parents (incl. vite-plus) — dropped.
    expect(resolutions).not.toHaveProperty('**/@vitest/browser-playwright');
    // Name glob that matches vite-plus — dropped.
    expect(resolutions).not.toHaveProperty('vite-*/@vitest/browser-playwright');
    // Parent is literally vite-plus — dropped.
    expect(resolutions).not.toHaveProperty('vite-plus/@vitest/browser-playwright');
    // `**`-padded vite-plus reaches the root vite-plus edge — dropped.
    expect(resolutions).not.toHaveProperty('**/vite-plus/@vitest/browser-playwright');
    // Versioned global pin — dropped.
    expect(resolutions).not.toHaveProperty('@vitest/browser-playwright@4');
    // Scoped under a SPECIFIC non-vite-plus parent — PRESERVED (does not affect
    // vite-plus's own provider dep).
    expect(resolutions['some-parent/@vitest/browser-playwright']).toBe('4.0.0');
    // A name glob that does NOT match vite-plus — PRESERVED.
    expect(resolutions['react-*/@vitest/browser-playwright']).toBe('4.0.0');
    // A wildcard RANGE on a specific parent is not a glob parent — PRESERVED.
    expect(resolutions['parent@*/@vitest/browser-playwright']).toBe('4.0.0');
    expect(resolutions['parent@workspace:*/@vitest/browser-playwright']).toBe('4.0.0');
    // A nested glob gated by a SPECIFIC non-vite-plus ancestor only constrains
    // that ancestor's subtree, NOT the root vite-plus edge — PRESERVED.
    expect(resolutions['some-parent/**/@vitest/browser-playwright']).toBe('4.0.0');
    expect(resolutions['some-parent/vite-*/@vitest/browser-playwright']).toBe('4.0.0');
    // Unrelated selector resolutions survive.
    expect(resolutions['**/some-other-pkg']).toBe('1.0.0');
    const devDeps = fixtureObject(pkg.devDependencies);
    expect(devDeps['@vitest/browser-playwright']).toBe('catalog:');
    expect(devDeps.playwright).toBe('*');
  });

  it('preserves yarn from/target resolutions that do NOT target the provider (yarn-grammar faithful)', () => {
    // A yarn `from/target` resolution key forces the TRAILING descriptor, not
    // the parent. Verified against @yarnpkg/parsers parseResolution:
    //   `@vitest/browser-playwright@4/some-transitive-dep`
    //       -> from=@vitest/browser-playwright@4, descriptor=some-transitive-dep
    //   `@vitest/browser-playwright@npm:@other/fork@1.2.3`
    //       -> from=@vitest/browser-playwright@npm:@other, descriptor=fork@1.2.3
    // Neither targets the provider, so neither may be pruned — dropping them
    // would silently delete an unrelated user resolution. (Yarn rejects keys
    // whose range embeds a `/`, e.g. `pkg@patch:…/…` or git/URL ranges, so those
    // can never appear as valid keys.) Only keys whose TARGET is the provider
    // are dropped — see the SELECTOR-shaped test above.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', '@vitest/browser-playwright': '^4.0.0' },
        resolutions: {
          '@vitest/browser-playwright@4/some-transitive-dep': '1.0.0',
          '@vitest/browser-playwright@npm:@other/fork@1.2.3': '2.0.0',
          '@vitest/browser-playwright': '4.0.0',
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.yarn), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    const resolutions = fixtureObject(pkg.resolutions);
    // Parent-through-provider key targets some-transitive-dep — preserved.
    expect(resolutions['@vitest/browser-playwright@4/some-transitive-dep']).toBe('1.0.0');
    // npm-alias key targets `fork` (the aliased descriptor), not the provider — preserved.
    expect(resolutions['@vitest/browser-playwright@npm:@other/fork@1.2.3']).toBe('2.0.0');
    // The bare key DOES target the provider — pruned so it can't force the
    // stale provider over the migrated bundled-version dep.
    expect(resolutions).not.toHaveProperty('@vitest/browser-playwright');
    const devDeps = fixtureObject(pkg.devDependencies);
    expect(devDeps['@vitest/browser-playwright']).toBe('catalog:');
    expect(devDeps.playwright).toBe('*');
  });

  it('does not add vitest for a package without browser mode', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite';\nexport default defineConfig({});\n",
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const devDeps = fixtureObject(readJson(path.join(tmpDir, 'package.json')).devDependencies);
    expect(devDeps).not.toHaveProperty('vitest');
  });

  it('detects browser mode from a declared provider dep with no source imports', () => {
    // Config-only browser mode: `vite.config.ts` enables the browser runner by
    // provider name (resolved by vitest at runtime) and the user lists
    // `@vitest/browser-playwright` in devDependencies — but no source or config
    // file imports `@vitest/browser*`. The source-scan signal is therefore
    // false; the dep declaration is what tells us the package drives browser
    // mode. After migration, `vitest` must still be pinned as a direct dep so
    // the browser optimizer can resolve it under pnpm strict / Yarn PnP.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { '@vitest/browser-playwright': '^4.1.7' },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      [
        "import { defineConfig } from 'vite';",
        "export default defineConfig({ test: { browser: { provider: 'playwright' } } });",
        '',
      ].join('\n'),
    );

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const devDeps = fixtureObject(readJson(path.join(tmpDir, 'package.json')).devDependencies);
    expect(devDeps.vitest).toBe('catalog:');
    expect(devDeps['vite-plus']).toBe('catalog:');
    // Playwright is opt-in: vite-plus keeps the provider in the user's deps,
    // catalog-ized alongside vitest under the catalog-managed toolchain. #2005
    expect(devDeps['@vitest/browser-playwright']).toBe('catalog:');
    // Provider's runtime peer dep is preserved.
    expect(devDeps.playwright).toBe('*');
  });

  it('preserves named pnpm overrides when moving root overrides to pnpm-workspace.yaml', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'pnpm-monorepo',
        workspaces: ['packages/*'],
        devDependencies: { vite: 'catalog:vite7' },
        pnpm: {
          overrides: {
            vite: 'catalog:vite7',
            react: '^18.0.0',
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      ['packages:', '  - packages/*', 'catalogs:', '  vite7:', '    vite: ^7.0.0', ''].join('\n'),
    );

    rewriteMonorepo(makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(yaml).toHaveProperty(['overrides', PNPM_VITE_OVERRIDE_KEY], 'catalog:vite7');
    expect(fixtureObject(yaml, 'overrides').vite).toBeUndefined();
    // Common case (no @vitest/* dep, no vitest source): `vitest` is not managed,
    // so no `vitest` override is injected.
    expect(fixtureObject(yaml, 'overrides')[PNPM_VITEST_OVERRIDE_KEY]).toBeUndefined();
    expect(fixtureObject(yaml, 'overrides').vitest).toBeUndefined();
    expect(yaml).toHaveProperty(['overrides', 'react'], '^18.0.0');
    expect(yaml).toHaveProperty(
      ['catalogs', 'vite7', 'vite'],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );

    const pkg = readJson(path.join(tmpDir, 'package.json')) as {
      pnpm?: unknown;
    };
    expect(pkg.pnpm).toBeUndefined();
  });

  it('preserves default pnpm catalog overrides over stale workspace named overrides', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'pnpm-monorepo',
        workspaces: ['packages/*'],
        devDependencies: { vite: 'catalog:' },
        pnpm: {
          overrides: {
            vite: 'catalog:',
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - packages/*',
        'overrides:',
        '  vite: catalog:vite7',
        'catalogs:',
        '  vite7:',
        '    vite: ^7.0.0',
        '',
      ].join('\n'),
    );

    rewriteMonorepo(makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(yaml).toHaveProperty(['overrides', PNPM_VITE_OVERRIDE_KEY], 'catalog:');
    expect(fixtureObject(yaml, 'overrides').vite).toBeUndefined();
    // Common case (no @vitest/* dep, no vitest source): `vitest` is not managed,
    // so no `vitest` override is added.
    expect(fixtureObject(yaml, 'overrides')[PNPM_VITEST_OVERRIDE_KEY]).toBeUndefined();
    expect(fixtureObject(yaml, 'overrides').vitest).toBeUndefined();
  });

  it('does not resolve peer dependency catalog specs to migrated aliases', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        peerDependencies: {
          vite: 'catalog:vite7',
          vitest: 'catalog:',
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        '  vitest: npm:@voidzero-dev/vite-plus-test@latest',
        'catalogs:',
        '  vite7:',
        '    vite: npm:@voidzero-dev/vite-plus-core@latest',
        '',
      ].join('\n'),
    );

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['peerDependencies', 'vite'], '*');
    // Never expose the deleted wrapper alias as a public peer range.
    expect(pkg).toHaveProperty(['peerDependencies', 'vitest'], '*');
  });

  it('adds vitest only to the monorepo package that uses browser mode', () => {
    // Root has no browser config; only `apps/dashboard` does. The browser-mode
    // scan must stop at the nested package.json boundary so the root package
    // does not inherit the sub-package's signal.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: {} }),
    );
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
    const appDir = path.join(tmpDir, 'apps', 'dashboard');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: '@vibe/dashboard', devDependencies: { playwright: '^1.58.0' } }),
    );
    fs.writeFileSync(
      path.join(appDir, 'vite.config.ts'),
      [
        "import { playwright } from 'vite-plus/test/browser-playwright';",
        "import { defineConfig } from 'vite-plus';",
        'export default defineConfig({ test: { browser: { provider: playwright() } } });',
        '',
      ].join('\n'),
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.packages = [{ name: '@vibe/dashboard', path: 'apps/dashboard' }];
    rewriteMonorepo(workspaceInfo, true);

    const rootDeps = fixtureObject(
      readJson(path.join(tmpDir, 'package.json')).devDependencies ?? {},
    );
    expect(rootDeps).not.toHaveProperty('vitest');

    const appDeps = fixtureObject(readJson(path.join(appDir, 'package.json')).devDependencies);
    expect(appDeps.vitest).toBe('catalog:');
  });

  it('opts vite-plus workspaces out of yarn nmHoistingLimits so the bundled vitest dedupes', () => {
    // Yarn `node-modules` + `nmHoistingLimits: workspaces` would give every
    // workspace that gets `vite-plus` (which depends on the bundled `vitest`) its
    // own physical `vitest`/`@vitest/runner` copy, splitting `vp test`'s runner
    // across two instances -> `TypeError: ...reading 'config'`. The migration must
    // set `installConfig.hoistingLimits: none` on each vite-plus-receiving
    // workspace so its vitest hoists to the single shared root copy, WITHOUT
    // touching the root `.yarnrc.yml` isolation (which unrelated workspaces such as
    // a React Native `example` may rely on).
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        workspaces: ['packages/*'],
        devDependencies: {},
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.yarnrc.yml'),
      'nodeLinker: node-modules\nnmHoistingLimits: workspaces\n',
    );
    // A workspace WITH vitest -> gets vite-plus -> must be opted out.
    const libDir = path.join(tmpDir, 'packages', 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'package.json'),
      JSON.stringify({ name: '@scope/lib', devDependencies: { vitest: '^4.0.0' } }),
    );
    // A workspace WITHOUT any vite-plus signal -> must stay untouched.
    const isoDir = path.join(tmpDir, 'packages', 'iso');
    fs.mkdirSync(isoDir, { recursive: true });
    fs.writeFileSync(
      path.join(isoDir, 'package.json'),
      JSON.stringify({ name: '@scope/iso', dependencies: { 'left-pad': '^1.0.0' } }),
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.yarn);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.packages = [
      { name: '@scope/lib', path: 'packages/lib' },
      { name: '@scope/iso', path: 'packages/iso' },
    ];
    const report = createMigrationReport();
    rewriteMonorepo(workspaceInfo, true, false, report);

    const libPkg = readJson(path.join(libDir, 'package.json')) as {
      devDependencies?: Record<string, string>;
      installConfig?: { hoistingLimits?: string };
    };
    expect(libPkg.devDependencies).toHaveProperty('vite-plus');
    expect(libPkg.installConfig?.hoistingLimits).toBe('none');

    // No vite-plus added -> no installConfig opt-out.
    const isoPkg = readJson(path.join(isoDir, 'package.json')) as {
      devDependencies?: Record<string, string>;
      installConfig?: unknown;
    };
    expect(isoPkg.devDependencies ?? {}).not.toHaveProperty('vite-plus');
    expect(isoPkg.installConfig).toBeUndefined();

    // The root .yarnrc.yml isolation is preserved (not silently removed) and the
    // root package.json is not given a redundant per-workspace opt-out.
    expect(readYamlObject(path.join(tmpDir, '.yarnrc.yml')).nmHoistingLimits).toBe('workspaces');
    expect(
      (readJson(path.join(tmpDir, 'package.json')) as { installConfig?: unknown }).installConfig,
    ).toBeUndefined();

    // Auto-fix is silent: a deduped workspace needs no manual-step warning.
    expect(report.warnings.some((w) => w.includes('isolates dependency hoisting'))).toBe(false);
  });

  it('opts out a yarn workspace that declares vite-plus in `dependencies` (not devDependencies)', () => {
    // The migration now PRESERVES a pre-existing `vite-plus` under `dependencies`
    // instead of duplicating it into `devDependencies`. The hoisting opt-out must
    // therefore key off vite-plus in EITHER group — a workspace declaring it under
    // `dependencies` still receives the bundled `vitest` family and needs the same
    // `installConfig.hoistingLimits: none` dedupe to avoid the split-runner crash.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        workspaces: ['packages/*'],
        devDependencies: {},
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.yarnrc.yml'),
      'nodeLinker: node-modules\nnmHoistingLimits: workspaces\n',
    );
    // A workspace that declares vite-plus directly in `dependencies` (not devDeps).
    const libDir = path.join(tmpDir, 'packages', 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'package.json'),
      JSON.stringify({ name: '@scope/lib', dependencies: { 'vite-plus': '^0.1.0' } }),
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.yarn);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.packages = [{ name: '@scope/lib', path: 'packages/lib' }];
    rewriteMonorepo(workspaceInfo, true, false);

    const libPkg = readJson(path.join(libDir, 'package.json')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      installConfig?: { hoistingLimits?: string };
    };
    // vite-plus stays in `dependencies` and is not duplicated into devDependencies.
    expect(libPkg.dependencies).toHaveProperty('vite-plus');
    expect(libPkg.devDependencies ?? {}).not.toHaveProperty('vite-plus');
    // The hoisting opt-out still runs because vite-plus lives in `dependencies`.
    expect(libPkg.installConfig?.hoistingLimits).toBe('none');
  });

  it('leaves yarn workspaces alone when nmHoistingLimits does not isolate them', () => {
    // Default hoisting (no nmHoistingLimits) already dedupes vitest to root, so the
    // migration must NOT add a spurious installConfig opt-out.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        workspaces: ['packages/*'],
        devDependencies: {},
      }),
    );
    fs.writeFileSync(path.join(tmpDir, '.yarnrc.yml'), 'nodeLinker: node-modules\n');
    const libDir = path.join(tmpDir, 'packages', 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'package.json'),
      JSON.stringify({ name: '@scope/lib', devDependencies: { vitest: '^4.0.0' } }),
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.yarn);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.packages = [{ name: '@scope/lib', path: 'packages/lib' }];
    const report = createMigrationReport();
    rewriteMonorepo(workspaceInfo, true, false, report);

    const libPkg = readJson(path.join(libDir, 'package.json')) as {
      devDependencies?: Record<string, string>;
      installConfig?: unknown;
    };
    expect(libPkg.devDependencies).toHaveProperty('vite-plus');
    expect(libPkg.installConfig).toBeUndefined();
    expect(report.warnings.some((w) => w.includes('isolates dependency hoisting'))).toBe(false);
  });

  it('does not auto-fix yarn `dependencies` hoisting (the opt-out cannot dedupe it)', () => {
    // The stricter `nmHoistingLimits: dependencies` keeps a dep BELOW each
    // dependent package even when the workspace opts out to `none` (verified with
    // Yarn 4.17: two workspaces sharing a dep still produced two physical copies),
    // so writing the opt-out would be false remediation — a package.json that looks
    // fixed but keeps the crash layout. The migration must leave installConfig
    // untouched for this mode.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        workspaces: ['packages/*'],
        devDependencies: {},
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.yarnrc.yml'),
      'nodeLinker: node-modules\nnmHoistingLimits: dependencies\n',
    );
    const libDir = path.join(tmpDir, 'packages', 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'package.json'),
      JSON.stringify({ name: '@scope/lib', devDependencies: { vitest: '^4.0.0' } }),
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.yarn);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.packages = [{ name: '@scope/lib', path: 'packages/lib' }];
    const report = createMigrationReport();
    rewriteMonorepo(workspaceInfo, true, false, report);

    const libPkg = readJson(path.join(libDir, 'package.json')) as {
      devDependencies?: Record<string, string>;
      installConfig?: unknown;
    };
    expect(libPkg.devDependencies).toHaveProperty('vite-plus');
    expect(libPkg.installConfig).toBeUndefined();
    // Not silently broken: warn that vp test can crash for this isolated workspace.
    expect(report.warnings.some((w) => w.includes('isolates dependency hoisting'))).toBe(true);
  });

  it('preserves an explicit workspace installConfig.hoistingLimits instead of clobbering it', () => {
    // A workspace that deliberately set its OWN hoisting limit (e.g. to isolate its
    // whole tree for Metro) and also uses Vite+ must keep that explicit invariant —
    // `installConfig.hoistingLimits` governs the ENTIRE workspace tree, not just the
    // vitest family. The opt-out only relaxes the INHERITED root limit (unset field).
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        workspaces: ['packages/*'],
        devDependencies: {},
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.yarnrc.yml'),
      'nodeLinker: node-modules\nnmHoistingLimits: workspaces\n',
    );
    const libDir = path.join(tmpDir, 'packages', 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'package.json'),
      JSON.stringify({
        name: '@scope/lib',
        devDependencies: { vitest: '^4.0.0' },
        installConfig: { hoistingLimits: 'workspaces' },
      }),
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.yarn);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.packages = [{ name: '@scope/lib', path: 'packages/lib' }];
    const report = createMigrationReport();
    rewriteMonorepo(workspaceInfo, true, false, report);

    const libPkg = readJson(path.join(libDir, 'package.json')) as {
      devDependencies?: Record<string, string>;
      installConfig?: { hoistingLimits?: string };
    };
    expect(libPkg.devDependencies).toHaveProperty('vite-plus');
    // Explicit value preserved, NOT overwritten to 'none'.
    expect(libPkg.installConfig?.hoistingLimits).toBe('workspaces');
    // The preserved isolation still splits vp test, so it must be flagged.
    expect(report.warnings.some((w) => w.includes('isolates dependency hoisting'))).toBe(true);
  });

  it('warns on workspace-level hoisting isolation even when the root nmHoistingLimits is unset', () => {
    // A workspace can isolate its OWN tree via `installConfig.hoistingLimits`
    // regardless of the root limit. With the root unset, that workspace still keeps
    // its own vitest copy, so the migration must preserve the explicit value AND
    // warn — the per-workspace check cannot be gated on the root limit.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        workspaces: ['packages/*'],
        devDependencies: {},
      }),
    );
    fs.writeFileSync(path.join(tmpDir, '.yarnrc.yml'), 'nodeLinker: node-modules\n');
    const libDir = path.join(tmpDir, 'packages', 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'package.json'),
      JSON.stringify({
        name: '@scope/lib',
        devDependencies: { vitest: '^4.0.0' },
        installConfig: { hoistingLimits: 'workspaces' },
      }),
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.yarn);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.packages = [{ name: '@scope/lib', path: 'packages/lib' }];
    const report = createMigrationReport();
    rewriteMonorepo(workspaceInfo, true, false, report);

    const libPkg = readJson(path.join(libDir, 'package.json')) as {
      devDependencies?: Record<string, string>;
      installConfig?: { hoistingLimits?: string };
    };
    expect(libPkg.devDependencies).toHaveProperty('vite-plus');
    expect(libPkg.installConfig?.hoistingLimits).toBe('workspaces');
    expect(report.warnings.some((w) => w.includes('isolates dependency hoisting'))).toBe(true);
  });

  it('warns on workspace-level hoisting isolation even when the root nmHoistingLimits is none', () => {
    // Root explicitly `none` (default deduping) but the workspace pins its own
    // `dependencies` isolation -> it still keeps its own vitest copy -> the
    // migration must preserve the explicit value AND warn.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        workspaces: ['packages/*'],
        devDependencies: {},
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.yarnrc.yml'),
      'nodeLinker: node-modules\nnmHoistingLimits: none\n',
    );
    const libDir = path.join(tmpDir, 'packages', 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'package.json'),
      JSON.stringify({
        name: '@scope/lib',
        devDependencies: { vitest: '^4.0.0' },
        installConfig: { hoistingLimits: 'dependencies' },
      }),
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.yarn);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.packages = [{ name: '@scope/lib', path: 'packages/lib' }];
    const report = createMigrationReport();
    rewriteMonorepo(workspaceInfo, true, false, report);

    const libPkg = readJson(path.join(libDir, 'package.json')) as {
      devDependencies?: Record<string, string>;
      installConfig?: { hoistingLimits?: string };
    };
    expect(libPkg.devDependencies).toHaveProperty('vite-plus');
    expect(libPkg.installConfig?.hoistingLimits).toBe('dependencies');
    expect(report.warnings.some((w) => w.includes('isolates dependency hoisting'))).toBe(true);
  });

  it('auto-fixes a direct rewriteMonorepoProject call by deriving the root .yarnrc.yml limit', () => {
    // Callers other than rewriteMonorepo (e.g. `vp create` integrating a package
    // into an existing monorepo) call rewriteMonorepoProject directly with no
    // workspace context and no root-limit argument. The root
    // `nmHoistingLimits: workspaces` must still be discovered by walking up from
    // the package directory, so the workspace is deduped — not silently left split.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.yarnrc.yml'),
      'nodeLinker: node-modules\nnmHoistingLimits: workspaces\n',
    );
    const libDir = path.join(tmpDir, 'packages', 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'package.json'),
      JSON.stringify({ name: '@scope/lib', devDependencies: { vitest: '^4.0.0' } }),
    );

    // Direct call: no workspaceContext, no root-limit arg.
    rewriteMonorepoProject(libDir, PackageManager.yarn, PROJECT_REWRITE_OPTIONS);

    const libPkg = readJson(path.join(libDir, 'package.json')) as {
      devDependencies?: Record<string, string>;
      installConfig?: { hoistingLimits?: string };
    };
    expect(libPkg.devDependencies).toHaveProperty('vite-plus');
    expect(libPkg.installConfig?.hoistingLimits).toBe('none');
  });

  it('finds the real monorepo root limit even when the workspace has its own .yarnrc.yml', () => {
    // `vp create` (and install) can write a package-local `.yarnrc.yml` under a
    // workspace before it is rewritten. The hoisting lookup must NOT treat that
    // child rc as the project root — it must find the actual workspace root (the
    // package.json with `workspaces`) and read ITS nmHoistingLimits, so the
    // workspace is still deduped rather than silently left split.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.yarnrc.yml'),
      'nodeLinker: node-modules\nnmHoistingLimits: workspaces\n',
    );
    const libDir = path.join(tmpDir, 'packages', 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'package.json'),
      JSON.stringify({ name: '@scope/lib', devDependencies: { vitest: '^4.0.0' } }),
    );
    // A package-local `.yarnrc.yml` (no nmHoistingLimits) must NOT shadow the root.
    fs.writeFileSync(path.join(libDir, '.yarnrc.yml'), 'nodeLinker: node-modules\n');

    // Direct call (no workspaceContext): the lookup must walk past the child rc to
    // the workspace root.
    rewriteMonorepoProject(libDir, PackageManager.yarn, PROJECT_REWRITE_OPTIONS);

    const libPkg = readJson(path.join(libDir, 'package.json')) as {
      devDependencies?: Record<string, string>;
      installConfig?: { hoistingLimits?: string };
    };
    expect(libPkg.devDependencies).toHaveProperty('vite-plus');
    expect(libPkg.installConfig?.hoistingLimits).toBe('none');
  });

  it('honours nmHoistingLimits set in an ANCESTOR .yarnrc.yml above the monorepo root', () => {
    // Yarn merges `.yarnrc.yml` across the project root AND its ancestor directories
    // (verified with Yarn 4.17: a key set only in an ancestor rc is in effect). So a
    // monorepo root whose own `.yarnrc.yml` omits `nmHoistingLimits` can still inherit
    // `workspaces` isolation from a parent rc. The lookup must resolve the effective
    // limit across the chain, not read only the root dir's rc, or the workspace is
    // silently left split.
    const ancestorDir = tmpDir;
    const rootDir = path.join(ancestorDir, 'monorepo');
    fs.mkdirSync(rootDir, { recursive: true });
    // Ancestor rc (ABOVE the monorepo root) sets the isolating limit.
    fs.writeFileSync(
      path.join(ancestorDir, '.yarnrc.yml'),
      'nodeLinker: node-modules\nnmHoistingLimits: workspaces\n',
    );
    // The monorepo root is the package.json with `workspaces`; its own rc omits the key.
    fs.writeFileSync(
      path.join(rootDir, 'package.json'),
      JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
    );
    fs.writeFileSync(path.join(rootDir, '.yarnrc.yml'), 'nodeLinker: node-modules\n');
    const libDir = path.join(rootDir, 'packages', 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'package.json'),
      JSON.stringify({ name: '@scope/lib', devDependencies: { vitest: '^4.0.0' } }),
    );

    // Direct call (no workspaceContext): the lookup must walk past the root rc to the
    // ancestor rc to find the effective `workspaces` limit.
    rewriteMonorepoProject(libDir, PackageManager.yarn, PROJECT_REWRITE_OPTIONS);

    const libPkg = readJson(path.join(libDir, 'package.json')) as {
      devDependencies?: Record<string, string>;
      installConfig?: { hoistingLimits?: string };
    };
    expect(libPkg.devDependencies).toHaveProperty('vite-plus');
    expect(libPkg.installConfig?.hoistingLimits).toBe('none');
  });

  it('lets a monorepo-root .yarnrc.yml override an ancestor nmHoistingLimits (closer wins)', () => {
    // Yarn's config merge gives the closest `.yarnrc.yml` precedence: a root rc that
    // sets `nmHoistingLimits: none` neutralizes an ancestor's `workspaces`, so the
    // layout already dedupes and the migration must NOT add a spurious opt-out.
    const ancestorDir = tmpDir;
    const rootDir = path.join(ancestorDir, 'monorepo');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(
      path.join(ancestorDir, '.yarnrc.yml'),
      'nodeLinker: node-modules\nnmHoistingLimits: workspaces\n',
    );
    fs.writeFileSync(
      path.join(rootDir, 'package.json'),
      JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
    );
    // Root rc explicitly opts back into full hoisting — overrides the ancestor.
    fs.writeFileSync(
      path.join(rootDir, '.yarnrc.yml'),
      'nodeLinker: node-modules\nnmHoistingLimits: none\n',
    );
    const libDir = path.join(rootDir, 'packages', 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'package.json'),
      JSON.stringify({ name: '@scope/lib', devDependencies: { vitest: '^4.0.0' } }),
    );

    rewriteMonorepoProject(libDir, PackageManager.yarn, PROJECT_REWRITE_OPTIONS);

    const libPkg = readJson(path.join(libDir, 'package.json')) as {
      devDependencies?: Record<string, string>;
      installConfig?: { hoistingLimits?: string };
    };
    expect(libPkg.devDependencies).toHaveProperty('vite-plus');
    // Closer rc wins (none) -> no isolation -> no opt-out added.
    expect(libPkg.installConfig?.hoistingLimits).toBeUndefined();
  });

  it('skips the hoisting opt-out for a PnP Yarn project (nmHoistingLimits is inert without node-modules)', () => {
    // Yarn DEFAULTS to Plug'n'Play; `nmHoistingLimits` only splits physical copies
    // under the `node-modules` linker. With `nodeLinker` unset the effective linker is
    // `pnp`, resolution is virtual, and there is no dual-`@vitest/runner` — so writing
    // `installConfig.hoistingLimits: none` would be a spurious mutation. Skip it.
    const savedLinker = process.env.YARN_NODE_LINKER;
    delete process.env.YARN_NODE_LINKER;
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
      );
      // nmHoistingLimits set, but nodeLinker unset -> effective linker is pnp.
      fs.writeFileSync(path.join(tmpDir, '.yarnrc.yml'), 'nmHoistingLimits: workspaces\n');
      const libDir = path.join(tmpDir, 'packages', 'lib');
      fs.mkdirSync(libDir, { recursive: true });
      fs.writeFileSync(
        path.join(libDir, 'package.json'),
        JSON.stringify({ name: '@scope/lib', devDependencies: { vitest: '^4.0.0' } }),
      );

      rewriteMonorepoProject(libDir, PackageManager.yarn, PROJECT_REWRITE_OPTIONS);

      const libPkg = readJson(path.join(libDir, 'package.json')) as {
        devDependencies?: Record<string, string>;
        installConfig?: unknown;
      };
      expect(libPkg.devDependencies).toHaveProperty('vite-plus');
      expect(libPkg.installConfig).toBeUndefined();
    } finally {
      if (savedLinker === undefined) {
        delete process.env.YARN_NODE_LINKER;
      } else {
        process.env.YARN_NODE_LINKER = savedLinker;
      }
    }
  });

  it('honours YARN_NM_HOISTING_LIMITS=workspaces from the environment (highest precedence)', () => {
    // Yarn lets `YARN_<KEY>` env vars override `.yarnrc.yml` (verified with Yarn 4.17).
    // A repo whose rc omits `nmHoistingLimits` but runs under
    // `YARN_NM_HOISTING_LIMITS=workspaces` is still isolated, so the workspace must be
    // auto-fixed.
    const savedLimit = process.env.YARN_NM_HOISTING_LIMITS;
    process.env.YARN_NM_HOISTING_LIMITS = 'workspaces';
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
      );
      // node-modules linker, but no rc nmHoistingLimits — the env supplies it.
      fs.writeFileSync(path.join(tmpDir, '.yarnrc.yml'), 'nodeLinker: node-modules\n');
      const libDir = path.join(tmpDir, 'packages', 'lib');
      fs.mkdirSync(libDir, { recursive: true });
      fs.writeFileSync(
        path.join(libDir, 'package.json'),
        JSON.stringify({ name: '@scope/lib', devDependencies: { vitest: '^4.0.0' } }),
      );

      rewriteMonorepoProject(libDir, PackageManager.yarn, PROJECT_REWRITE_OPTIONS);

      const libPkg = readJson(path.join(libDir, 'package.json')) as {
        installConfig?: { hoistingLimits?: string };
      };
      expect(libPkg.installConfig?.hoistingLimits).toBe('none');
    } finally {
      if (savedLimit === undefined) {
        delete process.env.YARN_NM_HOISTING_LIMITS;
      } else {
        process.env.YARN_NM_HOISTING_LIMITS = savedLimit;
      }
    }
  });

  it('lets YARN_NM_HOISTING_LIMITS=none override an in-tree workspaces limit (env wins)', () => {
    // Env precedence cuts both ways: an env override to `none` makes an in-tree
    // `workspaces` value non-effective, so the layout already dedupes and the
    // migration must NOT add a spurious opt-out.
    const savedLimit = process.env.YARN_NM_HOISTING_LIMITS;
    process.env.YARN_NM_HOISTING_LIMITS = 'none';
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
      );
      fs.writeFileSync(
        path.join(tmpDir, '.yarnrc.yml'),
        'nodeLinker: node-modules\nnmHoistingLimits: workspaces\n',
      );
      const libDir = path.join(tmpDir, 'packages', 'lib');
      fs.mkdirSync(libDir, { recursive: true });
      fs.writeFileSync(
        path.join(libDir, 'package.json'),
        JSON.stringify({ name: '@scope/lib', devDependencies: { vitest: '^4.0.0' } }),
      );

      rewriteMonorepoProject(libDir, PackageManager.yarn, PROJECT_REWRITE_OPTIONS);

      const libPkg = readJson(path.join(libDir, 'package.json')) as {
        installConfig?: unknown;
      };
      expect(libPkg.installConfig).toBeUndefined();
    } finally {
      if (savedLimit === undefined) {
        delete process.env.YARN_NM_HOISTING_LIMITS;
      } else {
        process.env.YARN_NM_HOISTING_LIMITS = savedLimit;
      }
    }
  });

  it('honours nodeLinker from the home ~/.yarnrc.yml for a repo OUTSIDE $HOME (devcontainer layout)', () => {
    // Yarn reads the home `.yarnrc.yml` even when the project is not under $HOME
    // (verified with Yarn 4.17). Devcontainers/Codespaces mount the repo under
    // /workspaces while $HOME is /home/<user>, so the node-modules linker can come
    // from the home rc while the project rc carries `nmHoistingLimits: workspaces`.
    // The gate must still fire — resolving `nodeLinker` from the home rc — or the
    // split is silently left behind.
    const homeDir = path.join(tmpDir, 'home');
    const projectRoot = path.join(tmpDir, 'workspaces', 'repo');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(projectRoot, { recursive: true });
    // nodeLinker lives ONLY in the home rc; the project is a sibling of $HOME.
    fs.writeFileSync(path.join(homeDir, '.yarnrc.yml'), 'nodeLinker: node-modules\n');
    fs.writeFileSync(
      path.join(projectRoot, 'package.json'),
      JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
    );
    fs.writeFileSync(path.join(projectRoot, '.yarnrc.yml'), 'nmHoistingLimits: workspaces\n');
    const libDir = path.join(projectRoot, 'packages', 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'package.json'),
      JSON.stringify({ name: '@scope/lib', devDependencies: { vitest: '^4.0.0' } }),
    );

    // Redirect the home dir to our temp home. `os.homedir()` reads `HOME` on POSIX and
    // `USERPROFILE` on Windows, so set both; the describe-level afterEach restores them.
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    rewriteMonorepoProject(libDir, PackageManager.yarn, PROJECT_REWRITE_OPTIONS);

    const libPkg = readJson(path.join(libDir, 'package.json')) as {
      devDependencies?: Record<string, string>;
      installConfig?: { hoistingLimits?: string };
    };
    expect(libPkg.devDependencies).toHaveProperty('vite-plus');
    // node-modules (home rc) + workspaces (project rc) -> the split is real -> opt-out.
    expect(libPkg.installConfig?.hoistingLimits).toBe('none');
  });

  it('does not write an edgedriver/geckodriver default-deny in pnpm-workspace.yaml when webdriverio is unused (pnpm v10)', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    // edgedriver/geckodriver only reach the tree via the opt-in webdriverio provider (an
    // OPTIONAL peer of both vite-plus and vitest, so pnpm never auto-installs it). A
    // non-webdriverio project never installs them, so there is nothing to manage and
    // vite-plus writes no allowBuilds block at all.
    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml')) as {
      allowBuilds?: Record<string, boolean>;
    };
    expect(yaml.allowBuilds).toBeUndefined();
  });

  it('allows edgedriver/geckodriver builds when webdriverio is in devDependencies (pnpm v10)', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', webdriverio: '^9.0.0' },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(yaml).toHaveProperty(['allowBuilds', 'edgedriver'], true);
    expect(yaml).toHaveProperty(['allowBuilds', 'geckodriver'], true);
  });

  it('allows edgedriver/geckodriver builds when only @vitest/browser-webdriverio is declared (pnpm v10)', () => {
    // The migrator keeps `@vitest/browser-webdriverio` (opt-in provider) and
    // ensures `webdriverio: '*'` as its runtime peer, so the post-migration
    // deps will need the driver postinstalls even though the pre-migration
    // package.json never lists `webdriverio` directly.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: {
          vite: '^7.0.0',
          vitest: '^4.0.0',
          '@vitest/browser-webdriverio': '^4.0.0',
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(yaml).toHaveProperty(['allowBuilds', 'edgedriver'], true);
    expect(yaml).toHaveProperty(['allowBuilds', 'geckodriver'], true);
  });

  it('allows edgedriver/geckodriver builds when @vitest/browser-webdriverio is declared only in peerDependencies (pnpm v10)', () => {
    // Same rationale as the devDependencies case: the migrator keeps the
    // opt-in `@vitest/browser-webdriverio` provider and ensures `webdriverio: '*'`,
    // so the post-migration deps still need the driver postinstalls. The
    // allow-signal scan must therefore also look at peerDependencies.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: {
          vite: '^7.0.0',
          vitest: '^4.0.0',
        },
        peerDependencies: {
          '@vitest/browser-webdriverio': '^4.0.0',
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(yaml).toHaveProperty(['allowBuilds', 'edgedriver'], true);
    expect(yaml).toHaveProperty(['allowBuilds', 'geckodriver'], true);
  });

  it('preserves explicit allowBuilds entries and adds nothing else on second run (idempotent)', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      ['allowBuilds:', '  edgedriver: true', ''].join('\n'),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const firstPass = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    // explicit user choice survives; with no webdriverio the missing geckodriver entry is
    // left absent (vite-plus no longer writes a default deny).
    expect(firstPass).toHaveProperty(['allowBuilds', 'edgedriver'], true);
    expect(firstPass.allowBuilds).not.toHaveProperty('geckodriver');

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);
    const secondPass = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(secondPass.allowBuilds).toEqual(firstPass.allowBuilds);
  });

  it('flips a stale edgedriver/geckodriver denial to true when webdriverio is added on a re-migration (pnpm v10)', () => {
    // A prior WebdriverIO-less migration wrote `allowBuilds.<driver>: false`. The user
    // then adds webdriverio and re-runs migration: the drivers are now needed, so the
    // stale `false` MUST be overwritten with `true` — otherwise pnpm keeps the driver
    // postinstall blocked and `vp test` browser mode breaks.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', webdriverio: '^9.0.0' },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      ['allowBuilds:', '  edgedriver: false', '  geckodriver: false', ''].join('\n'),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(yaml).toHaveProperty(['allowBuilds', 'edgedriver'], true);
    expect(yaml).toHaveProperty(['allowBuilds', 'geckodriver'], true);
  });

  it('leaves a user-authored driver denial untouched on a re-migration (pnpm v10, no webdriverio)', () => {
    // The user directly depends on `edgedriver` and has denied its build
    // (`allowBuilds.edgedriver: false`, e.g. their own Selenium setup, no webdriverio).
    // vite-plus does not manage these postinstalls when webdriverio is unused, so it must
    // leave the user's denial — and the unrelated geckodriver entry — exactly as-is
    // rather than deleting a trust decision it never made.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', edgedriver: '^6.0.0' },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      ['allowBuilds:', '  edgedriver: false', '  geckodriver: false', ''].join('\n'),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(yaml).toHaveProperty(['allowBuilds', 'edgedriver'], false);
    expect(yaml).toHaveProperty(['allowBuilds', 'geckodriver'], false);
  });

  it('preserves a user-approved (true) direct-driver dep on a re-migration (pnpm-workspace.yaml v10)', () => {
    // The user depends on `edgedriver` directly AND has already approved its build
    // (`allowBuilds.edgedriver: true`, e.g. via `pnpm approve-builds`). Re-running
    // migration (no webdriverio) must PRESERVE that approval untouched — vite-plus does
    // not manage these postinstalls when webdriverio is unused.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', edgedriver: '^6.0.0' },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      ['allowBuilds:', '  edgedriver: true', '  geckodriver: false', ''].join('\n'),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    // user's approval survives; not-owned geckodriver denial stays
    expect(yaml).toHaveProperty(['allowBuilds', 'edgedriver'], true);
    expect(yaml).toHaveProperty(['allowBuilds', 'geckodriver'], false);
  });

  it('leaves an anchored (&/*) driver denial untouched without crashing (pnpm-workspace.yaml v10, no webdriverio)', () => {
    // Valid YAML can express the denial through an anchor/alias. With no webdriverio,
    // vite-plus does not touch allowBuilds, so the anchor (`&deny false`) and its alias
    // (`*deny`) are both preserved intact — there is no delete that could orphan the
    // alias and abort serialization with "Unresolved alias".
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', geckodriver: '^4.0.0' },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      ['allowBuilds:', '  edgedriver: &deny false', '  geckodriver: *deny', ''].join('\n'),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    // both the anchor-owner and the alias resolve to the preserved `false`.
    expect(yaml).toHaveProperty(['allowBuilds', 'edgedriver'], false);
    expect(yaml).toHaveProperty(['allowBuilds', 'geckodriver'], false);
  });

  it('preserves a user-approved (true) direct-driver dep on a re-migration (package.json pnpm sink, v10)', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', geckodriver: '^4.0.0' },
        pnpm: { allowBuilds: { edgedriver: false, geckodriver: true }, overrides: {} },
      }),
    );
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.downloadPackageManager.version = '10.6.1';
    rewriteStandaloneProject(tmpDir, workspaceInfo, true, true);

    const pnpm = fixtureObject(readJson(path.join(tmpDir, 'package.json')).pnpm ?? {});
    // No webdriverio -> vite-plus leaves the whole allowBuilds map untouched: the
    // user-approved geckodriver `true` and the user's edgedriver `false` both survive.
    expect(pnpm).toHaveProperty(['allowBuilds', 'geckodriver'], true);
    expect(pnpm).toHaveProperty(['allowBuilds', 'edgedriver'], false);
  });

  it('flips a stale package.json pnpm.allowBuilds denial to true when webdriverio is added (pnpm v10)', () => {
    // Same re-migration flip, but for the package.json `pnpm` sink (used when the
    // pnpm config lives in package.json and there is no pnpm-workspace.yaml).
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', webdriverio: '^9.0.0' },
        pnpm: { allowBuilds: { edgedriver: false, geckodriver: false }, overrides: {} },
      }),
    );
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.downloadPackageManager.version = '10.6.1';
    rewriteStandaloneProject(tmpDir, workspaceInfo, true, true);

    const pnpm = fixtureObject(readJson(path.join(tmpDir, 'package.json')).pnpm ?? {});
    expect(pnpm).toHaveProperty(['allowBuilds', 'edgedriver'], true);
    expect(pnpm).toHaveProperty(['allowBuilds', 'geckodriver'], true);
  });

  it('does not write a pnpm.allowBuilds default-deny in package.json when webdriverio is unused (pnpm v10)', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0' },
        pnpm: { overrides: {} },
      }),
    );
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.downloadPackageManager.version = '10.6.1';
    rewriteStandaloneProject(tmpDir, workspaceInfo, true, true);

    // No webdriverio -> nothing to manage -> no allowBuilds key added to the pnpm sink
    // (the webdriverio-present case still writes `true` here — see the flip test below).
    const pnpm = fixtureObject(readJson(path.join(tmpDir, 'package.json')).pnpm ?? {});
    expect(pnpm.allowBuilds).toBeUndefined();
  });

  it('appends edgedriver/geckodriver to onlyBuiltDependencies on pnpm v9 when webdriverio is used', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', webdriverio: '^9.0.0' },
      }),
    );
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.packageManagerVersion = '9.15.0';
    workspaceInfo.downloadPackageManager.version = '9.15.0';
    rewriteStandaloneProject(tmpDir, workspaceInfo, true, true);

    const pnpm = fixtureObject(readJson(path.join(tmpDir, 'package.json')).pnpm ?? {});
    expect(pnpm.onlyBuiltDependencies).toEqual(
      expect.arrayContaining(['edgedriver', 'geckodriver']),
    );
    // v10-shape key must not appear on v9 setups
    expect(pnpm.allowBuilds).toBeUndefined();
  });

  it('leaves onlyBuiltDependencies untouched on pnpm v9 when webdriverio is unused', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.packageManagerVersion = '9.15.0';
    workspaceInfo.downloadPackageManager.version = '9.15.0';
    rewriteStandaloneProject(tmpDir, workspaceInfo, true, true);

    const pnpm = fixtureObject(readJson(path.join(tmpDir, 'package.json')).pnpm ?? {});
    expect(pnpm.onlyBuiltDependencies).toBeUndefined();
    expect(pnpm.allowBuilds).toBeUndefined();
  });

  it('detects webdriverio in a monorepo sub-package and allows builds at the root', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: {} }),
    );
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
    const appDir = path.join(tmpDir, 'apps', 'e2e');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({
        name: '@vibe/e2e',
        devDependencies: { webdriverio: '^9.0.0' },
      }),
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.packages = [{ name: '@vibe/e2e', path: 'apps/e2e' }];
    rewriteMonorepo(workspaceInfo, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(yaml).toHaveProperty(['allowBuilds', 'edgedriver'], true);
    expect(yaml).toHaveProperty(['allowBuilds', 'geckodriver'], true);
  });

  it('does not deny a driver the user depends on directly when webdriverio is unused (pnpm v10)', () => {
    // Non-webdriverio Selenium setup: the user manages their own edgedriver postinstall
    // approval. The migration writes no deny — neither for the user-owned edgedriver nor
    // for the not-owned geckodriver (never installed without webdriverio) — so no
    // allowBuilds block is written and pnpm keeps the user's own approval/prompt.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', edgedriver: '^6.0.0' },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml')) as {
      allowBuilds?: Record<string, boolean>;
    };
    expect(yaml.allowBuilds).toBeUndefined();
  });

  it('auto-allows a user direct driver dep when webdriverio is present (pnpm v10)', () => {
    // The user depends on edgedriver directly AND uses webdriverio (which also
    // needs the driver built). The webdriverio signal makes builds allowed, so
    // write `allowBuilds.edgedriver = true` rather than leaving the key absent —
    // a driver webdriverio needs built must not be left to a pnpm prompt.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: {
          vite: '^7.0.0',
          webdriverio: '^9.0.0',
          edgedriver: '^6.0.0',
        },
      }),
    );
    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(yaml).toHaveProperty(['allowBuilds', 'edgedriver'], true);
    expect(yaml).toHaveProperty(['allowBuilds', 'geckodriver'], true);
  });

  it('does not deny a driver the user depends on directly when webdriverio is unused (package.json pnpm config)', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'test',
        devDependencies: { vite: '^7.0.0', edgedriver: '^6.0.0' },
        pnpm: { overrides: {} },
      }),
    );
    // pnpm < 10.6.2 keeps the pnpm config in package.json instead of pnpm-workspace.yaml.
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.downloadPackageManager.version = '10.6.1';
    rewriteStandaloneProject(tmpDir, workspaceInfo, true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json')) as {
      pnpm?: { allowBuilds?: Record<string, boolean> };
    };
    expect(pkg.pnpm).toHaveProperty('overrides');
    expect(pkg.pnpm).not.toHaveProperty('allowBuilds');
  });

  it('writes no workspace-yaml allowBuilds for a monorepo with a direct driver dep but no webdriverio (pnpm v10)', () => {
    // A sub-package has its own edgedriver postinstall approval but nothing in the
    // workspace uses webdriverio. The migration writes no deny for either driver, so the
    // sub-package's own edgedriver approval is left to pnpm.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: {} }),
    );
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
    const appDir = path.join(tmpDir, 'apps', 'e2e');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({
        name: '@vibe/e2e',
        devDependencies: { edgedriver: '^6.0.0' },
      }),
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.packages = [{ name: '@vibe/e2e', path: 'apps/e2e' }];
    rewriteMonorepo(workspaceInfo, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml')) as {
      allowBuilds?: Record<string, boolean>;
    };
    expect(yaml.allowBuilds).toBeUndefined();
  });

  it('writes no allowBuilds for a monorepo where the ROOT has a direct driver dep but no webdriverio (pnpm v10)', () => {
    // The workspace root has its own geckodriver postinstall approval but nothing uses
    // webdriverio. The migration writes no deny for either driver; the root's own
    // geckodriver approval is left to pnpm. In non-force mode the root pnpm config is
    // normalized into pnpm-workspace.yaml, so that is the operative allowBuilds sink.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        devDependencies: { geckodriver: '^5.0.0' },
      }),
    );
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
    const appDir = path.join(tmpDir, 'apps', 'e2e');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: '@vibe/e2e', devDependencies: {} }),
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.packages = [{ name: '@vibe/e2e', path: 'apps/e2e' }];
    rewriteMonorepo(workspaceInfo, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml')) as {
      allowBuilds?: Record<string, boolean>;
    };
    expect(yaml.allowBuilds).toBeUndefined();
  });

  it('auto-allows a direct driver dep when another workspace package uses webdriverio (monorepo, pnpm v10)', () => {
    // Mixed workspace: package A depends on edgedriver directly while package B
    // uses webdriverio (which also needs edgedriver/geckodriver built). The
    // allowBuilds sink is workspace-global, so the webdriverio signal must write
    // `true` for BOTH drivers — including the one a package depends on directly.
    // Leaving edgedriver absent would force a pnpm prompt for a build webdriverio needs.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: {} }),
    );
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
    const driverApp = path.join(tmpDir, 'apps', 'selenium');
    fs.mkdirSync(driverApp, { recursive: true });
    fs.writeFileSync(
      path.join(driverApp, 'package.json'),
      JSON.stringify({ name: '@vibe/selenium', devDependencies: { edgedriver: '^6.0.0' } }),
    );
    const wdioApp = path.join(tmpDir, 'apps', 'wdio');
    fs.mkdirSync(wdioApp, { recursive: true });
    fs.writeFileSync(
      path.join(wdioApp, 'package.json'),
      JSON.stringify({ name: '@vibe/wdio', devDependencies: { webdriverio: '^9.0.0' } }),
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.packages = [
      { name: '@vibe/selenium', path: 'apps/selenium' },
      { name: '@vibe/wdio', path: 'apps/wdio' },
    ];
    rewriteMonorepo(workspaceInfo, true);

    const yaml = readYamlObject(path.join(tmpDir, 'pnpm-workspace.yaml'));
    expect(yaml).toHaveProperty(['allowBuilds', 'edgedriver'], true);
    expect(yaml).toHaveProperty(['allowBuilds', 'geckodriver'], true);
  });
});

describe('rewriteMonorepo yarn catalog', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-yarn-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rewrites named catalogs in .yarnrc.yml and keeps nodeLinker', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'yarn-monorepo',
        workspaces: ['packages/*'],
        devDependencies: { vite: 'catalog:vite7' },
        peerDependencies: { vite: 'catalog:vite7', vitest: 'catalog:test' },
        packageManager: 'yarn@4.10.0',
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.yarnrc.yml'),
      [
        'catalogs:',
        '  vite7:',
        '    react: ^18.0.0',
        '    vite: ^7.0.0',
        '  test:',
        '    vitest: ^4.0.0',
        '    oxlint: ^1.0.0',
        '',
      ].join('\n'),
    );

    rewriteMonorepo(makeWorkspaceInfo(tmpDir, PackageManager.yarn), true);

    const yarnrc = readYamlObject(path.join(tmpDir, '.yarnrc.yml'));
    expect(yarnrc.nodeLinker).toBe('node-modules');
    expect(yarnrc).toHaveProperty(
      ['catalogs', 'vite7', 'vite'],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );
    expect(yarnrc).toHaveProperty(['catalogs', 'vite7', 'react'], '^18.0.0');
    // Common case (no @vitest/* dep, no vitest source): `vitest` is not managed,
    // so the pre-existing named-catalog `vitest` entry is REMOVED.
    expect(fixtureObject(yarnrc, 'catalogs', 'test').vitest).toBeUndefined();
    expect(fixtureObject(yarnrc, 'catalogs', 'test').oxlint).toBeUndefined();

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], 'catalog:vite7');
    expect(pkg).toHaveProperty(['peerDependencies', 'vite'], '^7.0.0');
    expect(pkg).toHaveProperty(['peerDependencies', 'vitest'], '^4.0.0');
  });
});

describe('rewriteStandaloneProject bun direct vite (#8406)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-bun-standalone-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('pins the direct `vite` edge to the concrete core alias for a non-catalog bun project', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'bun-standalone',
        devDependencies: { vite: '^7.0.0' },
        packageManager: 'bun@1.3.11',
      }),
    );

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.bun), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    // A standalone bun project never manages a catalog (rewriteBunCatalog runs
    // only on monorepo roots), so the direct `vite` edge bun needs for #8406 must
    // be the concrete core alias rather than a dangling `catalog:` reference.
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], VITE_PLUS_OVERRIDE_PACKAGES.vite);
  });
});

describe('rewriteMonorepo bun catalog', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-bun-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes catalog to top-level when workspaces is an array', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'bun-monorepo',
        workspaces: ['packages/*'],
        devDependencies: { vite: '^7.0.0' },
        packageManager: 'bun@1.3.11',
      }),
    );
    rewriteMonorepo(makeWorkspaceInfo(tmpDir, PackageManager.bun), true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    // catalog should be at top level
    const catalog = fixtureObject(pkg.catalog);
    expect(catalog.vite).toBe('npm:@voidzero-dev/vite-plus-core@latest');
    expect(catalog['vite-plus']).toBe('latest');
    // overrides should reference catalog:
    const overrides = fixtureObject(pkg.overrides);
    expect(overrides.vite).toBe('catalog:');
  });

  it.each([
    [PackageManager.bun, '1.2.20'],
    [PackageManager.npm, '11.0.0'],
  ])(
    're-pins an existing child vite-plus without catalogs when the root lacks Vite+ (%s %s)',
    (packageManager, version) => {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'monorepo',
          private: true,
          workspaces: ['packages/*'],
          devDependencies: { vite: '^7.0.0' },
        }),
      );
      for (const [name, spec] of [
        ['app', '0.1.20'],
        ['linked', 'workspace:*'],
      ]) {
        fs.mkdirSync(path.join(tmpDir, 'packages', name), { recursive: true });
        fs.writeFileSync(
          path.join(tmpDir, 'packages', name, 'package.json'),
          JSON.stringify({ name, devDependencies: { 'vite-plus': spec } }),
        );
      }
      const workspaceInfo = makeWorkspaceInfo(tmpDir, packageManager, version);
      workspaceInfo.packages = ['app', 'linked'].map((name) => ({
        name,
        path: `packages/${name}`,
      }));

      rewriteMonorepo(workspaceInfo, true);

      const vitePlusSpec = (name: string) =>
        fixtureObject(
          readJson(path.join(tmpDir, 'packages', name, 'package.json')),
          'devDependencies',
        )['vite-plus'];
      expect(vitePlusSpec('app')).toBe('latest');
      // A protocol pin is a deliberate user choice and survives.
      expect(vitePlusSpec('linked')).toBe('workspace:*');
    },
  );

  it('keeps concrete specs and writes no top-level catalog on bun < 1.2.21', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'bun-monorepo',
        workspaces: [],
        devDependencies: { vite: '^7.0.0' },
        packageManager: 'bun@1.2.20',
      }),
    );
    rewriteMonorepo(makeWorkspaceInfo(tmpDir, PackageManager.bun, '1.2.20'), true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.catalog).toBeUndefined();
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], VITE_PLUS_OVERRIDE_PACKAGES.vite);
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'latest');
    expect(pkg).toHaveProperty(['overrides', 'vite'], VITE_PLUS_OVERRIDE_PACKAGES.vite);
  });

  it('writes catalog to workspaces.catalog when workspaces is an object with existing catalog', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'bun-monorepo',
        workspaces: {
          packages: ['packages/*'],
          catalog: { react: '^19.0.0' },
        },
        devDependencies: { vite: '^7.0.0' },
        packageManager: 'bun@1.3.11',
      }),
    );
    rewriteMonorepo(makeWorkspaceInfo(tmpDir, PackageManager.bun), true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    // No top-level catalog
    expect(pkg.catalog).toBeUndefined();
    // workspaces.catalog should have merged entries
    const workspaces = fixtureObject(pkg.workspaces);
    expect(workspaces).toHaveProperty(['catalog', 'react'], '^19.0.0');
    expect(workspaces).toHaveProperty(
      ['catalog', 'vite'],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );
    expect(workspaces).toHaveProperty(['catalog', 'vite-plus'], 'latest');
    // workspaces.packages should be preserved
    expect(workspaces.packages).toEqual(['packages/*']);
  });

  it('cleans stale top-level bun catalog when workspaces.catalog is preferred', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'bun-monorepo',
        workspaces: {
          packages: ['packages/*'],
          catalog: { vite: '^7.0.0' },
        },
        catalog: {
          vite: '^6.0.0',
          vitest: '^3.0.0',
          tsdown: '^0.1.0',
          react: '^19.0.0',
        },
        devDependencies: { vite: '^7.0.0' },
        packageManager: 'bun@1.3.11',
      }),
    );

    rewriteMonorepo(makeWorkspaceInfo(tmpDir, PackageManager.bun), true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(
      ['workspaces', 'catalog', 'vite'],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );
    expect(pkg).toHaveProperty(['workspaces', 'catalog', 'vite-plus'], 'latest');
    expect(pkg).toHaveProperty(['catalog', 'vite'], 'npm:@voidzero-dev/vite-plus-core@latest');
    // Common case (no @vitest/* dep, no vitest source): `vitest` is not managed,
    // so the pre-existing catalog `vitest` entry is REMOVED.
    expect(fixtureObject(pkg, 'catalog').vitest).toBeUndefined();
    expect(fixtureObject(pkg, 'catalog').tsdown).toBeUndefined();
    expect(pkg).toHaveProperty(['catalog', 'react'], '^19.0.0');
    expect(fixtureObject(pkg, 'catalog')['vite-plus']).toBeUndefined();
  });

  it('writes catalog to top-level when workspaces is an object without catalog', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'bun-monorepo',
        workspaces: {
          packages: ['packages/*'],
        },
        devDependencies: { vite: '^7.0.0' },
        packageManager: 'bun@1.3.11',
      }),
    );
    rewriteMonorepo(makeWorkspaceInfo(tmpDir, PackageManager.bun), true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    // catalog should be at top level since workspaces.catalog didn't exist
    const catalog = fixtureObject(pkg.catalog);
    expect(catalog.vite).toBe('npm:@voidzero-dev/vite-plus-core@latest');
    expect(catalog['vite-plus']).toBe('latest');
    // workspaces object should be preserved
    const workspaces = fixtureObject(pkg.workspaces);
    expect(workspaces.packages).toEqual(['packages/*']);
  });

  it('rewrites top-level named catalogs and preserves named overrides', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'bun-monorepo',
        workspaces: ['packages/*'],
        catalogs: {
          build: { vite: '^7.0.0', react: '^19.0.0', tsdown: '^0.1.0' },
          test: { vitest: '^4.0.0' },
        },
        overrides: { vite: 'catalog:build' },
        devDependencies: { vite: 'catalog:build' },
        peerDependencies: { vite: 'catalog:build', vitest: 'catalog:test' },
        packageManager: 'bun@1.3.11',
      }),
    );

    rewriteMonorepo(makeWorkspaceInfo(tmpDir, PackageManager.bun), true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    // Like pnpm, the managed `build` catalog takes the Vite+ entries, so no
    // default catalog is created beside it.
    expect(pkg.catalog).toBeUndefined();
    expect(pkg).toHaveProperty(
      ['catalogs', 'build', 'vite'],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );
    expect(pkg).toHaveProperty(['catalogs', 'build', 'vite-plus'], 'latest');
    expect(pkg).toHaveProperty(['catalogs', 'build', 'react'], '^19.0.0');
    expect(fixtureObject(pkg, 'catalogs', 'build').tsdown).toBeUndefined();
    // Common case (no @vitest/* dep, no vitest source): `vitest` is not managed,
    // so the pre-existing named-catalog `vitest` entry is REMOVED and no
    // `overrides.vitest` is injected.
    expect(fixtureObject(pkg, 'catalogs', 'test').vitest).toBeUndefined();
    expect(pkg).toHaveProperty(['overrides', 'vite'], 'catalog:build');
    expect(fixtureObject(pkg, 'overrides').vitest).toBeUndefined();
    expect(pkg).toHaveProperty(['devDependencies', 'vite'], 'catalog:build');
    expect(pkg).toHaveProperty(['devDependencies', 'vite-plus'], 'catalog:build');
    expect(pkg).toHaveProperty(['peerDependencies', 'vite'], '^7.0.0');
    expect(pkg).toHaveProperty(['peerDependencies', 'vitest'], '^4.0.0');
  });

  it('rewrites workspaces named catalogs and adds Vite+ entries to the managed one', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'bun-monorepo',
        workspaces: {
          packages: ['packages/*'],
          catalogs: {
            build: { vite: '^7.0.0', oxlint: '^1.0.0' },
            test: { vitest: '^4.0.0', vite: '^7.0.0' },
          },
        },
        devDependencies: { vite: '^7.0.0' },
        packageManager: 'bun@1.3.11',
      }),
    );

    rewriteMonorepo(makeWorkspaceInfo(tmpDir, PackageManager.bun), true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.catalog).toBeUndefined();
    expect(fixtureObject(pkg, 'workspaces').catalog).toBeUndefined();
    expect(pkg).toHaveProperty(
      ['workspaces', 'catalogs', 'build', 'vite'],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );
    expect(pkg).toHaveProperty(['workspaces', 'catalogs', 'build', 'vite-plus'], 'latest');
    expect(fixtureObject(pkg, 'workspaces', 'catalogs', 'build').oxlint).toBeUndefined();
    // Common case (no @vitest/* dep, no vitest source): `vitest` is not managed,
    // so the pre-existing named-catalog `vitest` entry is REMOVED.
    expect(fixtureObject(pkg, 'workspaces', 'catalogs', 'test').vitest).toBeUndefined();
    expect(pkg).toHaveProperty(
      ['workspaces', 'catalogs', 'test', 'vite'],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );
    expect(pkg).toHaveProperty(['overrides', 'vite'], 'catalog:build');
  });

  it('keeps an existing top-level default catalog when workspaces named catalogs exist', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'bun-monorepo',
        workspaces: {
          packages: ['packages/*'],
          catalogs: {
            build: { vite: '^7.0.0' },
          },
        },
        catalog: { react: '^19.0.0' },
        devDependencies: { vite: '^7.0.0' },
        packageManager: 'bun@1.3.11',
      }),
    );

    rewriteMonorepo(makeWorkspaceInfo(tmpDir, PackageManager.bun), true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.catalog).toEqual({ react: '^19.0.0' });
    expect(fixtureObject(pkg, 'workspaces').catalog).toBeUndefined();
    expect(pkg).toHaveProperty(
      ['workspaces', 'catalogs', 'build', 'vite'],
      'npm:@voidzero-dev/vite-plus-core@latest',
    );
    expect(pkg).toHaveProperty(['workspaces', 'catalogs', 'build', 'vite-plus'], 'latest');
  });
});

describe('framework shim', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('detectFramework', () => {
    it('returns [vue] when vue is in devDependencies', () => {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ devDependencies: { vue: '^3.0.0' } }),
      );
      expect(detectFramework(tmpDir)).toEqual(['vue']);
    });

    it('returns [astro] when astro is in devDependencies', () => {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ devDependencies: { astro: '^4.0.0' } }),
      );
      expect(detectFramework(tmpDir)).toEqual(['astro']);
    });

    it('returns [vue, astro] when both are present', () => {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ devDependencies: { vue: '^3.0.0', astro: '^4.0.0' } }),
      );
      expect(detectFramework(tmpDir)).toEqual(['vue', 'astro']);
    });

    it('returns [] when no framework dependency is present', () => {
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ devDependencies: { vite: '^7.0.0' } }),
      );
      expect(detectFramework(tmpDir)).toEqual([]);
    });

    it('returns [] when package.json does not exist', () => {
      expect(detectFramework(tmpDir)).toEqual([]);
    });
  });

  describe('hasFrameworkShim', () => {
    it('returns true when src/env.d.ts contains vue shim', () => {
      const srcDir = path.join(tmpDir, 'src');
      fs.mkdirSync(srcDir);
      fs.writeFileSync(
        path.join(srcDir, 'env.d.ts'),
        "declare module '*.vue' { export default {} }\n",
      );
      expect(hasFrameworkShim(tmpDir, 'vue')).toBe(true);
    });

    it('returns false when src/env.d.ts does not contain vue shim', () => {
      const srcDir = path.join(tmpDir, 'src');
      fs.mkdirSync(srcDir);
      fs.writeFileSync(
        path.join(srcDir, 'env.d.ts'),
        '/// <reference types="vite-plus/client" />\n',
      );
      expect(hasFrameworkShim(tmpDir, 'vue')).toBe(false);
    });

    it('returns false when env.d.ts does not exist', () => {
      expect(hasFrameworkShim(tmpDir, 'vue')).toBe(false);
    });

    it('returns true when root env.d.ts contains astro/client reference', () => {
      fs.writeFileSync(path.join(tmpDir, 'env.d.ts'), '/// <reference types="astro/client" />\n');
      expect(hasFrameworkShim(tmpDir, 'astro')).toBe(true);
    });
  });

  describe('addFrameworkShim', () => {
    it('creates src/env.d.ts with vue shim when src/ exists and no env.d.ts', () => {
      fs.mkdirSync(path.join(tmpDir, 'src'));
      addFrameworkShim(tmpDir, 'vue');
      const content = fs.readFileSync(path.join(tmpDir, 'src', 'env.d.ts'), 'utf8');
      expect(content).toContain("declare module '*.vue'");
      expect(content).toContain('DefineComponent<object, object, unknown>');
    });

    it('creates root env.d.ts with vue shim when no src/ dir', () => {
      addFrameworkShim(tmpDir, 'vue');
      const content = fs.readFileSync(path.join(tmpDir, 'env.d.ts'), 'utf8');
      expect(content).toContain("declare module '*.vue'");
    });

    it('appends vue shim to existing src/env.d.ts', () => {
      const srcDir = path.join(tmpDir, 'src');
      fs.mkdirSync(srcDir);
      const existing = '/// <reference types="vite-plus/client" />\n';
      fs.writeFileSync(path.join(srcDir, 'env.d.ts'), existing);
      addFrameworkShim(tmpDir, 'vue');
      const content = fs.readFileSync(path.join(srcDir, 'env.d.ts'), 'utf8');
      expect(content).toContain('/// <reference types="vite-plus/client" />');
      expect(content).toContain("declare module '*.vue'");
    });

    it('sets frameworkShimAdded on report', () => {
      fs.mkdirSync(path.join(tmpDir, 'src'));
      const report = createMigrationReport();
      addFrameworkShim(tmpDir, 'vue', report);
      expect(report.frameworkShimAdded).toBe(true);
    });

    it('creates root env.d.ts with astro reference when no src/ dir', () => {
      addFrameworkShim(tmpDir, 'astro');
      const content = fs.readFileSync(path.join(tmpDir, 'env.d.ts'), 'utf8');
      expect(content).toContain('/// <reference types="astro/client" />');
    });

    it('adds both vue and astro shims to the same env.d.ts', () => {
      fs.mkdirSync(path.join(tmpDir, 'src'));
      addFrameworkShim(tmpDir, 'vue');
      expect(hasFrameworkShim(tmpDir, 'astro')).toBe(false);
      addFrameworkShim(tmpDir, 'astro');
      const content = fs.readFileSync(path.join(tmpDir, 'src', 'env.d.ts'), 'utf8');
      expect(content).toContain("declare module '*.vue'");
      expect(content).toContain('/// <reference types="astro/client" />');
    });
  });

  describe('injectCreateDefaultTemplate', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-migrator-create-default-'));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function writeViteConfig(body: string): void {
      fs.writeFileSync(
        path.join(tmpDir, 'vite.config.ts'),
        `import { defineConfig } from 'vite-plus';\n\nexport default defineConfig(${body});\n`,
      );
    }

    it('injects `create.defaultTemplate` when scope is set and no `create:` exists', () => {
      writeViteConfig('{ run: { cache: true } }');
      injectCreateDefaultTemplate(tmpDir, '@your-org', true);
      const content = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
      expect(content).toContain('create:');
      expect(content).toContain('"defaultTemplate":"@your-org"');
    });

    it('skips injection when scope is empty (no scope to default to)', () => {
      writeViteConfig('{ run: { cache: true } }');
      injectCreateDefaultTemplate(tmpDir, '', true);
      const content = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
      expect(content).not.toContain('create:');
      expect(content).not.toContain('defaultTemplate');
    });

    it('preserves an existing `create:` block instead of overwriting it', () => {
      writeViteConfig("{ create: { defaultTemplate: '@other' }, run: { cache: true } }");
      injectCreateDefaultTemplate(tmpDir, '@your-org', true);
      const content = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
      expect(content).toContain("'@other'");
      expect(content).not.toContain('@your-org');
    });
  });
});

// `vp create` / `vp migrate` inject default `lint`/`fmt` blocks into the
// scaffolded vite.config.ts. A custom template that already declares these
// keys via shorthand properties (`fmt,` / `lint,`, e.g. wiring in tooling
// modules) must be preserved verbatim, not get a duplicate inline key. See #1836.
describe('inject defaults — shorthand config keys', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-migrator-inject-shorthand-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeShorthandViteConfig(): void {
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      `import { defineConfig } from 'vite-plus';

import { fmt } from './tooling/format';
import { lint } from './tooling/lint';

export default defineConfig(({ mode }) => {
  return {
    server: { port: 3000 },
    fmt,
    lint,
  };
});
`,
    );
  }

  it('does not inject a duplicate `fmt` key when one exists as a shorthand property', () => {
    writeShorthandViteConfig();
    const before = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');

    injectFmtDefaults(tmpDir, true);

    const after = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
    expect(after).toBe(before);
    expect(after).not.toContain('fmt: {');
  });

  it('does not inject a duplicate `lint` key when one exists as a shorthand property', () => {
    writeShorthandViteConfig();
    const before = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');

    injectLintTypeCheckDefaults(tmpDir, true);

    const after = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
    expect(after).toBe(before);
    expect(after).not.toContain('jsPlugins');
    expect(after).not.toContain('prefer-vite-plus-imports');
  });
});

describe('rewriteStandaloneProject — lazy plugin wrapping', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-lazy-plugins-'));
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('wraps standalone inline plugin arrays after import rewriting', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react(), nitro({ rollupConfig: { external: [/^@sentry\\//] } })],
});
`,
    );
    const report = createMigrationReport();

    rewriteStandaloneProject(
      tmpDir,
      makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      true,
      true,
      report,
    );

    const viteConfig = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toContain("import { defineConfig, lazyPlugins } from 'vite-plus'");
    expect(viteConfig).toContain(
      String.raw`plugins: lazyPlugins(() => [react(), nitro({ rollupConfig: { external: [/^@sentry\//] } })])`,
    );
    expect(viteConfig).not.toContain('plugins: [react(), nitro(');
    expect(report.wrappedPluginConfigCount).toBe(1);
  });

  it.each([
    ['vite.config.js', { main: 'vite.config.js' }, false],
    ['vite.config.js', { exports: { '.': { import: './vite.config.js' } } }, false],
    ['vite.config.js', { exports: './presets/vite.config.js' }, true],
    ['vite.config.ts', { exports: './vite.config.ts' }, true],
  ])('wraps the plugins of %s in a package with %j: %s', (filename, entry, wraps) => {
    writePkgAt(tmpDir, { name: 'preset', ...entry, peerDependencies: { vite: '^8.0.0' } });
    fs.writeFileSync(
      path.join(tmpDir, filename),
      `import react from '@vitejs/plugin-react';\n\nexport default { plugins: [react()] };\n`,
    );

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const viteConfig = fs.readFileSync(path.join(tmpDir, filename), 'utf8');
    expect(viteConfig).toContain(
      wraps ? 'plugins: lazyPlugins(() => [react()])' : 'plugins: [react()]',
    );
    expect(viteConfig.includes("from 'vite-plus'")).toBe(wraps);
  });

  it('leaves unsupported plugin expressions unchanged', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      `import { defineConfig } from 'vite-plus';

const plugins = [react()];

export default defineConfig({
  plugins,
});
`,
    );
    const report = createMigrationReport();

    rewriteStandaloneProject(
      tmpDir,
      makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      true,
      true,
      report,
    );

    const viteConfig = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toContain('plugins,');
    expect(viteConfig).not.toContain('lazyPlugins');
    expect(report.wrappedPluginConfigCount).toBe(0);
  });

  it('wraps direct monorepo project rewrites used by create-monorepo flows', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      `import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [react()],
});
`,
    );
    const report = createMigrationReport();

    rewriteMonorepoProject(tmpDir, PackageManager.pnpm, { ...PROJECT_REWRITE_OPTIONS, report });

    const viteConfig = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toContain("import { defineConfig, lazyPlugins } from 'vite-plus'");
    expect(viteConfig).toContain('plugins: lazyPlugins(() => [react()])');
    expect(report.wrappedPluginConfigCount).toBe(1);
  });

  it('rewrites vite imports before wrapping plugins in direct monorepo project rewrites', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'web', devDependencies: { vite: '^7.0.0' } }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      `import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
});
`,
    );
    const report = createMigrationReport();

    rewriteMonorepoProject(tmpDir, PackageManager.pnpm, { ...PROJECT_REWRITE_OPTIONS, report });

    const viteConfig = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toContain("import { defineConfig, lazyPlugins } from 'vite-plus'");
    expect(viteConfig).not.toContain("from 'vite'");
    expect(viteConfig).toContain('plugins: lazyPlugins(() => [react()])');
    expect(report.wrappedPluginConfigCount).toBe(1);
    expect(report.rewrittenImportFileCount).toBe(1);
  });

  it('rewrites only the added package when workspace context is provided', () => {
    const appDir = path.join(tmpDir, 'apps', 'web');
    const siblingDir = path.join(tmpDir, 'apps', 'existing');
    const source = "export { describe } from 'vitest';\n";
    for (const dir of [tmpDir, appDir, siblingDir]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: path.basename(dir), devDependencies: { vitest: '^5.0.0' } }),
      );
      fs.writeFileSync(path.join(dir, 'test-utils.ts'), source);
    }
    const report = createMigrationReport();

    rewriteMonorepoProject(appDir, PackageManager.pnpm, {
      ...PROJECT_REWRITE_OPTIONS,
      report,
      workspaceContext: {
        rootDir: tmpDir,
        packages: [
          { name: 'web', path: 'apps/web' },
          { name: 'existing', path: 'apps/existing' },
        ],
      },
    });

    expect(fs.readFileSync(path.join(appDir, 'test-utils.ts'), 'utf8')).toBe(
      "export { describe } from 'vite-plus/test';\n",
    );
    for (const dir of [tmpDir, siblingDir]) {
      expect(fs.readFileSync(path.join(dir, 'test-utils.ts'), 'utf8')).toBe(source);
    }
    expect(report.rewrittenImportFileCount).toBe(1);
  });

  it.each([
    ['dependencies', 'oxlint'],
    ['peerDependencies', 'oxlint'],
    ['dependencies', '@oxlint/plugins'],
    ['peerDependencies', '@oxlint/plugins'],
    ['optionalDependencies', '@oxlint/plugins'],
  ])('preserves Oxlint plugin imports owned through %s.%s', (field, dependency) => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'published-plugin',
        [field]: { [dependency]: '^1.0.0' },
        devDependencies: { vite: '^7.0.0' },
      }),
    );
    const source = "export { defineRule } from '@oxlint/plugins';\n";
    fs.writeFileSync(path.join(tmpDir, 'plugin.ts'), source);
    fs.writeFileSync(path.join(tmpDir, 'vite.config.ts'), "export { defineConfig } from 'vite';\n");
    const report = createMigrationReport();

    rewriteMonorepoProject(tmpDir, PackageManager.pnpm, { ...PROJECT_REWRITE_OPTIONS, report });

    expect(fs.readFileSync(path.join(tmpDir, 'plugin.ts'), 'utf8')).toBe(source);
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
      "from 'vite-plus'",
    );
    const pkg = JSON.parse(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8'));
    expect(pkg[field][dependency]).toBe('^1.0.0');
    expect(report.rewrittenImportFileCount).toBe(1);
  });

  it('defers workspace-wide rewrites and plugin wrapping during full workspace migration', () => {
    const source = `import { defineConfig } from 'vite';
export default defineConfig({ plugins: [react()] });
`;
    const tsconfig = '{ "compilerOptions": { "module": "ESNext", "moduleResolution": "node" } }';
    fs.writeFileSync(path.join(tmpDir, 'vite.config.ts'), source);
    fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), tsconfig);
    const report = createMigrationReport();

    rewriteMonorepoProject(tmpDir, PackageManager.pnpm, {
      ...PROJECT_REWRITE_OPTIONS,
      report,
      deferLazyPluginWrapping: true,
    });

    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toBe(source);
    expect(fs.readFileSync(path.join(tmpDir, 'tsconfig.json'), 'utf8')).toBe(tsconfig);
    expect(report.rewrittenImportFileCount).toBe(0);
    expect(report.wrappedPluginConfigCount).toBe(0);
  });

  it('wraps package-level inline plugin arrays in monorepos', () => {
    const appDir = path.join(tmpDir, 'apps', 'web');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: ['apps/*'], devDependencies: { vite: '^7.0.0' } }),
    );
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'web', devDependencies: { vite: '^7.0.0' } }),
    );
    fs.writeFileSync(
      path.join(appDir, 'vite.config.ts'),
      `import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
});
`,
    );
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.workspacePatterns = ['apps/*'];
    workspaceInfo.parentDirs = ['apps'];
    workspaceInfo.packages = [{ name: 'web', path: 'apps/web' }];
    const report = createMigrationReport();

    rewriteMonorepo(workspaceInfo, true, true, report);

    const viteConfig = fs.readFileSync(path.join(appDir, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toContain("import { defineConfig, lazyPlugins } from 'vite-plus'");
    expect(viteConfig).toContain('plugins: lazyPlugins(() => [react()])');
    expect(report.wrappedPluginConfigCount).toBe(1);
  });
});

describe('rewriteStandaloneProject — tsconfig rewriting', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-tsconfig-'));
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each([
    [
      'a standalone project',
      (dir: string) =>
        rewriteStandaloneProject(dir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true),
    ],
    [
      'a package added to a workspace',
      (dir: string) => rewriteMonorepoProject(dir, PackageManager.pnpm, PROJECT_REWRITE_OPTIONS),
    ],
  ])('rewrites module resolution only in %s', (_name, rewrite) => {
    const app = path.join(tmpDir, 'app');
    fs.mkdirSync(app);
    writePkgAt(app, { name: 'app', devDependencies: { vite: '^7.0.0' } });
    const config = '{ "compilerOptions": { "module": "ESNext", "moduleResolution": "node" } }';
    const parentConfig = path.join(tmpDir, 'tsconfig.json');
    const appConfig = path.join(app, 'tsconfig.json');
    fs.writeFileSync(parentConfig, config);
    fs.writeFileSync(appConfig, config);
    fs.writeFileSync(path.join(app, 'tsconfig.node.json'), '{ "extends": "../tsconfig.json" }');

    rewrite(app);

    expect(fs.readFileSync(parentConfig, 'utf8')).toBe(config);
    expect(fs.readFileSync(appConfig, 'utf8')).toBe(config.replace('"node"', '"bundler"'));
  });

  it('rewrites tsdown/client to vite-plus/pack/client in tsconfig.json', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { types: ['tsdown/client'] } }, null, 2),
    );

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const tsconfig = readJson(path.join(tmpDir, 'tsconfig.json'));
    expect(fixtureObject(tsconfig.compilerOptions).types).toContain('vite-plus/pack/client');
    expect(fixtureObject(tsconfig.compilerOptions).types).not.toContain('tsdown/client');
  });

  // A package that keeps tsdown keeps its tsdown imports, so its types stay on tsdown too.
  it.each([
    ['peerDependencies', 'tsdown/client'],
    ['devDependencies', 'vite-plus/pack/client'],
  ])('rewrites tsdown/client types only when tsdown is not kept (%s)', (field, type) => {
    writePkgAt(tmpDir, { name: 'test', [field]: { tsdown: '^0.23.0' } });
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { types: ['tsdown/client'] } }, null, 2),
    );

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const tsconfig = readJson(path.join(tmpDir, 'tsconfig.json'));
    expect(fixtureObject(tsconfig.compilerOptions).types).toEqual([type]);
  });

  it('preserves vite/client in tsconfig.json (issue #2004: tsconfig is not a vite.config)', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { types: ['vite/client'] } }, null, 2),
    );

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const tsconfig = readJson(path.join(tmpDir, 'tsconfig.json'));
    expect(fixtureObject(tsconfig.compilerOptions).types).toEqual(['vite/client']);
  });

  it('rewrites types in tsconfig.node.json as well', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.node.json'),
      JSON.stringify({ compilerOptions: { types: ['tsdown/client'] } }, null, 2),
    );

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const tsconfig = readJson(path.join(tmpDir, 'tsconfig.node.json'));
    expect(fixtureObject(tsconfig.compilerOptions).types).toContain('vite-plus/pack/client');
  });
});

function ruleIds(yaml: string): Array<unknown> {
  return parseAllDocuments(yaml).map((document) => fixtureObject(document.toJS()).id);
}

describe('script rules YAML', () => {
  it('keeps every rule when staged migration runs', () => {
    expect(ruleIds(getScriptRulesYaml())).toContain('replace-lint-staged');
  });

  // Regression guard: the skip variant used to be built by splitting on blank lines, so
  // a formatter that collapsed them dropped every rule and left ast-grep nothing to parse.
  it('drops only the lint-staged rule when staged migration is skipped', () => {
    const ids = ruleIds(getScriptRulesYaml(true));

    expect(ids).toEqual(ruleIds(readRulesYaml()).filter((id) => id !== 'replace-lint-staged'));
    expect(ids.every((id) => typeof id === 'string')).toBe(true);
  });

  it('still rewrites the remaining tools when staged migration is skipped', () => {
    const scripts = { test: 'vitest', staged: 'lint-staged' };

    const rewritten = rewriteScripts(JSON.stringify(scripts), getScriptRulesYaml(true));

    expect(fixtureObject(JSON.parse(rewritten!))).toEqual({
      test: 'vp test',
      staged: 'lint-staged',
    });
  });
});

describe('existing Vite+ core migration finalization', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-existing-vite-plus-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detects and finalizes legacy scripts, imports, and tsconfig types without dependency rewrites', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify(
        {
          name: 'test',
          scripts: {
            dev: 'vite',
            build: 'tsc -b && vite build',
            preview: 'vite preview',
          },
          devDependencies: {
            'vite-plus': 'latest',
            '@voidzero-dev/vite-plus-core': 'latest',
          },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite';\nexport default defineConfig({});\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.app.json'),
      // tsdown/client is still rewritten (only `vite` is scoped to config files).
      JSON.stringify({ compilerOptions: { types: ['tsdown/client'] } }, null, 2),
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.npm);
    expect(detectPendingCoreMigration(workspaceInfo)).toEqual({
      scripts: true,
      tsconfigTypes: true,
    });

    expect(finalizeCoreMigrationForExistingVitePlus(workspaceInfo, true)).toEqual({
      dependencies: false,
      scripts: true,
      tsconfigTypes: true,
      imports: true,
      tsdownConfig: false,
      taskCacheConfig: false,
      manualWarnings: [],
    });

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.scripts).toMatchObject({
      dev: 'vp dev',
      build: 'tsc -b && vp build',
      preview: 'vp preview',
    });
    expect(pkg.devDependencies).toEqual({
      'vite-plus': 'latest',
      '@voidzero-dev/vite-plus-core': 'latest',
    });
    expect(pkg.overrides).toBeUndefined();
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
      "from 'vite-plus'",
    );
    const tsconfig = readJson(path.join(tmpDir, 'tsconfig.app.json'));
    expect(fixtureObject(tsconfig.compilerOptions).types).toEqual(['vite-plus/pack/client']);
    expect(detectPendingCoreMigration(workspaceInfo)).toEqual({
      scripts: false,
      tsconfigTypes: false,
    });
  });

  it('migrates types in referenced projects and their package-local base configs', () => {
    const app = path.join(tmpDir, 'app');
    const legacy = { compilerOptions: { types: ['tsdown/client', 'vite/client'] } };
    const untouched = [
      'config/unreferenced.json',
      'config/node_modules/preset/tsconfig.json',
      'nested/tsconfig.json',
      '../outside.json',
    ];
    const files = {
      'package.json': { name: 'app', devDependencies: { 'vite-plus': 'latest' } },
      'tsconfig.json': {
        references: [{ path: 'config' }, { path: 'nested' }, { path: '../outside.json' }],
      },
      'config/tsconfig.json': { references: [{ path: 'client.json' }] },
      'config/client.json': { extends: ['./node_modules/preset/tsconfig.json', './base'] },
      'config/base.json': { ...legacy, references: [{ path: 'unreferenced.json' }] },
      'nested/package.json': { name: 'nested', peerDependencies: { tsdown: '*' } },
      ...Object.fromEntries(untouched.map((file) => [file, legacy] as const)),
    };
    for (const [file, contents] of Object.entries(files)) {
      const target = path.join(app, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(contents));
    }

    const workspace = makeWorkspaceInfo(app, PackageManager.npm);
    expect(detectPendingCoreMigration(workspace).tsconfigTypes).toBe(true);
    expect(finalizeCoreMigrationForExistingVitePlus(workspace, true).tsconfigTypes).toBe(true);
    expect(readJson(path.join(app, 'config/base.json')).compilerOptions).toEqual({
      types: ['vite-plus/pack/client', 'vite/client'],
    });
    for (const file of untouched) {
      expect(readJson(path.join(app, file)), file).toEqual(legacy);
    }
    expect(detectPendingCoreMigration(workspace).tsconfigTypes).toBe(false);
  });

  it('keeps tsdown scripts and types in a package that declares tsdown at runtime', () => {
    writePkgAt(tmpDir, {
      name: 'test',
      scripts: { build: 'tsdown', lint: 'oxlint' },
      dependencies: { tsdown: '^0.23.0' },
      devDependencies: { 'vite-plus': 'latest' },
    });
    const tsconfig = JSON.stringify({ compilerOptions: { types: ['tsdown/client'] } }, null, 2);
    fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), tsconfig);
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.npm);
    expect(detectPendingCoreMigration(workspaceInfo)).toEqual({
      scripts: true,
      tsconfigTypes: false,
    });

    finalizeCoreMigrationForExistingVitePlus(workspaceInfo, true, undefined, {
      scripts: true,
      tsconfigTypes: true,
    });

    expect(readJson(path.join(tmpDir, 'package.json')).scripts).toEqual({
      build: 'tsdown',
      lint: 'vp lint',
    });
    expect(fs.readFileSync(path.join(tmpDir, 'tsconfig.json'), 'utf8')).toBe(tsconfig);
    expect(detectPendingCoreMigration(workspaceInfo)).toEqual({
      scripts: false,
      tsconfigTypes: false,
    });
  });

  it('keeps a command that runs a script named `vite` when tsdown moves to `vp pack`', () => {
    const scripts = { vite: 'node vite.mjs', site: 'pnpm vite build' };
    writePkgAt(tmpDir, {
      name: 'test',
      scripts: { ...scripts, build: 'tsdown', app: 'pnpm exec vite build' },
      devDependencies: { tsdown: '^0.23.0', 'vite-plus': 'latest' },
    });
    fs.writeFileSync(path.join(tmpDir, 'tsdown.config.ts'), 'export default {};\n');

    finalizeCoreMigrationForExistingVitePlus(
      makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      true,
      undefined,
      { scripts: true, tsconfigTypes: true },
    );

    expect(readJson(path.join(tmpDir, 'package.json')).scripts).toEqual({
      ...scripts,
      build: 'vp pack',
      app: 'pnpm exec vp build',
    });
  });

  it('detects package-level legacy signals in workspaces', () => {
    const appDir = path.join(tmpDir, 'packages', 'app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'app', scripts: { dev: 'vite' } }, null, 2),
    );
    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      packages: [{ name: 'app', path: 'packages/app' }],
    };

    expect(detectPendingCoreMigration(workspaceInfo).scripts).toBe(true);
    expect(finalizeCoreMigrationForExistingVitePlus(workspaceInfo, true).scripts).toBe(true);
    const appPkg = readJson(path.join(appDir, 'package.json'));
    expect(appPkg).toHaveProperty(['scripts', 'dev'], 'vp dev');
  });

  it('makes a leftover tsdown config discoverable in an existing Vite+ project', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'tsdown.config.ts'),
      `import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { index: 'src/index.ts', utils: 'src/utils.ts' },
});
`,
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    expect(finalizeCoreMigrationForExistingVitePlus(workspaceInfo, true)).toEqual({
      dependencies: false,
      scripts: false,
      tsconfigTypes: false,
      imports: true,
      tsdownConfig: true,
      taskCacheConfig: false,
      manualWarnings: [],
    });
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
      "import tsdownConfig from './tsdown.config.js';",
    );
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
      'pack: tsdownConfig',
    );
    expect(fs.readFileSync(path.join(tmpDir, 'tsdown.config.ts'), 'utf8')).toContain(
      "from 'vite-plus/pack'",
    );

    expect(finalizeCoreMigrationForExistingVitePlus(workspaceInfo, true)).toEqual({
      dependencies: false,
      scripts: false,
      tsconfigTypes: false,
      imports: false,
      tsdownConfig: false,
      taskCacheConfig: false,
      manualWarnings: [],
    });
  });

  it('preserves a tsdown config already wired to pack under a different import name', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      `import packConfig from './tsdown.config.js';

export default { pack: packConfig({}) };
`,
    );
    fs.writeFileSync(
      path.join(tmpDir, 'tsdown.config.ts'),
      `import { defineConfig } from 'tsdown';

export default defineConfig({ entry: 'src/index.ts' });
`,
    );

    const originalViteConfig = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
    const report = createMigrationReport();
    const result = finalizeCoreMigrationForExistingVitePlus(
      makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      true,
      report,
    );

    expect(result).toEqual({
      dependencies: false,
      scripts: false,
      tsconfigTypes: false,
      imports: true,
      tsdownConfig: false,
      taskCacheConfig: false,
      manualWarnings: [],
    });
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toBe(originalViteConfig);
    expect(report.tsdownImportCount).toBe(0);
    expect(report.manualSteps).toEqual([]);
  });

  it('moves task cache settings under cache in the root and workspace packages', () => {
    const appDir = path.join(tmpDir, 'packages', 'app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'app' }, null, 2));
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      `import { defineConfig } from 'vite-plus';

export default defineConfig({
  run: {
    tasks: {
      build: {
        command: 'vp build',
        env: ['NODE_ENV'],
        output: ['dist/**'],
      },
    },
  },
});
`,
    );
    fs.writeFileSync(
      path.join(appDir, 'vite.config.ts'),
      `export default {
  run: { tasks: { test: { command: 'vp test', cache: true, input: ['src/**'] } } },
};
`,
    );
    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      packages: [{ name: 'app', path: 'packages/app' }],
    };
    const report = createMigrationReport();

    expect(finalizeCoreMigrationForExistingVitePlus(workspaceInfo, true, report)).toMatchObject({
      taskCacheConfig: true,
    });
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(`      build: {
        command: 'vp build',
        cache: {
        env: ['NODE_ENV'],
        output: ['dist/**'],
        },
      },`);
    expect(fs.readFileSync(path.join(appDir, 'vite.config.ts'), 'utf8')).toContain(
      "test: { command: 'vp test', cache: { input: ['src/**'] } }",
    );
    expect(report.migratedTaskCacheConfigCount).toBe(2);
    expect(report.warnings).toEqual([]);

    expect(finalizeCoreMigrationForExistingVitePlus(workspaceInfo, true, report)).toMatchObject({
      taskCacheConfig: false,
      manualWarnings: [],
    });
    expect(report.migratedTaskCacheConfigCount).toBe(2);
  });

  it('warns about task cache settings that need manual migration', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    const viteConfig = `import { defineConfig } from 'vite-plus';

export default defineConfig({
  run: {
    tasks: {
      build: { ...shared, command: 'vp build', env: ['NODE_ENV'] },
      dev: { command: 'vp dev', cache: false, input: ['src/**'] },
    },
  },
});
`;
    fs.writeFileSync(path.join(tmpDir, 'vite.config.ts'), viteConfig);
    const report = createMigrationReport();

    const result = finalizeCoreMigrationForExistingVitePlus(
      makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      true,
      report,
    );

    expect(result.taskCacheConfig).toBe(false);
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toBe(viteConfig);
    expect(report.migratedTaskCacheConfigCount).toBe(0);
    // Review items stay out of the report so an up-to-date project can exit early.
    expect(report.warnings).toEqual([]);
    expect(result.manualWarnings).toHaveLength(1);
    expect(result.manualWarnings[0]).toContain(
      'vite.config.ts: Move `env`, `untrackedEnv`, `input`, and `output` under `cache` manually in tasks `build`, `dev`; they were left unchanged.',
    );
    expect(result.manualWarnings[0]).toContain('/config/run#cache');
  });

  it('keeps an ignored build() option out of the report', () => {
    const script = `import { build } from 'vite-plus/pack';

await build({ skipNodeModulesBundle: true });
`;
    fs.writeFileSync(path.join(tmpDir, 'build.ts'), script);
    const report = createMigrationReport();

    const result = finalizeCoreMigrationForExistingVitePlus(
      makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      true,
      report,
    );

    expect(result.imports).toBe(false);
    expect(report.warnings).toEqual([]);
    expect(result.manualWarnings).toEqual([
      expect.stringContaining('build.ts: Vite+ ignores skipNodeModulesBundle'),
    ]);
  });
});

describe('rewriteStandaloneProject — task cache settings', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-task-cache-'));
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('moves task cache settings under cache during a fresh migration', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      `import { defineConfig } from 'vite';

export default defineConfig({
  run: { tasks: { build: { command: 'vite build', untrackedEnv: ['CI'] } } },
});
`,
    );
    const report = createMigrationReport();

    rewriteStandaloneProject(
      tmpDir,
      makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      true,
      true,
      report,
    );

    const viteConfig = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toContain(
      "build: { command: 'vite build', cache: { untrackedEnv: ['CI'] } }",
    );
    expect(report.migratedTaskCacheConfigCount).toBe(1);
  });

  it('moves task cache settings in monorepo packages', () => {
    const appDir = path.join(tmpDir, 'apps', 'web');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: ['apps/*'], devDependencies: { vite: '^7.0.0' } }),
    );
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'web', devDependencies: { vite: '^7.0.0' } }),
    );
    fs.writeFileSync(
      path.join(appDir, 'vite.config.ts'),
      `export default {
  run: { tasks: { build: { command: 'vite build', input: ['src/**'] } } },
};
`,
    );
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.workspacePatterns = ['apps/*'];
    workspaceInfo.parentDirs = ['apps'];
    workspaceInfo.packages = [{ name: 'web', path: 'apps/web' }];
    const report = createMigrationReport();

    rewriteMonorepo(workspaceInfo, true, true, report);

    expect(fs.readFileSync(path.join(appDir, 'vite.config.ts'), 'utf8')).toContain(
      "build: { command: 'vite build', cache: { input: ['src/**'] } }",
    );
    expect(report.migratedTaskCacheConfigCount).toBe(1);
  });
});

// Regression: templates such as `create-fate` ship a populated vite.config.ts
// alongside a standalone `.oxfmtrc.jsonc` / `.oxlintrc.json`. The merge step
// must not insert a second `fmt:` / `lint:` block when one is already present.
describe('Vite config migration — merging standalone configs', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-merge-existing-'));
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'test', devDependencies: { vite: '^7.0.0' } }),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('preserves both files when the merged Vite config cannot be parsed', () => {
    const vitePath = path.join(tmpDir, 'vite.config.ts');
    const fmtPath = path.join(tmpDir, '.oxfmtrc.jsonc');
    const viteConfig = 'export default { plugins: [] };';
    const fmtConfig = '{"semi": }';
    fs.writeFileSync(vitePath, viteConfig);
    fs.writeFileSync(fmtPath, fmtConfig);
    const report = createMigrationReport();

    mergeViteConfigFiles(tmpDir, true, report);

    expect(fs.readFileSync(vitePath, 'utf8')).toBe(viteConfig);
    expect(fs.readFileSync(fmtPath, 'utf8')).toBe(fmtConfig);
    expect(report.mergedConfigCount).toBe(0);
    expect(report.warnings).toEqual([expect.stringContaining('Failed to merge')]);
  });

  it.each([
    ['@tanstack/react-start', 'dependencies'],
    ['@tanstack/solid-start', 'dependencies'],
    ['@tanstack/router-plugin', 'devDependencies'],
  ])('ignores the generated route tree by default for %s', (dependency, field) => {
    writePkgAt(tmpDir, { name: 'test', [field]: { [dependency]: '*' } });

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
      'fmt: {"ignorePatterns":["src/routeTree.gen.ts"]}',
    );
  });

  it.each(['vite.config.ts', '.oxfmtrc.json'])(
    'preserves existing formatter settings from %s for TanStack Start',
    (filename) => {
      writePkgAt(tmpDir, { name: 'test', dependencies: { '@tanstack/react-start': '*' } });
      const fmt = '{"singleQuote":true,"ignorePatterns":["vendor/**"]}';
      fs.writeFileSync(
        path.join(tmpDir, filename),
        filename === 'vite.config.ts' ? `export default { fmt: ${fmt} };\n` : fmt,
      );

      rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

      const config = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
      expect(config.match(/\bfmt\s*:/g)).toHaveLength(1);
      expect(config).toContain(`fmt: ${fmt}`);
    },
  );

  it.each([
    ['empty object', '{}', ['src/routeTree.gen.ts']],
    ['empty list', '{"ignorePatterns": []}', ['src/routeTree.gen.ts']],
    ['null list', '{"ignorePatterns": null}', ['src/routeTree.gen.ts']],
    [
      'two ignore lists',
      '{"ignorePatterns": ["fixtures/**"], "ignorePatterns": ["vendor/**"]}',
      ['vendor/**', 'src/routeTree.gen.ts'],
    ],
    [
      'JSONC comment and trailing comma',
      '{\n  // Keep this comment.\n  "singleQuote": true,\n  "ignorePatterns": [\n    "目录/**", // Fixtures only.\n  ],\n}',
      ['目录/**', 'src/routeTree.gen.ts'],
    ],
    [
      'Unicode line separator after a comment',
      '{"ignorePatterns": ["fixtures/**" // Fixtures\u2028,]}',
      ['fixtures/**', 'src/routeTree.gen.ts'],
    ],
    [
      'explicit negation',
      '{"ignorePatterns": ["fixtures/**", "!src/routeTree.gen.ts"]}',
      ['fixtures/**', '!src/routeTree.gen.ts'],
    ],
  ])('preserves the TanStack ignore when merging a config with %s', (_name, input, expected) => {
    const configPath = path.join(tmpDir, 'vite.config.ts');
    const oxfmtPath = path.join(tmpDir, '.oxfmtrc.jsonc');
    fs.writeFileSync(
      configPath,
      'export default { fmt: { ignorePatterns: ["src/routeTree.gen.ts"] } };\n',
    );
    fs.writeFileSync(oxfmtPath, input);

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const config = fs.readFileSync(configPath, 'utf8');
    const parsed: unknown = JSON.parse(readLiteralConfig(configPath, ['fmt']) ?? 'null');
    expect(parsed).toMatchObject({ fmt: { ignorePatterns: expected } });
    expect(fs.existsSync(oxfmtPath)).toBe(false);
    const retained = [
      '// Keep this comment.',
      '"singleQuote": true',
      '"目录/**", // Fixtures only.',
    ];
    expect(retained.filter((entry) => config.includes(entry))).toEqual(
      retained.filter((entry) => input.includes(entry)),
    );
  });

  it('does not duplicate fmt block when vite.config.ts already has one and .oxfmtrc.jsonc exists', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      `import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {
    singleQuote: true,
  },
});
`,
    );
    fs.writeFileSync(
      path.join(tmpDir, '.oxfmtrc.jsonc'),
      JSON.stringify({ singleQuote: false }, null, 2),
    );

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.pnpm), true, true);

    const viteConfig = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
    expect(viteConfig.match(/\bfmt\s*:/g)?.length).toBe(1);
    // Template-authored value wins (singleQuote: true) — standalone config dropped.
    expect(viteConfig).toContain('singleQuote: true');
    expect(viteConfig).not.toContain('singleQuote: false');
    // Redundant standalone file removed.
    expect(fs.existsSync(path.join(tmpDir, '.oxfmtrc.jsonc'))).toBe(false);
  });

  // The first `vp migrate` injects default blocks even when ESLint stays. A
  // later `--full` run converts its rules, and the result must replace the
  // defaults instead of being dropped as a second copy.
  it.each(['as injected', 'after formatting'])(
    'replaces injected fmt and lint defaults with a standalone config (%s)',
    (shape) => {
      const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
      if (shape === 'as injected') {
        injectLintTypeCheckDefaults(tmpDir, true);
        injectFmtDefaults(tmpDir, true);
      } else {
        fs.writeFileSync(
          viteConfigPath,
          `import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {},
  lint: {
    options: { typeCheck: true, typeAware: true },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: { "vite-plus/prefer-vite-plus-imports": "error" },
  },
});
`,
        );
      }
      fs.writeFileSync(
        path.join(tmpDir, '.oxlintrc.json'),
        JSON.stringify({ rules: { eqeqeq: 'error' } }),
      );
      fs.writeFileSync(path.join(tmpDir, '.oxfmtrc.json'), JSON.stringify({ semi: false }));
      const report = createMigrationReport();

      mergeViteConfigFiles(tmpDir, true, report);

      const viteConfig = fs.readFileSync(viteConfigPath, 'utf8');
      expect(viteConfig.match(/^\s*(fmt|lint)\s*:/gm)).toHaveLength(2);
      expect(viteConfig).toContain('"eqeqeq": "error"');
      expect(viteConfig).toContain('"vite-plus/prefer-vite-plus-imports": "error"');
      expect(viteConfig).toMatch(/"vite-plus\/vitest-matcher-types"\s*:\s*"error"/);
      expect(viteConfig).toContain('"semi":false');
      expect(fs.existsSync(path.join(tmpDir, '.oxlintrc.json'))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, '.oxfmtrc.json'))).toBe(false);
      expect(report.warnings).toEqual([]);
      expect(report.mergedConfigCount).toBe(2);
    },
  );

  it.each([
    ['pack', 'tsdown.config.json', mergeTsdownConfigFile],
    ['fmt', '.oxfmtrc.json', mergeViteConfigFiles],
    ['lint', '.oxlintrc.json', mergeViteConfigFiles],
  ] as const)('keeps %s config imported from %s', (configKey, filename, merge) => {
    const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
    const viteConfigSource = `import { defineConfig } from 'vite-plus';
import config from './${filename}' with { type: 'json' };

export default defineConfig({
  ${configKey}: config,
});
`;
    fs.writeFileSync(viteConfigPath, viteConfigSource);
    fs.writeFileSync(path.join(tmpDir, filename), JSON.stringify({}));
    const firstReport = createMigrationReport();
    firstReport.eslintMigrated = true;
    const rerunReport = createMigrationReport();

    merge(tmpDir, true, firstReport);
    merge(tmpDir, true, rerunReport);

    expect(fs.existsSync(path.join(tmpDir, filename))).toBe(true);
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toContain(viteConfigSource);
    expect(firstReport.warnings).toEqual([]);
    expect(rerunReport.warnings).toEqual([]);
  });

  it.each([
    ['ts', "export const externals = ['vue', 'export default'];"],
    ['js', '// export default {};\nexport function createConfig() { return {}; }'],
    ['mts', "export * from './shared.js';"],
    ['ts', "export { default as helper } from './shared.js';"],
  ])('keeps a .%s tsdown config with only named ESM exports (%s)', (extension, tsdownConfig) => {
    const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
    const tsdownConfigPath = path.join(tmpDir, `tsdown.config.${extension}`);
    const viteConfig =
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n";
    fs.writeFileSync(viteConfigPath, viteConfig);
    fs.writeFileSync(tsdownConfigPath, tsdownConfig);
    const report = createMigrationReport();

    expect(mergeTsdownConfigFile(tmpDir, true, report)).toBe(false);
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(viteConfig);
    expect(fs.readFileSync(tsdownConfigPath, 'utf8')).toBe(tsdownConfig);
    expect(report.tsdownImportCount).toBe(0);
    expect(report.manualSteps).toEqual([]);
  });

  it('skips a named-exports-only tsdown config without creating vite.config.ts', () => {
    fs.writeFileSync(path.join(tmpDir, 'tsdown.config.ts'), "export const externals = ['vue'];\n");
    const report = createMigrationReport();

    expect(mergeTsdownConfigFile(tmpDir, true, report)).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'vite.config.ts'))).toBe(false);
    expect(report.createdViteConfigCount).toBe(0);
    expect(report.manualSteps).toEqual([]);
  });

  it.each([
    [
      'a comment',
      "// import config from './.oxlintrc.json';\nconst config = { rules: { 'no-console': 'error' } };",
      'config',
    ],
    [
      'a string',
      "const note = \"from './.oxlintrc.json'\";\nconst config = { rules: { 'no-console': 'error' } };",
      'config',
    ],
    [
      'an import that lint reads in part',
      "import config from './.oxlintrc.json';",
      "{ ignorePatterns: config.ignorePatterns, rules: { 'no-console': 'error' } }",
    ],
  ])('warns about converted ESLint rules when the JSON path is in %s', (_, line, lintValue) => {
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      `import { defineConfig } from 'vite-plus';
${line}

export default defineConfig({
  lint: ${lintValue},
});
`,
    );
    fs.writeFileSync(
      path.join(tmpDir, '.oxlintrc.json'),
      JSON.stringify({ rules: { eqeqeq: 'error' } }),
    );
    const report = createMigrationReport();
    report.eslintMigrated = true;

    mergeViteConfigFiles(tmpDir, true, report);

    expect(fs.existsSync(path.join(tmpDir, '.oxlintrc.json'))).toBe(true);
    expect(report.warnings).toEqual([
      expect.stringMatching(/already has a lint config\. Merge it manually\.$/),
    ]);
  });

  it('preserves converted ESLint rules when the lint block has user settings', () => {
    const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
    fs.writeFileSync(
      viteConfigPath,
      `import { defineConfig } from 'vite-plus';

export default defineConfig({
  lint: { rules: { 'no-console': 'error' } },
});
`,
    );
    fs.writeFileSync(
      path.join(tmpDir, '.oxlintrc.json'),
      JSON.stringify({ rules: { eqeqeq: 'error' } }),
    );
    const report = createMigrationReport();
    report.eslintMigrated = true;

    mergeViteConfigFiles(tmpDir, true, report);

    // The rules were not merged, so the JSON file remains their only copy.
    const viteConfig = fs.readFileSync(viteConfigPath, 'utf8');
    expect(viteConfig).toContain("'no-console': 'error'");
    expect(viteConfig).not.toContain('eqeqeq');
    expect(fs.existsSync(path.join(tmpDir, '.oxlintrc.json'))).toBe(true);
    expect(report.warnings).toEqual([
      expect.stringMatching(
        /^Preserved .*\.oxlintrc\.json because vite\.config\.ts already has a lint config\. Merge it manually\.$/,
      ),
    ]);

    // A later run that converts another tool merges again without having
    // converted ESLint. The pending marker must still protect the file.
    const laterReport = createMigrationReport();
    mergeViteConfigFiles(tmpDir, true, laterReport);

    expect(fs.existsSync(path.join(tmpDir, '.oxlintrc.json'))).toBe(true);
    expect(laterReport.warnings).toHaveLength(1);
    expect(
      fs.readFileSync(viteConfigPath, 'utf8').match(/^\/\/ vp migrate: pending /gm),
    ).toHaveLength(1);
  });
});

describe('TanStack Router in a monorepo', () => {
  const webRoute = 'apps/web/src/routeTree.gen.ts';
  let root: string;
  let config: string;
  let workspace: WorkspaceInfo;

  function addApp(name: string, manifest: JsonObject = {}): void {
    const app = { name, path: `apps/${name}` };
    workspace.packages.push(app);
    writePkgAt(path.join(root, app.path), { name, ...manifest });
  }

  function updateRootConfig(report?: MigrationReport): string | undefined {
    const dependencies = collectProjectDependencyNames(root, workspace.packages);
    return ignoreTanStackRouteTrees(workspace, dependencies, true, report);
  }

  function readToolBlocks(): JsonObject {
    return fixtureObject(JSON.parse(readLiteralConfig(config, ['fmt', 'lint']) ?? 'null'));
  }

  function expectStableRerun(): void {
    const migrated = fs.readFileSync(config, 'utf8');
    rewriteMonorepo(workspace, true, true);
    expect(fs.readFileSync(config, 'utf8')).toBe(migrated);
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-monorepo-route-tree-'));
    config = path.join(root, 'vite.config.ts');
    workspace = {
      ...makeWorkspaceInfo(root, PackageManager.pnpm),
      isMonorepo: true,
      workspacePatterns: ['apps/*'],
    };
    writePkgAt(root, { name: 'root', private: true, workspaces: workspace.workspacePatterns });
    addApp('web', { dependencies: { '@tanstack/react-start': '*' } });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['fmt', 'lint', 'apps/ui/vite.config.ts', 'export default { fmt: { singleQuote: true } };'],
    ['lint', 'fmt', 'apps/vite.config.mjs', 'const config = { lint: {} }; export default config;'],
  ])(
    'preserves member %s settings and adds only %s to the root',
    (memberKey, rootKey, file, content) => {
      addApp('ui');
      fs.writeFileSync(path.join(root, file), content);
      const report = createMigrationReport();
      const dependencies = collectProjectDependencyNames(path.join(root, 'apps/web'));

      ignoreTanStackRouteTrees(workspace, dependencies, true, report);

      expect(fs.readFileSync(config, 'utf8')).not.toContain('vite-plus');
      expect(readToolBlocks()).toEqual({ [rootKey]: { ignorePatterns: [webRoute] } });
      expect(report.warnings).toEqual([expect.stringContaining(`${memberKey}.ignorePatterns`)]);
    },
  );

  it('preserves an unnamed member but ignores directories excluded from the workspace', () => {
    workspace.workspacePatterns.push('!apps/example');
    writePkgAt(path.join(root, 'apps/ui'), { private: true });
    writePkgAt(path.join(root, 'apps/example'), { private: true });
    fs.writeFileSync(path.join(root, 'apps/ui/vite.config.ts'), 'export default { lint: {} };');
    fs.writeFileSync(path.join(root, 'apps/example/vite.config.ts'), 'export default { fmt: {} };');
    const report = createMigrationReport();

    updateRootConfig(report);

    expect(readToolBlocks()).toEqual({ fmt: { ignorePatterns: [webRoute] } });
    expect(report.warnings).toEqual([expect.stringContaining('apps/ui/vite.config.ts')]);
  });

  it.each([
    "import { defineConfig } from 'vite'; export default defineConfig({ build: { sourcemap: true } });",
    "import { defineConfig as config } from 'vite'; export default config({});",
    "import * as vite from 'vite'; export default vite.defineConfig(() => ({}));",
  ])('leaves upstream Vite config types intact: %s', (source) => {
    fs.writeFileSync(config, source);
    const report = createMigrationReport();

    expect(updateRootConfig(report)).toBeUndefined();
    expect(fs.readFileSync(config, 'utf8')).toBe(source);
    expect(report.warnings.join(' ')).toContain('vite-plus');
  });

  it('only updates blocks that take precedence over a root spread', async () => {
    fs.writeFileSync(
      config,
      `const shared = { fmt: { singleQuote: true }, lint: { rules: {} } };
export default { fmt: {}, ...shared, lint: { rules: { 'no-console': 'error' } } };`,
    );
    const report = createMigrationReport();

    updateRootConfig(report);

    const { default: result } = await import(pathToFileURL(config).href);
    expect(result).toEqual({
      fmt: { singleQuote: true },
      lint: { rules: { 'no-console': 'error' }, ignorePatterns: [webRoute] },
    });
    expect(fs.readFileSync(config, 'utf8')).toContain('fmt: {}, ...shared');
    expect(report.warnings).toEqual([expect.stringContaining('fmt.ignorePatterns')]);
  });

  it('keeps package config discovery when a spread can supply the settings', () => {
    fs.writeFileSync(
      path.join(root, 'apps/web/vite.config.ts'),
      "import shared from './shared'; export default { ...shared };",
    );
    const report = createMigrationReport();

    expect(updateRootConfig(report)).toBeUndefined();
    expect(fs.existsSync(config)).toBe(false);
    expect(report.warnings).toHaveLength(2);
  });

  it('adds both exclusions when the app config only sets Vite options', () => {
    fs.writeFileSync(
      path.join(root, 'apps/web/vite.config.ts'),
      "import { defineConfig } from 'vite'; export default defineConfig({ plugins: [] });",
    );

    updateRootConfig();

    expect(readToolBlocks()).toEqual({
      fmt: { ignorePatterns: [webRoute] },
      lint: { ignorePatterns: [webRoute] },
    });
  });

  it('only ignores generated trees in packages that use the router', () => {
    const adminRoute = 'apps/admin/src/routeTree.gen.ts';
    addApp('admin', { devDependencies: { '@tanstack/router-plugin': '*' } });
    addApp('other');
    fs.writeFileSync(
      config,
      `export default {
  fmt: { singleQuote: true, ignorePatterns: ['vendor/**'] },
  lint: { ignorePatterns: ['!apps/admin/src/routeTree.gen.ts'] },
};`,
    );

    rewriteMonorepo(workspace, true, true);

    expect(readToolBlocks()).toEqual({
      fmt: { singleQuote: true, ignorePatterns: ['vendor/**', webRoute, adminRoute] },
      lint: { ignorePatterns: [`!${adminRoute}`, webRoute] },
    });
    expect(fs.existsSync(path.join(root, 'apps/web/vite.config.ts'))).toBe(false);
    expectStableRerun();
  });

  it('preserves shorthand and optional shared ignore lists', async () => {
    fs.writeFileSync(
      config,
      `const ignorePatterns = ['vendor/**'];
const shared = {};
export default { fmt: { ignorePatterns }, lint: { ignorePatterns: shared.ignorePatterns } };`,
    );

    rewriteMonorepo(workspace, true, true);

    const { default: result } = await import(pathToFileURL(config).href);
    expect(result).toEqual({
      fmt: { ignorePatterns: [webRoute, 'vendor/**'] },
      lint: { ignorePatterns: [webRoute] },
    });
  });

  it('lets shared exceptions override route tree defaults across repeated migrations', async () => {
    fs.writeFileSync(
      config,
      `const shared = { ignorePatterns: ['!apps/web/src/routeTree.gen.ts'] };
export default {
  fmt: { ignorePatterns: shared.ignorePatterns },
  lint: { ignorePatterns: ['vendor/**', ...shared.ignorePatterns, 'dist/**'] },
};`,
    );

    rewriteMonorepo(workspace, true, true);
    expectStableRerun();

    const { default: result } = await import(pathToFileURL(config).href);
    expect(result).toEqual({
      fmt: { ignorePatterns: [webRoute, `!${webRoute}`] },
      lint: { ignorePatterns: ['vendor/**', webRoute, `!${webRoute}`, 'dist/**'] },
    });
  });

  it('leaves inherited ignore lists alone', () => {
    const source = `const shared = { ignorePatterns: ['vendor/**'] };
export default { fmt: { ...shared }, lint: { ignorePatterns: [], ...shared } };`;
    fs.writeFileSync(config, source);
    rewriteMonorepo(workspace, true, true);
    expect(fs.readFileSync(config, 'utf8')).toBe(source);
  });

  it('respects a workspace-wide ignore and a negated filename', () => {
    const source = `export default {
  fmt: { ignorePatterns: ['**/routeTree.gen.ts'] },
  lint: { ignorePatterns: ['!routeTree.gen.ts'] },
};`;
    fs.writeFileSync(config, source);
    rewriteMonorepo(workspace, true, true);
    expect(fs.readFileSync(config, 'utf8')).toBe(source);
  });

  it('keeps the route tree ignores when later tool migrations replace defaults', () => {
    rewriteMonorepo(workspace, true, true);
    fs.writeFileSync(path.join(root, '.oxfmtrc.json'), '{"semi":false}');
    fs.writeFileSync(path.join(root, '.oxlintrc.json'), '{"rules":{"eqeqeq":"error"}}');

    mergeViteConfigFiles(root, true);

    expect(readToolBlocks()).toMatchObject({
      fmt: { semi: false, ignorePatterns: [webRoute] },
      lint: { rules: { eqeqeq: 'error' }, ignorePatterns: [webRoute] },
    });
  });

  it('does not hide an unresolved Oxlint config behind a new lint block', () => {
    fs.writeFileSync(path.join(root, '.oxlintrc.json'), '{"extends":["./missing.json"]}');
    rewriteMonorepo(workspace, true, true);
    expect(fs.readFileSync(config, 'utf8')).not.toMatch(/\blint\s*:/);
  });

  it('leaves other workspaces alone', () => {
    writePkgAt(path.join(root, 'apps/web'), { name: 'web', dependencies: { react: '*' } });
    rewriteMonorepo(workspace, true, true);
    expect(fs.readFileSync(config, 'utf8')).not.toContain('routeTree.gen.ts');
  });
});

describe('detectLegacyGitHooksMigrationCandidate', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-legacy-hooks-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detects leftover lint-staged config in an existing Vite+ project', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        devDependencies: { 'lint-staged': '^16.2.7', 'vite-plus': 'latest' },
        'lint-staged': { '*': 'vp check --fix' },
      }),
    );

    expect(detectLegacyGitHooksMigrationCandidate(tmpDir)).toBe(true);
  });

  it('does not treat a completed Vite+ project as needing hook migration', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        scripts: { prepare: 'vp config' },
        devDependencies: { 'vite-plus': 'latest' },
      }),
    );
    fs.mkdirSync(path.join(tmpDir, '.vite-hooks'));

    expect(detectLegacyGitHooksMigrationCandidate(tmpDir)).toBe(false);
  });

  it('does not treat standalone lint-staged config as active hook migration', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        devDependencies: { 'vite-plus': 'latest' },
      }),
    );
    fs.writeFileSync(path.join(tmpDir, 'lint-staged.config.mjs'), 'export default {};\n');

    expect(detectLegacyGitHooksMigrationCandidate(tmpDir)).toBe(false);
  });

  it('does not treat a passive .husky directory as active hook migration', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        devDependencies: { 'vite-plus': 'latest' },
      }),
    );
    fs.mkdirSync(path.join(tmpDir, '.husky'));

    expect(detectLegacyGitHooksMigrationCandidate(tmpDir)).toBe(false);
  });

  it('does not treat passive husky or lint-staged dependencies as active hook migration', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        devDependencies: {
          husky: '^9.1.7',
          'lint-staged': '^16.2.7',
          'vite-plus': 'latest',
        },
      }),
    );

    expect(detectLegacyGitHooksMigrationCandidate(tmpDir)).toBe(false);
  });
});

describe('Git hook setup policy', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-hook-policy-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each([
    ['prepare command', { scripts: { prepare: 'husky' } }],
    ['dependency', { devDependencies: { husky: '^9.1.7' } }],
  ])('preserves Husky detected from a %s', (_source, pkg) => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify(pkg));

    expect(preflightGitHooksSetup(tmpDir)).toContain('Detected Husky');
  });

  it('preserves a Husky directory even without package metadata', () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');
    fs.mkdirSync(path.join(tmpDir, '.husky'));

    expect(preflightGitHooksSetup(tmpDir)).toContain('Detected Husky');
  });

  it.each([
    ['lefthook.yml', 'lefthook'],
    ['.lefthook.toml', 'lefthook'],
    ['.config/lefthook.json', 'lefthook'],
    ['lefthook-local.yaml', 'lefthook'],
    ['.pre-commit-config.yaml', 'pre-commit'],
    ['prek.toml', 'prek'],
  ])('preserves a hook tool that only %s configures', (file, tool) => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');
    fs.mkdirSync(path.dirname(path.join(tmpDir, file)), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, file), '');

    expect(preflightGitHooksSetup(tmpDir)).toContain(`Detected ${tool} (${file})`);
    expect(installGitHooks(tmpDir, true)).toBe(false);
    expect(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8')).toBe('{}');
    expect(fs.existsSync(path.join(tmpDir, '.vite-hooks'))).toBe(false);
  });

  it('completes setup for project-owned Vite+ hooks next to a hook tool config', () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');
    fs.writeFileSync(path.join(tmpDir, '.pre-commit-config.yaml'), 'repos: []\n');
    fs.mkdirSync(path.join(tmpDir, '.vite-hooks'));
    fs.writeFileSync(path.join(tmpDir, '.vite-hooks', 'pre-commit'), 'npm test\n');

    expect(preflightGitHooksSetup(tmpDir)).toBeNull();
  });

  const writeProject = (viteConfig: string) => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      `import { defineConfig } from 'vite-plus';\n${viteConfig}`,
    );
  };

  const hooksPath = () =>
    spawnSync('git', ['config', '--get', 'core.hooksPath'], {
      cwd: tmpDir,
      encoding: 'utf8',
    }).stdout.trim();
  const writeScripts = (scripts: Record<string, string>) => {
    const pkg = JSON.stringify({
      scripts,
      devDependencies: { 'lint-staged': '^16.0.0' },
      'lint-staged': { '*.js': 'oxlint' },
    });
    fs.writeFileSync(path.join(tmpDir, 'package.json'), pkg);
    return pkg;
  };

  describe('with a staged block in the Vite config', () => {
    const RULES = "{ '*': 'vp check --fix' }";

    it.each([
      [
        'condition',
        `export default defineConfig({ staged: process.env.CI ? undefined : ${RULES} });`,
      ],
      ['variable', `const rules = ${RULES};\nexport default defineConfig({ staged: rules });`],
      [
        'shorthand property',
        "import { staged } from './staged.ts';\nexport default defineConfig({ staged });",
      ],
      ['call', 'export default defineConfig({ staged: createRules() });'],
      ['member of an object', 'export default defineConfig({ staged: shared.staged });'],
      ['literal without rules', 'export default defineConfig({ staged: undefined });'],
      ['empty object', 'export default defineConfig({ staged: {} });'],
      [
        'variable in one return',
        `export default defineConfig(({ mode }) => {
  if (mode === 'test') {
    return { staged: rules };
  }
  return { staged: ${RULES} };
});`,
      ],
      [
        'variable in an exported function',
        'export default function config() {\n  return { staged: rules };\n}',
      ],
      ['variable with CommonJS', 'module.exports = defineConfig({ staged: rules });'],
    ])('installs no hook if the value is a %s', (_name, viteConfig) => {
      writeProject(viteConfig);
      const before = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
      const report = createMigrationReport();

      expect(preflightGitHooksSetup(tmpDir)).toContain('`staged` in vite.config.ts');
      expect(installGitHooks(tmpDir, true, report)).toBe(false);
      expect(report.warnings).toEqual([expect.stringContaining('`staged` in vite.config.ts')]);
      expect(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8')).toBe('{}');
      expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toBe(before);
      expect(fs.existsSync(path.join(tmpDir, '.vite-hooks'))).toBe(false);
    });

    it.each([
      ['object', `export default defineConfig({ staged: ${RULES} });`],
      [
        'object with a type',
        `export default defineConfig({ staged: ${RULES} satisfies StagedConfig });`,
      ],
      ['object with a spread', `export default defineConfig({ staged: { ...shared } });`],
      [
        'function',
        "export default defineConfig({ staged: (files) => ['vp lint ' + files.join(' ')] });",
      ],
      [
        'object in an async function',
        `export default defineConfig(async () => ({ staged: ${RULES} }));`,
      ],
      [
        'object in each return',
        `export default defineConfig(({ mode }) => {
  if (mode === 'test') {
    return { staged: ${RULES} };
  }
  return { staged: ${RULES} };
});`,
      ],
      [
        'object next to a config without staged',
        `const base = defineConfig({ plugins: [] });
export default mergeConfig(base, defineConfig({ staged: ${RULES} }));`,
      ],
      [
        'object in the config, and a variable in another object',
        `const shared = { staged: rules };
export default defineConfig({ plugins: [{ config: () => ({ staged: rules }) }], staged: ${RULES} });`,
      ],
      [
        'object that a nested callback returns',
        `export default defineConfig(() =>
  import('./plugins.ts').then(({ plugins }) => {
    return { staged: ${RULES}, plugins };
  }),
);`,
      ],
    ])('installs the hook if the value is an %s', (_name, viteConfig) => {
      writeProject(viteConfig);

      expect(preflightGitHooksSetup(tmpDir)).toBeNull();
      expect(installGitHooks(tmpDir, true)).toBe(true);
      expect(fs.readFileSync(path.join(tmpDir, '.vite-hooks', 'pre-commit'), 'utf8')).toBe(
        'vp staged\n',
      );
    });

    it('completes the setup of existing Vite+ hooks with any value', () => {
      writeProject('export default defineConfig({ staged: createRules() });');
      fs.mkdirSync(path.join(tmpDir, '.vite-hooks'));
      fs.writeFileSync(path.join(tmpDir, '.vite-hooks', 'pre-commit'), 'npm test\n');

      expect(preflightGitHooksSetup(tmpDir)).toBeNull();
      expect(installGitHooks(tmpDir, true)).toBe(true);
    });

    describe('and a lifecycle script that runs vp config', () => {
      const UNCERTAIN = 'export default defineConfig({ staged: createRules() });';

      beforeEach(() => {
        execFileSync('git', ['init', '--template='], { cwd: tmpDir, stdio: 'ignore' });
        writeProject(UNCERTAIN);
      });

      it.each([
        [{ prepare: 'vp config --hooks-dir .vite-hooks && rt hook' }, '.vite-hooks/_'],
        [{ prepare: 'tsc -b && vp config' }, '.vite-hooks/_'],
        [{ postinstall: 'vp config || true' }, '.vite-hooks/_'],
        [{ prepare: 'vp config --hooks-dir .config/hooks && rt hook' }, '.config/hooks/_'],
      ])('installs only the dispatcher for %j', (scripts, target) => {
        const pkg = writeScripts(scripts);
        const report = createMigrationReport();

        expect(preflightGitHooksSetup(tmpDir)).toBeNull();
        expect(shouldSkipStagedMigrationForHooks(tmpDir, true)).toBe(true);
        expect(installGitHooks(tmpDir, true, report)).toBe(true);

        expect(hooksPath()).toBe(target);
        expect(fs.readdirSync(path.join(tmpDir, target, '..'))).toEqual(['_']);
        expect(report.gitHooksConfigured).toBe(true);
        expect(report.warnings).toEqual([]);
        expect(report.manualSteps).toEqual([expect.stringContaining('`staged` in vite.config.ts')]);
        expect(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8')).toBe(pkg);
        expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(UNCERTAIN);
      });

      it.each(['vp config --no-hooks', 'echo vp config', 'VP_GIT_HOOKS=0 vp config'])(
        'installs nothing for %j',
        (prepare) => {
          writeScripts({ prepare });

          expect(preflightGitHooksSetup(tmpDir)).toContain('`staged` in vite.config.ts');
          expect(installGitHooks(tmpDir, true, createMigrationReport())).toBe(false);
          expect(hooksPath()).toBe('');
          expect(fs.existsSync(path.join(tmpDir, '.vite-hooks'))).toBe(false);
        },
      );

      it('installs nothing after `vp hooks disable`', () => {
        writeScripts({ prepare: 'vp config && rt hook' });
        execFileSync('git', ['config', 'vp.hooks.disabled', 'true'], { cwd: tmpDir });
        const report = createMigrationReport();

        expect(installGitHooks(tmpDir, true, report)).toBe(false);
        expect(report.warnings).toEqual([expect.stringContaining('hooks disabled')]);
        expect(report.manualSteps).toEqual([]);
        expect(hooksPath()).toBe('');
        expect(fs.existsSync(path.join(tmpDir, '.vite-hooks'))).toBe(false);
      });

      it('completes the setup in the directory of --hooks-dir after an edit of the rules', () => {
        const pkg = JSON.stringify({ scripts: { prepare: 'vp config --hooks-dir .config/hooks' } });
        fs.writeFileSync(path.join(tmpDir, 'package.json'), pkg);
        expect(installGitHooks(tmpDir, true)).toBe(true);
        expect(isViteHooksSetupComplete(tmpDir)).toBe(true);

        const viteConfig = `export default { staged: ${RULES} };\n`;
        fs.writeFileSync(path.join(tmpDir, 'vite.config.ts'), viteConfig);
        const report = createMigrationReport();
        expect(isViteHooksSetupComplete(tmpDir)).toBe(false);
        expect(installGitHooks(tmpDir, true, report)).toBe(true);

        expect(report.warnings).toEqual([]);
        expect(hooksPath()).toBe('.config/hooks/_');
        expect(fs.readFileSync(path.join(tmpDir, '.config/hooks/pre-commit'), 'utf8')).toBe(
          'vp staged\n',
        );
        expect(fs.existsSync(path.join(tmpDir, '.vite-hooks'))).toBe(false);
        expect(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8')).toBe(pkg);
        expect(isViteHooksSetupComplete(tmpDir)).toBe(true);
      });

      it('completes the setup of existing hooks in the directory of --hooks-dir', () => {
        writeScripts({ prepare: 'vp config --hooks-dir .config/hooks' });
        fs.mkdirSync(path.join(tmpDir, '.config/hooks'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, '.config/hooks/pre-commit'), 'npm test\n');
        const report = createMigrationReport();

        expect(hasExistingViteHooksPolicy(tmpDir)).toBe(true);
        expect(installGitHooks(tmpDir, true, report)).toBe(true);

        expect(report.warnings).toEqual([]);
        expect(report.manualSteps).toEqual([]);
        expect(hooksPath()).toBe('.config/hooks/_');
        expect(fs.readFileSync(path.join(tmpDir, '.config/hooks/pre-commit'), 'utf8')).toBe(
          'npm test\n',
        );
      });

      it.each([
        ['.config/hooks', 'npm test\n'],
        ['.config/hooks', undefined],
        ['.vite-hooks', 'npm test\n'],
      ])('ignores the root in the workspace packages for %s with hook %j', (hooksDir, hook) => {
        writeScripts({ prepare: `vp config --hooks-dir ${hooksDir}` });
        if (hook) {
          fs.mkdirSync(path.join(tmpDir, hooksDir), { recursive: true });
          fs.writeFileSync(path.join(tmpDir, hooksDir, 'pre-commit'), hook);
        }
        const packages = [{ name: 'root', path: '.' }];

        // The second run finds the `core.hooksPath` of the first one.
        for (let run = 0; run < 2; run++) {
          expect(preflightGitHooksSetup(tmpDir, undefined, packages)).toBeNull();
          expect(installGitHooks(tmpDir, true, undefined, undefined, packages)).toBe(true);
          expect(hooksPath()).toBe(`${hooksDir}/_`);
        }
      });

      it.each([
        ['has no Vite+ dispatcher', '.config/hooks/_', '.config/hooks'],
        ['is not the directory of the script', '.other-hooks/_', '.other-hooks'],
      ])('keeps a hooks path that %s', (_name, configured, directory) => {
        writeScripts({ prepare: 'vp config --hooks-dir .config/hooks' });
        const isOther = directory === '.other-hooks';
        const dispatcher = path.join(tmpDir, configured, 'h');
        fs.mkdirSync(path.dirname(dispatcher), { recursive: true });
        fs.writeFileSync(dispatcher, isOther ? hookScript(directory) : '#!/bin/sh\n');
        execFileSync('git', ['config', 'core.hooksPath', configured], { cwd: tmpDir });

        expect(preflightGitHooksSetup(tmpDir)).toContain(
          `core.hooksPath is already set to "${configured}"`,
        );
        expect(installGitHooks(tmpDir, true, createMigrationReport())).toBe(false);
        expect(fs.readdirSync(path.join(tmpDir, configured))).toEqual(['h']);
      });

      it.each(['../hooks', '/hooks', '.'])('installs nothing in %j', (hooksDir) => {
        writeScripts({ prepare: `vp config --hooks-dir ${hooksDir}` });

        expect(preflightGitHooksSetup(tmpDir)).toContain('`staged` in vite.config.ts');
        expect(installGitHooks(tmpDir, true, createMigrationReport())).toBe(false);
        expect(hooksPath()).toBe('');
      });

      it('installs nothing outside a Git repository', () => {
        writeScripts({ prepare: 'vp config' });
        fs.rmSync(path.join(tmpDir, '.git'), { recursive: true });

        expect(preflightGitHooksSetup(tmpDir)).toContain('`staged` in vite.config.ts');
        expect(installGitHooks(tmpDir, true, createMigrationReport())).toBe(false);
        expect(fs.existsSync(path.join(tmpDir, '.vite-hooks'))).toBe(false);
      });
    });

    it('installs the hook after a merge of lint-staged rules into a shared config', () => {
      writeProject(
        `const shared = defineConfig({ plugins: [] });
export default defineConfig(() => ({ ...shared, build: {} }));`,
      );
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          devDependencies: { 'lint-staged': '^16.0.0' },
          'lint-staged': { '*.js': 'vp lint' },
        }),
      );

      expect(shouldSkipStagedMigrationForHooks(tmpDir, true)).toBe(false);
      expect(mergeStagedConfigToViteConfig(tmpDir, { '*.js': 'vp lint' }, true)).toBe(true);
      expect(preflightGitHooksSetup(tmpDir)).toBeNull();
    });

    it('keeps lint-staged if the value is a variable', () => {
      writeProject(`const rules = ${RULES};\nexport default defineConfig({ staged: rules });`);
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          devDependencies: { 'lint-staged': '^16.0.0', oxlint: '^1.0.0' },
          'lint-staged': { '*.js': 'oxlint' },
        }),
      );

      expect(shouldSkipStagedMigrationForHooks(tmpDir, true)).toBe(true);
    });
  });

  it('does not mutate a detected Husky setup', () => {
    const packageJson = JSON.stringify({
      scripts: { prepare: 'husky' },
      devDependencies: { husky: '^9.1.7' },
    });
    fs.writeFileSync(path.join(tmpDir, 'package.json'), packageJson);
    fs.mkdirSync(path.join(tmpDir, '.husky'));
    fs.writeFileSync(path.join(tmpDir, '.husky', 'pre-commit'), 'npm test\n');

    expect(installGitHooks(tmpDir, true)).toBe(false);
    expect(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8')).toBe(packageJson);
    expect(fs.readFileSync(path.join(tmpDir, '.husky', 'pre-commit'), 'utf8')).toBe('npm test\n');
    expect(fs.existsSync(path.join(tmpDir, '.vite-hooks'))).toBe(false);
  });

  it('preserves existing project-owned Vite+ hooks and staged tooling', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        devDependencies: { 'lint-staged': '^16.2.7' },
        'lint-staged': { '*.ts': 'eslint --fix' },
      }),
    );
    fs.mkdirSync(path.join(tmpDir, '.vite-hooks'));
    fs.writeFileSync(path.join(tmpDir, '.vite-hooks', 'pre-commit'), 'npm test\n');

    expect(hasExistingViteHooksPolicy(tmpDir)).toBe(true);
    expect(installGitHooks(tmpDir, true)).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, '.vite-hooks', 'pre-commit'), 'utf8')).toBe(
      'npm test\n',
    );
    expect(fs.existsSync(path.join(tmpDir, 'vite.config.ts'))).toBe(false);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['scripts', 'prepare'], 'vp config');
    expect(pkg).toHaveProperty(['devDependencies', 'lint-staged'], '^16.2.7');
    expect(pkg['lint-staged']).toEqual({ '*.ts': 'eslint --fix' });
  });

  it('keeps a runtime oxfmt command when installing hooks from package.json lint-staged', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        dependencies: { oxfmt: '*' },
        devDependencies: { 'lint-staged': '^16.2.7' },
        'lint-staged': { '*.ts': 'oxfmt', '*.js': 'oxlint --fix' },
      }),
    );

    expect(installGitHooks(tmpDir, true)).toBe(true);
    const viteConfig = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toContain('"*.ts": "oxfmt"');
    expect(viteConfig).toContain('"*.js": "vp lint --fix"');
  });

  it('moves a standalone .lintstagedrc.json into staged when installing hooks', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        devDependencies: { 'lint-staged': '^16.2.7', 'vite-plus': 'latest' },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.lintstagedrc.json'),
      JSON.stringify({ '*.ts': 'eslint --fix' }),
    );

    expect(installGitHooks(tmpDir, true)).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.lintstagedrc.json'))).toBe(false);
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
      '"*.ts": "eslint --fix"',
    );
    expect(fs.readFileSync(path.join(tmpDir, '.vite-hooks', 'pre-commit'), 'utf8')).toBe(
      'vp staged\n',
    );
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(fixtureObject(pkg, 'devDependencies')['lint-staged']).toBeUndefined();
  });

  it('reports a retained lint-staged JSON during verbose hook setup', () => {
    writePkgAt(tmpDir, { name: 'app', devDependencies: { 'vite-plus': 'latest' } });
    fs.writeFileSync(path.join(tmpDir, '.lintstagedrc.json'), '{"*.ts":"node --version"}');
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      `import rules from './.lintstagedrc.json' with { type: 'json' };
export default { define: { RULES: JSON.stringify(rules) } };
`,
    );
    const info = vi.spyOn(promptLog, 'info').mockImplementation(() => undefined);
    try {
      expect(installGitHooks(tmpDir)).toBe(true);
      expect(info).toHaveBeenCalledWith(
        expect.stringMatching(
          /Preserved .*\.lintstagedrc\.json because vite\.config\.ts imports it/,
        ),
      );
    } finally {
      info.mockRestore();
    }
  });

  it.each(['package.json', '.lintstagedrc.json'])(
    'rewrites a lint-staged script when moving rules from %s',
    (source) => {
      const rules = { '*.ts': 'eslint --fix' };
      const pkgPath = writePkgAt(tmpDir, {
        scripts: { 'check-staged': 'lint-staged' },
        devDependencies: { 'lint-staged': '^16.2.7', 'vite-plus': 'latest' },
        ...(source === 'package.json' && { 'lint-staged': rules }),
      });
      if (source !== 'package.json') {
        fs.writeFileSync(path.join(tmpDir, source), JSON.stringify(rules));
      }

      expect(installGitHooks(tmpDir, true)).toBe(true);
      const pkg = readJson(pkgPath);
      expect(pkg).toHaveProperty(['scripts', 'check-staged'], 'vp staged');
      expect(pkg['lint-staged']).toBeUndefined();
      expect(fixtureObject(pkg, 'devDependencies')['lint-staged']).toBeUndefined();
      expect(fs.existsSync(path.join(tmpDir, '.lintstagedrc.json'))).toBe(false);
      expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
        '"*.ts": "eslint --fix"',
      );
    },
  );

  it.each([
    ['object', `export default { staged: { '*.md': 'vp fmt' } };\n`],
    ['function', `export default () => ({ staged: { '*.md': 'vp fmt' } });\n`],
  ])('keeps package.json rules when an exported %s already has staged rules', (_, viteConfig) => {
    const pkg = {
      scripts: { 'check-staged': 'lint-staged' },
      devDependencies: { 'lint-staged': '^16.2.7', 'vite-plus': 'latest' },
      'lint-staged': { '*.ts': 'vp check --fix' },
    };
    const pkgPath = writePkgAt(tmpDir, pkg);
    const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
    fs.writeFileSync(viteConfigPath, viteConfig);
    const report = createMigrationReport();

    expect(installGitHooks(tmpDir, true, report)).toBe(false);
    expect(report.warnings).toEqual([expect.stringContaining('Merge the rules manually')]);
    expect(readJson(pkgPath)).toEqual(pkg);
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(viteConfig);
    expect(fs.existsSync(path.join(tmpDir, '.vite-hooks'))).toBe(false);
  });

  it.each([
    'lint-staged --config docs.json',
    'npm run staged -- --config docs.json',
    'pnpm staged --config docs.json',
    'CI=true npm run checks -- --config docs.json',
    'lint-staged.cmd --config docs.json',
  ])('keeps package.json rules when a script needs %s', (docs) => {
    const pkg = {
      scripts: { staged: 'lint-staged', checks: 'npm run staged --', docs },
      devDependencies: { 'lint-staged': '^16.2.7', 'vite-plus': 'latest' },
      'lint-staged': { '*.ts': 'eslint --fix' },
    };
    const pkgPath = writePkgAt(tmpDir, pkg);
    const report = createMigrationReport();

    expect(installGitHooks(tmpDir, true, report)).toBe(false);
    expect(report.warnings.join(' ')).toContain('lint-staged');
    expect(readJson(pkgPath)).toEqual(pkg);
    expect(fs.existsSync(path.join(tmpDir, 'vite.config.ts'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, '.vite-hooks'))).toBe(false);
  });

  it('distinguishes lint-staged filenames and argument-free script calls from conflicts', () => {
    const pkgPath = writePkgAt(tmpDir, {
      scripts: {
        staged: 'lint-staged',
        check: 'npm run staged && npm run test -- --run',
        test: 'vitest run lint-staged.test.ts',
      },
      'lint-staged': { '*.ts': 'eslint --fix' },
      devDependencies: { 'lint-staged': '^16.2.7', 'vite-plus': 'latest' },
    });

    expect(installGitHooks(tmpDir, true)).toBe(true);
    expect(readJson(pkgPath).scripts).toMatchObject({
      staged: 'vp staged',
      check: 'npm run staged && npm run test -- --run',
      test: 'vitest run lint-staged.test.ts',
    });
  });

  it.each([
    { layout: 'standalone', imported: true },
    { layout: 'monorepo root', imported: true },
    { layout: 'standalone', imported: false },
  ])('migrates $layout lint-staged JSON (imported: $imported)', ({ layout, imported }) => {
    writePkgAt(tmpDir, {
      name: 'app',
      private: true,
      type: 'module',
      devDependencies: { 'lint-staged': '^16.2.7', vite: '^8.0.0' },
    });
    const configPath = path.join(tmpDir, '.lintstagedrc.json');
    const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
    const rules = '{"*.ts":"oxlint --fix"}';
    fs.writeFileSync(configPath, rules);
    fs.writeFileSync(
      viteConfigPath,
      imported
        ? `import rules from './.lintstagedrc.json' with { type: 'json' };
export default { define: { RULES: JSON.stringify(rules) } };
`
        : 'export default {};\n',
    );
    const report = createMigrationReport();
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);

    if (layout === 'monorepo root') {
      writePkgAt(path.join(tmpDir, 'packages', 'child'), { name: 'child' });
      fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
      workspaceInfo.isMonorepo = true;
      workspaceInfo.workspacePatterns = ['packages/*'];
      workspaceInfo.packages = [{ name: 'child', path: 'packages/child' }];
      rewriteMonorepo(workspaceInfo, false, true, report);
    } else {
      rewriteStandaloneProject(tmpDir, workspaceInfo, false, true, report);
    }

    const remainingRules = fs.existsSync(configPath)
      ? fs.readFileSync(configPath, 'utf8')
      : undefined;
    expect(remainingRules).toBe(imported ? rules : undefined);
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toContain('"*.ts": "vp lint --fix"');
    expect(report.preservedLintStagedConfig).toEqual(
      imported ? { configPath, viteConfigPath } : undefined,
    );
  });

  it.each([
    {
      reason: 'both root JSON configs exist',
      file: '.lintstagedrc',
      content: '{"*.md":"prettier --write"}',
    },
    {
      reason: 'a workspace package has its own config',
      file: 'packages/web/.lintstagedrc.json',
      content: '{"*.ts":"eslint --fix"}',
    },
    {
      reason: 'a subdirectory outside workspace packages has its own config',
      file: 'src/.lintstagedrc.json',
      content: '{"*.ts":"tsc --noEmit"}',
    },
    {
      reason: 'a nested YAML manifest defines lint-staged rules',
      file: 'docs/package.yaml',
      content: 'lint-staged:\n  "*.md": prettier --check\n',
    },
    {
      reason: 'a script imports lint-staged',
      script: 'node -e "require(\'lint-staged\')"',
    },
    {
      reason: 'a script selects another config',
      script: 'lint-staged --config checks.json',
      file: 'checks.json',
      content: '{"*.md":"prettier --check"}',
    },
  ])('keeps a standalone lint-staged config when $reason', ({ file, content, script }) => {
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    const pkg = {
      scripts: { 'check-staged': script ?? 'lint-staged' },
      devDependencies: { 'lint-staged': '^16.2.7', 'vite-plus': 'latest' },
    };
    const pkgPath = writePkgAt(tmpDir, pkg);
    writePkgAt(path.join(tmpDir, 'packages', 'web'), { name: 'web' });
    fs.writeFileSync(path.join(tmpDir, '.lintstagedrc.json'), '{"*.ts":"eslint --fix"}');
    if (file && content) {
      const filePath = path.join(tmpDir, file);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content);
    }

    const report = createMigrationReport();
    expect(
      installGitHooks(tmpDir, true, report, undefined, [
        { name: 'root', path: '.' },
        { name: 'web', path: 'packages/web' },
      ]),
    ).toBe(false);
    expect(report.gitHooksConfigured).toBe(false);
    expect(report.warnings.join(' ')).toContain('lint-staged');
    expect(readJson(pkgPath)).toEqual(pkg);
    expect(fs.existsSync(path.join(tmpDir, '.lintstagedrc.json'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'vite.config.ts'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, '.vite-hooks'))).toBe(false);
  });

  it.each([
    ['a .gitkeep file', '.gitkeep', 'file'],
    ['a README file', 'README.md', 'file'],
    ['an unrelated helper directory', 'helpers', 'directory'],
  ])('does not treat %s as an existing hook policy', (_description, entryName, entryType) => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        devDependencies: { 'lint-staged': '^16.2.7' },
        'lint-staged': { '*.ts': 'eslint --fix' },
      }),
    );
    const hooksDir = path.join(tmpDir, '.vite-hooks');
    fs.mkdirSync(hooksDir);
    const entryPath = path.join(hooksDir, entryName);
    if (entryType === 'directory') {
      fs.mkdirSync(entryPath);
    } else {
      fs.writeFileSync(entryPath, 'placeholder\n');
    }

    expect(hasExistingViteHooksPolicy(tmpDir)).toBe(false);
    expect(installGitHooks(tmpDir, true)).toBe(true);
    expect(fs.readFileSync(path.join(hooksDir, 'pre-commit'), 'utf8')).toBe('vp staged\n');
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
      '"*.ts": "eslint --fix"',
    );
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(fixtureObject(pkg, 'devDependencies')['lint-staged']).toBeUndefined();
    expect(pkg['lint-staged']).toBeUndefined();
  });

  it('does not classify a hook-named directory as policy or overwrite it', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        devDependencies: { 'lint-staged': '^16.2.7' },
        'lint-staged': { '*.ts': 'eslint --fix' },
      }),
    );
    const hookPath = path.join(tmpDir, '.vite-hooks', 'pre-commit');
    fs.mkdirSync(hookPath, { recursive: true });

    expect(hasExistingViteHooksPolicy(tmpDir)).toBe(false);
    expect(preflightGitHooksSetup(tmpDir)).toContain('is not a regular file');
    expect(installGitHooks(tmpDir, true)).toBe(false);
    expect(fs.statSync(hookPath).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'vite.config.ts'))).toBe(false);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'lint-staged'], '^16.2.7');
    expect(pkg['lint-staged']).toEqual({ '*.ts': 'eslint --fix' });
  });

  it('preserves staged config before a create-style standalone rewrite with Husky', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        scripts: { prepare: 'husky' },
        devDependencies: { husky: '^9.1.7', 'lint-staged': '^16.2.7', vite: '^7.0.0' },
        'lint-staged': { '*.ts': 'eslint --fix' },
      }),
    );
    fs.mkdirSync(path.join(tmpDir, '.husky'));
    fs.writeFileSync(path.join(tmpDir, '.husky', 'pre-commit'), 'npx lint-staged\n');
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);

    const skipStagedMigration = shouldSkipStagedMigrationForHooks(
      tmpDir,
      true,
      workspaceInfo.packageManager,
    );
    rewriteStandaloneProject(tmpDir, workspaceInfo, skipStagedMigration, true);

    expect(skipStagedMigration).toBe(true);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'lint-staged'], '^16.2.7');
    expect(pkg['lint-staged']).toEqual({ '*.ts': 'eslint --fix' });
    expect(fs.readFileSync(path.join(tmpDir, '.husky', 'pre-commit'), 'utf8')).toBe(
      'npx lint-staged\n',
    );
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).not.toContain('staged:');
  });

  it('migrates staged config after create establishes a nested Git root', () => {
    const projectPath = path.join(tmpDir, 'nested-project');
    fs.mkdirSync(projectPath);
    fs.writeFileSync(
      path.join(projectPath, 'package.json'),
      JSON.stringify({
        devDependencies: { 'lint-staged': '^16.2.7', vite: '^7.0.0' },
      }),
    );
    fs.writeFileSync(
      path.join(projectPath, '.lintstagedrc.json'),
      JSON.stringify({ '*.ts': 'eslint --fix' }),
    );
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });

    expect(shouldSkipStagedMigrationForHooks(projectPath, true, PackageManager.pnpm)).toBe(true);

    execFileSync('git', ['init'], { cwd: projectPath, stdio: 'ignore' });
    const skipStagedMigration = shouldSkipStagedMigrationForHooks(
      projectPath,
      true,
      PackageManager.pnpm,
    );
    rewriteStandaloneProject(
      projectPath,
      makeWorkspaceInfo(projectPath, PackageManager.pnpm),
      skipStagedMigration,
      true,
    );

    expect(skipStagedMigration).toBe(false);
    expect(fs.existsSync(path.join(projectPath, '.lintstagedrc.json'))).toBe(false);
    expect(fs.readFileSync(path.join(projectPath, 'vite.config.ts'), 'utf8')).toContain(
      '"*.ts": "eslint --fix"',
    );
  });

  it('preserves staged config before a create-style monorepo rewrite with a Vite+ hook', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'root',
        private: true,
        workspaces: ['packages/*'],
        devDependencies: { 'lint-staged': '^16.2.7' },
        'lint-staged': { '*.ts': 'eslint --fix' },
      }),
    );
    const appDir = path.join(tmpDir, 'packages', 'app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'app', devDependencies: { vite: '^7.0.0' } }),
    );
    fs.mkdirSync(path.join(tmpDir, '.vite-hooks'));
    fs.writeFileSync(path.join(tmpDir, '.vite-hooks', 'pre-commit'), 'npx lint-staged\n');
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.workspacePatterns = ['packages/*'];
    workspaceInfo.packages = [{ name: 'app', path: 'packages/app' }];

    const skipStagedMigration = shouldSkipStagedMigrationForHooks(
      tmpDir,
      true,
      workspaceInfo.packageManager,
    );
    rewriteMonorepo(workspaceInfo, skipStagedMigration, true);

    expect(skipStagedMigration).toBe(true);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'lint-staged'], '^16.2.7');
    expect(pkg['lint-staged']).toEqual({ '*.ts': 'eslint --fix' });
    expect(fs.readFileSync(path.join(tmpDir, '.vite-hooks', 'pre-commit'), 'utf8')).toBe(
      'npx lint-staged\n',
    );
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).not.toContain('staged:');
  });

  it('preserves staged config when a workspace package owns Husky hooks', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
    );
    const appDir = path.join(tmpDir, 'packages', 'app');
    fs.mkdirSync(path.join(appDir, '.husky'), { recursive: true });
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({
        name: 'app',
        scripts: { prepare: 'husky' },
        devDependencies: {
          husky: '^9.1.7',
          'lint-staged': '^16.2.7',
          vite: '^7.0.0',
        },
        'lint-staged': { '*.ts': 'eslint --fix' },
      }),
    );
    fs.writeFileSync(path.join(appDir, '.husky', 'pre-commit'), 'npx lint-staged\n');
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.workspacePatterns = ['packages/*'];
    workspaceInfo.packages = [{ name: 'app', path: 'packages/app' }];

    expect(
      preflightGitHooksSetup(tmpDir, workspaceInfo.packageManager, workspaceInfo.packages),
    ).toContain('Husky in workspace package "packages/app"');
    const skipStagedMigration = shouldSkipStagedMigrationForHooks(
      tmpDir,
      true,
      workspaceInfo.packageManager,
      workspaceInfo.packages,
    );
    rewriteMonorepo(workspaceInfo, skipStagedMigration, true);

    expect(skipStagedMigration).toBe(true);
    const pkg = readJson(path.join(appDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'husky'], '^9.1.7');
    expect(pkg).toHaveProperty(['devDependencies', 'lint-staged'], '^16.2.7');
    expect(pkg['lint-staged']).toEqual({ '*.ts': 'eslint --fix' });
    expect(fs.readFileSync(path.join(appDir, '.husky', 'pre-commit'), 'utf8')).toBe(
      'npx lint-staged\n',
    );
    expect(installGitHooks(tmpDir, true, undefined, workspaceInfo, workspaceInfo.packages)).toBe(
      false,
    );
    expect(fs.existsSync(path.join(tmpDir, '.vite-hooks'))).toBe(false);
  });

  it('disables migration-time hook setup when a workspace package owns hooks', async () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');
    const appDir = path.join(tmpDir, 'packages', 'app');
    fs.mkdirSync(path.join(appDir, '.husky'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'app' }));

    const plan = await collectMigrationSetupPlan(
      tmpDir,
      PackageManager.pnpm,
      { interactive: false, hooks: true, agent: false, editor: false },
      [{ name: 'app', path: 'packages/app' }],
      false,
    );

    expect(plan.shouldSetupHooks).toBe(false);
  });

  it('preserves staged config for a package created inside an existing monorepo', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'app',
        devDependencies: { 'lint-staged': '^16.2.7', vite: '^7.0.0' },
        'lint-staged': { '*.ts': 'eslint --fix' },
      }),
    );

    const skipStagedMigration = shouldSkipStagedMigrationForHooks(
      tmpDir,
      false,
      PackageManager.pnpm,
    );
    rewriteMonorepoProject(tmpDir, PackageManager.pnpm, { skipStagedMigration, silent: true });

    expect(skipStagedMigration).toBe(true);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg).toHaveProperty(['devDependencies', 'lint-staged'], '^16.2.7');
    expect(pkg['lint-staged']).toEqual({ '*.ts': 'eslint --fix' });
    expect(fs.existsSync(path.join(tmpDir, 'vite.config.ts'))).toBe(false);
  });

  it('creates the default staged workflow only when no hook policy exists', () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');

    expect(installGitHooks(tmpDir, true)).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, '.vite-hooks', 'pre-commit'), 'utf8')).toBe(
      'vp staged\n',
    );
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
      '"*": "vp check --fix"',
    );
  });

  it.each([
    ['a config', true, {}, '{ fmt: {} }', true],
    ['a script', false, { format: 'npx prettier --write .' }, '{}', true],
    ['a quoted command', false, { dev: 'concurrently "prettier@3 -w ." vite' }, '{}', true],
    ['neither', false, null, '{}', false],
    ['Oxfmt formats the project', true, { format: 'vp fmt src' }, '{}', false],
    ['Oxfmt runs without Vite+', true, { format: 'pnpm exec oxfmt' }, '{}', false],
    ['fmt settings', true, {}, '{ fmt: { semi: false } }', false],
    ['check settings', true, {}, '{ "check": { lint: false } }', false],
    ['spread check settings', true, {}, '{ ...{ check: { lint: false } } }', false],
    ['settings from another file', true, {}, '{ ...shared }', false],
    ['a check without Oxfmt', true, { lint: 'vp check --no-fmt && vp build' }, '{}', true],
    ['a second check with Oxfmt', true, { lint: 'vp check --no-fmt && vp check' }, '{}', false],
    ['a quoted check', true, { lint: 'concurrently "vp check" "vp check --no-fmt"' }, '{}', false],
    ['a task with Oxfmt', true, {}, "{ run: { tasks: { format: { command: 'vp fmt' } } } }", false],
    ['a comment about Oxfmt', true, {}, "{ /* TODO: migrate to oxfmt, run 'vp fmt' */ }", true],
    ['Oxfmt for another directory', true, { docs: 'vp -C docs fmt' }, '{}', true],
    [
      'a script next to fmt settings',
      true,
      { fmt: 'prettier -w .' },
      '{ fmt: { semi: true } }',
      true,
    ],
    [
      'a script next to imported settings',
      false,
      { fmt: 'prettier -w .' },
      '{ fmt: shared }',
      true,
    ],
    ['a script next to check settings', true, { fmt: 'prettier -w .' }, '{ check: {} }', false],
    ['a task', false, {}, "{ run: { tasks: { fmt: { command: 'prettier -w .' } } } }", true],
    [
      'a script next to a task with Oxfmt',
      true,
      { docs: 'prettier -w docs' },
      "{ run: { tasks: { fmt: { command: 'vp fmt' } } } }",
      false,
    ],
  ])('sets --no-fmt in the hook if Prettier stays: %s', (_, hasFile, scripts, config, noFmt) => {
    writePkgAt(tmpDir, { scripts, devDependencies: { prettier: '^3.0.0' } });
    const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
    fs.writeFileSync(
      viteConfigPath,
      `import shared from './shared.ts';\nexport default ${config};\n`,
    );
    if (hasFile) {
      fs.writeFileSync(path.join(tmpDir, '.prettierrc.yaml'), 'semi: false\n');
    }

    expect(installGitHooks(tmpDir, true)).toBe(true);
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toContain(
      `"*": "vp check --fix${noFmt ? ' --no-fmt' : ''}"`,
    );
  });

  it.each([
    ['sets --no-fmt', 'prettierConfigKept', {}, 'vp check --fix --no-fmt'],
    ['keeps formatting', 'prettierConfigKept', { format: 'vp fmt' }, 'vp check --fix'],
    ['keeps formatting', 'prettierConfigKept', { format: 'npx oxfmt' }, 'vp check --fix'],
    [
      'sets --no-fmt',
      'prettierMigrated',
      { format: 'prettier --write --check-ignore-pragma .' },
      'vp check --fix --no-fmt',
    ],
    [
      'keeps formatting',
      'prettierMigrated',
      { check: 'prettier --check --check-ignore-pragma .' },
      'vp check --fix',
    ],
  ] as const)('%s in the hook after a migration with %s and %o', (_, outcome, scripts, command) => {
    writePkgAt(tmpDir, { scripts, devDependencies: { prettier: '^3.0.0' } });
    fs.writeFileSync(path.join(tmpDir, '.prettierrc.json'), '{ "semi": false }');
    const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
    fs.writeFileSync(viteConfigPath, 'export default { fmt: { singleQuote: true } };\n');
    const report = createMigrationReport();
    report[outcome] = true;

    expect(installGitHooks(tmpDir, true, report)).toBe(true);
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toContain(`"*": "${command}"`);
  });

  it.each([
    'vp fmt src',
    'vp format src',
    'vp -C . fmt src',
    'vp -C . check',
    'concurrently "oxfmt" "oxlint"',
  ])('keeps formatting in the hook if a script runs `%s`', (format) => {
    writePkgAt(tmpDir, {
      scripts: { format, docs: 'prettier --write docs' },
      devDependencies: { prettier: '^3.0.0' },
    });
    const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
    fs.writeFileSync(viteConfigPath, 'export default { fmt: { singleQuote: true } };\n');
    const report = createMigrationReport();
    report.prettierConfigKept = true;

    expect(installGitHooks(tmpDir, true, report)).toBe(true);
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toContain('"*": "vp check --fix"');
  });

  it('keeps formatting in the hook after `vp create` converted the Prettier config', () => {
    writePkgAt(tmpDir, { scripts: { format: 'npx prettier --write .' } });

    expect(installGitHooks(tmpDir, true, undefined, undefined, [], true)).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
      '"*": "vp check --fix"',
    );
  });

  it('keeps formatting in the hook for a Prettier config without the package', () => {
    writePkgAt(tmpDir, {});
    fs.writeFileSync(path.join(tmpDir, '.prettierrc.yaml'), 'semi: false\n');
    // A workspace package can have it.
    const report = createMigrationReport();
    report.prettierConfigKept = true;

    expect(installGitHooks(tmpDir, true, report)).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
      '"*": "vp check --fix"',
    );
  });
});

describe('collectMigrationSetupPlan ESLint gating', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-setup-plan-eslint-'));
    writePkgAt(tmpDir, { name: 'x', devDependencies: { eslint: '9' } });
    // Flat config so detectEslintProject reports a migratable ESLint setup.
    fs.writeFileSync(path.join(tmpDir, 'eslint.config.js'), 'export default [];\n');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const baseOptions = {
    interactive: false,
    hooks: false,
    agent: false as const,
    editor: false as const,
  };

  it.each([
    [false, false],
    [true, true],
  ])(
    'includeEslint=%s -> migrateEslint=%s (ESLint config present)',
    async (includeEslint, expected) => {
      const plan = await collectMigrationSetupPlan(
        tmpDir,
        PackageManager.pnpm,
        { ...baseOptions },
        undefined,
        includeEslint,
      );
      expect(plan.migrateEslint).toBe(expected);
    },
  );
});

describe('collectMigrationSetupPlan editor conflicts', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-setup-plan-editor-'));
    writePkgAt(tmpDir, { name: 'x' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('explains the Zed fix-all move before planning a merge', async () => {
    fs.mkdirSync(path.join(tmpDir, '.zed'));
    fs.writeFileSync(path.join(tmpDir, '.zed', 'settings.json'), '{}');
    const prompts = await import('@voidzero-dev/vite-plus-prompts');
    const select = vi.spyOn(prompts, 'select').mockResolvedValue('merge');

    const plan = await collectMigrationSetupPlan(
      tmpDir,
      PackageManager.pnpm,
      { interactive: true, hooks: false, agent: false, editor: 'zed' },
      undefined,
      false,
    );

    expect(select).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringMatching(
          /old default Oxlint action before Oxfmt.*Custom formatter sequences stay unchanged/,
        ),
        initialValue: 'skip',
      }),
    );
    expect(plan.editorConflictDecisions.get('settings.json')).toBe('merge');
  });

  it('skips (never overwrites) existing non-JSON jetbrains files, only merges JSON-like ones', async () => {
    fs.mkdirSync(path.join(tmpDir, '.idea'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.idea', 'externalDependencies.xml'),
      '<project version="4"><component name="Custom"/></project>',
    );
    fs.writeFileSync(path.join(tmpDir, '.idea', 'workspace.xml'), '<project version="4"/>');

    const plan = await collectMigrationSetupPlan(
      tmpDir,
      PackageManager.pnpm,
      {
        interactive: false,
        hooks: false,
        agent: false as const,
        editor: 'jetbrains',
      },
      undefined,
      false,
    );

    expect(plan.editorConflictDecisions.get('externalDependencies.xml')).toBe('skip');
    expect(plan.editorConflictDecisions.get('workspace.xml')).toBe('skip');
  });
});

// Counts the reads of each file through `fs.readFileSync` while `run()`
// executes. Returns the counts of each group of files in ascending order,
// because the order of a directory listing depends on the file system.
function countSourceFileReads(groups: Array<Array<string>>, run: () => void): Array<Array<number>> {
  const reads = vi.spyOn(fs, 'readFileSync');
  run();
  const counts = new Map<unknown, number>();
  for (const [file] of reads.mock.calls) {
    counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  reads.mockRestore();
  return groups.map((files) =>
    files.map((file) => counts.get(file) ?? 0).toSorted((a, b) => a - b),
  );
}

function writeSourceFiles(dir: string, fileCount: number): Array<string> {
  const srcDir = path.join(dir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  const sourceFiles: Array<string> = [];
  for (let index = 0; index < fileCount; index++) {
    const filePath = path.join(srcDir, `mod-${index}.ts`);
    fs.writeFileSync(filePath, `export const value${index} = ${index};\n`);
    sourceFiles.push(filePath);
  }
  return sourceFiles;
}

describe('source-tree scan read amplification (#2420)', () => {
  // Matches browser mode, the Playwright provider, and the retained `vitest`
  // module signal. Does not match the WebdriverIO provider.
  const PLAYWRIGHT_SETUP_SOURCE = [
    "import { playwright } from '@vitest/browser-playwright';",
    '',
    "declare module 'vitest/config' {",
    '  interface ProvidedContext {',
    '    port: number;',
    '  }',
    '}',
    '',
    'export const provider = playwright();',
    '',
  ].join('\n');

  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-scan-reads-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // No file matches a source signal, and no dependency or tsconfig file settles
  // a signal without a scan. Each signal reader thus scans to the last file.
  function writeFullMissProject(fileCount: number): Array<string> {
    writePkgAt(tmpDir, { name: 'scan-reads', devDependencies: { vite: '^7.0.0' } });
    return writeSourceFiles(tmpDir, fileCount);
  }

  // The same full-miss sources in the workspace root and in two packages.
  function writeFullMissMonorepo(fileCount: number, rootDevDependencies: Record<string, string>) {
    const packages = ['a', 'b'].map((name) => ({ name, path: `packages/${name}` }));
    writePkgAt(tmpDir, { name: 'scan-reads', private: true, devDependencies: rootDevDependencies });
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
    const rootFiles = writeSourceFiles(tmpDir, fileCount);
    const packageFiles = packages.map((pkg) => {
      const dir = path.join(tmpDir, pkg.path);
      writePkgAt(dir, { name: pkg.name, devDependencies: { vite: '^7.0.0' } });
      return writeSourceFiles(dir, fileCount);
    });
    return {
      workspace: {
        ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
        isMonorepo: true,
        workspacePatterns: ['packages/*'],
        packages,
      },
      sourceFiles: [...rootFiles, ...packageFiles.flat()],
      packageFiles,
    };
  }

  it('reads each source file once during a standalone migration', () => {
    const sourceFiles = writeFullMissProject(3);
    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);

    const [reads] = countSourceFileReads([sourceFiles], () => {
      rewriteStandaloneProject(tmpDir, workspaceInfo, true, true);
    });

    expect(reads).toEqual([1, 1, 1]);
  });

  it('reads each source file once per phase during a monorepo migration', () => {
    const { workspace, sourceFiles } = writeFullMissMonorepo(3, { vite: '^7.0.0' });

    const [reads] = countSourceFileReads([sourceFiles], () => {
      rewriteMonorepo(workspace, true, true);
    });

    // One read for the workspace-wide decisions, and one read after the config
    // merge of each package.
    expect(reads).toEqual(sourceFiles.map(() => 2));
  });

  it('stops the scan of a package at the file that settles the signals in use', () => {
    const { workspace, packageFiles } = writeFullMissMonorepo(3, { vite: '^7.0.0' });
    for (const file of packageFiles.flat()) {
      fs.writeFileSync(file, PLAYWRIGHT_SETUP_SOURCE);
    }

    const reads = countSourceFileReads(packageFiles, () => {
      rewriteMonorepo(workspace, true, true);
    });

    // The workspace-wide decisions look for the WebdriverIO provider, which no
    // file matches, so they read each file once. A package rewrite does not
    // look for it, so its scan stops after the first file.
    expect(reads).toEqual([
      [1, 1, 2],
      [1, 1, 2],
    ]);
  });

  it('does not scan for a signal that a dependency declaration settles', () => {
    const { workspace, packageFiles } = writeFullMissMonorepo(3, {
      vite: '^7.0.0',
      webdriverio: '^9.0.0',
      '@vitest/browser-webdriverio': '^4.0.0',
    });
    for (const file of packageFiles.flat()) {
      fs.writeFileSync(file, PLAYWRIGHT_SETUP_SOURCE);
    }

    const reads = countSourceFileReads(packageFiles, () => {
      rewriteMonorepo(workspace, true, true);
    });

    // The root declares the WebdriverIO provider, so no decision looks for it in
    // the source. The scans of the two phases stop after the first file.
    expect(reads).toEqual([
      [0, 0, 2],
      [0, 0, 2],
    ]);
  });

  it('checks nested tsconfigs without listing directories again after a full source scan', () => {
    const dir = path.join(tmpDir, 'config');
    fs.mkdirSync(dir);
    const config = path.join(dir, 'tsconfig.test.json');
    fs.writeFileSync(config, JSON.stringify({ compilerOptions: { types: ['vitest/globals'] } }));
    const sourceScans = createPackageSourceScanCache();
    const reads = vi.spyOn(fs, 'readFileSync');
    expect(usesVitestBrowserMode(tmpDir, sourceScans)).toBe(false);
    expect(reads).not.toHaveBeenCalled();

    const listings = vi.spyOn(fs, 'readdirSync');
    expect(sourceTreeReferencesRetainedVitestModule(tmpDir, sourceScans)).toBe(true);
    expect(listings).not.toHaveBeenCalled();
  });

  it.each([
    ['no other use', false, {}, {}],
    ['a dev dependency', false, { devDependencies: { vitest: '^4.0.0' } }, {}],
    ['a dependency', true, { dependencies: { vitest: '^4.0.0' } }, {}],
    ['a peer dependency', true, { peerDependencies: { vitest: '^4.0.0' } }, {}],
    ['types from a config of the root', false, {}, { extends: '../../tsconfig.base.json' }],
    ['types from a config that the root does not scan', true, {}, { extends: '../../unit.json' }],
    ['types from a skipped directory', true, {}, { extends: '../../build/tsconfig.json' }],
    ['types from a config of another package', true, {}, { extends: '../tsconfig/unit.json' }],
    ['types from a referenced config', true, {}, { references: [{ path: './unit.json' }] }],
    ['no import in the file', true, {}, {}, ''],
    ['a dynamic import', true, {}, {}, "import('./b.js');\n"],
    ['import.meta', true, {}, {}, 'import.meta.url;\n'],
  ])('keeps Vitest for a declaration in a package with %s: %s', (...args) => {
    const [, expected, pkg, tsconfig, imports = "import 'vitest';\n"] = args;
    const dir = path.join(tmpDir, 'packages/a');
    writePkgAt(dir, { name: 'a', ...pkg });
    fs.writeFileSync(
      path.join(dir, 'setup.ts'),
      `${imports}declare module 'vitest' {\nexport interface A {}\n}\n`,
    );
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify(tsconfig));
    writePkgAt(tmpDir, { name: 'root', workspaces: ['packages/*'] });
    writePkgAt(path.join(tmpDir, 'packages/tsconfig'), { name: 'tsconfig' });
    fs.mkdirSync(path.join(tmpDir, 'build'));
    for (const file of [
      'tsconfig.base.json',
      'unit.json',
      'build/tsconfig.json',
      'packages/tsconfig/unit.json',
      'packages/a/unit.json',
    ]) {
      fs.writeFileSync(
        path.join(tmpDir, file),
        JSON.stringify({ compilerOptions: { types: ['vitest/globals'] } }),
      );
    }
    expect(sourceTreeReferencesRetainedVitestModule(dir)).toBe(expected);
    expect(sourceTreeReferencesRetainedVitestModule(dir, createPackageSourceScanCache())).toBe(
      expected,
    );
  });

  it('keeps Vitest for types from a config above a project that is not in the workspace', () => {
    const dir = path.join(tmpDir, 'examples/a');
    writePkgAt(tmpDir, { name: 'root', workspaces: ['packages/*'] });
    writePkgAt(dir, { name: 'a' });
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.base.json'),
      JSON.stringify({ compilerOptions: { types: ['vitest/globals'] } }),
    );
    fs.writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({ extends: '../../tsconfig.base.json' }),
    );
    expect(sourceTreeReferencesRetainedVitestModule(dir)).toBe(true);
  });

  it.each([
    'tsconfig.unit.test.json',
    'tsconfig-test.json',
    'vitest.tsconfig.json',
    'config/jsconfig.json',
  ])('finds the Vitest types that %s lists', (name) => {
    const config = path.join(tmpDir, name);
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, JSON.stringify({ compilerOptions: { types: ['vitest/globals'] } }));
    const sourceScans = createPackageSourceScanCache();
    expect(sourceTreeReferencesRetainedVitestModule(tmpDir)).toBe(true);
    expect(sourceTreeReferencesRetainedVitestModule(tmpDir, sourceScans)).toBe(true);
  });

  it('checks tsconfigs before reading more sources when a scan stops early', () => {
    const files = writeSourceFiles(tmpDir, 3);
    for (const file of files) {
      fs.writeFileSync(file, "import '@vitest/browser/context';\n");
    }
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { types: ['vitest'] } }),
    );
    const sourceScans = createPackageSourceScanCache();
    const [reads] = countSourceFileReads([files], () => {
      expect(usesVitestBrowserMode(tmpDir, sourceScans)).toBe(true);
      expect(sourceTreeReferencesRetainedVitestModule(tmpDir, sourceScans)).toBe(true);
    });
    expect(reads).toEqual([0, 0, 1]);
  });

  it('stops listing directories at the first tsconfig that lists Vitest types', () => {
    for (const name of ['a', 'b']) {
      const dir = path.join(tmpDir, name);
      fs.mkdirSync(dir);
      fs.writeFileSync(
        path.join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { types: ['vitest/globals'] } }),
      );
    }
    const listings = vi.spyOn(fs, 'readdirSync');
    expect(sourceTreeReferencesRetainedVitestModule(tmpDir)).toBe(true);
    // The root and the first of the two directories.
    expect(listings).toHaveBeenCalledTimes(2);
  });

  it('gives each reader the answer and the reads of its own scan in any request order', () => {
    const files = Object.entries({
      'plain.ts': 'export {};\n',
      'retained.ts': "declare module 'vitest' {}\n",
      'browser.ts': "import '@vitest/browser/context';\n",
      'playwright.ts': "import '@vitest/browser-playwright';\n",
      'webdriverio.ts': "import '@vitest/browser-webdriverio';\n",
      'last.ts': 'export {};\n',
    }).map(([name, content]) => {
      const file = path.join(tmpDir, name);
      fs.writeFileSync(file, content);
      return file;
    });
    const readers = [
      usesVitestBrowserMode,
      usesWebdriverioProvider,
      sourceTreeReferencesRetainedVitestModule,
      collectProviderSourceModes,
    ];

    for (const first of readers.keys()) {
      const order = [...readers.slice(first), ...readers.slice(0, first)];
      for (const last of order.keys()) {
        const requests = order.slice(0, last + 1);
        let separateAnswers: Array<unknown> = [];
        const [separateReads] = countSourceFileReads([files], () => {
          separateAnswers = requests.map((reader) => reader(tmpDir));
        });
        const sourceScans = createPackageSourceScanCache();
        let sharedAnswers: Array<unknown> = [];
        const [sharedReads] = countSourceFileReads([files], () => {
          sharedAnswers = requests.map((reader) => reader(tmpDir, sourceScans));
        });

        expect(sharedAnswers).toEqual(separateAnswers);
        // The shared scan reads each file that a separate scan reads, one time.
        expect(sharedReads).toEqual(separateReads.map((count) => Math.min(count, 1)));
      }
    }
  });

  it('reads each source file once during the bootstrap of an existing Vite+ workspace', () => {
    const { workspace, sourceFiles } = writeFullMissMonorepo(3, {
      vite: '^7.0.0',
      'vite-plus': 'latest',
    });

    const [reads] = countSourceFileReads([sourceFiles], () => {
      ensureVitePlusBootstrap(workspace);
    });

    expect(reads).toEqual(sourceFiles.map(() => 1));
  });

  it('reads each source file once during the bootstrap check of a settled workspace', () => {
    const { workspace, sourceFiles } = writeFullMissMonorepo(3, {
      vite: '^7.0.0',
      'vite-plus': 'latest',
    });
    const { rootDir, packageManager, packages, packageManagerVersion } = workspace;
    ensureVitePlusBootstrap(workspace);

    // Nothing is pending, so the check does not stop early.
    const [reads] = countSourceFileReads([sourceFiles], () => {
      expect(
        detectVitePlusBootstrapPending(rootDir, packageManager, packages, packageManagerVersion),
      ).toBe(false);
    });

    expect(reads).toEqual(sourceFiles.map(() => 1));
  });
});

describe('pre-migration CLI pruning safety and cached rules', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-cli-prune-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves cached migration rules YAML without re-reading disk', () => {
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      const error: NodeJS.ErrnoException = new Error('ENOENT: rules file removed');
      error.code = 'ENOENT';
      throw error;
    });

    expect(readRulesYaml()).toContain('id: replace-tsdown');
    expect(readPrepareRulesYaml()).toContain('id:');
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('detects when a pre-migration install would prune the running local vite-plus CLI', () => {
    const workspaceRoot = path.join(tmpDir, 'project');
    const flatCliPath = path.join(
      workspaceRoot,
      'node_modules',
      'vite-plus',
      'dist',
      'migration',
      'bin.js',
    );
    const pnpmCliPath = path.join(
      workspaceRoot,
      'node_modules',
      '.pnpm',
      'vite-plus@1.0.0',
      'node_modules',
      'vite-plus',
      'dist',
      'migration',
      'bin.js',
    );
    const globalCliPath = path.join(
      tmpDir,
      'global-home',
      'packages',
      'vite-plus',
      'dist',
      'migration',
      'bin.js',
    );

    fs.mkdirSync(path.dirname(flatCliPath), { recursive: true });
    fs.mkdirSync(path.dirname(pnpmCliPath), { recursive: true });
    fs.mkdirSync(path.dirname(globalCliPath), { recursive: true });
    fs.writeFileSync(flatCliPath, '');
    fs.writeFileSync(pnpmCliPath, '');
    fs.writeFileSync(globalCliPath, '');
    fs.writeFileSync(
      path.join(workspaceRoot, 'package.json'),
      JSON.stringify({ name: 'project', devDependencies: { vite: '^7.0.0' } }),
    );

    expect(wouldPreMigrationInstallPruneRunningCli({ rootDir: workspaceRoot }, flatCliPath)).toBe(
      true,
    );
    expect(wouldPreMigrationInstallPruneRunningCli({ rootDir: workspaceRoot }, pnpmCliPath)).toBe(
      true,
    );
    expect(wouldPreMigrationInstallPruneRunningCli({ rootDir: workspaceRoot }, globalCliPath)).toBe(
      false,
    );

    // Once vite-plus is listed in package.json, pre-migration install will not prune it.
    fs.writeFileSync(
      path.join(workspaceRoot, 'package.json'),
      JSON.stringify({ name: 'project', devDependencies: { 'vite-plus': '^0.1.0' } }),
    );
    expect(wouldPreMigrationInstallPruneRunningCli({ rootDir: workspaceRoot }, flatCliPath)).toBe(
      false,
    );
  });
});

describe('existing-vite-plus --full config and tsup finalization', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-existing-full-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('merges root standalone .oxlintrc.json and .oxfmtrc.json while preserving workspace-package configs', () => {
    const appDir = path.join(tmpDir, 'packages', 'app');
    const originalAppViteConfig =
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n";
    const appOxlintContent = JSON.stringify({ rules: { 'no-debugger': 'error' } }, null, 2);
    const appOxfmtContent = JSON.stringify({ printWidth: 100 }, null, 2);
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'app', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
    );
    fs.writeFileSync(path.join(appDir, 'vite.config.ts'), originalAppViteConfig);
    fs.writeFileSync(
      path.join(tmpDir, '.oxlintrc.json'),
      JSON.stringify({ rules: { 'no-console': 'warn' } }, null, 2),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.oxfmtrc.json'),
      JSON.stringify({ singleQuote: true, semi: false }, null, 2),
    );
    fs.writeFileSync(path.join(appDir, '.oxlintrc.json'), appOxlintContent);
    fs.writeFileSync(path.join(appDir, '.oxfmtrc.json'), appOxfmtContent);

    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      packages: [{ name: 'app', path: 'packages/app' }],
    };

    expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(true);

    const report = createMigrationReport();
    const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: false,
      mergeStandaloneOxc: true,
      report,
    });

    expect(result).toEqual({ changed: true, needsInstall: false });
    expect(fs.existsSync(path.join(tmpDir, '.oxlintrc.json'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, '.oxfmtrc.json'))).toBe(false);
    expect(fs.readFileSync(path.join(appDir, '.oxlintrc.json'), 'utf8')).toBe(appOxlintContent);
    expect(fs.readFileSync(path.join(appDir, '.oxfmtrc.json'), 'utf8')).toBe(appOxfmtContent);

    const rootViteConfig = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
    expect(rootViteConfig).toContain('"no-console": "warn"');
    expect(rootViteConfig).toContain('"singleQuote": true');
    expect(rootViteConfig).toContain('"semi": false');

    expect(fs.readFileSync(path.join(appDir, 'vite.config.ts'), 'utf8')).toBe(
      originalAppViteConfig,
    );
    expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
  });

  it('finalizes tsup -> vp pack scripts, devDependencies, imports, and pack options', () => {
    const runtimePkgDir = path.join(tmpDir, 'packages', 'runtime-tool');
    fs.mkdirSync(runtimePkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, 'tsdown.config.ts'),
      `import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  external: ['react'],
});
`,
    );
    // A package declaring tsdown at runtime must keep its tsdown setup.
    fs.writeFileSync(
      path.join(runtimePkgDir, 'package.json'),
      JSON.stringify(
        {
          name: 'runtime-tool',
          scripts: { build: 'tsdown' },
          dependencies: { tsdown: '0.22.14' },
          devDependencies: { tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(runtimePkgDir, 'tsdown.config.ts'),
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n",
    );

    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      packages: [{ name: 'runtime-tool', path: 'packages/runtime-tool' }],
    };
    const report = createMigrationReport();
    const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report,
    });

    expect(result).toEqual({ changed: true, needsInstall: true });
    expect(report.tsupMigrated).toBe(true);

    const rootPkg = readJson(path.join(tmpDir, 'package.json'));
    expect(rootPkg.scripts).toEqual({ build: 'vp pack' });
    expect(rootPkg.devDependencies).toEqual({ 'vite-plus': 'latest' });

    const rootViteConfig = fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8');
    expect(rootViteConfig).toContain("import tsdownConfig from './tsdown.config.js';");
    expect(rootViteConfig).toContain('pack: tsdownConfig');

    const rootTsdownConfig = fs.readFileSync(path.join(tmpDir, 'tsdown.config.ts'), 'utf8');
    expect(rootTsdownConfig).toContain("from 'vite-plus/pack'");
    expect(rootTsdownConfig).not.toContain("from 'tsdown'");
    expect(rootTsdownConfig).toContain('resolveDepSubpath: true');

    const runtimePkg = readJson(path.join(runtimePkgDir, 'package.json'));
    expect(runtimePkg.scripts).toEqual({ build: 'tsdown' });
    expect(runtimePkg.dependencies).toEqual({ tsdown: '0.22.14' });
    expect(runtimePkg.devDependencies).toEqual({ tsdown: '0.22.14' });
    expect(fs.readFileSync(path.join(runtimePkgDir, 'tsdown.config.ts'), 'utf8')).toContain(
      "from 'tsdown'",
    );
  });

  it('keeps tsdown script, devDependency, and imports when vite.config.ts already has a pack block', () => {
    const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
    const tsdownConfigPath = path.join(tmpDir, 'tsdown.config.ts');
    const originalViteConfig = `import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: { entry: ['src/other.ts'] },
});
`;
    const originalTsdownConfig = `import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  external: ['react'],
});
`;
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(viteConfigPath, originalViteConfig);
    fs.writeFileSync(tsdownConfigPath, originalTsdownConfig);

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    const report = createMigrationReport();
    const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report,
    });

    expect(result).toEqual({ changed: true, needsInstall: true });
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(originalViteConfig);
    expect(fs.readFileSync(tsdownConfigPath, 'utf8')).toBe(originalTsdownConfig);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.scripts).toEqual({ build: 'tsdown' });
    expect(pkg.devDependencies).toEqual({ 'vite-plus': 'latest', tsdown: '0.22.14' });
    expect(report.manualSteps).toEqual([expect.stringContaining('Please manually merge')]);
  });

  it('leaves indirect-export vite.config.ts untouched and preserves tsdown when pack cannot be wired', () => {
    const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
    const tsdownConfigPath = path.join(tmpDir, 'tsdown.config.ts');
    const originalViteConfig = `const options = { build: { sourcemap: true } };
export default options;
`;
    const originalTsdownConfig = `import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
});
`;
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(viteConfigPath, originalViteConfig);
    fs.writeFileSync(tsdownConfigPath, originalTsdownConfig);

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    const report = createMigrationReport();
    const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report,
    });

    expect(result).toEqual({ changed: true, needsInstall: true });
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(originalViteConfig);
    expect(fs.readFileSync(tsdownConfigPath, 'utf8')).toBe(originalTsdownConfig);
    expect(report.tsdownImportCount).toBe(0);
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.scripts).toEqual({ build: 'tsdown' });
    expect(pkg.devDependencies).toEqual({ 'vite-plus': 'latest', tsdown: '0.22.14' });
    expect(report.manualSteps).toEqual([expect.stringContaining('Please manually merge')]);
  });

  it('rewrites only wired tsdown targets in a monorepo and keeps conflicted packages intact', () => {
    const conflictedDir = path.join(tmpDir, 'packages', 'conflicted');
    fs.mkdirSync(conflictedDir, { recursive: true });
    const conflictedViteConfig = `import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: { entry: ['src/other.ts'] },
});
`;
    const conflictedTsdownConfig = `import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
});
`;
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, 'tsdown.config.ts'),
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n",
    );
    fs.writeFileSync(
      path.join(conflictedDir, 'package.json'),
      JSON.stringify(
        {
          name: 'conflicted',
          scripts: { build: 'tsdown' },
          devDependencies: { tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(conflictedDir, 'vite.config.ts'), conflictedViteConfig);
    fs.writeFileSync(path.join(conflictedDir, 'tsdown.config.ts'), conflictedTsdownConfig);

    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      packages: [{ name: 'conflicted', path: 'packages/conflicted' }],
    };
    const report = createMigrationReport();
    finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report,
    });

    const rootPkg = readJson(path.join(tmpDir, 'package.json'));
    expect(rootPkg.scripts).toEqual({ build: 'vp pack' });
    expect(rootPkg.devDependencies).toEqual({ 'vite-plus': 'latest' });
    expect(fs.readFileSync(path.join(tmpDir, 'tsdown.config.ts'), 'utf8')).toContain(
      "from 'vite-plus/pack'",
    );

    const conflictedPkg = readJson(path.join(conflictedDir, 'package.json'));
    expect(conflictedPkg.scripts).toEqual({ build: 'tsdown' });
    expect(conflictedPkg.devDependencies).toEqual({ tsdown: '0.22.14' });
    expect(fs.readFileSync(path.join(conflictedDir, 'vite.config.ts'), 'utf8')).toBe(
      conflictedViteConfig,
    );
    expect(fs.readFileSync(path.join(conflictedDir, 'tsdown.config.ts'), 'utf8')).toBe(
      conflictedTsdownConfig,
    );
  });

  it('preserves standalone .oxfmtrc.json when vite.config.ts already has a fmt block while merging absent lint', () => {
    const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
    const oxfmtPath = path.join(tmpDir, '.oxfmtrc.json');
    const oxlintPath = path.join(tmpDir, '.oxlintrc.json');
    const oxfmtContent = JSON.stringify({ ignorePatterns: ['legacy/**'] }, null, 2);
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(
      viteConfigPath,
      `import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: { semi: true },
});
`,
    );
    fs.writeFileSync(oxfmtPath, oxfmtContent);
    fs.writeFileSync(oxlintPath, JSON.stringify({ rules: { 'no-console': 'warn' } }, null, 2));

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(true);
    const report = createMigrationReport();
    const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: false,
      mergeStandaloneOxc: true,
      report,
    });

    expect(result).toEqual({ changed: true, needsInstall: false });
    expect(fs.existsSync(oxfmtPath)).toBe(true);
    expect(fs.readFileSync(oxfmtPath, 'utf8')).toBe(oxfmtContent);
    expect(fs.existsSync(oxlintPath)).toBe(false);

    const viteConfig = fs.readFileSync(viteConfigPath, 'utf8');
    expect(viteConfig).toContain('fmt: { semi: true }');
    expect(viteConfig).not.toContain('legacy/**');
    expect(viteConfig).toContain('"no-console": "warn"');
    expect(report.warnings).toEqual([
      expect.stringMatching(
        /^Preserved .*\.oxfmtrc\.json because vite\.config\.ts already has a fmt config\. Merge it manually\.$/,
      ),
    ]);
    expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
  });

  it('preserves standalone .oxlintrc.json when vite.config.ts already has a lint block', () => {
    const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
    const oxlintPath = path.join(tmpDir, '.oxlintrc.json');
    const originalViteConfig = `import { defineConfig } from 'vite-plus';

export default defineConfig({
  lint: { rules: { 'no-console': 'error' } },
});
`;
    const oxlintContent = JSON.stringify({ rules: { eqeqeq: 'error' } }, null, 2);
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(viteConfigPath, originalViteConfig);
    fs.writeFileSync(oxlintPath, oxlintContent);

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
    expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(true);
    const report = createMigrationReport();
    const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: false,
      mergeStandaloneOxc: true,
      report,
    });

    expect(result).toEqual({ changed: false, needsInstall: false });
    expect(fs.existsSync(oxlintPath)).toBe(true);
    expect(fs.readFileSync(oxlintPath, 'utf8')).toBe(oxlintContent);
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(originalViteConfig);
    expect(report.warnings).toEqual([
      expect.stringMatching(
        /^Preserved .*\.oxlintrc\.json because vite\.config\.ts already has a lint config\. Merge it manually\.$/,
      ),
    ]);
  });

  it('silently ignores preserved root .oxlintrc.json whose marker matches, but warns if rules change', () => {
    const viteConfigPath = path.join(tmpDir, 'vite.config.mjs');
    const oxlintPath = path.join(tmpDir, '.oxlintrc.json');
    const oxlintContent = JSON.stringify({ rules: { 'no-debugger': 'warn' } }, null, 2);
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(oxlintPath, oxlintContent);
    const marker = oxlintMigrationMarker(
      oxlintPath,
      resolveOxlintConfigExtends(oxlintPath),
      tmpDir,
    );
    const originalViteConfig = `${marker}
import oxlintConfig1 from './.oxlintrc.js';
export default {
  lint: {
    extends: [oxlintConfig1],
  },
};
`;
    fs.writeFileSync(viteConfigPath, originalViteConfig);

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
    expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(false);
    const report = createMigrationReport();
    const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: false,
      mergeStandaloneOxc: true,
      report,
    });

    expect(result).toEqual({ changed: false, needsInstall: false });
    expect(fs.existsSync(oxlintPath)).toBe(true);
    expect(report.warnings).toEqual([]);

    // Editing the preserved JSON invalidates the marker digest so --full warns again.
    fs.writeFileSync(oxlintPath, JSON.stringify({ rules: { 'no-debugger': 'error' } }, null, 2));
    expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
    expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(true);
    const staleReport = createMigrationReport();
    const staleResult = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: false,
      mergeStandaloneOxc: true,
      report: staleReport,
    });

    expect(staleResult).toEqual({ changed: false, needsInstall: false });
    expect(staleReport.warnings).toEqual([
      expect.stringMatching(
        /^Preserved .*\.oxlintrc\.json because vite\.config\.mjs already has a lint config\. Merge it manually\.$/,
      ),
    ]);
  });

  it('preserves standalone .oxfmtrc.json when a CommonJS vite.config.cjs loads it via require()', () => {
    const viteConfigPath = path.join(tmpDir, 'vite.config.cjs');
    const oxfmtPath = path.join(tmpDir, '.oxfmtrc.json');
    const originalViteConfig = `const { defineConfig } = require('vite-plus');
const options = { fmt: require('./.oxfmtrc.json') };

module.exports = defineConfig({ ...options });
`;
    const oxfmtContent = JSON.stringify({ semi: false, singleQuote: true }, null, 2);
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(viteConfigPath, originalViteConfig);
    fs.writeFileSync(oxfmtPath, oxfmtContent);

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
    expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(false);
    const report = createMigrationReport();
    const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: false,
      mergeStandaloneOxc: true,
      report,
    });

    expect(result).toEqual({ changed: false, needsInstall: false });
    expect(fs.existsSync(oxfmtPath)).toBe(true);
    expect(fs.readFileSync(oxfmtPath, 'utf8')).toBe(oxfmtContent);
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(originalViteConfig);
  });

  it('treats standalone .oxfmtrc.json as mergeable when vite.config.ts only has injected defaults', () => {
    const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
    const oxfmtPath = path.join(tmpDir, '.oxfmtrc.json');
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(
      viteConfigPath,
      `import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: { ignorePatterns: ['src/routeTree.gen.ts'] },
});
`,
    );
    fs.writeFileSync(oxfmtPath, JSON.stringify({ semi: false }, null, 2));

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(true);
  });

  it('does not throw when checking standalone Oxc configs with an unusable temp directory', () => {
    const viteConfigPath = path.join(tmpDir, 'vite.config.ts');
    const oxlintPath = path.join(tmpDir, '.oxlintrc.json');
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(
      viteConfigPath,
      `import { defineConfig } from 'vite-plus';

export default defineConfig({
  lint: { rules: { 'no-console': 'error' } },
});
`,
    );
    fs.writeFileSync(oxlintPath, JSON.stringify({ rules: { eqeqeq: 'error' } }, null, 2));

    const tmpdirSpy = vi
      .spyOn(os, 'tmpdir')
      .mockReturnValue(path.join(tmpDir, 'missing-parent', 'missing-tmp'));
    try {
      const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
      expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
      expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(true);
    } finally {
      tmpdirSpy.mockRestore();
    }
  });

  it('preserves standalone .oxlintrc.json and .oxfmtrc.json when root scripts pass -c or --config without root vite.config.*', () => {
    const oxlintPath = path.join(tmpDir, '.oxlintrc.json');
    const oxfmtPath = path.join(tmpDir, '.oxfmtrc.json');
    const oxlintContent = JSON.stringify({ rules: { 'no-console': 'warn' } }, null, 2);
    const oxfmtContent = JSON.stringify({ semi: false }, null, 2);
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          scripts: {
            lint: 'vp lint -c .oxlintrc.json index.js',
            fmt: 'vp fmt --config .oxfmtrc.json --check index.js',
          },
          devDependencies: { 'vite-plus': 'latest' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(oxlintPath, oxlintContent);
    fs.writeFileSync(oxfmtPath, oxfmtContent);

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
    expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(false);

    const report = createMigrationReport();
    const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: false,
      mergeStandaloneOxc: true,
      report,
    });

    expect(result).toEqual({ changed: false, needsInstall: false });
    expect(fs.readFileSync(oxlintPath, 'utf8')).toBe(oxlintContent);
    expect(fs.readFileSync(oxfmtPath, 'utf8')).toBe(oxfmtContent);
    expect(fs.existsSync(path.join(tmpDir, 'vite.config.ts'))).toBe(false);

    // Passing `--check` alone without `-c` / `--config` must NOT block merging `.oxfmtrc.json`.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          scripts: {
            lint: 'vp lint -c .oxlintrc.json index.js',
            fmt: 'vp fmt --check index.js',
          },
          devDependencies: { 'vite-plus': 'latest' },
        },
        null,
        2,
      ),
    );
    expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(true);
    const mergedResult = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: false,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });
    expect(mergedResult).toEqual({ changed: true, needsInstall: false });
    expect(fs.existsSync(oxlintPath)).toBe(true);
    expect(fs.existsSync(oxfmtPath)).toBe(false);
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain('"semi": false');
  });

  it('preserves root .oxlintrc.json when a workspace script passes -c ../../.oxlintrc.json, but merges when workspace only references its own local .oxlintrc.json', () => {
    const appDir = path.join(tmpDir, 'packages', 'app');
    const rootOxlintPath = path.join(tmpDir, '.oxlintrc.json');
    const appOxlintPath = path.join(appDir, '.oxlintrc.json');
    const rootOxlintContent = JSON.stringify({ rules: { 'no-console': 'warn' } }, null, 2);
    const appOxlintContent = JSON.stringify({ rules: { 'no-debugger': 'error' } }, null, 2);
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify(
        {
          name: 'app',
          scripts: { lint: 'vp lint -c ../../.oxlintrc.json index.js' },
          devDependencies: { 'vite-plus': 'latest' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(rootOxlintPath, rootOxlintContent);
    fs.writeFileSync(appOxlintPath, appOxlintContent);

    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      packages: [{ name: 'app', path: 'packages/app' }],
    };

    expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
    expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(false);
    const preservedResult = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: false,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });
    expect(preservedResult).toEqual({ changed: false, needsInstall: false });
    expect(fs.readFileSync(rootOxlintPath, 'utf8')).toBe(rootOxlintContent);
    expect(fs.existsSync(path.join(tmpDir, 'vite.config.ts'))).toBe(false);

    // Negative case: workspace script references its own local `.oxlintrc.json`,
    // which must NOT prevent merging root `.oxlintrc.json`.
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify(
        {
          name: 'app',
          scripts: { lint: 'vp lint -c .oxlintrc.json index.js' },
          devDependencies: { 'vite-plus': 'latest' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
    );

    expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(true);
    const mergedResult = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: false,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });
    expect(mergedResult).toEqual({ changed: true, needsInstall: false });
    expect(fs.existsSync(rootOxlintPath)).toBe(false);
    expect(fs.readFileSync(appOxlintPath, 'utf8')).toBe(appOxlintContent);
    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
      '"no-console": "warn"',
    );
  });

  it('rewrites package-manager-wrapped tsdown scripts to vp pack and drops tsdown devDependency when none remain', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          scripts: {
            dev: 'pnpm exec tsdown --watch',
            build: 'npx tsdown --public-dir public',
            'pack:npm': 'npm exec -- tsdown',
            'pack:bun': 'bun x tsdown',
            'pack:env': 'NODE_ENV=production pnpm exec tsdown --dts',
            'pack:pnpm': 'pnpm tsdown',
          },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, 'tsdown.config.ts'),
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n",
    );

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });

    expect(result).toEqual({ changed: true, needsInstall: true });
    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.scripts).toEqual({
      dev: 'vp pack --watch',
      build: 'vp pack --copy public',
      'pack:npm': 'vp pack',
      'pack:bun': 'vp pack',
      'pack:env': 'NODE_ENV=production vp pack --dts',
      'pack:pnpm': 'vp pack',
    });
    expect(pkg.devDependencies).toEqual({ 'vite-plus': 'latest' });
  });

  it('retains tsdown devDependency when a remaining script still requires tsdown', () => {
    const cases = [
      { name: 'pipe', script: 'pnpm exec tsdown --watch | tee build.log' },
      { name: 'filtered', script: 'pnpm --filter app exec tsdown' },
      { name: 'custom-config', script: 'tsdown -c tsdown.custom.ts' },
      {
        name: 'custom-config-pipe',
        script: 'tsdown -c tsdown.custom.ts | tee build.log && tsdown',
        migrated: 'tsdown -c tsdown.custom.ts | tee build.log && vp pack',
      },
    ];

    for (const testCase of cases) {
      const caseDir = path.join(tmpDir, testCase.name);
      fs.mkdirSync(caseDir, { recursive: true });
      fs.writeFileSync(
        path.join(caseDir, 'package.json'),
        JSON.stringify(
          {
            name: testCase.name,
            scripts: {
              build: 'pnpm exec tsdown',
              special: testCase.script,
            },
            devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(
        path.join(caseDir, 'vite.config.ts'),
        "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
      );
      fs.writeFileSync(
        path.join(caseDir, 'tsdown.config.ts'),
        "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n",
      );

      finalizeExistingVitePlusFullConfigs(makeWorkspaceInfo(caseDir, PackageManager.pnpm), {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: true,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      });

      const pkg = readJson(path.join(caseDir, 'package.json'));
      expect(pkg.scripts).toEqual({
        build: 'vp pack',
        special: testCase.migrated ?? testCase.script,
      });
      expect(pkg.devDependencies).toEqual({ 'vite-plus': 'latest', tsdown: '0.22.14' });
    }
  });

  it('retains hoisted root tsdown devDependency when a workspace package without its own tsdown dep still requires it', () => {
    const appDir = path.join(tmpDir, 'packages', 'app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, 'tsdown.config.ts'),
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n",
    );
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify(
        {
          name: 'app',
          scripts: { build: 'pnpm exec tsdown --watch | tee build.log' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(appDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
    );
    fs.writeFileSync(
      path.join(appDir, 'tsdown.config.ts'),
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n",
    );

    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      packages: [{ name: 'app', path: 'packages/app' }],
    };

    finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });

    const rootPkg = readJson(path.join(tmpDir, 'package.json'));
    expect(rootPkg.scripts).toEqual({ build: 'vp pack' });
    expect(rootPkg.devDependencies).toEqual({ 'vite-plus': 'latest', tsdown: '0.22.14' });

    const appPkg = readJson(path.join(appDir, 'package.json'));
    expect(appPkg.scripts).toEqual({ build: 'pnpm exec tsdown --watch | tee build.log' });
  });

  it('preserves root .oxfmtrc.json and .oxlintrc.json when a workspace package Vite config imports them', () => {
    for (const hasRootViteConfig of [true, false]) {
      const caseDir = path.join(tmpDir, hasRootViteConfig ? 'with-root-config' : 'no-root-config');
      const appDir = path.join(caseDir, 'packages', 'app');
      const rootOxfmtPath = path.join(caseDir, '.oxfmtrc.json');
      const rootOxlintPath = path.join(caseDir, '.oxlintrc.json');
      const rootViteConfigPath = path.join(caseDir, 'vite.config.ts');
      const originalRootViteConfig =
        "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n";
      const oxfmtContent = JSON.stringify({ semi: false }, null, 2);
      const oxlintContent = JSON.stringify({ rules: { 'no-console': 'warn' } }, null, 2);

      fs.mkdirSync(appDir, { recursive: true });
      fs.writeFileSync(
        path.join(caseDir, 'package.json'),
        JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
      );
      fs.writeFileSync(
        path.join(appDir, 'package.json'),
        JSON.stringify({ name: 'app', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
      );
      if (hasRootViteConfig) {
        fs.writeFileSync(rootViteConfigPath, originalRootViteConfig);
      }
      fs.writeFileSync(rootOxfmtPath, oxfmtContent);
      fs.writeFileSync(rootOxlintPath, oxlintContent);
      fs.writeFileSync(
        path.join(appDir, 'vite.config.mjs'),
        `import fmt from '../../.oxfmtrc.json' with { type: 'json' };
import lint from '../../.oxlintrc.json' with { type: 'json' };

export default { fmt, lint };
`,
      );

      const workspaceInfo = {
        ...makeWorkspaceInfo(caseDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [{ name: 'app', path: 'packages/app' }],
      };

      expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
      expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(false);

      const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: false,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      });

      expect(result).toEqual({ changed: false, needsInstall: false });
      expect(fs.readFileSync(rootOxfmtPath, 'utf8')).toBe(oxfmtContent);
      expect(fs.readFileSync(rootOxlintPath, 'utf8')).toBe(oxlintContent);
      expect(
        fs.existsSync(rootViteConfigPath) ? fs.readFileSync(rootViteConfigPath, 'utf8') : undefined,
      ).toBe(hasRootViteConfig ? originalRootViteConfig : undefined);
    }
  });

  it('preserves standalone .oxfmtrc.json when vite.config.mjs loads it via new URL() with spread export', () => {
    const viteConfigPath = path.join(tmpDir, 'vite.config.mjs');
    const oxfmtPath = path.join(tmpDir, '.oxfmtrc.json');
    const originalViteConfig = `import { readFileSync } from 'node:fs';

const options = {
  fmt: JSON.parse(readFileSync(new URL('./.oxfmtrc.json', import.meta.url), 'utf8')),
};

export default { ...options };
`;
    const oxfmtContent = JSON.stringify({ semi: false, singleQuote: true }, null, 2);
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(viteConfigPath, originalViteConfig);
    fs.writeFileSync(oxfmtPath, oxfmtContent);

    const workspaceInfo = makeWorkspaceInfo(tmpDir, PackageManager.pnpm);
    expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
    expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(false);

    const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: false,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });

    expect(result).toEqual({ changed: false, needsInstall: false });
    expect(fs.readFileSync(oxfmtPath, 'utf8')).toBe(oxfmtContent);
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(originalViteConfig);
  });

  it('preserves standalone .oxfmtrc.json when path.resolve() uses a dynamic segment or path.join() has a leading slash', () => {
    const oxfmtContent = JSON.stringify({ semi: false }, null, 2);
    const configs = [
      `import { readFileSync } from 'node:fs';
import path from 'node:path';

const dir = process.env.CONFIG_DIR ?? '.';
const options = {
  fmt: JSON.parse(readFileSync(path.resolve(import.meta.dirname, dir, './.oxfmtrc.json'), 'utf8')),
};

export default { ...options };
`,
      `import { readFileSync } from 'node:fs';
import path from 'node:path';

const options = {
  fmt: JSON.parse(readFileSync(path.join(import.meta.dirname, '/', '.oxfmtrc.json'), 'utf8')),
};

export default { ...options };
`,
    ];

    for (const [index, originalViteConfig] of configs.entries()) {
      const caseDir = path.join(tmpDir, `case-${index}`);
      fs.mkdirSync(caseDir, { recursive: true });
      const viteConfigPath = path.join(caseDir, 'vite.config.mjs');
      const oxfmtPath = path.join(caseDir, '.oxfmtrc.json');
      fs.writeFileSync(
        path.join(caseDir, 'package.json'),
        JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
      );
      fs.writeFileSync(viteConfigPath, originalViteConfig);
      fs.writeFileSync(oxfmtPath, oxfmtContent);

      const workspaceInfo = makeWorkspaceInfo(caseDir, PackageManager.pnpm);
      expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
      expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(false);

      const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: false,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      });

      expect(result).toEqual({ changed: false, needsInstall: false });
      expect(fs.readFileSync(oxfmtPath, 'utf8')).toBe(oxfmtContent);
      expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(originalViteConfig);
    }
  });

  it('preserves standalone .oxfmtrc.json referenced via scoped pnpm -C exec or cd fallback scripts', () => {
    const oxfmtContent = JSON.stringify({ semi: false }, null, 2);
    const originalViteConfig =
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n";
    const scriptCases = [
      'pnpm -C packages/app exec vp fmt --config ../../.oxfmtrc.json --check index.js',
      'cd packages/optional || vp fmt --config .oxfmtrc.json --check index.js',
    ];

    for (const [index, fmtScript] of scriptCases.entries()) {
      const caseDir = path.join(tmpDir, `fmt-script-${index}`);
      const appDir = path.join(caseDir, 'packages', 'app');
      const oxfmtPath = path.join(caseDir, '.oxfmtrc.json');
      const viteConfigPath = path.join(caseDir, 'vite.config.ts');

      fs.mkdirSync(appDir, { recursive: true });
      fs.writeFileSync(
        path.join(caseDir, 'package.json'),
        JSON.stringify(
          {
            name: 'root',
            scripts: { fmt: fmtScript },
            devDependencies: { 'vite-plus': 'latest' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(
        path.join(appDir, 'package.json'),
        JSON.stringify({ name: 'app', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
      );
      fs.writeFileSync(viteConfigPath, originalViteConfig);
      fs.writeFileSync(oxfmtPath, oxfmtContent);

      const workspaceInfo = {
        ...makeWorkspaceInfo(caseDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [{ name: 'app', path: 'packages/app' }],
      };
      expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
      expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(false);

      const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: false,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      });

      expect(result).toEqual({ changed: false, needsInstall: false });
      expect(fs.readFileSync(oxfmtPath, 'utf8')).toBe(oxfmtContent);
      expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(originalViteConfig);
    }
  });

  it('does not rewrite unseparated npm exec workspace flags or ambiguous cd chains', () => {
    const legacyDir = path.join(tmpDir, 'packages', 'legacy');
    const migratedDir = path.join(tmpDir, 'packages', 'migrated');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(migratedDir, { recursive: true });

    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          scripts: {
            build: 'pnpm exec tsdown',
            'build:npm-bare': 'npm exec tsdown',
            'build:npm-sep': 'npm exec -- tsdown --watch',
            'build:npm-ws': 'npm exec tsdown -w migrated',
            'build:npx-ws': 'npx tsdown -w migrated',
            'build:legacy': 'cd packages/legacy && pnpm exec tsdown',
            'build:legacy-bare': 'cd packages/legacy && tsdown',
            'build:migrated': 'cd packages/migrated && pnpm exec tsdown',
            'build:migrated-script': 'cd packages/migrated && pnpm tsdown',
            'build:ambiguous-cd':
              'cd packages/legacy && pnpm run prebuild && cd ../migrated; pnpm exec tsdown',
            'build:unknown': 'cd $TARGET_DIR && pnpm exec tsdown',
          },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, 'tsdown.config.ts'),
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n",
    );

    // packages/legacy keeps tsdown at runtime so its tsdown.config.ts is not connected.
    fs.writeFileSync(
      path.join(legacyDir, 'package.json'),
      JSON.stringify(
        {
          name: 'legacy',
          dependencies: { tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(legacyDir, 'tsdown.config.ts'),
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n",
    );

    // packages/migrated connects its tsdown config cleanly and defines a custom `tsdown` script.
    fs.writeFileSync(
      path.join(migratedDir, 'package.json'),
      JSON.stringify(
        {
          name: 'migrated',
          scripts: { tsdown: 'node scripts/prebuild.mjs && tsdown' },
          devDependencies: { tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(migratedDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
    );
    fs.writeFileSync(
      path.join(migratedDir, 'tsdown.config.ts'),
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n",
    );

    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      packages: [
        { name: 'legacy', path: 'packages/legacy' },
        { name: 'migrated', path: 'packages/migrated' },
      ],
    };
    finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });

    const rootPkg = readJson(path.join(tmpDir, 'package.json'));
    expect(rootPkg.scripts).toEqual({
      build: 'vp pack',
      'build:npm-bare': 'vp pack',
      'build:npm-sep': 'vp pack --watch',
      'build:npm-ws': 'npm exec tsdown -w migrated',
      'build:npx-ws': 'npx tsdown -w migrated',
      'build:legacy': 'cd packages/legacy && pnpm exec tsdown',
      'build:legacy-bare': 'cd packages/legacy && tsdown',
      'build:migrated': 'cd packages/migrated && vp pack',
      'build:migrated-script': 'cd packages/migrated && pnpm tsdown',
      'build:ambiguous-cd':
        'cd packages/legacy && pnpm run prebuild && cd ../migrated; pnpm exec tsdown',
      'build:unknown': 'cd $TARGET_DIR && pnpm exec tsdown',
    });
    expect(rootPkg.devDependencies).toEqual({ 'vite-plus': 'latest', tsdown: '0.22.14' });
    const migratedPkg = readJson(path.join(migratedDir, 'package.json'));
    expect(migratedPkg.devDependencies).toEqual({ tsdown: '0.22.14' });
  });

  it('preserves unparsable cd scripts targeting an unconnected workspace package while rewriting root redirects', () => {
    const legacyDir = path.join(tmpDir, 'packages', 'legacy');
    const legacyViteConfigPath = path.join(legacyDir, 'vite.config.ts');
    const legacyTsdownConfigPath = path.join(legacyDir, 'tsdown.config.ts');
    const originalLegacyViteConfig =
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({ pack: { entry: ['src/other.ts'] } });\n";
    const originalLegacyTsdownConfig =
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/legacy.ts'], format: ['cjs'] });\n";

    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          scripts: {
            'build:legacy': 'cd packages/legacy && tsdown > build.log',
            'build:root': 'tsdown > root.log',
          },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, 'tsdown.config.ts'),
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n",
    );
    fs.writeFileSync(
      path.join(legacyDir, 'package.json'),
      JSON.stringify({ name: 'legacy', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(legacyViteConfigPath, originalLegacyViteConfig);
    fs.writeFileSync(legacyTsdownConfigPath, originalLegacyTsdownConfig);

    const workspaceInfo = {
      ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      isMonorepo: true,
      packages: [{ name: 'legacy', path: 'packages/legacy' }],
    };

    finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });

    const rootPkg = readJson(path.join(tmpDir, 'package.json'));
    expect(rootPkg.scripts).toEqual({
      'build:legacy': 'cd packages/legacy && tsdown > build.log',
      'build:root': 'vp pack > root.log',
    });
    expect(rootPkg.devDependencies).toEqual({ 'vite-plus': 'latest', tsdown: '0.22.14' });

    const legacyTsdownContent = fs.readFileSync(legacyTsdownConfigPath, 'utf8');
    expect(legacyTsdownContent).toBe(originalLegacyTsdownConfig);
    expect(legacyTsdownContent).toContain('src/legacy.ts');
    expect(legacyTsdownContent).toContain("from 'tsdown'");

    const legacyViteContent = fs.readFileSync(legacyViteConfigPath, 'utf8');
    expect(legacyViteContent).toBe(originalLegacyViteConfig);
    expect(legacyViteContent).toContain('src/other.ts');
  });

  it('retains tsdown devDependency for yarn run, bun run, and dotenv wrappers unless shadowed by a tsdown script', () => {
    const retainCases: Array<{
      name: string;
      scripts: Record<string, string>;
      expectedScripts: Record<string, string>;
    }> = [
      {
        name: 'yarn-run',
        scripts: { build: 'pnpm exec tsdown', special: 'yarn run tsdown' },
        expectedScripts: { build: 'vp pack', special: 'yarn run tsdown' },
      },
      {
        name: 'bun-run',
        scripts: { build: 'pnpm exec tsdown', special: 'bun run tsdown' },
        expectedScripts: { build: 'vp pack', special: 'bun run tsdown' },
      },
      {
        name: 'dotenv',
        scripts: { build: 'pnpm exec tsdown', special: 'dotenv -e .env -- tsdown' },
        expectedScripts: { build: 'vp pack', special: 'dotenv -e .env -- tsdown' },
      },
      {
        name: 'yarn-run-binaries-only-with-shadow-script',
        scripts: {
          build: 'pnpm exec tsdown',
          tsdown: 'echo custom',
          special: 'yarn run -B tsdown',
        },
        expectedScripts: {
          build: 'vp pack',
          tsdown: 'echo custom',
          special: 'yarn run -B tsdown',
        },
      },
    ];

    for (const testCase of retainCases) {
      const caseDir = path.join(tmpDir, testCase.name);
      fs.mkdirSync(caseDir, { recursive: true });
      fs.writeFileSync(
        path.join(caseDir, 'package.json'),
        JSON.stringify(
          {
            name: testCase.name,
            scripts: testCase.scripts,
            devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(
        path.join(caseDir, 'vite.config.ts'),
        "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
      );
      fs.writeFileSync(
        path.join(caseDir, 'tsdown.config.ts'),
        "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n",
      );

      finalizeExistingVitePlusFullConfigs(makeWorkspaceInfo(caseDir, PackageManager.pnpm), {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: true,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      });

      const pkg = readJson(path.join(caseDir, 'package.json'));
      expect(pkg.scripts).toEqual(testCase.expectedScripts);
      expect(pkg.devDependencies).toEqual({ 'vite-plus': 'latest', tsdown: '0.22.14' });
    }

    // Negative case: when `scripts.tsdown` shadows the binary, `yarn run tsdown`
    // and `bun run tsdown` invoke the script instead of the CLI, so `tsdown` is removed.
    const shadowedDir = path.join(tmpDir, 'shadowed-scripts');
    fs.mkdirSync(shadowedDir, { recursive: true });
    fs.writeFileSync(
      path.join(shadowedDir, 'package.json'),
      JSON.stringify(
        {
          name: 'shadowed-scripts',
          scripts: {
            tsdown: 'echo custom',
            run: 'yarn run tsdown',
            runBun: 'bun run tsdown',
          },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(shadowedDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
    );
    fs.writeFileSync(
      path.join(shadowedDir, 'tsdown.config.ts'),
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n",
    );

    finalizeExistingVitePlusFullConfigs(makeWorkspaceInfo(shadowedDir, PackageManager.pnpm), {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });

    const shadowedPkg = readJson(path.join(shadowedDir, 'package.json'));
    expect(shadowedPkg.scripts).toEqual({
      tsdown: 'echo custom',
      run: 'yarn run tsdown',
      runBun: 'bun run tsdown',
    });
    expect(shadowedPkg.devDependencies).toEqual({ 'vite-plus': 'latest' });
  });

  it('preserves standalone Oxc configs referenced by staged, run.tasks, .lintstagedrc.json, .vite-hooks, or forwarded script args', () => {
    const oxlintContent = JSON.stringify({ rules: { 'no-console': 'warn' } }, null, 2);
    const oxfmtContent = JSON.stringify({ semi: false }, null, 2);
    const emptyViteConfig = 'export default {};\n';

    const cases: Array<{
      name: string;
      includeOxfmt?: boolean;
      viteConfig: string;
      scripts?: Record<string, string>;
      extraFiles?: Record<string, string>;
    }> = [
      {
        name: 'vite-staged',
        includeOxfmt: true,
        viteConfig: `export default {
  staged: {
    '*.js': ['vp lint -c .oxlintrc.json', 'vp fmt --config .oxfmtrc.json'],
  },
};
`,
      },
      {
        name: 'vite-run-tasks',
        viteConfig: `export default {
  run: {
    tasks: {
      lint: {
        command: 'vp lint -c .oxlintrc.json',
      },
    },
  },
};
`,
      },
      {
        name: 'lintstagedrc-json',
        viteConfig: emptyViteConfig,
        extraFiles: {
          '.lintstagedrc.json': JSON.stringify({ '*.js': ['vp lint -c .oxlintrc.json'] }, null, 2),
        },
      },
      {
        name: 'vite-hooks-pre-commit',
        viteConfig: emptyViteConfig,
        extraFiles: {
          '.vite-hooks/pre-commit': '#!/bin/sh\nvp lint -c .oxlintrc.json index.js\n',
        },
      },
      {
        name: 'forwarded-npm-script-args',
        viteConfig: emptyViteConfig,
        scripts: {
          lint: 'vp lint',
          'lint:strict': 'npm run lint -- -c .oxlintrc.json index.js',
        },
      },
      {
        name: 'forwarded-args-of-a-shared-task',
        viteConfig: `const shared = { lint: 'vp lint' };
export default { run: { tasks: { ...shared } } };
`,
        scripts: { 'lint:strict': 'vp run lint -c .oxlintrc.json index.js' },
      },
      {
        name: 'forwarded-args-of-a-task-with-a-common-name',
        viteConfig: `const tasks = { lint: 'vp lint' };
const count = (tasks) => tasks.length;
export default { run: { tasks } };
`,
        scripts: { 'lint:strict': 'vp run lint -c .oxlintrc.json index.js' },
      },
    ];

    for (const testCase of cases) {
      const caseDir = path.join(tmpDir, testCase.name);
      const viteConfigPath = path.join(caseDir, 'vite.config.mjs');
      const oxlintPath = path.join(caseDir, '.oxlintrc.json');
      const oxfmtPath = path.join(caseDir, '.oxfmtrc.json');
      fs.mkdirSync(caseDir, { recursive: true });
      fs.writeFileSync(
        path.join(caseDir, 'package.json'),
        JSON.stringify(
          {
            name: testCase.name,
            scripts: testCase.scripts,
            devDependencies: { 'vite-plus': 'latest' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(viteConfigPath, testCase.viteConfig);
      fs.writeFileSync(oxlintPath, oxlintContent);
      if (testCase.includeOxfmt) {
        fs.writeFileSync(oxfmtPath, oxfmtContent);
      }
      for (const [relPath, content] of Object.entries(testCase.extraFiles ?? {})) {
        const fullPath = path.join(caseDir, relPath);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content);
      }

      const workspaceInfo = makeWorkspaceInfo(caseDir, PackageManager.pnpm);
      expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
      expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(false);

      const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: false,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      });

      expect(result).toEqual({ changed: false, needsInstall: false });
      expect(fs.readFileSync(oxlintPath, 'utf8')).toBe(oxlintContent);
      expect(fs.existsSync(oxfmtPath) ? fs.readFileSync(oxfmtPath, 'utf8') : undefined).toBe(
        testCase.includeOxfmt ? oxfmtContent : undefined,
      );
      expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(testCase.viteConfig);
    }
  });

  it('does not block merging root .oxlintrc.json for commented hook lines or non-oxlint forwarded scripts', () => {
    const oxlintContent = JSON.stringify({ rules: { 'no-console': 'warn' } }, null, 2);
    const baseViteConfig =
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n";

    const negativeCases: Array<{
      name: string;
      scripts?: Record<string, string>;
      extraFiles?: Record<string, string>;
    }> = [
      {
        name: 'commented-vite-hook',
        extraFiles: {
          '.vite-hooks/pre-commit': '#!/bin/sh\n# vp lint -c .oxlintrc.json\nvp check\n',
        },
      },
      {
        name: 'non-oxlint-forwarded-script',
        scripts: {
          lint: 'eslint',
          'lint:strict': 'npm run lint -- -c .oxlintrc.json index.js',
        },
      },
    ];

    for (const testCase of negativeCases) {
      const caseDir = path.join(tmpDir, testCase.name);
      const viteConfigPath = path.join(caseDir, 'vite.config.ts');
      const oxlintPath = path.join(caseDir, '.oxlintrc.json');
      fs.mkdirSync(caseDir, { recursive: true });
      fs.writeFileSync(
        path.join(caseDir, 'package.json'),
        JSON.stringify(
          {
            name: testCase.name,
            scripts: testCase.scripts,
            devDependencies: { 'vite-plus': 'latest' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(viteConfigPath, baseViteConfig);
      fs.writeFileSync(oxlintPath, oxlintContent);
      for (const [relPath, content] of Object.entries(testCase.extraFiles ?? {})) {
        const fullPath = path.join(caseDir, relPath);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content);
      }

      const workspaceInfo = makeWorkspaceInfo(caseDir, PackageManager.pnpm);
      expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(true);
      expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(true);

      const report = createMigrationReport();
      const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: false,
        mergeStandaloneOxc: true,
        report,
      });

      expect(result).toEqual({ changed: true, needsInstall: false });
      expect(fs.readFileSync(viteConfigPath, 'utf8')).toContain('"no-console": "warn"');
      // As in a first migration, any mention of the file keeps it on disk after the merge.
      expect(report.warnings).toEqual([expect.stringContaining('Kept .oxlintrc.json')]);
      expect(fs.readFileSync(oxlintPath, 'utf8')).toBe(oxlintContent);
    }
  });

  it('preserves standalone .oxfmtrc.json loaded via transitive workspace imports or simple const path bindings', () => {
    const oxfmtContent = JSON.stringify({ semi: false }, null, 2);

    // Case 1: workspace Vite config imports a shared helper that imports root `.oxfmtrc.json`.
    const monorepoDir = path.join(tmpDir, 'transitive-import');
    const appDir = path.join(monorepoDir, 'packages', 'app');
    const rootOxfmtPath = path.join(monorepoDir, '.oxfmtrc.json');
    const rootViteConfigPath = path.join(monorepoDir, 'vite.config.mjs');
    const emptyRootViteConfig = 'export default {};\n';

    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(
      path.join(monorepoDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'app', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(rootViteConfigPath, emptyRootViteConfig);
    fs.writeFileSync(rootOxfmtPath, oxfmtContent);
    fs.writeFileSync(
      path.join(monorepoDir, 'vite.shared.mjs'),
      "import fmt from './.oxfmtrc.json' with { type: 'json' };\nexport const sharedFmt = fmt;\n",
    );
    fs.writeFileSync(
      path.join(appDir, 'vite.config.mjs'),
      "import { sharedFmt } from '../../vite.shared.mjs';\nexport default { fmt: sharedFmt };\n",
    );

    const monorepoWorkspace = {
      ...makeWorkspaceInfo(monorepoDir, PackageManager.pnpm),
      isMonorepo: true,
      packages: [{ name: 'app', path: 'packages/app' }],
    };
    expect(hasStandaloneOxcConfigs(monorepoWorkspace)).toBe(false);
    expect(hasStandaloneOxcConfigs(monorepoWorkspace, { includeConflicts: true })).toBe(false);

    const monorepoResult = finalizeExistingVitePlusFullConfigs(monorepoWorkspace, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: false,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });
    expect(monorepoResult).toEqual({ changed: false, needsInstall: false });
    expect(fs.readFileSync(rootOxfmtPath, 'utf8')).toBe(oxfmtContent);
    expect(fs.readFileSync(rootViteConfigPath, 'utf8')).toBe(emptyRootViteConfig);

    // Case 2: root `vite.config.mjs` reads `.oxfmtrc.json` through a simple `const` path binding.
    const constPathDir = path.join(tmpDir, 'const-path-binding');
    const constViteConfigPath = path.join(constPathDir, 'vite.config.mjs');
    const constOxfmtPath = path.join(constPathDir, '.oxfmtrc.json');
    const constViteConfig = `import { readFileSync } from 'node:fs';

const file = './.oxfmtrc.json';
const options = { fmt: JSON.parse(readFileSync(file, 'utf8')) };

export default { ...options };
`;

    fs.mkdirSync(constPathDir, { recursive: true });
    fs.writeFileSync(
      path.join(constPathDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(constViteConfigPath, constViteConfig);
    fs.writeFileSync(constOxfmtPath, oxfmtContent);

    const constWorkspace = makeWorkspaceInfo(constPathDir, PackageManager.pnpm);
    expect(hasStandaloneOxcConfigs(constWorkspace)).toBe(false);
    expect(hasStandaloneOxcConfigs(constWorkspace, { includeConflicts: true })).toBe(false);

    const constResult = finalizeExistingVitePlusFullConfigs(constWorkspace, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: false,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });
    expect(constResult).toEqual({ changed: false, needsInstall: false });
    expect(fs.readFileSync(constOxfmtPath, 'utf8')).toBe(oxfmtContent);
    expect(fs.readFileSync(constViteConfigPath, 'utf8')).toBe(constViteConfig);
  });

  // tsup migration leaves `tsdown` in these scripts for this step.
  it.each([
    ['set NODE_ENV=production && tsdown', 'set NODE_ENV=production && vp pack'],
    ['export A=1; tsdown --minify', 'export A=1; vp pack --minify'],
    ['cd $DIR && tsdown', undefined],
    // The subshell does not change the directory of the next command.
    ['(cd docs && npm run build) && tsdown', '(cd docs && npm run build) && vp pack'],
    ['(cd docs && tsdown)', undefined],
    ['cd $(git rev-parse --show-toplevel) && tsdown', undefined],
    ['cd "$(dirname "$0")" && tsdown', undefined],
    ['cd `git rev-parse --show-toplevel` && tsdown', undefined],
    ['echo $(cd docs && ls) && tsdown', 'echo $(cd docs && ls) && vp pack'],
  ])('keeps the build script `%s` working', (build, expected) => {
    const devDependencies = { 'vite-plus': 'latest', tsdown: '0.22.14' };
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'library', scripts: { build }, devDependencies }),
    );
    fs.writeFileSync(path.join(tmpDir, 'tsdown.config.json'), '{ "minify": true }');
    const workspace = makeWorkspaceInfo(tmpDir, PackageManager.npm);

    finalizeExistingVitePlusFullConfigs(workspace, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
    });
    // `vp migrate` checks the dependencies again after this step.
    const retained = collectRetainedImportDependencies(workspace, undefined, undefined, {
      rewritesScripts: false,
    });
    ensureVitePlusBootstrap(workspace, undefined, retained);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.scripts).toEqual({ build: expected ?? build });
    expect('tsdown' in fixtureObject(pkg.devDependencies)).toBe(!expected);
    expect(fs.existsSync(path.join(tmpDir, 'tsdown.config.json'))).toBe(!expected);
  });

  it.each(['c8 tsdown > $LOG', 'concurrently "c8 tsdown > $LOG" "vp dev"'])(
    'keeps tsdown for `%s`, which migration cannot read',
    (build) => {
      const devDependencies = { 'vite-plus': 'latest', tsdown: '0.22.14' };
      writePkgAt(tmpDir, { name: 'library', scripts: { build }, devDependencies });
      const config = path.join(tmpDir, 'tsdown.config.json');
      fs.writeFileSync(config, '{ "minify": true }');

      finalizeExistingVitePlusFullConfigs(makeWorkspaceInfo(tmpDir, PackageManager.npm), {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: true,
      });

      const pkg = readJson(path.join(tmpDir, 'package.json'));
      expect(pkg).toMatchObject({ scripts: { build }, devDependencies });
      expect(fs.existsSync(config)).toBe(true);
    },
  );

  it('rewrites tsdown > build.log && cd dist when cd follows tsdown, and preserves repeated pnpm filters and computed ignorePatterns reads', () => {
    // Case 1: `tsdown > build.log && cd dist` has `cd` AFTER tsdown so it still rewrites cleanly.
    const postCdDir = path.join(tmpDir, 'post-cd-tsdown');
    fs.mkdirSync(postCdDir, { recursive: true });
    fs.writeFileSync(
      path.join(postCdDir, 'package.json'),
      JSON.stringify(
        {
          name: 'post-cd',
          scripts: {
            build: 'tsdown > build.log && cd dist',
            'build:quoted-sub': 'cd packages/legacy && output="$(tsdown)"',
          },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(postCdDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
    );
    fs.writeFileSync(
      path.join(postCdDir, 'tsdown.config.json'),
      JSON.stringify({ entry: ['src/index.ts'] }, null, 2),
    );
    finalizeExistingVitePlusFullConfigs(makeWorkspaceInfo(postCdDir, PackageManager.pnpm), {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: false,
      report: createMigrationReport(),
    });
    const postCdPkg = readJson(path.join(postCdDir, 'package.json'));
    expect(postCdPkg.scripts).toEqual({
      build: 'vp pack > build.log && cd dist',
      'build:quoted-sub': 'cd packages/legacy && output="$(tsdown)"',
    });
    expect(postCdPkg.devDependencies).toEqual({ 'vite-plus': 'latest', tsdown: '0.22.14' });

    // Case 2: Repeated `pnpm --filter` and `--filter ... --dir ...` flag orders preserve root `.oxfmtrc.json`.
    const oxfmtContent = JSON.stringify({ semi: false }, null, 2);
    const pnpmScopeScripts = [
      'pnpm --filter app --filter web exec vp fmt --config ../.oxfmtrc.json',
      'pnpm --filter web --dir packages exec vp fmt --config ../../.oxfmtrc.json',
    ];
    for (const [index, fmtScript] of pnpmScopeScripts.entries()) {
      const multiFilterDir = path.join(tmpDir, `multi-filter-${index}`);
      const appDir = path.join(multiFilterDir, 'app');
      const webDir = path.join(multiFilterDir, 'packages', 'web');
      fs.mkdirSync(appDir, { recursive: true });
      fs.mkdirSync(webDir, { recursive: true });
      const rootOxfmtPath = path.join(multiFilterDir, '.oxfmtrc.json');
      fs.writeFileSync(rootOxfmtPath, oxfmtContent);
      fs.writeFileSync(
        path.join(multiFilterDir, 'vite.config.ts'),
        "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
      );
      fs.writeFileSync(
        path.join(multiFilterDir, 'package.json'),
        JSON.stringify(
          {
            name: 'root',
            scripts: { fmt: fmtScript },
            devDependencies: { 'vite-plus': 'latest' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'app' }, null, 2));
      fs.writeFileSync(path.join(webDir, 'package.json'), JSON.stringify({ name: 'web' }, null, 2));

      const multiFilterWorkspace = {
        ...makeWorkspaceInfo(multiFilterDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [
          { name: 'app', path: 'app' },
          { name: 'web', path: 'packages/web' },
        ],
      };
      expect(hasStandaloneOxcConfigs(multiFilterWorkspace)).toBe(false);
      expect(hasStandaloneOxcConfigs(multiFilterWorkspace, { includeConflicts: true })).toBe(false);
    }

    // Case 3: Child `vite.config.mjs` computing `ignorePatterns` from `readFileSync(new URL('../../.oxfmtrc.json', import.meta.url))`.
    const computedIgnoreDir = path.join(tmpDir, 'computed-ignore');
    const childDir = path.join(computedIgnoreDir, 'packages', 'child');
    fs.mkdirSync(childDir, { recursive: true });
    const computedOxfmtPath = path.join(computedIgnoreDir, '.oxfmtrc.json');
    fs.writeFileSync(computedOxfmtPath, oxfmtContent);
    fs.writeFileSync(path.join(computedIgnoreDir, 'vite.config.mjs'), 'export default {};\n');
    fs.writeFileSync(
      path.join(computedIgnoreDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(
      path.join(childDir, 'package.json'),
      JSON.stringify({ name: 'child', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(
      path.join(childDir, 'vite.config.mjs'),
      `import { readFileSync } from 'node:fs';
export default {
  fmt: {
    ignorePatterns: JSON.parse(readFileSync(new URL('../../.oxfmtrc.json', import.meta.url), 'utf8')).ignorePatterns,
  },
};
`,
    );
    const computedIgnoreWorkspace = {
      ...makeWorkspaceInfo(computedIgnoreDir, PackageManager.pnpm),
      isMonorepo: true,
      packages: [{ name: 'child', path: 'packages/child' }],
    };
    expect(hasStandaloneOxcConfigs(computedIgnoreWorkspace)).toBe(false);
    expect(hasStandaloneOxcConfigs(computedIgnoreWorkspace, { includeConflicts: true })).toBe(
      false,
    );
  });

  it('preserves tsdown when a conditional defineConfig build branch cannot be wired and builds the configured output filename', () => {
    const caseDir = path.join(tmpDir, 'conditional-build-branch');
    const srcDir = path.join(caseDir, 'src');
    const viteConfigPath = path.join(caseDir, 'vite.config.ts');
    const tsdownConfigPath = path.join(caseDir, 'tsdown.config.ts');
    const originalViteConfig = `import { defineConfig } from 'vite-plus';

function createBuildConfig() {
  return { build: { sourcemap: true } };
}

export default defineConfig(({ command }) => {
  if (command === 'build') {
    return createBuildConfig();
  }
  return { server: { port: 3000 } };
});
`;
    const originalTsdownConfig =
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/cli.ts'], format: ['cjs'] });\n";

    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(
      path.join(caseDir, 'package.json'),
      JSON.stringify(
        {
          name: 'conditional-build-branch',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(viteConfigPath, originalViteConfig);
    fs.writeFileSync(tsdownConfigPath, originalTsdownConfig);
    fs.writeFileSync(path.join(srcDir, 'cli.ts'), "export const cli = 'migrated';\n");
    fs.writeFileSync(path.join(srcDir, 'index.ts'), "export const index = 'default-entry';\n");

    finalizeExistingVitePlusFullConfigs(makeWorkspaceInfo(caseDir, PackageManager.pnpm), {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });

    const pkg = readJson(path.join(caseDir, 'package.json'));
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(originalViteConfig);
    expect(pkg.scripts).toEqual({ build: 'tsdown' });
    expect(pkg.devDependencies).toEqual({ 'vite-plus': 'latest', tsdown: '0.22.14' });
    expect(fs.readFileSync(tsdownConfigPath, 'utf8')).toBe(originalTsdownConfig);

    // Run local tsdown without network access against the preserved project config and verify
    // it emits dist/cli.cjs rather than falling back to dist/index.mjs.
    const cliRequire = createRequire(import.meta.url);
    const tsdownRun = cliRequire.resolve('tsdown/run');
    const tsdownPkgDir = path.dirname(cliRequire.resolve('tsdown/package.json'));
    fs.mkdirSync(path.join(caseDir, 'node_modules'), { recursive: true });
    fs.symlinkSync(tsdownPkgDir, path.join(caseDir, 'node_modules', 'tsdown'), 'junction');

    execFileSync(process.execPath, [tsdownRun], { cwd: caseDir, stdio: 'pipe' });
    expect(fs.existsSync(path.join(caseDir, 'dist', 'cli.cjs'))).toBe(true);
    expect(fs.existsSync(path.join(caseDir, 'dist', 'index.mjs'))).toBe(false);
  });

  it('preserves tsdown for non-defineConfig, ternary, implicit fallthrough, and JSON conditional callbacks while wiring all-literal branches', () => {
    const preservedCases: Array<{
      name: string;
      viteConfig: string;
      tsdownFile: 'tsdown.config.ts' | 'tsdown.config.json';
      tsdownContent: string;
    }> = [
      {
        name: 'non-define-config-callback',
        viteConfig: `import { defineConfig } from 'vite-plus';

function createBuildConfig() {
  return { build: { sourcemap: true } };
}

export default ({ command }: { command: string }) => {
  if (command === 'build') return createBuildConfig();
  return defineConfig({ server: { port: 3000 } });
};
`,
        tsdownFile: 'tsdown.config.ts',
        tsdownContent:
          "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/cli.ts'], format: ['cjs'] });\n",
      },
      {
        name: 'ternary-callback',
        viteConfig: `import { defineConfig } from 'vite-plus';

function createBuildConfig() {
  return { build: { sourcemap: true } };
}

export default defineConfig(({ command }) =>
  command === 'build' ? createBuildConfig() : { server: { port: 3000 } },
);
`,
        tsdownFile: 'tsdown.config.ts',
        tsdownContent:
          "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/cli.ts'], format: ['cjs'] });\n",
      },
      {
        name: 'implicit-fallthrough-callback',
        viteConfig: `import { defineConfig } from 'vite-plus';

export default defineConfig(({ command }) => {
  if (command === 'serve') return { server: { port: 3000 } };
});
`,
        tsdownFile: 'tsdown.config.ts',
        tsdownContent:
          "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/cli.ts'], format: ['cjs'] });\n",
      },
      {
        name: 'json-conditional-callback',
        viteConfig: `import { defineConfig } from 'vite-plus';

function createBuildConfig() {
  return { build: { sourcemap: true } };
}

export default defineConfig(({ command }) => {
  if (command === 'build') {
    return createBuildConfig();
  }
  return { server: { port: 3000 } };
});
`,
        tsdownFile: 'tsdown.config.json',
        tsdownContent: JSON.stringify({ entry: ['src/cli.ts'], format: ['cjs'] }, null, 2),
      },
    ];

    for (const testCase of preservedCases) {
      const caseDir = path.join(tmpDir, testCase.name);
      const viteConfigPath = path.join(caseDir, 'vite.config.ts');
      const tsdownConfigPath = path.join(caseDir, testCase.tsdownFile);
      fs.mkdirSync(caseDir, { recursive: true });
      fs.writeFileSync(
        path.join(caseDir, 'package.json'),
        JSON.stringify(
          {
            name: testCase.name,
            scripts: { build: 'tsdown' },
            devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(viteConfigPath, testCase.viteConfig);
      fs.writeFileSync(tsdownConfigPath, testCase.tsdownContent);

      finalizeExistingVitePlusFullConfigs(makeWorkspaceInfo(caseDir, PackageManager.pnpm), {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: true,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      });

      const pkg = readJson(path.join(caseDir, 'package.json'));
      expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(testCase.viteConfig);
      expect(fs.existsSync(tsdownConfigPath)).toBe(true);
      expect(fs.readFileSync(tsdownConfigPath, 'utf8')).toBe(testCase.tsdownContent);
      expect(pkg.scripts).toEqual({ build: 'tsdown' });
      expect(pkg.devDependencies).toEqual({ 'vite-plus': 'latest', tsdown: '0.22.14' });
    }

    // Positive case: both conditional branches return object literals, so pack is wired into both.
    const positiveDir = path.join(tmpDir, 'conditional-all-object-literals');
    const positiveViteConfigPath = path.join(positiveDir, 'vite.config.ts');
    const positiveTsdownConfigPath = path.join(positiveDir, 'tsdown.config.ts');
    fs.mkdirSync(positiveDir, { recursive: true });
    fs.writeFileSync(
      path.join(positiveDir, 'package.json'),
      JSON.stringify(
        {
          name: 'conditional-all-object-literals',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      positiveViteConfigPath,
      `import { defineConfig } from 'vite-plus';

export default defineConfig(({ command }) => {
  if (command === 'build') {
    return { build: { sourcemap: true } };
  }
  return { server: { port: 3000 } };
});
`,
    );
    fs.writeFileSync(
      positiveTsdownConfigPath,
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/cli.ts'], format: ['cjs'] });\n",
    );

    finalizeExistingVitePlusFullConfigs(makeWorkspaceInfo(positiveDir, PackageManager.pnpm), {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });

    const positiveViteContent = fs.readFileSync(positiveViteConfigPath, 'utf8');
    const positivePkg = readJson(path.join(positiveDir, 'package.json'));
    expect(positiveViteContent).toContain("import tsdownConfig from './tsdown.config.js';");
    expect(positiveViteContent.split('pack: tsdownConfig').length - 1).toBe(2);
    expect(positiveViteContent).toContain('build: { sourcemap: true }');
    expect(positiveViteContent).toContain('server: { port: 3000 }');
    expect(positivePkg.scripts).toEqual({ build: 'vp pack' });
    expect(positivePkg.devDependencies).toEqual({ 'vite-plus': 'latest' });
    expect(fs.readFileSync(positiveTsdownConfigPath, 'utf8')).toContain("from 'vite-plus/pack'");
  });

  it('retains a workspace member tsdown devDependency when root or sibling scripts or run.tasks target it', () => {
    const emptyViteConfig =
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n";
    const sampleTsdownConfig =
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n";

    const rootTargetingScripts: Array<{
      name: string;
      script: string;
      retainsOther?: boolean;
    }> = [
      { name: 'pnpm-filter-name', script: 'pnpm --filter legacy exec tsdown' },
      { name: 'pnpm-dir', script: 'pnpm -C packages/legacy exec tsdown' },
      { name: 'pnpm-filter-path', script: 'pnpm --filter ./packages/legacy exec tsdown' },
      { name: 'pnpm-filter-pipe', script: 'pnpm --filter legacy exec tsdown | tee build.log' },
      { name: 'npm-w-exec', script: 'npm -w legacy exec -- tsdown' },
      { name: 'npm-exec-trailing-w', script: 'npm exec tsdown -w legacy' },
      { name: 'npx-trailing-w', script: 'npx tsdown -w legacy' },
      { name: 'yarn-workspace', script: 'yarn workspace legacy exec tsdown' },
      { name: 'bun-filter', script: 'bun --filter legacy tsdown' },
      { name: 'cd-pipe', script: 'cd packages/legacy && pnpm exec tsdown --watch | tee log' },
      { name: 'pnpm-recursive', script: 'pnpm -r exec tsdown', retainsOther: true },
    ];

    for (const testCase of rootTargetingScripts) {
      const caseDir = path.join(tmpDir, `ws-tsdown-${testCase.name}`);
      const legacyDir = path.join(caseDir, 'packages', 'legacy');
      const otherDir = path.join(caseDir, 'packages', 'other');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.mkdirSync(otherDir, { recursive: true });

      fs.writeFileSync(
        path.join(caseDir, 'package.json'),
        JSON.stringify(
          {
            name: 'root',
            scripts: { 'build:legacy': testCase.script },
            devDependencies: { 'vite-plus': 'latest' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(path.join(caseDir, 'vite.config.ts'), emptyViteConfig);
      fs.writeFileSync(path.join(caseDir, 'tsdown.config.ts'), sampleTsdownConfig);

      fs.writeFileSync(
        path.join(legacyDir, 'package.json'),
        JSON.stringify(
          {
            name: 'legacy',
            devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(path.join(legacyDir, 'vite.config.ts'), emptyViteConfig);
      fs.writeFileSync(path.join(legacyDir, 'tsdown.config.ts'), sampleTsdownConfig);

      fs.writeFileSync(
        path.join(otherDir, 'package.json'),
        JSON.stringify(
          {
            name: 'other',
            scripts: { build: 'tsdown' },
            devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(path.join(otherDir, 'vite.config.ts'), emptyViteConfig);
      fs.writeFileSync(path.join(otherDir, 'tsdown.config.ts'), sampleTsdownConfig);

      const workspaceInfo = {
        ...makeWorkspaceInfo(caseDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [
          { name: 'legacy', path: 'packages/legacy' },
          { name: 'other', path: 'packages/other' },
        ],
      };

      finalizeExistingVitePlusFullConfigs(workspaceInfo, {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: true,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      });

      const rootPkg = readJson(path.join(caseDir, 'package.json'));
      const legacyPkg = readJson(path.join(legacyDir, 'package.json'));
      const otherPkg = readJson(path.join(otherDir, 'package.json'));
      expect(rootPkg.scripts).toEqual({ 'build:legacy': testCase.script });
      expect(legacyPkg.devDependencies).toEqual({ 'vite-plus': 'latest', tsdown: '0.22.14' });
      expect(otherPkg.scripts).toEqual({ build: 'vp pack' });
      expect(otherPkg.devDependencies).toEqual(
        testCase.retainsOther
          ? { 'vite-plus': 'latest', tsdown: '0.22.14' }
          : { 'vite-plus': 'latest' },
      );
    }

    // Sibling member script targeting packages/legacy retains legacy's tsdown only.
    const siblingDir = path.join(tmpDir, 'ws-tsdown-sibling');
    const siblingAppDir = path.join(siblingDir, 'packages', 'app');
    const siblingLegacyDir = path.join(siblingDir, 'packages', 'legacy');
    const siblingOtherDir = path.join(siblingDir, 'packages', 'other');
    fs.mkdirSync(siblingAppDir, { recursive: true });
    fs.mkdirSync(siblingLegacyDir, { recursive: true });
    fs.mkdirSync(siblingOtherDir, { recursive: true });
    fs.writeFileSync(
      path.join(siblingDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(path.join(siblingDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(
      path.join(siblingAppDir, 'package.json'),
      JSON.stringify(
        {
          name: 'app',
          scripts: { 'build:legacy': 'pnpm --filter legacy exec tsdown' },
          devDependencies: { 'vite-plus': 'latest' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(siblingLegacyDir, 'package.json'),
      JSON.stringify(
        { name: 'legacy', devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' } },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(siblingLegacyDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(path.join(siblingLegacyDir, 'tsdown.config.ts'), sampleTsdownConfig);
    fs.writeFileSync(
      path.join(siblingOtherDir, 'package.json'),
      JSON.stringify(
        {
          name: 'other',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(siblingOtherDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(path.join(siblingOtherDir, 'tsdown.config.ts'), sampleTsdownConfig);

    finalizeExistingVitePlusFullConfigs(
      {
        ...makeWorkspaceInfo(siblingDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [
          { name: 'app', path: 'packages/app' },
          { name: 'legacy', path: 'packages/legacy' },
          { name: 'other', path: 'packages/other' },
        ],
      },
      {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: true,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      },
    );
    expect(readJson(path.join(siblingLegacyDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
      tsdown: '0.22.14',
    });
    expect(readJson(path.join(siblingOtherDir, 'package.json')).scripts).toEqual({
      build: 'vp pack',
    });
    expect(readJson(path.join(siblingOtherDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
    });

    // Member script targeting workspace root via `pnpm -w exec tsdown` retains root's tsdown.
    const rootTargetDir = path.join(tmpDir, 'ws-tsdown-member-to-root');
    const rootTargetAppDir = path.join(rootTargetDir, 'packages', 'app');
    const rootTargetOtherDir = path.join(rootTargetDir, 'packages', 'other');
    fs.mkdirSync(rootTargetAppDir, { recursive: true });
    fs.mkdirSync(rootTargetOtherDir, { recursive: true });
    fs.writeFileSync(
      path.join(rootTargetDir, 'package.json'),
      JSON.stringify(
        { name: 'root', devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' } },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(rootTargetDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(path.join(rootTargetDir, 'tsdown.config.ts'), sampleTsdownConfig);
    fs.writeFileSync(
      path.join(rootTargetAppDir, 'package.json'),
      JSON.stringify(
        {
          name: 'app',
          scripts: { 'build:root': 'pnpm -w exec tsdown' },
          devDependencies: { 'vite-plus': 'latest' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(rootTargetOtherDir, 'package.json'),
      JSON.stringify(
        {
          name: 'other',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(rootTargetOtherDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(path.join(rootTargetOtherDir, 'tsdown.config.ts'), sampleTsdownConfig);

    finalizeExistingVitePlusFullConfigs(
      {
        ...makeWorkspaceInfo(rootTargetDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [
          { name: 'app', path: 'packages/app' },
          { name: 'other', path: 'packages/other' },
        ],
      },
      {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: true,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      },
    );
    expect(readJson(path.join(rootTargetDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
      tsdown: '0.22.14',
    });
    expect(readJson(path.join(rootTargetOtherDir, 'package.json')).scripts).toEqual({
      build: 'vp pack',
    });
    expect(readJson(path.join(rootTargetOtherDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
    });

    // Root vite.config.ts `run.tasks` entry with `cwd` targeting packages/legacy retains legacy's tsdown.
    const taskCwdDir = path.join(tmpDir, 'ws-tsdown-run-task-cwd');
    const taskLegacyDir = path.join(taskCwdDir, 'packages', 'legacy');
    const taskOtherDir = path.join(taskCwdDir, 'packages', 'other');
    fs.mkdirSync(taskLegacyDir, { recursive: true });
    fs.mkdirSync(taskOtherDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskCwdDir, 'package.json'),
      JSON.stringify({ name: 'root', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(
      path.join(taskCwdDir, 'vite.config.ts'),
      `import { defineConfig } from 'vite-plus';

export default defineConfig({
  run: {
    tasks: {
      'build-legacy': {
        command: 'pnpm exec tsdown',
        cwd: 'packages/legacy',
      },
    },
  },
});
`,
    );
    fs.writeFileSync(
      path.join(taskLegacyDir, 'package.json'),
      JSON.stringify(
        { name: 'legacy', devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' } },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(taskLegacyDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(path.join(taskLegacyDir, 'tsdown.config.ts'), sampleTsdownConfig);
    fs.writeFileSync(
      path.join(taskOtherDir, 'package.json'),
      JSON.stringify(
        {
          name: 'other',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(taskOtherDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(path.join(taskOtherDir, 'tsdown.config.ts'), sampleTsdownConfig);

    finalizeExistingVitePlusFullConfigs(
      {
        ...makeWorkspaceInfo(taskCwdDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [
          { name: 'legacy', path: 'packages/legacy' },
          { name: 'other', path: 'packages/other' },
        ],
      },
      {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: true,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      },
    );
    expect(readJson(path.join(taskLegacyDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
      tsdown: '0.22.14',
    });
    expect(readJson(path.join(taskOtherDir, 'package.json')).scripts).toEqual({
      build: 'vp pack',
    });
    expect(readJson(path.join(taskOtherDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
    });
  });

  it('preserves standalone Oxc configs reached transitively through explicitly selected CLI configs', () => {
    const oxlintContent = JSON.stringify({ rules: { 'no-console': 'warn' } }, null, 2);
    const oxfmtContent = JSON.stringify({ semi: false }, null, 2);
    const emptyViteConfig = 'export default {};\n';

    const cases: Array<{
      name: string;
      targetFile: '.oxlintrc.json' | '.oxfmtrc.json';
      viteConfig?: string;
      scripts?: Record<string, string>;
      extraFiles: Record<string, string>;
      packages?: Array<{ name: string; path: string }>;
    }> = [
      {
        name: 'oxlint-direct-extends',
        targetFile: '.oxlintrc.json',
        scripts: { 'lint:ci': 'vp lint -c .oxlintrc.ci.json index.js' },
        extraFiles: {
          '.oxlintrc.ci.json': JSON.stringify({ extends: ['./.oxlintrc.json'] }, null, 2),
        },
      },
      {
        name: 'oxlint-jsonc-chain',
        targetFile: '.oxlintrc.json',
        scripts: { 'lint:ci': 'vp lint --config .oxlintrc.ci.jsonc index.js' },
        extraFiles: {
          '.oxlintrc.ci.jsonc': `// CI overrides
{
  "extends": [
    "./.oxlintrc.shared.jsonc",
  ],
}
`,
          '.oxlintrc.shared.jsonc': `/* shared base */
{
  "extends": ["./.oxlintrc.json",],
}
`,
        },
      },
      {
        name: 'oxlint-subdir-extends',
        targetFile: '.oxlintrc.json',
        scripts: { 'lint:ci': 'vp lint -c config/.oxlintrc.ci.json index.js' },
        extraFiles: {
          'config/.oxlintrc.ci.json': JSON.stringify({ extends: ['../.oxlintrc.json'] }, null, 2),
        },
      },
      {
        name: 'oxlint-cycle-reaching-target',
        targetFile: '.oxlintrc.json',
        scripts: { 'lint:ci': 'vp lint -c a.json index.js' },
        extraFiles: {
          'a.json': JSON.stringify({ extends: ['./b.json'] }, null, 2),
          'b.json': JSON.stringify({ extends: ['./a.json', './.oxlintrc.json'] }, null, 2),
        },
      },
      {
        name: 'vite-hooks-selected-extends',
        targetFile: '.oxlintrc.json',
        extraFiles: {
          '.vite-hooks/pre-commit': '#!/bin/sh\nvp lint -c .oxlintrc.ci.json index.js\n',
          '.oxlintrc.ci.json': JSON.stringify({ extends: ['./.oxlintrc.json'] }, null, 2),
        },
      },
      {
        name: 'staged-selected-extends',
        targetFile: '.oxlintrc.json',
        viteConfig: `export default {
  staged: {
    '*.js': ['vp lint -c .oxlintrc.ci.json'],
  },
};
`,
        extraFiles: {
          '.oxlintrc.ci.json': JSON.stringify({ extends: ['./.oxlintrc.json'] }, null, 2),
        },
      },
      {
        name: 'run-tasks-selected-extends',
        targetFile: '.oxlintrc.json',
        viteConfig: `export default {
  run: {
    tasks: {
      lint: {
        command: 'vp lint -c .oxlintrc.ci.json',
      },
    },
  },
};
`,
        extraFiles: {
          '.oxlintrc.ci.json': JSON.stringify({ extends: ['./.oxlintrc.json'] }, null, 2),
        },
      },
      {
        name: 'forwarded-npm-selected-extends',
        targetFile: '.oxlintrc.json',
        scripts: {
          lint: 'vp lint',
          'lint:ci': 'npm run lint -- -c .oxlintrc.ci.json index.js',
        },
        extraFiles: {
          '.oxlintrc.ci.json': JSON.stringify({ extends: ['./.oxlintrc.json'] }, null, 2),
        },
      },
      {
        name: 'vp-build-selected-module',
        targetFile: '.oxfmtrc.json',
        scripts: { 'build:prod': 'vp build --config vite.prod.config.mjs' },
        extraFiles: {
          'vite.prod.config.mjs':
            "import fmt from './.oxfmtrc.json' with { type: 'json' };\nexport default { fmt };\n",
        },
      },
      {
        name: 'vp-dev-selected-module',
        targetFile: '.oxfmtrc.json',
        scripts: { 'dev:alt': 'vp dev --config vite.dev.config.mjs' },
        extraFiles: {
          'vite.dev.config.mjs':
            "import fmt from './.oxfmtrc.json' with { type: 'json' };\nexport default { fmt };\n",
        },
      },
      {
        name: 'vp-preview-selected-module',
        targetFile: '.oxfmtrc.json',
        scripts: { 'preview:alt': 'vp preview --config vite.preview.config.mjs' },
        extraFiles: {
          'vite.preview.config.mjs':
            "import fmt from './.oxfmtrc.json' with { type: 'json' };\nexport default { fmt };\n",
        },
      },
      {
        name: 'vp-test-selected-module',
        targetFile: '.oxlintrc.json',
        scripts: { 'test:ci': 'vp test --config vitest.ci.config.mjs' },
        extraFiles: {
          'vitest.ci.config.mjs':
            "import lint from './.oxlintrc.json' with { type: 'json' };\nexport default { lint };\n",
        },
      },
      {
        name: 'vite-selected-module',
        targetFile: '.oxfmtrc.json',
        scripts: { 'build:vite': 'vite --config vite.prod.config.mjs' },
        extraFiles: {
          'vite.prod.config.mjs':
            "import fmt from './.oxfmtrc.json' with { type: 'json' };\nexport default { fmt };\n",
        },
      },
      {
        name: 'vitest-root-and-config',
        targetFile: '.oxfmtrc.json',
        scripts: { 'test:app': 'vitest -r packages/app -c vitest.ci.config.mjs' },
        packages: [{ name: 'app', path: 'packages/app' }],
        extraFiles: {
          'packages/app/package.json': JSON.stringify(
            { name: 'app', devDependencies: { 'vite-plus': 'latest' } },
            null,
            2,
          ),
          'packages/app/vitest.ci.config.mjs':
            "import fmt from '../../.oxfmtrc.json' with { type: 'json' };\nexport default { fmt };\n",
        },
      },
      {
        name: 'vp-lint-ts-config',
        targetFile: '.oxlintrc.json',
        scripts: { 'lint:ts': 'vp lint -c oxlint.ci.config.ts' },
        extraFiles: {
          'oxlint.ci.config.ts':
            "import base from './.oxlintrc.json' with { type: 'json' };\nexport default base;\n",
        },
      },
    ];

    for (const testCase of cases) {
      const caseDir = path.join(tmpDir, `selected-cfg-${testCase.name}`);
      const viteConfigPath = path.join(caseDir, 'vite.config.mjs');
      const viteConfigContent = testCase.viteConfig ?? emptyViteConfig;
      const targetPath = path.join(caseDir, testCase.targetFile);
      const targetContent = testCase.targetFile === '.oxlintrc.json' ? oxlintContent : oxfmtContent;

      fs.mkdirSync(caseDir, { recursive: true });
      fs.writeFileSync(
        path.join(caseDir, 'package.json'),
        JSON.stringify(
          {
            name: testCase.name,
            scripts: testCase.scripts,
            devDependencies: { 'vite-plus': 'latest' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(viteConfigPath, viteConfigContent);
      fs.writeFileSync(targetPath, targetContent);
      for (const [relPath, content] of Object.entries(testCase.extraFiles)) {
        const fullPath = path.join(caseDir, relPath);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content);
      }

      const workspaceInfo = testCase.packages
        ? {
            ...makeWorkspaceInfo(caseDir, PackageManager.pnpm),
            isMonorepo: true,
            packages: testCase.packages,
          }
        : makeWorkspaceInfo(caseDir, PackageManager.pnpm);

      expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
      expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(false);

      const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: false,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      });
      expect(result).toEqual({ changed: false, needsInstall: false });
      expect(fs.readFileSync(targetPath, 'utf8')).toBe(targetContent);
      expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(viteConfigContent);
    }
  });

  it('still merges standalone Oxc configs when explicitly selected configs do not reach them or only cycle without them', () => {
    const oxlintContent = JSON.stringify({ rules: { 'no-console': 'warn' } }, null, 2);
    const oxfmtContent = JSON.stringify({ semi: false }, null, 2);
    const baseViteConfig =
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n";

    const negativeCases: Array<{
      name: string;
      targetFile: '.oxlintrc.json' | '.oxfmtrc.json';
      expectedMergedSnippet: string;
      scripts: Record<string, string>;
      extraFiles: Record<string, string>;
    }> = [
      {
        name: 'oxlint-no-extends',
        targetFile: '.oxlintrc.json',
        expectedMergedSnippet: '"no-console": "warn"',
        scripts: { 'lint:ci': 'vp lint -c .oxlintrc.ci.json index.js' },
        extraFiles: {
          '.oxlintrc.ci.json': JSON.stringify({ rules: { 'no-debugger': 'error' } }, null, 2),
        },
      },
      {
        name: 'oxlint-unrelated-extends',
        targetFile: '.oxlintrc.json',
        expectedMergedSnippet: '"no-console": "warn"',
        scripts: { 'lint:ci': 'vp lint -c .oxlintrc.ci.json index.js' },
        extraFiles: {
          '.oxlintrc.ci.json': JSON.stringify({ extends: ['./.oxlintrc.other.json'] }, null, 2),
          '.oxlintrc.other.json': JSON.stringify({ rules: { 'no-debugger': 'error' } }, null, 2),
        },
      },
      {
        name: 'oxlint-unrelated-cycle',
        targetFile: '.oxlintrc.json',
        expectedMergedSnippet: '"no-console": "warn"',
        scripts: { 'lint:ci': 'vp lint -c a.json index.js' },
        extraFiles: {
          'a.json': JSON.stringify({ extends: ['./b.json'] }, null, 2),
          'b.json': JSON.stringify({ extends: ['./a.json'] }, null, 2),
        },
      },
      {
        name: 'vp-build-unrelated-module',
        targetFile: '.oxfmtrc.json',
        expectedMergedSnippet: '"semi": false',
        scripts: { 'build:prod': 'vp build --config vite.prod.config.mjs' },
        extraFiles: {
          'vite.prod.config.mjs': 'export default { build: { minify: true } };\n',
        },
      },
    ];

    for (const testCase of negativeCases) {
      const caseDir = path.join(tmpDir, `selected-cfg-neg-${testCase.name}`);
      const viteConfigPath = path.join(caseDir, 'vite.config.ts');
      const targetPath = path.join(caseDir, testCase.targetFile);
      const targetContent = testCase.targetFile === '.oxlintrc.json' ? oxlintContent : oxfmtContent;

      fs.mkdirSync(caseDir, { recursive: true });
      fs.writeFileSync(
        path.join(caseDir, 'package.json'),
        JSON.stringify(
          {
            name: testCase.name,
            scripts: testCase.scripts,
            devDependencies: { 'vite-plus': 'latest' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(viteConfigPath, baseViteConfig);
      fs.writeFileSync(targetPath, targetContent);
      for (const [relPath, content] of Object.entries(testCase.extraFiles)) {
        const fullPath = path.join(caseDir, relPath);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content);
      }

      const workspaceInfo = makeWorkspaceInfo(caseDir, PackageManager.pnpm);
      expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(true);
      expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(true);

      const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: false,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      });
      expect(result).toEqual({ changed: true, needsInstall: false });
      expect(fs.existsSync(targetPath)).toBe(false);
      expect(fs.readFileSync(viteConfigPath, 'utf8')).toContain(testCase.expectedMergedSnippet);
    }
  });

  it('preserves standalone .oxfmtrc.json reached through package #imports and unlinked workspace or local dependencies', () => {
    const oxfmtContent = JSON.stringify({ semi: false }, null, 2);

    const cases: Array<{
      name: string;
      rootPackageJson: JsonObject;
      viteConfig: string;
      extraFiles: Record<string, string>;
      packages?: Array<{ name: string; path: string }>;
    }> = [
      {
        name: 'hash-import-helper',
        rootPackageJson: {
          name: 'root',
          imports: { '#shared': './vite.shared.mjs' },
          devDependencies: { 'vite-plus': 'latest' },
        },
        viteConfig: "import { sharedFmt } from '#shared';\nexport default { fmt: sharedFmt };\n",
        extraFiles: {
          'vite.shared.mjs':
            "import fmt from './.oxfmtrc.json' with { type: 'json' };\nexport const sharedFmt = fmt;\n",
        },
      },
      {
        name: 'hash-import-query',
        rootPackageJson: {
          name: 'root',
          imports: { '#shared': './vite.shared.mjs' },
          devDependencies: { 'vite-plus': 'latest' },
        },
        viteConfig:
          "import { sharedFmt } from '#shared?raw';\nexport default { fmt: sharedFmt };\n",
        extraFiles: {
          'vite.shared.mjs':
            "import fmt from './.oxfmtrc.json' with { type: 'json' };\nexport const sharedFmt = fmt;\n",
        },
      },
      {
        name: 'hash-import-wildcard',
        rootPackageJson: {
          name: 'root',
          imports: { '#shared/*': './helpers/*.mjs' },
          devDependencies: { 'vite-plus': 'latest' },
        },
        viteConfig:
          "import { sharedFmt } from '#shared/fmt';\nexport default { fmt: sharedFmt };\n",
        extraFiles: {
          'helpers/fmt.mjs':
            "import fmt from '../.oxfmtrc.json' with { type: 'json' };\nexport const sharedFmt = fmt;\n",
        },
      },
      {
        name: 'hash-import-direct-json',
        rootPackageJson: {
          name: 'root',
          imports: { '#oxfmt': './.oxfmtrc.json' },
          devDependencies: { 'vite-plus': 'latest' },
        },
        viteConfig: "import fmt from '#oxfmt' with { type: 'json' };\nexport default { fmt };\n",
        extraFiles: {},
      },
      {
        name: 'hash-import-to-unlinked-workspace',
        rootPackageJson: {
          name: 'root',
          imports: { '#shared': '@repo/shared' },
          devDependencies: { 'vite-plus': 'latest' },
        },
        viteConfig: "import { sharedFmt } from '#shared';\nexport default { fmt: sharedFmt };\n",
        packages: [{ name: '@repo/shared', path: 'packages/shared' }],
        extraFiles: {
          'packages/shared/package.json': JSON.stringify(
            { name: '@repo/shared', exports: { '.': './index.mjs' } },
            null,
            2,
          ),
          'packages/shared/index.mjs':
            "import fmt from '../../.oxfmtrc.json' with { type: 'json' };\nexport const sharedFmt = fmt;\n",
        },
      },
      {
        name: 'unlinked-workspace-exports-root',
        rootPackageJson: {
          name: 'root',
          devDependencies: { 'vite-plus': 'latest', '@repo/shared': 'workspace:*' },
        },
        viteConfig:
          "import { sharedFmt } from '@repo/shared';\nexport default { fmt: sharedFmt };\n",
        packages: [{ name: '@repo/shared', path: 'packages/shared' }],
        extraFiles: {
          'packages/shared/package.json': JSON.stringify(
            { name: '@repo/shared', exports: { '.': { import: './src/index.mjs' } } },
            null,
            2,
          ),
          'packages/shared/src/index.mjs':
            "import fmt from '../../../.oxfmtrc.json' with { type: 'json' };\nexport const sharedFmt = fmt;\n",
        },
      },
      {
        name: 'unlinked-workspace-exports-subpath',
        rootPackageJson: {
          name: 'root',
          devDependencies: { 'vite-plus': 'latest', '@repo/shared': 'workspace:*' },
        },
        viteConfig:
          "import { sharedFmt } from '@repo/shared/oxc';\nexport default { fmt: sharedFmt };\n",
        packages: [{ name: '@repo/shared', path: 'packages/shared' }],
        extraFiles: {
          'packages/shared/package.json': JSON.stringify(
            { name: '@repo/shared', exports: { './oxc': './src/oxc.mjs' } },
            null,
            2,
          ),
          'packages/shared/src/oxc.mjs':
            "import fmt from '../../../.oxfmtrc.json' with { type: 'json' };\nexport const sharedFmt = fmt;\n",
        },
      },
      {
        name: 'unlinked-workspace-main-only',
        rootPackageJson: {
          name: 'root',
          devDependencies: { 'vite-plus': 'latest', '@repo/main-shared': 'workspace:*' },
        },
        viteConfig:
          "import { sharedFmt } from '@repo/main-shared';\nexport default { fmt: sharedFmt };\n",
        packages: [{ name: '@repo/main-shared', path: 'packages/main-shared' }],
        extraFiles: {
          'packages/main-shared/package.json': JSON.stringify(
            { name: '@repo/main-shared', main: './entry.mjs' },
            null,
            2,
          ),
          'packages/main-shared/entry.mjs':
            "import fmt from '../../.oxfmtrc.json' with { type: 'json' };\nexport const sharedFmt = fmt;\n",
        },
      },
      {
        name: 'unlinked-workspace-module-only',
        rootPackageJson: {
          name: 'root',
          devDependencies: { 'vite-plus': 'latest', '@repo/module-shared': 'workspace:*' },
        },
        viteConfig:
          "import { sharedFmt } from '@repo/module-shared';\nexport default { fmt: sharedFmt };\n",
        packages: [{ name: '@repo/module-shared', path: 'packages/module-shared' }],
        extraFiles: {
          'packages/module-shared/package.json': JSON.stringify(
            { name: '@repo/module-shared', module: './esm.mjs' },
            null,
            2,
          ),
          'packages/module-shared/esm.mjs':
            "import fmt from '../../.oxfmtrc.json' with { type: 'json' };\nexport const sharedFmt = fmt;\n",
        },
      },
      {
        name: 'file-protocol-local-dep',
        rootPackageJson: {
          name: 'root',
          devDependencies: { 'vite-plus': 'latest', '@local/fmt-helper': 'file:./local-helper' },
        },
        viteConfig:
          "import { sharedFmt } from '@local/fmt-helper';\nexport default { fmt: sharedFmt };\n",
        extraFiles: {
          'local-helper/package.json': JSON.stringify(
            { name: '@local/fmt-helper', exports: { '.': './index.mjs' } },
            null,
            2,
          ),
          'local-helper/index.mjs':
            "import fmt from '../.oxfmtrc.json' with { type: 'json' };\nexport const sharedFmt = fmt;\n",
        },
      },
      {
        name: 'link-protocol-local-dep',
        rootPackageJson: {
          name: 'root',
          devDependencies: { 'vite-plus': 'latest', '@local/fmt-helper': 'link:./local-helper' },
        },
        viteConfig:
          "import { sharedFmt } from '@local/fmt-helper';\nexport default { fmt: sharedFmt };\n",
        extraFiles: {
          'local-helper/package.json': JSON.stringify(
            { name: '@local/fmt-helper', main: './index.mjs' },
            null,
            2,
          ),
          'local-helper/index.mjs':
            "import fmt from '../.oxfmtrc.json' with { type: 'json' };\nexport const sharedFmt = fmt;\n",
        },
      },
      {
        name: 'selected-config-with-hash-import',
        rootPackageJson: {
          name: 'root',
          imports: { '#shared': './vite.shared.mjs' },
          scripts: { 'build:prod': 'vp build --config vite.prod.config.mjs' },
          devDependencies: { 'vite-plus': 'latest' },
        },
        viteConfig: 'export default {};\n',
        extraFiles: {
          'vite.prod.config.mjs':
            "import { sharedFmt } from '#shared';\nexport default { fmt: sharedFmt };\n",
          'vite.shared.mjs':
            "import fmt from './.oxfmtrc.json' with { type: 'json' };\nexport const sharedFmt = fmt;\n",
        },
      },
      {
        name: 'selected-config-with-unlinked-workspace',
        rootPackageJson: {
          name: 'root',
          scripts: { 'build:prod': 'vp build --config vite.prod.config.mjs' },
          devDependencies: { 'vite-plus': 'latest', '@repo/shared': 'workspace:*' },
        },
        viteConfig: 'export default {};\n',
        packages: [{ name: '@repo/shared', path: 'packages/shared' }],
        extraFiles: {
          'vite.prod.config.mjs':
            "import { sharedFmt } from '@repo/shared';\nexport default { fmt: sharedFmt };\n",
          'packages/shared/package.json': JSON.stringify(
            { name: '@repo/shared', exports: { '.': './index.mjs' } },
            null,
            2,
          ),
          'packages/shared/index.mjs':
            "import fmt from '../../.oxfmtrc.json' with { type: 'json' };\nexport const sharedFmt = fmt;\n",
        },
      },
    ];

    for (const testCase of cases) {
      const caseDir = path.join(tmpDir, `imports-res-${testCase.name}`);
      const viteConfigPath = path.join(caseDir, 'vite.config.mjs');
      const oxfmtPath = path.join(caseDir, '.oxfmtrc.json');
      fs.mkdirSync(caseDir, { recursive: true });
      fs.writeFileSync(
        path.join(caseDir, 'package.json'),
        JSON.stringify(testCase.rootPackageJson, null, 2),
      );
      fs.writeFileSync(viteConfigPath, testCase.viteConfig);
      fs.writeFileSync(oxfmtPath, oxfmtContent);
      for (const [relPath, content] of Object.entries(testCase.extraFiles)) {
        const fullPath = path.join(caseDir, relPath);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content);
      }

      const workspaceInfo = testCase.packages
        ? {
            ...makeWorkspaceInfo(caseDir, PackageManager.pnpm),
            isMonorepo: true,
            packages: testCase.packages,
          }
        : makeWorkspaceInfo(caseDir, PackageManager.pnpm);

      expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
      expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(false);

      const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: false,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      });
      expect(result).toEqual({ changed: false, needsInstall: false });
      expect(fs.readFileSync(oxfmtPath, 'utf8')).toBe(oxfmtContent);
      expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(testCase.viteConfig);
    }
  });

  it('still merges standalone .oxfmtrc.json when an unlinked workspace package does not reference it', () => {
    const caseDir = path.join(tmpDir, 'unlinked-workspace-unrelated');
    const pluginsDir = path.join(caseDir, 'packages', 'vite-plugins');
    const viteConfigPath = path.join(caseDir, 'vite.config.ts');
    const oxfmtPath = path.join(caseDir, '.oxfmtrc.json');
    fs.mkdirSync(pluginsDir, { recursive: true });

    fs.writeFileSync(
      path.join(caseDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          devDependencies: { 'vite-plus': 'latest', '@repo/vite-plugins': 'workspace:*' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      viteConfigPath,
      `import { demoPlugin } from '@repo/vite-plugins';
import { defineConfig } from 'vite-plus';

export default defineConfig({ plugins: [demoPlugin()] });
`,
    );
    fs.writeFileSync(oxfmtPath, JSON.stringify({ semi: false }, null, 2));
    fs.writeFileSync(
      path.join(pluginsDir, 'package.json'),
      JSON.stringify({ name: '@repo/vite-plugins', exports: { '.': './index.mjs' } }, null, 2),
    );
    fs.writeFileSync(
      path.join(pluginsDir, 'index.mjs'),
      "export function demoPlugin() {\n  return { name: 'demo' };\n}\n",
    );

    const workspaceInfo = {
      ...makeWorkspaceInfo(caseDir, PackageManager.pnpm),
      isMonorepo: true,
      packages: [{ name: '@repo/vite-plugins', path: 'packages/vite-plugins' }],
    };
    expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(true);
    expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(true);

    const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: false,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });
    expect(result).toEqual({ changed: true, needsInstall: false });
    expect(fs.existsSync(oxfmtPath)).toBe(false);
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toContain('"semi": false');
  });

  it('preserves standalone .oxfmtrc.json when a linked workspace helper references it through main or module entry', () => {
    const oxfmtContent = JSON.stringify({ semi: false }, null, 2);
    const viteConfig = `import { sharedFmt } from '@repo/helper';
import { defineConfig } from 'vite-plus';

export default defineConfig({ fmt: sharedFmt });
`;
    const cases: Array<{
      name: string;
      cjsEntry: string;
      esmEntry: string;
    }> = [
      {
        name: 'main-references-oxfmt',
        cjsEntry:
          "const fmt = require('../../../.oxfmtrc.json');\nmodule.exports = { sharedFmt: fmt };\n",
        esmEntry: 'export const sharedFmt = { semi: true };\n',
      },
      {
        name: 'module-references-oxfmt',
        cjsEntry: 'module.exports = { sharedFmt: { semi: true } };\n',
        esmEntry:
          "import fmt from '../../../.oxfmtrc.json' with { type: 'json' };\nexport const sharedFmt = fmt;\n",
      },
    ];

    for (const testCase of cases) {
      const caseDir = path.join(tmpDir, `linked-helper-${testCase.name}`);
      const helperDir = path.join(caseDir, 'packages', 'helper');
      const scopeDir = path.join(caseDir, 'node_modules', '@repo');
      const viteConfigPath = path.join(caseDir, 'vite.config.ts');
      const oxfmtPath = path.join(caseDir, '.oxfmtrc.json');
      fs.mkdirSync(path.join(helperDir, 'cjs'), { recursive: true });
      fs.mkdirSync(path.join(helperDir, 'esm'), { recursive: true });
      fs.mkdirSync(scopeDir, { recursive: true });

      fs.writeFileSync(
        path.join(caseDir, 'package.json'),
        JSON.stringify(
          {
            name: 'root',
            devDependencies: { 'vite-plus': 'latest', '@repo/helper': 'workspace:*' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(viteConfigPath, viteConfig);
      fs.writeFileSync(oxfmtPath, oxfmtContent);
      fs.writeFileSync(
        path.join(helperDir, 'package.json'),
        JSON.stringify(
          {
            name: '@repo/helper',
            main: './cjs/index.cjs',
            module: './esm/index.mjs',
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(path.join(helperDir, 'cjs', 'index.cjs'), testCase.cjsEntry);
      fs.writeFileSync(path.join(helperDir, 'esm', 'index.mjs'), testCase.esmEntry);
      fs.symlinkSync(helperDir, path.join(scopeDir, 'helper'), 'junction');

      const workspaceInfo = {
        ...makeWorkspaceInfo(caseDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [{ name: '@repo/helper', path: 'packages/helper' }],
      };

      expect(hasStandaloneOxcConfigs(workspaceInfo)).toBe(false);
      expect(hasStandaloneOxcConfigs(workspaceInfo, { includeConflicts: true })).toBe(false);

      const result = finalizeExistingVitePlusFullConfigs(workspaceInfo, {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: false,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      });
      expect(result).toEqual({ changed: false, needsInstall: false });
      expect(fs.readFileSync(oxfmtPath, 'utf8')).toBe(oxfmtContent);
      expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(viteConfig);
    }
  });

  it('matches unique scoped pnpm --filter targets and preserves hoisted root tsdown for unresolved filters', () => {
    const emptyViteConfig =
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n";
    const sampleTsdownConfig =
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n";

    // Unique unscoped `pnpm --filter legacy` matches `@repo/legacy` only.
    const scopedDir = path.join(tmpDir, 'ws-tsdown-scoped-filter');
    const scopedLegacyDir = path.join(scopedDir, 'packages', 'legacy');
    const scopedOtherDir = path.join(scopedDir, 'packages', 'other');
    fs.mkdirSync(scopedLegacyDir, { recursive: true });
    fs.mkdirSync(scopedOtherDir, { recursive: true });

    fs.writeFileSync(
      path.join(scopedDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          scripts: { 'build:legacy': 'pnpm --filter legacy exec tsdown' },
          devDependencies: { 'vite-plus': 'latest' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(scopedDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(
      path.join(scopedLegacyDir, 'package.json'),
      JSON.stringify(
        {
          name: '@repo/legacy',
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(scopedLegacyDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(path.join(scopedLegacyDir, 'tsdown.config.ts'), sampleTsdownConfig);
    fs.writeFileSync(
      path.join(scopedOtherDir, 'package.json'),
      JSON.stringify(
        {
          name: '@repo/other',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(scopedOtherDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(path.join(scopedOtherDir, 'tsdown.config.ts'), sampleTsdownConfig);

    finalizeExistingVitePlusFullConfigs(
      {
        ...makeWorkspaceInfo(scopedDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [
          { name: '@repo/legacy', path: 'packages/legacy' },
          { name: '@repo/other', path: 'packages/other' },
        ],
      },
      {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: true,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      },
    );

    expect(readJson(path.join(scopedDir, 'package.json')).scripts).toEqual({
      'build:legacy': 'pnpm --filter legacy exec tsdown',
    });
    expect(readJson(path.join(scopedLegacyDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
      tsdown: '0.22.14',
    });
    expect(readJson(path.join(scopedOtherDir, 'package.json')).scripts).toEqual({
      build: 'vp pack',
    });
    expect(readJson(path.join(scopedOtherDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
    });

    // Unresolved filter preserves hoisted root tsdown while unrelated migrated packages drop it.
    const unresolvedDir = path.join(tmpDir, 'ws-tsdown-unresolved-filter');
    const unresolvedAppDir = path.join(unresolvedDir, 'packages', 'app');
    const unresolvedOtherDir = path.join(unresolvedDir, 'packages', 'other');
    fs.mkdirSync(unresolvedAppDir, { recursive: true });
    fs.mkdirSync(unresolvedOtherDir, { recursive: true });

    fs.writeFileSync(
      path.join(unresolvedDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(unresolvedDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(
      path.join(unresolvedAppDir, 'package.json'),
      JSON.stringify(
        {
          name: '@repo/app',
          scripts: { 'build:unknown': 'pnpm --filter unknown-pkg exec tsdown' },
          devDependencies: { 'vite-plus': 'latest' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(unresolvedOtherDir, 'package.json'),
      JSON.stringify(
        {
          name: '@repo/other',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(unresolvedOtherDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(path.join(unresolvedOtherDir, 'tsdown.config.ts'), sampleTsdownConfig);

    finalizeExistingVitePlusFullConfigs(
      {
        ...makeWorkspaceInfo(unresolvedDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [
          { name: '@repo/app', path: 'packages/app' },
          { name: '@repo/other', path: 'packages/other' },
        ],
      },
      {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: true,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      },
    );

    expect(readJson(path.join(unresolvedDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
      tsdown: '0.22.14',
    });
    expect(readJson(path.join(unresolvedAppDir, 'package.json')).scripts).toEqual({
      'build:unknown': 'pnpm --filter unknown-pkg exec tsdown',
    });
    expect(readJson(path.join(unresolvedOtherDir, 'package.json')).scripts).toEqual({
      build: 'vp pack',
    });
    expect(readJson(path.join(unresolvedOtherDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
    });
  });

  it('wires pack into export default defineConfig when an unrelated named export has an unsupported callback', () => {
    const caseDir = path.join(tmpDir, 'unrelated-named-export-callback');
    const viteConfigPath = path.join(caseDir, 'vite.config.ts');
    const tsdownConfigPath = path.join(caseDir, 'tsdown.config.ts');
    const previewExport =
      'export const preview = defineConfig(() => {\n  return makePreview();\n});';
    fs.mkdirSync(caseDir, { recursive: true });

    fs.writeFileSync(
      path.join(caseDir, 'package.json'),
      JSON.stringify(
        {
          name: 'unrelated-named-export-callback',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      viteConfigPath,
      `import { defineConfig } from 'vite-plus';\n\n${previewExport}\nexport default defineConfig({});\n`,
    );
    fs.writeFileSync(
      tsdownConfigPath,
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/cli.ts'], format: ['cjs'] });\n",
    );

    finalizeExistingVitePlusFullConfigs(makeWorkspaceInfo(caseDir, PackageManager.pnpm), {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });

    const viteContent = fs.readFileSync(viteConfigPath, 'utf8');
    const pkg = readJson(path.join(caseDir, 'package.json'));
    expect(viteContent).toContain("import tsdownConfig from './tsdown.config.js';");
    expect(viteContent).toContain(previewExport);
    expect(viteContent.split('pack: tsdownConfig').length - 1).toBe(1);
    expect(viteContent).toContain('export default defineConfig({\n  pack: tsdownConfig,');
    expect(pkg.scripts).toEqual({ build: 'vp pack' });
    expect(pkg.devDependencies).toEqual({ 'vite-plus': 'latest' });
    expect(fs.readFileSync(tsdownConfigPath, 'utf8')).toContain("from 'vite-plus/pack'");
  });

  it('rejects wiring pack when an alias of the returned config mutates pack', () => {
    const caseDir = path.join(tmpDir, 'aliased-config-pack-mutation');
    const viteConfigPath = path.join(caseDir, 'vite.config.ts');
    const tsdownConfigPath = path.join(caseDir, 'tsdown.config.ts');
    const viteConfig = `import { defineConfig } from 'vite-plus';

const base = {};
const alias = base;
alias.pack = undefined;
export default defineConfig(() => {
  return base;
});
`;
    const tsdownConfig =
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/cli.ts'], format: ['cjs'] });\n";
    fs.mkdirSync(caseDir, { recursive: true });

    fs.writeFileSync(
      path.join(caseDir, 'package.json'),
      JSON.stringify(
        {
          name: 'aliased-config-pack-mutation',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(viteConfigPath, viteConfig);
    fs.writeFileSync(tsdownConfigPath, tsdownConfig);

    finalizeExistingVitePlusFullConfigs(makeWorkspaceInfo(caseDir, PackageManager.pnpm), {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });

    const pkg = readJson(path.join(caseDir, 'package.json'));
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(viteConfig);
    expect(fs.readFileSync(tsdownConfigPath, 'utf8')).toBe(tsdownConfig);
    expect(pkg.scripts).toEqual({ build: 'tsdown' });
    expect(pkg.devDependencies).toEqual({ 'vite-plus': 'latest', tsdown: '0.22.14' });
  });

  it('preserves tsdown.config.json for workspaces still targeted by surviving tsdown scripts while deleting unused ones', () => {
    const caseDir = path.join(tmpDir, 'deferred-json-tsdown-removal');
    const legacyDir = path.join(caseDir, 'packages', 'legacy');
    const hoistedLegacyDir = path.join(caseDir, 'packages', 'hoisted-legacy');
    const explicitConfigDir = path.join(caseDir, 'packages', 'explicit-config');
    const otherDir = path.join(caseDir, 'packages', 'other');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(hoistedLegacyDir, { recursive: true });
    fs.mkdirSync(explicitConfigDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });

    fs.writeFileSync(
      path.join(caseDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          scripts: {
            'build:legacy': 'pnpm --filter legacy exec tsdown',
            'build:hoisted': 'pnpm --filter hoisted-legacy exec tsdown',
            'build:explicit': 'tsdown --config packages/explicit-config/tsdown.config.json',
          },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(caseDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
    );

    const legacyJsonConfig = JSON.stringify({ entry: ['src/cli.ts'], format: ['cjs'] }, null, 2);
    for (const [dir, name, pkgDeps, scripts] of [
      [legacyDir, 'legacy', { 'vite-plus': 'latest', tsdown: '0.22.14' }, {}],
      [hoistedLegacyDir, 'hoisted-legacy', { 'vite-plus': 'latest' }, {}],
      [explicitConfigDir, 'explicit-config', { 'vite-plus': 'latest' }, {}],
      [otherDir, 'other', { 'vite-plus': 'latest', tsdown: '0.22.14' }, { build: 'tsdown' }],
    ] as const) {
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name, scripts, devDependencies: pkgDeps }, null, 2),
      );
      fs.writeFileSync(
        path.join(dir, 'vite.config.ts'),
        "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
      );
      fs.writeFileSync(path.join(dir, 'tsdown.config.json'), legacyJsonConfig);
    }

    const workspaceInfo = {
      ...makeWorkspaceInfo(caseDir, PackageManager.pnpm),
      isMonorepo: true,
      packages: [
        { name: 'legacy', path: 'packages/legacy' },
        { name: 'hoisted-legacy', path: 'packages/hoisted-legacy' },
        { name: 'explicit-config', path: 'packages/explicit-config' },
        { name: 'other', path: 'packages/other' },
      ],
    };

    finalizeExistingVitePlusFullConfigs(workspaceInfo, {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });

    expect(fs.existsSync(path.join(legacyDir, 'tsdown.config.json'))).toBe(true);
    expect(fs.existsSync(path.join(hoistedLegacyDir, 'tsdown.config.json'))).toBe(true);
    expect(fs.existsSync(path.join(explicitConfigDir, 'tsdown.config.json'))).toBe(true);
    expect(fs.existsSync(path.join(otherDir, 'tsdown.config.json'))).toBe(false);
    expect(readJson(path.join(legacyDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
      tsdown: '0.22.14',
    });
    expect(readJson(path.join(caseDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
      tsdown: '0.22.14',
    });
    expect(readJson(path.join(otherDir, 'package.json')).scripts).toEqual({ build: 'vp pack' });
    expect(readJson(path.join(otherDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
    });

    // A subsequent vp migrate rerun must not delete tsdown.config.json files
    // still required by surviving standalone tsdown commands.
    const rerunResult = finalizeCoreMigrationForExistingVitePlus(workspaceInfo, true);
    expect(rerunResult.tsdownConfig).toBe(false);
    expect(fs.existsSync(path.join(legacyDir, 'tsdown.config.json'))).toBe(true);
    expect(fs.existsSync(path.join(hoistedLegacyDir, 'tsdown.config.json'))).toBe(true);
    expect(fs.existsSync(path.join(explicitConfigDir, 'tsdown.config.json'))).toBe(true);
  });

  it('still wires pack into defineConfig with imported spreads on the fresh migration path', () => {
    const caseDir = path.join(tmpDir, 'fresh-migration-imported-spread');
    fs.mkdirSync(caseDir, { recursive: true });
    const viteConfigPath = path.join(caseDir, 'vite.config.ts');
    fs.writeFileSync(
      path.join(caseDir, 'package.json'),
      JSON.stringify({ name: 'fresh-spread', devDependencies: { 'vite-plus': 'latest' } }, null, 2),
    );
    fs.writeFileSync(
      viteConfigPath,
      "import { defineConfig } from 'vite-plus';\nimport { shared } from './vite.shared.ts';\nexport default defineConfig({ ...shared });\n",
    );
    fs.writeFileSync(
      path.join(caseDir, 'tsdown.config.ts'),
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/cli.ts'], format: ['cjs'] });\n",
    );

    expect(mergeTsdownConfigFile(caseDir, true)).toBe(true);
    const updated = fs.readFileSync(viteConfigPath, 'utf8');
    expect(updated).toContain("import tsdownConfig from './tsdown.config.js'");
    expect(updated).toContain('pack: tsdownConfig');
  });

  it.each([
    [
      'an existing Vite+ project',
      (workspaceInfo: WorkspaceInfo, report: MigrationReport) =>
        finalizeCoreMigrationForExistingVitePlus(workspaceInfo, true, report),
    ],
    [
      'a tsup migration',
      (workspaceInfo: WorkspaceInfo, report: MigrationReport) =>
        finalizeExistingVitePlusFullConfigs(workspaceInfo, {
          eslintMigrated: false,
          prettierMigrated: false,
          tsupMigrated: true,
          report,
        }),
    ],
  ])('lists the tsdown config in each composite project of the Vite config in %s', (_, migrate) => {
    const files = {
      'package.json': '{ "name": "root", "private": true }',
      'tsconfig.json':
        '{ "compilerOptions": { "composite": true }, "include": ["packages/*/vite.config.ts"] }',
      'packages/lib/package.json':
        '{ "name": "lib", "scripts": { "build": "tsdown" }, "devDependencies": { "tsdown": "^0.22.0", "vite-plus": "latest" } }',
      'packages/lib/vite.config.ts':
        "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
      'packages/lib/tsdown.config.mts':
        "import { entry } from './build/entry.cjs';\nexport default { entry };\n",
      'packages/lib/build/entry.cts': "export const entry = 'src/index.ts';\n",
      'packages/lib/tsconfig.node.json':
        '{ "compilerOptions": { "composite": true }, "include": ["vite.config.ts"] }',
      'packages/lib/tsconfig.json': '{ "include": ["vite.config.ts"] }',
      'packages/lib/tsconfig.build.json':
        '{ "extends": "./tsconfig.node.json", "exclude": ["vite.config.ts"] }',
      'packages/lib/tsconfig.vite.json': '{ "extends": "./tsconfig.node.json" }',
    };
    fs.mkdirSync(path.join(tmpDir, 'packages/lib/build'), { recursive: true });
    for (const [file, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(tmpDir, file), content);
    }

    const report = createMigrationReport();

    migrate(
      {
        ...makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [{ name: 'lib', path: 'packages/lib' }],
      },
      report,
    );

    applyMigrationExitCode(report, true);
    expect(report.warnings).toEqual([]);
    expect(process.exitCode).toBeUndefined();
    const include = (file: string) => readJson(path.join(tmpDir, file)).include;
    expect(include('tsconfig.json')).toEqual([
      'packages/*/vite.config.ts',
      'packages/lib/tsdown.config.mts',
      'packages/lib/build/entry.cts',
    ]);
    expect(include('packages/lib/tsconfig.node.json')).toEqual([
      'vite.config.ts',
      'tsdown.config.mts',
      'build/entry.cts',
    ]);
    expect(include('packages/lib/tsconfig.json')).toEqual(['vite.config.ts']);
    expect(readJson(path.join(tmpDir, 'packages/lib/tsconfig.build.json'))).toEqual({
      extends: './tsconfig.node.json',
      exclude: ['vite.config.ts', 'tsdown.config.mts', 'build/entry.cts'],
    });
  });

  it.each([
    [
      'does not allow an import in it',
      { compilerOptions: { noEmit: true }, include: ['vite.config.ts'] },
      /report TS5097: it does not allow the import of '\.\/build\/entry\.ts'\.$/,
    ],
    [
      'gets its files from a base that is not composite',
      {
        extends: './tsconfig.base.json',
        compilerOptions: { composite: true },
      },
      /report TS6307: migration cannot add \S*tsdown\.config\.ts to its files\.$/,
    ],
    [
      'excludes it',
      {
        compilerOptions: { composite: true, noEmit: true, allowImportingTsExtensions: true },
        include: ['vite.config.ts'],
        exclude: ['tsdown.config.ts'],
      },
      /report TS6307: migration cannot add \S*tsdown\.config\.ts to its files\.$/,
    ],
  ])('connects the tsdown config and warns if a TypeScript project %s', (_, tsconfig, reason) => {
    const files = {
      'package.json':
        '{ "name": "lib", "scripts": { "build": "tsdown" }, "devDependencies": { "tsdown": "^0.22.0", "vite-plus": "latest" } }',
      'vite.config.ts': 'export default () => ({});\n',
      'tsdown.config.ts':
        "import { entry } from './build/entry.ts';\nexport default { entry, format: ['cjs'] };\n",
      'build/entry.ts': "export const entry = 'src/cli.ts';\n",
      'tsconfig.base.json':
        '{ "compilerOptions": { "noEmit": true, "allowImportingTsExtensions": true }, "include": ["vite.config.ts"] }',
      'tsconfig.json': JSON.stringify(tsconfig),
    };
    fs.mkdirSync(path.join(tmpDir, 'build'));
    for (const [file, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(tmpDir, file), content);
    }
    const report = createMigrationReport();

    finalizeCoreMigrationForExistingVitePlus(
      makeWorkspaceInfo(tmpDir, PackageManager.pnpm),
      true,
      report,
    );

    expect(fs.readFileSync(path.join(tmpDir, 'vite.config.ts'), 'utf8')).toContain(
      'pack: tsdownConfig',
    );
    expect(readJson(path.join(tmpDir, 'package.json')).scripts).toEqual({ build: 'vp pack' });
    expect(report.warnings).toEqual([expect.stringMatching(reason)]);
  });

  it('retains hoisted root tsdown when an unmigrated member runs indirect shell or loop invocations', () => {
    const caseDir = path.join(tmpDir, 'indirect-shell-hoisted-tsdown');
    const indirectDir = path.join(caseDir, 'packages', 'indirect');
    const otherDir = path.join(caseDir, 'packages', 'other');
    fs.mkdirSync(indirectDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });

    fs.writeFileSync(
      path.join(caseDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(caseDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
    );
    fs.writeFileSync(
      path.join(caseDir, 'tsdown.config.ts'),
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n",
    );

    fs.writeFileSync(
      path.join(indirectDir, 'package.json'),
      JSON.stringify(
        {
          name: '@repo/indirect',
          scripts: {
            build: 'exec "$(command -v tsdown)"',
          },
          devDependencies: { 'vite-plus': 'latest' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(otherDir, 'package.json'),
      JSON.stringify(
        {
          name: '@repo/other',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(otherDir, 'vite.config.ts'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
    );
    fs.writeFileSync(
      path.join(otherDir, 'tsdown.config.ts'),
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n",
    );

    finalizeExistingVitePlusFullConfigs(
      {
        ...makeWorkspaceInfo(caseDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [
          { name: '@repo/indirect', path: 'packages/indirect' },
          { name: '@repo/other', path: 'packages/other' },
        ],
      },
      {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: true,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      },
    );

    expect(readJson(path.join(caseDir, 'package.json')).scripts).toEqual({ build: 'vp pack' });
    expect(readJson(path.join(caseDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
      tsdown: '0.22.14',
    });
    expect(readJson(path.join(otherDir, 'package.json')).scripts).toEqual({ build: 'vp pack' });
    expect(readJson(path.join(otherDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
    });
  });

  it('wires pack into partial-return defineConfig on fresh migration and emits the configured build output', async () => {
    const caseDir = path.join(tmpDir, 'fresh-migration-partial-returns');
    const srcDir = path.join(caseDir, 'src');
    const viteConfigPath = path.join(caseDir, 'vite.config.ts');
    const tsdownConfigPath = path.join(caseDir, 'tsdown.config.ts');
    fs.mkdirSync(srcDir, { recursive: true });

    fs.writeFileSync(
      path.join(caseDir, 'package.json'),
      JSON.stringify(
        {
          name: 'partial-returns-migration',
          scripts: { build: 'tsdown' },
          devDependencies: { vite: '^7.0.0', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      viteConfigPath,
      `import { defineConfig } from 'vite';

export default defineConfig(({ command }) => {
  function devConfig() {
    return { server: { port: 3000 } };
  }
  if (command === 'serve') return devConfig();
  return { build: { sourcemap: true } };
});
`,
    );
    fs.writeFileSync(
      tsdownConfigPath,
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/cli.ts'], format: ['cjs'] });\n",
    );
    fs.writeFileSync(path.join(srcDir, 'cli.ts'), "export const cli = 'ok';\n");
    fs.writeFileSync(path.join(srcDir, 'index.ts'), "export const idx = 'fallback';\n");

    rewriteStandaloneProject(caseDir, makeWorkspaceInfo(caseDir, PackageManager.npm), true, true);

    const viteContent = fs.readFileSync(viteConfigPath, 'utf8');
    const tsdownContent = fs.readFileSync(tsdownConfigPath, 'utf8');
    const pkg = readJson(path.join(caseDir, 'package.json'));

    expect(viteContent).toContain("import tsdownConfig from './tsdown.config.js';");
    expect(viteContent).toContain("import { defineConfig } from 'vite-plus';");
    expect(viteContent).toContain(
      'function devConfig() {\n    return { server: { port: 3000 } };\n  }',
    );
    expect(viteContent).toContain("if (command === 'serve') return devConfig();");
    expect(viteContent.split('pack: tsdownConfig').length - 1).toBe(1);
    expect(viteContent).toContain(
      'return {\n    pack: tsdownConfig,\n    build: { sourcemap: true }\n  }',
    );
    expect(tsdownContent).toContain("from 'vite-plus/pack'");
    expect(pkg.scripts).toEqual({ build: 'vp pack' });
    expect(pkg.devDependencies).not.toHaveProperty('tsdown');

    // Load the migrated vite.config.ts offline via a minimal local vite-plus shim
    // and execute the resolved build-branch pack config with bundled tsdown.
    const realCaseDir = fs.realpathSync(caseDir);
    const vitePlusShimDir = path.join(realCaseDir, 'node_modules', 'vite-plus');
    fs.mkdirSync(vitePlusShimDir, { recursive: true });
    fs.writeFileSync(
      path.join(vitePlusShimDir, 'package.json'),
      JSON.stringify(
        {
          name: 'vite-plus',
          type: 'module',
          exports: { '.': './index.js', './pack': './pack.js' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(vitePlusShimDir, 'index.js'),
      'export const defineConfig = (config) => config;\n',
    );
    fs.writeFileSync(
      path.join(vitePlusShimDir, 'pack.js'),
      'export const defineConfig = (config) => config;\n',
    );

    const buildBranch = await loadUserConfig({
      cwd: realCaseDir,
      configFile: path.join(realCaseDir, 'vite.config.ts'),
      fields: ['pack'],
    });
    const serveBranch = await loadUserConfig({
      cwd: realCaseDir,
      configFile: path.join(realCaseDir, 'vite.config.ts'),
      configEnv: { command: 'serve', mode: 'development', isSsrBuild: false, isPreview: false },
      fields: ['pack'],
    });
    expect(serveBranch?.config.pack).toBeUndefined();
    expect(buildBranch?.config.pack).toMatchObject({ entry: ['src/cli.ts'], format: ['cjs'] });

    const rawPack = buildBranch?.config.pack;
    if (!rawPack || Array.isArray(rawPack) || typeof rawPack === 'function') {
      throw new Error('Expected a single pack config object');
    }
    await buildPack({
      ...rawPack,
      cwd: realCaseDir,
      config: false,
      logLevel: 'silent',
    });
    expect(fs.existsSync(path.join(realCaseDir, 'dist', 'cli.cjs'))).toBe(true);
    expect(fs.existsSync(path.join(realCaseDir, 'dist', 'index.mjs'))).toBe(false);
  });

  it('handles vp exec shell-mode, filter, workspace-root, recursive, transitive, and cwd options for tsdown retention', () => {
    const emptyViteConfig =
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n";
    const jsonTsdownConfig = JSON.stringify({ entry: ['src/cli.ts'], format: ['cjs'] }, null, 2);

    // 1. Single-package `vp exec -c 'tsdown --sourcemap'` keeps dep, JSON config, and script.
    const singleDir = path.join(tmpDir, 'vp-exec-single-shell-mode');
    fs.mkdirSync(singleDir, { recursive: true });
    fs.writeFileSync(
      path.join(singleDir, 'package.json'),
      JSON.stringify(
        {
          name: 'vp-exec-single-shell-mode',
          scripts: { build: "vp exec -c 'tsdown --sourcemap'" },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(singleDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(path.join(singleDir, 'tsdown.config.json'), jsonTsdownConfig);

    finalizeExistingVitePlusFullConfigs(makeWorkspaceInfo(singleDir, PackageManager.pnpm), {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });

    const singlePkg = readJson(path.join(singleDir, 'package.json'));
    expect(singlePkg.scripts).toEqual({ build: "vp exec -c 'tsdown --sourcemap'" });
    expect(singlePkg.devDependencies).toEqual({ 'vite-plus': 'latest', tsdown: '0.22.14' });
    expect(fs.existsSync(path.join(singleDir, 'tsdown.config.json'))).toBe(true);

    // 2. Monorepo root targeting members via --filter, -cF, and -C<dir> retains only those 3.
    const monoDir = path.join(tmpDir, 'vp-exec-monorepo-targets');
    const legacyDir = path.join(monoDir, 'packages', 'legacy');
    const legacyShellDir = path.join(monoDir, 'packages', 'legacy-shell');
    const legacyCwdDir = path.join(monoDir, 'packages', 'legacy-cwd');
    const otherDir = path.join(monoDir, 'packages', 'other');
    for (const dir of [legacyDir, legacyShellDir, legacyCwdDir, otherDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    fs.writeFileSync(
      path.join(monoDir, 'package.json'),
      JSON.stringify(
        {
          name: 'root',
          scripts: {
            'build:legacy': 'vp exec --filter legacy -- tsdown',
            'build:shell': "vp exec -cF legacy-shell 'tsdown --sourcemap'",
            'build:cwd': 'vp -Cpackages/legacy-cwd exec tsdown',
          },
          devDependencies: { 'vite-plus': 'latest' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(monoDir, 'vite.config.ts'), emptyViteConfig);

    for (const [dir, name, scripts] of [
      [legacyDir, 'legacy', {}],
      [legacyShellDir, 'legacy-shell', {}],
      [legacyCwdDir, 'legacy-cwd', {}],
      [otherDir, 'other', { build: 'tsdown' }],
    ] as const) {
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify(
          {
            name,
            scripts,
            devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(path.join(dir, 'vite.config.ts'), emptyViteConfig);
      fs.writeFileSync(path.join(dir, 'tsdown.config.json'), jsonTsdownConfig);
    }

    finalizeExistingVitePlusFullConfigs(
      {
        ...makeWorkspaceInfo(monoDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [
          { name: 'legacy', path: 'packages/legacy' },
          { name: 'legacy-shell', path: 'packages/legacy-shell' },
          { name: 'legacy-cwd', path: 'packages/legacy-cwd' },
          { name: 'other', path: 'packages/other' },
        ],
      },
      {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: true,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      },
    );

    for (const retainedDir of [legacyDir, legacyShellDir, legacyCwdDir]) {
      expect(readJson(path.join(retainedDir, 'package.json')).devDependencies).toEqual({
        'vite-plus': 'latest',
        tsdown: '0.22.14',
      });
      expect(fs.existsSync(path.join(retainedDir, 'tsdown.config.json'))).toBe(true);
    }
    const otherPkg = readJson(path.join(otherDir, 'package.json'));
    expect(otherPkg.scripts).toEqual({ build: 'vp pack' });
    expect(otherPkg.devDependencies).toEqual({ 'vite-plus': 'latest' });
    expect(fs.existsSync(path.join(otherDir, 'tsdown.config.json'))).toBe(false);

    // 3. Member `vp exec -w tsdown` retains root tsdown only; `-r` and `-t` retain all members.
    const workspaceRootCaseDir = path.join(tmpDir, 'vp-exec-workspace-root');
    const wsAppDir = path.join(workspaceRootCaseDir, 'packages', 'app');
    const wsOtherDir = path.join(workspaceRootCaseDir, 'packages', 'other');
    fs.mkdirSync(wsAppDir, { recursive: true });
    fs.mkdirSync(wsOtherDir, { recursive: true });
    fs.writeFileSync(
      path.join(workspaceRootCaseDir, 'package.json'),
      JSON.stringify(
        { name: 'root', devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' } },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(workspaceRootCaseDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(path.join(workspaceRootCaseDir, 'tsdown.config.json'), jsonTsdownConfig);
    fs.writeFileSync(
      path.join(wsAppDir, 'package.json'),
      JSON.stringify(
        {
          name: 'app',
          scripts: { 'build:root': 'vp exec -w tsdown' },
          devDependencies: { 'vite-plus': 'latest' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(wsOtherDir, 'package.json'),
      JSON.stringify(
        {
          name: 'other',
          scripts: { build: 'tsdown' },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(wsOtherDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(path.join(wsOtherDir, 'tsdown.config.json'), jsonTsdownConfig);

    finalizeExistingVitePlusFullConfigs(
      {
        ...makeWorkspaceInfo(workspaceRootCaseDir, PackageManager.pnpm),
        isMonorepo: true,
        packages: [
          { name: 'app', path: 'packages/app' },
          { name: 'other', path: 'packages/other' },
        ],
      },
      {
        eslintMigrated: false,
        prettierMigrated: false,
        tsupMigrated: true,
        mergeStandaloneOxc: true,
        report: createMigrationReport(),
      },
    );

    expect(readJson(path.join(workspaceRootCaseDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
      tsdown: '0.22.14',
    });
    expect(fs.existsSync(path.join(workspaceRootCaseDir, 'tsdown.config.json'))).toBe(true);
    expect(readJson(path.join(wsOtherDir, 'package.json')).scripts).toEqual({ build: 'vp pack' });
    expect(readJson(path.join(wsOtherDir, 'package.json')).devDependencies).toEqual({
      'vite-plus': 'latest',
    });
    expect(fs.existsSync(path.join(wsOtherDir, 'tsdown.config.json'))).toBe(false);

    for (const [caseName, script] of [
      ['vp-exec-recursive', 'vp exec -r tsdown'],
      ['vp-exec-transitive', 'vp exec -t -F legacy tsdown'],
    ] as const) {
      const broadDir = path.join(tmpDir, caseName);
      const broadLegacyDir = path.join(broadDir, 'packages', 'legacy');
      const broadOtherDir = path.join(broadDir, 'packages', 'other');
      fs.mkdirSync(broadLegacyDir, { recursive: true });
      fs.mkdirSync(broadOtherDir, { recursive: true });
      fs.writeFileSync(
        path.join(broadDir, 'package.json'),
        JSON.stringify(
          {
            name: 'root',
            scripts: { 'build:all': script },
            devDependencies: { 'vite-plus': 'latest' },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(path.join(broadDir, 'vite.config.ts'), emptyViteConfig);
      for (const [dir, name, scripts] of [
        [broadLegacyDir, 'legacy', {}],
        [broadOtherDir, 'other', { build: 'tsdown' }],
      ] as const) {
        fs.writeFileSync(
          path.join(dir, 'package.json'),
          JSON.stringify(
            { name, scripts, devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' } },
            null,
            2,
          ),
        );
        fs.writeFileSync(path.join(dir, 'vite.config.ts'), emptyViteConfig);
        fs.writeFileSync(path.join(dir, 'tsdown.config.json'), jsonTsdownConfig);
      }

      finalizeExistingVitePlusFullConfigs(
        {
          ...makeWorkspaceInfo(broadDir, PackageManager.pnpm),
          isMonorepo: true,
          packages: [
            { name: 'legacy', path: 'packages/legacy' },
            { name: 'other', path: 'packages/other' },
          ],
        },
        {
          eslintMigrated: false,
          prettierMigrated: false,
          tsupMigrated: true,
          mergeStandaloneOxc: true,
          report: createMigrationReport(),
        },
      );

      for (const memberDir of [broadLegacyDir, broadOtherDir]) {
        expect(readJson(path.join(memberDir, 'package.json')).devDependencies).toEqual({
          'vite-plus': 'latest',
          tsdown: '0.22.14',
        });
        expect(fs.existsSync(path.join(memberDir, 'tsdown.config.json'))).toBe(true);
      }
    }

    // 4. Negative cases: `vp exec -c 'echo tsdown'` and `vp run build -- tsdown` do not retain tsdown.
    const negativeDir = path.join(tmpDir, 'vp-exec-negative');
    fs.mkdirSync(negativeDir, { recursive: true });
    fs.writeFileSync(
      path.join(negativeDir, 'package.json'),
      JSON.stringify(
        {
          name: 'vp-exec-negative',
          scripts: {
            build: 'tsdown',
            noop: "vp exec -c 'echo tsdown'",
            'run-arg': 'vp run build -- tsdown',
          },
          devDependencies: { 'vite-plus': 'latest', tsdown: '0.22.14' },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(negativeDir, 'vite.config.ts'), emptyViteConfig);
    fs.writeFileSync(path.join(negativeDir, 'tsdown.config.json'), jsonTsdownConfig);

    finalizeExistingVitePlusFullConfigs(makeWorkspaceInfo(negativeDir, PackageManager.pnpm), {
      eslintMigrated: false,
      prettierMigrated: false,
      tsupMigrated: true,
      mergeStandaloneOxc: true,
      report: createMigrationReport(),
    });

    const negativePkg = readJson(path.join(negativeDir, 'package.json'));
    expect(negativePkg.scripts).toEqual({
      build: 'vp pack',
      noop: "vp exec -c 'echo tsdown'",
      'run-arg': 'vp run build -- tsdown',
    });
    expect(negativePkg.devDependencies).toEqual({ 'vite-plus': 'latest' });
    expect(fs.existsSync(path.join(negativeDir, 'tsdown.config.json'))).toBe(false);
  });
});

describe('projectListsRequiredVitestPeer — uninstalled migrated dev tools', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-vitest-peer-dev-tools-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('does not falsely retain vitest when uninstalled tsdown or other migrated dev tools appear in devDependencies', () => {
    // Shadow any hoisted tsdown from pnpm's NODE_PATH with an unreadable manifest so
    // detectPackageMetadata(tmpDir, 'tsdown') deterministically returns undefined.
    const brokenTsdownDir = path.join(tmpDir, 'node_modules', 'tsdown');
    fs.mkdirSync(brokenTsdownDir, { recursive: true });
    fs.writeFileSync(path.join(brokenTsdownDir, 'package.json'), '{');

    expect(
      projectListsRequiredVitestPeer(tmpDir, {
        devDependencies: {
          vitest: '^4.1.0',
          tsdown: '0.22.14',
          oxlint: '^1.0.0',
          oxfmt: '^0.1.0',
          tsup: '^8.0.0',
          tsx: '^4.0.0',
          oxnode: '^0.1.0',
        },
      }),
    ).toBe(false);

    // Unknown third-party packages with missing metadata still retain vitest.
    expect(
      projectListsRequiredVitestPeer(tmpDir, {
        devDependencies: {
          vitest: '^4.1.0',
          'vite-plugin-gherkin': '0.2.0',
        },
      }),
    ).toBe(true);

    // Runtime tsdown declarations are not excluded.
    expect(
      projectListsRequiredVitestPeer(tmpDir, {
        dependencies: { tsdown: '0.22.14' },
        devDependencies: { vitest: '^4.1.0' },
      }),
    ).toBe(true);
  });

  it('drops vitest during fresh migration when tsdown-migrate --no-install leaves uninstalled tsdown in devDependencies', () => {
    const brokenTsdownDir = path.join(tmpDir, 'node_modules', 'tsdown');
    fs.mkdirSync(brokenTsdownDir, { recursive: true });
    fs.writeFileSync(path.join(brokenTsdownDir, 'package.json'), '{');

    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify(
        {
          name: 'lib',
          scripts: { build: 'tsdown', test: 'vitest run' },
          devDependencies: {
            vite: '^7.0.0',
            vitest: '^4.1.0',
            tsdown: '0.22.14',
          },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'tsdown.config.ts'),
      "import { defineConfig } from 'tsdown';\nexport default defineConfig({ entry: ['src/index.ts'] });\n",
    );

    rewriteStandaloneProject(tmpDir, makeWorkspaceInfo(tmpDir, PackageManager.npm), true, true);

    const pkg = readJson(path.join(tmpDir, 'package.json'));
    expect(pkg.devDependencies).not.toHaveProperty('tsdown');
    expect(pkg.devDependencies).not.toHaveProperty('vitest');
    expect(pkg.overrides).not.toHaveProperty('vitest');
    expect(pkg.scripts).toEqual({ build: 'vp pack', test: 'vp test run' });
  });
});

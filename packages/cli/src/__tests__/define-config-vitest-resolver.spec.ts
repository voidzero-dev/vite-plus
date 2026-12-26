import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRegExp } from 'node:util/types';

import { preview } from '@vitest/browser-preview';
import type { Alias, ConfigEnv, Plugin, UserConfig } from 'vite';
import { build, resolveConfig } from 'vite';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';

import {
  defineConfig,
  defineProject,
  isVitestFamilySpecifier,
  shouldWarnDirectVitestImport,
} from '../define-config.ts';
import { VITEST_RESOLVER_PACKAGES } from '../utils/vitest-ecosystem.ts';

const RESOLVER_PLUGIN_NAME = 'vite-plus:vitest-resolver';

type ResolverPlugin = {
  name: string;
  enforce?: string;
  config: { handler: (config: UserConfig, env: ConfigEnv) => void };
  resolveId: { filter: { id: RegExp }; handler: ResolveId };
};

function hasHandler(hook: unknown): hook is { handler: unknown } {
  return (
    hook !== null &&
    typeof hook === 'object' &&
    'handler' in hook &&
    typeof hook.handler === 'function'
  );
}

function findResolverPlugin(plugins: unknown): ResolverPlugin | undefined {
  if (!Array.isArray(plugins)) {
    return undefined;
  }
  const entries: Array<unknown> = plugins;
  return entries.find((plugin): plugin is ResolverPlugin => {
    if (
      !plugin ||
      typeof plugin !== 'object' ||
      !('name' in plugin) ||
      plugin.name !== RESOLVER_PLUGIN_NAME ||
      !('config' in plugin) ||
      !('resolveId' in plugin)
    ) {
      return false;
    }
    const { config, resolveId } = plugin;
    return (
      hasHandler(config) &&
      hasHandler(resolveId) &&
      'filter' in resolveId &&
      !!resolveId.filter &&
      typeof resolveId.filter === 'object' &&
      'id' in resolveId.filter &&
      isRegExp(resolveId.filter.id)
    );
  });
}

function idOf(resolved: string | { id: string } | null | undefined): string | undefined {
  return typeof resolved === 'string' ? resolved : resolved?.id;
}

describe('isVitestFamilySpecifier', () => {
  it('matches the bare `vitest` specifier', () => {
    expect(isVitestFamilySpecifier('vitest')).toBe(true);
  });

  it('matches `vitest/internal/browser`', () => {
    expect(isVitestFamilySpecifier('vitest/internal/browser')).toBe(true);
  });

  it('matches `vitest/config`', () => {
    expect(isVitestFamilySpecifier('vitest/config')).toBe(true);
  });

  it('matches `@vitest/browser`', () => {
    expect(isVitestFamilySpecifier('@vitest/browser')).toBe(true);
  });

  it('matches `@vitest/browser/context`', () => {
    expect(isVitestFamilySpecifier('@vitest/browser/context')).toBe(true);
  });

  it.each([
    '@vitest/expect',
    '@vitest/runner',
    '@vitest/ws-client',
    '@vitest/istanbul-lib-coverage',
    '@vitest/istanbul-lib-instrument',
    '@vitest/future-package',
    '@vitest/browser-webdriverio',
    '@vitest/browser-webdriverio/context',
  ])('leaves %s on the project dependency edge', (name) => {
    expect(isVitestFamilySpecifier(name)).toBe(false);
  });

  it('matches a queried subpath (query stripped before matching)', () => {
    expect(isVitestFamilySpecifier('vitest/internal/browser?v=1')).toBe(true);
  });

  it('does NOT match `vitest-foo` (not a subpath of vitest)', () => {
    expect(isVitestFamilySpecifier('vitest-foo')).toBe(false);
  });

  it('does NOT match the bare scope `@vitest` (no trailing slash)', () => {
    expect(isVitestFamilySpecifier('@vitest')).toBe(false);
  });

  it('does NOT match a relative id', () => {
    expect(isVitestFamilySpecifier('./local')).toBe(false);
  });

  it('does NOT match an absolute id', () => {
    expect(isVitestFamilySpecifier('/abs/path/vitest')).toBe(false);
  });

  it('does NOT match a virtual id', () => {
    expect(isVitestFamilySpecifier('\0virtual')).toBe(false);
  });

  it('does NOT match an unrelated bare specifier', () => {
    expect(isVitestFamilySpecifier('react')).toBe(false);
  });
});

describe('vitePlusVitestResolverPlugin', () => {
  it('lets every resolver package through the hook filter', () => {
    const plugin = findResolverPlugin(defineConfig({}).plugins)!;
    const { filter } = plugin.resolveId;
    for (const name of [...VITEST_RESOLVER_PACKAGES, 'vite-plus/test']) {
      expect(name).toMatch(filter.id);
    }
    for (const name of VITEST_RESOLVER_PACKAGES) {
      expect(`${name}/subpath`).toMatch(filter.id);
    }
  });

  it.each([
    ['react', 'resolved-by-project'],
    ['vitest', 'resolved-by-vitest'],
    ['vitest/internal/browser', 'resolved-by-vitest'],
    ['@vitest/mocker', 'resolved-by-vitest'],
    ['vite-plus/test', 'resolved-by-vitest'],
  ])('dispatches %s through the native hook filter', async (specifier, expected) => {
    const plugin = findResolverPlugin(defineConfig({}).plugins)!;
    const hook = plugin.resolveId;
    if (typeof hook !== 'object') {
      throw new Error('The resolver plugin declares resolveId as an object hook.');
    }
    const resolver = {
      ...plugin,
      // The plugin skips builds, but only a build has the native filter.
      apply: undefined,
      resolveId: {
        ...hook,
        // The stub's external id shows which resolver answered.
        handler() {
          return { id: 'resolved-by-vitest', external: true };
        },
      },
    };
    const result = await build({
      configFile: false,
      logLevel: 'silent',
      plugins: [
        resolver,
        {
          name: 'fixture',
          // Ahead of Vite's own resolver, so an installed package can't answer first.
          enforce: 'pre',
          resolveId(id) {
            return id === 'virtual:entry'
              ? '\0entry'
              : { id: 'resolved-by-project', external: true };
          },
          load(id) {
            if (id === '\0entry') {
              return `export { default } from ${JSON.stringify(specifier)};`;
            }
            return null;
          },
        },
      ],
      build: { write: false, rolldownOptions: { input: 'virtual:entry' } },
    });
    expect(result).toMatchObject({ output: [{ imports: [expected] }] });
  });

  it.each(['serve', 'build'] as const)(
    'leaves application dependencies unchanged during %s with browser tests configured',
    async (command) => {
      const config = await resolveConfig(
        {
          ...defineConfig({
            mode: 'test',
            logLevel: 'silent',
            resolve: { alias: { 'app-alias': '/custom/app' } },
            test: { browser: { enabled: true, provider: preview() } },
          }),
          configFile: false,
        },
        command,
      );
      // The test process has VITEST set. Neither that variable nor mode=test
      // makes this application's Vite config a Vitest-owned server.
      for (const id of ['magic-string', 'chai', 'vitest', '@testing-library/dom']) {
        expect(
          config.resolve.alias.some(({ find }) =>
            typeof find === 'string' ? find === id : find.test(id),
          ),
        ).toBe(false);
      }
      expect(config.resolve.alias).toContainEqual({
        find: 'app-alias',
        replacement: '/custom/app',
      });
    },
  );

  it('does not add browser aliases to builds even with a Vitest environment', () => {
    const plugin = findResolverPlugin(defineConfig({}).plugins)!;
    const hook = plugin.config.handler;
    const config: UserConfig = {
      environments: { __vitest__: {} },
      test: { browser: { enabled: true } },
    };
    hook(config, { command: 'build', mode: 'test' });
    expect(config.resolve).toBeUndefined();
  });

  it('anchors Preview optimizer dependencies without changing other providers', () => {
    const plugin = findResolverPlugin(defineConfig({}).plugins)!;
    const hook = plugin.config.handler;
    const config: UserConfig = {
      environments: { __vitest__: {} },
      test: {
        browser: {
          enabled: true,
          provider: preview(),
        },
      },
    };
    hook(config, { command: 'serve', mode: 'test' });
    const configuredAliases = config.resolve!.alias;
    assert(Array.isArray(configuredAliases));
    const aliases: Array<Alias> = configuredAliases;
    expect(aliases).toHaveLength(9);
    for (const id of ['@testing-library/user-event', '@testing-library/dom']) {
      const replacement = aliases.find(
        ({ find }) => typeof find !== 'string' && find.test(id),
      )?.replacement;
      expect(replacement?.replaceAll('\\', '/')).toContain(id);
    }
    hook(config, { command: 'serve', mode: 'test' });
    expect(config.resolve!.alias).toHaveLength(9);
  });

  it('anchors browser optimizer entries to the bundled ESM runtime', () => {
    const plugin = findResolverPlugin(defineConfig({}).plugins)!;
    const hook = plugin.config.handler;
    const config: UserConfig = {
      environments: { __vitest__: {} },
      test: { browser: { enabled: true } },
    };
    hook(config, { command: 'serve', mode: 'test' });
    const configuredAliases = config.resolve!.alias;
    assert(Array.isArray(configuredAliases));
    const aliases: Array<Alias> = configuredAliases;
    expect(aliases).toHaveLength(7);
    for (const id of ['vitest', 'vitest/internal/browser', 'vitest/internal/traces']) {
      expect(
        aliases.find(({ find }) => typeof find !== 'string' && find.test(id))?.replacement,
      ).toBe(fileURLToPath(import.meta.resolve(id)));
    }
    hook(config, { command: 'serve', mode: 'test' });
    expect(config.resolve!.alias).toHaveLength(7);
  });

  it('preserves explicit browser aliases and leaves Node-only configs unchanged', () => {
    const plugin = findResolverPlugin(defineConfig({}).plugins)!;
    const hook = plugin.config.handler;
    const config: UserConfig = {
      environments: { __vitest__: {} },
      resolve: { alias: { vitest: '/custom/vitest' } },
      test: { browser: { enabled: true } },
    };
    hook(config, { command: 'serve', mode: 'test' });
    expect(config.resolve!.alias).toHaveProperty([0], {
      find: 'vitest',
      replacement: '/custom/vitest',
    });
    expect(config.resolve!.alias).toHaveLength(5);
    const nodeOnly: UserConfig = { environments: { __vitest__: {} }, test: {} };
    hook(nodeOnly, { command: 'serve', mode: 'test' });
    expect(nodeOnly).toEqual({ environments: { __vitest__: {} }, test: {} });
  });

  it('is injected into independent `test.projects` entries', () => {
    const existing: Plugin = { name: 'user-project-plugin' };
    const result = defineConfig({
      test: {
        projects: [
          { extends: false, test: { name: 'unit', environment: 'node' } },
          {
            extends: './base.config.ts',
            plugins: [existing],
            test: { name: 'browser', environment: 'jsdom' },
          },
        ],
      },
    });

    for (const project of result.test!.projects!) {
      assert(project && typeof project === 'object' && 'plugins' in project);
      const plugins = project.plugins;
      const plugin = findResolverPlugin(plugins);
      expect(plugin).toBeDefined();
      expect(plugin?.enforce).toBe('pre');
      expect(plugin?.resolveId).toMatchObject({ handler: expect.any(Function) });
    }
  });

  it('is injected by defineProject too (browser project configs)', () => {
    const result = defineProject({ test: { browser: { enabled: true } } });
    const plugin = findResolverPlugin(result.plugins);

    expect(plugin).toBeDefined();
    expect(plugin?.enforce).toBe('pre');
    expect(plugin?.resolveId).toMatchObject({ handler: expect.any(Function) });
  });
});

const PROJECT_IMPORTER = '/fake/project/app.test.ts';

type ResolveResult = { id: string } | null;
type ResolveIdCtx = {
  resolve: (
    id: string,
    importer: string | undefined,
    options: { skipSelf?: boolean },
  ) => Promise<ResolveResult>;
};
type ResolveId = (
  this: ResolveIdCtx,
  id: string,
  importer: string | undefined,
  options: { skipSelf?: boolean },
) => Promise<string | { id: string } | null | undefined>;

interface ResolveCall {
  id: string;
  importer: string | undefined;
  fromProject: boolean;
}

function getResolveId(): ResolveId {
  const result = defineConfig({});
  const plugin = findResolverPlugin(result.plugins);
  if (!plugin) {
    throw new Error(`${RESOLVER_PLUGIN_NAME} is not injected`);
  }
  return plugin.resolveId.handler;
}

// The resolver re-resolves through `this.resolve` rooted at vite-plus's own
// (bundled) anchors BEFORE the project importer. A `this.resolve` whose
// `importer` is NOT the project importer is therefore a bundled-anchor probe;
// `importer === PROJECT_IMPORTER` is the last-resort project fallback.
function makeCtx(resolveFor: (call: ResolveCall) => ResolveResult) {
  const calls: Array<ResolveCall> = [];
  const ctx: ResolveIdCtx = {
    resolve: async (id, importer) => {
      const call: ResolveCall = { id, importer, fromProject: importer === PROJECT_IMPORTER };
      calls.push(call);
      return resolveFor(call);
    },
  };
  return { ctx, calls };
}

function resolver(command: 'serve' | 'build', vitestServer: boolean): ResolveId {
  const plugin = findResolverPlugin(defineConfig({}).plugins)!;
  const hook = plugin.config.handler;
  hook(vitestServer ? { environments: { __vitest__: {} } } : {}, { command, mode: 'test' });
  return plugin.resolveId.handler;
}

describe('workspace test API identity', () => {
  it('routes the wrapper through Vitest rather than the child package dependency tree', async () => {
    const resolveId = resolver('serve', true);
    const runnerApi = '/workspace/root-vitest/dist/index.js';
    const { ctx, calls } = makeCtx(({ id, fromProject }) =>
      id === 'vitest' && fromProject ? { id: runnerApi } : null,
    );
    expect(idOf(await resolveId.call(ctx, 'vite-plus/test', PROJECT_IMPORTER, {}))).toBe(runnerApi);
    expect(calls).toEqual([{ id: 'vitest', importer: PROJECT_IMPORTER, fromProject: true }]);
  });

  it.each([
    ['serve', false],
    ['build', false],
    ['build', true],
  ] as const)(
    'does not redirect application imports during %s (Vitest: %s)',
    async (command, active) => {
      const resolveId = resolver(command, active);
      const { ctx, calls } = makeCtx(() => ({ id: '/should/not/be/used' }));
      expect(await resolveId.call(ctx, 'vite-plus/test', PROJECT_IMPORTER, {})).toBeNull();
      expect(calls).toEqual([]);
    },
  );

  it.each(['vite-plus', 'vite-plus/testing', 'vite-plus/test?raw', 'vite-plus/test/browser'])(
    'leaves %s on its existing resolution path',
    async (id) => {
      const resolveId = resolver('serve', true);
      const { ctx, calls } = makeCtx(() => ({ id: '/should/not/be/used' }));
      expect(await resolveId.call(ctx, id, PROJECT_IMPORTER, {})).toBeNull();
      expect(calls).toEqual([]);
    },
  );
});

describe('vitePlusVitestResolverPlugin resolveId (bundle-first)', () => {
  // `vp test` runs the Vitest bundled with vite-plus (see
  // resolve-test.ts). For the run to use a SINGLE physical Vitest, every
  // `vitest` / `@vitest/*` import must resolve to that same bundled copy — even
  // when the project keeps its own `vitest` dependency that the default
  // resolver would otherwise prefer.
  it('resolves the vitest family from a bundled anchor, never the project importer', async () => {
    const resolveId = getResolveId();
    const BUNDLED = '/bundled/vite-plus/node_modules/vitest/dist/index.js';
    const PROJECT = '/fake/project/node_modules/vitest/dist/index.js';
    const { ctx, calls } = makeCtx(({ fromProject }) => ({ id: fromProject ? PROJECT : BUNDLED }));

    const id = idOf(await resolveId.call(ctx, 'vitest', PROJECT_IMPORTER, {}));

    expect(id).toBe(BUNDLED);
    // The first bundled anchor hit short-circuits before the project importer.
    expect(calls).toHaveLength(1);
    expect(calls[0].fromProject).toBe(false);
  });

  it('tries the vite-plus anchor then the vitest anchor for the nested @vitest/* family', async () => {
    const resolveId = getResolveId();
    const VITEST_ANCHORED = '/bundled/.pnpm/vitest/node_modules/@vitest/mocker/dist/index.js';
    let anchorProbes = 0;
    const { ctx, calls } = makeCtx(({ fromProject }) => {
      if (fromProject) {
        return { id: '/fake/project/node_modules/@vitest/mocker/dist/index.js' };
      }
      anchorProbes += 1;
      // Simulate a layout in which only the second bundled anchor resolves it;
      // the second (vitest) anchor resolves it.
      return anchorProbes >= 2 ? { id: VITEST_ANCHORED } : null;
    });

    const id = idOf(await resolveId.call(ctx, '@vitest/mocker', PROJECT_IMPORTER, {}));

    expect(id).toBe(VITEST_ANCHORED);
    expect(anchorProbes).toBe(2);
    // Resolved from a bundled anchor — never fell through to the project importer.
    expect(calls.some((c) => c.fromProject)).toBe(false);
  });

  it('falls back to the project importer only when every bundled anchor misses', async () => {
    const resolveId = getResolveId();
    const FALLBACK = '/fake/project/node_modules/@vitest/coverage-v8/dist/index.js';
    const { ctx, calls } = makeCtx(({ fromProject }) => (fromProject ? { id: FALLBACK } : null));

    const id = idOf(await resolveId.call(ctx, '@vitest/coverage-v8', PROJECT_IMPORTER, {}));

    expect(id).toBe(FALLBACK);
    // Bundled anchors were probed first, then the project importer as last resort.
    expect(calls.some((c) => !c.fromProject)).toBe(true);
    expect(calls.at(-1)?.fromProject).toBe(true);
  });

  // Regression for the require-condition CJS throw-stub: Vitest's `.` /
  // `./config` exports map the `require` condition to `index.cjs` / `config.cjs`,
  // which throw "Vitest cannot be imported … using require()". Routing through
  // `this.resolve` (ESM conditions) avoids them; a raw `require.resolve` would
  // not. This ctx emulates Vite's ESM resolver so the contrast is exercised.
  it('resolves vitest / vitest/config to the ESM entry, never the require-condition CJS stub', async () => {
    const resolveId = getResolveId();
    const ctx: ResolveIdCtx = {
      resolve: async (id) => {
        try {
          return { id: fileURLToPath(import.meta.resolve(id)) };
        } catch {
          return null;
        }
      },
    };

    for (const id of ['vitest', 'vitest/config']) {
      const resolved = idOf(await resolveId.call(ctx, id, PROJECT_IMPORTER, {}));
      expect(resolved, `${id} should resolve to a real entry`).toBeTruthy();
      expect(
        resolved?.endsWith('.cjs'),
        `${id} must resolve to the ESM entry, not a CJS throw-stub: ${resolved}`,
      ).toBe(false);
    }
  });

  it('ignores non-family specifiers (returns null, never calls this.resolve)', async () => {
    const resolveId = getResolveId();
    const { ctx, calls } = makeCtx(() => ({ id: '/should/not/be/used' }));

    expect(idOf(await resolveId.call(ctx, 'react', PROJECT_IMPORTER, {}))).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('ignores queried family ids (defers entirely to the default pipeline)', async () => {
    const resolveId = getResolveId();
    const { ctx, calls } = makeCtx(() => ({ id: '/should/not/be/used' }));

    expect(idOf(await resolveId.call(ctx, 'vitest?v=1', PROJECT_IMPORTER, {}))).toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});

interface TempPackageJson {
  name: string;
  private: boolean;
  type?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

function createTempProject(pkgJson: TempPackageJson | null): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vp-direct-vitest-warn-')));
  if (pkgJson !== null) {
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkgJson, null, 2));
  }
  return dir;
}

function captureStderr(): Array<string> {
  const chunks: Array<string> = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  });
  return chunks;
}

function resolverForRoot(root: string, command: 'serve' | 'build' = 'serve', vitestServer = true) {
  const plugin = findResolverPlugin(defineConfig({}).plugins)!;
  plugin.config.handler(vitestServer ? { root, environments: { __vitest__: {} } } : { root }, {
    command,
    mode: 'test',
  });
  return plugin.resolveId.handler;
}

describe('shouldWarnDirectVitestImport', () => {
  const tempDirs: Array<string> = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns true when package.json declares vite-plus without vitest or @nuxt/test-utils', () => {
    const root = createTempProject({
      name: 'app',
      private: true,
      devDependencies: { 'vite-plus': 'latest' },
    });
    tempDirs.push(root);

    expect(shouldWarnDirectVitestImport(join(root, 'src', 'app.test.ts'), root)).toBe(true);
  });

  it.each(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const)(
    'returns false when vitest is declared in %s',
    (field) => {
      const root = createTempProject({
        name: 'app',
        private: true,
        devDependencies: { 'vite-plus': 'latest' },
        [field]: { vitest: '^5.0.0' },
      });
      tempDirs.push(root);

      expect(shouldWarnDirectVitestImport(join(root, 'src', 'app.test.ts'), root)).toBe(false);
    },
  );

  it('returns false when @nuxt/test-utils is declared in package.json', () => {
    const root = createTempProject({
      name: 'nuxt-app',
      private: true,
      devDependencies: { 'vite-plus': 'latest', '@nuxt/test-utils': '^3.0.0' },
    });
    tempDirs.push(root);

    expect(shouldWarnDirectVitestImport(join(root, 'test', 'nuxt.spec.ts'), root)).toBe(false);
  });

  it('checks enclosing workspace package.json files in a monorepo', () => {
    const root = createTempProject({
      name: 'monorepo',
      private: true,
      devDependencies: { 'vite-plus': 'workspace:*', vitest: '^5.0.0' },
    });
    tempDirs.push(root);
    const pkgDir = join(root, 'packages', 'sub');
    mkdirSync(join(pkgDir, 'src'), { recursive: true });
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: 'sub',
        private: true,
        devDependencies: { 'vite-plus': 'workspace:*' },
      }),
    );

    expect(shouldWarnDirectVitestImport(join(pkgDir, 'src', 'unit.test.ts'), root)).toBe(false);
  });

  it('warns in a monorepo when root declares vite-plus and neither package declares vitest', () => {
    const root = createTempProject({
      name: 'monorepo',
      private: true,
      devDependencies: { 'vite-plus': 'workspace:*' },
    });
    tempDirs.push(root);
    const pkgDir = join(root, 'packages', 'sub');
    mkdirSync(join(pkgDir, 'src'), { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'sub', private: true }));

    expect(shouldWarnDirectVitestImport(join(pkgDir, 'src', 'unit.test.ts'), root)).toBe(true);
  });

  it('returns false when no enclosing package.json declares vite-plus', () => {
    const root = createTempProject({ name: 'plain-project', private: true });
    tempDirs.push(root);

    expect(shouldWarnDirectVitestImport(join(root, 'src', 'app.test.ts'), root)).toBe(false);
  });

  it('caches per directory to avoid re-reading package.json', () => {
    const root = createTempProject({
      name: 'cached',
      private: true,
      devDependencies: { 'vite-plus': 'latest' },
    });
    tempDirs.push(root);
    const dirCache = new Map<string, boolean>();
    let reads = 0;
    const readSpy = () => {
      reads += 1;
      return JSON.stringify({
        name: 'cached',
        private: true,
        devDependencies: { 'vite-plus': 'latest' },
      });
    };

    expect(
      shouldWarnDirectVitestImport(join(root, 'src', 'a.test.ts'), root, dirCache, {
        readFileSync: readSpy,
      }),
    ).toBe(true);
    expect(
      shouldWarnDirectVitestImport(join(root, 'src', 'b.test.ts'), root, dirCache, {
        readFileSync: readSpy,
      }),
    ).toBe(true);
    expect(reads).toBe(1);
  });
});

describe('direct vitest import warning in vitePlusVitestResolverPlugin', () => {
  const tempDirs: Array<string> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('warns once per file on direct vitest and vitest/* imports when vitest is undeclared', async () => {
    const root = createTempProject({
      name: 'app',
      private: true,
      devDependencies: { 'vite-plus': 'latest' },
    });
    tempDirs.push(root);
    const stderr = captureStderr();
    const resolveId = resolverForRoot(root);
    const { ctx } = makeCtx(() => ({ id: '/bundled/vitest/dist/index.js' }));

    const firstFile = join(root, 'src', 'alpha.test.ts');
    const secondFile = join(root, 'src', 'beta.test.ts');

    await resolveId.call(ctx, 'vitest', `${firstFile}?import`, {});
    await resolveId.call(ctx, 'vitest/utils', `${firstFile}#hash`, {});
    await resolveId.call(ctx, 'vitest/config', secondFile, {});

    expect(stderr).toEqual([
      '[vite-plus] Direct "vitest" import in src/alpha.test.ts, but "vitest" is not in package.json. Import from "vite-plus/test" instead so TypeScript and strict package managers resolve it reliably.\n',
      '[vite-plus] Direct "vitest" import in src/beta.test.ts, but "vitest" is not in package.json. Import from "vite-plus/test" instead so TypeScript and strict package managers resolve it reliably.\n',
    ]);
  });

  it('does not warn on vite-plus/test, vitest/package.json, vitest/internal/*, or @vitest/*', async () => {
    const root = createTempProject({
      name: 'app',
      private: true,
      devDependencies: { 'vite-plus': 'latest' },
    });
    tempDirs.push(root);
    const stderr = captureStderr();
    const resolveId = resolverForRoot(root);
    const { ctx } = makeCtx(() => ({ id: '/bundled/vitest/dist/index.js' }));
    const importer = join(root, 'src', 'app.test.ts');

    await resolveId.call(ctx, 'vite-plus/test', importer, {});
    await resolveId.call(ctx, 'vitest/package.json', importer, {});
    await resolveId.call(ctx, 'vitest/internal/browser', importer, {});
    await resolveId.call(ctx, '@vitest/mocker', importer, {});

    expect(stderr).toEqual([]);
  });

  it('does not warn when package.json declares vitest or @nuxt/test-utils', async () => {
    for (const dep of ['vitest', '@nuxt/test-utils']) {
      const root = createTempProject({
        name: 'app',
        private: true,
        devDependencies: { 'vite-plus': 'latest', [dep]: '^1.0.0' },
      });
      tempDirs.push(root);
      const stderr = captureStderr();
      const resolveId = resolverForRoot(root);
      const { ctx } = makeCtx(() => ({ id: '/bundled/vitest/dist/index.js' }));

      await resolveId.call(ctx, 'vitest', join(root, 'src', 'app.test.ts'), {});

      expect(stderr).toEqual([]);
      vi.restoreAllMocks();
    }
  });

  it('does not warn for node_modules, config files, virtual modules, or synthetic root importers', async () => {
    const root = createTempProject({
      name: 'app',
      private: true,
      devDependencies: { 'vite-plus': 'latest' },
    });
    tempDirs.push(root);
    const stderr = captureStderr();
    const resolveId = resolverForRoot(root);
    const { ctx } = makeCtx(() => ({ id: '/bundled/vitest/dist/index.js' }));

    for (const importer of [
      join(root, 'node_modules', 'some-lib', 'index.js'),
      join(root, 'vite.config.ts'),
      join(root, 'vitest.config.ts'),
      join(root, 'vitest.workspace.ts'),
      '\0virtual:test',
      join(root, 'index.html'),
      root,
    ]) {
      await resolveId.call(ctx, 'vitest', importer, {});
    }

    expect(stderr).toEqual([]);
  });

  it('does not warn outside a Vitest server (vp dev / vp build)', async () => {
    const root = createTempProject({
      name: 'app',
      private: true,
      devDependencies: { 'vite-plus': 'latest' },
    });
    tempDirs.push(root);
    const stderr = captureStderr();
    const { ctx } = makeCtx(() => ({ id: '/bundled/vitest/dist/index.js' }));

    await resolverForRoot(root, 'serve', false).call(
      ctx,
      'vitest',
      join(root, 'src', 'app.test.ts'),
      {},
    );
    await resolverForRoot(root, 'build', true).call(
      ctx,
      'vitest',
      join(root, 'src', 'app.test.ts'),
      {},
    );

    expect(stderr).toEqual([]);
  });

  // macOS CI runners can pause all processes for up to 5 s, and this test runs
  // `vp test` three times.
  it('warns on stderr without polluting JSON stdout in an end-to-end vp test run', () => {
    const cliRoot = resolve(import.meta.dirname, '..', '..');
    const root = createTempProject({
      name: 'e2e-direct-vitest',
      private: true,
      type: 'module',
      devDependencies: { 'vite-plus': 'latest' },
    });
    tempDirs.push(root);
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    symlinkSync(cliRoot, join(root, 'node_modules', 'vite-plus'), 'junction');
    writeFileSync(
      join(root, 'vite.config.js'),
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({ test: { reporters: [['json', { stdout: true }]] } });\n",
    );
    writeFileSync(
      join(root, 'src', 'sample.test.js'),
      "import { expect, test } from 'vitest';\ntest('direct vitest import', () => expect(1 + 1).toBe(2));\n",
    );

    const directResult = spawnSync(
      process.execPath,
      [join(cliRoot, 'dist/bin.js'), 'test', 'run'],
      {
        cwd: root,
        encoding: 'utf8',
      },
    );
    expect(directResult.status, `${directResult.stdout}\n${directResult.stderr}`).toBe(0);
    expect(directResult.stderr).toContain(
      '[vite-plus] Direct "vitest" import in src/sample.test.js, but "vitest" is not in package.json. Import from "vite-plus/test" instead so TypeScript and strict package managers resolve it reliably.',
    );
    expect(directResult.stdout).not.toContain('[vite-plus]');
    const parsed: unknown = JSON.parse(directResult.stdout);
    expect(parsed).toMatchObject({ success: true });

    // Switching to vite-plus/test must emit no warning.
    writeFileSync(
      join(root, 'src', 'sample.test.js'),
      "import { expect, test } from 'vite-plus/test';\ntest('vite-plus/test import', () => expect(1 + 1).toBe(2));\n",
    );
    const cleanResult = spawnSync(
      process.execPath,
      [join(cliRoot, 'dist/bin.js'), 'test', 'run', '--no-fs-module-cache'],
      { cwd: root, encoding: 'utf8' },
    );
    expect(cleanResult.status, `${cleanResult.stdout}\n${cleanResult.stderr}`).toBe(0);
    expect(cleanResult.stderr).not.toContain('[vite-plus]');

    // Declaring vitest in package.json suppresses the warning even for direct imports.
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'e2e-direct-vitest',
        private: true,
        type: 'module',
        devDependencies: { 'vite-plus': 'latest', vitest: '^5.0.0' },
      }),
    );
    writeFileSync(
      join(root, 'src', 'sample.test.js'),
      "import { expect, test } from 'vitest';\ntest('declared vitest import', () => expect(1 + 1).toBe(2));\n",
    );
    const declaredResult = spawnSync(
      process.execPath,
      [join(cliRoot, 'dist/bin.js'), 'test', 'run', '--no-fs-module-cache'],
      { cwd: root, encoding: 'utf8' },
    );
    expect(declaredResult.status, `${declaredResult.stdout}\n${declaredResult.stderr}`).toBe(0);
    expect(declaredResult.stderr).not.toContain('[vite-plus]');
  }, 15_000);
});

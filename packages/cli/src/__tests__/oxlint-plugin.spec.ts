import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RuleTester } from 'oxlint/plugins-dev';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createDefaultVitePlusLintConfig,
  ensureVitePlusImportRuleDefaults,
  PREFER_VITE_PLUS_IMPORTS_RULE,
  PREFER_VITE_PLUS_IMPORTS_RULE_NAME,
  VITE_PLUS_OXLINT_PLUGIN_SPECIFIER,
  VITEST_MATCHER_TYPES_RULE,
  VITEST_MATCHER_TYPES_RULE_NAME,
} from '../oxlint-plugin-config.ts';
import {
  preferVitePlusImportsRule,
  rewriteVitePlusImportSpecifier,
  vitestMatcherTypesRule,
} from '../oxlint-plugin.ts';

const nuxtTestFilename = path.join(
  import.meta.dirname,
  'fixtures/nuxt-test-utils/component.spec.ts',
);
const nuxtUnitTestFilename = path.join(
  import.meta.dirname,
  'fixtures/nuxt-test-utils/unit.spec.ts',
);
// A package that declares `@oxlint/plugins` as a peer is a published Oxlint
// plugin. Its consumers may run plain Oxlint, so the autofix must not move its
// authoring imports to `vite-plus`.
const oxlintPluginPackageFilename = path.join(
  import.meta.dirname,
  'fixtures/oxlint-plugin-package/rule.ts',
);
const oxlintOptionalPluginPackageFilename = path.join(
  import.meta.dirname,
  'fixtures/oxlint-optional-plugin-package/rule.ts',
);
const oxlintOptionalToolPackageFilename = path.join(
  import.meta.dirname,
  'fixtures/oxlint-optional-tool-package/rule.ts',
);
// Packages the migrator leaves alone: `vite` or `vitest` as a peer or runtime
// dependency, or a published Vite plugin. Their consumers may not use Vite+.
const vitePeerPackageConfig = path.join(
  import.meta.dirname,
  'fixtures/vite-peer-package/vite.config.ts',
);
const vitePluginPackageConfig = path.join(
  import.meta.dirname,
  'fixtures/vite-plugin-package/vite.config.ts',
);
const vitestPeerPackageSource = path.join(
  import.meta.dirname,
  'fixtures/vitest-peer-package/src/index.ts',
);
// Migration keeps a browser package declared at runtime, including as optional,
// so only that package's imports stay upstream.
const vitestBrowserOptionalPackageSource = path.join(
  import.meta.dirname,
  'fixtures/vitest-browser-optional-package/src/index.ts',
);
const vitestBrowserPreviewPeerPackageSource = path.join(
  import.meta.dirname,
  'fixtures/vitest-browser-preview-peer-package/src/index.ts',
);
// `vite` and `vitest` only as devDependencies: the imports are still reported.
const viteDevPackageConfig = path.join(
  import.meta.dirname,
  'fixtures/vite-dev-package/vite.config.ts',
);

describe('oxlint plugin config defaults', () => {
  it('adds vite-plus js plugin and lint rule defaults', () => {
    expect(
      createDefaultVitePlusLintConfig({
        includeTypeAwareDefaults: true,
      }),
    ).toEqual({
      jsPlugins: [
        {
          name: 'vite-plus',
          specifier: VITE_PLUS_OXLINT_PLUGIN_SPECIFIER,
        },
      ],
      options: {
        typeAware: true,
        typeCheck: true,
      },
      rules: {
        [PREFER_VITE_PLUS_IMPORTS_RULE]: 'error',
        [VITEST_MATCHER_TYPES_RULE]: 'error',
      },
    });
  });

  it('preserves explicit user settings while backfilling defaults', () => {
    expect(
      ensureVitePlusImportRuleDefaults({
        jsPlugins: [VITE_PLUS_OXLINT_PLUGIN_SPECIFIER],
        rules: {
          [PREFER_VITE_PLUS_IMPORTS_RULE]: 'off',
          eqeqeq: 'warn',
        },
      }),
    ).toEqual({
      jsPlugins: [VITE_PLUS_OXLINT_PLUGIN_SPECIFIER],
      rules: {
        [PREFER_VITE_PLUS_IMPORTS_RULE]: 'off',
        [VITEST_MATCHER_TYPES_RULE]: 'error',
        eqeqeq: 'warn',
      },
    });
  });

  it('honors aliases and explicit rule settings inherited from a shared plugin', () => {
    const config = ensureVitePlusImportRuleDefaults({
      extends: [
        {
          jsPlugins: [{ name: 'vp', specifier: VITE_PLUS_OXLINT_PLUGIN_SPECIFIER }],
          rules: { 'vp/vitest-matcher-types': 'off' },
        },
      ],
    });
    expect(config.rules).toEqual({ 'vp/prefer-vite-plus-imports': 'error' });
    expect(config.jsPlugins).toEqual([]);
  });

  it('preserves matcher rules configured by shared configs and overrides', () => {
    const config = ensureVitePlusImportRuleDefaults({
      extends: [{ rules: { [VITEST_MATCHER_TYPES_RULE]: 'off' } }],
      overrides: [{ files: ['*.ts'], rules: { [PREFER_VITE_PLUS_IMPORTS_RULE]: 'off' } }],
    });
    expect(config.rules).toEqual({ [PREFER_VITE_PLUS_IMPORTS_RULE]: 'error' });
    expect(config.jsPlugins).toHaveLength(1);
  });
});

describe('rewriteVitePlusImportSpecifier', () => {
  it.each([
    ['coverage', 'node'],
    ['reporters', 'node'],
    ['environments', 'runtime'],
    ['snapshot', 'runtime'],
  ])('migrates the legacy Vite+ %s alias to %s', (from, to) => {
    const target = `vite-plus/test/${to}`;
    expect(rewriteVitePlusImportSpecifier(`vite-plus/test/${from}`)).toBe(target);
    expect(rewriteVitePlusImportSpecifier(target)).toBeNull();
    expect(rewriteVitePlusImportSpecifier('vite-plus/test/mocker')).toBeNull();
  });

  it('rewrites supported vite and vitest specifiers', () => {
    expect(rewriteVitePlusImportSpecifier('vite')).toBe('vite-plus');
    expect(rewriteVitePlusImportSpecifier('vite/client')).toBe('vite-plus/client');
    expect(rewriteVitePlusImportSpecifier('vitest')).toBe('vite-plus/test');
    expect(rewriteVitePlusImportSpecifier('vitest/config')).toBe('vite-plus');
    expect(rewriteVitePlusImportSpecifier('@vitest/browser')).toBe('vite-plus/test/browser');
    expect(rewriteVitePlusImportSpecifier('@vitest/browser/context')).toBe(
      'vite-plus/test/browser/context',
    );
    expect(rewriteVitePlusImportSpecifier('@vitest/browser/client')).toBe('vite-plus/test/client');
    expect(rewriteVitePlusImportSpecifier('@vitest/browser/locators')).toBe(
      'vite-plus/test/locators',
    );
    expect(rewriteVitePlusImportSpecifier('@vitest/browser/matchers')).toBe(
      'vite-plus/test/matchers',
    );
    expect(rewriteVitePlusImportSpecifier('@vitest/browser/utils')).toBe('vite-plus/test/utils');
    expect(rewriteVitePlusImportSpecifier('@vitest/browser-playwright/context')).toBe(
      'vite-plus/test/browser/context',
    );
    expect(rewriteVitePlusImportSpecifier('@vitest/browser-playwright/provider')).toBe(
      'vite-plus/test/browser/providers/playwright',
    );
    expect(rewriteVitePlusImportSpecifier('@vitest/browser-preview/provider')).toBe(
      'vite-plus/test/browser/providers/preview',
    );
    for (const suffix of ['', '/provider', '/context', '/future']) {
      expect(rewriteVitePlusImportSpecifier(`@vitest/browser-webdriverio${suffix}`)).toBeNull();
    }
    for (const source of [
      'vite-plus/test/browser-webdriverio',
      'vite-plus/test/browser/providers/webdriverio',
      'vite-plus/test/plugins/browser-webdriverio',
      'vitest/browser-webdriverio',
    ]) {
      expect(rewriteVitePlusImportSpecifier(source)).toBe('@vitest/browser-webdriverio');
    }
    expect(rewriteVitePlusImportSpecifier('vite-plus/test/browser-webdriverio/context')).toBe(
      'vite-plus/test/browser/context',
    );
    expect(rewriteVitePlusImportSpecifier('@vitest/browser-playwright/locators')).toBeNull();
    // `vitest/package.json` must NOT be rewritten — `vite-plus` does not export
    // `./test/package.json`, so rewriting would break resolution. Mirrors the
    // migrate rewriter's exclusion.
    expect(rewriteVitePlusImportSpecifier('vitest/package.json')).toBeNull();
    // Same for `vite/rolldown` and its subpaths.
    expect(rewriteVitePlusImportSpecifier('vite/rolldown')).toBeNull();
    expect(rewriteVitePlusImportSpecifier('vite/rolldown/plugins')).toBeNull();
    expect(rewriteVitePlusImportSpecifier('vite/rolldownish')).toBe('vite-plus/rolldownish');
    // ...but other `vitest/<sub>` specifiers still rewrite normally.
    expect(rewriteVitePlusImportSpecifier('vitest/node')).toBe('vite-plus/test/node');
    expect(rewriteVitePlusImportSpecifier('vitest/coverage')).toBe('vite-plus/test/node');
    expect(rewriteVitePlusImportSpecifier('vitest/reporters')).toBe('vite-plus/test/node');
    expect(rewriteVitePlusImportSpecifier('vitest/environments')).toBe('vite-plus/test/runtime');
    expect(rewriteVitePlusImportSpecifier('vitest/snapshot')).toBe('vite-plus/test/runtime');
    expect(rewriteVitePlusImportSpecifier('vitest/mocker')).toBe('vite-plus/test/mocker');
    for (const subpath of [
      'runners',
      'suite',
      'internal/module-runner',
      'plugins/expect',
      'unknown',
    ]) {
      expect(rewriteVitePlusImportSpecifier(`vitest/${subpath}`)).toBeNull();
    }
    expect(rewriteVitePlusImportSpecifier('tsx')).toBeNull();
  });

  it('maps the Oxlint plugin authoring API to vite-plus', () => {
    expect(rewriteVitePlusImportSpecifier('@oxlint/plugins')).toBe('vite-plus/lint/plugins');
    expect(rewriteVitePlusImportSpecifier('oxlint/plugins-dev')).toBe('vite-plus/lint/plugins-dev');
    // The bare `oxlint` specifier still serves the config surface. The
    // specifier alone cannot decide it, so the rule checks each import
    // statement.
    expect(rewriteVitePlusImportSpecifier('oxlint')).toBeNull();
  });
});

function checkImports(filename: string, preservedSpecifiers: ReadonlyArray<string>): void {
  const tests: RuleTester.TestCases = { valid: [], invalid: [] };
  for (const [specifier, binding, replacement] of [
    ['vitest', 'expect', 'vite-plus/test'],
    ['@oxlint/plugins', 'defineRule', 'vite-plus/lint/plugins'],
  ]) {
    const code = `import { ${binding} } from '${specifier}'`;
    if (preservedSpecifiers.includes(specifier)) {
      tests.valid.push({ filename, code });
    } else {
      tests.invalid.push({
        filename,
        code,
        output: `import { ${binding} } from '${replacement}'`,
        errors: [{ messageId: 'preferVitePlusImports' }],
      });
    }
  }
  new RuleTester().run(PREFER_VITE_PLUS_IMPORTS_RULE_NAME, preferVitePlusImportsRule, tests);
}

function jestDeclaration(directory: string) {
  return {
    filename: path.join(directory, 'test/matchers.d.ts'),
    code: 'declare namespace jest { interface Matchers<R, T> { toBePositive(): R } }',
  };
}

function checkJestDeclarations(valid: Array<string>, invalid: Array<string>): void {
  new RuleTester().run(VITEST_MATCHER_TYPES_RULE_NAME, vitestMatcherTypesRule, {
    valid: valid.map(jestDeclaration),
    invalid: invalid.map((directory) => ({
      ...jestDeclaration(directory),
      errors: [{ messageId: 'jestMatcher' }],
    })),
  });
}

describe('package-specific lint exceptions', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-lint-package-exceptions-'));
  });

  afterEach(() => {
    fs.rmSync(projectPath, { recursive: true, force: true });
  });

  it.each(['jest --ci', 'vp exec jest --ci'])(
    'reports leftover Jest declarations after switching from %s to Vitest',
    (test) => {
      const manifest = path.join(projectPath, 'package.json');
      const devDependencies = { jest: '*', '@types/jest': '*', 'vite-plus': '*' };
      fs.writeFileSync(manifest, JSON.stringify({ devDependencies, scripts: { test } }));
      fs.utimesSync(manifest, 100, 100);
      expect(() => checkJestDeclarations([projectPath], [])).not.toThrow();

      // The old dependencies can still be installed when the test script changes.
      fs.writeFileSync(
        manifest,
        JSON.stringify({ devDependencies, scripts: { test: 'vp test run' } }),
      );
      fs.utimesSync(manifest, 101, 101);
      expect(() => checkJestDeclarations([], [projectPath])).not.toThrow();
    },
  );

  it('respects --projects with or without a local Jest config', () => {
    const manifest = path.join(projectPath, 'package.json');
    const selected = path.join(projectPath, 'packages/app');
    const sibling = path.join(projectPath, 'packages/app-next');
    const direct = path.join(projectPath, 'packages/legacy');
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        workspaces: ['packages/*'],
        scripts: { test: 'jest --projects packages/app --runInBand --ci' },
      }),
    );
    for (const directory of [selected, sibling]) {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'jest.config.cjs'), 'module.exports = {}');
    }
    fs.writeFileSync(path.join(selected, 'package.json'), '{}');
    fs.writeFileSync(
      path.join(sibling, 'package.json'),
      JSON.stringify({ scripts: { test: 'vp test' } }),
    );
    fs.mkdirSync(direct);
    fs.writeFileSync(
      path.join(direct, 'package.json'),
      JSON.stringify({ scripts: { test: 'vp exec jest --ci' } }),
    );
    expect(() => checkJestDeclarations([selected, direct], [sibling])).not.toThrow();

    fs.unlinkSync(path.join(selected, 'jest.config.cjs'));
    expect(() => checkJestDeclarations([selected], [sibling])).not.toThrow();
  });

  it('allows a Jest project defined entirely by the workspace root', () => {
    const app = path.join(projectPath, 'packages/app');
    const sibling = path.join(projectPath, 'packages/sibling');
    fs.mkdirSync(app, { recursive: true });
    fs.mkdirSync(sibling);
    fs.writeFileSync(
      path.join(app, 'package.json'),
      JSON.stringify({ name: 'app', private: true }),
    );
    fs.writeFileSync(
      path.join(sibling, 'package.json'),
      JSON.stringify({ scripts: { test: 'vp test' } }),
    );
    fs.writeFileSync(
      path.join(projectPath, 'package.json'),
      JSON.stringify({
        workspaces: ['packages/*'],
        scripts: { test: 'jest --ci --runInBand' },
        jest: {
          projects: [
            {
              displayName: 'app',
              rootDir: '<rootDir>/packages/app',
              testMatch: ['<rootDir>/test/**/*.test.js'],
            },
          ],
        },
      }),
    );
    expect(() => checkJestDeclarations([app], [sibling])).not.toThrow();
  });

  it.each([
    { via: 'package.json', jest: { projects: ['<rootDir>/packages/app'] } },
    { via: 'config path', command: 'jest --projects packages/app/jest.config.cjs' },
    { via: 'CommonJS', config: "module.exports = { projects: ['<rootDir>/packages/app'] }" },
    {
      via: 'ESM',
      config: "export default { rootDir: 'packages', projects: ['<rootDir>/app'] }",
      esm: true,
    },
  ])('respects workspace Jest projects selected via $via', ({ jest, command, config, esm }) => {
    const app = path.join(projectPath, 'packages/app');
    const other = path.join(projectPath, 'packages/other');
    for (const member of [app, other]) {
      fs.mkdirSync(member, { recursive: true });
      fs.writeFileSync(path.join(member, 'package.json'), '{}');
      fs.writeFileSync(path.join(member, 'jest.config.cjs'), 'module.exports = {}');
    }
    fs.writeFileSync(
      path.join(projectPath, 'package.json'),
      JSON.stringify({
        workspaces: ['packages/*'],
        scripts: { test: command ?? 'jest --ci' },
        jest,
      }),
    );
    if (config) {
      fs.writeFileSync(path.join(projectPath, esm ? 'jest.config.mjs' : 'jest.config.cjs'), config);
    }
    expect(() => checkJestDeclarations([app], [other])).not.toThrow();
  });

  it('does not execute dynamic Jest config or exempt a sibling that moved to Vitest', () => {
    const app = path.join(projectPath, 'packages/app');
    const sibling = path.join(projectPath, 'packages/sibling');
    for (const member of [app, sibling]) {
      fs.mkdirSync(member, { recursive: true });
      fs.writeFileSync(path.join(member, 'jest.config.cjs'), 'module.exports = {}');
    }
    fs.writeFileSync(path.join(app, 'package.json'), '{}');
    fs.writeFileSync(
      path.join(sibling, 'package.json'),
      JSON.stringify({ scripts: { test: 'vp test' } }),
    );
    fs.writeFileSync(
      path.join(projectPath, 'package.json'),
      JSON.stringify({ workspaces: ['packages/*'], scripts: { test: 'jest --ci' } }),
    );
    const marker = path.join(projectPath, 'evaluated');
    fs.writeFileSync(
      path.join(projectPath, 'jest.config.cjs'),
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');
       module.exports = { projects: getProjects() };`,
    );
    expect(() => checkJestDeclarations([app], [sibling])).not.toThrow();
    fs.unlinkSync(path.join(app, 'jest.config.cjs'));
    expect(() => checkJestDeclarations([], [app, sibling])).not.toThrow();
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('checks a pnpm member again once the root stops selecting its Jest project', () => {
    const manifest = path.join(projectPath, 'package.json');
    const selected = path.join(projectPath, 'packages/app');
    fs.mkdirSync(selected, { recursive: true });
    fs.writeFileSync(path.join(projectPath, 'pnpm-workspace.yaml'), "packages: ['packages/*']");
    fs.writeFileSync(path.join(selected, 'package.json'), JSON.stringify({ jest: {} }));
    fs.writeFileSync(
      manifest,
      JSON.stringify({ scripts: { test: 'vp exec jest --projects=./packages/app' } }),
    );
    expect(() => checkJestDeclarations([selected], [])).not.toThrow();
    fs.writeFileSync(manifest, JSON.stringify({ scripts: { test: 'vp test run' } }));
    expect(() => checkJestDeclarations([], [selected])).not.toThrow();
  });

  it('limits the Jest exception to its package and still checks Vitest matchers there', () => {
    const child = path.join(projectPath, 'packages/app');
    fs.mkdirSync(child, { recursive: true });
    fs.writeFileSync(
      path.join(projectPath, 'package.json'),
      JSON.stringify({ scripts: { test: 'vp test', 'test:legacy': 'pnpm exec jest --ci' } }),
    );
    fs.writeFileSync(
      path.join(child, 'package.json'),
      JSON.stringify({ scripts: { test: 'vp test', lint: 'vp lint jest.config.ts' } }),
    );
    const filename = path.join(projectPath, 'matchers.d.ts');
    const code = 'declare namespace jest { interface Matchers<R, T> { toBePositive(): R } }';
    expect(() =>
      new RuleTester().run(VITEST_MATCHER_TYPES_RULE_NAME, vitestMatcherTypesRule, {
        valid: [{ filename, code }],
        invalid: [
          {
            filename: path.join(child, 'matchers.d.ts'),
            code,
            errors: [{ messageId: 'jestMatcher' }],
          },
          {
            filename,
            code: "declare module 'vite-plus/test' { interface Matchers<R, T> { toBePositive(): T } }",
            errors: [{ messageId: 'matcherReturn' }],
          },
        ],
      }),
    ).not.toThrow();
  });

  it('refreshes independent exceptions when the manifest changes', () => {
    const packageJsonPath = path.join(projectPath, 'package.json');
    const states = [
      { pkg: { devDependencies: { '@nuxt/test-utils': '*' } }, preserved: ['vitest'] },
      { pkg: { peerDependencies: { '@oxlint/plugins': '*' } }, preserved: ['@oxlint/plugins'] },
      { pkg: { optionalDependencies: { '@oxlint/plugins': '*' } }, preserved: ['@oxlint/plugins'] },
      { pkg: { devDependencies: { '@oxlint/plugins': '*' } }, preserved: [] },
    ];
    for (const [index, { pkg, preserved }] of states.entries()) {
      fs.writeFileSync(packageJsonPath, JSON.stringify(pkg));
      // Explicit timestamps avoid filesystem precision affecting invalidation.
      fs.utimesSync(packageJsonPath, 100 + index, 100 + index);
      checkImports(path.join(projectPath, 'rule.ts'), preserved);
      checkImports(path.join(projectPath, 'other.ts'), preserved);
    }
  });

  it('does not inherit exceptions across nested package boundaries', () => {
    fs.writeFileSync(
      path.join(projectPath, 'package.json'),
      JSON.stringify({ dependencies: { '@nuxt/test-utils': '*', '@oxlint/plugins': '*' } }),
    );
    const nestedPath = path.join(projectPath, 'nested');
    fs.mkdirSync(nestedPath);
    fs.writeFileSync(path.join(nestedPath, 'package.json'), '{}');

    checkImports(path.join(projectPath, 'rule.ts'), ['vitest', '@oxlint/plugins']);
    checkImports(path.join(nestedPath, 'rule.ts'), []);
    checkImports(path.join(projectPath, 'other.ts'), ['vitest', '@oxlint/plugins']);
  });
});

new RuleTester({
  languageOptions: {
    sourceType: 'module',
  },
}).run(PREFER_VITE_PLUS_IMPORTS_RULE_NAME, preferVitePlusImportsRule, {
  valid: [
    `import { defineConfig } from 'vite-plus'`,
    `export { expect } from 'vite-plus/test'`,
    // Oxlint's config surface still lives in the `oxlint` package. Only the
    // plugin authoring API moved. A redirect would break these imports.
    `import { defineConfig } from 'oxlint'`,
    `import { "defineConfig" as cfg } from 'oxlint'`,
    `export { 'defineConfig' as cfg } from 'oxlint'`,
    `export { 'defineRule' as rule, 'defineConfig' as cfg } from 'oxlint'`,
    {
      code: `export type { 'OxlintConfig' as Config } from 'oxlint'`,
      filename: 'types.ts',
    },
    {
      code: `import type { 'OxlintConfig' as Config } from 'oxlint'`,
      filename: 'types.ts',
    },
    {
      code: `import type { OxlintConfig, OxlintOverride } from 'oxlint'`,
      filename: 'types.ts',
    },
    // These name no binding, so nothing tells the config surface from the
    // plugin API. The rule leaves them alone instead of risking a wrong
    // autofix.
    `import oxlint from 'oxlint'`,
    `import * as oxlint from 'oxlint'`,
    `import 'oxlint'`,
    `import { defineRule } from 'vite-plus/lint/plugins'`,
    `import { RuleTester } from 'vite-plus/lint/plugins-dev'`,
    // A statement that mixes the two surfaces stays put: the autofix replaces
    // the whole specifier, and vite-plus/lint/plugins exports no defineConfig.
    `import { defineConfig, defineRule } from 'oxlint'`,
    // A default or namespace binding disqualifies the statement too:
    // vite-plus/lint/plugins has no default export.
    `import oxlint, { defineRule } from 'oxlint'`,
    // Import-equals declarations stay unchanged, matching the migrator.
    {
      code: `import plugins = require('@oxlint/plugins')`,
      filename: 'plugin.cts',
    },
    {
      code: `import tester = require('oxlint/plugins-dev')`,
      filename: 'plugin.cts',
    },
    // `export *` names nothing, and a config-surface re-export is correct.
    `export * from 'oxlint'`,
    `export { defineConfig } from 'oxlint'`,
    // A published Oxlint plugin keeps resolving the API from its own peer.
    {
      code: `export { 'defineRule' as rule } from 'oxlint'`,
      filename: oxlintPluginPackageFilename,
    },
    {
      code: `import { defineRule } from '@oxlint/plugins'`,
      filename: oxlintPluginPackageFilename,
    },
    {
      code: `import { defineRule } from 'oxlint'`,
      filename: oxlintPluginPackageFilename,
    },
    {
      code: `import { RuleTester } from 'oxlint/plugins-dev'`,
      filename: oxlintPluginPackageFilename,
    },
    // An optional runtime API is also part of a published plugin's contract.
    ...[
      `import { defineRule } from '@oxlint/plugins'`,
      `export { definePlugin } from '@oxlint/plugins'`,
      `const plugins = await import('@oxlint/plugins')`,
      `import { defineRule } from 'oxlint'`,
      `export { 'defineRule' as rule } from 'oxlint'`,
      `import { RuleTester } from 'oxlint/plugins-dev'`,
    ].map((code) => ({ code, filename: oxlintOptionalPluginPackageFilename })),
    // Migration keeps optional `oxlint`, so its plugin API imports stay upstream too.
    {
      code: `import { defineRule } from 'oxlint'`,
      filename: oxlintOptionalToolPackageFilename,
    },
    // `declare module` keeps the upstream module identity, so augmentations
    // still merge with the upstream declarations.
    {
      code: `declare module '@oxlint/plugins' {}`,
      filename: 'types.ts',
    },
    {
      code: `declare module 'oxlint' {}`,
      filename: 'types.ts',
    },
    {
      code: `declare module 'oxlint/plugins-dev' {}`,
      filename: 'types.ts',
    },
    // `vitest/package.json` must NOT be autofixed — `vite-plus` has no
    // `./test/package.json` export, so a rewrite would break resolution.
    `import pkg from 'vitest/package.json'`,
    {
      code: `declare module 'vite-plus/test/browser' {}`,
      filename: 'types.ts',
    },
    {
      code: `type BrowserClient = typeof import('vite-plus/test/client')`,
      filename: 'types.ts',
    },
    {
      code: `type PlaywrightProvider = typeof import('vite-plus/test/browser/providers/playwright')`,
      filename: 'types.ts',
    },
    {
      code: `type TestFn = typeof import('vite-plus/test')['test']`,
      filename: 'types.ts',
    },
    // `declare module 'vitest…'` / `declare module '@vitest/browser…'` are
    // intentionally NOT autofixed — they target the upstream module identity
    // so type augmentations merge with what `vite-plus/test*` re-exports.
    {
      code: `declare module 'vitest' {}`,
      filename: 'types.ts',
    },
    {
      code: `declare module 'vitest/node' {}`,
      filename: 'types.ts',
    },
    {
      code: `declare module '@vitest/browser' {}`,
      filename: 'types.ts',
    },
    {
      code: `declare module '@vitest/browser/context' {}`,
      filename: 'types.ts',
    },
    {
      code: `declare module '@vitest/browser-playwright' {}`,
      filename: 'types.ts',
    },
    {
      code: `declare module '@vitest/browser-playwright/context' {}`,
      filename: 'types.ts',
    },
    {
      code: `import { vi } from 'vitest';\nimport { mockNuxtImport } from '@nuxt/test-utils/runtime';`,
      filename: nuxtTestFilename,
    },
    {
      code: `import { expect } from 'vitest';\nimport { startVitest } from 'vitest/node';\nimport { defineConfig } from 'vitest/config';`,
      filename: nuxtUnitTestFilename,
    },
    // Issue #2004: `vite`/`vite/*` are flagged only in config entry files, so
    // non-config files keep their `vite` imports (vite-plus is not a guaranteed
    // superset of vite's exposed surface). vitest/tsdown/@vitest are unaffected.
    {
      code: `import { defineConfig } from 'vite'`,
      filename: 'src/main.ts',
    },
    {
      code: `import { createServer } from 'vite'`,
      filename: path.join(import.meta.dirname, 'server.ts'),
    },
    {
      code: `type Api = Pick<typeof import('vite'), 'createBuilder' | 'loadConfigFromFile'>`,
      filename: 'src/deploy.ts',
    },
    {
      code: `declare module 'vite' {}`,
      filename: 'types.ts',
    },
    {
      code: `import 'vite/client'`,
      filename: 'src/env.ts',
    },
    {
      code: `import { defineConfig } from 'vite'`,
      filename: vitePeerPackageConfig,
    },
    {
      code: `import { defineConfig } from 'vite'`,
      filename: vitePluginPackageConfig,
    },
    {
      code: `import { expect } from 'vitest';\nimport { defineConfig } from 'vitest/config';\nimport { page } from '@vitest/browser/context';`,
      filename: vitestPeerPackageSource,
    },
    {
      code: `export * from '@vitest/browser';\nimport { page } from '@vitest/browser/context';\nimport { userEvent } from '@vitest/browser/locators';`,
      filename: vitestBrowserOptionalPackageSource,
    },
    {
      code: `export * from '@vitest/browser-preview';`,
      filename: vitestBrowserPreviewPeerPackageSource,
    },
    // `vite-plus` exports no `rolldown` subpaths, so these stay on `vite` even
    // in config entry files (same as the migrate rewriter).
    {
      code: `import { rolldown } from 'vite/rolldown'`,
      filename: 'vite.config.ts',
    },
    {
      code: `import { viteJsonPlugin } from 'vite/rolldown/plugins'`,
      filename: 'vite.config.ts',
    },
    {
      code: `import vitePackage from 'vite/package.json' with { type: 'json' }`,
      filename: 'vite.config.mjs',
    },
  ],
  invalid: [
    {
      code: `import { definePlugin, defineRule } from '@oxlint/plugins'`,
      errors: 1,
      output: `import { definePlugin, defineRule } from 'vite-plus/lint/plugins'`,
    },
    {
      code: `import { RuleTester } from "oxlint/plugins-dev"`,
      errors: 1,
      output: `import { RuleTester } from "vite-plus/lint/plugins-dev"`,
    },
    {
      // The pre-`@oxlint/plugins` authoring API. `oxlint` no longer exports
      // it, and the migration strips the dependency it came from.
      code: `import { defineRule } from 'oxlint'`,
      errors: 1,
      output: `import { defineRule } from 'vite-plus/lint/plugins'`,
    },
    {
      code: `import type { Context, ESTree } from 'oxlint'`,
      errors: 1,
      filename: 'types.ts',
      output: `import type { Context, ESTree } from 'vite-plus/lint/plugins'`,
    },
    {
      code: `import { defineRule as rule } from "oxlint"`,
      errors: 1,
      output: `import { defineRule as rule } from "vite-plus/lint/plugins"`,
    },
    {
      // A named re-export identifies the surface just as an import does.
      code: `export { defineRule } from 'oxlint'`,
      errors: 1,
      output: `export { defineRule } from 'vite-plus/lint/plugins'`,
    },
    {
      code: `export { 'defineRule' as rule } from 'oxlint'`,
      errors: 1,
      output: `export { 'defineRule' as rule } from 'vite-plus/lint/plugins'`,
    },
    {
      code: `export { "definePlugin" as plugin, defineRule as rule } from "oxlint"`,
      errors: 1,
      output: `export { "definePlugin" as plugin, defineRule as rule } from "vite-plus/lint/plugins"`,
    },
    {
      code: `export type { 'Context' as RuleContext } from 'oxlint'`,
      errors: 1,
      filename: 'types.ts',
      output: `export type { 'Context' as RuleContext } from 'vite-plus/lint/plugins'`,
    },
    {
      code: `import { page } from '@vitest/browser/context'`,
      errors: 1,
      filename: nuxtUnitTestFilename,
      output: `import { page } from 'vite-plus/test/browser/context'`,
    },
    {
      // `vite`/`vite/*` are flagged only in config entry files (issue #2004);
      // in every other file they are preserved (see valid cases above).
      code: `import { defineConfig } from 'vite'`,
      errors: 1,
      filename: 'vite.config.ts',
      output: `import { defineConfig } from 'vite-plus'`,
    },
    {
      code: `export { defineConfig } from "vite"`,
      errors: 1,
      filename: 'vitest.config.ts',
      output: `export { defineConfig } from "vite-plus"`,
    },
    {
      code: `const mod = import('vitest/config')`,
      errors: 1,
      output: `const mod = import('vite-plus')`,
    },
    {
      code: `type TestFn = typeof import('vitest')['test']`,
      errors: 1,
      filename: 'types.ts',
      output: `type TestFn = typeof import('vite-plus/test')['test']`,
    },
    {
      code: `type BrowserClient = typeof import('@vitest/browser/client')`,
      errors: 1,
      filename: 'types.ts',
      output: `type BrowserClient = typeof import('vite-plus/test/client')`,
    },
    {
      code: `import { expect } from '@vitest/browser/matchers'`,
      errors: 1,
      output: `import { expect } from 'vite-plus/test/matchers'`,
    },
    {
      code: `import { getElementError } from '@vitest/browser/utils'`,
      errors: 1,
      output: `import { getElementError } from 'vite-plus/test/utils'`,
    },
    {
      code: `type PlaywrightProvider = typeof import('@vitest/browser-playwright/provider')`,
      errors: 1,
      filename: 'types.ts',
      output: `type PlaywrightProvider = typeof import('vite-plus/test/browser/providers/playwright')`,
    },
    {
      code: `import foo = require('vite/client')`,
      errors: 1,
      filename: 'vite.config.cts',
      output: `import foo = require('vite-plus/client')`,
    },
    {
      // Keeping `vite` doesn't keep `vitest`.
      code: `import { expect } from 'vitest'`,
      errors: 1,
      filename: vitePeerPackageConfig,
      output: `import { expect } from 'vite-plus/test'`,
    },
    {
      // Keeping one browser package doesn't keep `vitest` or the other browser package.
      code: `export * from '@vitest/browser-preview';\nimport { expect } from 'vitest';`,
      errors: 2,
      filename: vitestBrowserOptionalPackageSource,
      output: `export * from 'vite-plus/test/browser-preview';\nimport { expect } from 'vite-plus/test';`,
    },
    {
      code: `export * from '@vitest/browser';\nimport { expect } from 'vitest';`,
      errors: 2,
      filename: vitestBrowserPreviewPeerPackageSource,
      output: `export * from 'vite-plus/test/browser';\nimport { expect } from 'vite-plus/test';`,
    },
    {
      // Removed and types-only entries of a kept browser package still migrate.
      code: `export * from '@vitest/browser/providers/webdriverio';`,
      errors: 1,
      filename: vitestBrowserOptionalPackageSource,
      output: `export * from '@vitest/browser-webdriverio';`,
    },
    {
      code: `import { page } from '@vitest/browser-preview/context';\nexport * from '@vitest/browser-preview/provider';`,
      errors: 2,
      filename: vitestBrowserPreviewPeerPackageSource,
      output: `import { page } from 'vite-plus/test/browser/context';\nexport * from 'vite-plus/test/browser/providers/preview';`,
    },
    {
      code: `import { expect } from 'vitest';\nimport { defineConfig } from 'vite';`,
      errors: 2,
      filename: viteDevPackageConfig,
      output: `import { expect } from 'vite-plus/test';\nimport { defineConfig } from 'vite-plus';`,
    },
    {
      // In a config file both `vitest` and `vite` are flagged.
      code: `export * from 'vitest';\nimport { defineConfig } from 'vite';`,
      errors: 2,
      filename: 'vite.config.ts',
      output: `export * from 'vite-plus/test';\nimport { defineConfig } from 'vite-plus';`,
    },
    {
      code: `import { vi } from 'vitest';\nimport { startVitest } from 'vitest/node';\nimport { mockNuxtImport } from '@nuxt/test-utils/runtime';`,
      errors: 2,
      filename: path.join(import.meta.dirname, 'fixtures/vite-dev-package/ordinary.spec.ts'),
      output: `import { vi } from 'vite-plus/test';\nimport { startVitest } from 'vite-plus/test/node';\nimport { mockNuxtImport } from '@nuxt/test-utils/runtime';`,
    },
    {
      code: `import { vi } from 'vitest';\nimport { mockNuxtImport } from '@nuxt/test-utils/runtime';`,
      errors: 1,
      filename: path.join(import.meta.dirname, 'fixtures/vite-dev-package/ordinary.spec.ts'),
      output: `import { vi } from 'vite-plus/test';\nimport { mockNuxtImport } from '@nuxt/test-utils/runtime';`,
    },
  ],
});

new RuleTester({ languageOptions: { sourceType: 'module' } }).run(
  VITEST_MATCHER_TYPES_RULE_NAME,
  vitestMatcherTypesRule,
  {
    valid: [
      {
        name: 'matcher declarations may omit the unused received type',
        code: `import 'vite-plus/test';
          declare module 'vite-plus/test' {
            interface Matchers<R> { toBePositive(): R }
          }`,
        filename: 'matchers.d.ts',
      },
      {
        name: 'async matchers may omit both defaulted type parameters',
        code: `import 'vite-plus/test';
          declare module 'vite-plus/test' {
            interface Matchers { toBeReady(): Promise<void> }
            interface Assertion { toBeLoaded: () => Promise<void> }
          }`,
        filename: 'matchers.d.ts',
      },
      {
        name: 'a shortened assertion can bind the result to custom matchers',
        code: `import 'vitest';
          interface CustomMatchers<R> { toBePositive(): R }
          declare module 'vitest' {
            interface Assertion<R> extends CustomMatchers<R> {}
          }`,
        filename: 'matchers.d.ts',
      },
      {
        name: 'async matchers return a promise on plain assertions',
        code: `declare module 'vite-plus/test' {
          interface Assertion<R, T> {
            toBeValidAsync(): Promise<void>
            toMatchAsync: (expected: T) => Promise<void>
          }
        }`,
        filename: 'matchers.d.ts',
      },
      {
        code: `import 'vite-plus/test';
       declare module 'vite-plus/test' {
         interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> {
           toBePositive(expected?: T): R;
           property: (expected: T) => R;
         }
       }`,
        filename: 'matchers.d.ts',
      },
      {
        code: `declare module 'vitest' {
         interface Assertion<Result, Received> {
           toBeWithinRange(floor: number, ceiling: number): Result;
         }
         interface AsymmetricMatchersContaining {
           toBePositive(): any;
         }
       }`,
        filename: 'matchers.d.ts',
      },
      {
        code: `interface CustomMatchers<R = unknown> { toBePositive(): R }
       declare module 'vite-plus/test' {
         interface Assertion<R, T> extends CustomMatchers<R> {}
       }`,
        filename: 'matchers.d.ts',
      },
      {
        code: `interface Assertion<T> { local(): T }
       interface Matchers<T> { local(): T }
       declare namespace other { interface Matchers<R, T> { custom(): R } }
       declare namespace jest { interface Mock<T> { value: T } }`,
        filename: 'matchers.d.ts',
      },
      {
        code: `declare namespace jest { interface Matchers<R, T> { custom(): R } }`,
        filename: path.join('node_modules', 'dependency', 'index.d.ts'),
      },
      {
        code: `declare module 'vitest' { interface Assertion<T = any> { custom(): T } }`,
        filename: vitestPeerPackageSource,
      },
    ],
    invalid: [
      {
        name: 'shortened declarations still require a matcher result',
        code: `declare module 'vite-plus/test' {
          interface Matchers<R> { toBePositive(): unknown }
          interface Assertion { toBeReady(): any }
        }`,
        errors: [{ messageId: 'matcherReturn' }, { messageId: 'matcherReturn' }],
        filename: 'matchers.d.ts',
      },
      {
        name: 'the legacy received type alone is not the matcher result',
        code: `declare module 'vitest' { interface Assertion<T> { toBePositive(): T } }`,
        errors: [{ messageId: 'legacyVitestMatcher' }, { messageId: 'matcherReturn' }],
        filename: 'matchers.d.ts',
      },
      {
        code: `declare module 'vite-plus/test' {
          interface Assertion<R, T> { toBeValidAsync(): Promise<T> }
        }`,
        errors: [{ messageId: 'matcherReturn' }],
        filename: 'matchers.d.ts',
      },
      {
        name: 'legacy CustomMatchers binding',
        code: `import 'vite-plus/test';
          interface CustomMatchers<R = unknown> { toBePositive(): R }
          declare module 'vite-plus/test' {
            interface Assertion<T = any> extends CustomMatchers<T> {}
            interface AsymmetricMatchersContaining extends CustomMatchers {}
          }`,
        errors: [{ messageId: 'legacyVitestMatcher' }, { messageId: 'customMatchersBinding' }],
        filename: 'matchers.d.ts',
      },
      {
        name: 'legacy assertion and wrong modern returns',
        code: `declare module 'vitest' {
          interface Assertion<T = any> { toBeWithinRange(): T }
          interface Matchers<R, T> { toBePositive(): T; other(): unknown; property: () => any }
        }`,
        errors: [
          { messageId: 'legacyVitestMatcher' },
          { messageId: 'matcherReturn' },
          { messageId: 'matcherReturn' },
          { messageId: 'matcherReturn' },
          { messageId: 'matcherReturn' },
        ],
        filename: 'matchers.d.ts',
      },
      {
        code: `declare module 'vite-plus/test' {
          interface Matchers<Result, Received> { custom(): Received }
        }`,
        errors: [{ messageId: 'matcherReturn' }],
        filename: 'matchers.d.ts',
      },
      {
        code: `declare namespace jest {
          interface Matchers<R, T> { toBePositive(): R }
          interface CustomMatchers<R> { custom(): R }
          interface Mock<T> { value: T }
        }`,
        errors: [{ messageId: 'jestMatcher' }, { messageId: 'jestMatcher' }],
        filename: 'matchers.d.ts',
      },
      {
        code: `declare namespace jest { interface AsymmetricMatchers { custom(): unknown } }`,
        errors: [{ messageId: 'jestMatcher' }],
        filename: 'matchers.d.ts',
      },
    ],
  },
);

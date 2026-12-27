import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { planVitestDeclarations } from '../migrator.ts';

const DECLARATION =
  "import 'vitest';\ndeclare module 'vitest' {\n  interface Matchers<T> { toBeFoo(): T }\n}\n";
const IMPORTED = "import { expect } from 'vitest';\nexpect(1).toBeFoo();\n";
const GLOBAL = 'expect(1).toBeFoo();\n';
const REGISTER =
  "import { afterEach, expect, vi } from 'vitest';\nexpect.extend({});\nafterEach(() => vi.resetAllMocks());\n";
const GLOBAL_TYPES = { compilerOptions: { types: ['vitest/globals'] } };
const json = (content: object) => JSON.stringify(content);

const keepImportsOf = (pattern: string) =>
  JSON.stringify({
    enabled: true,
    overrides: [{ files: [pattern], excludeFiles: [], enabled: false }],
  });

describe('planVitestDeclarations', () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vitest-declarations-')));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function plan(files: Record<string, string>, importRuleConfig?: string) {
    const manifests = {
      'package.json': json({ name: 'root' }),
      'packages/app/package.json': json({ name: 'app' }),
      'packages/lib/package.json': json({ name: 'lib' }),
    };
    for (const [name, content] of Object.entries({ ...manifests, ...files })) {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    const { kept, vitestPackages, warnings } = planVitestDeclarations(root, {
      importRuleConfig,
      projectPaths: [root, path.join(root, 'packages/app'), path.join(root, 'packages/lib')],
    });
    const relative = (file: string) => path.relative(root, file).replaceAll('\\', '/') || '.';
    return {
      kept: kept.map(relative),
      vitestPackages: Array.from(vitestPackages, relative),
      warnings: warnings.map((warning) =>
        warning.replaceAll(/\S*(?=packages\/)/g, '').replaceAll('\\', '/'),
      ),
    };
  }

  it.each([
    ['outside the config', 'packages/app/src'],
    ['that imports the API', 'packages/*/src'],
  ])('keeps the declaration of a package with globals, but not of a sibling %s', (_, include) => {
    const result = plan({
      'tsconfig.json': json({ ...GLOBAL_TYPES, include: [include] }),
      'packages/app/src/setup.ts': DECLARATION,
      'packages/app/src/a.test.ts': GLOBAL,
      'packages/lib/src/setup.ts': DECLARATION,
      'packages/lib/src/a.test.ts': IMPORTED,
    });
    expect(result).toEqual({
      kept: ['packages/app/src/setup.ts'],
      vitestPackages: ['packages/app'],
      warnings: [],
    });
  });

  it.each([
    ['of any name', './tsconfig.unit.test.json', 'src'],
    ['in another directory', './config/unit.json', '../src'],
  ])('follows references to a config %s', (_, reference, include) => {
    const result = plan({
      'packages/app/tsconfig.json': json({ files: [], references: [{ path: reference }] }),
      [path.join('packages/app', reference)]: json({ ...GLOBAL_TYPES, include: [include] }),
      'packages/app/src/setup.ts': DECLARATION,
      'packages/app/src/a.test.ts': GLOBAL,
    });
    expect(result.kept).toEqual(['packages/app/src/setup.ts']);
  });

  it.each([
    ['another package loads the globals', { 'packages/lib/tsconfig.json': json(GLOBAL_TYPES) }],
    ['only a base for other packages loads the globals', { 'tsconfig.json': json(GLOBAL_TYPES) }],
    [
      'the config replaces the inherited types',
      {
        'tsconfig.base.json': json(GLOBAL_TYPES),
        'packages/app/tsconfig.json': json({
          extends: '../../tsconfig.base.json',
          compilerOptions: { types: [] },
        }),
      },
    ],
  ])('moves the declaration if %s', (_, files) => {
    const result = plan({
      'packages/app/tsconfig.json': json({}),
      ...files,
      'packages/app/setup.ts': DECLARATION,
      'packages/app/a.test.ts': `${IMPORTED}test('a', () => {});\n`,
    });
    expect(result).toEqual({ kept: [], vitestPackages: [], warnings: [] });
  });

  it('moves the declaration if the tests import the API although the globals are loaded', () => {
    const result = plan({
      'packages/app/tsconfig.json': json(GLOBAL_TYPES),
      'packages/app/setup.ts': DECLARATION,
      'packages/app/a.test.ts': IMPORTED,
      'packages/app/b.js': 'const test = /a/;\ntest.exec("a");\n',
    });
    expect(result).toEqual({ kept: [], vitestPackages: [], warnings: [] });
  });

  it('keeps the declaration if the imports of the tests stay', () => {
    const result = plan(
      {
        'tsconfig.json': json({ include: ['packages/*/src'] }),
        'packages/lib/src/setup.ts': DECLARATION,
        'packages/app/src/a.test.ts': IMPORTED,
      },
      keepImportsOf('**/*.test.ts'),
    );
    expect(result).toEqual({
      kept: ['packages/lib/src/setup.ts'],
      vitestPackages: ['packages/lib'],
      warnings: [],
    });
  });

  it('finds the tests of the packages that depend on the declaration', () => {
    const result = plan(
      {
        'packages/app/package.json': json({ name: 'app', devDependencies: { lib: 'workspace:*' } }),
        'packages/app/a.test.ts': IMPORTED,
        'packages/lib/setup.ts': DECLARATION,
      },
      keepImportsOf('**/*.test.ts'),
    );
    expect(result.kept).toEqual(['packages/lib/setup.ts']);
  });

  it('keeps the declaration for a component that imports Vitest', () => {
    const result = plan({
      'packages/app/setup.ts': DECLARATION,
      'packages/app/Fixture.vue': `<script setup>\n${IMPORTED}</script>\n`,
    });
    expect(result.kept).toEqual(['packages/app/setup.ts']);
  });

  it('reports a declaration that tests with both entries use', () => {
    const result = plan(
      {
        'packages/app/setup.ts': DECLARATION,
        'packages/app/a.test.ts': IMPORTED,
        'packages/app/legacy/b.test.ts': IMPORTED,
      },
      keepImportsOf('**/legacy/**'),
    );
    expect(result.kept).toEqual(['packages/app/setup.ts']);
    expect(result.warnings).toEqual([
      "packages/app/setup.ts: `declare module 'vitest'` stays for the `vitest` types in packages/app/legacy/b.test.ts, but packages/app/a.test.ts uses `vite-plus/test`. With two copies of Vitest, only one of them gets these types. Use the same entry in both files, or declare the types for both modules.",
    ]);
  });

  it.each([
    ['imports the API', undefined, GLOBAL_TYPES, GLOBAL, ['packages/app/matchers.d.ts']],
    ['keeps its imports', keepImportsOf('**/setup.ts'), {}, IMPORTED, []],
  ])('ignores a setup file that %s to register matchers', (_, rule, tsconfig, test, kept) => {
    const result = plan(
      {
        'packages/app/tsconfig.json': json(tsconfig),
        'packages/app/matchers.d.ts': DECLARATION,
        'packages/app/setup.ts': REGISTER,
        'packages/app/a.test.ts': test,
      },
      rule,
    );
    expect(result).toMatchObject({ kept, warnings: [] });
  });

  it.each([
    [
      'a hook that takes the context',
      "import { beforeEach } from 'vitest';\nbeforeEach((context) => context.foo);\n",
    ],
    [
      'a type',
      "import type { TestContext } from 'vitest';\nexport type Foo = TestContext['foo'];\n",
    ],
    ['a re-export', "export * from 'vitest';\n"],
    ['a namespace', "import * as vitest from 'vitest';\nvitest.expect(1).toBeFoo();\n"],
    ['a wrapper', "import { expect } from 'vitest';\nexport const check = expect;\n"],
  ])('treats %s as a use of the declared types', (_, content) => {
    const result = plan(
      {
        'packages/app/setup.ts': DECLARATION,
        'packages/app/helper.ts': content,
      },
      keepImportsOf('**/helper.ts'),
    );
    expect(result.kept).toEqual(['packages/app/setup.ts']);
  });

  it.each([
    ['keeps', GLOBAL_TYPES, ['packages/app/setup.ts']],
    ['moves', {}, []],
  ])('%s a declaration without a known use by the types of its project', (_, tsconfig, kept) => {
    const result = plan({
      'packages/app/tsconfig.json': json(tsconfig),
      'packages/app/setup.ts': DECLARATION,
    });
    expect(result.kept).toEqual(kept);
  });
});

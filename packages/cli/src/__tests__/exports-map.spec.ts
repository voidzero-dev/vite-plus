/**
 * Regression tests for the generated package.json `exports` map.
 *
 * Node.js package-exports conditions are order-sensitive: when resolving
 * `require('vite-plus/test/config')`, Node walks the condition object and
 * picks the first matching key. `default` matches everything, so a wrongly
 * ordered map like `{ types, default, require }` causes CJS consumers to
 * load the ESM shim — the `.cjs` shim becomes unreachable.
 *
 * These tests pin the invariant that any dual-condition entry emits
 * `require` BEFORE `default` and that runtime resolution returns the
 * expected file extension for each consumer.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';

import type { Expression, Node, ObjectLiteralExpression } from 'typescript/ast';
import {
  isExportAssignment,
  isIdentifier,
  isObjectLiteralExpression,
  isPropertyAssignment,
  isStringLiteral,
} from 'typescript/ast';
import { serverFS } from 'typescript/fs';
import type { Checker, Project } from 'typescript/sync';
import { API } from 'typescript/sync';
import { assert, describe, expect, it } from 'vitest';

import type { JsonObject, JsonValue } from '../utils/json-value.ts';
import { isObjectValue } from '../utils/json-value.ts';
import { readJsonFile } from '../utils/json.ts';

const cliPkgDir = path.resolve(import.meta.dirname, '../..');
const cliPkgJsonPath = path.join(cliPkgDir, 'package.json');
const requireFromHere = createRequire(import.meta.url);

function readExports(): JsonObject {
  const { exports } = readJsonFile(cliPkgJsonPath);
  assert(isObjectValue(exports), 'Expected package.json exports');
  return exports;
}

// `default` is a module-shape artifact, not a named export migration cares
// about; only the named bindings need to survive the `vitest/config` rewrite.
function namedValueExports(keys: Array<string>): Array<string> {
  return keys.filter((key) => key !== 'default');
}

function missingExports(names: Array<string>, entries: Array<[string, unknown]>) {
  const available = new Map(entries);
  return names.filter((name) => available.get(name) === undefined);
}

function withTypeProject<T>(
  files: Array<string>,
  check: (project: Project) => T,
  {
    sources,
    skipLibCheck = true,
  }: { sources?: Record<string, string>; skipLibCheck?: boolean } = {},
): T {
  const config = path.join(cliPkgDir, '__test_exports__.json').replaceAll('\\', '/');
  const virtualFiles = {
    ...sources,
    [config]: JSON.stringify({
      files,
      compilerOptions: {
        noEmit: true,
        strict: true,
        exactOptionalPropertyTypes: true,
        skipLibCheck,
        types: [],
        module: 'nodenext',
        target: 'esnext',
      },
    }),
  };
  const api = new API({
    fs: {
      readFile: (file) => virtualFiles[file.replaceAll('\\', '/')] ?? serverFS.useOS,
      fileExists: (file) => (file.replaceAll('\\', '/') in virtualFiles ? true : serverFS.useOS),
      directoryExists: serverFS.useOS,
      getAccessibleEntries: serverFS.useOS,
      realpath: serverFS.useOS,
      stat: serverFS.useOS,
      writeFile: serverFS.useOS,
      removeFile: serverFS.useOS,
    },
  });
  try {
    const project = api.createSnapshot({ openProjects: [config] }).getConfiguredProject(config);
    expect(project).toBeDefined();
    return check(project!);
  } finally {
    api.close();
  }
}

function projectDiagnostics({ program }: Project): Array<string> {
  return [
    ...program.getConfigFileParsingDiagnostics(),
    ...program.getProgramDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ].map((diagnostic) => diagnostic.text);
}

function typeDiagnostics(source: string, separator: string = path.sep): Array<string> {
  const filename = path.join(cliPkgDir, '__test_exports__.mts').replaceAll(/[\\/]/g, separator);
  return withTypeProject([filename], projectDiagnostics, {
    sources: { [filename.replaceAll('\\', '/')]: source },
  });
}

function findObjectLiteral(node: Node): ObjectLiteralExpression | undefined {
  return isObjectLiteralExpression(node) ? node : node.forEachChild(findObjectLiteral);
}

function findProperty(holder: Node, key: string) {
  return isObjectLiteralExpression(holder)
    ? holder.properties
        .filter(isPropertyAssignment)
        .find((property) => isIdentifier(property.name) && property.name.text === key)
    : undefined;
}

// Editor hover (`getSymbolAtLocationForQuickInfo` in TypeScript) reads the contextual type
// of the object literal that holds the key. It shows documentation only when that type
// gives one property symbol for the key. A union gives one symbol for each member.
function hoverSymbols(checker: Checker, holder: Expression, key: string) {
  const type = checker.getContextualType(holder);
  assert(type, `Expected a contextual type for the object that holds ${key}`);
  const members = type.isUnionType() ? type.getTypes() : [type];
  return [...new Set(members.flatMap((member) => checker.getPropertyOfType(member, key) ?? []))];
}

describe('package.json exports map', () => {
  // The first full type check in this file takes up to about 3 s on the Alpine musl
  // runner, so a slow runner pushes it past Vitest's 5 s default.
  it('checks Playwright options with only declared dependencies available', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-plus-provider-types-'));
    try {
      const pkg = JSON.parse(fs.readFileSync(cliPkgJsonPath, 'utf8'));
      const installed = path.join(directory, 'node_modules/vite-plus');
      fs.mkdirSync(installed, { recursive: true });
      fs.writeFileSync(path.join(installed, 'package.json'), JSON.stringify(pkg));
      fs.cpSync(path.join(cliPkgDir, 'dist/test'), path.join(installed, 'dist/test'), {
        recursive: true,
      });
      // Keep the copied declarations outside the workspace so hoisted dependencies
      // cannot hide missing peers, as in pnpm's global virtual store (#2854).
      for (const name of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies })) {
        const target = path.join(directory, 'node_modules', name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.symlinkSync(
          fs.realpathSync(path.join(cliPkgDir, 'node_modules', name)),
          target,
          'junction',
        );
      }
      const filename = path.join(directory, 'config.mts');
      fs.writeFileSync(
        filename,
        `
import { playwright } from 'vite-plus/test/browser-playwright';
import { playwright as alias } from 'vite-plus/test/browser/providers/playwright';
playwright({ contextOptions: { reducedMotion: 'reduce' } });
alias({ contextOptions: { reducedMotion: 'no-preference' } });
// @ts-expect-error Invalid Playwright options must not become unchecked under skipLibCheck.
playwright({ contextOptions: { reducedMotion: 'bogus' } });
// @ts-expect-error The compatibility alias must retain the same option types.
alias({ contextOptions: { reducedMotion: 'bogus' } });
`,
      );
      expect(withTypeProject([filename], projectDiagnostics)).toEqual([]);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it('resolves the types referenced by the built vite-plus/config declaration', () => {
    const entry = path.join(cliPkgDir, 'dist/config.d.ts');
    withTypeProject(
      [entry],
      ({ program }) => {
        // Only check this entry. Optional peers can cause errors in third-party declarations.
        const diagnostics = program.getSemanticDiagnostics(entry);
        expect(diagnostics.map((diagnostic) => diagnostic.text)).toEqual([]);
      },
      { skipLibCheck: false },
    );
  });

  it('checks loadUserConfig inputs and selected fields through the public entry', () => {
    expect(
      typeDiagnostics(`
import { loadUserConfig } from 'vite-plus/config';
const selected = await loadUserConfig({ fields: ['fmt', 'lint'] });
const semi: boolean | undefined = selected?.config.fmt?.semi;
// @ts-expect-error The formatter option is a boolean.
const invalidSemi: string | undefined = selected?.config.fmt?.semi;
// @ts-expect-error Only known config fields can be selected.
await loadUserConfig({ fields: ['unknownField'] });
// @ts-expect-error Vite only accepts "build" or "serve".
await loadUserConfig({ configEnv: { command: 'invalid', mode: 'test' } });
selected?.dependencies.map((file) => file.toLowerCase());
selected?.config.lint?.rules;
// @ts-expect-error The run field was not requested.
selected?.config.run;
const full = await loadUserConfig();
full?.config.run?.tasks;
`),
    ).toEqual([]);
  });

  it.each([
    [
      'plain options',
      "defineConfig({ server: { port: 3000 }, appType: 'spa', lint: {} })",
      ['server', 'server.port', 'appType', 'lint'],
    ],
    [
      'nested options',
      'defineConfig({ server: { fs: { strict: true } }, lint: { options: { typeAware: true } } })',
      ['server.fs.strict', 'lint.options.typeAware'],
    ],
    [
      'options that also accept false or an array',
      "defineConfig({ server: { cors: { origin: '*' } }, build: { lib: { entry: 'src/index.ts' } }, pack: { entry: ['src/index.ts'] } })",
      ['server.cors.origin', 'build.lib.entry', 'pack.entry'],
    ],
    [
      'generated lint rules',
      "defineConfig({ lint: { rules: Object.fromEntries(rules.map(name => [name, 'warn'])) } })",
      ['lint.rules'],
    ],
    [
      'an inline plugin',
      "defineConfig({ plugins: [{ name: 'demo', configureVitest: { order: 'pre', async handler() {} } }], server: { port: 3000 } })",
      ['plugins', 'server.port'],
    ],
    [
      'a callback',
      'defineConfig(() => ({ server: { fs: { strict: true } } }))',
      ['server.fs.strict'],
    ],
    [
      'an async callback',
      'defineConfig(async () => ({ server: { fs: { strict: true } } }))',
      ['server.fs.strict'],
    ],
  ])('documents defineConfig options on hover with %s', (_, expression, paths) => {
    const file = path.join(cliPkgDir, '__test_config__.mts').replaceAll('\\', '/');
    const source = `
import { defineConfig } from 'vite-plus';
const rules = ['no-alert', 'no-console'];
export default ${expression};
`;
    withTypeProject(
      [file],
      (project) => {
        expect(projectDiagnostics(project)).toEqual([]);
        const { program, checker } = project;
        const sourceFile = program.getSourceFile(file);
        assert(sourceFile);
        const statement = sourceFile.statements.find(isExportAssignment);
        assert(statement);
        const config = findObjectLiteral(statement.expression);
        assert(config);
        for (const option of paths) {
          let holder: Expression = config;
          let documentation = '';
          for (const key of option.split('.')) {
            const label = `${key} in ${option}`;
            const property = findProperty(holder, key);
            assert(property, label);
            const symbols = hoverSymbols(checker, holder, key);
            expect(symbols.length, label).toBe(1);
            // A declaration in the config file means that hover can show the supplied
            // value in place of the documented option.
            const declared = symbols[0].declarations.map((declaration) => declaration.path);
            expect(declared, label).not.toContain(sourceFile.path);
            documentation = checker.getDocumentationCommentOfSymbol(symbols[0]);
            holder = property.initializer;
          }
          expect(documentation, option).toMatch(/\S/);
        }
      },
      { sources: { [file]: source } },
    );
  });

  it('contextually types conditional plugins and generated rules in defineConfig', () => {
    expect(
      typeDiagnostics(`
import { defineConfig, type UserConfig } from 'vite-plus';
declare const enabled: boolean;
defineConfig({
  plugins: [
    enabled && {
      name: 'demo',
      transform(code, id) {
        this.warn(id);
        return code;
      },
    },
  ],
});
const rules = ['no-alert', 'no-console'];
defineConfig<UserConfig>({
  lint: { rules: Object.fromEntries(rules.map(name => [name, 'warn'])) },
});
defineConfig({ plugins: [{ name: 'demo', custom: true }] });
defineConfig({ plugins: [enabled && { name: 'demo', custom: true }] });
// @ts-expect-error An inline plugin must still match the declared plugin fields.
defineConfig({ plugins: [{ name: 1 }] });
// @ts-expect-error Only the top-level plugins list accepts the own fields of an inline plugin.
defineConfig({ test: { projects: [{ plugins: [{ name: 'demo', custom: true }] }] } });
// @ts-expect-error A misspelled option is an error, as in Vite.
defineConfig({ sever: { port: 3000 }, appType: 'spa' });
// @ts-expect-error A nested option object accepts only its declared fields.
defineConfig({ server: { port: 3000, prot: 3001 } });
// @ts-expect-error Deeply nested options must match their declared types.
defineConfig({ server: { hmr: { port: '3001' } } });
// @ts-expect-error Async callbacks must also return a valid config.
defineConfig(async () => ({ appType: 'invalid' }));
`),
    ).toEqual([]);
  });

  it('accepts pack config functions that return only legacy options', () => {
    expect(
      typeDiagnostics(`
import { defineConfig } from 'vite-plus';
import { defineConfig as definePack, type UserConfigExport } from 'vite-plus/pack';
defineConfig({ pack: () => ({ external: ['a'] }) });
defineConfig({ pack: () => ({ cjsDefault: false }) });
defineConfig({ pack: async () => [{ noExternal: ['b'] }, { dts: { parallel: true } }] });
const config: UserConfigExport = () => ({ noExternal: ['b'] });
definePack(config);
definePack((flags, { rootConfig }) => ({
  external: flags.external ?? rootConfig?.external ?? ['a'],
}));
// @ts-expect-error Legacy declaration options still require the correct type.
definePack(() => ({ dts: { parallel: 'yes' } }));
`),
    ).toEqual([]);
  });

  it('checks defineConfig inputs against the explicit type argument', () => {
    expect(
      typeDiagnostics(`
import { defineConfig, type UserConfig, type ViteUserConfigFnObject } from 'vite-plus';
const config = { server: { port: 3000 } };
defineConfig<UserConfig>(config);
defineConfig<Promise<UserConfig>>(Promise.resolve(config));
defineConfig<ViteUserConfigFnObject>(() => config);
// @ts-expect-error An explicit object type cannot accept a callback.
defineConfig<UserConfig>(async () => config);
// @ts-expect-error An explicit object type cannot accept a promise.
defineConfig<UserConfig>(Promise.resolve(config));
// @ts-expect-error A synchronous callback cannot be async.
defineConfig<ViteUserConfigFnObject>(async () => config);
// @ts-expect-error An explicit type argument still restricts the config.
defineConfig<{ appType: 'spa' }>({ appType: 'mpa' });
// @ts-expect-error A required option in an explicit type cannot be omitted.
defineConfig<{ server: { port: number } }>({ server: {} });
`),
    ).toEqual([]);
  });

  it('preserves promise and union types through generic defineConfig calls', () => {
    expect(
      typeDiagnostics(`
import { defineConfig, type UserConfig, type ViteUserConfigExport } from 'vite-plus';
const promised: Promise<UserConfig> = defineConfig(Promise.resolve({ appType: 'spa' }));
declare const input: UserConfig | Promise<UserConfig>;
const config: UserConfig | Promise<UserConfig> = defineConfig(input);
function wrap<T extends ViteUserConfigExport>(value: T) {
  return defineConfig(value);
}
const object: UserConfig = wrap({ appType: 'spa' });
const promise: Promise<UserConfig> = wrap(promised);
`),
    ).toEqual([]);
  });

  it('infers the result of passing defineConfig directly to map', () => {
    expect(
      typeDiagnostics(`
import { defineConfig, type UserConfig, type ViteUserConfigFnObject, type ViteUserConfigFnPromise } from 'vite-plus';
const config = { server: { port: 3000 } };
const objects = [config].map(defineConfig);
objects[0].lint?.rules;
const promises: Promise<UserConfig>[] = [Promise.resolve(config)].map(defineConfig);
const sync: ViteUserConfigFnObject[] = [() => config].map(defineConfig);
const asyncConfigs: ViteUserConfigFnPromise[] = [async () => config].map(defineConfig);
// @ts-expect-error Each item must be a valid config.
[{ server: { port: '3000' } }].map(defineConfig);
`),
    ).toEqual([]);
  });

  it('accepts lazyPlugins in a config with exactOptionalPropertyTypes', () => {
    expect(
      typeDiagnostics(`
import { defineConfig, lazyPlugins } from 'vite-plus';
const plugins = [{ name: 'demo' }];
declare const cached: boolean;
defineConfig({ plugins: lazyPlugins(() => plugins) });
defineConfig({ plugins: lazyPlugins(async () => plugins) });
defineConfig({ plugins: lazyPlugins(() => (cached ? plugins : Promise.resolve(plugins))) });
`),
    ).toEqual([]);
  });

  it('provides the bundled Vitest Vite peer without relying on project dependencies', () => {
    const pkg = JSON.parse(fs.readFileSync(cliPkgJsonPath, 'utf8'));
    expect(pkg.dependencies.vite).toBe('workspace:@voidzero-dev/vite-plus-core@*');
    expect(pkg.devDependencies.vite).toBeUndefined();
  });

  it('keeps the reviewed Vitest v5 export surface', () => {
    expect(
      Object.keys(readExports())
        .filter((key) => key === './test' || key.startsWith('./test/'))
        .toSorted(),
    ).toMatchSnapshot();
  });

  it('resolves every runtime test export under Node ESM conditions', () => {
    for (const [key, value] of Object.entries(readExports())) {
      if (
        !(key === './test' || key.startsWith('./test/')) ||
        !isObjectValue(value) ||
        (!value.default && !value.import)
      ) {
        continue;
      }
      const resolved = import.meta.resolve(`vite-plus${key.slice(1)}`);
      expect(fs.existsSync(url.fileURLToPath(resolved)), key).toBe(true);
    }
  });

  it.each(['/', '\\'])('compiles all typed test exports with %s path separators', (separator) => {
    const entries = Object.entries(readExports()).filter(
      ([key, entry]) =>
        (key === './test' || key.startsWith('./test/')) &&
        isObjectValue(entry) &&
        (entry.types || (isObjectValue(entry.import) && entry.import.types)),
    );
    const source =
      entries
        .map(([key], index) => `import type * as E${index} from 'vite-plus${key.slice(1)}';`)
        .join('\n') +
      `
import { expect } from 'vite-plus/test';
declare module 'vite-plus/test' {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> {
    toMatchReceived(expected: T): R;
  }
}
const synchronous: void = expect(42).toMatchReceived(42);
const asynchronous: Promise<void> = expect(Promise.resolve(42)).resolves.toMatchReceived(42);
// @ts-expect-error The received type is number, not string.
expect(42).toMatchReceived('42');
// @ts-expect-error An asynchronous matcher does not return void.
const invalidReturn: void = expect(Promise.resolve(42)).resolves.toMatchReceived(42);
`;
    expect(typeDiagnostics(source, separator)).toEqual([]);
  });

  it('loads browser matchers without another browser entry masking missing declarations', () => {
    expect(
      typeDiagnostics(`
import 'vite-plus/test/matchers';
import { expect } from 'vite-plus/test';
expect(document.body).toBeInTheDocument();
expect(document.body).toHaveFocus();
expect(document.body).toHaveAttribute('id', 'app');
// @ts-expect-error Attribute names must be strings.
expect(document.body).toHaveAttribute(123);
`),
    ).toEqual([]);
  });

  it.each([
    'browser',
    'context',
    'browser/context',
    'plugins/browser-context',
    'browser-playwright/context',
    'browser-preview/context',
    'browser/providers/playwright/context',
    'browser/providers/preview/context',
  ])('preserves provider augmentations and role types through %s independently', (name) => {
    // Do not import the other aliases here: their augmentations can hide a
    // broken declaration. Provider options and roles must retain their types.
    expect(
      typeDiagnostics(`
import 'vite-plus/test/browser-playwright';
import { page, type UserEventClickOptions } from 'vite-plus/test/${name}';
declare const click: UserEventClickOptions;
const force: boolean | undefined = click.force;
await page.getByRole('button').screenshot({ caret: 'hide' });
// @ts-expect-error Roles accept strings, not numbers.
page.getByRole(123);
// @ts-expect-error Playwright's force option must remain a boolean.
const invalidClick: UserEventClickOptions = { force: 'yes' };
`),
    ).toEqual([]);
  });

  it('resolves every relative import in generated test declarations', () => {
    const directory = path.join(cliPkgDir, 'dist/test');
    const files = fs
      .readdirSync(directory, { recursive: true, encoding: 'utf8' })
      .filter((name) => /\.d\.(?:ts|mts|cts)$/.test(name))
      .map((name) => path.join(directory, name));
    expect(files.length).toBeGreaterThan(0);
    withTypeProject(files, ({ program, checker }) => {
      for (const file of files) {
        const source = program.getSourceFile(file);
        expect(source, file).toBeDefined();
        for (const specifier of source!.imports) {
          if (!isStringLiteral(specifier) || !specifier.text.startsWith('.')) {
            continue;
          }
          expect(
            checker.getSymbolAtLocation(specifier)?.declarations?.length,
            `${path.relative(directory, file)}: ${specifier.text}`,
          ).toBeGreaterThan(0);
        }
      }
    });
  });

  it.each(['coverage', 'reporters', 'environments', 'snapshot'])(
    'does not publish the removed %s alias',
    (name) => {
      expect(readExports()).not.toHaveProperty(`./test/${name}`);
      expect(() => requireFromHere.resolve(`vite-plus/test/${name}`)).toThrow(
        expect.objectContaining({ code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }),
      );
      for (const extension of ['js', 'd.ts']) {
        expect(fs.existsSync(path.join(cliPkgDir, 'dist/test', `${name}.${extension}`))).toBe(
          false,
        );
      }
    },
  );

  it('keeps the standalone mocker migration target', () => {
    const source = fs.readFileSync(path.join(cliPkgDir, 'dist/test/mocker.js'), 'utf8');
    expect(source).toBe("export * from '@vitest/mocker';\n");
  });

  it('every dual-condition entry emits `require` before `default`', () => {
    const exports = readExports();

    const offenders: Array<{ path: string; order: Array<string> }> = [];

    function walk(subpath: string, value: JsonValue | undefined) {
      if (!isObjectValue(value)) {
        return;
      }
      const keys = Object.keys(value);
      const requireIdx = keys.indexOf('require');
      const defaultIdx = keys.indexOf('default');
      if (requireIdx !== -1 && defaultIdx !== -1 && requireIdx > defaultIdx) {
        offenders.push({ path: subpath, order: keys });
      }
      for (const [k, v] of Object.entries(value)) {
        walk(`${subpath} > ${k}`, v);
      }
    }

    for (const [subpath, value] of Object.entries(exports)) {
      walk(subpath, value);
    }

    expect(offenders, 'entries with require ordered after default').toEqual([]);
  });

  it.each([
    'browser/context',
    'context',
    'plugins/browser-context',
    'browser-preview/context',
    'browser-playwright/context',
  ])('routes the %s runtime alias to the v5 browser virtual module', (name) => {
    expect(fs.readFileSync(path.join(cliPkgDir, 'dist/test', `${name}.js`), 'utf8')).toBe(
      "export * from 'vitest/browser';\n",
    );
  });

  it('retains the upstream optional WebDriverIO peer without public shims', () => {
    const pkg = JSON.parse(fs.readFileSync(cliPkgJsonPath, 'utf8'));
    expect(pkg.peerDependencies['@vitest/browser-webdriverio']).toBe(
      requireFromHere('vitest/package.json').peerDependencies['@vitest/browser-webdriverio'],
    );
    expect(pkg.peerDependenciesMeta['@vitest/browser-webdriverio']).toEqual({ optional: true });
    expect(Object.keys(pkg.exports).filter((name) => name.includes('webdriverio'))).toEqual([]);
  });

  it('`require.resolve("vite-plus/test/config")` resolves to the .cjs shim', () => {
    const resolved = requireFromHere.resolve('vite-plus/test/config');
    expect(resolved.endsWith('.cjs'), `resolved to ${resolved}`).toBe(true);
  });

  it('ESM `import.meta.resolve("vite-plus/test/config")` resolves to the .js shim', () => {
    // import.meta.resolve is sync in modern Node (>= 20.6) and respects the
    // `default` (ESM) condition for ESM consumers.
    const resolved = import.meta.resolve('vite-plus/test/config');
    expect(resolved.endsWith('.js'), `resolved to ${resolved}`).toBe(true);
  });

  it('CJS shim at ./test/config delegates to vitest/config via require()', () => {
    expect(requireFromHere('vite-plus/test/config')).toBe(requireFromHere('vitest/config'));
  });

  it('serves vite-plus/pack to CommonJS configs too', () => {
    // By default, Vite loads a CommonJS `vite.config.ts`, and the tsdown config it imports, through `require()`.
    expect(requireFromHere('vite-plus/pack').defineConfig).toBeTypeOf('function');
  });

  it('serves vite-plus/fmt to CommonJS scripts too', () => {
    // `vp migrate` rewrites `oxfmt` imports in sources that compile to CommonJS.
    expect(requireFromHere('vite-plus/fmt').format).toBe(requireFromHere('oxfmt').format);
  });

  it('browser-playwright declaration uses NodeNext-compatible relative specifiers', () => {
    // Matches quoted relative module specifiers such as './node' and '../browser.js'.
    const relativeModuleSpecifier = /(['"])(\.\.?\/[^'"]+)\1/g;
    const entry = readExports()['./test/browser-playwright'];
    assert(isObjectValue(entry));
    const { types } = entry;
    assert(typeof types === 'string');
    const source = fs.readFileSync(path.resolve(cliPkgDir, types), 'utf8');
    const relativeSpecifiers = Array.from(
      source.matchAll(relativeModuleSpecifier),
      (match) => match[2],
    );
    expect(
      relativeSpecifiers.length,
      'declaration should contain relative specifiers',
    ).toBeGreaterThan(0);
    expect(
      relativeSpecifiers.filter((specifier) => !specifier.endsWith('.js')),
      'declaration contains NodeNext-incompatible relative specifiers',
    ).toEqual([]);
  });
});

// Migrated plugins depend on these entry points resolving the upstream APIs.
describe('Oxlint JS-plugin authoring entrypoints', () => {
  it('re-exports the full @oxlint/plugins value surface', async () => {
    const [lintPlugins, oxlintPlugins] = await Promise.all([
      import('vite-plus/lint/plugins'),
      import('@oxlint/plugins'),
    ]);
    const expected = namedValueExports(Object.keys(oxlintPlugins));
    expect(expected.length, 'sanity: @oxlint/plugins should expose value exports').toBeGreaterThan(
      0,
    );
    const missing = missingExports(expected, Object.entries(lintPlugins));
    expect(missing, '@oxlint/plugins value exports missing from vite-plus/lint/plugins').toEqual(
      [],
    );
  });

  it('serves the authoring API to CommonJS too', () => {
    // A `.cts` plugin, or a `.ts` one compiled with `module: commonjs`, emits
    // its import as `require()`. `@oxlint/plugins` ships CJS, so the shim does
    // too. `plugins-dev` instead exposes its ESM entry to both module systems.
    const plugins = requireFromHere('vite-plus/lint/plugins');
    expect(plugins.defineRule).toBeTypeOf('function');
    expect(plugins.definePlugin).toBeTypeOf('function');
  });

  it('exposes RuleTester from vite-plus/lint/plugins-dev', async () => {
    const ruleTester = await import('vite-plus/lint/plugins-dev');
    expect(ruleTester.RuleTester).toBeTypeOf('function');
  });

  it('serves the same RuleTester to CommonJS', async () => {
    // Static imports in .cts files compile to require() after migration.
    const ruleTester = requireFromHere('vite-plus/lint/plugins-dev');
    const upstream = requireFromHere('oxlint/plugins-dev');
    const esm = await import('vite-plus/lint/plugins-dev');
    expect(ruleTester.RuleTester).toBeTypeOf('function');
    expect(ruleTester.RuleTester).toBe(upstream.RuleTester);
    expect(ruleTester.RuleTester).toBe(esm.RuleTester);
  });
});

/**
 * Migration rewrites the `vitest/config` specifier to bare `vite-plus` (see the
 * Rust `import_rewriter.rs` rule and the `prefer-vite-plus-imports` oxlint rule
 * in `oxlint-plugin.ts`). After that rewrite a user's
 * `import { x } from 'vitest/config'` (and the `require(...)` form) becomes
 * `from 'vite-plus'`, so the `vite-plus` root MUST stay a superset of
 * `vitest/config`'s runtime exports. The named re-export lists in `index.ts`
 * (ESM) and `index.cts` (CJS) are SEPARATE manual lists, and both deliberately
 * omit `defineConfig` (local `./define-config.ts` wrapper) and `mergeConfig`
 * (`@voidzero-dev/vite-plus-core`), which are supplied by other paths. These
 * guards assert the *aggregate* surface stays complete on BOTH module systems so
 * a future vitest bump that adds a config export can't silently leave migrated
 * imports `undefined` — and can't be fixed in one entry while the other regresses.
 *
 * Note: these cover the runtime (value) surface only. `vitest/config`'s
 * type-only exports flow through a separate `export type { … }` list in
 * `index.ts`; removal-drift there is already caught by the repo typecheck (a
 * re-export of a deleted type fails to compile).
 */
describe('vite-plus root re-exports the full vitest/config surface', () => {
  it('exposes every vitest/config value export on the ESM vite-plus root', async () => {
    const [vitePlus, vitestConfig] = await Promise.all([
      import('vite-plus'),
      import('vitest/config'),
    ]);
    const expected = namedValueExports(Object.keys(vitestConfig));
    expect(expected.length, 'sanity: vitest/config should expose value exports').toBeGreaterThan(0);
    const missing = missingExports(expected, Object.entries(vitePlus));
    expect(missing, 'vitest/config value exports missing from the ESM vite-plus root').toEqual([]);
  });

  it('exposes every vitest/config value export on the CJS vite-plus root', () => {
    // `require('vitest/config')` -> `require('vite-plus')` resolves the package
    // root's `require` condition (the index.cts build), a separate manual list.
    const vitePlus = requireFromHere('vite-plus');
    const vitestConfig = requireFromHere('vitest/config');
    const expected = namedValueExports(Object.keys(vitestConfig));
    expect(expected.length, 'sanity: vitest/config should expose value exports').toBeGreaterThan(0);
    const missing = missingExports(expected, Object.entries(vitePlus));
    expect(missing, 'vitest/config value exports missing from the CJS vite-plus root').toEqual([]);
  });
});

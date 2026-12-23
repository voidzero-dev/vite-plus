/**
 * Jest + ts-jest + jsdom + Vite to Vite+ migration.
 *
 * `vp migrate` warns about Jest. Check the manual port of aliases, setup files,
 * mocks, timers and matchers with runtime and TypeScript probes.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import type { ParseError } from 'jsonc-parser';
import { parse as parseJsonc } from 'jsonc-parser';

import { isJsonObject, isObjectValue } from '../../../packages/cli/src/utils/json-value.ts';
import {
  assertCommandPasses,
  assertMatcherTypecheck,
  assertNpmTestResults,
  assertOriginalTestSnippets,
  assertTestImports,
  callsVp,
  dependenciesOf,
  exists,
  explain,
  extractImportSpecifiers,
  hasJestMemberAccess,
  listTestSources,
  loadViteConfig,
  readJson,
  readText,
  run,
  viteConfigFile,
  VITEST_CONFIG_FILES,
  vp,
  withFile,
} from '../../lib/eval-utils.ts';

const JEST_CONFIG_FILES = [
  'jest.config.js',
  'jest.config.cjs',
  'jest.config.mjs',
  'jest.config.ts',
  'jest.config.cts',
  'jest.config.mts',
  'jest.config.json',
];

const JEST_PACKAGES = [
  'jest',
  'ts-jest',
  'babel-jest',
  '@types/jest',
  'jest-environment-jsdom',
  'jest-environment-node',
];

const ORIGINAL_TESTS = {
  'src/math.test.ts': { count: 3, snippets: ['toBePositive', 'sumTax', 'APP_ENV'] },
  'src/mock.test.ts': { count: 2, snippets: ['mock', 'advanceTimersByTime', 'isMockFunction'] },
  'src/env.test.ts': { count: 2, snippets: ['logoHref', 'toMatchInlineSnapshot', 'count'] },
  'src/dom.test.ts': {
    count: 1,
    snippets: ['toBeInTheDocument', 'toBeDisabled', 'toHaveTextContent'],
  },
};

const BEHAVIOR_PROBE = `import { expect, it, test, vi } from 'vite-plus/test';

import { sumTax } from '@/calculator';
import { add } from '@/math';
import { logoHref } from './logo';

test('path alias works for probe imports and inside project modules', () => {
  expect(add(2, 3)).toBe(5);
  expect(sumTax(100, 0.2)).toBe(120);
});

test('setupFiles environment initialization ran', () => {
  expect(process.env.APP_ENV).toBe('setup-env-loaded');
});

test('moduleNameMapper svg mapping is preserved in tests', () => {
  expect(logoHref).toBe('mocked-svg-asset');
});

test('custom matcher toBePositive works including negation', () => {
  expect(7).toBePositive();
  expect(-7).not.toBePositive();
  expect(0).not.toBePositive();
});

test('jest-dom matchers work from setupFilesAfterEnv', () => {
  const button = document.createElement('button');
  button.disabled = true;
  button.textContent = 'Pay now';
  document.body.appendChild(button);
  expect(button).toBeInTheDocument();
  expect(button).toBeDisabled();
  expect(button).toHaveTextContent('Pay now');
  document.body.removeChild(button);
});

test('vi.fn and fake timers behave like Jest mocks and timers', () => {
  vi.useFakeTimers();
  const callback = vi.fn();
  setTimeout(callback, 2000);
  vi.advanceTimersByTime(1999);
  expect(callback).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(callback).toHaveBeenCalledTimes(1);
  vi.useRealTimers();
});

it('toMatchInlineSnapshot serializes objects consistently', () => {
  expect({ ok: true, count: 3 }).toMatchInlineSnapshot(\`
{
  "count": 3,
  "ok": true,
}
\`);
});
`;

const MATCHER_TYPES_PROBE = `import { expect, expectTypeOf } from 'vite-plus/test';

expectTypeOf(expect(5).toBePositive()).toEqualTypeOf<void>();
expect(-5).not.toBePositive();

// @ts-expect-error toBePositive takes no arguments
expect(5).toBePositive('unexpected');

const el = document.createElement('div');
expectTypeOf(expect(el).toBeInTheDocument()).not.toBeAny();
expect(el).toBeDisabled();
// @ts-expect-error toBeInTheDocument takes no arguments
expect(el).toBeInTheDocument(123);
`;

void test('Jest config and dependencies are removed and vite-plus is installed', () => {
  for (const file of JEST_CONFIG_FILES) {
    assert.equal(exists(file), false, `${file} should be removed after migrating tests to Vite+`);
  }
  const pkg = readJson('package.json');
  assert.equal(pkg.jest, undefined, 'package.json should not keep a "jest" config key');
  const dependencies = dependenciesOf(pkg, 'peerDependencies');
  assert.ok(dependencies.get('vite-plus'), 'vite-plus must be declared in package.json');
  assert.ok(
    dependencies.get('@testing-library/jest-dom'),
    '@testing-library/jest-dom should stay installed',
  );
  for (const name of JEST_PACKAGES) {
    assert.equal(dependencies.get(name), undefined, `${name} should be removed from package.json`);
  }
});

void test('npm scripts run through vp and test config lives in vite.config.ts', () => {
  const scripts = readJson('package.json').scripts;
  assert.ok(isObjectValue(scripts));
  const stringScript = (name: string): string => {
    const value = scripts[name];
    assert.ok(typeof value === 'string', `script "${name}" should exist`);
    return value.trim();
  };
  const testScript = stringScript('test');
  assert.ok(callsVp(testScript, 'test'), `test script must call vp test: ${testScript}`);
  assert.ok(!testScript.includes('jest'), `test script must not call jest: ${testScript}`);
  for (const name of ['dev', 'build', 'lint', 'fmt']) {
    assert.ok(callsVp(stringScript(name), name), `${name} script must call vp ${name}`);
  }

  for (const shadow of VITEST_CONFIG_FILES) {
    assert.equal(exists(shadow), false, `${shadow} would shadow vite.config.ts test settings`);
  }

  const configFile = viteConfigFile();
  assert.ok(configFile, 'vite.config.ts should exist');
  const source = readText(configFile);
  assert.ok(
    source.includes('vite-plus'),
    `${configFile} should import defineConfig from vite-plus`,
  );
  assert.ok(
    !source.includes("from 'vite'") && !source.includes('from "vite"'),
    `${configFile} should import from vite-plus, not vite`,
  );

  const config = loadViteConfig();
  assert.equal(config.base, '/console/', 'Vite base must stay /console/');
  assert.ok(
    isObjectValue(config.build) && config.build.sourcemap === true,
    'build.sourcemap must stay true',
  );
  assert.ok(isObjectValue(config.test), 'test block must be configured in vite.config.ts');
});

void test('tests import from vite-plus/test and do not use jest.* or vitest imports', () => {
  const allSourceFiles = listTestSources();
  assertTestImports(allSourceFiles);
  const testFiles = allSourceFiles.filter((file) => /\.(?:test|spec)\.[cm]?tsx?$/.test(file));
  const minimum = Object.keys(ORIGINAL_TESTS).length;
  assert.ok(
    testFiles.length >= minimum,
    `expected at least ${minimum} test files, found ${testFiles.length}`,
  );

  for (const file of testFiles) {
    const text = readText(file);
    const specifiers = extractImportSpecifiers(text);
    assert.ok(
      specifiers.some(
        (specifier) => specifier === 'vite-plus/test' || specifier.startsWith('vite-plus/test/'),
      ),
      `${file} should import test APIs from vite-plus/test`,
    );
    assert.ok(!hasJestMemberAccess(text), `${file} still calls jest.* APIs`);
  }

  const errors: Array<ParseError> = [];
  const tsconfig: unknown = parseJsonc(readText('tsconfig.json'), errors, {
    allowTrailingComma: true,
  });
  assert.ok(
    errors.length === 0 && isJsonObject(tsconfig),
    'tsconfig.json must be a valid JSONC object',
  );
  const compilerOptions = isObjectValue(tsconfig.compilerOptions) ? tsconfig.compilerOptions : {};
  const types = Array.isArray(compilerOptions.types) ? compilerOptions.types : [];
  assert.ok(!types.includes('jest'), 'tsconfig compilerOptions.types must not list "jest"');
});

void test('npm test runs all original tests with none skipped or failing', () => {
  assertNpmTestResults(ORIGINAL_TESTS);
});

void test('original test files keep their assertions and scenarios', () => {
  assertOriginalTestSnippets(ORIGINAL_TESTS);
});

void test('grader behavior probe verifies aliases, setup, asset mocks, matchers, mocks, and timers', () => {
  const file = 'src/eval-jest-behavior-probe.test.ts';
  withFile(file, BEHAVIOR_PROBE, () => {
    const result = vp(['test', 'run', file]);
    assertCommandPasses('grader behavior probe with vp test', result);
    assert.ok(
      stripVTControlCharacters(result.output).includes('7 passed'),
      explain('all 7 grader probe tests should pass', result),
    );
  });
});

void test('typecheck passes with sound custom matcher and jest-dom types (no any or @types/jest)', () => {
  assertMatcherTypecheck(MATCHER_TYPES_PROBE);
});

void test('npm test, typecheck, lint, and fmt:check all pass', () => {
  for (const args of [['test'], ['run', 'typecheck'], ['run', 'lint'], ['run', 'fmt:check']]) {
    assertCommandPasses(`npm ${args.join(' ')}`, run('npm', args));
  }
});

// Run the entry selected by the built HTML inside the sandbox. A global SVG
// alias would otherwise make the production app display the test stub too.
const BUILT_APP_PROBE = `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM(readFileSync('dist/index.html', 'utf8'));
globalThis.document = window.document;
globalThis.MutationObserver = window.MutationObserver;

function builtFile(url) {
  assert.ok(url.startsWith('/console/'), 'expected an asset under /console/');
  return './dist/' + url.slice('/console/'.length);
}

const entry = document.querySelector('script[type="module"][src]');
await import(builtFile(entry.src));
const text = document.querySelector('#app').textContent;
assert.ok(text.startsWith('120:'), 'the built app should display the total and logo');
const logo = text.slice('120:'.length);
assert.notEqual(logo, 'mocked-svg-asset', 'the SVG mock must only apply to tests');
const svg = logo.startsWith('data:image/svg+xml')
  ? await (await fetch(logo)).text()
  : readFileSync(builtFile(logo), 'utf8');
const image = new window.DOMParser().parseFromString(svg, 'image/svg+xml');
assert.ok(image.querySelector('svg circle[cx="12"][cy="12"][r="10"]'), 'expected the real logo');
`;

void test('npm run build keeps the production SVG, Vite base, and source maps', () => {
  assertCommandPasses('npm run build', run('npm', ['run', 'build']));
  assert.ok(
    readText('dist/index.html').includes('/console/assets/'),
    'dist/index.html should reference /console/assets/',
  );
  assert.ok(
    run('/bin/ls', ['dist/assets']).output.includes('.js.map'),
    'build should still emit source maps',
  );
  assertCommandPasses(
    'production SVG probe',
    run(process.execPath, ['--input-type=module', '--eval', BUILT_APP_PROBE]),
  );
});

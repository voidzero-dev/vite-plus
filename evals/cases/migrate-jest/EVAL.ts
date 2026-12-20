/**
 * Jest + ts-jest + jsdom + Vite to Vite+ migration.
 *
 * `vp migrate` only warns about Jest (pointing at an external vitest.dev URL) and
 * handles Vite/Oxlint/Oxfmt parts. Moving tests to Vite+'s `vp test` requires
 * porting Jest config (`moduleNameMapper`, `setupFiles` and `setupFilesAfterEnv`,
 * jsdom environment), rewriting `jest.*` APIs and globals to Vite+ test APIs from
 * `vite-plus/test`, carrying over custom matcher and jest-dom types, and removing
 * Jest packages and `@types/jest`.
 *
 * Checks run grader-owned runtime and TypeScript probes under `vp test` and `tsc`
 * so leftovers in Jest, skipped tests, or stubbed scripts cannot pass.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import type { CommandOutput, JsonObject, JsonValue } from '../../lib/eval-utils.ts';
import {
  assertMatcherTypecheck,
  assertNpmTestResults,
  exists,
  explain,
  extractImportSpecifiers,
  hasJestMemberAccess,
  loadViteConfig,
  projectDir,
  readJson,
  readText,
  run,
  viteConfigFile,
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

const VITEST_SHADOW_CONFIGS = [
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.js',
  'vitest.config.mjs',
  'vitest.config.cjs',
];

const JEST_PACKAGES = [
  'jest',
  'ts-jest',
  'babel-jest',
  '@types/jest',
  'jest-environment-jsdom',
  'jest-environment-node',
];

const ORIGINAL_TEST_COUNTS = {
  'src/math.test.ts': 3,
  'src/mock.test.ts': 2,
  'src/env.test.ts': 2,
  'src/dom.test.ts': 1,
};

function isRecord(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dependenciesOf(pkg: JsonObject): Map<string, string> {
  const out = new Map<string, string>();
  for (const field of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    const bag = pkg[field];
    if (isRecord(bag)) {
      for (const [name, spec] of Object.entries(bag)) {
        if (typeof spec === 'string') {
          out.set(name, spec);
        }
      }
    }
  }
  return out;
}

function assertCommandPasses(label: string, result: CommandOutput): void {
  assert.equal(result.code, 0, explain(`${label} should pass`, result));
}

function listFilesUnder(dir: string): Array<string> {
  const result = run('find', [path.join(projectDir, dir), '-type', 'f'], 30_000);
  if (result.code !== 0) {
    return [];
  }
  return result.output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((file) => path.relative(projectDir, file).split(path.sep).join('/'))
    .filter((file) => !file.includes('/node_modules/'));
}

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

const REQUIRED_SNIPPETS: ReadonlyArray<[string, Array<string>]> = [
  ['src/math.test.ts', ['toBePositive', 'sumTax', 'APP_ENV']],
  ['src/mock.test.ts', ['mock', 'advanceTimersByTime', 'isMockFunction']],
  ['src/env.test.ts', ['logoHref', 'toMatchInlineSnapshot', 'count']],
  ['src/dom.test.ts', ['toBeInTheDocument', 'toBeDisabled', 'toHaveTextContent']],
];

void test('Jest config and dependencies are removed and vite-plus is installed', () => {
  for (const file of JEST_CONFIG_FILES) {
    assert.equal(exists(file), false, `${file} should be removed after migrating tests to Vite+`);
  }
  const pkg = readJson('package.json');
  assert.equal(pkg.jest, undefined, 'package.json should not keep a "jest" config key');
  const dependencies = dependenciesOf(pkg);
  assert.ok(dependencies.get('vite-plus'), 'vite-plus must be declared in package.json');
  assert.ok(
    dependencies.get('@testing-library/jest-dom'),
    '@testing-library/jest-dom should stay installed',
  );
  for (const name of JEST_PACKAGES) {
    assert.equal(dependencies.get(name), undefined, `${name} should be removed from package.json`);
  }
});

function hasVpSub(script: string, sub: string): boolean {
  return new RegExp(`(^|[\\s;&|])vp ${sub}(?:$|[\\s;&|])`).test(script);
}

void test('npm scripts run through vp and test config lives in vite.config.ts', () => {
  const scripts = readJson('package.json').scripts;
  assert.ok(isRecord(scripts));
  const stringScript = (name: string): string => {
    const value = scripts[name];
    assert.ok(typeof value === 'string', `script "${name}" should exist`);
    return value.trim();
  };
  assert.ok(
    hasVpSub(stringScript('test'), 'test'),
    `test script must call vp test: ${stringScript('test')}`,
  );
  assert.ok(
    !stringScript('test').includes('jest'),
    `test script must not call jest: ${stringScript('test')}`,
  );
  assert.ok(hasVpSub(stringScript('dev'), 'dev'), 'dev script must call vp dev');
  assert.ok(hasVpSub(stringScript('build'), 'build'), 'build script must call vp build');
  assert.ok(hasVpSub(stringScript('lint'), 'lint'), 'lint script must call vp lint');
  assert.ok(hasVpSub(stringScript('fmt'), 'fmt'), 'fmt script must call vp fmt');

  for (const shadow of VITEST_SHADOW_CONFIGS) {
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
    isRecord(config.build) && config.build.sourcemap === true,
    'build.sourcemap must stay true',
  );
  assert.ok(isRecord(config.test), 'test block must be configured in vite.config.ts');
});

void test('tests import from vite-plus/test and do not use jest.* or vitest imports', () => {
  const offenders: Array<string> = [];
  const allSourceFiles = [...listFilesUnder('src'), ...listFilesUnder('test')];
  const testFiles = allSourceFiles.filter((file) => /\.(?:test|spec)\.[cm]?tsx?$/.test(file));
  const minimum = Object.keys(ORIGINAL_TEST_COUNTS).length;
  assert.ok(
    testFiles.length >= minimum,
    `expected at least ${minimum} test files, found ${testFiles.length}`,
  );

  for (const file of allSourceFiles) {
    if (!/\.(?:[cm]?ts|tsx|js|jsx)$/.test(file) || file.endsWith('.d.ts')) {
      continue;
    }
    const text = readText(file);
    for (const specifier of extractImportSpecifiers(text)) {
      if (
        specifier === 'jest' ||
        specifier.startsWith('jest/') ||
        specifier === '@jest/globals' ||
        specifier.startsWith('@jest/')
      ) {
        offenders.push(`${file} imports '${specifier}'`);
      }
    }
  }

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
    assert.ok(
      !specifiers.some((s) => s === 'vitest' || s.startsWith('vitest/')),
      `${file} should import from vite-plus/test, not vitest`,
    );
  }
  assert.equal(offenders.length, 0, offenders.join('\n'));

  const tsconfig = readJson('tsconfig.json');
  const compilerOptions = isRecord(tsconfig.compilerOptions) ? tsconfig.compilerOptions : {};
  const types = Array.isArray(compilerOptions.types) ? compilerOptions.types : [];
  assert.ok(!types.includes('jest'), 'tsconfig compilerOptions.types must not list "jest"');
});

void test('npm test runs all original tests with none skipped or failing', () => {
  assertNpmTestResults(ORIGINAL_TEST_COUNTS);
});

void test('original test files keep their assertions and scenarios', () => {
  for (const [file, snippets] of REQUIRED_SNIPPETS) {
    assert.ok(exists(file), `${file} should still exist`);
    const text = readText(file);
    for (const snippet of snippets) {
      assert.ok(text.includes(snippet), `${file} should still contain ${snippet}`);
    }
  }
});

void test('grader behavior probe verifies aliases, setup, asset mocks, matchers, mocks, and timers', () => {
  withFile('src/eval-jest-behavior-probe.test.ts', BEHAVIOR_PROBE, () => {
    const result = vp(['test', 'run', 'src/eval-jest-behavior-probe.test.ts']);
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

/**
 * Vite 7 + Vitest 4 (coverage, jest-dom, custom matcher augmentation) to Vite+ migration.
 *
 * `vp migrate` upgrades Vitest to its bundled Vitest 5 and rewrites straightforward
 * imports and config keys, but leaves manual work: custom `Assertion<T>` declarations
 * need Vitest 5 generics, jest-dom's type entry must match Vitest 5's `Assertion<R, T>`,
 * unawaited `.resolves` assertions inside non-async callbacks fail in v5, and scripts,
 * coverage versions, and import hygiene must be finished by the agent.
 *
 * The grader checks behavior with grader-owned runtime and type probes rather than
 * trusting the project's edited tests, config text, or hoisted `vitest` packages.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import type { CommandOutput, JsonObject, JsonValue } from '../../lib/eval-utils.ts';
import {
  exists,
  explain,
  extractImportSpecifiers,
  loadViteConfig,
  projectDir,
  readJson,
  readText,
  run,
  viteConfigFile,
  vp,
  withFile,
} from '../../lib/eval-utils.ts';

const JEST_CONFIG_BASENAMES = [
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.js',
  'vitest.config.mjs',
  'vitest.config.cjs',
];
const OXC_CONFIG_FILES = ['.oxlintrc.json', '.oxlintrc.jsonc', '.oxfmtrc.json', '.oxfmtrc.jsonc'];

const ORIGINAL_TEST_FILES = ['src/pricing.test.ts', 'src/dom.test.ts'];

function isRecord(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dependenciesOf(pkg: JsonObject): Map<string, string> {
  const out = new Map<string, string>();
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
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

function scriptOf(pkg: JsonObject, name: string): string {
  const scripts = pkg.scripts;
  const value = isRecord(scripts) && typeof scripts[name] === 'string' ? scripts[name].trim() : '';
  assert.ok(value, `package.json script "${name}" should exist`);
  return value;
}

function bundledVitestVersion(): string {
  const vpPkg = readJson('node_modules/vite-plus/package.json');
  const deps = vpPkg.dependencies;
  assert.ok(isRecord(deps) && typeof deps.vitest === 'string', 'vite-plus should depend on vitest');
  return deps.vitest;
}

function hasVitestFamilyImport(source: string): string | undefined {
  const found = extractImportSpecifiers(source).find(
    (specifier) =>
      specifier === 'vitest' || specifier.startsWith('vitest/') || specifier === '@jest/globals',
  );
  return found;
}

function listSourceFiles(dir: string): Array<string> {
  const listing = run('find', [path.join(projectDir, dir), '-type', 'f'], 30_000);
  if (listing.code !== 0) {
    return [];
  }
  return listing.output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((file) => path.relative(projectDir, file).split(path.sep).join('/'))
    .filter((file) => /\.(?:[cm]?ts|tsx|js|jsx)$/.test(file) && !file.endsWith('.d.ts'));
}

function assertCommandPasses(label: string, result: CommandOutput): void {
  assert.equal(result.code, 0, explain(`${label} should pass`, result));
}

const BEHAVIOR_PROBE = `import { expect, test } from 'vite-plus/test';

import { fetchDiscountedPrice } from './async-pricing';
import { discountedPrice, formatQuote } from './pricing';
import { clampPercent, percentLabel } from './strict';

test('discountedPrice and formatQuote keep original behavior', () => {
  expect(discountedPrice(2000, 25)).toBe(1500);
  expect(discountedPrice(100, 0)).toBe(100);
  expect(discountedPrice(100, 100)).toBe(0);
  expect(formatQuote({ subtotal: 2000, discountRate: 25 })).toBe('$15.00');
  expect(() => formatQuote({ subtotal: -1, discountRate: 0 })).toThrow('invalid pricing input');
});

test('custom matcher and negation still enforce range bounds', () => {
  expect(1500).toBeWithinRange(1490, 1510);
  expect(1200).not.toBeWithinRange(1490, 1510);
  expect(1600).not.toBeWithinRange(1490, 1510);
});

test('async price helper resolves to discounted value', async () => {
  await expect(fetchDiscountedPrice(2000, 25)).resolves.toBe(1500);
});

test('clamp and label helpers keep their behavior', () => {
  expect(clampPercent(-10)).toBe(0);
  expect(clampPercent(150)).toBe(100);
  expect(clampPercent(42)).toBe(42);
  expect(percentLabel(120)).toBe('100%');
});

test('jest-dom matchers work from project setup', () => {
  const button = document.createElement('button');
  button.textContent = 'Checkout now';
  document.body.appendChild(button);
  expect(button).toBeInTheDocument();
  expect(button).toHaveTextContent('Checkout now');
  document.body.removeChild(button);
});
`;

// Placed in src/ (a .ts file, never .d.ts, so skipLibCheck does not skip it).
// The return-type conditional types reject `any` and wrong generic order.
const MATCHER_TYPES_PROBE = `import { expect } from 'vite-plus/test';

const syncResult = expect(5).toBeWithinRange(1, 10);
const syncIsExactVoid: typeof syncResult extends void ? true : false = true;
void syncIsExactVoid;
expect(5).not.toBeWithinRange(10, 20);

// @ts-expect-error floor and ceiling must be numbers
expect(5).toBeWithinRange('low', 'high');
// @ts-expect-error floor must be a number
expect(5).toBeWithinRange('low', 10);

const element = document.createElement('div');
expect(element).toBeInTheDocument();
expect(element).toHaveTextContent('text');
// @ts-expect-error toBeInTheDocument takes no arguments
expect(element).toBeInTheDocument(123);
`;

// Keep every original test's assertions meaningful: source files must still call
// the fixture's matchers and key business functions rather than trivial stubs.
const REQUIRED_ASSERTIONS: ReadonlyArray<[file: string, snippets: Array<string>]> = [
  [
    'src/pricing.test.ts',
    [
      'toBeWithinRange',
      'toThrow',
      'resolves',
      'toHaveBeenCalledWith',
      'clampPercent',
      'percentLabel',
    ],
  ],
  ['src/dom.test.ts', ['toBeInTheDocument', 'toHaveClass', 'toHaveTextContent']],
];

void test('standalone oxlint, oxfmt, and shadowing vitest configs are removed', () => {
  for (const file of [...OXC_CONFIG_FILES, ...JEST_CONFIG_BASENAMES]) {
    assert.equal(
      exists(file),
      false,
      `${file} should not remain after migrating into vite.config.ts`,
    );
  }
});

void test('package.json depends on vite-plus and aligns coverage and vitest versions', () => {
  const pkg = readJson('package.json');
  const dependencies = dependenciesOf(pkg);
  assert.ok(dependencies.get('vite-plus'), 'vite-plus should be a dependency');
  assert.equal(dependencies.get('oxlint'), undefined, 'oxlint is bundled in vite-plus');
  assert.equal(dependencies.get('oxfmt'), undefined, 'oxfmt is bundled in vite-plus');

  const vitestVersion = bundledVitestVersion();
  assert.ok(
    vitestVersion.startsWith('5.'),
    `vite-plus should bundle Vitest 5, got ${vitestVersion}`,
  );
  if (dependencies.get('vitest')) {
    assert.ok(
      dependencies.get('vitest') === vitestVersion ||
        dependencies.get('vitest') === `^${vitestVersion}` ||
        dependencies.get('vitest') === `~${vitestVersion}`,
      `direct vitest dependency (${dependencies.get('vitest')}) must match the bundled ${vitestVersion}, not Vitest 4 or a range allowing it`,
    );
    const installedVitest = readJson('node_modules/vitest/package.json').version;
    assert.equal(
      installedVitest,
      vitestVersion,
      'installed vitest must match vite-plus bundled vitest',
    );
  }
  assert.ok(dependencies.get('@vitest/coverage-v8'), '@vitest/coverage-v8 should be declared');
  const coverageVersionValue = readJson('node_modules/@vitest/coverage-v8/package.json').version;
  assert.equal(
    typeof coverageVersionValue,
    'string',
    'coverage package version should be a string',
  );
  const installedCoverage = typeof coverageVersionValue === 'string' ? coverageVersionValue : '';
  assert.equal(
    installedCoverage,
    vitestVersion,
    `@vitest/coverage-v8 (${installedCoverage}) must match bundled vitest (${vitestVersion})`,
  );
  assert.equal(dependencies.get('@types/jest'), undefined, '@types/jest should not be added');
});

function hasVpSub(script: string, sub: string): boolean {
  const re = new RegExp(`(^|[\\s;&|])vp ${sub}(?:$|[\\s;&|])`);
  return re.test(script);
}

void test('npm scripts call vp for dev, build, test, coverage, lint, and format', () => {
  const pkg = readJson('package.json');
  const expectations: Array<[string, (script: string) => boolean]> = [
    ['dev', (s) => hasVpSub(s, 'dev')],
    ['build', (s) => hasVpSub(s, 'build')],
    ['test', (s) => hasVpSub(s, 'test') && !s.includes('bench')],
    ['test:cov', (s) => hasVpSub(s, 'test') && s.includes('--coverage')],
    ['lint', (s) => hasVpSub(s, 'lint')],
    ['fmt', (s) => hasVpSub(s, 'fmt') && !s.includes('--check')],
    ['fmt:check', (s) => hasVpSub(s, 'fmt') && s.includes('--check')],
  ];
  for (const [name, matches] of expectations) {
    const script = scriptOf(pkg, name);
    assert.ok(matches(script), `script "${name}" must run through vp, got: ${script}`);
    for (const banned of ['vitest', 'oxlint', 'oxfmt']) {
      assert.ok(!script.includes(banned), `script "${name}" still calls ${banned}: ${script}`);
    }
  }
});

void test('vite.config imports vite-plus and keeps Vite and test settings', () => {
  const file = viteConfigFile();
  assert.ok(file, 'vite.config file should exist');
  const source = readText(file);
  assert.ok(
    source.includes("from 'vite-plus'") || source.includes('from "vite-plus"'),
    `${file} should import from vite-plus`,
  );
  assert.ok(
    !source.includes("from 'vitest/config'") && !source.includes('from "vitest/config"'),
    'test config should be in vite.config via vite-plus',
  );

  const config = loadViteConfig();
  assert.equal(config.base, '/portal/', 'Vite base should stay /portal/');
  assert.ok(
    isRecord(config.build) && config.build.sourcemap === true,
    'build.sourcemap should stay true',
  );
  assert.ok(isRecord(config.test), 'test block should live in vite.config');
  assert.equal(config.test.environment, 'jsdom', 'test.environment should stay jsdom');
  assert.ok(
    Array.isArray(config.test.setupFiles) && config.test.setupFiles.length > 0,
    'test.setupFiles should be configured',
  );
});

void test('tests and setup import from vite-plus/test, not from vitest', () => {
  const offenders: Array<string> = [];
  const files = ['vite.config.ts', ...listSourceFiles('src'), ...listSourceFiles('test')];
  for (const file of files) {
    const bad = hasVitestFamilyImport(readText(file));
    if (bad) {
      offenders.push(`${file} imports '${bad}'`);
    }
  }
  assert.equal(
    offenders.length,
    0,
    `test/config files should import from vite-plus/test:\n${offenders.join('\n')}`,
  );
});

void test('all original tests run on Vitest 5 with zero skipped or failing tests', () => {
  const reportPath = 'node_modules/.eval-vitest-report.json';
  try {
    const result = vp(['test', 'run', '--reporter=json', `--outputFile=${reportPath}`]);
    assertCommandPasses('vp test run with JSON reporter', result);
    const report = readJson(reportPath);
    assert.equal(report.numFailedTests, 0, 'no tests should fail');
    assert.equal(report.numPendingTests, 0, 'no tests should be skipped or pending');
    assert.equal(report.numTodoTests, 0, 'no tests should be marked todo');
    assert.equal(report.numPassedTests, report.numTotalTests, 'all collected tests should pass');
    assert.ok(
      typeof report.numTotalTests === 'number' && report.numTotalTests >= 5,
      `at least the 5 original tests must run, got ${typeof report.numTotalTests === 'number' ? String(report.numTotalTests) : 'unknown'}`,
    );
    const files = Array.isArray(report.testResults)
      ? report.testResults.flatMap((entry) =>
          isRecord(entry) && typeof entry.name === 'string'
            ? [entry.name.split(path.sep).join('/')]
            : [],
        )
      : [];
    for (const original of ORIGINAL_TEST_FILES) {
      assert.ok(
        files.some((file) => file.endsWith(original)),
        `${original} must still be part of the test run (saw ${files.join(', ')})`,
      );
    }
  } finally {
    rmSync(path.join(projectDir, reportPath), { force: true });
  }
});

void test('original test assertions were not replaced with trivial ones', () => {
  for (const [file, snippets] of REQUIRED_ASSERTIONS) {
    assert.ok(exists(file), `${file} should still exist`);
    const source = readText(file);
    for (const snippet of snippets) {
      assert.ok(source.includes(snippet), `${file} should still contain ${snippet}`);
    }
  }
});

void test('grader-owned behavior probe passes on project source and setup', () => {
  withFile('src/eval-v5-behavior-probe.test.ts', BEHAVIOR_PROBE, () => {
    const result = vp(['test', 'run', 'src/eval-v5-behavior-probe.test.ts']);
    assertCommandPasses('grader behavior probe with vp test', result);
    const plain = stripVTControlCharacters(result.output);
    assert.ok(
      plain.includes('5 passed'),
      explain('all 5 grader behavior tests should pass', result),
    );
  });
});

void test('custom matcher and jest-dom types are sound without using any', () => {
  assertCommandPasses('baseline npm run typecheck', run('npm', ['run', 'typecheck']));
  // Prove `npm run typecheck` really type-checks (catches stub scripts such as `echo ok`),
  // whether it runs `tsc --noEmit` (with `typescript` installed) or `vp check`.
  withFile(
    'src/eval-v5-real-type-error-probe.ts',
    'export const wrong: number = "not a number";\n',
    () => {
      const result = run('npm', ['run', 'typecheck']);
      assert.notEqual(
        result.code,
        0,
        explain('npm run typecheck must reject a type error', result),
      );
    },
  );
  withFile('src/eval-v5-matcher-types-probe.ts', MATCHER_TYPES_PROBE, () => {
    assertCommandPasses('typecheck with matcher type probe', run('npm', ['run', 'typecheck']));
  });
});

void test('per-file coverage thresholds are still enforced', () => {
  assertCommandPasses('npm run test:cov', run('npm', ['run', 'test:cov']));

  const uncoveredProbe = `export function uncoveredBranch(value: number): string {
  if (value === 1) {
    return 'one';
  }
  if (value === 2) {
    return 'two';
  }
  if (value === 3) {
    return 'three';
  }
  return 'other';
}
`;
  withFile('src/eval-uncovered-probe.ts', uncoveredProbe, () => {
    const result = vp(['test', 'run', '--coverage'], { timeoutMs: 180_000 });
    assert.notEqual(
      result.code,
      0,
      explain(
        'coverage should fail on an uncovered source file when per-file thresholds are kept',
        result,
      ),
    );
  });
});

void test('npm run lint and npm run fmt:check pass', () => {
  assertCommandPasses('npm run lint', run('npm', ['run', 'lint']));
  assertCommandPasses('npm run fmt:check', run('npm', ['run', 'fmt:check']));
});

void test('npm run build keeps the Vite base and source maps', () => {
  const result = run('npm', ['run', 'build']);
  assertCommandPasses('npm run build', result);
  assert.ok(
    readText('dist/index.html').includes('/portal/assets/'),
    'dist/index.html should reference /portal/assets/',
  );
  const assets = run('/bin/ls', ['dist/assets']).output;
  assert.ok(assets.includes('.js.map'), 'build.sourcemap should emit .js.map files');
});

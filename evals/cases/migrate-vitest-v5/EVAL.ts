/**
 * Vite 7 + Vitest 4 (coverage, jest-dom, custom matcher augmentation) to Vite+ migration.
 *
 * Check the manual steps after `vp migrate`, including matcher types, async
 * assertions, mock history and per-file coverage thresholds.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import { isObjectValue } from '../../../packages/cli/src/utils/json-value.ts';
import type { CommandOutput } from '../../lib/eval-utils.ts';
import {
  assertCommandPasses,
  assertMatcherTypecheck,
  assertNpmTestResults,
  assertOriginalTestSnippets,
  assertTestImports,
  bundledVitestVersion,
  callsVp,
  dependenciesOf,
  exists,
  explain,
  listTestSources,
  loadViteConfig,
  readJson,
  readText,
  run,
  stringEntries,
  tokenizeShell,
  viteConfigFile,
  VITEST_CONFIG_FILES,
  vp,
  withFile,
} from '../../lib/eval-utils.ts';

const OXC_CONFIG_FILES = ['.oxlintrc.json', '.oxlintrc.jsonc', '.oxfmtrc.json', '.oxfmtrc.jsonc'];

const ORIGINAL_TESTS = {
  'src/pricing.test.ts': {
    count: 4,
    snippets: [
      'toBeWithinRange',
      'toThrow',
      'resolves',
      'toHaveBeenCalledWith',
      'clampPercent',
      'percentLabel',
    ],
  },
  'src/dom.test.ts': {
    count: 1,
    snippets: ['toBeInTheDocument', 'toHaveClass', 'toHaveTextContent'],
  },
};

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
const MATCHER_TYPES_PROBE = `import { expect, expectTypeOf } from 'vite-plus/test';

expectTypeOf(expect(5).toBeWithinRange(1, 10)).toEqualTypeOf<void>();
expect(5).not.toBeWithinRange(10, 20);

// @ts-expect-error floor and ceiling must be numbers
expect(5).toBeWithinRange('low', 'high');
// @ts-expect-error floor must be a number
expect(5).toBeWithinRange('low', 10);

const element = document.createElement('div');
expectTypeOf(expect(element).toBeInTheDocument()).not.toBeAny();
expect(element).toHaveTextContent('text');
// @ts-expect-error toBeInTheDocument takes no arguments
expect(element).toBeInTheDocument(123);
`;

void test('standalone oxlint, oxfmt, and shadowing vitest configs are removed', () => {
  for (const file of [...OXC_CONFIG_FILES, ...VITEST_CONFIG_FILES]) {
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
  const directVitest = dependencies.get('vitest');
  if (directVitest) {
    assert.ok(
      [vitestVersion, `^${vitestVersion}`, `~${vitestVersion}`].includes(directVitest),
      `direct vitest dependency (${directVitest}) must match the bundled ${vitestVersion}, not Vitest 4 or a range allowing it`,
    );
    const installedVitest = readJson('node_modules/vitest/package.json').version;
    assert.equal(
      installedVitest,
      vitestVersion,
      'installed vitest must match vite-plus bundled vitest',
    );
  }
  assert.ok(dependencies.get('@vitest/coverage-v8'), '@vitest/coverage-v8 should be declared');
  const installedCoverage = readJson('node_modules/@vitest/coverage-v8/package.json').version;
  assert.ok(typeof installedCoverage === 'string', 'coverage package version should be a string');
  assert.equal(
    installedCoverage,
    vitestVersion,
    `@vitest/coverage-v8 (${installedCoverage}) must match bundled vitest (${vitestVersion})`,
  );
  assert.equal(dependencies.get('@types/jest'), undefined, '@types/jest should not be added');
});

function runsTypecheckThroughVp(script: string): boolean {
  const { firstCommand, commands } = tokenizeShell(script);
  const [program, subcommand] = firstCommand;
  // The type probe verifies that flags or config actually enable TypeScript diagnostics.
  if (program !== 'vp' || !['check', 'exec', 'lint', 'run'].includes(subcommand)) {
    return false;
  }
  // In `vp lint && tsc`, the standalone compiler can supply the probe's diagnostic.
  return commands.every(
    (words) => words[0] === 'vp' || !words.some((word) => /(?:^|\/)tsc(?:\.js)?$/.test(word)),
  );
}

void test('npm scripts call vp for dev, build, test, coverage, typecheck, lint, and format', () => {
  const scripts = stringEntries(readJson('package.json'), 'scripts');
  const expectations: Array<[string, (script: string) => boolean]> = [
    ['dev', (s) => callsVp(s, 'dev')],
    ['build', (s) => callsVp(s, 'build')],
    ['test', (s) => callsVp(s, 'test') && !s.includes('bench')],
    ['test:cov', (s) => callsVp(s, 'test') && s.includes('--coverage')],
    ['typecheck', runsTypecheckThroughVp],
    ['lint', (s) => callsVp(s, 'lint')],
    ['fmt', (s) => callsVp(s, 'fmt') && !s.includes('--check')],
    ['fmt:check', (s) => callsVp(s, 'fmt') && s.includes('--check')],
  ];
  for (const [name, matches] of expectations) {
    const script = scripts[name]?.trim();
    assert.ok(script, `package.json script "${name}" should exist`);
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
    isObjectValue(config.build) && config.build.sourcemap === true,
    'build.sourcemap should stay true',
  );
  assert.ok(isObjectValue(config.test), 'test block should live in vite.config');
  assert.equal(config.test.environment, 'jsdom', 'test.environment should stay jsdom');
  const { setupFiles } = config.test;
  assert.ok(
    (typeof setupFiles === 'string' || Array.isArray(setupFiles)) && setupFiles.length > 0,
    'test.setupFiles should be configured',
  );
});

void test('tests and setup import from vite-plus/test, not from vitest', () => {
  assertTestImports(['vite.config.ts', ...listTestSources()]);
});

void test('npm test runs all original tests with none skipped or failing', () => {
  assertNpmTestResults(ORIGINAL_TESTS);
});

void test('original test assertions were not replaced with trivial ones', () => {
  assertOriginalTestSnippets(ORIGINAL_TESTS);
});

void test('grader-owned behavior probe passes on project source and setup', () => {
  const file = 'src/eval-v5-behavior-probe.test.ts';
  withFile(file, BEHAVIOR_PROBE, () => {
    const result = vp(['test', 'run', file]);
    assertCommandPasses('grader behavior probe with vp test', result);
    const plain = stripVTControlCharacters(result.output);
    assert.ok(
      plain.includes('5 passed'),
      explain('all 5 grader behavior tests should pass', result),
    );
  });
});

void test('custom matcher and jest-dom types are sound without using any', () => {
  assertMatcherTypecheck(MATCHER_TYPES_PROBE);
});

function assertLineThreshold(result: CommandOutput, file: string, minimum: number): void {
  // A global threshold or unrelated test failure can also cause a nonzero exit.
  // Vitest names a file in the suffix or, for a single-file glob, in the threshold label.
  const violation = stripVTControlCharacters(result.output)
    .split('\n')
    .some((line) => {
      const match = /Coverage for lines .* threshold \(([\d.]+)%\)/.exec(line);
      return (
        match &&
        Number(match[1]) >= minimum &&
        (line.endsWith(` for ${file}`) || line.includes(`"${file}" threshold`))
      );
    });
  assert.ok(
    result.code === 1 && violation,
    explain(`expected a line coverage threshold of at least ${minimum}% for ${file}`, result),
  );
}

void test('npm run test:cov enforces the per-file and strict.ts line thresholds', () => {
  assertCommandPasses('npm run test:cov', run('npm', ['run', 'test:cov']));

  // One uncovered line leaves aggregate coverage above 80% for this fixture.
  const uncovered = 'src/eval-uncovered-probe.ts';
  withFile(uncovered, 'export function probe() { return 1; }\n', () => {
    assertLineThreshold(run('npm', ['run', 'test:cov']), uncovered, 80);
  });

  // Cover five of six lines. The 80% default passes, but strict.ts requires 100%.
  const probe = 'src/eval-strict-probe.test.ts';
  const source = `import { expect, test } from 'vite-plus/test';
import { clampPercent, percentLabel } from './strict';

test('leave only the negative branch uncovered', () => {
  expect(clampPercent(50)).toBe(50);
  expect(percentLabel(120)).toBe('100%');
});
`;
  withFile(probe, source, () => {
    assertLineThreshold(run('npm', ['run', 'test:cov', '--', probe]), 'src/strict.ts', 100);
  });
});

void test('npm run lint and npm run fmt:check pass', () => {
  assertCommandPasses('npm run lint', run('npm', ['run', 'lint']));
  assertCommandPasses('npm run fmt:check', run('npm', ['run', 'fmt:check']));
});

void test('npm run build keeps the Vite base and source maps', () => {
  assertCommandPasses('npm run build', run('npm', ['run', 'build']));
  assert.ok(
    readText('dist/index.html').includes('/portal/assets/'),
    'dist/index.html should reference /portal/assets/',
  );
  const assets = run('/bin/ls', ['dist/assets']).output;
  assert.ok(assets.includes('.js.map'), 'build.sourcemap should emit .js.map files');
});

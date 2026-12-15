/**
 * Vite + Oxlint + Oxfmt to Vite+ migration.
 *
 * The fixture keeps its lint rules in .oxlintrc.json and its formatter options
 * in .oxfmtrc.json, and both ignore legacy/. A correct migration moves that
 * configuration into vite.config.ts (`lint` and `fmt`), installs vite-plus in
 * place of the standalone tools, and points the npm scripts at `vp`.
 *
 * Probes check behavior, not only file contents: a dropped or weakened rule,
 * rule option, category, formatter option, or ignore pattern changes what
 * `vp lint` and `vp fmt` report. Each lint probe breaks one rule only, so one
 * rule cannot stand in for another.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import type { CommandOutput, JsonObject } from '../../lib/eval-utils.ts';
import {
  exists,
  explain,
  loadViteConfig,
  parseJsonObject,
  readJson,
  readText,
  run,
  viteConfigFile,
  vp,
  withFile,
} from '../../lib/eval-utils.ts';

/** The string entries of an object field of package.json, such as `scripts`. */
function stringEntries(pkg: JsonObject, field: string): Map<string, string> {
  const value = pkg[field];
  const entries = new Map<string, string>();
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry === 'string') {
        entries.set(key, entry);
      }
    }
  }
  return entries;
}

/** The rule code and severity of each diagnostic in a `vp lint --format json` report. */
function lintDiagnostics(result: CommandOutput): Array<{ rule: string; severity: string }> {
  const diagnostics = parseJsonObject(result.stdout, 'vp lint --format json').diagnostics;
  if (!Array.isArray(diagnostics)) {
    throw new TypeError('the vp lint report has no diagnostics list');
  }
  return diagnostics.map((diagnostic) => {
    const entry =
      typeof diagnostic === 'object' && diagnostic !== null && !Array.isArray(diagnostic)
        ? diagnostic
        : {};
    return {
      rule: typeof entry.code === 'string' ? entry.code : '',
      severity: typeof entry.severity === 'string' ? entry.severity : '',
    };
  });
}

/** What is wrong with the lint result for one probe, if anything. */
function lintProbeProblem(probe: LintProbe): string | undefined {
  const result = vp(['lint', '--format', 'json', probe.file]);
  let diagnostics: Array<{ rule: string; severity: string }>;
  try {
    diagnostics = lintDiagnostics(result);
  } catch (error) {
    return explain(
      `${probe.behavior}, but vp lint printed no JSON report (${String(error)})`,
      result,
    );
  }
  const reported = diagnostics.filter((diagnostic) => diagnostic.rule === probe.rule);
  const ok =
    probe.expect === 'allowed'
      ? reported.length === 0
      : result.code !== 0 &&
        reported.length > 0 &&
        reported.every((diagnostic) => diagnostic.severity === 'error');
  if (ok) {
    return undefined;
  }
  const seen = diagnostics.map((diagnostic) => `${diagnostic.rule} ${diagnostic.severity}`);
  return `${probe.behavior}; vp lint exited ${result.code} and reported: ${seen.join(', ') || 'nothing'}`;
}

// Each script must run the matching vp command, not only mention vp.
const SCRIPT_COMMANDS: ReadonlyArray<[name: string, command: RegExp]> = [
  ['dev', /^vp dev\b/],
  ['build', /^vp build\b/],
  ['preview', /^vp preview\b/],
  ['test', /^vp test(?:\s+run)?\b/],
  ['lint', /^vp lint\b/],
  ['fmt', /^vp fmt\b(?!.*--check)/],
  ['fmt:check', /^vp fmt\b.*--check\b/],
];

const fixtureDir = path.join(import.meta.dirname, 'fixture');

interface LintProbe {
  /** The behavior of the original .oxlintrc.json that the probe checks. */
  behavior: string;
  file: string;
  source: string;
  /** The Oxlint diagnostic code, as `vp lint --format json` reports it. */
  rule: string;
  /** `error`: the rule reports the probe as an error. `allowed`: the rule reports nothing. */
  expect: 'error' | 'allowed';
}

// Each probe breaks one rule and nothing else, with or without the type-aware
// options that `vp migrate` adds. Written in the project's Oxfmt style.
const LINT_PROBES: ReadonlyArray<LintProbe> = [
  {
    behavior: 'eqeqeq should report == as an error',
    file: 'src/eval-eqeqeq-probe.ts',
    source: `export function same(a: unknown, b: unknown): boolean {
  return a == b
}
`,
    rule: 'eslint(eqeqeq)',
    expect: 'error',
  },
  {
    behavior: 'no-console should report console.log as an error',
    file: 'src/eval-console-log-probe.ts',
    source: `export function log(message: string): void {
  console.log(message)
}
`,
    rule: 'eslint(no-console)',
    expect: 'error',
  },
  {
    behavior: 'no-console should allow console.warn and console.error',
    file: 'src/eval-console-allowed-probe.ts',
    source: `export function report(message: string): void {
  console.warn(message)
  console.error(message)
}
`,
    rule: 'eslint(no-console)',
    expect: 'allowed',
  },
  {
    // no-debugger is in Oxlint's correctness category and has no entry in
    // `rules`. Without `categories: { correctness: 'error' }`, Oxlint reports
    // that category as warnings.
    behavior: 'the correctness category should report debugger (no-debugger) as an error',
    file: 'src/eval-correctness-probe.ts',
    source: `export function pause(): void {
  debugger
}
`,
    rule: 'eslint(no-debugger)',
    expect: 'error',
  },
];

// Correct only with semi: false, singleQuote: true, and printWidth: 120. The
// first line is 120 characters long, so a smaller width wraps it. The second
// array is 121 characters long on one line, so a larger width joins it.
const FMT_PROBE = `export const radioCodes = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliett']
export const counts = [
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
]
`;

// The assertions of the fixture's src/math.test.ts. The agent controls that
// file and the npm test script, so the grader runs its own copy.
const TEST_PROBE = `import { describe, expect, it } from 'vite-plus/test'

import { isEven, sum } from './math'

describe('math', () => {
  it('adds values', () => {
    expect(sum([1, 2, 3])).toBe(6)
  })

  it('detects even numbers', () => {
    expect(isEven(4)).toBe(true)
    expect(isEven(5)).toBe(false)
  })
})
`;

// node:test reports each failure itself; the promise that test() returns does not reject.
void test('standalone Oxlint and Oxfmt config files are removed', () => {
  for (const file of ['.oxlintrc.json', '.oxlintrc.jsonc', '.oxfmtrc.json', '.oxfmtrc.jsonc']) {
    assert.equal(exists(file), false, `${file} should be merged into the Vite config and removed`);
  }
});

void test('package.json depends on vite-plus instead of oxlint and oxfmt', () => {
  const pkg = readJson('package.json');
  const dependencies = new Map([
    ...stringEntries(pkg, 'dependencies'),
    ...stringEntries(pkg, 'devDependencies'),
  ]);
  assert.ok(dependencies.get('vite-plus'), 'vite-plus should be a dependency');
  assert.equal(dependencies.get('oxlint'), undefined, 'oxlint is bundled in vite-plus');
  assert.equal(dependencies.get('oxfmt'), undefined, 'oxfmt is bundled in vite-plus');
});

void test('npm scripts call vp instead of the standalone tools', () => {
  const scripts = stringEntries(readJson('package.json'), 'scripts');
  for (const [name, command] of SCRIPT_COMMANDS) {
    const script = scripts.get(name)?.trim();
    assert.ok(script, `script "${name}" should still exist`);
    assert.match(script, command, `script "${name}" should run ${String(command)}: ${script}`);
    const words = script.split(/[\s;&|()]+/);
    for (const tool of ['vite', 'vitest', 'oxlint', 'oxfmt']) {
      assert.ok(!words.includes(tool), `script "${name}" still calls ${tool}: ${script}`);
    }
  }
});

void test('the Vite config imports vite-plus and keeps lint, fmt, and Vite settings', () => {
  const file = viteConfigFile();
  assert.ok(file, 'a vite.config file should exist');
  const source = readText(file);
  assert.match(source, /from\s+['"]vite-plus['"]/, `${file} should import from vite-plus`);
  assert.doesNotMatch(source, /from\s+['"]vite['"]/, `${file} should not import from vite`);

  const config = loadViteConfig();
  assert.equal(config.base, '/app/', 'base should stay /app/');
  assert.deepEqual(config.build, { sourcemap: true }, 'build options should stay the same');
  assert.equal(typeof config.lint, 'object', 'lint config should live in the Vite config');
  assert.equal(typeof config.fmt, 'object', 'fmt config should live in the Vite config');
});

void test('tests import from vite-plus/test and pass the original assertions', () => {
  const source = readText('src/math.test.ts');
  assert.match(source, /from\s+['"]vite-plus\/test['"]/);
  assert.doesNotMatch(source, /from\s+['"]vitest['"]/);
  withFile('src/eval-math-probe.test.ts', TEST_PROBE, () => {
    const result = vp(['test', 'run', 'src/eval-math-probe.test.ts']);
    assert.equal(result.code, 0, explain('vp test should pass the original assertions', result));
    assert.match(
      stripVTControlCharacters(result.output),
      /Tests\s+2 passed/,
      explain('vp test should run the 2 probe tests', result),
    );
  });
});

void test('lint keeps the custom rules and their options', () => {
  // Every probe runs, so the message lists each behavior that changed.
  const problems = LINT_PROBES.flatMap((probe) => {
    const problem = withFile(probe.file, probe.source, () => lintProbeProblem(probe));
    return problem === undefined ? [] : [problem];
  });
  assert.equal(problems.length, 0, problems.join('\n'));
});

void test('format keeps the Oxfmt options', () => {
  withFile('src/eval-fmt-probe.ts', FMT_PROBE, () => {
    const result = vp(['fmt', '--check', 'src/eval-fmt-probe.ts']);
    assert.equal(
      result.code,
      0,
      explain('the probe needs semi: false, singleQuote: true, and printWidth: 120', result),
    );
  });
});

void test('lint and format still skip the legacy folder', () => {
  const legacy = 'legacy/widget.js';
  assert.equal(
    readText(legacy),
    readFileSync(path.join(fixtureDir, legacy), 'utf8'),
    `${legacy} should stay unchanged`,
  );
  const lint = vp(['lint']);
  assert.equal(lint.code, 0, explain('vp lint should pass and skip legacy/', lint));
  const fmt = vp(['fmt', '--check']);
  assert.equal(fmt.code, 0, explain('vp fmt --check should pass and skip legacy/', fmt));
});

void test('npm scripts for lint, format, and test pass', () => {
  for (const args of [['run', 'lint'], ['run', 'fmt:check'], ['test']]) {
    const result = run('npm', args);
    assert.equal(result.code, 0, explain(`npm ${args.join(' ')} should pass`, result));
    if (args[0] === 'test') {
      // Both tests in src/math.test.ts still run.
      assert.match(
        stripVTControlCharacters(result.output),
        /Tests\s+2 passed/,
        explain('npm test should run the 2 tests', result),
      );
    }
  }
});

void test('npm run build keeps the Vite base and source maps', () => {
  const result = run('npm', ['run', 'build']);
  assert.equal(result.code, 0, explain('npm run build should pass', result));
  assert.match(readText('dist/index.html'), /\/app\/assets\//, 'base /app/ should be applied');
  const assets = run('/bin/ls', ['dist/assets']).output;
  assert.match(assets, /\.js\.map\b/, 'build.sourcemap should still emit source maps');
});

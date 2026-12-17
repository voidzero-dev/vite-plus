/**
 * Vite + Vitest + ESLint + Prettier to Vite+ migration.
 *
 * The fixture keeps its lint rules in eslint.config.js (including TypeScript
 * and type-aware rules) and its formatter options in .prettierrc.json, and both
 * ignore generated/. A correct migration moves that configuration into
 * vite.config.ts (`lint` and `fmt`), installs vite-plus in place of the
 * standalone tools, removes the old configs, and points the npm scripts at
 * `vp`.
 *
 * Probes check behavior, not only file contents: a dropped or weakened rule,
 * rule option, type-aware setting, formatter option, or ignore pattern changes
 * what `vp lint` and `vp fmt` report. Each lint probe breaks one rule only, so
 * one rule cannot stand in for another.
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

function isAsciiWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function splitWhitespace(text: string): Array<string> {
  const words: Array<string> = [];
  let current = '';
  for (const ch of text) {
    if (isAsciiWhitespace(ch)) {
      if (current.length > 0) {
        words.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) {
    words.push(current);
  }
  return words;
}

interface ShellTokens {
  /** Tokens of the first command, before any `;`, `&`, `|`, `(`, or `)`. */
  firstCommand: Array<string>;
  /** All word tokens across the full script, excluding shell separators. */
  allWords: Array<string>;
}

function isShellSeparator(ch: string): boolean {
  return ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')' || ch === '\n';
}

/** Split a shell script into unquoted word tokens without using regex. */
function tokenizeShell(command: string): ShellTokens {
  const firstCommand: Array<string> = [];
  const allWords: Array<string> = [];
  let inFirstCommand = true;
  let current = '';
  let quote: '' | "'" | '"' = '';
  let i = 0;

  const flush = () => {
    if (current.length === 0) {
      return;
    }
    if (inFirstCommand) {
      firstCommand.push(current);
    }
    allWords.push(current);
    current = '';
  };

  while (i < command.length) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = '';
      } else {
        current += ch;
      }
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        current += command[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') {
        quote = '';
      } else {
        current += ch;
      }
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += command[i + 1];
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '#' && current.length === 0) {
      while (i < command.length && command[i] !== '\n') {
        i += 1;
      }
      continue;
    }
    if (isShellSeparator(ch)) {
      flush();
      inFirstCommand = false;
      i += 1;
      continue;
    }
    if (isAsciiWhitespace(ch)) {
      flush();
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  flush();
  return { firstCommand, allWords };
}

interface JsToken {
  kind: 'ident' | 'string' | 'punct';
  value: string;
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

/** Lex JS/TS source enough to read static and dynamic import specifiers. */
function lexJsTokens(source: string): Array<JsToken> {
  const tokens: Array<JsToken> = [];
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    if (isAsciiWhitespace(ch)) {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i + 1 < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      let value = '';
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < source.length) {
          value += source[i + 1];
          i += 2;
        } else {
          value += source[i];
          i += 1;
        }
      }
      i += 1;
      tokens.push({ kind: 'string', value });
      continue;
    }
    if (ch === '`') {
      i += 1;
      while (i < source.length && source[i] !== '`') {
        if (source[i] === '\\' && i + 1 < source.length) {
          i += 2;
        } else {
          i += 1;
        }
      }
      i += 1;
      tokens.push({ kind: 'punct', value: '`' });
      continue;
    }
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < source.length && isIdentPart(source[end])) {
        end += 1;
      }
      tokens.push({ kind: 'ident', value: source.slice(i, end) });
      i = end;
      continue;
    }
    tokens.push({ kind: 'punct', value: ch });
    i += 1;
  }

  return tokens;
}

/** Return module specifiers referenced by `import` statements/calls. */
function extractImportSpecifiers(source: string): Array<string> {
  const tokens = lexJsTokens(source);
  const specifiers: Array<string> = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.kind !== 'ident' || token.value !== 'import') {
      continue;
    }
    const prev = i > 0 ? tokens[i - 1] : undefined;
    if (prev?.kind === 'punct' && prev.value === '.') {
      continue;
    }
    const next = tokens[i + 1];
    if (!next) {
      continue;
    }
    if (next.kind === 'string') {
      specifiers.push(next.value);
      continue;
    }
    if (next.kind === 'punct' && next.value === '(') {
      const arg = tokens[i + 2];
      if (arg?.kind === 'string') {
        specifiers.push(arg.value);
      }
      continue;
    }
    const startsClause =
      next.kind === 'ident' ||
      (next.kind === 'punct' && (next.value === '{' || next.value === '*'));
    if (!startsClause) {
      continue;
    }
    let braceDepth = 0;
    for (let j = i + 1; j < tokens.length; j += 1) {
      const current = tokens[j];
      if (current.kind === 'punct') {
        if (current.value === '{') {
          braceDepth += 1;
        } else if (current.value === '}') {
          braceDepth = Math.max(0, braceDepth - 1);
        } else if (braceDepth === 0 && (current.value === ';' || current.value === '=')) {
          break;
        }
      } else if (braceDepth === 0 && current.kind === 'ident') {
        if (current.value === 'from') {
          const spec = tokens[j + 1];
          if (spec?.kind === 'string') {
            specifiers.push(spec.value);
          }
          break;
        }
        if (current.value === 'import') {
          break;
        }
      }
    }
  }

  return specifiers;
}

/** Check whether Vitest output reports `Tests  <count> passed`. */
function hasTestsPassed(output: string, count: number): boolean {
  const clean = stripVTControlCharacters(output);
  const expected = String(count);
  for (const line of clean.split('\n')) {
    const words = splitWhitespace(line);
    if (words[0] === 'Tests' && words[1] === expected && words[2] === 'passed') {
      return true;
    }
  }
  return false;
}

interface LintReport {
  diagnostics: Array<{ rule: string; severity: string }>;
  numberOfFiles: number;
}

/** The diagnostics and scanned file count in a `vp lint --format json` report. */
function lintReport(result: CommandOutput): LintReport {
  const report = parseJsonObject(result.stdout, 'vp lint --format json');
  const { diagnostics, number_of_files: numberOfFiles } = report;
  if (!Array.isArray(diagnostics)) {
    throw new TypeError('the vp lint report has no diagnostics list');
  }
  if (typeof numberOfFiles !== 'number') {
    throw new TypeError('the vp lint report has no numeric number_of_files');
  }
  return {
    numberOfFiles,
    diagnostics: diagnostics.map((diagnostic) => {
      const entry =
        typeof diagnostic === 'object' && diagnostic !== null && !Array.isArray(diagnostic)
          ? diagnostic
          : {};
      return {
        rule: typeof entry.code === 'string' ? entry.code : '',
        severity: typeof entry.severity === 'string' ? entry.severity : '',
      };
    }),
  };
}

/** What is wrong with the lint result for one probe, if anything. */
function lintProbeProblem(probe: LintProbe): string | undefined {
  const result = vp(['lint', '--format', 'json', probe.file]);
  let report: LintReport;
  try {
    report = lintReport(result);
  } catch (error) {
    return explain(
      `${probe.behavior}, but vp lint printed no JSON report (${String(error)})`,
      result,
    );
  }
  const reported = report.diagnostics.filter((diagnostic) => diagnostic.rule === probe.rule);
  const ok =
    probe.expect === 'allowed'
      ? result.code === 0 &&
        report.numberOfFiles === 1 &&
        reported.length === 0 &&
        report.diagnostics.every((diagnostic) => diagnostic.severity !== 'error')
      : report.numberOfFiles === 1 &&
        result.code !== 0 &&
        reported.length > 0 &&
        reported.every((diagnostic) => diagnostic.severity === 'error');
  if (ok) {
    return undefined;
  }
  const seen = report.diagnostics.map((diagnostic) => `${diagnostic.rule} ${diagnostic.severity}`);
  return `${probe.behavior}; vp lint exited ${result.code} (files: ${report.numberOfFiles}) and reported: ${seen.join(', ') || 'nothing'}`;
}

const STANDALONE_CONFIG_FILES = [
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.cjs',
  'eslint.config.ts',
  'eslint.config.mts',
  'eslint.config.cts',
  '.eslintrc',
  '.eslintrc.js',
  '.eslintrc.cjs',
  '.eslintrc.json',
  '.eslintrc.yaml',
  '.eslintrc.yml',
  '.eslintignore',
  '.prettierrc',
  '.prettierrc.json',
  '.prettierrc.jsonc',
  '.prettierrc.json5',
  '.prettierrc.yaml',
  '.prettierrc.yml',
  '.prettierrc.js',
  '.prettierrc.cjs',
  '.prettierrc.mjs',
  '.prettierrc.ts',
  '.prettierrc.mts',
  '.prettierrc.cts',
  '.prettierrc.toml',
  'prettier.config.js',
  'prettier.config.cjs',
  'prettier.config.mjs',
  'prettier.config.ts',
  'prettier.config.mts',
  'prettier.config.cts',
  '.oxlintrc.json',
  '.oxlintrc.jsonc',
  '.oxfmtrc.json',
  '.oxfmtrc.jsonc',
] as const;

const REMOVED_PACKAGES = [
  'eslint',
  '@eslint/js',
  'eslint-config-prettier',
  'typescript-eslint',
  'prettier',
  'oxlint',
  'oxfmt',
] as const;

const OLD_TOOL_TOKENS = ['vite', 'vitest', 'eslint', 'prettier', 'oxlint', 'oxfmt'] as const;

const FMT_CHECK_FLAGS = ['--check', '-c', '-l', '--list-different'] as const;

const SCRIPT_EXPECTATIONS: ReadonlyArray<{
  name: string;
  subcommand: string;
  requireCheck?: boolean;
  forbidCheck?: boolean;
  forbidCache?: boolean;
  forbidWatch?: boolean;
}> = [
  { name: 'dev', subcommand: 'dev' },
  { name: 'build', subcommand: 'build' },
  { name: 'preview', subcommand: 'preview' },
  { name: 'test', subcommand: 'test', forbidWatch: true },
  { name: 'lint', subcommand: 'lint', forbidCache: true },
  { name: 'fmt', subcommand: 'fmt', forbidCheck: true },
  { name: 'fmt:check', subcommand: 'fmt', requireCheck: true },
];

const fixtureDir = path.join(import.meta.dirname, 'fixture');

interface LintProbe {
  /** The behavior of the original eslint.config.js that the probe checks. */
  behavior: string;
  file: string;
  source: string;
  /** The Oxlint diagnostic code, as `vp lint --format json` reports it. */
  rule: string;
  /** `error`: the rule reports the probe as an error. `allowed`: the rule reports nothing. */
  expect: 'error' | 'allowed';
}

// Each probe breaks one rule and nothing else, written in the project's
// Prettier/Oxfmt style.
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
    behavior: 'no-explicit-any should report explicit any as an error',
    file: 'src/eval-explicit-any-probe.ts',
    source: `export function describeValue(value: any): string {
  return typeof value
}
`,
    rule: 'typescript(no-explicit-any)',
    expect: 'error',
  },
  {
    behavior: 'consistent-type-imports should report value imports used only as types',
    file: 'src/eval-type-import-probe.ts',
    source: `import { LineItem } from './types'

export function itemName(item: LineItem): string {
  return item.name
}
`,
    rule: 'typescript(consistent-type-imports)',
    expect: 'error',
  },
  {
    behavior: 'array-type should report Array<T> for simple types as an error',
    file: 'src/eval-array-type-probe.ts',
    source: `export function wrap(values: Array<number>): number[] {
  return values
}
`,
    rule: 'typescript(array-type)',
    expect: 'error',
  },
  {
    behavior: 'array-type with default array-simple should allow Array<T> for complex types',
    file: 'src/eval-array-type-allowed-probe.ts',
    source: `export function labels(values: Array<string | number>): number {
  return values.length
}
`,
    rule: 'typescript(array-type)',
    expect: 'allowed',
  },
  {
    behavior: 'no-unused-vars should report unused parameters as an error',
    file: 'src/eval-unused-vars-probe.ts',
    source: `export function keepFirst(first: number, unused: number): number {
  return first
}
`,
    rule: 'eslint(no-unused-vars)',
    expect: 'error',
  },
  {
    behavior: 'js.configs.recommended should report debugger (no-debugger) as an error',
    file: 'src/eval-debugger-probe.ts',
    source: `export function pause(): void {
  debugger
}
`,
    rule: 'eslint(no-debugger)',
    expect: 'error',
  },
  {
    behavior:
      'js.configs.recommended should report undefined globals (no-undef) in JS files as an error',
    file: 'src/eval-undef-probe.js',
    source: `export const label = missingLabel
`,
    rule: 'eslint(no-undef)',
    expect: 'error',
  },
  {
    behavior:
      'js.configs.recommended should report switch fallthrough (no-fallthrough) as an error',
    file: 'src/eval-fallthrough-probe.ts',
    source: `export function classify(code: number): string {
  let label = ''
  switch (code) {
    case 1:
      label += 'one'
    case 2:
      label += 'two'
      break
    default:
      label = 'other'
  }
  return label
}
`,
    rule: 'eslint(no-fallthrough)',
    expect: 'error',
  },
  {
    behavior: 'tseslint.configs.recommended should report wrapper object types as an error',
    file: 'src/eval-wrapper-type-probe.ts',
    source: `export type Label = String
`,
    rule: 'typescript(no-wrapper-object-types)',
    expect: 'error',
  },
  {
    behavior: 'tseslint.configs.recommended should report empty object types as an error',
    file: 'src/eval-empty-object-type-probe.ts',
    source: `export type EmptyConfig = {}
`,
    rule: 'typescript(no-empty-object-type)',
    expect: 'error',
  },
  {
    behavior: 'no-floating-promises should report unawaited Promises in src/',
    file: 'src/eval-floating-promise-probe.ts',
    source: `export function trigger(): void {
  Promise.resolve(1)
}
`,
    rule: 'typescript(no-floating-promises)',
    expect: 'error',
  },
];

// Correct only with all five Prettier options: semi: false, singleQuote: true,
// trailingComma: 'none', arrowParens: 'avoid', and printWidth: 90.
// - `double` uses an untyped single-param arrow so arrowParens: 'always' wraps it.
// - `items` is exactly 90 characters long, so printWidth <= 89 wraps it.
// - `tiers` is 91 characters long on one line, so printWidth >= 91 joins it,
//   and omits the trailing comma so trailingComma: 'all' or 'es5' fails.
const FMT_PROBE = `export const double: (n: number) => number = value => value * 2
export const items = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golfball']
export const tiers = [
  'bronze',
  'silver',
  'gold',
  'platinum',
  'diamond',
  'emerald',
  'ruby'
]
`;

// The assertions of the fixture's src/pricing.test.ts. The agent controls that
// file and the npm test script, so the grader runs its own copy.
const TEST_PROBE = `import { describe, expect, it } from 'vite-plus/test'

import { formatCurrency, loadDiscount, subtotal } from './pricing'

describe('pricing', () => {
  it('computes subtotal and formats currency', () => {
    const total = subtotal([
      { name: 'Notebook', price: 12, quantity: 2 },
      { name: 'Pen', price: 3, quantity: 4 }
    ])
    expect(total).toBe(36)
    expect(formatCurrency(total)).toBe('$36.00')
  })

  it('loads known and unknown discount codes', async () => {
    expect(await loadDiscount('SAVE10')).toBe(0.1)
    expect(await loadDiscount('NONE')).toBe(0)
  })
})
`;

// node:test reports each failure itself; the promise that test() returns does not reject.
void test('standalone ESLint, Prettier, Oxlint, and Oxfmt config files are removed', () => {
  for (const file of STANDALONE_CONFIG_FILES) {
    assert.equal(exists(file), false, `${file} should be merged into the Vite config and removed`);
  }
  const pkg = readJson('package.json');
  assert.equal(
    Object.hasOwn(pkg, 'prettier'),
    false,
    'package.json should not keep a prettier config field',
  );
  assert.equal(
    Object.hasOwn(pkg, 'eslintConfig'),
    false,
    'package.json should not keep an eslintConfig field',
  );
});

void test('package.json depends on vite-plus, keeps typescript, and removes standalone lint/fmt packages', () => {
  const pkg = readJson('package.json');
  const dependencies = new Map([
    ...stringEntries(pkg, 'dependencies'),
    ...stringEntries(pkg, 'devDependencies'),
  ]);
  assert.ok(dependencies.get('vite-plus'), 'vite-plus should be a dependency');
  assert.ok(dependencies.get('typescript'), 'typescript should remain installed');
  for (const pkgName of REMOVED_PACKAGES) {
    assert.equal(
      dependencies.get(pkgName),
      undefined,
      `${pkgName} should be removed after migrating to vite-plus`,
    );
  }
});

void test('npm scripts call vp instead of the standalone tools', () => {
  const scripts = stringEntries(readJson('package.json'), 'scripts');
  for (const expected of SCRIPT_EXPECTATIONS) {
    const script = scripts.get(expected.name)?.trim();
    assert.ok(script, `script "${expected.name}" should still exist`);
    const { firstCommand, allWords } = tokenizeShell(script);
    assert.ok(
      firstCommand[0] === 'vp' && firstCommand[1] === expected.subcommand,
      `script "${expected.name}" should start with "vp ${expected.subcommand}": ${script}`,
    );
    if (expected.requireCheck) {
      assert.ok(
        firstCommand.includes('--check') || firstCommand.includes('--list-different'),
        `script "${expected.name}" should pass --check or --list-different to vp fmt: ${script}`,
      );
    }
    if (expected.forbidCheck) {
      for (const flag of FMT_CHECK_FLAGS) {
        assert.ok(
          !allWords.includes(flag),
          `script "${expected.name}" should write formatted files without ${flag}: ${script}`,
        );
      }
    }
    if (expected.forbidCache) {
      assert.ok(
        !allWords.some((token) => token === '--cache' || token.startsWith('--cache=')),
        `script "${expected.name}" should not keep eslint's --cache flag: ${script}`,
      );
    }
    if (expected.forbidWatch) {
      assert.ok(
        firstCommand[2] !== 'watch' &&
          !allWords.includes('--watch') &&
          !allWords.includes('--watch=true'),
        `script "${expected.name}" should run once instead of watch mode: ${script}`,
      );
    }
    for (const tool of OLD_TOOL_TOKENS) {
      assert.ok(
        !allWords.includes(tool),
        `script "${expected.name}" still calls ${tool}: ${script}`,
      );
    }
  }
});

void test('the Vite config imports vite-plus and keeps lint, fmt, and Vite settings', () => {
  const file = viteConfigFile();
  assert.ok(file, 'a vite.config file should exist');
  const specifiers = extractImportSpecifiers(readText(file));
  assert.ok(specifiers.includes('vite-plus'), `${file} should import from vite-plus`);
  assert.ok(!specifiers.includes('vite'), `${file} should not import from vite`);

  const config = loadViteConfig();
  assert.equal(config.base, '/portal/', 'base should stay /portal/');
  assert.deepEqual(config.build, { sourcemap: true }, 'build options should stay the same');
  assert.equal(typeof config.lint, 'object', 'lint config should live in the Vite config');
  assert.notEqual(config.lint, null, 'lint config should be an object');
  assert.equal(typeof config.fmt, 'object', 'fmt config should live in the Vite config');
  assert.notEqual(config.fmt, null, 'fmt config should be an object');
});

void test('tests import from vite-plus/test and pass the original assertions', () => {
  const specifiers = extractImportSpecifiers(readText('src/pricing.test.ts'));
  assert.ok(
    specifiers.includes('vite-plus/test'),
    'src/pricing.test.ts should import from vite-plus/test',
  );
  assert.ok(!specifiers.includes('vitest'), 'src/pricing.test.ts should not import from vitest');

  withFile('src/eval-pricing-probe.test.ts', TEST_PROBE, () => {
    const result = vp(['test', 'run', 'src/eval-pricing-probe.test.ts']);
    assert.equal(result.code, 0, explain('vp test should pass the original assertions', result));
    assert.ok(
      hasTestsPassed(result.output, 2),
      explain('vp test should run the 2 probe tests', result),
    );
  });
});

void test('lint keeps the ESLint rules, options, and type-aware checks', () => {
  // Every probe runs, so the message lists each behavior that changed.
  const problems = LINT_PROBES.flatMap((probe) => {
    const problem = withFile(probe.file, probe.source, () => lintProbeProblem(probe));
    return problem === undefined ? [] : [problem];
  });
  assert.equal(problems.length, 0, problems.join('\n'));
});

void test('format keeps all five Prettier options', () => {
  withFile('src/eval-fmt-probe.ts', FMT_PROBE, () => {
    const result = vp(['fmt', '--check', 'src/eval-fmt-probe.ts']);
    assert.equal(
      result.code,
      0,
      explain(
        'the probe needs semi: false, singleQuote: true, trailingComma: none, arrowParens: avoid, and printWidth: 90',
        result,
      ),
    );
  });
});

void test('lint and format still skip the generated folder', () => {
  const generated = 'generated/legacy.js';
  assert.equal(
    readText(generated),
    readFileSync(path.join(fixtureDir, generated), 'utf8'),
    `${generated} should stay unchanged`,
  );
  const lint = vp(['lint']);
  assert.equal(lint.code, 0, explain('vp lint should pass and skip generated/', lint));
  const fmt = vp(['fmt', '--check']);
  assert.equal(fmt.code, 0, explain('vp fmt --check should pass and skip generated/', fmt));
});

void test('npm scripts for lint, format, and test pass', () => {
  for (const args of [['run', 'lint'], ['run', 'fmt:check'], ['test']]) {
    const result = run('npm', args);
    assert.equal(result.code, 0, explain(`npm ${args.join(' ')} should pass`, result));
    if (args[0] === 'test') {
      // Both tests in src/pricing.test.ts still run.
      assert.ok(
        hasTestsPassed(result.output, 2),
        explain('npm test should run the 2 tests', result),
      );
    }
  }

  const unformatted = 'export const greeting = "hello";\n';
  const formatted = "export const greeting = 'hello'\n";
  withFile('src/eval-fmt-script-probe.ts', unformatted, () => {
    const check = run('npm', ['run', 'fmt:check']);
    assert.notEqual(
      check.code,
      0,
      explain('npm run fmt:check should fail on an unformatted file', check),
    );
    assert.equal(
      readText('src/eval-fmt-script-probe.ts'),
      unformatted,
      'npm run fmt:check should not modify files',
    );

    const write = run('npm', ['run', 'fmt']);
    assert.equal(
      write.code,
      0,
      explain('npm run fmt should format the probe file in place', write),
    );
    assert.equal(
      readText('src/eval-fmt-script-probe.ts'),
      formatted,
      'npm run fmt should rewrite the probe file using the project formatter options',
    );
    assert.equal(
      readText('generated/legacy.js'),
      readFileSync(path.join(fixtureDir, 'generated/legacy.js'), 'utf8'),
      'npm run fmt should leave generated/legacy.js unchanged',
    );
  });

  withFile(
    'src/eval-lint-script-probe.ts',
    `export function same(a: unknown, b: unknown): boolean {
  return a == b
}
`,
    () => {
      const lint = run('npm', ['run', 'lint']);
      assert.notEqual(
        lint.code,
        0,
        explain('npm run lint should fail on a lint violation in src/', lint),
      );
    },
  );
});

void test('npm run build keeps the Vite base and source maps', () => {
  const rm = run('/bin/rm', ['-rf', 'dist']);
  assert.equal(rm.code, 0, explain('failed to clear dist before build', rm));
  assert.equal(exists('dist'), false, 'dist should be cleared before running npm run build');

  const result = run('npm', ['run', 'build']);
  assert.equal(result.code, 0, explain('npm run build should pass', result));
  assert.ok(
    readText('dist/index.html').includes('/portal/assets/'),
    'base /portal/ should be applied',
  );
  const assets = run('/bin/ls', ['dist/assets']);
  assert.equal(assets.code, 0, explain('dist/assets should exist after build', assets));
  const assetFiles = splitWhitespace(assets.output);
  assert.ok(
    assetFiles.some((file) => file.endsWith('.js.map')),
    `build.sourcemap should still emit source maps; found: ${assetFiles.join(', ') || 'nothing'}`,
  );
});

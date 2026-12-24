/**
 * Vite + Vitest + Oxlint + Oxfmt + Husky + lint-staged to Vite+ migration.
 *
 * The fixture keeps its lint rules in .oxlintrc.json, formatter options in
 * .oxfmtrc.json, staged-file checks in .lintstagedrc.json, and Git hooks in
 * .husky/pre-commit and .husky/commit-msg (activated via `prepare: "husky"`).
 * A correct migration moves lint, fmt, and staged checks into vite.config.ts,
 * replaces Husky with `.vite-hooks/` (keeping both pre-commit and commit-msg
 * behavior), switches `prepare` to `vp config`, removes Husky and lint-staged
 * completely, and ensures Git executes the new Vite+ hooks.
 *
 * Behavioral checks run real `git commit` commands in the sandbox after taking
 * a clean baseline commit of the post-agent working tree, restoring it in
 * `finally` so each check starts with a clean working tree and index.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import type { CommandOutput, JsonObject, JsonValue } from '../../lib/eval-utils.ts';
import {
  exists,
  explain,
  extractImportSpecifiers,
  hasTestsPassed,
  isExecutable,
  loadViteConfig,
  parseJsonObject,
  readJson,
  readText,
  run,
  stringEntries,
  tokenizeShell,
  viteConfigFile,
  vp,
  withFile,
} from '../../lib/eval-utils.ts';

function isPlainObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeHooksPath(raw: string): string {
  let normalized = raw.trim();
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function matchesToolToken(word: string, tool: string): boolean {
  return word === tool || path.posix.basename(word) === tool;
}

function scriptInvokesVpStaged(script: string): boolean {
  for (const line of script.split('\n')) {
    const { allWords } = tokenizeShell(line);
    for (let i = 0; i + 1 < allWords.length; i += 1) {
      if (matchesToolToken(allWords[i], 'vp') && allWords[i + 1] === 'staged') {
        return true;
      }
    }
  }
  return false;
}

function scriptReferencesTool(script: string, tool: string): boolean {
  const { allWords } = tokenizeShell(script);
  return allWords.some((word) => matchesToolToken(word, tool));
}

interface LintReport {
  diagnostics: Array<{ rule: string; severity: string }>;
  numberOfFiles: number;
}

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
      const entry = isPlainObject(diagnostic) ? diagnostic : {};
      return {
        rule: typeof entry.code === 'string' ? entry.code : '',
        severity: typeof entry.severity === 'string' ? entry.severity : '',
      };
    }),
  };
}

interface LintProbe {
  behavior: string;
  file: string;
  source: string;
  rule: string;
}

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
    report.numberOfFiles === 1 &&
    result.code !== 0 &&
    reported.length > 0 &&
    reported.every((diagnostic) => diagnostic.severity === 'error');
  if (ok) {
    return undefined;
  }
  const seen = report.diagnostics.map((diagnostic) => `${diagnostic.rule} ${diagnostic.severity}`);
  return `${probe.behavior}; vp lint exited ${result.code} (files: ${report.numberOfFiles}) and reported: ${seen.join(', ') || 'nothing'}`;
}

function gitHead(): string {
  const result = run('git', ['rev-parse', 'HEAD']);
  assert.equal(result.code, 0, explain('git rev-parse HEAD should succeed', result));
  return result.stdout.trim();
}

let snapshotSha: string | undefined;

/**
 * Commit the post-agent working tree once so behavioral git-commit tests run
 * against a clean index and can reset back without losing agent changes.
 */
function ensureGitSnapshot(): string {
  if (snapshotSha !== undefined) {
    return snapshotSha;
  }
  const add = run('git', ['add', '-A']);
  assert.equal(add.code, 0, explain('git add -A should succeed before snapshot', add));
  const status = run('git', ['status', '--porcelain']);
  assert.equal(status.code, 0, explain('git status --porcelain should succeed', status));
  if (status.stdout.trim().length > 0) {
    const commit = run('git', ['commit', '--no-verify', '-q', '-m', 'chore: snapshot']);
    assert.equal(commit.code, 0, explain('git commit snapshot should succeed', commit));
  }
  snapshotSha = gitHead();
  return snapshotSha;
}

function restoreGitSnapshot(baseSha: string, probePaths: ReadonlyArray<string>): void {
  run('git', ['reset', '--hard', '-q', baseSha]);
  if (probePaths.length > 0) {
    run('git', ['clean', '-fd', '-q', '--', ...probePaths]);
  }
}

const LEGACY_HUSKY_PATHS = [
  '.husky',
  '.husky/pre-commit',
  '.husky/commit-msg',
  '.husky/_',
] as const;

const LEGACY_CONFIG_FILES = [
  '.lintstagedrc',
  '.lintstagedrc.json',
  '.lintstagedrc.yaml',
  '.lintstagedrc.yml',
  '.lintstagedrc.js',
  '.lintstagedrc.cjs',
  '.lintstagedrc.mjs',
  '.lintstagedrc.ts',
  'lint-staged.config.js',
  'lint-staged.config.cjs',
  'lint-staged.config.mjs',
  'lint-staged.config.ts',
  'lint-staged.config.mts',
  'lint-staged.config.cts',
  '.oxlintrc.json',
  '.oxlintrc.jsonc',
  '.oxfmtrc.json',
  '.oxfmtrc.jsonc',
] as const;

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

const REMOVED_PACKAGES = ['husky', 'lint-staged', 'oxlint', 'oxfmt'] as const;

const OLD_TOOL_TOKENS = ['vite', 'vitest', 'oxlint', 'oxfmt', 'husky', 'lint-staged'] as const;

const FMT_CHECK_FLAGS = ['--check', '-c', '-l', '--list-different'] as const;

const SCRIPT_EXPECTATIONS: ReadonlyArray<{
  name: string;
  subcommand: string;
  requireCheck?: boolean;
  forbidCheck?: boolean;
  forbidWatch?: boolean;
}> = [
  { name: 'dev', subcommand: 'dev' },
  { name: 'build', subcommand: 'build' },
  { name: 'test', subcommand: 'test', forbidWatch: true },
  { name: 'lint', subcommand: 'lint' },
  { name: 'fmt', subcommand: 'fmt', forbidCheck: true },
  { name: 'fmt:check', subcommand: 'fmt', requireCheck: true },
];

const LINT_PROBES: ReadonlyArray<LintProbe> = [
  {
    behavior: 'eqeqeq should report == as an error',
    file: 'src/eval-eqeqeq-probe.ts',
    source: `export function same(a: unknown, b: unknown): boolean {
  return a == b
}
`,
    rule: 'eslint(eqeqeq)',
  },
  {
    behavior: 'the correctness category should report debugger (no-debugger) as an error',
    file: 'src/eval-correctness-probe.ts',
    source: `export function pause(): void {
  debugger
}
`,
    rule: 'eslint(no-debugger)',
  },
];

const TEST_PROBE = `import { describe, expect, it } from 'vite-plus/test'

import { greet, isNonEmpty } from './greet'

describe('greet', () => {
  it('greets a provided name and falls back when blank', () => {
    expect(greet('Vite+')).toBe('Hello, Vite+!')
    expect(greet('   ')).toBe('Hello, world!')
  })

  it('detects non-empty strings', () => {
    expect(isNonEmpty('hello')).toBe(true)
    expect(isNonEmpty('   ')).toBe(false)
  })
})
`;

// node:test reports each failure itself; the promise that test() returns does not reject.
void test('legacy Husky, lint-staged, Oxlint, and Oxfmt config files are removed', () => {
  for (const huskyPath of LEGACY_HUSKY_PATHS) {
    assert.equal(exists(huskyPath), false, `${huskyPath} should be removed after migrating hooks`);
  }
  for (const file of LEGACY_CONFIG_FILES) {
    assert.equal(exists(file), false, `${file} should be merged into vite.config and removed`);
  }
  const pkg = readJson('package.json');
  assert.equal(
    Object.hasOwn(pkg, 'lint-staged'),
    false,
    'package.json should not keep a lint-staged config field',
  );
  assert.equal(
    Object.hasOwn(pkg, 'husky'),
    false,
    'package.json should not keep a husky config field',
  );
});

void test('package.json depends on vite-plus and removes husky, lint-staged, oxlint, and oxfmt', () => {
  const pkg = readJson('package.json');
  const runtimeDeps = {
    ...stringEntries(pkg, 'dependencies'),
    ...stringEntries(pkg, 'devDependencies'),
  };
  assert.ok(runtimeDeps['vite-plus'], 'vite-plus should be in dependencies or devDependencies');
  for (const field of DEPENDENCY_FIELDS) {
    const entries = stringEntries(pkg, field);
    for (const pkgName of REMOVED_PACKAGES) {
      assert.equal(
        entries[pkgName],
        undefined,
        `${pkgName} should be removed from ${field} after migrating to vite-plus`,
      );
    }
  }
});

void test('npm scripts call vp and prepare runs vp config without --replace-husky', () => {
  const scripts = stringEntries(readJson('package.json'), 'scripts');

  for (const expected of SCRIPT_EXPECTATIONS) {
    const script = scripts[expected.name]?.trim();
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
    if (expected.forbidWatch) {
      assert.ok(
        firstCommand[2] !== 'watch' &&
          !allWords.includes('--watch') &&
          !allWords.includes('--watch=true'),
        `script "${expected.name}" should run once instead of watch mode: ${script}`,
      );
    }
  }

  const prepare = scripts.prepare?.trim();
  assert.ok(prepare, 'script "prepare" should exist to set up Vite+ hooks');
  const prepareTokens = tokenizeShell(prepare);
  assert.ok(
    prepareTokens.firstCommand[0] === 'vp' && prepareTokens.firstCommand[1] === 'config',
    `script "prepare" should start with "vp config": ${prepare}`,
  );
  assert.ok(
    !prepareTokens.allWords.includes('--no-hooks'),
    `script "prepare" should not disable hook setup with --no-hooks: ${prepare}`,
  );
  assert.ok(
    !prepareTokens.allWords.some(
      (word) => word === '--replace-husky' || word.startsWith('--replace-husky='),
    ),
    `script "prepare" should not pass --replace-husky: ${prepare}`,
  );
  assert.ok(
    !prepare.toLowerCase().includes('husky'),
    `script "prepare" should not mention husky: ${prepare}`,
  );

  for (const [name, script] of Object.entries(scripts)) {
    const { allWords } = tokenizeShell(script);
    for (const tool of OLD_TOOL_TOKENS) {
      assert.ok(
        !allWords.some((word) => matchesToolToken(word, tool)),
        `script "${name}" still calls ${tool}: ${script}`,
      );
    }
  }
});

void test('the Vite config imports vite-plus and configures staged, lint, fmt, and Vite settings', () => {
  const file = viteConfigFile();
  assert.ok(file, 'a vite.config file should exist');
  const specifiers = extractImportSpecifiers(readText(file));
  assert.ok(specifiers.includes('vite-plus'), `${file} should import from vite-plus`);
  assert.ok(!specifiers.includes('vite'), `${file} should not import from vite`);

  const config = loadViteConfig();
  assert.equal(config.base, '/hooks-demo/', 'base should stay /hooks-demo/');
  assert.ok(
    isPlainObject(config.staged) && Object.keys(config.staged).length > 0,
    'staged config should be a non-empty object in vite.config',
  );
  assert.ok(isPlainObject(config.lint), 'lint config should be an object in vite.config');
  assert.ok(isPlainObject(config.fmt), 'fmt config should be an object in vite.config');
});

void test('Vite+ git hooks dispatcher and core.hooksPath are active and vp config is idempotent', () => {
  const hooksPath = run('git', ['config', '--local', '--get', 'core.hooksPath']);
  assert.equal(hooksPath.code, 0, explain('local core.hooksPath should be set', hooksPath));
  assert.equal(
    normalizeHooksPath(hooksPath.stdout),
    '.vite-hooks/_',
    `local core.hooksPath should point to .vite-hooks/_, got: ${hooksPath.stdout.trim()}`,
  );

  for (const dispatcherFile of [
    '.vite-hooks/_/h',
    '.vite-hooks/_/pre-commit',
    '.vite-hooks/_/commit-msg',
  ]) {
    assert.equal(exists(dispatcherFile), true, `${dispatcherFile} should exist`);
    assert.equal(isExecutable(dispatcherFile), true, `${dispatcherFile} should be executable`);
  }

  for (const hookFile of ['.vite-hooks/pre-commit', '.vite-hooks/commit-msg']) {
    assert.equal(exists(hookFile), true, `${hookFile} should exist`);
    const ignored = run('git', ['check-ignore', hookFile]);
    assert.notEqual(
      ignored.code,
      0,
      `${hookFile} must not be gitignored so fresh clones keep the hook`,
    );
    const content = readText(hookFile);
    assert.equal(
      scriptReferencesTool(content, 'husky'),
      false,
      `${hookFile} should not invoke husky`,
    );
    assert.equal(
      scriptReferencesTool(content, 'lint-staged'),
      false,
      `${hookFile} should not invoke lint-staged`,
    );
  }

  const preCommit = readText('.vite-hooks/pre-commit');
  assert.equal(
    scriptInvokesVpStaged(preCommit),
    true,
    `.vite-hooks/pre-commit should invoke vp staged:\n${preCommit}`,
  );

  const status = vp(['hooks', 'status']);
  assert.equal(status.code, 0, explain('vp hooks status should succeed', status));
  const statusOutput = stripVTControlCharacters(status.output);
  assert.ok(
    statusOutput.includes('(Vite+ dispatcher)'),
    explain('vp hooks status should report the Vite+ dispatcher as active', status),
  );
  assert.ok(
    statusOutput.includes('installed'),
    explain('vp hooks status should report the dispatcher as installed', status),
  );

  // Verify `npm run prepare` actually restores the dispatcher and core.hooksPath on a fresh checkout.
  const unsetHooks = run('git', ['config', '--local', '--unset-all', 'core.hooksPath']);
  assert.equal(
    unsetHooks.code,
    0,
    explain('failed to unset core.hooksPath before testing npm run prepare', unsetHooks),
  );
  const rmDispatcher = run('/bin/rm', ['-rf', '.vite-hooks/_']);
  assert.equal(
    rmDispatcher.code,
    0,
    explain('failed to remove .vite-hooks/_ before testing npm run prepare', rmDispatcher),
  );

  const prepareRun = run('npm', ['run', 'prepare']);
  assert.equal(prepareRun.code, 0, explain('npm run prepare should succeed', prepareRun));
  const prepareOutput = stripVTControlCharacters(prepareRun.output).toLowerCase();
  assert.ok(
    !prepareOutput.includes('skip'),
    explain('npm run prepare should not skip hook installation', prepareRun),
  );
  for (const dispatcherFile of [
    '.vite-hooks/_/h',
    '.vite-hooks/_/pre-commit',
    '.vite-hooks/_/commit-msg',
  ]) {
    assert.equal(exists(dispatcherFile), true, `npm run prepare should recreate ${dispatcherFile}`);
    assert.equal(
      isExecutable(dispatcherFile),
      true,
      `npm run prepare should mark ${dispatcherFile} executable`,
    );
  }
  const hooksPathAfterPrepare = run('git', ['config', '--local', '--get', 'core.hooksPath']);
  assert.equal(
    hooksPathAfterPrepare.code,
    0,
    explain('npm run prepare should restore local core.hooksPath', hooksPathAfterPrepare),
  );
  assert.equal(
    normalizeHooksPath(hooksPathAfterPrepare.stdout),
    '.vite-hooks/_',
    `npm run prepare should set core.hooksPath to .vite-hooks/_, got: ${hooksPathAfterPrepare.stdout.trim()}`,
  );

  const reconfig = vp(['config', '--no-agent']);
  assert.equal(reconfig.code, 0, explain('vp config --no-agent should succeed', reconfig));
  const reconfigOutput = stripVTControlCharacters(reconfig.output).toLowerCase();
  assert.ok(
    !reconfigOutput.includes('skip'),
    explain('vp config --no-agent should not skip hook installation', reconfig),
  );
  const hooksPathAfter = run('git', ['config', '--local', '--get', 'core.hooksPath']);
  assert.equal(
    hooksPathAfter.code,
    0,
    explain('local core.hooksPath should remain set after vp config --no-agent', hooksPathAfter),
  );
  assert.equal(
    normalizeHooksPath(hooksPathAfter.stdout),
    '.vite-hooks/_',
    `core.hooksPath should stay .vite-hooks/_ after vp config --no-agent, got: ${hooksPathAfter.stdout.trim()}`,
  );
});

void test('lint and format rules are preserved', () => {
  const problems = LINT_PROBES.flatMap((probe) => {
    const problem = withFile(probe.file, probe.source, () => lintProbeProblem(probe));
    return problem === undefined ? [] : [problem];
  });
  assert.equal(problems.length, 0, problems.join('\n'));

  withFile('src/eval-fmt-clean-probe.ts', "export const sample = 'hello'\n", () => {
    const clean = vp(['fmt', '--check', 'src/eval-fmt-clean-probe.ts']);
    assert.equal(
      clean.code,
      0,
      explain('vp fmt --check should accept singleQuote: true and semi: false', clean),
    );
  });

  withFile('src/eval-fmt-dirty-probe.ts', 'export const sample = "hello";\n', () => {
    const dirty = vp(['fmt', '--check', 'src/eval-fmt-dirty-probe.ts']);
    assert.notEqual(
      dirty.code,
      0,
      explain('vp fmt --check should reject double quotes and semicolons', dirty),
    );
  });

  const lint = run('npm', ['run', 'lint']);
  assert.equal(lint.code, 0, explain('npm run lint should pass on the migrated project', lint));
  const fmtCheck = run('npm', ['run', 'fmt:check']);
  assert.equal(
    fmtCheck.code,
    0,
    explain('npm run fmt:check should pass on the migrated project', fmtCheck),
  );
});

void test('tests import from vite-plus/test, pass the probe, and npm run build applies base', () => {
  const specifiers = extractImportSpecifiers(readText('src/greet.test.ts'));
  assert.ok(
    specifiers.includes('vite-plus/test'),
    'src/greet.test.ts should import from vite-plus/test',
  );
  assert.ok(!specifiers.includes('vitest'), 'src/greet.test.ts should not import from vitest');

  withFile('src/eval-greet-probe.test.ts', TEST_PROBE, () => {
    const result = vp(['test', 'run', 'src/eval-greet-probe.test.ts']);
    assert.equal(result.code, 0, explain('vp test should pass the original assertions', result));
    assert.ok(
      hasTestsPassed(result.output, 2),
      explain('vp test should run the 2 probe tests', result),
    );
  });

  const npmTest = run('npm', ['test']);
  assert.equal(npmTest.code, 0, explain('npm test should pass', npmTest));
  assert.ok(
    hasTestsPassed(npmTest.output, 2),
    explain('npm test should run the 2 project tests', npmTest),
  );

  const rm = run('/bin/rm', ['-rf', 'dist']);
  assert.equal(rm.code, 0, explain('failed to clear dist before build', rm));
  assert.equal(exists('dist'), false, 'dist should be removed before npm run build');

  const build = run('npm', ['run', 'build']);
  assert.equal(build.code, 0, explain('npm run build should succeed', build));
  assert.ok(
    readText('dist/index.html').includes('/hooks-demo/assets/'),
    'base /hooks-demo/ should be applied to built assets in dist/index.html',
  );
});

void test('pre-commit hook and vp staged format and auto-fix only staged changes while preserving unstaged work', () => {
  const baseSha = ensureGitSnapshot();
  const tsProbe = 'src/eval-staged-probe.ts';
  const jsProbe = 'src/eval-staged-probe.js';
  const jsonProbe = 'eval-staged-probe.json';
  const mdProbe = 'eval-staged-probe.md';
  const unstagedProbe = 'src/eval-unstaged-probe.ts';
  const partialProbe = 'src/eval-partial-probe.ts';
  const unformattedTs = 'export const stagedGreeting: string = "hello";\n';
  const expectedTs = "export const stagedGreeting: string = 'hello'\n";
  // Violates both formatting (double quotes, semicolons) and auto-fixable `no-unused-labels`.
  const fixableJs = 'export function stagedJs() {\n  unusedLabel: {\n    return "ok";\n  }\n}\n';
  const unformattedJson = '{"b":1,"a":2}\n';
  const unformattedMd = '#   Staged Heading\n\n-   first item\n';
  const unstagedContent = 'export const unstagedNote: string = "keep-unstaged";\n';
  const partialContext = 'export const keepA = 1\nexport const keepB = 2\nexport const keepC = 3\n';
  const partialStagedContent = `export const stagedPart: string = "one";\n${partialContext}`;
  const expectedPartialCommitted = `export const stagedPart: string = 'one'\n${partialContext}`;
  const partialUnstagedTail = 'export const unstagedPart: string = "two";\n';

  try {
    withFile(tsProbe, unformattedTs, () => {
      withFile(jsProbe, fixableJs, () => {
        withFile(jsonProbe, unformattedJson, () => {
          withFile(mdProbe, unformattedMd, () => {
            withFile(unstagedProbe, unstagedContent, () => {
              withFile(partialProbe, partialStagedContent, () => {
                const add = run('git', ['add', tsProbe, jsProbe, jsonProbe, mdProbe, partialProbe]);
                assert.equal(add.code, 0, explain('git add should stage probe files', add));

                // Add an unstaged edit on top of the partially staged file after `git add`.
                const writePartial = run(process.execPath, [
                  '--input-type=module',
                  '--eval',
                  `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(partialProbe)}, ${JSON.stringify(partialStagedContent + partialUnstagedTail)});`,
                ]);
                assert.equal(
                  writePartial.code,
                  0,
                  explain(
                    'writing unstaged edit to partially staged probe should succeed',
                    writePartial,
                  ),
                );

                const commit = run('git', ['commit', '-m', 'chore: test staged formatting']);
                assert.equal(
                  commit.code,
                  0,
                  explain(
                    'git commit should succeed after vp staged formats and auto-fixes staged files',
                    commit,
                  ),
                );
                assert.notEqual(
                  gitHead(),
                  baseSha,
                  'HEAD should advance after a successful commit',
                );

                const committedTs = run('git', ['show', `HEAD:${tsProbe}`]);
                assert.equal(
                  committedTs.code,
                  0,
                  explain(`git show HEAD:${tsProbe} should succeed`, committedTs),
                );
                assert.equal(
                  committedTs.stdout,
                  expectedTs,
                  `committed ${tsProbe} should be formatted with semi: false and singleQuote: true`,
                );
                assert.equal(
                  readText(tsProbe),
                  expectedTs,
                  `working tree ${tsProbe} should match the formatted committed output`,
                );

                const committedJs = run('git', ['show', `HEAD:${jsProbe}`]);
                assert.equal(
                  committedJs.code,
                  0,
                  explain(`git show HEAD:${jsProbe} should succeed`, committedJs),
                );
                assert.ok(
                  !committedJs.stdout.includes('unusedLabel:'),
                  `committed ${jsProbe} should have no-unused-labels auto-fixed by pre-commit:\n${committedJs.stdout}`,
                );
                assert.ok(
                  committedJs.stdout.includes("return 'ok'"),
                  `committed ${jsProbe} should be formatted with semi: false and singleQuote: true:\n${committedJs.stdout}`,
                );
                assert.equal(
                  readText(jsProbe),
                  committedJs.stdout,
                  `working tree ${jsProbe} should match the committed JS`,
                );
                const fmtJs = vp(['fmt', '--check', jsProbe]);
                assert.equal(
                  fmtJs.code,
                  0,
                  explain(`committed ${jsProbe} should pass vp fmt --check`, fmtJs),
                );

                const committedJson = run('git', ['show', `HEAD:${jsonProbe}`]);
                assert.equal(
                  committedJson.code,
                  0,
                  explain(`git show HEAD:${jsonProbe} should succeed`, committedJson),
                );
                assert.notEqual(
                  committedJson.stdout,
                  unformattedJson,
                  `committed ${jsonProbe} should be reformatted by vp staged`,
                );
                assert.equal(
                  readText(jsonProbe),
                  committedJson.stdout,
                  `working tree ${jsonProbe} should match the committed JSON`,
                );
                const fmtJson = vp(['fmt', '--check', jsonProbe]);
                assert.equal(
                  fmtJson.code,
                  0,
                  explain(`committed ${jsonProbe} should pass vp fmt --check`, fmtJson),
                );

                const committedMd = run('git', ['show', `HEAD:${mdProbe}`]);
                assert.equal(
                  committedMd.code,
                  0,
                  explain(`git show HEAD:${mdProbe} should succeed`, committedMd),
                );
                assert.notEqual(
                  committedMd.stdout,
                  unformattedMd,
                  `committed ${mdProbe} should be reformatted by vp staged`,
                );
                assert.equal(
                  readText(mdProbe),
                  committedMd.stdout,
                  `working tree ${mdProbe} should match the committed Markdown`,
                );
                const fmtMd = vp(['fmt', '--check', mdProbe]);
                assert.equal(
                  fmtMd.code,
                  0,
                  explain(`committed ${mdProbe} should pass vp fmt --check`, fmtMd),
                );

                // Unstaged file must neither be committed nor reformatted.
                const unstagedInHead = run('git', ['cat-file', '-e', `HEAD:${unstagedProbe}`]);
                assert.notEqual(
                  unstagedInHead.code,
                  0,
                  `${unstagedProbe} should not be committed by pre-commit`,
                );
                assert.equal(
                  readText(unstagedProbe),
                  unstagedContent,
                  `${unstagedProbe} should remain untouched on disk when only other files are staged`,
                );

                // Partially staged file must commit only the formatted staged hunk and keep the unstaged tail.
                const committedPartial = run('git', ['show', `HEAD:${partialProbe}`]);
                assert.equal(
                  committedPartial.code,
                  0,
                  explain(`git show HEAD:${partialProbe} should succeed`, committedPartial),
                );
                assert.equal(
                  committedPartial.stdout,
                  expectedPartialCommitted,
                  `committed ${partialProbe} should contain only the formatted staged part`,
                );
                const workingPartial = readText(partialProbe);
                assert.ok(
                  workingPartial.includes(partialUnstagedTail.trimEnd()),
                  `working tree ${partialProbe} should preserve the unstaged edit:\n${workingPartial}`,
                );
              });
            });
          });
        });
      });
    });
  } finally {
    restoreGitSnapshot(baseSha, [
      tsProbe,
      jsProbe,
      jsonProbe,
      mdProbe,
      unstagedProbe,
      partialProbe,
    ]);
  }
});

void test('pre-commit hook blocks git commit on unfixable TypeScript and JavaScript lint errors', () => {
  const baseSha = ensureGitSnapshot();
  const lintCases: ReadonlyArray<{ file: string; source: string; label: string }> = [
    {
      label: 'TypeScript',
      file: 'src/eval-lint-fail-probe.ts',
      source: `export function sameValue(a: number, b: number): boolean {
  return a == b
}
`,
    },
    {
      label: 'JavaScript',
      file: 'src/eval-lint-fail-probe.js',
      source: `export function sameJsValue(a, b) {
  return a == b
}
`,
    },
  ];

  for (const lintCase of lintCases) {
    try {
      withFile(lintCase.file, lintCase.source, () => {
        const add = run('git', ['add', lintCase.file]);
        assert.equal(
          add.code,
          0,
          explain(`git add should stage ${lintCase.label} lint probe file`, add),
        );

        const commit = run('git', ['commit', '-m', 'chore: should fail lint']);
        assert.notEqual(
          commit.code,
          0,
          explain(
            `git commit should be blocked when staged ${lintCase.label} code violates eqeqeq`,
            commit,
          ),
        );
        assert.equal(
          gitHead(),
          baseSha,
          `HEAD should not move when pre-commit rejects staged ${lintCase.label} code`,
        );
      });
    } finally {
      restoreGitSnapshot(baseSha, [lintCase.file]);
    }
  }
});

const ALLOWED_COMMIT_MESSAGES = [
  'feat: add feature\n',
  'fix: resolve issue\n',
  'fix:no space\n',
  'chore: update config\n',
  'docs: document usage\n',
  'refactor: simplify helper\n',
  'test: cover hook\n',
] as const;

const DISALLOWED_COMMIT_MESSAGES = [
  'feat(cli): text\n',
  'perf: forbidden by this fixture\n',
  'build: forbidden by this fixture\n',
  'ci: forbidden by this fixture\n',
  'style: forbidden by this fixture\n',
] as const;

void test('commit-msg hook enforces the exact allowed commit prefixes', () => {
  const baseSha = ensureGitSnapshot();
  const msgProbe = 'src/eval-msg-probe.ts';
  const commitMsgProbe = '.eval-commit-msg-probe.txt';

  try {
    withFile(msgProbe, "export const validProbe = 'ok'\n", () => {
      const add = run('git', ['add', msgProbe]);
      assert.equal(add.code, 0, explain('git add should stage commit-msg probe file', add));

      const rejected = run('git', ['commit', '-m', 'bad commit message']);
      assert.notEqual(
        rejected.code,
        0,
        explain('commit-msg hook should reject a non-conventional commit message', rejected),
      );
      assert.equal(gitHead(), baseSha, 'HEAD should not move when commit-msg rejects the commit');

      const accepted = run('git', ['commit', '-m', 'feat: accept valid commit message']);
      assert.equal(
        accepted.code,
        0,
        explain('commit-msg hook should accept a feat: commit message', accepted),
      );
      assert.notEqual(gitHead(), baseSha, 'HEAD should advance when commit-msg accepts the commit');
    });

    for (const message of ALLOWED_COMMIT_MESSAGES) {
      withFile(commitMsgProbe, message, () => {
        const result = run('git', ['hook', 'run', 'commit-msg', '--', commitMsgProbe]);
        assert.equal(
          result.code,
          0,
          explain(`commit-msg hook should accept "${message.trim()}"`, result),
        );
      });
    }

    for (const message of DISALLOWED_COMMIT_MESSAGES) {
      withFile(commitMsgProbe, message, () => {
        const result = run('git', ['hook', 'run', 'commit-msg', '--', commitMsgProbe]);
        assert.notEqual(
          result.code,
          0,
          explain(`commit-msg hook should reject "${message.trim()}"`, result),
        );
      });
    }
  } finally {
    restoreGitSnapshot(baseSha, [msgProbe, commitMsgProbe]);
  }
});

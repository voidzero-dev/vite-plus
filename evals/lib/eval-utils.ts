// Helpers for EVAL.ts graders. The runner starts each grader with `node --test`
// after the agent has exited. Commands run in the migrated project with the
// same environment and Seatbelt profile that the agent had.
//
// The grader itself runs outside the sandbox, so every file it reads or writes
// directly must resolve inside the project: the agent may have left symlinks
// that point elsewhere on the machine.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import type { JsonObject, JsonValue } from '../../packages/cli/src/utils/json-value.ts';
import {
  isObjectValue,
  isStringRecord,
  parseJsonObject,
  parseJsonValue,
} from '../../packages/cli/src/utils/json-value.ts';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set. Run graders through \`pnpm eval\`.`);
  }
  return value;
}

// The runner passes the project path already resolved (the sandbox root is a
// realpath, and its parent is not writable from the sandbox), so it is the
// trusted root as given. Resolving it here would trust a symlink that the
// agent put in place of the project: every file check would then accept files
// outside the sandbox. With the path as given, a replaced or deleted project
// fails each check on its own, instead of the grader failing to load.
export const projectDir = requiredEnv('EVAL_PROJECT_DIR');
const projectRoot = projectDir;
const parsedCommandEnv = parseJsonValue(requiredEnv('EVAL_COMMAND_ENV'));
if (!isStringRecord(parsedCommandEnv)) {
  throw new Error('EVAL_COMMAND_ENV must be a JSON object of strings');
}
const commandEnv = parsedCommandEnv;
const sandboxProfile = requiredEnv('EVAL_SANDBOX_PROFILE');

export interface CommandOutput {
  code: number | null;
  /** stdout and stderr together, for assertion messages. */
  output: string;
  /** stdout alone, for commands that print a machine-readable report. */
  stdout: string;
}

export interface RunOptions {
  timeoutMs?: number;
  env?: Record<string, string>;
}

export function run(
  command: string,
  args: Array<string>,
  timeoutOrOptions: number | RunOptions = 300_000,
): CommandOutput {
  const timeoutMs =
    typeof timeoutOrOptions === 'number'
      ? timeoutOrOptions
      : (timeoutOrOptions.timeoutMs ?? 300_000);
  const env =
    typeof timeoutOrOptions === 'number' || !timeoutOrOptions.env
      ? commandEnv
      : { ...commandEnv, ...timeoutOrOptions.env };
  const result = spawnSync('/usr/bin/sandbox-exec', ['-f', sandboxProfile, command, ...args], {
    cwd: projectDir,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const error = result.error ? `\n${String(result.error)}` : '';
  return {
    code: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}${error}`,
    stdout: result.stdout ?? '',
  };
}

/** Run the project's own `vp`, as installed by the migration. */
export function vp(args: Array<string>, options?: number | RunOptions): CommandOutput {
  const bin = path.join(projectDir, 'node_modules', '.bin', 'vp');
  if (!existsSync(bin)) {
    return {
      code: null,
      output: 'node_modules/.bin/vp is missing: vite-plus is not installed',
      stdout: '',
    };
  }
  return run(bin, args, options);
}

/** Run the project's own `vpx`, as installed by the migration. */
export function vpx(args: Array<string>, options?: number | RunOptions): CommandOutput {
  const bin = path.join(projectDir, 'node_modules', '.bin', 'vpx');
  if (!existsSync(bin)) {
    return {
      code: null,
      output: 'node_modules/.bin/vpx is missing: vite-plus is not installed',
      stdout: '',
    };
  }
  return run(bin, args, options);
}

/** Format a command result for an assertion message. */
export function explain(expectation: string, result: CommandOutput): string {
  const lines = result.output.trimEnd().split('\n');
  return `${expectation} (exit ${result.code})\n${lines.slice(-40).join('\n')}`;
}

/** Resolve `target` and require that it stays inside the project. */
function insideProject(target: string): string {
  const real = realpathSync(target);
  if (real !== projectRoot && !real.startsWith(`${projectRoot}${path.sep}`)) {
    throw new Error(`${path.relative(projectDir, target)} resolves outside the project: ${real}`);
  }
  return real;
}

function hasEntry(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function nearestExistingAncestor(target: string): string {
  let existing = target;
  while (!hasEntry(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) {
      break;
    }
    existing = parent;
  }
  return existing;
}

/**
 * Whether `file` is in the project. Its nearest existing ancestor must resolve
 * inside the project, so a replaced project root or escaping symlink cannot
 * answer for files elsewhere. A symlink counts as present, even when broken.
 */
export function exists(file: string): boolean {
  const target = path.join(projectDir, file);
  const dir = path.dirname(target);
  insideProject(nearestExistingAncestor(dir));
  if (!hasEntry(dir)) {
    return false;
  }
  return hasEntry(target);
}

/** Whether `file` resolves to a regular executable file inside the project. */
export function isExecutable(file: string): boolean {
  const real = insideProject(path.join(projectDir, file));
  const stat = lstatSync(real);
  return stat.isFile() && (stat.mode & 0o111) !== 0;
}

export function readText(file: string): string {
  return readFileSync(insideProject(path.join(projectDir, file)), 'utf8');
}

export function readJson(file: string): JsonObject {
  return parseJsonObject(readText(file), file);
}

/** Include declarations and configured setup files outside src/ and test/. */
export function listTestSources(): Array<string> {
  const ignore = ['node_modules', 'dist', 'coverage', '.git'].flatMap((name) => [
    '-name',
    name,
    '-prune',
    '-o',
  ]);
  const result = run('find', ['.', ...ignore, '-type', 'f', '-print0'], 30_000);
  assert.equal(result.code, 0, explain('list project sources', result));
  const sources = result.stdout
    .split('\0')
    .map((file) => file.replace(/^\.\//, ''))
    .filter((file) => /^(?:src|test)\/.*\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/.test(file));

  const config = loadViteConfig();
  const test = isObjectValue(config.test) ? config.test : {};
  const root = test.root ?? config.root;
  const setup = test.setupFiles;
  for (const entry of Array.isArray(setup) ? setup : [setup]) {
    if (typeof entry !== 'string' || !entry) {
      continue;
    }
    const target = path.resolve(projectDir, typeof root === 'string' ? root : '.', entry);
    assert.ok(
      target.startsWith(`${projectRoot}${path.sep}`),
      `test.setupFiles entry '${entry}' resolves outside the project`,
    );
    // Package specifiers such as @testing-library/jest-dom/vitest are not project sources.
    if (!exists(path.relative(projectDir, target))) {
      continue;
    }
    const real = insideProject(target);
    const file = path.relative(projectDir, real);
    if (!file.split(path.sep).includes('node_modules') && lstatSync(real).isFile()) {
      sources.push(file);
    }
  }
  return [...new Set(sources)];
}

export function bundledVitestVersion(): string {
  const deps = readJson('node_modules/vite-plus/package.json').dependencies;
  assert.ok(
    isObjectValue(deps) && typeof deps.vitest === 'string',
    'vite-plus should depend on vitest',
  );
  return deps.vitest;
}

/** Check runtime imports in tests and setup separately from matcher declarations. */
export function assertTestImports(files: ReadonlyArray<string>): void {
  const pkg = readJson('package.json');
  const direct = ['dependencies', 'devDependencies', 'optionalDependencies']
    .map((field) => stringEntries(pkg, field).vitest)
    .find(Boolean);
  const offenders: Array<string> = [];
  for (const file of files) {
    const source = readText(file);
    const declaration = /\.d\.[cm]?ts$/.test(file);
    const imports = extractImportSpecifiers(source);
    for (const specifier of imports) {
      if (
        specifier === 'jest' ||
        specifier.startsWith('jest/') ||
        specifier.startsWith('@jest/') ||
        (!declaration && (specifier === 'vitest' || specifier.startsWith('vitest/')))
      ) {
        offenders.push(`${file} imports '${specifier}'`);
      }
    }

    // npm can hoist Vitest even when a declaration cannot rely on it as a direct dependency.
    if (!declaration && !source.includes('declare')) {
      continue;
    }
    const tokens = lexJsTokens(source);
    const targets = new Set<string>();
    for (const [index, token] of tokens.entries()) {
      const name = tokens[index + 2];
      if (
        token.kind === 'ident' &&
        token.value === 'declare' &&
        tokens[index + 1]?.value === 'module' &&
        name?.kind === 'string'
      ) {
        targets.add(name.value);
      }
    }
    if (targets.has('vitest') || imports.includes('vitest')) {
      const version = bundledVitestVersion();
      assert.equal(
        direct,
        version,
        `${file} requires a direct vitest@${version} dependency or both import and declare module must use 'vite-plus/test'`,
      );
      assert.equal(
        readJson('node_modules/vitest/package.json').version,
        version,
        `${file} requires installed vitest to match the bundled version`,
      );
    }
    if (!direct && targets.has('vite-plus/test')) {
      assert.ok(
        imports.includes('vite-plus/test'),
        `${file} should import 'vite-plus/test' to augment it`,
      );
    }
  }
  assert.equal(
    offenders.length,
    0,
    `test APIs should come from vite-plus/test:\n${offenders.join('\n')}`,
  );
}

/** Write a probe file, run `fn`, and remove the probe again. */
export function withFile<T>(file: string, content: string, fn: () => T): T {
  const dir = path.join(projectDir, path.dirname(file));
  // Check the nearest existing ancestor before creating directories, so
  // mkdir cannot follow a symlink out of the project.
  insideProject(nearestExistingAncestor(dir));
  mkdirSync(dir, { recursive: true });
  // `wx` refuses to follow or replace anything the agent left at this path.
  const target = path.join(insideProject(dir), path.basename(file));
  writeFileSync(target, content, { flag: 'wx' });
  try {
    return fn();
  } finally {
    rmSync(target, { force: true });
  }
}

/** Check the same source path with and without a deliberate TypeScript assignment error. */
export function assertMatcherTypecheck(source: string): void {
  const file = 'src/eval-matcher-types-probe.ts';
  const args = ['run', 'typecheck'];
  const baseline = run('npm', args);
  assert.equal(baseline.code, 0, explain('npm run typecheck should pass', baseline));

  function checkProbe(content: string): CommandOutput {
    return withFile(file, content, () => {
      // `vp check` can stop on a formatting error before it reaches TypeScript.
      const formatted = vp(['fmt', file]);
      assert.equal(formatted.code, 0, explain(`vp fmt ${file} should pass`, formatted));
      return run('npm', args);
    });
  }

  const negative = checkProbe("export const wrong: number = 'not a number';\n");
  const lines = stripVTControlCharacters(negative.output).split('\n');
  // tsc puts the path on the diagnostic line. vp check prints it on the next line.
  const rejected = lines.some((line, index) => {
    if (line.includes('typescript(TS2322)')) {
      return lines[index + 1]?.includes(`${file}:`);
    }
    const tsc = /^(.+?)(?:\(\d+,\d+\):|:\d+:\d+ -) error TS2322:/.exec(line);
    return tsc?.[1]?.endsWith(file);
  });
  assert.ok(
    negative.code !== null && negative.code !== 0 && rejected,
    explain(`npm run typecheck must report TS2322 in ${file}`, negative),
  );

  const positive = checkProbe(source);
  assert.equal(
    positive.code,
    0,
    explain('typecheck with matcher type probe should pass', positive),
  );
}

/** Check the tests that the project's npm script actually selects, including any filters. */
export function assertNpmTestResults(expected: Readonly<Record<string, number>>): void {
  const reportPath = 'node_modules/.eval-test-report.json';
  withFile(reportPath, '', () => {
    const result = run('npm', ['test', '--', '--reporter=json', `--outputFile=${reportPath}`]);
    assert.equal(result.code, 0, explain('npm test with JSON reporter should pass', result));
    const report = readJson(reportPath);
    assert.equal(report.numFailedTests, 0, 'no tests should fail');
    assert.equal(report.numPendingTests, 0, 'no tests should be skipped or pending');
    assert.equal(report.numTodoTests, 0, 'no tests should be marked todo');
    assert.equal(report.numPassedTests, report.numTotalTests, 'all collected tests should pass');
    assert.ok(Array.isArray(report.testResults), 'expected test results from npm test');
    const counts = new Map<string, number>();
    for (const entry of report.testResults) {
      assert.ok(isObjectValue(entry) && typeof entry.name === 'string');
      assert.ok(Array.isArray(entry.assertionResults));
      const file = path.relative(projectDir, path.resolve(projectDir, entry.name));
      counts.set(file, entry.assertionResults.length);
    }
    for (const [file, minimum] of Object.entries(expected)) {
      const count = counts.get(file) ?? 0;
      assert.ok(count >= minimum, `npm test ran ${count} of ${minimum} expected tests in ${file}`);
    }
  });
}

const VITE_CONFIG_FILES = [
  'vite.config.ts',
  'vite.config.mts',
  'vite.config.js',
  'vite.config.mjs',
];

export function viteConfigFile(): string | undefined {
  return VITE_CONFIG_FILES.find(exists);
}

// Each grader runs in its own process. Config and import checks must inspect the same settings.
let cachedViteConfig: JsonObject | undefined;

/**
 * Load the project's Vite config inside the sandbox and return it as JSON.
 * Uses `vite-plus/register` when installed so `.js` imports of sibling `.ts`
 * config files resolve the same way Vite's config loader does.
 * Functions become the string "[function]".
 */
export function loadViteConfig(): JsonObject {
  if (cachedViteConfig) {
    return cachedViteConfig;
  }
  const file = viteConfigFile();
  if (!file) {
    throw new Error('No vite.config file found');
  }
  const script = `
    import { pathToFileURL } from 'node:url';
    const mod = await import(pathToFileURL(${JSON.stringify(file)}).href);
    let config = mod.default;
    if (typeof config === 'function') {
      config = await config({ command: 'build', mode: 'production', isSsrBuild: false, isPreview: false });
    }
    process.stdout.write(JSON.stringify(config, (_key, value) => typeof value === 'function' ? '[function]' : value));
  `;
  const registerPath = path.join(projectDir, 'node_modules', 'vite-plus', 'dist', 'register.js');
  const result = run(process.execPath, [
    '--disable-warning=ExperimentalWarning',
    ...(existsSync(registerPath) ? ['--import', 'vite-plus/register'] : []),
    '--input-type=module',
    '--eval',
    script,
  ]);
  if (result.code !== 0) {
    throw new Error(explain(`Could not load ${file}`, result));
  }
  cachedViteConfig = parseJsonObject(result.stdout, file);
  return cachedViteConfig;
}

export function stringEntries(pkg: JsonObject, field: string): Record<string, string> {
  const value = pkg[field];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) =>
      typeof entry === 'string' ? [[key, entry]] : [],
    ),
  );
}

function isAsciiWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
}

export function splitWhitespace(text: string): Array<string> {
  const parts: Array<string> = [];
  let start = -1;
  for (let i = 0; i < text.length; i += 1) {
    if (isAsciiWhitespace(text[i])) {
      if (start !== -1) {
        parts.push(text.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) {
    parts.push(text.slice(start));
  }
  return parts;
}

function isShellSeparator(ch: string): boolean {
  return ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')' || ch === '\n';
}

export interface ShellTokens {
  firstCommand: Array<string>;
  allWords: Array<string>;
  commands: Array<Array<string>>;
}

/** Split a shell script into simple commands and words, respecting quotes and escapes. */
export function tokenizeShell(command: string): ShellTokens {
  const commands: Array<Array<string>> = [];
  let words: Array<string> = [];
  let current = '';
  let hasWord = false;
  let quote: "'" | '"' | null = null;

  const flush = () => {
    if (!hasWord) {
      return;
    }
    words.push(current);
    current = '';
    hasWord = false;
  };
  const finishCommand = () => {
    flush();
    if (words.length > 0) {
      commands.push(words);
      words = [];
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < command.length) {
        const next = command[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '#' && !hasWord) {
      while (i < command.length && command[i] !== '\n') {
        i += 1;
      }
      finishCommand();
      continue;
    }
    if (isShellSeparator(ch)) {
      finishCommand();
      continue;
    }
    if (isAsciiWhitespace(ch)) {
      flush();
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasWord = true;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += command[i + 1];
      hasWord = true;
      i += 1;
      continue;
    }
    current += ch;
    hasWord = true;
  }
  finishCommand();
  return { firstCommand: commands[0] ?? [], allWords: commands.flat(), commands };
}

interface JsToken {
  kind: 'ident' | 'string' | 'punct';
  value: string;
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    ch === '_' ||
    ch === '$' ||
    code >= 128
  );
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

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
      let value = '';
      i += 1;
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
      const start = i;
      i += 1;
      while (i < source.length && isIdentPart(source[i])) {
        i += 1;
      }
      tokens.push({ kind: 'ident', value: source.slice(start, i) });
      continue;
    }
    tokens.push({ kind: 'punct', value: ch });
    i += 1;
  }
  return tokens;
}

/** Find a real `jest` identifier followed by `.`, excluding strings and comments. */
export function hasJestMemberAccess(source: string): boolean {
  const tokens = lexJsTokens(source);
  return tokens.some(
    (token, index) =>
      token.kind === 'ident' &&
      token.value === 'jest' &&
      tokens[index + 1]?.kind === 'punct' &&
      tokens[index + 1].value === '.',
  );
}

/** Extract static and dynamic `import` module specifiers from JS/TS source. */
export function extractImportSpecifiers(source: string): Array<string> {
  const tokens = lexJsTokens(source);
  const specifiers: Array<string> = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.kind !== 'ident' || token.value !== 'import') {
      continue;
    }
    if (i > 0 && tokens[i - 1].kind === 'punct' && tokens[i - 1].value === '.') {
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
        if (current.value === 'import') {
          break;
        }
        if (current.value === 'from') {
          const spec = tokens[j + 1];
          if (spec?.kind === 'string') {
            specifiers.push(spec.value);
          }
          break;
        }
      }
    }
  }
  return specifiers;
}

/** Extract `require('...')` module specifiers from JS/TS source. */
export function extractRequireSpecifiers(source: string): Array<string> {
  const tokens = lexJsTokens(source);
  const specifiers: Array<string> = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.kind !== 'ident' || token.value !== 'require') {
      continue;
    }
    if (i > 0 && tokens[i - 1].kind === 'punct' && tokens[i - 1].value === '.') {
      continue;
    }
    const open = tokens[i + 1];
    const arg = tokens[i + 2];
    const close = tokens[i + 3];
    if (
      open?.kind === 'punct' &&
      open.value === '(' &&
      arg?.kind === 'string' &&
      close?.kind === 'punct' &&
      close.value === ')'
    ) {
      specifiers.push(arg.value);
    }
  }
  return specifiers;
}

/** Check Vitest summary output for `Tests <n> passed` without regex. */
export function hasTestsPassed(output: string, expectedCount: number): boolean {
  const plain = stripVTControlCharacters(output);
  for (const line of plain.split('\n')) {
    const words = splitWhitespace(line);
    if (words[0] === 'Tests' && words[1] === String(expectedCount) && words[2] === 'passed') {
      return true;
    }
  }
  return false;
}

export { parseJsonObject };
export type { JsonObject, JsonValue };

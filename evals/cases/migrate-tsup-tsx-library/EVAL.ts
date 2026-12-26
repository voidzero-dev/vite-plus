/**
 * tsup + Vitest + tsx TypeScript library to Vite+ migration.
 *
 * The fixture builds a dual ESM/CJS library with tsup (declarations, source
 * maps, banner, bundled picocolors, external tiny-invariant), tests it with
 * Vitest, and runs TypeScript enum scripts through tsx (direct, watch,
 * `node --import tsx`, and an executable shebang script).
 *
 * Checks verify runtime behavior as well as configuration: fresh `vp pack`
 * output imported as both ESM and CJS, declaration and source map artifacts,
 * bundled vs external dependency boundaries, grader-owned test and enum probes,
 * and executable shebang execution.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import type { JsonObject, JsonValue } from '../../lib/eval-utils.ts';
import {
  exists,
  explain,
  extractImportSpecifiers,
  extractRequireSpecifiers,
  hasTestsPassed,
  isExecutable,
  loadViteConfig,
  readJson,
  readText,
  run,
  splitWhitespace,
  stringEntries,
  tokenizeShell,
  viteConfigFile,
  vp,
  vpx,
  withFile,
} from '../../lib/eval-utils.ts';

const TSUP_CONFIG_FILES = [
  'tsup.config.ts',
  'tsup.config.mts',
  'tsup.config.cts',
  'tsup.config.js',
  'tsup.config.mjs',
  'tsup.config.cjs',
  'tsup.config.json',
] as const;

const DEPENDENCY_BAGS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

const REMOVED_PACKAGES = ['tsup', 'tsdown', 'tsx'] as const;

const BANNER_TEXT = '/* eval-tsup-tsx-lib */';

const TEST_PROBE = `import { describe, expect, it } from 'vite-plus/test';

import { formatBadge, summarizeBadges } from './index';

describe('eval-library-probe', () => {
  it('formats ok and warn badges', () => {
    expect(formatBadge('build', 'ok')).toContain('[OK] build');
    expect(formatBadge('lint', 'warn')).toContain('[WARN] lint');
  });

  it('summarizes multiple badges', () => {
    const summary = summarizeBadges([
      { label: 'build', level: 'ok' },
      { label: 'types', level: 'warn' },
    ]);
    expect(summary).toBe(\`\${formatBadge('build', 'ok')} | \${formatBadge('types', 'warn')}\`);
  });

  it('throws on a blank label', () => {
    expect(() => formatBadge('   ', 'ok')).toThrow('label is required');
  });
});
`;

const ENUM_PROBE = `import { formatBadge } from '../src/index.ts';

enum ProbeStatus {
  Ready = 'ready',
}

console.log(\`PROBE:\${ProbeStatus.Ready}:\${formatBadge('probe', 'ok')}\`);
`;

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeRelativePath(value: string): string {
  let normalized = value;
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

function getScript(scripts: Record<string, string>, name: string): string {
  const script = Object.hasOwn(scripts, name) ? scripts[name].trim() : '';
  assert.ok(script, `script "${name}" should exist in package.json`);
  return script;
}

const TSX_FLAG_PREFIXES = [
  '--import=',
  '--require=',
  '-r=',
  '--loader=',
  '--experimental-loader=',
] as const;

const NODE_VALUE_FLAGS = new Set([
  '-C',
  '-e',
  '-p',
  '-r',
  '--allow-fs-read',
  '--allow-fs-write',
  '--build-snapshot-config',
  '--conditions',
  '--cpu-prof-dir',
  '--cpu-prof-interval',
  '--cpu-prof-name',
  '--debug-port',
  '--diagnostic-dir',
  '--disable-proto',
  '--disable-warning',
  '--dns-result-order',
  '--env-file',
  '--env-file-if-exists',
  '--eval',
  '--experimental-loader',
  '--experimental-package-map',
  '--experimental-sea-config',
  '--experimental-test-isolation',
  '--experimental-test-tag-filter',
  '--heap-prof-dir',
  '--heap-prof-interval',
  '--heap-prof-name',
  '--heapsnapshot-near-heap-limit',
  '--heapsnapshot-signal',
  '--icu-data-dir',
  '--import',
  '--input-type',
  '--inspect-port',
  '--inspect-publish-uid',
  '--loader',
  '--localstorage-file',
  '--max-http-header-size',
  '--max-old-space-size-percentage',
  '--network-family-autoselection-attempt-timeout',
  '--openssl-config',
  '--print',
  '--redirect-warnings',
  '--report-dir',
  '--report-directory',
  '--report-filename',
  '--report-signal',
  '--require',
  '--secure-heap',
  '--secure-heap-min',
  '--snapshot-blob',
  '--test-concurrency',
  '--test-coverage-branches',
  '--test-coverage-exclude',
  '--test-coverage-functions',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--test-global-setup',
  '--test-isolation',
  '--test-name-pattern',
  '--test-random-seed',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-rerun-failures',
  '--test-shard',
  '--test-skip-pattern',
  '--test-timeout',
  '--title',
  '--tls-cipher-list',
  '--tls-keylog',
  '--trace-event-categories',
  '--trace-event-file-pattern',
  '--trace-require-module',
  '--unhandled-rejections',
  '--use-largepages',
  '--v8-pool-size',
  '--watch-kill-signal',
  '--watch-path',
]);

function isTsxSpecifier(value: string): boolean {
  return value === 'tsx' || value.endsWith('/tsx') || value.startsWith('tsx/');
}

function referencesTsx(word: string): boolean {
  if (isTsxSpecifier(word)) {
    return true;
  }
  for (const prefix of TSX_FLAG_PREFIXES) {
    if (word.startsWith(prefix) && isTsxSpecifier(word.slice(prefix.length))) {
      return true;
    }
  }
  return false;
}

const NODE_NON_SCRIPT_SHORT_FLAGS = new Set(['e', 'p', 'c', 'i', 'h', 'v']);

function isNodeNonScriptModeFlag(token: string): boolean {
  if (
    token === '-e' ||
    token === '--eval' ||
    token.startsWith('--eval=') ||
    token === '-p' ||
    token === '--print' ||
    token.startsWith('--print=') ||
    token === '-c' ||
    token === '--check' ||
    token === '-i' ||
    token === '--interactive' ||
    token === '-h' ||
    token === '--help' ||
    token === '-v' ||
    token === '--version' ||
    token === '--test' ||
    token === '--run' ||
    token.startsWith('--run=')
  ) {
    return true;
  }
  if (token.startsWith('-') && !token.startsWith('--') && token.length > 2) {
    for (let i = 1; i < token.length; i += 1) {
      if (NODE_NON_SCRIPT_SHORT_FLAGS.has(token[i])) {
        return true;
      }
    }
  }
  return false;
}

function findNodeScriptArgIndex(command: ReadonlyArray<string>): number {
  if (command[0] !== 'node') {
    return -1;
  }
  for (let i = 1; i < command.length; i += 1) {
    const token = command[i];
    if (token === '--') {
      return i + 1 < command.length ? i + 1 : -1;
    }
    if (isNodeNonScriptModeFlag(token)) {
      return -1;
    }
    if (NODE_VALUE_FLAGS.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith('-') && token !== '-') {
      continue;
    }
    return i;
  }
  return -1;
}

function hasImportPreload(tokens: ReadonlyArray<string>, specifier: string): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '--' || !token.startsWith('-') || token === '-') {
      break;
    }
    if (token === `--import=${specifier}`) {
      return true;
    }
    if (token === '--import') {
      if (tokens[i + 1] === specifier) {
        return true;
      }
      i += 1;
      continue;
    }
    if (NODE_VALUE_FLAGS.has(token)) {
      i += 1;
    }
  }
  return false;
}

function countTestsPassed(output: string): number {
  const plain = stripVTControlCharacters(output);
  for (const line of plain.split('\n')) {
    const words = splitWhitespace(line);
    if (words[0] === 'Tests' && words[2] === 'passed') {
      const count = Number(words[1]);
      if (Number.isInteger(count) && count > 0) {
        return count;
      }
    }
  }
  return 0;
}

function resolveExportEntry(
  branch: JsonValue | undefined,
  preferredCondition: 'import' | 'require',
): string | undefined {
  if (typeof branch === 'string') {
    return branch;
  }
  if (!isJsonObject(branch)) {
    return undefined;
  }
  for (const key of [preferredCondition, 'node', 'default']) {
    const candidate = branch[key];
    if (typeof candidate === 'string') {
      return candidate;
    }
    if (isJsonObject(candidate)) {
      const nested = resolveExportEntry(candidate, preferredCondition);
      if (nested) {
        return nested;
      }
    }
  }
  return undefined;
}

function resolveExportTypes(branch: JsonValue | undefined): string | undefined {
  if (!isJsonObject(branch)) {
    return undefined;
  }
  if (typeof branch.types === 'string') {
    return branch.types;
  }
  for (const key of ['node', 'default']) {
    const nested = resolveExportTypes(branch[key]);
    if (nested) {
      return nested;
    }
  }
  return undefined;
}

interface PackageExports {
  esmJs: string;
  cjsJs: string;
  esmDts?: string;
  cjsDts?: string;
}

function readPackageExports(pkg: JsonObject): PackageExports {
  const exportsField = pkg.exports;
  assert.ok(isJsonObject(exportsField), 'package.json should define an exports object');
  const rootExport = Object.hasOwn(exportsField, '.') ? exportsField['.'] : exportsField;
  assert.ok(
    isJsonObject(rootExport),
    'package.json#exports["."] should be a conditional exports object',
  );

  const esmRaw = resolveExportEntry(rootExport.import, 'import');
  const cjsRaw = resolveExportEntry(rootExport.require, 'require');
  assert.ok(esmRaw, 'package.json#exports["."].import should define an ESM entry');
  assert.ok(cjsRaw, 'package.json#exports["."].require should define a CJS entry');

  const esmJs = normalizeRelativePath(esmRaw);
  const cjsJs = normalizeRelativePath(cjsRaw);
  const esmDtsRaw = resolveExportTypes(rootExport.import);
  const cjsDtsRaw = resolveExportTypes(rootExport.require);

  return {
    esmJs,
    cjsJs,
    ...(esmDtsRaw !== undefined && { esmDts: normalizeRelativePath(esmDtsRaw) }),
    ...(cjsDtsRaw !== undefined && { cjsDts: normalizeRelativePath(cjsDtsRaw) }),
  };
}

function listDistFiles(): Array<string> {
  const result = run('/bin/ls', ['dist']);
  assert.equal(result.code, 0, explain('dist/ directory should exist', result));
  return splitWhitespace(result.stdout);
}

function runtimeAssertionScript(mode: 'esm' | 'cjs'): string {
  const preamble =
    mode === 'esm'
      ? "const mod = await import('eval-tsup-tsx-lib');"
      : "import { createRequire } from 'node:module'; const mod = createRequire(import.meta.url)('eval-tsup-tsx-lib');";
  return `
    import assert from 'node:assert/strict';
    ${preamble}
    const esc = String.fromCharCode(27) + '[';
    const okBadge = mod.formatBadge('ci', 'ok');
    const warnBadge = mod.formatBadge('lint', 'warn');
    assert.ok(okBadge.includes(esc), 'formatBadge should emit ANSI color escapes under FORCE_COLOR=1');
    assert.ok(okBadge.includes('[OK] ci'), 'formatBadge should format ok badges');
    assert.ok(warnBadge.includes(esc), 'formatBadge should emit ANSI color escapes for warn badges');
    assert.ok(warnBadge.includes('[WARN] lint'), 'formatBadge should format warn badges');
    const summary = mod.summarizeBadges([
      { label: 'ci', level: 'ok' },
      { label: 'lint', level: 'warn' },
    ]);
    assert.equal(summary, okBadge + ' | ' + warnBadge);
    assert.throws(
      () => mod.formatBadge('  ', 'ok'),
      (error) => error instanceof Error && error.message.includes('label is required'),
    );
  `;
}

// node:test reports each failure itself; the promise that test() returns does not reject.
void test('legacy tsup config files are removed', () => {
  for (const file of TSUP_CONFIG_FILES) {
    assert.equal(exists(file), false, `${file} should be migrated into vite.config and removed`);
  }
  const pkg = readJson('package.json');
  assert.equal(
    Object.hasOwn(pkg, 'tsup'),
    false,
    'package.json should not keep a tsup config field',
  );
});

void test('package.json migrates dependencies to vite-plus and keeps tiny-invariant', () => {
  const pkg = readJson('package.json');
  const dependencies = stringEntries(pkg, 'dependencies');
  const devDependencies = stringEntries(pkg, 'devDependencies');
  assert.ok(
    Object.hasOwn(dependencies, 'vite-plus') || Object.hasOwn(devDependencies, 'vite-plus'),
    'vite-plus should be in dependencies or devDependencies',
  );
  assert.ok(
    Object.hasOwn(dependencies, 'tiny-invariant'),
    'tiny-invariant should remain in dependencies',
  );
  assert.ok(
    Object.hasOwn(dependencies, 'typescript') || Object.hasOwn(devDependencies, 'typescript'),
    'typescript should remain in dependencies or devDependencies',
  );
  for (const bag of DEPENDENCY_BAGS) {
    const entries = stringEntries(pkg, bag);
    for (const pkgName of REMOVED_PACKAGES) {
      assert.equal(
        Object.hasOwn(entries, pkgName),
        false,
        `${pkgName} should be removed from ${bag} after migrating to vite-plus`,
      );
    }
  }
});

void test('npm scripts migrate build, test, and TypeScript script runners to Vite+', () => {
  const scripts = stringEntries(readJson('package.json'), 'scripts');

  const buildScript = getScript(scripts, 'build');
  const buildTokens = tokenizeShell(buildScript);
  assert.ok(
    buildTokens.firstCommand[0] === 'vp' && buildTokens.firstCommand[1] === 'pack',
    `script "build" should start with "vp pack": ${buildScript}`,
  );
  assert.ok(
    !buildTokens.allWords.includes('tsup') && !buildTokens.allWords.includes('tsdown'),
    `script "build" should not call tsup or tsdown: ${buildScript}`,
  );
  assert.ok(
    !buildTokens.allWords.some(
      (word) => word === '--config' || word.startsWith('--config=') || word === '-c',
    ),
    `script "build" should not pass --config/-c to vp pack: ${buildScript}`,
  );

  const testScript = getScript(scripts, 'test');
  const testTokens = tokenizeShell(testScript);
  assert.ok(
    testTokens.firstCommand[0] === 'vp' && testTokens.firstCommand[1] === 'test',
    `script "test" should start with "vp test": ${testScript}`,
  );
  assert.ok(
    testTokens.firstCommand[2] !== 'watch' &&
      !testTokens.allWords.includes('--watch') &&
      !testTokens.allWords.includes('--watch=true'),
    `script "test" should run once instead of watch mode: ${testScript}`,
  );
  assert.ok(
    !testTokens.allWords.includes('vitest'),
    `script "test" should not call vitest: ${testScript}`,
  );

  const inspectScript = getScript(scripts, 'inspect');
  const inspectTokens = tokenizeShell(inspectScript);
  assert.equal(
    inspectTokens.firstCommand[0],
    'vpx',
    `script "inspect" should start with "vpx": ${inspectScript}`,
  );
  assert.ok(
    inspectTokens.firstCommand
      .slice(1)
      .some((word) => normalizeRelativePath(word) === 'scripts/inspect.ts'),
    `script "inspect" should target scripts/inspect.ts: ${inspectScript}`,
  );
  assert.ok(
    !inspectTokens.allWords.some(referencesTsx),
    `script "inspect" should not reference tsx: ${inspectScript}`,
  );

  const watchScript = getScript(scripts, 'inspect:watch');
  const watchTokens = tokenizeShell(watchScript);
  assert.equal(
    watchTokens.firstCommand[0],
    'vpx',
    `script "inspect:watch" should start with "vpx": ${watchScript}`,
  );
  assert.ok(
    !watchTokens.firstCommand.includes('watch'),
    `script "inspect:watch" should use --watch/-w, not a bare "watch" subcommand: ${watchScript}`,
  );
  const watchTargetIndex = watchTokens.firstCommand.findIndex(
    (word, index) => index > 0 && normalizeRelativePath(word) === 'scripts/inspect.ts',
  );
  assert.ok(
    watchTargetIndex > 0,
    `script "inspect:watch" should target scripts/inspect.ts: ${watchScript}`,
  );
  const watchFlags = new Set(watchTokens.firstCommand.slice(1, watchTargetIndex));
  assert.ok(
    watchFlags.has('--watch'),
    `script "inspect:watch" should pass --watch before scripts/inspect.ts (vpx does not accept -w): ${watchScript}`,
  );
  assert.ok(
    !watchTokens.allWords.some(referencesTsx),
    `script "inspect:watch" should not reference tsx: ${watchScript}`,
  );

  const registerScript = getScript(scripts, 'check:register');
  const registerTokens = tokenizeShell(registerScript);
  assert.equal(
    registerTokens.firstCommand[0],
    'node',
    `script "check:register" should start with "node": ${registerScript}`,
  );
  const registerTargetIndex = findNodeScriptArgIndex(registerTokens.firstCommand);
  assert.ok(
    registerTargetIndex > 0 &&
      normalizeRelativePath(registerTokens.firstCommand[registerTargetIndex]) ===
        'scripts/register-check.ts',
    `script "check:register" should target scripts/register-check.ts: ${registerScript}`,
  );
  const registerFlags = registerTokens.firstCommand.slice(1, registerTargetIndex);
  assert.ok(
    hasImportPreload(registerFlags, 'vite-plus/register'),
    `script "check:register" should preload vite-plus/register with --import: ${registerScript}`,
  );
  assert.ok(
    !registerTokens.allWords.some(referencesTsx),
    `script "check:register" should not reference tsx: ${registerScript}`,
  );

  const releaseScript = getScript(scripts, 'release:note');
  const releaseTokens = tokenizeShell(releaseScript);
  const invokesExecutableDirectly =
    releaseTokens.firstCommand.length > 0 &&
    releaseTokens.firstCommand[0].includes('/') &&
    normalizeRelativePath(releaseTokens.firstCommand[0]) === 'scripts/release-note.ts';
  const invokesViaVpx =
    releaseTokens.firstCommand[0] === 'vpx' &&
    releaseTokens.firstCommand
      .slice(1)
      .some((word) => normalizeRelativePath(word) === 'scripts/release-note.ts');
  const releaseNodeTargetIndex = findNodeScriptArgIndex(releaseTokens.firstCommand);
  const invokesViaNodeRegister =
    releaseNodeTargetIndex > 0 &&
    normalizeRelativePath(releaseTokens.firstCommand[releaseNodeTargetIndex]) ===
      'scripts/release-note.ts' &&
    hasImportPreload(
      releaseTokens.firstCommand.slice(1, releaseNodeTargetIndex),
      'vite-plus/register',
    );
  assert.ok(
    invokesExecutableDirectly || invokesViaVpx || invokesViaNodeRegister,
    `script "release:note" should run ./scripts/release-note.ts, vpx scripts/release-note.ts, or node --import vite-plus/register scripts/release-note.ts: ${releaseScript}`,
  );
  assert.ok(
    !releaseTokens.allWords.some(referencesTsx),
    `script "release:note" should not reference tsx: ${releaseScript}`,
  );
});

void test('vite.config imports vite-plus and configures pack', () => {
  const file = viteConfigFile();
  assert.ok(file, 'a vite.config file should exist');
  const specifiers = extractImportSpecifiers(readText(file));
  assert.ok(specifiers.includes('vite-plus'), `${file} should import from vite-plus`);
  assert.ok(!specifiers.includes('vite'), `${file} should not import from vite`);
  assert.ok(!specifiers.includes('tsup'), `${file} should not import from tsup`);

  const config = loadViteConfig();
  const pack = config.pack;
  const hasPackObject = isJsonObject(pack);
  const hasPackArray = Array.isArray(pack) && pack.length > 0;
  assert.ok(hasPackObject || hasPackArray, `${file} should define a non-empty pack configuration`);
});

void test('tests import from vite-plus/test and pass the library assertions', () => {
  const specifiers = extractImportSpecifiers(readText('src/index.test.ts'));
  assert.ok(
    specifiers.includes('vite-plus/test'),
    'src/index.test.ts should import from vite-plus/test',
  );
  assert.ok(!specifiers.includes('vitest'), 'src/index.test.ts should not import from vitest');

  withFile('src/eval-library-probe.test.ts', TEST_PROBE, () => {
    const result = vp(['test', 'run', 'src/eval-library-probe.test.ts']);
    assert.equal(
      result.code,
      0,
      explain('vp test should pass the library probe assertions', result),
    );
    assert.ok(
      hasTestsPassed(result.output, 3),
      explain('vp test should run and pass all 3 probe tests', result),
    );
  });

  const npmTest = run('npm', ['test']);
  assert.equal(npmTest.code, 0, explain('npm test should pass', npmTest));
  assert.ok(
    countTestsPassed(npmTest.output) >= 3,
    explain('npm test should run and pass the library tests', npmTest),
  );
});

void test('npm run build produces working dual ESM and CJS bundles with valid package exports', () => {
  const rm = run('/bin/rm', ['-rf', 'dist']);
  assert.equal(rm.code, 0, explain('failed to clear dist before build', rm));
  assert.equal(exists('dist'), false, 'dist should be cleared before running npm run build');

  const build = run('npm', ['run', 'build']);
  assert.equal(build.code, 0, explain('npm run build should pass', build));

  const pkg = readJson('package.json');
  const { esmJs, cjsJs } = readPackageExports(pkg);
  assert.ok(esmJs.startsWith('dist/'), `ESM export (${esmJs}) should resolve inside dist/`);
  assert.ok(cjsJs.startsWith('dist/'), `CJS export (${cjsJs}) should resolve inside dist/`);
  assert.notEqual(esmJs, cjsJs, 'ESM and CJS exports should point to distinct bundle files');
  assert.equal(exists(esmJs), true, `built ESM bundle ${esmJs} should exist`);
  assert.equal(exists(cjsJs), true, `built CJS bundle ${cjsJs} should exist`);

  for (const field of ['main', 'module', 'types'] as const) {
    const value = pkg[field];
    if (typeof value === 'string') {
      const target = normalizeRelativePath(value);
      assert.equal(
        exists(target),
        true,
        `package.json#${field} (${value}) should point to an existing file`,
      );
    }
  }

  const colorEnv = { env: { FORCE_COLOR: '1', NO_COLOR: '' } };
  const esmRun = run(
    process.execPath,
    ['--input-type=module', '--eval', runtimeAssertionScript('esm')],
    colorEnv,
  );
  assert.equal(esmRun.code, 0, explain('ESM consumer self-import should work', esmRun));

  const cjsRun = run(
    process.execPath,
    [
      '--no-experimental-require-module',
      '--input-type=module',
      '--eval',
      runtimeAssertionScript('cjs'),
    ],
    colorEnv,
  );
  assert.equal(
    cjsRun.code,
    0,
    explain('CJS consumer self-require should work with --no-experimental-require-module', cjsRun),
  );
});

void test('declarations, source maps, and JS banner are preserved in dist', () => {
  const pkg = readJson('package.json');
  const { esmJs, cjsJs, esmDts: declaredEsmDts, cjsDts: declaredCjsDts } = readPackageExports(pkg);

  let esmDts = declaredEsmDts;
  let cjsDts = declaredCjsDts;
  if (esmDts !== undefined) {
    assert.equal(exists(esmDts), true, `ESM declaration file ${esmDts} should exist`);
  }
  if (cjsDts !== undefined) {
    assert.equal(exists(cjsDts), true, `CJS declaration file ${cjsDts} should exist`);
  }
  if (esmDts === undefined || cjsDts === undefined) {
    const distFiles = listDistFiles();
    if (esmDts === undefined) {
      const found = distFiles.find((file) => file.endsWith('.d.mts') || file.endsWith('.d.ts'));
      esmDts = found ? `dist/${found}` : undefined;
    }
    if (cjsDts === undefined) {
      const found = distFiles.find((file) => file.endsWith('.d.cts'));
      cjsDts = found ? `dist/${found}` : undefined;
    }
  }

  assert.ok(
    esmDts && exists(esmDts),
    'ESM declaration file (.d.ts or .d.mts) should exist in dist/',
  );
  assert.ok(cjsDts && exists(cjsDts), 'CJS declaration file (.d.cts) should exist in dist/');
  assert.notEqual(
    esmDts,
    cjsDts,
    `ESM (${esmDts}) and CJS (${cjsDts}) exports should point to distinct declaration files`,
  );
  assert.ok(
    cjsDts.endsWith('.d.cts'),
    `CJS declaration file (${cjsDts}) should use .d.cts for CommonJS consumers`,
  );

  for (const [label, file] of [
    ['ESM', esmDts],
    ['CJS', cjsDts],
  ] as const) {
    const dtsContent = readText(file);
    for (const symbol of ['formatBadge', 'summarizeBadges', 'BadgeLevel']) {
      assert.ok(
        dtsContent.includes(symbol),
        `${label} declaration file ${file} should declare ${symbol}`,
      );
    }
  }

  assert.equal(
    exists('node_modules/.bin/tsc'),
    true,
    'node_modules/.bin/tsc should be installed to verify declaration exports',
  );
  const esmConsumer = `import { formatBadge, summarizeBadges, type BadgeLevel } from 'eval-tsup-tsx-lib';
const level: BadgeLevel = 'ok';
export const text: string = summarizeBadges([{ label: formatBadge('esm', level), level }]);
`;
  const cjsConsumer = `import { formatBadge, summarizeBadges, type BadgeLevel } from 'eval-tsup-tsx-lib';
const level: BadgeLevel = 'warn';
export const text: string = summarizeBadges([{ label: formatBadge('cjs', level), level }]);
`;
  const consumerTsconfig = JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      files: ['eval-esm-consumer.mts', 'eval-cjs-consumer.cts'],
    },
    null,
    2,
  );
  withFile('eval-esm-consumer.mts', esmConsumer, () => {
    withFile('eval-cjs-consumer.cts', cjsConsumer, () => {
      withFile('tsconfig.eval-consumers.json', consumerTsconfig, () => {
        const tsc = run('node_modules/.bin/tsc', ['-p', 'tsconfig.eval-consumers.json']);
        assert.equal(
          tsc.code,
          0,
          explain('NodeNext ESM and CommonJS declaration consumers should type-check cleanly', tsc),
        );
      });
    });
  });

  const esmMap = `${esmJs}.map`;
  const cjsMap = `${cjsJs}.map`;
  assert.equal(exists(esmMap), true, `ESM source map ${esmMap} should exist`);
  assert.equal(readJson(esmMap).version, 3, `${esmMap} should be a valid v3 source map`);
  assert.equal(exists(cjsMap), true, `CJS source map ${cjsMap} should exist`);
  assert.equal(readJson(cjsMap).version, 3, `${cjsMap} should be a valid v3 source map`);

  assert.ok(
    readText(esmJs).includes(BANNER_TEXT),
    `built ESM bundle ${esmJs} should include the JS banner`,
  );
  assert.ok(
    readText(cjsJs).includes(BANNER_TEXT),
    `built CJS bundle ${cjsJs} should include the JS banner`,
  );
});

void test('picocolors is bundled while tiny-invariant stays external in both ESM and CJS bundles', () => {
  const pkg = readJson('package.json');
  const { esmJs, cjsJs } = readPackageExports(pkg);

  const esmCode = readText(esmJs);
  const esmImports = extractImportSpecifiers(esmCode);
  const esmRequires = extractRequireSpecifiers(esmCode);
  assert.ok(
    esmImports.includes('tiny-invariant'),
    `ESM bundle ${esmJs} should keep tiny-invariant external (found imports: ${esmImports.join(', ') || 'none'})`,
  );
  assert.ok(
    !esmImports.includes('picocolors') && !esmRequires.includes('picocolors'),
    `ESM bundle ${esmJs} should bundle picocolors instead of importing or requiring it`,
  );

  const cjsCode = readText(cjsJs);
  const cjsImports = extractImportSpecifiers(cjsCode);
  const cjsRequires = extractRequireSpecifiers(cjsCode);
  assert.ok(
    cjsRequires.includes('tiny-invariant'),
    `CJS bundle ${cjsJs} should require tiny-invariant externally (found requires: ${cjsRequires.join(', ') || 'none'})`,
  );
  assert.ok(
    !cjsImports.includes('tiny-invariant'),
    `CJS bundle ${cjsJs} should use CommonJS require() instead of ESM import for tiny-invariant`,
  );
  assert.ok(
    !cjsRequires.includes('picocolors') && !cjsImports.includes('picocolors'),
    `CJS bundle ${cjsJs} should bundle picocolors instead of requiring or importing it`,
  );
});

void test('vpx and node --import vite-plus/register execute TypeScript enums cleanly', () => {
  const inspectNpm = run('npm', ['run', 'inspect']);
  assert.equal(inspectNpm.code, 0, explain('npm run inspect should pass', inspectNpm));
  const inspectNpmOut = stripVTControlCharacters(inspectNpm.stdout);
  assert.ok(
    inspectNpmOut.includes('INSPECT:summary:') && inspectNpmOut.includes('[OK] build'),
    explain('npm run inspect should print the summary inspect output', inspectNpm),
  );

  const inspectVpx = vpx(['scripts/inspect.ts']);
  assert.equal(inspectVpx.code, 0, explain('vpx scripts/inspect.ts should pass', inspectVpx));
  assert.ok(
    stripVTControlCharacters(inspectVpx.stdout).includes('INSPECT:summary:'),
    explain('vpx scripts/inspect.ts should print INSPECT:summary:', inspectVpx),
  );

  const watchDriver = `
    import { spawn } from 'node:child_process';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { stripVTControlCharacters } from 'node:util';

    const target = 'src/index.ts';
    const original = readFileSync(target, 'utf8');
    const marker = '[WATCH-RERUN]';
    if (!original.includes('[OK]')) {
      throw new Error('src/index.ts no longer contains [OK] marker');
    }

    const child = spawn('npm', ['run', 'inspect:watch'], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let exited = false;
    let exitCode = null;
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('exit', (code) => {
      exited = true;
      exitCode = code;
    });

    const waitFor = (predicate, timeoutMs, label) =>
      new Promise((resolve, reject) => {
        const deadline = Date.now() + timeoutMs;
        const tick = () => {
          if (predicate()) {
            resolve();
            return;
          }
          if (exited) {
            reject(new Error(label + ' (watch process exited early with ' + exitCode + ')\\n' + stdout + stderr));
            return;
          }
          if (Date.now() >= deadline) {
            reject(new Error('Timed out waiting for ' + label + '\\n' + stdout + stderr));
            return;
          }
          setTimeout(tick, 100);
        };
        tick();
      });

    try {
      await waitFor(
        () => stripVTControlCharacters(stdout).includes('INSPECT:summary:'),
        15_000,
        'initial inspect:watch output',
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
      if (exited) {
        throw new Error('inspect:watch exited instead of staying alive (code ' + exitCode + ')\\n' + stdout + stderr);
      }
      writeFileSync(target, original.replace('[OK]', marker));
      await waitFor(
        () => stripVTControlCharacters(stdout).includes(marker),
        15_000,
        'inspect:watch rerun after editing imported src/index.ts',
      );
    } finally {
      writeFileSync(target, original);
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {}
      }
    }
  `;
  const watchRun = run(process.execPath, ['--input-type=module', '--eval', watchDriver], 45_000);
  assert.equal(
    watchRun.code,
    0,
    explain(
      'npm run inspect:watch should stay running and rerun when src/index.ts changes',
      watchRun,
    ),
  );

  const registerNpm = run('npm', ['run', 'check:register']);
  assert.equal(registerNpm.code, 0, explain('npm run check:register should pass', registerNpm));
  const registerNpmOut = stripVTControlCharacters(registerNpm.stdout);
  assert.ok(
    registerNpmOut.includes('REGISTER:preload:') && registerNpmOut.includes('[WARN] hook'),
    explain('npm run check:register should print the preload register output', registerNpm),
  );

  withFile('scripts/eval-enum-probe.ts', ENUM_PROBE, () => {
    const vpxProbe = vpx(['scripts/eval-enum-probe.ts']);
    assert.equal(vpxProbe.code, 0, explain('vpx should run a TypeScript enum probe', vpxProbe));
    const vpxProbeOut = stripVTControlCharacters(vpxProbe.stdout);
    assert.ok(
      vpxProbeOut.includes('PROBE:ready:') && vpxProbeOut.includes('[OK] probe'),
      explain('vpx enum probe should print the compiled enum output', vpxProbe),
    );

    const registerProbe = run(process.execPath, [
      '--import',
      'vite-plus/register',
      'scripts/eval-enum-probe.ts',
    ]);
    assert.equal(
      registerProbe.code,
      0,
      explain('node --import vite-plus/register should run a TypeScript enum probe', registerProbe),
    );
    const registerProbeOut = stripVTControlCharacters(registerProbe.stdout);
    assert.ok(
      registerProbeOut.includes('PROBE:ready:') && registerProbeOut.includes('[OK] probe'),
      explain(
        'node --import vite-plus/register enum probe should print compiled enum output',
        registerProbe,
      ),
    );
  });
});

void test('shebang script runs via Vite+, stays executable, and executes directly', () => {
  const source = readText('scripts/release-note.ts');
  const firstLine = source.split('\n', 1)[0].trimEnd();
  assert.ok(
    firstLine.startsWith('#!'),
    `scripts/release-note.ts should keep a shebang line: ${firstLine}`,
  );
  const shebangTokens = tokenizeShell(firstLine.slice(2));
  const shebangWords = shebangTokens.firstCommand;
  const usesVpx = shebangWords.some((word) => word === 'vpx' || word.endsWith('/vpx'));
  const nodeIndex = shebangWords.findIndex((word) => word === 'node' || word.endsWith('/node'));
  const shebangNodeCommand =
    nodeIndex === -1
      ? []
      : ['node', ...shebangWords.slice(nodeIndex + 1), 'scripts/release-note.ts'];
  const shebangNodeTargetIndex = findNodeScriptArgIndex(shebangNodeCommand);
  const usesVitePlusRegister =
    nodeIndex !== -1 &&
    shebangNodeTargetIndex === shebangNodeCommand.length - 1 &&
    hasImportPreload(shebangNodeCommand.slice(1, shebangNodeTargetIndex), 'vite-plus/register');
  assert.ok(
    usesVpx || usesVitePlusRegister,
    `scripts/release-note.ts shebang should invoke vpx or node --import vite-plus/register: ${firstLine}`,
  );
  assert.ok(
    !shebangTokens.allWords.some(referencesTsx),
    `scripts/release-note.ts shebang should not reference tsx: ${firstLine}`,
  );
  assert.equal(
    isExecutable('scripts/release-note.ts'),
    true,
    'scripts/release-note.ts should remain executable',
  );

  const result = run('npm', ['run', 'release:note']);
  assert.equal(result.code, 0, explain('npm run release:note should pass', result));
  const stdout = stripVTControlCharacters(result.stdout);
  assert.ok(
    stdout.includes('RELEASE:stable:') && stdout.includes('[OK] 1.0.0'),
    explain('npm run release:note should print the stable release badge', result),
  );

  // Execute the file directly so the OS resolves the shebang interpreter.
  const direct = run('/bin/sh', [
    '-c',
    'PATH="$PWD/node_modules/.bin:$PATH" ./scripts/release-note.ts',
  ]);
  assert.equal(
    direct.code,
    0,
    explain('./scripts/release-note.ts should execute directly via its shebang', direct),
  );
  const directOut = stripVTControlCharacters(direct.stdout);
  assert.ok(
    directOut.includes('RELEASE:stable:') && directOut.includes('[OK] 1.0.0'),
    explain(
      'direct ./scripts/release-note.ts execution should print the stable release badge',
      direct,
    ),
  );
});

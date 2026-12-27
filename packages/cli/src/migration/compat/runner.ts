import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Node, Program } from '@oxc-project/types';
import type { OxlintConfig } from 'oxlint';

import { findViteConfig } from '../../resolve-vite-config.ts';
import { runCommandSilently } from '../../utils/command.ts';
import { parseJsonValue, isObjectValue } from '../../utils/json-value.ts';
import type { JsonObject } from '../../utils/json.ts';
import { readJsonFile } from '../../utils/json.ts';
import { memberName, parseSource } from '../ast-utils.ts';
import type { ResolvedEsbuildMinify } from './esbuild-minify.ts';
import { isEsbuildMinifierState, withSsrBuild } from './esbuild-minify.ts';
import { LINT_CONFIG_RESULT_PREFIX, ROLLDOWN_COMPAT_RESULT_PREFIX } from './protocol.ts';

export { ROLLDOWN_COMPAT_RESULT_PREFIX };

/**
 * Resolve the isolated compat worker emitted at `migration/compat/worker.js`.
 *
 * In source the worker is a sibling of this module. Bundling can place this
 * runner in `migration/bin.js` or a shared chunk at the dist root, since both
 * migration and creation import config helpers. Check both bundled layouts
 * before falling back to the source layout.
 */
function resolveWorkerPath(): string {
  for (const relativePath of ['./migration/compat/worker.js', './compat/worker.js']) {
    const worker = new URL(relativePath, import.meta.url);
    if (existsSync(worker)) {
      return fileURLToPath(worker);
    }
  }
  return fileURLToPath(new URL('./worker.js', import.meta.url));
}

// A project's config can crash or block. Both probes use the same child process
// settings and timeout, and their callers decide how to handle failure.
async function runConfigWorker(rootDir: string, ...args: Array<string>): Promise<Buffer> {
  const { exitCode, stdout } = await runCommandSilently({
    command: process.execPath,
    // A smaller young generation uses less memory at almost the same speed.
    args: ['--max-semi-space-size=1', resolveWorkerPath(), rootDir, ...args],
    cwd: rootDir,
    envs: process.env,
    timeoutMs: 30_000,
  });
  if (exitCode !== 0) {
    throw new Error(`Config worker exited with code ${exitCode}`);
  }
  return stdout;
}

// `module.exports`, `exports.name`, or a member of either.
function isCommonJsExport(node: Node): boolean {
  if (node.type !== 'MemberExpression') {
    return false;
  }
  if (node.object.type === 'Identifier') {
    return (
      node.object.name === 'exports' ||
      (node.object.name === 'module' && memberName(node) === 'exports')
    );
  }
  return isCommonJsExport(node.object);
}

function isCommonJs(program: Program): boolean {
  return (
    !program.body.some(
      (statement) =>
        statement.type === 'ImportDeclaration' ||
        statement.type === 'ExportAllDeclaration' ||
        statement.type === 'ExportDefaultDeclaration' ||
        statement.type === 'ExportNamedDeclaration',
    ) &&
    program.body.some(
      (statement) =>
        statement.type === 'ExpressionStatement' &&
        statement.expression.type === 'AssignmentExpression' &&
        isCommonJsExport(statement.expression.left),
    )
  );
}

/**
 * Choose the config loader from the config source, before the config runs.
 * The runner loader cannot run CommonJS, and a retry with the bundle loader
 * would run the config twice in one process. A CommonJS config assigns to
 * `exports`, so a source without that text needs no parse.
 */
function compatLoaderArgs(configFile: string): Array<string> {
  if (/\.c[jt]s$/.test(configFile)) {
    return ['bundle'];
  }
  try {
    const source = readFileSync(configFile, 'utf8');
    return source.includes('exports') && isCommonJs(parseSource(configFile, source).program)
      ? ['bundle']
      : [];
  } catch {
    return [];
  }
}

// `vite build --ssr` or `vp build --ssr`, in one command of a script.
const SSR_BUILD_SCRIPT = /\b(?:vite|vp)\s+build\b[^&|;]*\s--ssr\b/;

/**
 * A script that runs a separate SSR build. That build resolves the config
 * with `build.ssr`, so its SSR environment exists only in that resolution.
 */
function hasSsrBuildScript(rootDir: string): boolean {
  try {
    const { scripts } = readJsonFile(path.join(rootDir, 'package.json'));
    return (
      isObjectValue(scripts) &&
      Object.values(scripts).some(
        (script) => typeof script === 'string' && SSR_BUILD_SCRIPT.test(script),
      )
    );
  } catch {
    return false;
  }
}

function parseWorkerResult(stdout: Buffer, prefix: string): JsonObject | undefined {
  const output = stdout.toString();
  const markerIndex = output.lastIndexOf(prefix);
  if (markerIndex === -1) {
    return undefined;
  }

  const resultStart = markerIndex + prefix.length;
  const resultEnd = output.indexOf('\n', resultStart);
  const serialized = output.slice(resultStart, resultEnd === -1 ? undefined : resultEnd).trim();

  try {
    const result = parseJsonValue(serialized);
    return isObjectValue(result) ? result : undefined;
  } catch {
    return undefined;
  }
}

/** The Rolldown compatibility warnings and the esbuild minification of a
 * resolved config. */
export interface CompatResult {
  warnings: Array<string>;
  esbuild: ResolvedEsbuildMinify;
}

// Each worker loads Vite and the project's plugins, so more workers at once use
// much more memory. A project with a separate SSR build starts two of them.
const MAX_CONCURRENT_WORKERS = 2;
const activeWorkers = new Set<Promise<Buffer>>();

async function runLimitedConfigWorker(rootDir: string, ...args: Array<string>): Promise<Buffer> {
  while (activeWorkers.size >= MAX_CONCURRENT_WORKERS) {
    await Promise.race(activeWorkers).catch(() => {});
  }
  const worker = runConfigWorker(rootDir, ...args);
  activeWorkers.add(worker);
  try {
    return await worker;
  } finally {
    activeWorkers.delete(worker);
  }
}

async function runCompatWorker(
  rootDir: string,
  args: ReadonlyArray<string>,
): Promise<CompatResult | undefined> {
  const result = parseWorkerResult(
    await runLimitedConfigWorker(rootDir, ...args),
    ROLLDOWN_COMPAT_RESULT_PREFIX,
  );
  const warnings = result?.warnings;
  if (!Array.isArray(warnings) || !warnings.every((item) => typeof item === 'string')) {
    return undefined;
  }
  const esbuild = isObjectValue(result?.esbuild) ? result.esbuild : {};
  return {
    warnings,
    esbuild: {
      minifiers: Array.isArray(esbuild.minifiers)
        ? esbuild.minifiers.flatMap((minifier) =>
            isEsbuildMinifierState(minifier) ? [minifier] : [],
          )
        : [],
      settings: Array.isArray(esbuild.settings)
        ? esbuild.settings.filter((setting) => typeof setting === 'string')
        : [],
    },
  };
}

/**
 * Resolve the config in the worker. Return undefined when the project has no
 * Vite config or the worker cannot resolve it. When a script runs a separate
 * SSR build, a second worker resolves the config as that build does, in its
 * own process as the build runs, and adds its SSR environment.
 */
export async function checkRolldownCompatibility(
  rootDir: string,
): Promise<CompatResult | undefined> {
  const configFile = findViteConfig(rootDir);
  // Vite's defaults need no migration, so do not start a worker to resolve them.
  if (!configFile) {
    return undefined;
  }
  const loaderArgs = compatLoaderArgs(configFile);
  const ssrBuild = hasSsrBuildScript(rootDir);
  try {
    const [client, ssr] = await Promise.all([
      runCompatWorker(rootDir, loaderArgs),
      ssrBuild
        ? runCompatWorker(rootDir, [...loaderArgs, 'ssr']).catch(() => undefined)
        : undefined,
    ]);
    return client && ssr
      ? { ...client, esbuild: withSsrBuild(client.esbuild, ssr.esbuild) }
      : client;
  } catch {
    // Config resolution is best-effort. Skip failures silently.
    return undefined;
  }
}

export async function checkProjects<T>(
  projectPaths: ReadonlyArray<string>,
  check: (projectPath: string) => Promise<T>,
): Promise<Map<string, T>> {
  const results = new Map<string, T>();
  const queue = projectPaths.values();
  const checkNext = async () => {
    for (const projectPath of queue) {
      results.set(projectPath, await check(projectPath));
    }
  };
  await Promise.all(Array.from({ length: MAX_CONCURRENT_WORKERS }, checkNext));
  return results;
}

/** Read only serializable lint metadata without running project code in migration. */
export async function readLintConfigInWorker(rootDir: string): Promise<OxlintConfig | undefined> {
  const stdout = await runConfigWorker(rootDir, 'lint');
  const lint = parseWorkerResult(stdout, LINT_CONFIG_RESULT_PREFIX)?.lint;
  if (lint === null) {
    return undefined;
  }
  if (typeof lint !== 'object' || Array.isArray(lint)) {
    throw new Error('Config worker did not return lint metadata');
  }
  return lint;
}

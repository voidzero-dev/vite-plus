import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Node, Program } from '@oxc-project/types';
import type { OxlintConfig } from 'oxlint';

import { runCommandSilently } from '../../utils/command.ts';
import { VITE_CONFIG_FILES } from '../../utils/constants.ts';
import { parseJsonValue, isObjectValue } from '../../utils/json-value.ts';
import type { JsonObject } from '../../utils/json.ts';
import { memberName, parseSource } from '../ast-utils.ts';
import type { MigrationReport } from '../report.ts';
import { addMigrationWarning } from '../report.ts';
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
    args: [resolveWorkerPath(), rootDir, ...args],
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
 * would run the config twice in one process.
 */
function compatLoaderArgs(rootDir: string): Array<string> {
  const file = VITE_CONFIG_FILES.map((name) => path.join(rootDir, name)).find((candidate) =>
    existsSync(candidate),
  );
  if (!file) {
    return [];
  }
  if (/\.c[jt]s$/.test(file)) {
    return ['bundle'];
  }
  try {
    return isCommonJs(parseSource(file, readFileSync(file, 'utf8')).program) ? ['bundle'] : [];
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
    const pkg = parseJsonValue(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    const scripts = isObjectValue(pkg) && isObjectValue(pkg.scripts) ? pkg.scripts : {};
    return Object.values(scripts).some(
      (script) => typeof script === 'string' && SSR_BUILD_SCRIPT.test(script),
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

interface CompatResult {
  warnings: Array<string>;
  esbuild: ResolvedEsbuildMinify;
}

async function runCompatWorker(
  rootDir: string,
  args: ReadonlyArray<string>,
): Promise<CompatResult | undefined> {
  const result = parseWorkerResult(
    await runConfigWorker(rootDir, ...args),
    ROLLDOWN_COMPAT_RESULT_PREFIX,
  );
  const warnings = result?.warnings;
  if (!Array.isArray(warnings) || !warnings.every((item) => typeof item === 'string')) {
    return undefined;
  }
  const minifiers = result?.esbuildMinifiers;
  const settings = result?.esbuildSettings;
  return {
    warnings,
    esbuild: {
      minifiers: Array.isArray(minifiers)
        ? minifiers.flatMap((minifier) =>
            isEsbuildMinifierState(minifier)
              ? [
                  {
                    option: minifier.option,
                    topLevel: minifier.topLevel,
                    environments: minifier.environments,
                  },
                ]
              : [],
          )
        : [],
      settings: Array.isArray(settings)
        ? settings.filter((setting) => typeof setting === 'string')
        : [],
    },
  };
}

/**
 * Add the worker's compatibility warnings to `report`, and return the
 * esbuild minification that the resolved config selects. Return undefined
 * when the worker cannot resolve the config. When a script runs a separate
 * SSR build, a second worker resolves the config as that build does, in its
 * own process as the build runs, and adds its SSR environment.
 */
export async function checkRolldownCompatibility(
  rootDir: string,
  report: MigrationReport,
): Promise<ResolvedEsbuildMinify | undefined> {
  const loaderArgs = compatLoaderArgs(rootDir);
  let client: CompatResult | undefined;
  try {
    client = await runCompatWorker(rootDir, loaderArgs);
  } catch {
    // Config resolution is best-effort. Skip failures silently.
    return undefined;
  }
  if (!client) {
    return undefined;
  }
  for (const warning of client.warnings) {
    addMigrationWarning(report, warning);
  }
  if (!hasSsrBuildScript(rootDir)) {
    return client.esbuild;
  }
  try {
    const ssr = await runCompatWorker(rootDir, [...loaderArgs, 'ssr']);
    return ssr ? withSsrBuild(client.esbuild, ssr.esbuild) : client.esbuild;
  } catch {
    return client.esbuild;
  }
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

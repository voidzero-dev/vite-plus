import fs from 'node:fs';
import path from 'node:path';

import type { DotenvArgs } from '../../binding/index.js';
import { resolveBundled } from '../utils/constants.ts';

export type DotenvFormat = 'env' | 'json' | 'shell';

export const DOTENV_SCHEMA_FILE = '.env.schema';

/**
 * Whether varlock has a schema to load in `root`: a `.env.schema` file, or a
 * `varlock.loadPath` in `package.json`, which varlock reads from the working
 * directory.
 */
export function hasDotenvSchema(root: string): boolean {
  if (fs.existsSync(path.join(root, DOTENV_SCHEMA_FILE))) {
    return true;
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));
    return Boolean(manifest?.varlock?.loadPath);
  } catch {
    return false;
  }
}

/**
 * How `vp dotenv` runs the varlock CLI and handles its stdout.
 *
 * - `inherit`: varlock writes to the terminal directly.
 * - `check`: stdout is discarded and replaced by a pass line. varlock reports
 *   validation errors on stderr, which stays attached.
 * - `masked`: stdout is redacted JSON (`load --agent`), which Vite+ renders in
 *   the requested format. varlock rejects `--agent` for `env` and `shell`.
 */
export type VarlockOutputMode = 'inherit' | 'check' | 'masked';

export interface VarlockInvocation {
  argv: string[];
  output: VarlockOutputMode;
}

function envArgs(env: string | undefined | null): string[] {
  return env ? ['--env', env] : [];
}

export function buildVarlockInvocation(args: DotenvArgs): VarlockInvocation {
  switch (args.command) {
    case 'init':
      // `--agent` is varlock's non-interactive mode: default answers, no prompts.
      return { argv: args.interactive ? ['init'] : ['init', '--agent'], output: 'inherit' };
    case 'check':
      return {
        argv: ['load', '--format', 'json', '--agent', ...envArgs(args.env)],
        output: 'check',
      };
    case 'print':
      if (args.reveal) {
        return {
          argv: ['load', '--format', args.format, ...envArgs(args.env)],
          output: 'inherit',
        };
      }
      return {
        argv: ['load', '--format', 'json', '--agent', ...envArgs(args.env)],
        output: 'masked',
      };
    case 'explain':
      // `varlock explain` requires a key. The pretty `load` output is the
      // all-items view, and it masks sensitive values the same way.
      return {
        argv: args.key
          ? ['explain', args.key, ...envArgs(args.env)]
          : ['load', ...envArgs(args.env)],
        output: 'inherit',
      };
    case 'scan':
      return {
        argv: [
          'scan',
          ...(args.staged ? ['--staged'] : []),
          ...(args.includeIgnored ? ['--include-ignored'] : []),
          ...args.targets,
        ],
        output: 'inherit',
      };
    case 'exec':
      return { argv: ['run', '--', ...args.execCommand], output: 'inherit' };
    default: {
      const command: never = args.command;
      throw new Error(`Unknown dotenv command: ${String(command)}`);
    }
  }
}

const SAFE_VALUE = /^[\w@%+=:,./-]*$/;

function stringifyValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (value === null || value === undefined) {
    return '';
  }
  return JSON.stringify(value) ?? '';
}

function quoteEnvValue(value: string): string {
  if (SAFE_VALUE.test(value)) {
    return value;
  }
  // Single quotes are literal in dotenv files: no `$` expansion and no escapes.
  if (!/['\n\r]/.test(value)) {
    return `'${value}'`;
  }
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r');
  return `"${escaped}"`;
}

function quoteShellValue(value: string): string {
  if (SAFE_VALUE.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Render the redacted values from `varlock load --format json --agent`. */
export function renderMaskedValues(values: Record<string, unknown>, format: DotenvFormat): string {
  if (format === 'json') {
    return `${JSON.stringify(values, null, 2)}\n`;
  }
  const lines = Object.entries(values).map(([key, value]) => {
    const text = stringifyValue(value);
    return format === 'shell'
      ? `export ${key}=${quoteShellValue(text)}`
      : `${key}=${quoteEnvValue(text)}`;
  });
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Parse the JSON object that `varlock load --format json` prints. varlock may
 * write other lines (such as plugin warnings) to stdout before or after it.
 */
export function parseLoadOutput(stdout: string): Record<string, unknown> | undefined {
  const whole = parseJsonObject(stdout);
  if (whole) {
    return whole;
  }
  const lines = stdout.split(/\r?\n/);
  const first = lines.findIndex((line) => line.startsWith('{'));
  if (first === -1) {
    return undefined;
  }
  for (let end = lines.length; end > first; end--) {
    const parsed = parseJsonObject(lines.slice(first, end).join('\n'));
    if (parsed) {
      return parsed;
    }
  }
  return undefined;
}

export function formatCheckPassMessage(values: Record<string, unknown> | undefined): string {
  if (!values) {
    return 'Found no errors in the env config';
  }
  const count = Object.keys(values).length;
  return `Found no errors in ${count} config ${count === 1 ? 'item' : 'items'}`;
}

/** Walk up from `start` to the directory whose `package.json` has `name`. */
export function findPackageRoot(start: string, name: string): string | undefined {
  let dir = path.dirname(start);
  while (true) {
    const manifest = path.join(dir, 'package.json');
    if (fs.existsSync(manifest)) {
      try {
        if (JSON.parse(fs.readFileSync(manifest, 'utf-8')).name === name) {
          return dir;
        }
      } catch {
        // Not a readable manifest; keep walking.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/**
 * The bundled varlock package: its CLI script and its version.
 *
 * varlock does not export `./package.json`, so resolve a public entry and walk
 * up to the package root.
 */
export function resolveVarlockPackage(): { cli: string; version: string } {
  const entry = resolveBundled('varlock/env');
  const root = findPackageRoot(entry, 'varlock');
  if (!root) {
    throw new Error(`Could not find the varlock package root from ${entry}`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8')) as {
    version?: string;
    bin?: string | Record<string, string>;
  };
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.varlock;
  if (!bin) {
    throw new Error(`Could not find the 'varlock' bin entry in ${root}/package.json`);
  }
  return { cli: path.join(root, bin), version: manifest.version ?? 'unknown' };
}

/** Absolute path of the bundled varlock CLI script. */
export function resolveVarlockCli(): string {
  return resolveVarlockPackage().cli;
}

/** varlock telemetry is opt-out. Vite+ turns it off unless the user set the variable. */
export function withVarlockDefaults(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env.VARLOCK_TELEMETRY_DISABLED === undefined
    ? { ...env, VARLOCK_TELEMETRY_DISABLED: '1' }
    : env;
}

/**
 * `varlock init` installs varlock unless `dependencies.varlock` already exists.
 * Vite+ bundles varlock, so the caller warns when init adds the dependency.
 */
export function hasVarlockDependency(projectDir: string): boolean {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf-8'));
    return Boolean(manifest?.dependencies?.varlock);
  } catch {
    return false;
  }
}

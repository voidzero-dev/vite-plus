// Helpers for EVAL.ts graders. The runner starts each grader with `node --test`
// after the agent has exited. Commands run in the migrated project with the
// same environment and Seatbelt profile that the agent had.
//
// The grader itself runs outside the sandbox, so every file it reads or writes
// directly must resolve inside the project: the agent may have left symlinks
// that point elsewhere on the machine.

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

import type { JsonObject, JsonValue } from '../../packages/cli/src/utils/json-value.ts';
import {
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

export function run(command: string, args: Array<string>, timeoutMs = 300_000): CommandOutput {
  const result = spawnSync('/usr/bin/sandbox-exec', ['-f', sandboxProfile, command, ...args], {
    cwd: projectDir,
    env: commandEnv,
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
export function vp(args: Array<string>): CommandOutput {
  const bin = path.join(projectDir, 'node_modules', '.bin', 'vp');
  if (!existsSync(bin)) {
    return {
      code: null,
      output: 'node_modules/.bin/vp is missing: vite-plus is not installed',
      stdout: '',
    };
  }
  return run(bin, args);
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

/**
 * Whether `file` is in the project. Its folder must resolve inside the
 * project, so a replaced project root cannot answer for files elsewhere. A
 * symlink counts as present, even when it leads nowhere.
 */
export function exists(file: string): boolean {
  const target = path.join(projectDir, file);
  insideProject(path.dirname(target));
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

export function readText(file: string): string {
  return readFileSync(insideProject(path.join(projectDir, file)), 'utf8');
}

export function readJson(file: string): JsonObject {
  return parseJsonObject(readText(file), file);
}

/** Write a probe file, run `fn`, and remove the probe again. */
export function withFile<T>(file: string, content: string, fn: () => T): T {
  const dir = path.join(projectDir, path.dirname(file));
  // Check the nearest existing ancestor before creating directories, so
  // mkdir cannot follow a symlink out of the project.
  let existing = dir;
  while (!existsSync(existing)) {
    existing = path.dirname(existing);
  }
  insideProject(existing);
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

const VITE_CONFIG_FILES = [
  'vite.config.ts',
  'vite.config.mts',
  'vite.config.js',
  'vite.config.mjs',
];

export function viteConfigFile(): string | undefined {
  return VITE_CONFIG_FILES.find(exists);
}

/**
 * Load the project's Vite config with plain Node.js and return it as JSON.
 * Functions become the string "[function]".
 */
export function loadViteConfig(): JsonObject {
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
  const result = run(process.execPath, [
    '--disable-warning=ExperimentalWarning',
    '--input-type=module',
    '--eval',
    script,
  ]);
  if (result.code !== 0) {
    throw new Error(explain(`Could not load ${file}`, result));
  }
  return parseJsonObject(result.output, file);
}

export { parseJsonObject };
export type { JsonObject, JsonValue };

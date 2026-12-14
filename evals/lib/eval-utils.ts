// Helpers for EVAL.ts graders. The runner starts each grader with `node --test`
// after the agent has exited. Commands run in the migrated project with the
// same environment and Seatbelt profile that the agent had.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set. Run graders through \`pnpm eval\`.`);
  }
  return value;
}

export const projectDir = requiredEnv('EVAL_PROJECT_DIR');
const commandEnv: Record<string, string> = JSON.parse(requiredEnv('EVAL_COMMAND_ENV'));
const sandboxProfile = requiredEnv('EVAL_SANDBOX_PROFILE');

export interface CommandOutput {
  code: number | null;
  output: string;
}

export function run(command: string, args: string[], timeoutMs = 300_000): CommandOutput {
  const result = spawnSync('/usr/bin/sandbox-exec', ['-f', sandboxProfile, command, ...args], {
    cwd: projectDir,
    env: commandEnv,
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const error = result.error ? `\n${String(result.error)}` : '';
  return { code: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}${error}` };
}

/** Run the project's own `vp`, as installed by the migration. */
export function vp(args: string[]): CommandOutput {
  const bin = path.join(projectDir, 'node_modules', '.bin', 'vp');
  if (!existsSync(bin)) {
    return { code: null, output: 'node_modules/.bin/vp is missing: vite-plus is not installed' };
  }
  return run(bin, args);
}

/** Format a command result for an assertion message. */
export function explain(expectation: string, result: CommandOutput): string {
  const lines = result.output.trimEnd().split('\n');
  return `${expectation} (exit ${result.code})\n${lines.slice(-40).join('\n')}`;
}

export function exists(file: string): boolean {
  return existsSync(path.join(projectDir, file));
}

export function readText(file: string): string {
  return readFileSync(path.join(projectDir, file), 'utf8');
}

export function readJson<T>(file: string): T {
  return JSON.parse(readText(file)) as T;
}

/** Write a probe file, run `fn`, and remove the probe again. */
export function withFile<T>(file: string, content: string, fn: () => T): T {
  const target = path.join(projectDir, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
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
export function loadViteConfig(): Record<string, unknown> {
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
  return JSON.parse(result.output) as Record<string, unknown>;
}

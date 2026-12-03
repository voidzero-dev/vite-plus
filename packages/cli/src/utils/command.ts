import type { ChildProcess } from 'node:child_process';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';

import spawn from 'cross-spawn';

export interface RunCommandOptions {
  command: string;
  args: Array<string>;
  cwd: string;
  envs: NodeJS.ProcessEnv;
  /**
   * Kill the child and reject once exceeded. Without it a wedged child (e.g. a
   * config worker executing a blocking plugin factory) hangs the caller forever.
   */
  timeoutMs?: number;
  /**
   * Stay alive until the child exits: ignore SIGINT, which a terminal sends to
   * the whole process group, and pass SIGTERM and SIGHUP on to the child.
   * Without it, a supervisor that signals only this process orphans the child.
   */
  forwardSignals?: boolean;
}

export interface ExecutionResult {
  exitCode: number;
}

export interface RunCommandResult extends ExecutionResult {
  stdout: Buffer;
  stderr: Buffer;
}

/** Run this CLI version even when a package-manager launcher does not expose `vp` on PATH. */
export function getVpCommand(
  args: Array<string>,
  command = process.env.VP_CLI_BIN,
): Pick<RunCommandOptions, 'command' | 'args'> {
  if (command !== undefined) {
    return { command, args };
  }
  return getLocalVpCommand(args);
}

/** Run this `vite-plus` package with the current Node.js, even when an older global `vp` launched it. */
export function getLocalVpCommand(
  args: Array<string>,
): Pick<RunCommandOptions, 'command' | 'args'> {
  return {
    command: process.execPath,
    args: [fileURLToPath(import.meta.resolve('vite-plus/bin')), ...args],
  };
}

export function exitCodeFromClose(code: number | null, signal: NodeJS.Signals | null) {
  if (code !== null) {
    return code;
  }
  const signalNumber = signal && constants.signals[signal];
  return signalNumber ? 128 + signalNumber : 1;
}

export async function runCommandSilently(options: RunCommandOptions): Promise<RunCommandResult> {
  const child = spawn(options.command, options.args, {
    // No stdin pipe: leaving one open would deadlock any descendant `.ps1`
    // shim whose `$MyInvocation.ExpectingInput` branch waits for EOF on
    // stdin before invoking `node`.
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: options.cwd,
    env: options.envs,
  });
  const promise = new Promise<RunCommandResult>((resolve, reject) => {
    const stdout: Array<Buffer> = [];
    const stderr: Array<Buffer> = [];
    let timedOut = false;
    // SIGKILL rather than SIGTERM: the timeout exists for children wedged in
    // arbitrary user code, which a catchable signal may never interrupt.
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, options.timeoutMs);
    timer?.unref();
    child.stdout?.on('data', (data: Buffer) => {
      stdout.push(data);
    });
    child.stderr?.on('data', (data: Buffer) => {
      stderr.push(data);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`Command timed out after ${options.timeoutMs}ms: ${options.command}`));
        return;
      }
      resolve({
        exitCode: exitCodeFromClose(code, signal),
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
      });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  return await promise;
}

const ignoreSignal = () => {};

/** Install the `forwardSignals` handlers for `child`. Returns the function that removes them. */
export function forwardSignalsTo(child: Pick<ChildProcess, 'kill'>): () => void {
  const forward = (signal: NodeJS.Signals) => {
    child.kill(signal);
  };
  process.on('SIGINT', ignoreSignal);
  process.on('SIGTERM', forward);
  process.on('SIGHUP', forward);
  return () => {
    process.off('SIGINT', ignoreSignal);
    process.off('SIGTERM', forward);
    process.off('SIGHUP', forward);
  };
}

export async function runCommand(options: RunCommandOptions): Promise<ExecutionResult> {
  const child = spawn(options.command, options.args, {
    stdio: 'inherit',
    cwd: options.cwd,
    env: options.envs,
  });
  const stopForwarding = options.forwardSignals ? forwardSignalsTo(child) : undefined;
  return new Promise<ExecutionResult>((resolve, reject) => {
    child.on('close', (code, signal) => {
      stopForwarding?.();
      resolve({ exitCode: exitCodeFromClose(code, signal) });
    });
    child.on('error', (err) => {
      stopForwarding?.();
      reject(err);
    });
  });
}

/**
 * Capture stdout and keep stdin and stderr attached, so the child can still
 * prompt (for example, a secret-manager sign-in) and report errors live.
 */
export async function runCommandCapturingStdout(
  options: RunCommandOptions,
): Promise<ExecutionResult & { stdout: Buffer }> {
  const child = spawn(options.command, options.args, {
    stdio: ['inherit', 'pipe', 'inherit'],
    cwd: options.cwd,
    env: options.envs,
  });
  const stopForwarding = options.forwardSignals ? forwardSignalsTo(child) : undefined;
  return new Promise((resolve, reject) => {
    const stdout: Array<Buffer> = [];
    child.stdout?.on('data', (data: Buffer) => {
      stdout.push(data);
    });
    child.on('close', (code, signal) => {
      stopForwarding?.();
      resolve({ exitCode: exitCodeFromClose(code, signal), stdout: Buffer.concat(stdout) });
    });
    child.on('error', (err) => {
      stopForwarding?.();
      reject(err);
    });
  });
}

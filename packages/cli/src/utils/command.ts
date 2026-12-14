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
}

/** Options of `runCommand`, which shows the output of the child in the terminal. */
export interface RunInteractiveCommandOptions extends Omit<RunCommandOptions, 'timeoutMs'> {
  /**
   * Keep this process alive when it gets SIGINT, SIGTERM, or SIGHUP while the
   * child runs, so the caller can clean up after the child exits. The terminal
   * sends Ctrl-C to the child too; SIGTERM and SIGHUP pass on to the child.
   */
  outliveSignals?: boolean;
}

const FORWARDED_SIGNALS = ['SIGTERM', 'SIGHUP'] as const;
// A SIGINT listener stops Node.js from exiting on Ctrl-C.
function ignoreInterrupt() {}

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

export async function runCommand(options: RunInteractiveCommandOptions): Promise<ExecutionResult> {
  const child = spawn(options.command, options.args, {
    stdio: 'inherit',
    cwd: options.cwd,
    env: options.envs,
  });
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  if (options.outliveSignals) {
    process.on('SIGINT', ignoreInterrupt);
    for (const signal of FORWARDED_SIGNALS) {
      process.on(signal, forward);
    }
  }
  const stopOutliving = () => {
    process.off('SIGINT', ignoreInterrupt);
    for (const signal of FORWARDED_SIGNALS) {
      process.off(signal, forward);
    }
  };
  return new Promise<ExecutionResult>((resolve, reject) => {
    child.on('close', (code, signal) => {
      stopOutliving();
      resolve({ exitCode: exitCodeFromClose(code, signal) });
    });
    child.on('error', (err) => {
      stopOutliving();
      reject(err);
    });
  });
}

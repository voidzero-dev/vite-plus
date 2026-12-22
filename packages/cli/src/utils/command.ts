import type { ChildProcess } from 'node:child_process';
import { constants } from 'node:os';
import { isatty } from 'node:tty';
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

/** Options of the runners that keep the child attached to the terminal. */
export interface RunInteractiveCommandOptions extends Omit<RunCommandOptions, 'timeoutMs'> {
  /**
   * Keep this process alive when it gets a signal while the child runs, so the
   * caller can clean up after the child exits. The signal passes on to the
   * child, except for Ctrl-C, which a terminal sends to the child too.
   */
  outliveSignals?: boolean;
}

/** Whether this process has a terminal. `process.stdin` would change a pipe that the child gets too. */
function hasTerminal(): boolean {
  return [0, 1, 2].some((descriptor) => isatty(descriptor));
}

// A listener stops Node.js from exiting on the signal.
function ignoreSignal() {}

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
            reject(new Error(`Command timed out after ${options.timeoutMs}ms: ${options.command}`));
            child.kill('SIGKILL');
            // Descendants can keep the pipes open and delay 'close' indefinitely.
            child.stdout?.destroy();
            child.stderr?.destroy();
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

/** Install the `outliveSignals` handlers for `child`. Returns the function that removes them. */
export function outliveSignalsWith(
  child: Pick<ChildProcess, 'kill'>,
  isInTerminal: boolean = hasTerminal(),
): () => void {
  const forward = (signal: NodeJS.Signals) => {
    child.kill(signal);
  };
  // A terminal sends SIGINT and SIGQUIT to the whole process group. Another
  // sender, such as `docker stop`, sends a signal to this process only.
  const fromTerminal = isInTerminal ? ignoreSignal : forward;
  const listeners: ReadonlyArray<[NodeJS.Signals, NodeJS.SignalsListener]> = [
    ['SIGINT', fromTerminal],
    ['SIGQUIT', fromTerminal],
    ['SIGTERM', forward],
    ['SIGHUP', forward],
  ];
  for (const [signal, listener] of listeners) {
    process.on(signal, listener);
  }
  return () => {
    for (const [signal, listener] of listeners) {
      process.off(signal, listener);
    }
  };
}

export async function runCommand(options: RunInteractiveCommandOptions): Promise<ExecutionResult> {
  const child = spawn(options.command, options.args, {
    stdio: 'inherit',
    cwd: options.cwd,
    env: options.envs,
  });
  const stopOutliving = options.outliveSignals ? outliveSignalsWith(child) : undefined;
  return new Promise<ExecutionResult>((resolve, reject) => {
    child.on('close', (code, signal) => {
      stopOutliving?.();
      resolve({ exitCode: exitCodeFromClose(code, signal) });
    });
    child.on('error', (err) => {
      stopOutliving?.();
      reject(err);
    });
  });
}

/**
 * Capture stdout and keep stdin and stderr attached, so the child can still
 * prompt (for example, a secret-manager sign-in) and report errors live.
 */
export async function runCommandCapturingStdout(
  options: RunInteractiveCommandOptions,
): Promise<ExecutionResult & { stdout: Buffer }> {
  const child = spawn(options.command, options.args, {
    stdio: ['inherit', 'pipe', 'inherit'],
    cwd: options.cwd,
    env: options.envs,
  });
  const stopOutliving = options.outliveSignals ? outliveSignalsWith(child) : undefined;
  return new Promise((resolve, reject) => {
    const stdout: Array<Buffer> = [];
    child.stdout?.on('data', (data: Buffer) => {
      stdout.push(data);
    });
    child.on('close', (code, signal) => {
      stopOutliving?.();
      resolve({ exitCode: exitCodeFromClose(code, signal), stdout: Buffer.concat(stdout) });
    });
    child.on('error', (err) => {
      stopOutliving?.();
      reject(err);
    });
  });
}

// Keep each argument list of a command that takes many paths, such as
// `vp fmt <...paths>` or `git restore -- <...paths>`, well under the OS
// command-line limit. A large monorepo can change thousands of files, so the
// path list is split into batches to avoid a spawn failure. The limit differs
// sharply by platform: ARG_MAX is ~256KB on macOS, but Windows CreateProcess
// caps the whole joined command line at 32,767 characters (shared with the
// node path and CLI entry).
const MAX_PATH_ARG_BYTES = process.platform === 'win32' ? 24_000 : 100_000;

export function chunkPathsByArgLength(paths: Array<string>): Array<Array<string>> {
  const chunks: Array<Array<string>> = [];
  let current: Array<string> = [];
  let currentBytes = 0;
  for (const filePath of paths) {
    const bytes = Buffer.byteLength(filePath) + 1; // +1 for the argument separator
    if (current.length > 0 && currentBytes + bytes > MAX_PATH_ARG_BYTES) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(filePath);
    currentBytes += bytes;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export interface CommandResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

// How long to wait for stdout and stderr to close after the process exits.
const DRAIN_MS = 2000;

// Process groups started by this runner that may still have members.
const liveGroups = new Set<number>();

/** Send `signal` to every process in the group. Errors (no such group) are ignored. */
export function killProcessGroup(pgid: number, signal: NodeJS.Signals = 'SIGKILL'): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // The group is already gone.
  }
}

/**
 * Track a child started with `detached: true` (its own process group). When it
 * exits, whatever it left behind in its group is killed.
 */
export function trackProcessGroup(child: ChildProcess): void {
  const { pid } = child;
  if (pid === undefined) {
    return;
  }
  liveGroups.add(pid);
  child.once('exit', () => {
    killProcessGroup(pid);
    liveGroups.delete(pid);
  });
}

/** Kill every tracked process group, for example when the runner is interrupted. */
export function killTrackedProcessGroups(): void {
  for (const pgid of liveGroups) {
    killProcessGroup(pgid);
  }
}

/**
 * Run a command in its own process group, capture stdout and stderr together,
 * and optionally log them. On timeout the whole group is killed, and processes
 * it left in the background cannot hold the pipes open for longer than
 * DRAIN_MS.
 */
export function runCommand(
  command: string,
  args: Array<string>,
  options: { cwd: string; env: Record<string, string>; timeoutMs: number; logFile?: string },
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    trackProcessGroup(child);
    let output = '';
    let timedOut = false;
    let settled = false;
    let drain: NodeJS.Timeout | undefined;
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        killProcessGroup(child.pid);
      }
    }, options.timeoutMs);
    const finish = (code: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      if (options.logFile) {
        appendFileSync(
          options.logFile,
          `$ ${[command, ...args].join(' ')}\n${output}\n[exit ${code}${timedOut ? ', timed out' : ''}]\n\n`,
        );
      }
      resolve({ code, output, timedOut });
    };
    child.on('error', (error) => {
      output += String(error);
      finish(null);
    });
    child.on('exit', (code) => {
      // A process that left the group (setsid) can still hold the pipes.
      drain = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code);
      }, DRAIN_MS);
      child.once('close', () => finish(code));
    });
  });
}

/**
 * The processes of this user whose working directory or executable is under
 * `root`. That finds what the agent left running even after it left its process
 * group (setsid, nohup, `(cmd &)`).
 */
async function processesUnder(root: string): Promise<Array<number>> {
  const uid = process.getuid?.();
  if (uid === undefined) {
    return [];
  }
  // -F pn prints one `p<pid>` line per process and one `n<path>` line per file.
  const result = await runCommand(
    '/usr/sbin/lsof',
    ['-w', '-n', '-P', '-a', '-u', String(uid), '-d', 'cwd,txt', '-F', 'pn'],
    { cwd: '/', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, timeoutMs: 30_000 },
  );
  const prefix = root.endsWith('/') ? root : `${root}/`;
  const pids = new Set<number>();
  let pid: number | undefined;
  for (const line of result.output.split('\n')) {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1));
    } else if (
      line.startsWith('n') &&
      pid !== undefined &&
      (line.slice(1) === root || line.slice(1).startsWith(prefix))
    ) {
      pids.add(pid);
    }
  }
  pids.delete(process.pid);
  return [...pids];
}

/** Kill every process that `processesUnder` finds, until none is left. Returns their PIDs. */
export async function killProcessesUnder(root: string): Promise<Array<number>> {
  const killed = new Set<number>();
  for (let round = 0; round < 5; round++) {
    const pids = await processesUnder(root);
    if (pids.length === 0) {
      break;
    }
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
        killed.add(pid);
      } catch {
        // It exited in the meantime.
      }
    }
    await delay(200);
  }
  return [...killed];
}

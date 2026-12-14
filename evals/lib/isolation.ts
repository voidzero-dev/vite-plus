// OS-level isolation for the agent under test.
//
// The agent gets full Bash access, so a separate working directory alone does
// not stop it from reading the grader, the snapshot tests in this repository
// (which show the exact `vp migrate` output), or other files on the machine.
// The Claude Code process therefore starts inside a macOS Seatbelt profile that
// every child process inherits: Bash commands, npm, vp, git, and the built-in
// file tools all lose access to the hidden roots, the network beyond loopback,
// and the host's other processes.
//
// Seatbelt does not cover sysctl(KERN_PROCARGS2): the sandbox can read the
// command line and exec-time environment of other processes of this user,
// including the runner's API key. The key is no use inside the sandbox: the
// only network is loopback, and the gateway accepts only its per-run token.
// The runner redacts the key from the results.

import { spawn } from 'node:child_process';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';

import { killProcessGroup, trackProcessGroup } from './process.ts';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

export interface IsolationPolicy {
  /** Roots whose contents and listings the sandbox cannot read. */
  hidden: Array<string>;
  /** The trial's own files: the only writable paths, and readable even inside a hidden root. */
  writable: Array<string>;
  /**
   * Programs the host runs again after the agent (Node.js, Claude Code):
   * readable inside a hidden root, and never writable, wherever they live.
   */
  readOnly: Array<string>;
  /** Deny reading the bundled `vp migrate` code. Only the manual agent gets this. */
  blockMigrator?: boolean;
}

export function assertIsolationSupported(): void {
  if (process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC)) {
    throw new Error(
      `Agent isolation needs macOS ${SANDBOX_EXEC}. Other platforms are not supported yet, ` +
        'and the eval does not run the agent without isolation.',
    );
  }
}

function realpathOrSelf(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

// SBPL string literals use the same escapes as JSON for the characters a path
// can contain.
function sbplString(value: string): string {
  return JSON.stringify(value);
}

function subpaths(roots: Array<string>): string {
  return roots.map((root) => `(subpath ${sbplString(root)})`).join(' ');
}

function unique(roots: Array<string>): Array<string> {
  return [...new Set(roots.map(realpathOrSelf))];
}

function notIn(roots: Array<string>): Array<string> {
  return roots.map((root) => `    (require-not (subpath ${sbplString(root)}))`);
}

// Closes both the require-all and the deny around it.
function requireAll(clauses: Array<string>): string {
  return `  (require-all\n${clauses.join('\n')}))`;
}

export function seatbeltProfile(policy: IsolationPolicy): string {
  const hidden = unique(policy.hidden);
  const writable = unique(policy.writable);
  const readOnly = unique(policy.readOnly);
  if (hidden.length === 0 || writable.length === 0) {
    throw new Error('The isolation policy needs hidden roots and a writable sandbox root.');
  }
  const lines = [
    '(version 1)',
    '(allow default)',
    // Writes: only the sandbox root and devices such as /dev/null. Paths
    // outside the hidden roots are not writable either: /opt/homebrew/bin,
    // /usr/local/bin, and /var/tmp are often writable by the user, and the
    // host runs programs from some of them. The xcrun cache in the per-user
    // temp directory stays read-only too, because host tools trust it; the
    // sandbox PATH finds git without xcrun (see sandbox.ts).
    '(deny file-write*',
    requireAll([...notIn(writable), '    (require-not (subpath "/dev"))']),
    // Reads: metadata stays readable so path resolution (realpath, stat)
    // works. File contents and directory listings are denied.
    '(deny file-read-data',
    requireAll([`    (require-any ${subpaths(hidden)})`, ...notIn([...writable, ...readOnly])]),
    // Network: loopback only, for the API gateway and the local npm registry.
    // Unix sockets only inside the sandbox root (this also blocks DNS).
    '(deny network-outbound)',
    '(allow network-outbound (remote ip "localhost:*"))',
    `(allow network-outbound (remote unix-socket ${subpaths(writable)}))`,
    // No way around the profile: LaunchServices and Apple events start
    // programs outside the sandbox, and signals reach the host's processes.
    '(deny lsopen)',
    '(deny appleevent-send)',
    '(deny signal)',
    '(allow signal (target same-sandbox))',
  ];
  if (readOnly.length > 0) {
    lines.push(`(deny file-write* ${subpaths(readOnly)})`);
  }
  if (policy.blockMigrator) {
    // `vp migrate` loads vite-plus/dist/migration/; lint, fmt, test, build,
    // and dev do not. This covers npm scripts, shell scripts, npx caches, and
    // unpacked tarballs that keep that path; a copy or a move of the migrator
    // to another path is not covered. Only file contents are denied: listing
    // the folders stays allowed, so `rm -rf node_modules`, `npm ci`, and
    // `npm install` can remove and replace vite-plus as in the tool variant.
    lines.push(
      String.raw`(deny file-read-data (require-all (regex #"/dist/migration/") (vnode-type REGULAR-FILE)))`,
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Build a `spawnClaudeCodeProcess` function that starts Claude Code inside the
 * Seatbelt profile, in its own process group. The directory of the Claude Code
 * executable is added to the read-only paths, because it can live inside the
 * repository's node_modules.
 */
export function createIsolatedSpawner(options: {
  policy: IsolationPolicy;
  profilePath: string;
  onStderr: (chunk: string) => void;
}): (spawnOptions: SpawnOptions) => SpawnedProcess {
  return (spawnOptions) => {
    const executableDirs = [spawnOptions.command, ...spawnOptions.args.slice(0, 1)].flatMap(
      (entry) =>
        path.isAbsolute(entry) && existsSync(entry) ? [path.dirname(realpathOrSelf(entry))] : [],
    );
    const profile = seatbeltProfile({
      ...options.policy,
      readOnly: [...options.policy.readOnly, ...executableDirs],
    });
    writeFileSync(options.profilePath, profile);
    // Not Node's `signal` option: it would stop sandbox-exec alone, and the
    // commands the agent started would keep running.
    const child = spawn(
      SANDBOX_EXEC,
      ['-f', options.profilePath, spawnOptions.command, ...spawnOptions.args],
      {
        cwd: spawnOptions.cwd,
        env: spawnOptions.env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    trackProcessGroup(child);
    const { pid } = child;
    const abort = () => {
      if (pid === undefined) {
        return;
      }
      killProcessGroup(pid, 'SIGTERM');
      setTimeout(killProcessGroup, 2000, pid, 'SIGKILL').unref();
    };
    if (spawnOptions.signal.aborted) {
      abort();
    } else {
      spawnOptions.signal.addEventListener('abort', abort, { once: true });
      child.once('exit', () => spawnOptions.signal.removeEventListener('abort', abort));
    }
    child.stderr.on('data', (chunk: Buffer) => options.onStderr(chunk.toString()));
    return child;
  };
}

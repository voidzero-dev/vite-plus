// OS-level isolation for the agent under test.
//
// The agent gets full Bash access, so a separate working directory alone does
// not stop it from reading the grader, the snapshot tests in this repository
// (which show the exact `vp migrate` output), or other files on the machine.
// The Claude Code process therefore starts inside a macOS Seatbelt profile that
// every child process inherits: Bash commands, npm, vp, git, and the built-in
// file tools all lose access to the hidden roots.

import { spawn } from 'node:child_process';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

export interface IsolationPolicy {
  /** Roots whose contents and listings the agent cannot read or write. */
  hidden: string[];
  /** Subtrees of a hidden root that the agent still needs. */
  allowed: string[];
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

export function seatbeltProfile(policy: IsolationPolicy, systemTempDir: string): string {
  const hidden = [...new Set(policy.hidden.map(realpathOrSelf))];
  const allowed = [...new Set(policy.allowed.map(realpathOrSelf))];
  // xcrun (behind /usr/bin/git) keeps a cache in the per-user temp directory
  // from confstr(), not $TMPDIR. Let it write that cache instead of printing an
  // error on every git command.
  const xcrunCache = `${realpathOrSelf(systemTempDir)}/xcrun_db`;
  return [
    '(version 1)',
    '(allow default)',
    // Metadata stays readable so path resolution (realpath, stat) works.
    // File contents, directory listings, and writes are denied.
    '(deny file-read-data file-write*',
    '  (require-all',
    `    (require-any ${hidden.map((root) => `(subpath ${sbplString(root)})`).join(' ')})`,
    ...allowed.map((root) => `    (require-not (subpath ${sbplString(root)}))`),
    `    (require-not (prefix ${sbplString(xcrunCache)}))))`,
    '',
  ].join('\n');
}

/**
 * Build a `spawnClaudeCodeProcess` function that starts Claude Code inside the
 * Seatbelt profile. The directory of the Claude Code executable is added to the
 * allowed paths, because it can live inside the repository's node_modules.
 */
export function createIsolatedSpawner(options: {
  policy: IsolationPolicy;
  systemTempDir: string;
  profilePath: string;
  onStderr: (chunk: string) => void;
}): (spawnOptions: SpawnOptions) => SpawnedProcess {
  return (spawnOptions) => {
    const executableDirs = [spawnOptions.command, ...spawnOptions.args.slice(0, 1)]
      .filter((entry) => path.isAbsolute(entry) && existsSync(entry))
      .map((entry) => path.dirname(realpathOrSelf(entry)));
    const profile = seatbeltProfile(
      {
        hidden: options.policy.hidden,
        allowed: [...options.policy.allowed, ...executableDirs],
      },
      options.systemTempDir,
    );
    writeFileSync(options.profilePath, profile);
    const child = spawn(
      SANDBOX_EXEC,
      ['-f', options.profilePath, spawnOptions.command, ...spawnOptions.args],
      {
        cwd: spawnOptions.cwd,
        env: spawnOptions.env,
        signal: spawnOptions.signal,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    child.stderr.on('data', (chunk: Buffer) => options.onStderr(chunk.toString()));
    return child;
  };
}

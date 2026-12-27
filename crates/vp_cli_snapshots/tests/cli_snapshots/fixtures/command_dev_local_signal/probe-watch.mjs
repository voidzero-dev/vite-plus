import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

import { STEP_DEADLINE_MS, failAndStopGroup, linesWithin } from './helpers.mjs';

// A process manager signals only the launcher PID. The launcher leads its own
// process group here, so the group shows each process that it leaves behind.
const commands = {
  build: {
    args: ['build', '--watch', '--outDir', 'build-output'],
    ready: /^built in /,
    // Vite has no signal handler here. The signal ends the process.
    status: { SIGTERM: [null, 'SIGTERM'], SIGINT: [null, 'SIGINT'] },
  },
  test: {
    args: ['test', 'watch'],
    ready: /Waiting for file changes/,
    // Vitest cleans up on both signals and exits by itself.
    status: { SIGTERM: [143, null], SIGINT: [130, null] },
  },
  'test-options-first': {
    args: ['test', '--globals', 'dev'],
    ready: /Waiting for file changes/,
    status: { SIGTERM: [143, null], SIGINT: [130, null] },
  },
  pack: {
    args: ['pack', 'src/watched.js', '--watch', '--out-dir', 'pack-output'],
    ready: /Rebuilt in /,
    // tsdown has no signal handler. The signal ends the process.
    status: { SIGTERM: [null, 'SIGTERM'], SIGINT: [null, 'SIGINT'] },
  },
  'pack-false-path': {
    // `--watch [path]` takes a path, so this still watches.
    args: ['pack', 'src/watched.js', '--watch=false', '--out-dir', 'pack-output'],
    ready: /Rebuilt in /,
    status: { SIGTERM: [null, 'SIGTERM'], SIGINT: [null, 'SIGINT'] },
  },
};

const { args, ready, status } = commands[process.argv[2]];

function groupIsAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    // macOS reports EPERM while the group has only exited processes.
    return error.code !== 'ESRCH';
  }
}

function stopGroup(pid) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group has no running process.
  }
}

async function waitUntilReady(stdout) {
  const seen = [];
  try {
    for await (const line of linesWithin(stdout)) {
      seen.push(line);
      if (ready.test(line)) {
        return;
      }
    }
  } catch (error) {
    throw new Error(`the command did not start to watch:\n${seen.join('\n')}`, { cause: error });
  }
  assert.fail(`the command ended before it started to watch:\n${seen.join('\n')}`);
}

async function run(signal) {
  const child = spawn('vp', args, { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
  try {
    await waitUntilReady(child.stdout);
    child.kill(signal);
    const exit = await once(child, 'exit', { signal: AbortSignal.timeout(STEP_DEADLINE_MS) });
    // Vitest's watchdog process ends shortly after Vitest.
    const deadline = Date.now() + STEP_DEADLINE_MS;
    while (groupIsAlive(child.pid)) {
      assert.ok(Date.now() < deadline, `${signal} to the launch PID left a process`);
      await delay(20);
    }
    assert.deepEqual(exit, status[signal]);
    console.log(`${signal} to the launch PID left no process`);
  } finally {
    stopGroup(child.pid);
  }
}

try {
  for (const signal of Object.keys(status)) {
    await run(signal);
  }
} catch (error) {
  failAndStopGroup(error);
}

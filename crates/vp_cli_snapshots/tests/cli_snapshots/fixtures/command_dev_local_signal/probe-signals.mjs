import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { STEP_DEADLINE_MS, failAndStopGroup, linesWithin, parseListening } from './helpers.mjs';

const isWindows = process.platform === 'win32';

// A process manager signals only the launch PID, so nothing else in the
// process group gets the signal.
const commands = {
  dev: { argv: ['vp', 'dev'], page: '<h1>Project-local Vite</h1>' },
  preview: {
    argv: ['vp', 'preview', '--outDir', 'preview-output'],
    page: '<h1>Project-local Vite preview</h1>',
  },
  // All tool shims start their tool in the same way. The shim that runs this script puts
  // the managed Node.js first on PATH, so start the shim by path instead of by name.
  node: {
    argv: ['node', 'serve.mjs'],
    executable: join(process.env.VP_HOME, 'bin', 'node.exe'),
    page: '<h1>Node.js server</h1>',
  },
};
// Windows has no signals. Node.js ends the process with TerminateProcess instead.
const windowsSignals = [
  { name: 'SIGTERM', status: [null, 'SIGTERM'] },
  { name: 'SIGKILL', status: [null, 'SIGKILL'] },
];
const unixSignals = [
  // Vite closes the server on SIGTERM and exits by itself.
  { name: 'SIGTERM', status: [143, null] },
  // Vite does not close the server on these signals. They end the process.
  { name: 'SIGINT', status: [null, 'SIGINT'] },
  { name: 'SIGHUP', status: [null, 'SIGHUP'] },
  { name: 'SIGKILL', status: [null, 'SIGKILL'] },
];

async function listenerInfo(stdout) {
  for await (const line of linesWithin(stdout)) {
    const listener = parseListening(line);
    if (listener) {
      return listener;
    }
  }
  assert.fail('Vite did not start listening');
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Only a refused connection shows that nothing listens. A server that is ending resets it. */
async function isPortFree(port) {
  const socket = connect(port, '127.0.0.1');
  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(STEP_DEADLINE_MS) });
    return false;
  } catch (error) {
    return error.code === 'ECONNREFUSED';
  } finally {
    socket.destroy();
  }
}

/**
 * Wait for the server, which Windows ends shortly after the launch process.
 *
 * Windows sets the exit code of a process before it closes the process's sockets, and
 * Node.js then already reports that the process is gone. So wait for the port too.
 */
async function waitUntilServerEnds({ pid, port }, signal) {
  const deadline = Date.now() + STEP_DEADLINE_MS;
  while (isRunning(pid) || !(await isPortFree(port))) {
    if (Date.now() >= deadline) {
      if (isRunning(pid)) {
        process.kill(pid);
      }
      assert.fail(`${signal} to the launch PID left the server running`);
    }
    await delay(20);
  }
}

/** Start the server on `port`, stop it with the signal, and return the port that it used. */
async function run(command, { name, status }, port) {
  const { argv, executable = argv[0], page } = commands[command];
  const label = argv.slice(0, 2).join(' ');
  const args = [...argv.slice(1), '--host', '127.0.0.1', '--port', String(port), '--strictPort'];
  const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  const listener = await listenerInfo(child.stdout);
  if (isWindows) {
    assert.notEqual(listener.pid, child.pid, 'the launch PID is not the server');
  } else {
    assert.equal(listener.pid, child.pid, 'the launch PID is the server');
  }
  const response = await fetch(`http://127.0.0.1:${listener.port}/`, {
    signal: AbortSignal.timeout(STEP_DEADLINE_MS),
  });
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes(page), `${label} served another page: ${html}`);

  child.kill(name);
  const exit = await once(child, 'exit', { signal: AbortSignal.timeout(STEP_DEADLINE_MS) });
  if (isWindows) {
    await waitUntilServerEnds(listener, name);
  } else {
    assert.ok(await isPortFree(listener.port), `the port is free after ${name}`);
  }
  assert.deepEqual(exit, status);
  console.log(`${label}: ${name} to the launch PID stopped the server`);
  return listener.port;
}

try {
  for (const command of process.argv.slice(2)) {
    let port = 0;
    for (const signal of isWindows ? windowsSignals : unixSignals) {
      // Each later server binds the port that the previous one released.
      port = await run(command, signal, port);
    }
  }
} catch (error) {
  failAndStopGroup(error);
}

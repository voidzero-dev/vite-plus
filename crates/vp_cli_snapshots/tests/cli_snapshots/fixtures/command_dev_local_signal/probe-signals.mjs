import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';

import { STEP_DEADLINE_MS, failAndStopGroup, linesWithin, parseListening } from './helpers.mjs';

// A process manager signals only the launch PID, so nothing else in the
// process group gets the signal.
const commandArgs = { dev: [], preview: ['--outDir', 'preview-output'] };
const signals = [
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

/** Start the server on `port`, stop it with the signal, and return the port that it used. */
async function run(command, { name, status }, port) {
  const args = [command, ...commandArgs[command], '--host', '127.0.0.1'];
  args.push('--port', String(port), '--strictPort');
  const child = spawn('vp', args, { stdio: ['ignore', 'pipe', 'inherit'] });
  const listener = await listenerInfo(child.stdout);
  assert.equal(listener.pid, child.pid, 'the launch PID is the server');
  const response = await fetch(`http://127.0.0.1:${listener.port}/`, {
    signal: AbortSignal.timeout(STEP_DEADLINE_MS),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Project-local Vite/);

  child.kill(name);
  const exit = await once(child, 'exit', { signal: AbortSignal.timeout(STEP_DEADLINE_MS) });
  const socket = connect(listener.port, '127.0.0.1');
  try {
    await assert.rejects(
      once(socket, 'connect', { signal: AbortSignal.timeout(STEP_DEADLINE_MS) }),
      { code: 'ECONNREFUSED' },
      `the port is free after ${name}`,
    );
  } finally {
    socket.destroy();
  }
  assert.deepEqual(exit, status);
  console.log(`vp ${command}: ${name} to the launch PID stopped the server`);
  return listener.port;
}

try {
  for (const command of process.argv.slice(2)) {
    let port = 0;
    for (const signal of signals) {
      // Each later server binds the port that the previous one released.
      port = await run(command, signal, port);
    }
  }
} catch (error) {
  failAndStopGroup(error);
}

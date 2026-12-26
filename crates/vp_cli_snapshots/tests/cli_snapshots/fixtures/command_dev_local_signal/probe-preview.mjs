import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';

import { STEP_DEADLINE_MS, failAndStopGroup, linesWithin, parseListening } from './helpers.mjs';

// A process manager signals only the launcher PID, so nothing else in the
// process group gets the signal.
const args = ['preview', '--outDir', 'preview-output', '--host', '127.0.0.1', '--port', '0'];
const signals = [
  // Vite closes the server on SIGTERM and exits by itself.
  { name: 'SIGTERM', status: [143, null] },
  // Vite does not close the server on SIGINT. The signal ends the process.
  { name: 'SIGINT', status: [null, 'SIGINT'] },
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

async function run({ name, status }) {
  const child = spawn('vp', args, { stdio: ['ignore', 'pipe', 'inherit'] });
  const { port, pid } = await listenerInfo(child.stdout);
  const response = await fetch(`http://127.0.0.1:${port}/`, {
    signal: AbortSignal.timeout(STEP_DEADLINE_MS),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Project-local Vite preview/);

  child.kill(name);
  const exit = await once(child, 'exit', { signal: AbortSignal.timeout(STEP_DEADLINE_MS) });
  const socket = connect(port, '127.0.0.1');
  try {
    await assert.rejects(
      once(socket, 'connect', { signal: AbortSignal.timeout(STEP_DEADLINE_MS) }),
      { code: 'ECONNREFUSED' },
      `the port is free after ${name}`,
    );
  } finally {
    socket.destroy();
  }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `Vite ended after ${name}`);
  assert.deepEqual(exit, status);
  console.log(`${name} to the launch PID closed the port and left no Vite process`);
}

try {
  for (const signal of signals) {
    await run(signal);
  }
} catch (error) {
  failAndStopGroup(error);
}

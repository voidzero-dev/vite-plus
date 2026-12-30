import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const port = process.argv[2];
if (port) {
  // The command in the terminal. It ends by itself if the terminal does not end it.
  connect(Number(port), '127.0.0.1');
  setTimeout(() => process.exit(), 10_000);
} else {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const args = [process.execPath, fileURLToPath(import.meta.url), String(server.address().port)];
  const helper = spawn('vpt', ['print-titles', '--', ...args], { stdio: 'inherit' });
  const [command] = await once(server, 'connection');
  // The runner does the same when a step takes too long.
  helper.kill('SIGKILL');
  await once(command.resume(), 'close', { signal: AbortSignal.timeout(5_000) });
  server.close();
  console.log('the command ended with the helper');
}

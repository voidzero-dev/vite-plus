// Cancel global installs that run through a tool shim, and check that nothing is installed.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { delimiter, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const tool = process.argv[2];
execFileSync('tar', ['-czf', 'canceled-cli.tgz', 'canceled-cli']);
const tarball = readFileSync('canceled-cli.tgz');
const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;

let download;
const server = createServer((request, response) => {
  if (request.url.endsWith('.tgz')) {
    download.resolve(response);
    return;
  }
  const version = {
    name: 'canceled-cli',
    version: '1.0.0',
    bin: 'cli.js',
    dist: { tarball: `${registry}canceled-cli/-/canceled-cli-1.0.0.tgz`, integrity },
  };
  response.setHeader('content-type', 'application/json');
  response.end(
    JSON.stringify({
      name: 'canceled-cli',
      'dist-tags': { latest: '1.0.0' },
      time: { '1.0.0': '2020-01-01T00:00:00.000Z' },
      versions: { '1.0.0': version },
    }),
  );
});
await once(server.listen(0, '127.0.0.1'), 'listening');
const registry = `http://127.0.0.1:${server.address().port}/`;

const env = {
  ...process.env,
  PNPM_HOME: resolve('pnpm-home'),
  BUN_INSTALL_BIN: resolve('bun-bin'),
  PATH: [resolve('pnpm-home/bin'), resolve('bun-bin'), process.env.PATH].join(delimiter),
};
const install = [
  join(process.env.VP_HOME, 'bin', tool),
  'add',
  '-g',
  'canceled-cli',
  '--registry',
  registry,
];
// `set -m` turns on job control, as in an interactive shell. Without a command after it,
// bash would replace itself with the last command.
const inShell = (script) => ['bash', '-c', `set -m; ${script}`, 'bash', ...install];

async function cancel(name, [command, ...args], signal, target) {
  download = Promise.withResolvers();
  const child = spawn(command, args, { env, stdio: ['inherit', 'inherit', 'inherit', 'pipe'] });
  const exited = once(child, 'exit');
  const response = await Promise.race([
    download.promise,
    exited.then(([code]) => assert.fail(`${tool} exited with ${code} before the download`)),
  ]);
  process.kill(await target(child), signal);
  // The install can finish soon after the signal.
  await sleep(50);
  response.end(tarball);
  await exited;
  // An installer that outlives the shim installs the package now.
  for (const deadline = Date.now() + 20_000; isRunning(); await sleep(50)) {
    assert(Date.now() < deadline, `${tool} still runs`);
  }
  const installed = spawnSync('canceled-cli', { env }).error?.code !== 'ENOENT';
  return `${name}: ${installed ? 'installed' : 'not installed'}`;
}

const isRunning = () => spawnSync('pgrep', ['-f', registry]).status === 0;
const childId = (child) => child.pid;
const jobId = async (child) => Number(await once(child.stdio[3], 'data'));
const foregroundGroup = () =>
  -Number(execFileSync('ps', ['-o', 'tpgid=', '-p', String(process.pid)], { encoding: 'utf8' }));

const results = [
  await cancel('SIGINT from a program', install, 'SIGINT', childId),
  await cancel('SIGTERM from a program', install, 'SIGTERM', childId),
  await cancel('kill of a background job', inShell('"$@" & echo $! >&3; wait'), 'SIGTERM', jobId),
  await cancel('Ctrl+C in a shell', inShell('"$@"; true'), 'SIGINT', foregroundGroup),
];
server.close();
// The progress output of the tools depends on the timing.
console.clear();
console.log(results.join('\n'));

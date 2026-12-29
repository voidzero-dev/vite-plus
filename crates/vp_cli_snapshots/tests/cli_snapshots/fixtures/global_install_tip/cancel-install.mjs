// Cancel global installs that run through a tool shim, and check how they end.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { delimiter, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [tool, ...cases] = process.argv.slice(2);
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
  // The node shim puts its own npm first on PATH. Run the npm shim anyway.
  VP_PATH_INJECTED_TOOLS: '',
  PNPM_HOME: resolve('pnpm-home'),
  BUN_INSTALL_BIN: resolve('bun-bin'),
  PATH: [resolve('pnpm-home/bin'), resolve('bun-bin'), process.env.PATH].join(delimiter),
};

function groupExists(id) {
  try {
    return process.kill(-id, 0);
  } catch {
    return false;
  }
}

async function cancel(signal, target) {
  download = Promise.withResolvers();
  // The terminal makes the tip apply, so the shim waits for the tool. Its own process
  // group keeps a group signal away from this script.
  const shim = spawn(
    join(process.env.VP_HOME, 'bin', tool),
    ['install', '-g', 'canceled-cli', '--registry', registry],
    // A download from the cache would end the install before the signal.
    {
      env: { ...env, npm_config_cache: resolve(`cache-${signal}-${target}`) },
      stdio: 'inherit',
      detached: true,
    },
  );
  const exited = once(shim, 'exit');
  const response = await Promise.race([
    download.promise,
    exited.then(([code]) => assert.fail(`${tool} exited with ${code} before the download`)),
  ]);
  process.kill(target === 'group' ? -shim.pid : shim.pid, signal);
  // npm rolls the install back, but only when the current download ends.
  await Promise.race([exited, sleep(2_000)]);
  response.end(tarball);
  const [code, endSignal] = await exited;
  // An installer that outlives the shim installs the package now.
  for (const deadline = Date.now() + 20_000; groupExists(shim.pid); await sleep(50)) {
    assert(Date.now() < deadline, `${tool} still runs`);
  }
  const installed = spawnSync('canceled-cli', { env }).error?.code !== 'ENOENT';
  return `${signal} to the ${target}: ${endSignal ?? `exit code ${code}`}, ${installed ? 'installed' : 'not installed'}`;
}

const results = [];
for (const item of cases) {
  results.push(await cancel(...item.split(':')));
}
server.close();
// The progress output of the tools depends on the timing.
console.clear();
console.log(results.join('\n'));

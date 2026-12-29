// Send SIGTERM to a tool shim during a global install, and check that no installer is left.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { delimiter, join, resolve } from 'node:path';

const tool = process.argv[2];
const version = '1.0.0';
const tarball = Promise.withResolvers();
const server = createServer((request, response) => {
  if (request.url.endsWith('.tgz')) {
    // Never answer, so the installer waits until the signal ends it.
    tarball.resolve(response);
    return;
  }
  response.setHeader('content-type', 'application/json');
  response.end(
    JSON.stringify({
      name: 'canceled-cli',
      'dist-tags': { latest: version },
      time: { [version]: '2020-01-01T00:00:00.000Z' },
      versions: {
        [version]: {
          name: 'canceled-cli',
          version,
          bin: 'cli.js',
          dist: {
            tarball: `${registry}canceled-cli/-/canceled-cli-${version}.tgz`,
            integrity: `sha512-${Buffer.alloc(64).toString('base64')}`,
          },
        },
      },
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
// The terminal makes the tip apply, so the shim waits for the tool.
const shim = spawn(
  join(process.env.VP_HOME, 'bin', tool),
  ['add', '-g', 'canceled-cli', '--registry', registry],
  { env, stdio: 'inherit' },
);
const exited = once(shim, 'exit');
const response = await Promise.race([
  tarball.promise,
  exited.then(([code]) => assert.fail(`${tool} exited with ${code} before the download`)),
]);
const disconnected = once(response, 'close', { signal: AbortSignal.timeout(10_000) });
shim.kill('SIGTERM');
const [code] = await exited;
// An installer that outlives the shim keeps its connection and installs the package later.
await disconnected;
assert.equal(spawnSync('canceled-cli', { env }).error?.code, 'ENOENT');
server.close();

// The progress output of the installer depends on the timing.
console.clear();
console.log(`exit code ${code}, no installer left, canceled-cli is not installed`);

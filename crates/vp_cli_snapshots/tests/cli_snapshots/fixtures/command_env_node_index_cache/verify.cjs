const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { mkdirSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { dirname, join, resolve } = require('node:path');
const { promisify } = require('node:util');

// Use a private runtime cache. The runner shares its own Node.js installs across cases.
const home = resolve('home');
const env = { ...process.env, VP_HOME: home, TEST_NODE: process.execPath };
delete env.VP_NODE_VERSION;

function installNode(version) {
  const file = join(home, 'js_runtime/node', version, 'bin/node');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `#!/bin/sh\nFAKE_NODE_VERSION=v${version} exec "$TEST_NODE" "$@"\n`,
    { mode: 0o755 },
  );
}

// A stub local CLI reports which installed Node.js the global CLI selected to run it.
const stub = join('node_modules', 'vite-plus');
mkdirSync(join(stub, 'dist'), { recursive: true });
writeFileSync(join(stub, 'package.json'), '{ "name": "vite-plus", "version": "0.0.0" }\n');
writeFileSync(join(stub, 'dist', 'bin.js'), 'console.log(process.env.FAKE_NODE_VERSION);\n');

function requireNode(range) {
  writeFileSync('package.json', JSON.stringify({ name: 'demo', engines: { node: range } }));
}

// Serve a release index that marks `lts` as the only LTS version.
async function startMirror(lts, { revalidate = false } = {}) {
  const mirror = { hits: 0 };
  const versions = ['24.1.0', '22.12.0'].map((v) => ({ version: `v${v}`, lts: v === lts && 'Fixture' }));
  mirror.server = createServer((request, response) => {
    mirror.hits += 1;
    if (revalidate) {
      response.setHeader('cache-control', 'max-age=0');
      response.setHeader('etag', '"index"');
      if (mirror.hits > 1) {
        assert.equal(request.headers['if-none-match'], '"index"');
        response.writeHead(304).end();
        return;
      }
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(versions));
  });
  await new Promise((done) => mirror.server.listen(0, '127.0.0.1', done));
  mirror.url = `http://127.0.0.1:${mirror.server.address().port}`;
  return mirror;
}

async function selectedNode(mirrorUrl) {
  const { stdout } = await promisify(execFile)('vp', ['lint'], {
    env: { ...env, VP_NODE_DIST_MIRROR: mirrorUrl },
    encoding: 'utf8',
    timeout: 10000,
  });
  return stdout.trim();
}

(async () => {
  installNode('22.12.0');
  requireNode('^22');
  assert.equal(await selectedNode('http://127.0.0.1:1'), 'v22.12.0');
  console.log('A single installed match resolves without the release index.');

  installNode('24.1.0');
  requireNode('>=22');
  const first = await startMirror('24.1.0');
  const second = await startMirror('22.12.0', { revalidate: true });
  try {
    assert.equal(await selectedNode(first.url), 'v24.1.0');
    assert.equal(await selectedNode(second.url), 'v22.12.0');
    assert.deepEqual([first.hits, second.hits], [1, 1]);
    console.log("After a mirror switch, the new mirror's index selects the LTS install.");

    assert.equal(await selectedNode(second.url), 'v22.12.0');
    assert.equal(await selectedNode(second.url), 'v22.12.0');
    assert.equal(second.hits, 3);
    console.log('A 304 with max-age=0 revalidates the index on the next lookup.');
  } finally {
    first.server.close();
    second.server.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

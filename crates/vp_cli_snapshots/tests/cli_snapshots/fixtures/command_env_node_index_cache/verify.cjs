const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { dirname, join, resolve } = require('node:path');
const { promisify } = require('node:util');

// Use a private runtime cache. The runner shares its own Node.js installs across cases.
const home = resolve('home');
const env = { ...process.env, VP_HOME: home, TEST_NODE: process.execPath };
delete env.VP_NODE_VERSION;
const nodeShim = join(process.env.VP_HOME, 'bin/node');

function installNode(version) {
  const file = join(home, 'js_runtime/node', version, 'bin/node');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `#!/bin/sh\nif [ "$1" = "-v" ]; then echo v${version}; exit 0; fi\nFAKE_NODE_VERSION=v${version} exec "$TEST_NODE" "$@"\n`,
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

async function run(command, args, mirrorUrl) {
  const { stdout } = await promisify(execFile)(command, args, {
    env: { ...env, VP_NODE_DIST_MIRROR: mirrorUrl },
    encoding: 'utf8',
    timeout: 10000,
  });
  return stdout.trim();
}

(async () => {
  const offline = 'http://127.0.0.1:1';
  const selectedNode = (mirror) => run('vp', ['lint'], mirror);
  const nodeVersion = (mirror) => run(nodeShim, ['-v'], mirror);
  installNode('22.12.0');
  requireNode('>=22');
  assert.equal(await selectedNode(offline), 'v22.12.0');
  assert.equal(await nodeVersion(offline), 'v22.12.0');
  const current = JSON.parse(await run('vp', ['env', 'current', 'node', '--json'], offline));
  assert.equal(current.node.version, '22.12.0');
  assert.equal(current.node.installed, true);
  console.log('vp lint, node -v and vp env current reuse the only installed match offline.');

  installNode('24.1.0');
  const first = await startMirror('24.1.0');
  const second = await startMirror('22.12.0', { revalidate: true });
  try {
    assert.equal(await selectedNode(first.url), 'v24.1.0');
    assert.equal(await nodeVersion(first.url), 'v24.1.0');
    assert.equal(await selectedNode(second.url), 'v22.12.0');
    assert.deepEqual([first.hits, second.hits], [1, 1]);
    console.log("After a mirror switch, the new mirror's index selects the LTS install.");

    assert.equal(await selectedNode(second.url), 'v22.12.0');
    assert.equal(await selectedNode(second.url), 'v22.12.0');
    assert.equal(second.hits, 3);
    console.log('A 304 with max-age=0 revalidates the index on the next lookup.');

    assert.equal(await nodeVersion(second.url), 'v22.12.0');
    assert.equal(second.hits, 4);
    assert.equal(await nodeVersion(second.url), 'v22.12.0');
    assert.equal(second.hits, 4);
    console.log('A warm shim reuses its range selection while the preferred install stays the same.');

    rmSync(join(home, 'js_runtime/node/22.12.0'), { recursive: true });
    assert.equal(await nodeVersion(offline), 'v24.1.0');
    console.log('The Node.js shim follows installs and removals in the same project.');
  } finally {
    first.server.close();
    second.server.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

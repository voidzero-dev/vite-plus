import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

import { createArchive } from './archive.mjs';

const root = path.resolve('homebrew-test');
const source =
  process.env.TEST_VP_BINARY ?? fs.realpathSync(path.join(process.env.VP_HOME, 'bin/vp'));
const checkout = process.env.TEST_VP_BINARY
  ? path.resolve(import.meta.dirname, '../../../../../..')
  : path.resolve(
      fs.realpathSync(path.join(process.env.VP_HOME, 'current/node_modules/vite-plus')),
      '../..',
    );
const installNode = fs.readFileSync(path.join(checkout, '.node-version'), 'utf8').trim();
const compatibleNode = '22.23.4';
const runtimeNode = '99.0.0';
assert.notEqual(installNode, runtimeNode);
assert.notEqual(installNode, compatibleNode);
const node = fs.realpathSync(process.execPath);
const npmRoot = path.resolve(path.dirname(node), '../lib/node_modules/npm');
assert.ok(
  fs.existsSync(path.join(npmRoot, 'bin/npm-cli.js')),
  'fixture needs Node with bundled npm',
);
fs.mkdirSync(root, { recursive: true });
const originalEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^(VP_|XDG_|npm_|NPM_|PNPM_)/.test(key)),
);
const token = 'synthetic-homebrew-token';
const installer = fs.readFileSync(path.join(checkout, 'crates/vp_setup/src/install.rs'), 'utf8');
const pin = /const PINNED_PNPM_VERSION: &str = "([^"]+)";/.exec(installer)[1];
// short_fingerprint(PINNED_PNPM_INTEGRITY) in crates/vp_setup/src/install.rs (the
// first 32 hex of its SHA-256). The bundled pnpm is pinned, so setup verifies its
// download against that integrity; a fake tarball cannot match it, so tests seed
// the stub at the pinned install's content key instead.
const pnpmIntegrity = /const PINNED_PNPM_INTEGRITY: &str = "([^"]+)";/.exec(installer)[1];
const SETUP_PNPM_KEY = createHash('sha256').update(pnpmIntegrity).digest('hex').slice(0, 32);
const lockfile = "lockfileVersion: '9.0'\n";
fs.writeFileSync(
  path.join(root, 'package.json'),
  JSON.stringify({ name: 'homebrew-fixture', packageManager: `pnpm@${pin}` }),
);

async function run(binary, args, env, cwd = root, status = 0) {
  const child = spawn(binary, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '',
    stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null, stderr);
  assert.equal(code, status, stdout + stderr);
  assert.ok(!stdout.includes(token) && !stderr.includes(token), 'credentials leaked');
  return { stdout, stderr };
}

const pnpmCode = `
  const fs = require('node:fs');
  const assert = require('node:assert/strict');
  if (process.argv.includes('install')) {
    assert.equal(process.env.TEST_NODE_VERSION, process.env.TEST_EXPECTED_INSTALL_NODE);
    if (process.env.TEST_USERCONFIG) {
      assert.equal(process.env.npm_config_userconfig, process.env.TEST_USERCONFIG);
      assert.equal(process.env.NPM_CONFIG_USERCONFIG, process.env.TEST_USERCONFIG);
      assert.ok(fs.readFileSync(process.env.npm_config_userconfig, 'utf8').includes('registry=' + process.env.TEST_REGISTRY + '/registry/'));
    }
    assert.ok(process.argv.includes('--frozen-lockfile'));
    assert.equal(fs.readFileSync('pnpm-lock.yaml', 'utf8'), ${JSON.stringify(lockfile)});
    const version = JSON.parse(fs.readFileSync('package.json')).dependencies['vite-plus'];
    fetch(process.env.TEST_REGISTRY + '/installed').then(response => {
      if (!response.ok) { console.error(process.env.NPM_TOKEN); process.exit(17); }
      fs.mkdirSync('node_modules/vite-plus/dist', { recursive: true });
      fs.writeFileSync('node_modules/vite-plus/package.json', JSON.stringify({ name: 'vite-plus', version }));
      fs.writeFileSync('node_modules/vite-plus/dist/bin.js', "require('node:fs').writeFileSync(process.env.TEST_CLI_BINARY, process.env.VP_CLI_BIN); console.log('homebrew user CLI')");
    });
  } else { console.log('pinned pnpm tool'); }
`;
const archive = createArchive({
  'package/package.json': JSON.stringify({
    name: 'pnpm',
    version: pin,
    engines: { node: '>=18.12' },
    bin: { pnpm: 'bin/pnpm.cjs', pnpx: 'bin/pnpx.cjs' },
  }),
  'package/bin/pnpm.cjs': pnpmCode,
  'package/bin/pnpx.cjs': pnpmCode,
});
const integrity = 'sha512-' + createHash('sha512').update(archive).digest('base64');
function nodeScript(version) {
  return `#!/bin/sh\nexport TEST_NODE_VERSION=${version}\nexec "$TEST_SYSTEM_NODE" "$@"\n`;
}
// A small local Node distribution keeps fresh-root setup independent of the network.
const nodeArchives = new Map(
  [installNode, compatibleNode, runtimeNode].flatMap((version) =>
    [
      'darwin-x64',
      'darwin-arm64',
      'linux-x64',
      'linux-arm64',
      'linux-x64-musl',
      'linux-arm64-musl',
    ].map((platform) => {
      const directory = `node-v${version}-${platform}`;
      return [
        `/v${version}/${directory}.tar.gz`,
        createArchive({ [`${directory}/bin/node`]: nodeScript(version) }),
      ];
    }),
  ),
);
const nodeDownloads = new Map();
let downloads = 0,
  installs = 0,
  indexRequests = 0,
  registryRequests = 0,
  rejectInstall = false,
  corrupt = false;
let authorization = `Bearer ${token}`;
const server = createServer((request, response) => {
  if (request.url?.startsWith('/registry/')) registryRequests++;
  if (request.url === '/index.json') {
    indexRequests++;
    return response.end(JSON.stringify([{ version: `v${runtimeNode}`, lts: 'Fixture' }]));
  }
  if (request.url?.endsWith('/SHASUMS256.txt.asc')) return response.writeHead(404).end();
  const checksum = /^\/v(\d+\.\d+\.\d+)\/SHASUMS256\.txt$/.exec(request.url);
  if (checksum) {
    return response.end(
      [...nodeArchives]
        .filter(([name]) => name.startsWith(`/v${checksum[1]}/`))
        .map(
          ([name, data]) =>
            `${createHash('sha256').update(data).digest('hex')}  ${path.basename(name)}\n`,
        )
        .join(''),
    );
  }
  const nodeArchive = nodeArchives.get(request.url);
  if (nodeArchive) {
    const version = request.url.split('/')[1].slice(1);
    nodeDownloads.set(version, (nodeDownloads.get(version) ?? 0) + 1);
    return response.end(nodeArchive);
  }
  if (request.url === '/installed') {
    installs++;
    return response.writeHead(rejectInstall ? 500 : 200).end();
  }
  if (request.headers.authorization !== authorization)
    return response.writeHead(401).end('Unauthorized');
  if (request.url === `/registry/pnpm/${pin}`) {
    return response.end(
      JSON.stringify({
        name: 'pnpm',
        version: pin,
        dist: { tarball: `${url}/registry/custom-pnpm.tgz`, integrity },
      }),
    );
  }
  if (request.url === '/registry/custom-pnpm.tgz') {
    downloads++;
    return response.end(corrupt ? Buffer.concat([archive, Buffer.from('corrupt')]) : archive);
  }
  response.writeHead(404).end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = `http://127.0.0.1:${server.address().port}`;
const publicVp = path.join(root, 'brew/bin/vp');

function keg(version) {
  const prefix = path.join(root, 'brew/Cellar/vp', version);
  fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(prefix, 'libexec'));
  fs.copyFileSync(source, path.join(prefix, 'libexec/vp'));
  fs.writeFileSync(path.join(prefix, 'libexec/vp-install-lock.yaml'), lockfile);
  fs.chmodSync(path.join(prefix, 'libexec/vp'), 0o555);
  fs.symlinkSync('../libexec/vp', path.join(prefix, 'bin/vp'));
  fs.writeFileSync(
    path.join(prefix, 'INSTALL_RECEIPT.json'),
    JSON.stringify({
      homebrew_version: '7.0.2',
      source: { tap: 'voidzero-dev/vite-plus', path: '/tap/HomebrewFormula/vp.rb' },
    }),
  );
  fs.chmodSync(path.join(prefix, 'bin'), 0o555);
  fs.chmodSync(path.join(prefix, 'libexec'), 0o555);
  fs.chmodSync(prefix, 0o555);
  return prefix;
}

// Write a runnable stub pnpm install under `dataDir`, at both the pinned install's
// content key and the version-directory root (for the unpinned `pn`/`pnx` shim),
// so neither the setup bootstrap nor the shim downloads it.
function seedStubPnpm(dataDir) {
  for (const key of [SETUP_PNPM_KEY, null]) {
    // A pinned install lives under the hidden verified namespace; the unpinned
    // install stays at the version-directory root.
    const install = key
      ? path.join(dataDir, 'package_manager/pnpm/.verified-v1', pin, key, 'pnpm')
      : path.join(dataDir, 'package_manager/pnpm', pin, 'pnpm');
    const bin = path.join(install, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(
      path.join(install, 'package.json'),
      JSON.stringify({
        name: 'pnpm',
        version: pin,
        engines: { node: '>=18.12' },
        bin: { pnpm: 'bin/pnpm.cjs', pnpx: 'bin/pnpx.cjs' },
      }),
    );
    for (const tool of ['pnpm', 'pnpx']) {
      fs.writeFileSync(path.join(bin, `${tool}.cjs`), pnpmCode);
      fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\nexec node "$(dirname "$0")/${tool}.cjs" "$@"\n`, {
        mode: 0o755,
      });
    }
  }
}

function environment(
  name,
  auth = true,
  seedRuntime = true,
  seedInstallRuntime = seedRuntime,
  // Default to `auth`: an unauthenticated scenario's failure is at the
  // auth-protected pnpm download, so it must download (and 401) rather than reuse
  // a seed. Authenticated scenarios seed so setup reuses pnpm instead of failing
  // the integrity pin on a fake download.
  seedPnpm = auth,
  // Homebrew vp ignores VP_HOME. Without a script install, it uses the split
  // layout under HOME. After a script install, it keeps the single root in
  // ~/.vite-plus, which it detects by the `current` entry there.
  layout = 'split',
) {
  const home = path.join(root, name);
  const legacy = path.join(home, '.vite-plus');
  const data = layout === 'legacy' ? legacy : path.join(home, '.local/share/vite-plus');
  const config = layout === 'legacy' ? legacy : path.join(home, '.config/vite-plus');
  fs.mkdirSync(home, { recursive: true });
  if (layout === 'legacy') fs.mkdirSync(path.join(legacy, 'current'), { recursive: true });
  if (seedRuntime) {
    for (const version of seedInstallRuntime ? [runtimeNode, installNode] : [runtimeNode]) {
      const nodeRoot = path.join(data, 'js_runtime/node', version);
      fs.mkdirSync(path.join(nodeRoot, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(nodeRoot, 'lib/node_modules'), { recursive: true });
      fs.writeFileSync(path.join(nodeRoot, 'bin/node'), nodeScript(version), { mode: 0o755 });
      fs.symlinkSync(npmRoot, path.join(nodeRoot, 'lib/node_modules/npm'));
      for (const command of ['npm', 'npx']) {
        fs.symlinkSync(
          `../lib/node_modules/npm/bin/${command}-cli.js`,
          path.join(nodeRoot, 'bin', command),
        );
      }
    }
    // Existing installations already have their tool and dependency-install runtimes.
    fs.writeFileSync(path.join(data, '.vp-owned'), 'vite-plus-owned-directory\n');
  }
  if (seedPnpm) seedStubPnpm(data);
  fs.writeFileSync(
    path.join(home, '.npmrc'),
    `registry=${url}/registry/\n${auth ? `//127.0.0.1:${server.address().port}/registry/:_authToken=\${NPM_TOKEN}\n` : ''}`,
  );
  return {
    ...originalEnv,
    HOME: home,
    TEST_VP_DATA: data,
    TEST_VP_CONFIG: config,
    VP_SELF_SETUP_NO_MODIFY_PATH: '1',
    VP_NODE_DIST_MIRROR: url,
    VP_NODE_MANAGER: 'yes',
    VP_PM_MANAGER: 'no',
    VP_PNPM_MANAGER: 'yes',
    NPM_TOKEN: token,
    TEST_REGISTRY: url,
    TEST_SYSTEM_NODE: node,
    TEST_EXPECTED_INSTALL_NODE: installNode,
    TEST_CLI_BINARY: path.join(home, 'vp-path'),
    npm_config_fetch_retries: '0',
    npm_config_cache: path.join(home, 'npm-cache'),
    PATH: [
      path.join(data, 'bin'),
      path.join(root, 'brew/bin'),
      path.dirname(node),
      '/usr/bin',
      '/bin',
      path.join(data, 'fallback-bin'),
    ].join(path.delimiter),
  };
}

// Start without a managed runtime or pnpm. Each case adds only the tools it needs.
function freshModeEnvironment(name, { auth = false } = {}) {
  const env = environment(name, auth, false, false, false);
  env.PATH = path.dirname(publicVp);
  return env;
}

function addSystemBin(env) {
  const bin = path.join(env.HOME, 'system-bin');
  fs.mkdirSync(bin);
  env.PATH = [bin, env.PATH].join(path.delimiter);
  return bin;
}

function bashModeEnvironment(name) {
  const env = freshModeEnvironment(name);
  env.VP_NODE_MANAGER = 'no';
  delete env.VP_PNPM_MANAGER;
  delete env.VP_SELF_SETUP_NO_MODIFY_PATH;
  const systemBin = addSystemBin(env);
  fs.symlinkSync('/bin/bash', path.join(systemBin, 'bash'));
  return { env, systemBin, profile: path.join(env.HOME, '.bashrc') };
}

function readConfig(env) {
  return JSON.parse(fs.readFileSync(path.join(env.TEST_VP_CONFIG, 'config.json'), 'utf8'));
}

// Completion scripts can run before the shell adds Homebrew to PATH.
async function checkShellStartup(env) {
  const vp = path.join(env.TEST_VP_DATA, 'bin/vp');
  assert.equal(fs.readlinkSync(vp), publicVp);
  const startup = { ...env, PATH: '/usr/bin:/bin' };
  async function check(shell, args) {
    const result = await run(shell, args, startup);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout.split('\n')[0], vp);
    assert.match(result.stdout, /vp v\d+\./);
  }

  await check('/bin/bash', ['-c', '. "$TEST_VP_CONFIG/env"; type -P vp; vp --version']);
  const fish = process.env.PATH.split(path.delimiter)
    .filter(path.isAbsolute)
    .map((dir) => path.join(dir, 'fish'))
    .find((file) => fs.existsSync(file));
  if (fish) {
    await check(fish, [
      '--no-config',
      '-c',
      'source "$TEST_VP_CONFIG/env.fish"; command -s vp; vp --version',
    ]);
  }
}

function userPackage(env) {
  const versions = path.join(env.TEST_VP_DATA, 'cli-packages');
  const version = fs.readdirSync(versions)[0];
  return path.join(versions, version, fs.readdirSync(path.join(versions, version))[0]);
}

function unlock(prefix) {
  fs.chmodSync(prefix, 0o755);
  fs.chmodSync(path.join(prefix, 'bin'), 0o755);
  fs.chmodSync(path.join(prefix, 'libexec'), 0o755);
}

try {
  const old = keg('old');
  fs.mkdirSync(path.dirname(publicVp), { recursive: true });
  fs.symlinkSync(path.join(old, 'bin/vp'), publicVp);
  // A scoped first command must detect system tools even without a PM preference.
  const { env: scoped, systemBin: tools, profile: readOnlyProfile } =
    bashModeEnvironment('scoped-mode');
  delete scoped.VP_PM_MANAGER;
  fs.symlinkSync(path.join(npmRoot, 'bin/npm-cli.js'), path.join(tools, 'npm'));
  // A read-only profile may prevent automatic activation, but must not block the change.
  fs.writeFileSync(readOnlyProfile, '# managed externally\n', { mode: 0o444 });
  const changed = await run(publicVp, ['env', 'on', 'pnpm'], scoped);
  if (process.getuid() !== 0) assert.match(changed.stderr, /Could not configure shell profiles/);
  assert.ok(fs.existsSync(path.join(scoped.TEST_VP_CONFIG, 'env')));
  assert.ok(fs.existsSync(path.join(scoped.TEST_VP_DATA, 'fallback-bin/npm')));
  assert.ok(!fs.existsSync(path.join(scoped.TEST_VP_DATA, 'bin/npm')));
  assert.ok(fs.existsSync(path.join(scoped.TEST_VP_DATA, 'bin/pnpm')));

  for (const shared of [false, true]) {
    const name = shared ? 'shared-mode' : 'fresh-mode';
    const { env: fresh, systemBin, profile } = bashModeEnvironment(name);
    fs.symlinkSync(node, path.join(systemBin, 'node'));
    fs.writeFileSync(profile, '# existing profile\n');
    fs.mkdirSync(fresh.TEST_VP_DATA, { recursive: true });
    const keep = path.join(fresh.TEST_VP_DATA, 'keep');
    if (shared) fs.writeFileSync(keep, 'unmanaged');
    const before = [registryRequests, indexRequests, installs];
    await run(publicVp, ['env', 'on', 'pnpm'], fresh);
    const config = readConfig(fresh);
    assert.equal(config.nodeShimMode, 'system_first');
    assert.deepEqual(config.packageManagerShimModes, {
      npm: 'system_first',
      pnpm: 'managed',
      yarn: 'system_first',
      bun: 'system_first',
    });
    assert.equal(fs.existsSync(path.join(fresh.TEST_VP_DATA, '.vp-owned')), !shared);
    assert.ok(fs.existsSync(path.join(fresh.TEST_VP_CONFIG, 'env')));
    assert.ok(fs.readFileSync(profile, 'utf8').includes(path.join(fresh.TEST_VP_CONFIG, 'env')));
    const shell = await run(
      'bash',
      ['-c', '. "$HOME/.bashrc"; command -v pnpm; command -v node'],
      fresh,
    );
    assert.deepEqual(shell.stdout.trim().split('\n'), [
      path.join(fresh.TEST_VP_DATA, 'bin/pnpm'),
      path.join(systemBin, 'node'),
    ]);
    await run(publicVp, ['implode', '--yes'], fresh);
    if (shared) assert.equal(fs.readFileSync(keep, 'utf8'), 'unmanaged');
    else assert.ok(!fs.existsSync(fresh.TEST_VP_DATA) && !fs.existsSync(fresh.TEST_VP_CONFIG));
    assert.deepEqual([registryRequests, indexRequests, installs], before);
  }
  const env = environment('user');
  const userNpmrc = fs.readFileSync(path.join(env.HOME, '.npmrc'), 'utf8');
  rejectInstall = true;
  await run(publicVp, ['--help'], env, root, 1);
  assert.equal(indexRequests, 0, 'dependency setup must use the release pin without resolving LTS');
  const settingsFile = path.join(env.TEST_VP_CONFIG, 'config.json');
  const preferences = fs.readFileSync(settingsFile, 'utf8');
  assert.ok(!fs.existsSync(path.join(userPackage(env), 'node_modules/.vp-install-complete')));
  const failureLog = fs.readFileSync(path.join(userPackage(env), '../upgrade.log'), 'utf8');
  assert.ok(failureLog.includes('exit code 17') && !failureLog.includes(token));
  for (const name of ['VP_NODE_MANAGER', 'VP_PM_MANAGER', 'VP_PNPM_MANAGER']) delete env[name];
  rejectInstall = false;
  const retry = await Promise.all([run(publicVp, ['--help'], env), run(publicVp, ['--help'], env)]);
  assert.equal(installs, 2, 'retry must install once across concurrent launches');
  assert.equal(downloads, 0, 'setup and retry must reuse the provisioned pnpm, never downloading it');
  assert.equal(indexRequests, 0, 'dependency retries must also use the release pin');
  assert.ok(retry.every((result) => !result.stderr.includes('manage Node')));
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), preferences);
  assert.ok(!fs.existsSync(path.join(old, 'bin/.vp-setup-complete')));
  assert.equal(
    fs.readFileSync(path.join(userPackage(env), 'bin/vp-install-lock.yaml'), 'utf8'),
    lockfile,
  );
  assert.equal(
    fs
      .readFileSync(path.join(userPackage(env), 'node_modules/.vp-install-complete'))
      .toString('hex'),
    createHash('sha256').update(lockfile).digest('hex'),
  );
  console.log('First use copies the release lockfile and records a successful frozen install.');
  assert.ok(!fs.existsSync(path.join(env.TEST_VP_DATA, 'current')));
  assert.equal(fs.readlinkSync(path.join(env.TEST_VP_DATA, 'bin/vp')), publicVp);
  assert.equal(fs.readlinkSync(path.join(env.TEST_VP_DATA, 'fallback-bin/npm')), publicVp);
  console.log(
    'Authenticated first use retries once, preserves preferences, and serializes concurrent setup.',
  );

  const cli = await run(path.join(env.TEST_VP_DATA, 'bin/vp'), ['sync-versions', '--json'], env);
  assert.equal(cli.stdout.trim(), 'homebrew user CLI');
  const savedBinary = fs.readFileSync(env.TEST_CLI_BINARY, 'utf8');
  assert.equal(savedBinary, publicVp);
  const replacement = keg('new');
  fs.unlinkSync(publicVp);
  fs.symlinkSync(path.join(replacement, 'bin/vp'), publicVp);
  unlock(old);
  fs.rmSync(old, { recursive: true });
  await run(savedBinary, ['--help'], env);
  await run(path.join(env.TEST_VP_DATA, 'bin/vp'), ['--help'], env);
  const runtime = await run(
    path.join(env.TEST_VP_DATA, 'bin/node'),
    ['-p', 'process.env.TEST_NODE_VERSION'],
    env,
  );
  assert.equal(runtime.stdout.trim(), runtimeNode, 'normal Node selection must still resolve LTS');
  for (const shim of ['pn', 'pnx']) {
    const output = await run(path.join(env.TEST_VP_DATA, 'bin', shim), ['--version'], env);
    assert.equal(output.stdout.trim(), 'pinned pnpm tool');
  }
  await run(path.join(env.TEST_VP_DATA, 'fallback-bin/npm'), ['--version'], env);
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), preferences);
  assert.equal(installs, 2);
  console.log('CLI, Node, npm, pn, and pnx shims survive Cellar replacement and removal.');

  fs.writeFileSync(path.join(userPackage(env), 'pnpm-lock.yaml'), 'interrupted resolution');
  rejectInstall = true;
  await run(publicVp, ['--help'], env, root, 1);
  assert.ok(!fs.existsSync(path.join(userPackage(env), 'node_modules/.vp-install-complete')));
  rejectInstall = false;
  await run(publicVp, ['--help'], env);
  assert.equal(installs, 4);
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), preferences);
  console.log('A failed frozen refresh invalidates completion and retries with saved preferences.');

  const sharedReceipt = path.join(userPackage(env), 'node_modules/.vp-install-complete');
  async function checkIncompleteDependencies() {
    const requestsBefore = registryRequests;
    const installsBefore = installs;
    const receiptBefore = fs.existsSync(sharedReceipt) ? fs.readFileSync(sharedReceipt) : undefined;
    const result = await run(publicVp, ['env', 'doctor', 'node'], env, root, 1);
    assert.match(result.stdout, /CLI dependencies.*\(incomplete\)/);
    assert.ok(result.stdout.includes("Run 'vp --help' to retry CLI dependency setup."));
    assert.ok(!result.stdout.includes('All checks passed'));
    assert.equal(registryRequests, requestsBefore, 'doctor must not access the registry');
    assert.equal(installs, installsBefore, 'doctor must not install dependencies');
    assert.deepEqual(
      fs.existsSync(sharedReceipt) ? fs.readFileSync(sharedReceipt) : undefined,
      receiptBefore,
      'doctor must not change the completion receipt',
    );
  }
  fs.unlinkSync(sharedReceipt);
  await checkIncompleteDependencies();
  const incomplete = await run(
    publicVp,
    ['--help'],
    { ...env, VP_SKIP_DEPS_INSTALL: '1' },
    root,
    1,
  );
  assert.ok(incomplete.stderr.includes('no matching completion receipt'));
  assert.equal(installs, 4, 'a dependency bypass must fail without entering a setup loop');
  await run(publicVp, ['--help'], env);
  assert.equal(installs, 5, 'missing shared receipt must trigger dependency repair');
  fs.writeFileSync(sharedReceipt, 'corrupt');
  await checkIncompleteDependencies();
  await run(publicVp, ['--help'], env);
  assert.equal(installs, 6, 'invalid shared receipt must trigger dependency repair');
  // The binary and version stay unchanged, but the companion now identifies a new payload.
  const publishedLock = path.join(replacement, 'libexec/vp-install-lock.yaml');
  fs.writeFileSync(publishedLock, lockfile + '# replacement companion\n');
  const copiedLock = path.join(userPackage(env), 'bin/vp-install-lock.yaml');
  rejectInstall = true;
  await run(publicVp, ['--help'], env, root, 1);
  assert.equal(fs.readFileSync(copiedLock, 'utf8'), lockfile + '# replacement companion\n');
  assert.ok(!fs.existsSync(sharedReceipt));
  fs.writeFileSync(publishedLock, lockfile);
  rejectInstall = false;
  await run(publicVp, ['--help'], env);
  assert.equal(installs, 7, 'restoring the companion must repair its dependency installation');
  const repaired = fs.readFileSync(sharedReceipt);
  assert.equal(repaired.toString('hex'), createHash('sha256').update(lockfile).digest('hex'));
  await run(publicVp, ['--help'], env);
  assert.equal(installs, 7, 'completed repair must be reused');
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), preferences);
  console.log(
    'Missing receipts, corrupt receipts, and changed companions trigger dependency repair.',
  );

  const upgrade = await run(publicVp, ['upgrade'], env, root, 1);
  assert.ok(upgrade.stderr.includes('brew upgrade voidzero-dev/vite-plus/vp'));
  const outdated = await run(publicVp, ['upgrade', '--check'], env);
  assert.ok(
    (outdated.stdout + outdated.stderr).includes('brew outdated voidzero-dev/vite-plus/vp'),
  );
  const doctor = await run(publicVp, ['env', 'doctor', 'node'], env);
  assert.ok(doctor.stdout.includes('CLI dependencies'));
  assert.ok(!doctor.stdout.includes('(incomplete)'));
  console.log('Doctor reports missing or corrupt dependency receipts without registry access.');
  const secondUser = environment('second-user', true, true, true, true, 'legacy');
  // Model migration from a script install with a managed global package.
  const previous = path.join(secondUser.TEST_VP_DATA, 'current/bin/vp');
  fs.mkdirSync(path.dirname(previous), { recursive: true });
  fs.copyFileSync(source, previous);
  fs.mkdirSync(path.join(secondUser.TEST_VP_DATA, 'bins'));
  const metadata = path.join(secondUser.TEST_VP_DATA, 'bins/global-tool.json');
  fs.writeFileSync(
    metadata,
    JSON.stringify({
      name: 'global-tool',
      package: 'global-tool',
      version: '1.0.0',
      nodeVersion: '99.0.0',
      source: 'vp',
    }),
  );
  fs.mkdirSync(path.join(secondUser.TEST_VP_DATA, 'bin'));
  const globalShim = path.join(secondUser.TEST_VP_DATA, 'bin/global-tool');
  fs.symlinkSync(previous, globalShim);
  await run(publicVp, ['--help'], secondUser);
  assert.equal(installs, 8);
  assert.notEqual(userPackage(env), userPackage(secondUser));
  assert.equal(fs.readlinkSync(globalShim), publicVp);
  assert.ok(fs.existsSync(metadata) && fs.existsSync(previous));
  const removed = await run(publicVp, ['implode', '--yes'], env);
  assert.ok((removed.stdout + removed.stderr).includes('brew uninstall voidzero-dev/vite-plus/vp'));
  assert.ok(!fs.existsSync(env.TEST_VP_DATA) && !fs.existsSync(env.TEST_VP_CONFIG));
  assert.equal(fs.readFileSync(path.join(env.HOME, '.npmrc'), 'utf8'), userNpmrc);
  assert.ok(fs.existsSync(publicVp));
  assert.ok(fs.existsSync(userPackage(secondUser)));
  console.log(
    'Ownership commands use the tap name; migration preserves global packages and refreshes their shims.',
  );

  const cached = environment('cached-shims');
  await run(publicVp, ['--help'], cached);
  const cachedReceipt = path.join(userPackage(cached), 'node_modules/.vp-install-complete');
  const packageRoot = path.join(
    cached.TEST_VP_DATA,
    'packages/cached-tool/lib/node_modules/cached-tool',
  );
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.mkdirSync(path.join(cached.TEST_VP_DATA, 'bins'), { recursive: true });
  fs.writeFileSync(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({ name: 'cached-tool', version: '1.0.0', bin: { 'cached-tool': 'cli.js' } }),
  );
  fs.writeFileSync(path.join(packageRoot, 'cli.js'), "console.log('cached global tool');");
  fs.writeFileSync(
    path.join(cached.TEST_VP_DATA, 'packages/cached-tool.json'),
    JSON.stringify({
      name: 'cached-tool',
      version: '1.0.0',
      platform: { node: '99.0.0' },
      bins: ['cached-tool'],
      jsBins: ['cached-tool'],
      manager: 'npm',
      installedAt: '2026-01-01T00:00:00Z',
    }),
  );
  fs.writeFileSync(
    path.join(cached.TEST_VP_DATA, 'bins/cached-tool.json'),
    JSON.stringify({
      name: 'cached-tool',
      package: 'cached-tool',
      version: '1.0.0',
      nodeVersion: '99.0.0',
      source: 'vp',
    }),
  );
  fs.symlinkSync(publicVp, path.join(cached.TEST_VP_DATA, 'bin/cached-tool'));
  const cachedNode = await run(node, ['--version'], cached);
  const checkCachedTools = async () => {
    const before = { installs, registryRequests };
    for (const [tool, expected] of [
      ['node', cachedNode.stdout.trim()],
      ['pnpm', 'pinned pnpm tool'],
      ['cached-tool', 'cached global tool'],
    ]) {
      const result = await run(path.join(cached.TEST_VP_DATA, 'bin', tool), ['--version'], cached);
      assert.equal(result.stdout.trim(), expected);
      assert.equal(result.stderr, '');
    }
    for (const variable of ['VP_SHIM_TOOL', 'VITE_PLUS_SHIM_TOOL']) {
      const result = await run(publicVp, ['--version'], { ...cached, [variable]: 'node' });
      assert.equal(result.stdout, cachedNode.stdout);
      assert.equal(result.stderr, '');
    }
    assert.deepEqual(
      { installs, registryRequests },
      before,
      'cached shims must not repair the CLI',
    );
  };
  rejectInstall = true;
  fs.unlinkSync(cachedReceipt);
  await checkCachedTools();
  fs.writeFileSync(cachedReceipt, 'corrupt');
  await checkCachedTools();
  assert.equal(fs.readFileSync(cachedReceipt, 'utf8'), 'corrupt');
  // A new keg has no matching first-start receipt. Saved tool configuration remains usable.
  const cachedUpgrade = keg('cached-upgrade');
  fs.unlinkSync(publicVp);
  fs.symlinkSync(path.join(cachedUpgrade, 'bin/vp'), publicVp);
  await checkCachedTools();
  for (const tool of ['vp', 'vpr', 'vpx']) {
    const before = installs;
    await run(path.join(cached.TEST_VP_DATA, 'bin', tool), ['--help'], cached, root, 1);
    assert.equal(installs, before + 1, `${tool} must still repair its CLI dependencies`);
  }
  for (const installerEnv of [
    { VP_SELF_SETUP_SHELL: 'sh' },
    { VP_SELF_SETUP_REPLACE_EXISTING: '1' },
  ]) {
    const before = installs;
    await run(
      path.join(cached.TEST_VP_DATA, 'bin/node'),
      ['--version'],
      { ...cached, ...installerEnv },
      root,
      1,
    );
    assert.equal(
      installs,
      before + 1,
      'explicit installer handoffs must still install dependencies',
    );
  }
  const beforeFreshShim = installs;
  await run(
    publicVp,
    ['--version'],
    { ...environment('fresh-shim'), VP_SHIM_TOOL: 'node' },
    root,
    1,
  );
  assert.equal(
    installs,
    beforeFreshShim + 1,
    'an unconfigured shim must still run first-start setup',
  );
  rejectInstall = false;
  fs.unlinkSync(publicVp);
  fs.symlinkSync(path.join(replacement, 'bin/vp'), publicVp);
  unlock(cachedUpgrade);
  fs.rmSync(cachedUpgrade, { recursive: true });
  console.log(
    'Cached Node, package managers, and global tools run without CLI dependency repair after a keg upgrade.',
  );
  console.log(
    'CLI aliases, explicit installers, and unconfigured shims still prepare CLI dependencies.',
  );

  for (const [requested, expected] of [
    [compatibleNode, compatibleNode],
    ['20.18.0', installNode],
  ]) {
    const selected = environment(`setup-node-${requested}`, true, true, false);
    selected.VP_SETUP_NODE_VERSION = requested;
    selected.VP_SETUP_NODE_VERSION_FILE = path.join(selected.HOME, 'selected-node');
    selected.TEST_EXPECTED_INSTALL_NODE = expected;
    const before = { installs, indexRequests };
    const result = await run(publicVp, ['--help'], selected);
    assert.equal(installs, before.installs + 1);
    assert.equal(indexRequests, before.indexRequests, 'exact setup overrides must not resolve LTS');
    assert.equal(fs.readFileSync(selected.VP_SETUP_NODE_VERSION_FILE, 'utf8'), requested);
    assert.ok(fs.existsSync(path.join(selected.TEST_VP_DATA, 'js_runtime/node', expected)));
    if (requested !== expected) {
      assert.ok((result.stdout + result.stderr).includes('using a separate installation runtime'));
      assert.ok(!fs.existsSync(path.join(selected.TEST_VP_DATA, 'js_runtime/node', requested)));
    } else {
      assert.ok(!fs.existsSync(path.join(selected.TEST_VP_DATA, 'js_runtime/node', installNode)));
    }
    const runtime = await run(
      path.join(selected.TEST_VP_DATA, 'bin/node'),
      ['-p', 'process.env.TEST_NODE_VERSION'],
      selected,
    );
    assert.equal(
      runtime.stdout.trim(),
      runtimeNode,
      'setup overrides must not change runtime selection',
    );
  }

  // Count every mirror request, including checksum and signature lookups.
  const requests = [];
  const recordRequest = (request) => requests.push(request.url);
  server.on('request', recordRequest);
  const withoutNode = freshModeEnvironment('version-without-node');
  await run(publicVp, ['env', 'off'], withoutNode);
  const version = await run(publicVp, ['--version'], withoutNode);
  assert.match(version.stdout, /vp v\d+\./);
  assert.match(version.stdout, /Node\.js\s+Not found/);

  // A parent command can leave a managed runtime first on PATH.
  const managedBin = path.join(withoutNode.TEST_VP_DATA, 'js_runtime/node', runtimeNode, 'bin');
  fs.mkdirSync(managedBin, { recursive: true });
  fs.writeFileSync(
    path.join(managedBin, 'node'),
    `#!/bin/sh\n: > "$TEST_VP_DATA/node-ran"\necho v${runtimeNode}\n`,
    { mode: 0o755 },
  );
  const forbidden = await run(publicVp, ['--version'], {
    ...withoutNode,
    VP_ENV_FORBIDDEN: '1',
    PATH: [managedBin, withoutNode.PATH].join(path.delimiter),
  });
  assert.ok(!fs.existsSync(path.join(withoutNode.TEST_VP_DATA, 'node-ran')));
  assert.match(forbidden.stdout, /Node\.js\s+Not found/);
  assert.deepEqual(requests, []);
  assert.ok(!fs.existsSync(path.join(withoutNode.TEST_VP_DATA, 'cli-packages')));

  for (const [systemNode, expected] of [
    ['26.13.1', '26.13.1'],
    ['20.18.0', installNode],
  ]) {
    const fresh = freshModeEnvironment(`system-node-${systemNode}`, { auth: true });
    for (const name of ['VP_NODE_MANAGER', 'VP_PM_MANAGER', 'VP_PNPM_MANAGER']) delete fresh[name];
    const systemBin = addSystemBin(fresh);
    fs.writeFileSync(
      path.join(systemBin, 'node'),
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo v${systemNode}; exit 0; fi
export TEST_NODE_VERSION=${systemNode}
exec "$TEST_SYSTEM_NODE" "$@"
`,
      { mode: 0o755 },
    );
    // Only Node is available on PATH. The pnpm stub checks which runtime launched it.
    fresh.TEST_EXPECTED_INSTALL_NODE = expected;
    const before = { installs, downloads: nodeDownloads.get(installNode) ?? 0 };
    await run(publicVp, ['env', 'off'], fresh);
    for (const flag of ['--version', '-V']) {
      const result = await run(publicVp, [flag], fresh);
      assert.match(result.stdout, /vp v\d+\./);
      assert.ok(result.stdout.includes(`v${systemNode}`), result.stdout);
    }
    assert.deepEqual(requests, []);
    assert.ok(!fs.existsSync(path.join(fresh.TEST_VP_DATA, 'cli-packages')));
    seedStubPnpm(fresh.TEST_VP_DATA);
    await run(publicVp, ['--help'], fresh);
    assert.equal(installs, before.installs + 1);
    if (expected === systemNode) {
      assert.deepEqual(requests, ['/installed']);
    } else {
      assert.equal(nodeDownloads.get(installNode), before.downloads + 1);
      assert.ok(!requests.includes('/index.json'));
    }
    requests.length = 0;
  }
  server.off('request', recordRequest);

  // Keep the installer defaults exported across both commands. The explicit choice wins.
  for (const { mode, tool, nodeManager } of [
    { mode: 'on', tool: 'pnpm', nodeManager: 'no' },
    { mode: 'off', tool: 'node', nodeManager: 'yes' },
  ]) {
    const fresh = freshModeEnvironment(`deferred-${tool}`, { auth: true });
    fresh.VP_NODE_MANAGER = nodeManager;
    fresh.VP_PM_MANAGER = 'no';
    delete fresh.VP_PNPM_MANAGER;
    const before = installs;
    await run(publicVp, ['env', mode, tool], fresh);
    if (tool === 'node') await checkShellStartup(fresh);
    assert.equal(installs, before);

    function checkMode() {
      const config = readConfig(fresh);
      assert.equal(config.nodeShimMode, 'system_first');
      const pnpmMode = tool === 'pnpm' ? 'managed' : 'system_first';
      assert.equal(config.packageManagerShimModes.pnpm, pnpmMode);
      const [active, inactive] = mode === 'on' ? ['bin', 'fallback-bin'] : ['fallback-bin', 'bin'];
      assert.equal(fs.readlinkSync(path.join(fresh.TEST_VP_DATA, active, tool)), publicVp);
      assert.ok(!fs.existsSync(path.join(fresh.TEST_VP_DATA, inactive, tool)));
    }
    checkMode();
    seedStubPnpm(fresh.TEST_VP_DATA);
    await run(publicVp, ['--help'], fresh);
    assert.equal(installs, before + 1);
    checkMode();
  }

  for (const split of [false, true]) {
    // seedPnpm = false: the fresh-root assertions below require an empty start, so
    // the stub pnpm is seeded inside the loop, after that check, instead.
    const fresh = environment(`fresh-${split ? 'split' : 'default'}`, true, false, false, false);
    const data = split ? path.join(fresh.HOME, 'data') : fresh.TEST_VP_DATA;
    const cache = path.join(fresh.HOME, split ? 'cache' : '.cache/vite-plus');
    const bin = split ? path.join(fresh.HOME, 'bin') : path.join(data, 'bin');
    const config = split ? path.join(fresh.HOME, 'config/vite-plus') : fresh.TEST_VP_CONFIG;
    const state = path.join(fresh.HOME, split ? 'state/vite-plus' : '.local/state/vite-plus');
    if (split) {
      Object.assign(fresh, {
        VP_BIN_DIR: bin,
        VP_DATA_DIR: data,
        VP_CACHE_DIR: cache,
        XDG_CONFIG_HOME: path.dirname(config),
        XDG_STATE_HOME: path.dirname(state),
      });
      fresh.PATH = [bin, path.dirname(publicVp), path.dirname(node), '/usr/bin', '/bin'].join(
        path.delimiter,
      );
    }
    const roots = [...new Set([data, cache, config, state])];
    const npmrc = fs.readFileSync(path.join(fresh.HOME, '.npmrc'), 'utf8');
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const directory of roots) assert.ok(!fs.existsSync(directory), directory);
      // Seed the stub pnpm now that the empty-start check has passed, so fresh
      // setup reuses it instead of downloading a fake tarball that fails the pin.
      // Mark the data root vp-owned so setup accepts the pre-seeded directory.
      seedStubPnpm(data);
      fs.writeFileSync(path.join(data, '.vp-owned'), 'vite-plus-owned-directory\n');
      const before = {
        installs,
        indexRequests,
        nodeDownloads: nodeDownloads.get(installNode) ?? 0,
      };
      await Promise.all([run(publicVp, ['--help'], fresh), run(publicVp, ['--help'], fresh)]);
      assert.equal(installs, before.installs + 1, 'fresh concurrent setup must install once');
      assert.equal(indexRequests, before.indexRequests, 'fresh setup must not resolve LTS');
      assert.equal(
        nodeDownloads.get(installNode),
        before.nodeDownloads + 1,
        'fresh concurrent setup must download the release runtime once',
      );
      for (const directory of roots) {
        assert.equal(
          fs.readFileSync(path.join(directory, '.vp-owned'), 'utf8'),
          'vite-plus-owned-directory\n',
        );
      }
      assert.equal(fs.readlinkSync(path.join(bin, 'vp')), publicVp);
      assert.equal(fs.readlinkSync(path.join(data, 'fallback-bin/npm')), publicVp);
      await run(path.join(bin, 'node'), ['--version'], fresh);
      await run(publicVp, ['implode', '--yes'], fresh);
      for (const directory of roots) assert.ok(!fs.existsSync(directory), directory);
      assert.ok(!fs.existsSync(path.join(bin, 'vp')));
      assert.ok(fs.existsSync(publicVp));
      assert.equal(fs.readFileSync(path.join(fresh.HOME, '.npmrc'), 'utf8'), npmrc);
    }
  }
  console.log('User installations and cleanup stay independent.');

  for (const [name, registry] of [
    ['direct', `${url}/registry/`],
    ['interpolated', '${TEST_REGISTRY}/registry/'],
  ]) {
    // seedPnpm = false: the override must carry the pnpm download to the
    // configured registry, so assert the protected request happens instead of
    // letting a seeded cache hide a broken override. The fixture's stub tarball
    // then fails the integrity pin, so setup stops with a nonzero status.
    const override = environment(`${name}-registry-override`, true, true, true, false);
    const config = path.join(override.HOME, '.npmrc');
    fs.writeFileSync(
      config,
      fs
        .readFileSync(config, 'utf8')
        .replace(`${url}/registry/`, 'http://127.0.0.1:1/unavailable/'),
    );
    override.NPM_CONFIG_REGISTRY = registry;
    const before = downloads;
    await run(publicVp, ['--help'], override, root, 1);
    assert.ok(
      downloads > before,
      `${name} registry override must carry the pnpm download to the configured registry`,
    );
  }

  for (const [name, selector] of [
    ['relative', null],
    ['tilde', '~/enterprise.npmrc'],
    ['environment', '${HOME}/enterprise.npmrc'],
  ]) {
    const userconfig = environment(`${name}-userconfig`);
    const userconfigFile = path.join(userconfig.HOME, 'enterprise.npmrc');
    fs.renameSync(path.join(userconfig.HOME, '.npmrc'), userconfigFile);
    userconfig.NPM_CONFIG_USERCONFIG = selector ?? path.relative(root, userconfigFile);
    userconfig.TEST_USERCONFIG = userconfigFile;
    await run(publicVp, ['--help'], userconfig);
  }
  console.log(
    'Relative, tilde, and environment-variable selectors reach pnpm as the same absolute user config.',
  );

  // seedPnpm = false: the Basic-auth credential must carry the pnpm download, so
  // assert the protected request happens instead of letting a seeded cache pass
  // even when the credential is wrong. The fixture's stub tarball then fails the
  // integrity pin, so setup stops with a nonzero status.
  const basic = environment('basic-auth', true, true, true, false);
  const encoded = Buffer.from('fixture:synthetic-password').toString('base64');
  fs.writeFileSync(
    path.join(basic.HOME, '.npmrc'),
    `registry=${url}/registry/\n//127.0.0.1:${server.address().port}/registry/:_auth=${encoded}\n`,
  );
  authorization = `Basic ${encoded}`;
  const beforeBasic = downloads;
  await run(publicVp, ['--help'], basic, root, 1);
  assert.ok(downloads > beforeBasic, 'basic authentication must carry the protected pnpm download');
  authorization = `Bearer ${token}`;
  console.log('Registry overrides and basic authentication reach the shared downloader.');

  const unauthenticated = environment('unauthenticated', false);
  await run(publicVp, ['--help'], unauthenticated, root, 1);
  const requestsBeforeRecovery = registryRequests;
  const diagnostic = await run(
    publicVp,
    ['-C', root, 'env', 'doctor', 'node'],
    unauthenticated,
    root,
    1,
  );
  assert.ok(diagnostic.stdout.includes('CLI dependencies'));
  await run(publicVp, ['env', 'off'], unauthenticated);
  assert.equal(readConfig(unauthenticated).nodeShimMode, 'system_first');
  await run(publicVp, ['env', 'on', 'pnpm'], unauthenticated);
  const modes = readConfig(unauthenticated);
  assert.equal(modes.nodeShimMode, 'system_first');
  assert.equal(modes.packageManagerShimModes.pnpm, 'managed');
  const checkAfterFailure = await run(publicVp, ['upgrade', '--check'], unauthenticated);
  assert.ok(
    (checkAfterFailure.stdout + checkAfterFailure.stderr).includes(
      'brew outdated voidzero-dev/vite-plus/vp',
    ),
  );
  const upgradeAfterFailure = await run(publicVp, ['upgrade'], unauthenticated, root, 1);
  assert.ok(upgradeAfterFailure.stderr.includes('brew upgrade voidzero-dev/vite-plus/vp'));
  const cleanupAfterFailure = await run(publicVp, ['implode', '--yes'], unauthenticated);
  assert.ok(
    (cleanupAfterFailure.stdout + cleanupAfterFailure.stderr).includes(
      'brew uninstall voidzero-dev/vite-plus/vp',
    ),
  );
  assert.ok(
    !fs.existsSync(unauthenticated.TEST_VP_DATA) && !fs.existsSync(unauthenticated.TEST_VP_CONFIG),
  );
  assert.ok(fs.existsSync(publicVp));
  assert.equal(registryRequests, requestsBeforeRecovery, 'recovery must not retry npm setup');
  console.log(
    'After authentication failure, diagnostics, upgrade guidance, and cleanup remain available.',
  );

  for (const installerEnv of [
    { VP_SELF_SETUP_SHELL: 'sh' },
    { VP_SELF_SETUP_REPLACE_EXISTING: '1' },
  ]) {
    const explicit = environment(`explicit-${Object.keys(installerEnv)[0]}`, false);
    const requestsBefore = registryRequests;
    await run(publicVp, ['upgrade', '--check'], { ...explicit, ...installerEnv }, root, 1);
    assert.ok(registryRequests > requestsBefore, 'explicit setup must still install dependencies');
  }
  const alias = path.join(root, 'brew/bin/vpr');
  fs.symlinkSync(publicVp, alias);
  const requestsBeforeAlias = registryRequests;
  await run(alias, ['upgrade', '--check'], environment('alias', false), root, 1);
  assert.ok(registryRequests > requestsBeforeAlias, 'shim arguments must not bypass setup');

  corrupt = true;
  // seedPnpm = false: this scenario needs a real (corrupt) pnpm download to verify
  // that a tarball failing verification stops setup.
  await run(publicVp, ['--help'], environment('corrupt', true, true, true, false), root, 1);
  console.log('Missing authentication and corrupted pnpm tarballs stop setup.');
  unlock(replacement);
} finally {
  server.close();
  server.closeAllConnections();
}

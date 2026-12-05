import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  symlinkSync,
} from 'node:fs';
import { delimiter, dirname, join } from 'node:path';

const scenario = process.argv[2];
const root = process.cwd();
const first = join(root, 'first-bin');
const nodeBin = join(root, 'node-bin');
const pmBin = join(root, 'pm-bin');
for (const dir of [first, nodeBin, pmBin]) {
  mkdirSync(dir, { recursive: true });
}
function executable(path, content) {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}
// Each later directory supplies a competing tool to expose accidental PATH promotion.
symlinkSync(process.execPath, join(nodeBin, 'node'));
executable(join(first, 'path-probe'), '#!/bin/sh\necho preferred\n');
executable(join(nodeBin, 'path-probe'), '#!/bin/sh\necho shadowed-by-node\n');
executable(join(pmBin, 'npm'), '#!/bin/sh\necho system-npm\n');
executable(join(pmBin, 'path-probe'), '#!/bin/sh\necho shadowed-by-pm\n');
executable(join(pmBin, 'node'), '#!/bin/sh\necho shadowed-by-pm\nexit 1\n');
const manager = '#!/bin/sh\nif [ "${1-}" = "--version" ]; then echo 10.18.0; else node probe.mjs; fi\n';
executable(join(pmBin, 'pnpm'), manager);
writeFileSync(
  'package.json',
  JSON.stringify({ name: 'system-first-path', private: true, packageManager: 'pnpm@10.18.0' }),
);
writeFileSync(
  'probe.mjs',
  `
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
assert.equal(execFileSync('path-probe', { encoding: 'utf8' }).trim(), 'preferred');
assert.match(execFileSync('node', ['--version'], { encoding: 'utf8' }), /^v/);
console.log('selected Node and original PATH precedence preserved');
`,
);
const env = {
  ...process.env,
  PATH: [first, nodeBin, pmBin, process.env.PATH].join(delimiter),
  // Start a fresh shell selection instead of inheriting the runner's Node selection.
  VP_PATH_INJECTED_TOOLS: '',
};
function run(args) {
  const result = spawnSync('vp', args, { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}
run(['env', 'off', 'node']);
run(['env', 'off', 'pm']);
if (scenario === 'managed-node-later') {
  // The selected managed Node.js is already on PATH, but after another Node.js.
  // Pin the seeded runtime that runs this script, and let Vite+ resolve its location.
  writeFileSync('.nvmrc', `${process.versions.node}\n`);
  run(['env', 'on', 'node']);
  const { node } = JSON.parse(run(['env', 'current', '--json']));
  assert.equal(node.mode, 'managed');
  assert.ok(node.installed, `missing seeded runtime ${node.bin_path}`);
  const managedNode = dirname(node.bin_path);
  const otherNode = join(root, 'other-node-bin');
  mkdirSync(otherNode);
  executable(join(otherNode, 'node'), '#!/bin/sh\necho shadowed-by-other-node\nexit 1\n');
  const result = spawnSync('vp', ['install'], {
    env: { ...env, PATH: [otherNode, managedNode, env.PATH].join(delimiter) },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /selected Node and original PATH precedence preserved/);
} else if (scenario === 'no-system-npm') {
  // Without a system npm, system-first mode keeps the npm of the managed Node.js
  // instead of downloading the pinned npm.
  writeFileSync(
    'package.json',
    JSON.stringify({
      name: 'system-first-path',
      private: true,
      packageManager: 'npm@10.9.0',
      scripts: { preinstall: 'node -p "\'npm-execpath:\' + process.env.npm_execpath"' },
    }),
  );
  writeFileSync('.nvmrc', `${process.versions.node}\n`);
  run(['env', 'on', 'node']);
  const { node } = JSON.parse(run(['env', 'current', '--json']));
  assert.ok(node.installed, `missing seeded runtime ${node.bin_path}`);
  const managedRuntime = realpathSync(dirname(dirname(node.bin_path)));
  const path = env.PATH.split(delimiter)
    .filter((dir) => !existsSync(join(dir, 'npm')))
    .join(delimiter);
  const result = spawnSync('vp', ['install'], { env: { ...env, PATH: path }, encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const execpath = /^npm-execpath:(.+)$/m.exec(result.stdout)?.[1];
  assert.ok(execpath, result.stdout);
  assert.ok(
    realpathSync(execpath).startsWith(managedRuntime),
    `${execpath} is not the npm of ${managedRuntime}`,
  );
} else if (scenario === 'system-npm') {
  // The managed Node.js bin directory also contains npm. Adding it to PATH
  // must not replace the system npm that system-first mode selects.
  writeFileSync(
    'package.json',
    JSON.stringify({ name: 'system-first-path', private: true, packageManager: 'npm@10.9.0' }),
  );
  writeFileSync('.nvmrc', `${process.versions.node}\n`);
  run(['env', 'on', 'node']);
  const { node } = JSON.parse(run(['env', 'current', '--json']));
  assert.ok(node.installed, `missing seeded runtime ${node.bin_path}`);
  const managedNode = dirname(node.bin_path);
  const systemNpm = join(root, 'system-npm-bin');
  mkdirSync(systemNpm);
  executable(
    join(systemNpm, 'npm'),
    '#!/bin/sh\nif [ "${1-}" = "--version" ]; then echo 10.9.0; else echo system-npm-ran; fi\n',
  );
  // The managed Node.js bin directory is not on PATH, or is on PATH after the system npm.
  for (const path of [
    [systemNpm, env.PATH],
    [systemNpm, managedNode, env.PATH],
  ]) {
    const result = spawnSync('vp', ['install'], {
      env: { ...env, PATH: path.join(delimiter) },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /system-npm-ran/);
  }
} else if (scenario === 'other-managed-npm') {
  // A parent can put another Vite+-managed installation first on PATH. Its npm
  // must not move that directory ahead of the Node.js that this project selects.
  // `js_runtime` links to the shared seed, so the fake lives in the case-owned
  // `package_manager` directory, which is also a managed install.
  // Its npm has another version, so `vp --version` must report the npm that `vp install` runs.
  writeFileSync(
    'package.json',
    JSON.stringify({
      name: 'system-first-path',
      private: true,
      packageManager: 'npm@10.9.0',
      scripts: { preinstall: 'node -p "\'npm-agent:\' + process.env.npm_config_user_agent"' },
    }),
  );
  writeFileSync('.nvmrc', `${process.versions.node}\n`);
  run(['env', 'on', 'node']);
  const otherRuntime = join(process.env.VP_HOME, 'package_manager/npm/0.0.1/npm/bin');
  mkdirSync(otherRuntime, { recursive: true });
  writeFileSync(join(otherRuntime, '../package.json'), '{"name":"npm","version":"0.0.1"}');
  executable(
    join(otherRuntime, 'npm'),
    '#!/bin/sh\nif [ "${1-}" = "--version" ]; then echo 0.0.1; else node -p "\'npm-node:\' + process.version"; fi\n',
  );
  executable(join(otherRuntime, 'node'), '#!/bin/sh\necho shadowed-by-other-runtime\nexit 1\n');
  const otherEnv = { ...env, PATH: [otherRuntime, env.PATH].join(delimiter) };
  const result = spawnSync('vp', ['install'], { env: otherEnv, encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.doesNotMatch(result.stdout, /shadowed-by-other-runtime/);
  const installed = /npm-agent:npm\/(\S+)/.exec(result.stdout)?.[1];
  assert.ok(installed, result.stdout);
  const version = spawnSync('vp', ['--version'], { env: otherEnv, encoding: 'utf8' });
  assert.equal(version.status, 0, `${version.stdout}\n${version.stderr}`);
  const reported = /^\s*Package manager\s{2,}(.+)$/m
    .exec(version.stdout.replace(/\x1b\[[0-9;]*m/g, ''))?.[1]
    .trim();
  assert.equal(reported, `npm v${installed}`);
} else if (scenario === 'relative-system-npm') {
  // A system npm found through a relative PATH entry must not move that entry,
  // and its node, ahead of the selected managed Node.js.
  writeFileSync(
    'package.json',
    JSON.stringify({ name: 'system-first-path', private: true, packageManager: 'npm@10.9.0' }),
  );
  writeFileSync('.nvmrc', `${process.versions.node}\n`);
  run(['env', 'on', 'node']);
  const relativeNpm = 'relative-npm-bin';
  mkdirSync(relativeNpm);
  executable(
    join(relativeNpm, 'npm'),
    '#!/bin/sh\nif [ "${1-}" = "--version" ]; then echo 10.9.0; else node -p "\'npm-node:\' + process.version"; fi\n',
  );
  executable(join(relativeNpm, 'node'), '#!/bin/sh\necho shadowed-by-relative-npm-dir\nexit 1\n');
  const result = spawnSync('vp', ['install'], {
    env: { ...env, PATH: [relativeNpm, env.PATH].join(delimiter) },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, new RegExp(`npm-node:v${process.versions.node}`));
} else if (scenario === 'system-npx') {
  // npm 6 runs `vp dlx` through npx. The npx must come from the selected
  // system npm, not from the managed Node.js bin directory first on PATH.
  writeFileSync(
    'package.json',
    JSON.stringify({ name: 'system-first-path', private: true, packageManager: 'npm@6.14.18' }),
  );
  writeFileSync('.nvmrc', `${process.versions.node}\n`);
  run(['env', 'on', 'node']);
  const { node } = JSON.parse(run(['env', 'current', '--json']));
  assert.ok(node.installed, `missing seeded runtime ${node.bin_path}`);
  const managedNode = dirname(node.bin_path);
  const systemNpm = join(root, 'system-npm-bin');
  mkdirSync(systemNpm);
  executable(
    join(systemNpm, 'npm'),
    '#!/bin/sh\nif [ "${1-}" = "--version" ]; then echo 6.14.18; else echo system-npm-ran; fi\n',
  );
  executable(join(systemNpm, 'npx'), '#!/bin/sh\necho system-npx-ran\n');
  const result = spawnSync('vp', ['dlx', 'create-system-first-path'], {
    env: { ...env, PATH: [systemNpm, managedNode, env.PATH].join(delimiter) },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /system-npx-ran/);
} else if (scenario === 'system-pm') {
  assert.match(run(['install']), /selected Node and original PATH precedence preserved/);
  run(['env', 'on', 'node']);
  assert.match(run(['install']), /selected Node and original PATH precedence preserved/);
  assert.match(
    run(['env', 'exec', '--node', process.versions.node, 'pnpm', 'install']),
    /selected Node and original PATH precedence preserved/,
  );
} else {
  const managed = join(process.env.VP_HOME, 'package_manager/pnpm/10.18.0/pnpm/bin');
  mkdirSync(managed, { recursive: true });
  for (const tool of ['pnpm', 'pnpx']) {
    executable(join(managed, tool), manager);
  }
  run(['env', 'on', 'pnpm']);
  if (scenario === 'shim') {
    const result = spawnSync(join(process.env.VP_HOME, 'bin/pnpm'), ['install'], {
      env,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /selected Node and original PATH precedence preserved/);
  } else {
    assert.match(
      run(['env', 'exec', '--package-manager', 'pnpm@10.18.0', 'pnpm', 'install']),
      /selected Node and original PATH precedence preserved/,
    );
  }
}
console.log(`${scenario}: selected Node and original PATH precedence preserved`);

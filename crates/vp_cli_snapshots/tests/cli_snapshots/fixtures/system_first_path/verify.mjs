import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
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
function run(args, cwd = root) {
  const result = spawnSync('vp', args, { env, cwd, encoding: 'utf8' });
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
} else if (scenario === 'managed-npm-subdir' || scenario === 'other-managed-npm') {
  run(['env', 'on', 'node']);
  env.PATH = env.PATH.split(delimiter)
    .filter((dir) => !existsSync(join(dir, 'npm')))
    .join(delimiter);
  env.VP_NODE_DIST_MIRROR = 'http://127.0.0.1:9';

  // Move only this case's link to the shared seed. Populate a private runtime
  // directory so we can test a missing Node.js without changing the seed.
  const runtimes = join(env.VP_HOME, 'js_runtime');
  const seed = join(env.VP_HOME, 'runtime-seed');
  renameSync(runtimes, seed);
  const projectNode = process.versions.node;
  const seededNode = join(seed, 'node', projectNode);
  const selectedNode = join(runtimes, 'node', projectNode);
  mkdirSync(dirname(selectedNode), { recursive: true });
  const { version: projectNpm } = JSON.parse(
    readFileSync(join(seededNode, 'lib/node_modules/npm/package.json'), 'utf8'),
  );
  const otherNode = projectNode === '22.23.4' ? '20.20.2' : '22.23.4';
  const otherBin = join(runtimes, 'node', otherNode, 'bin');
  const otherNpm = '10.0.1';
  const subdir = scenario === 'managed-npm-subdir';
  writeFileSync(
    'package.json',
    JSON.stringify({
      name: 'system-first-path',
      private: true,
      packageManager: subdir ? undefined : 'npm@10.9.0',
      scripts: { preinstall: 'node -p "\'npm-agent:\' + process.env.npm_config_user_agent"' },
    }),
  );
  writeFileSync('.node-version', `${projectNode}\n`);

  function setupOtherNpm() {
    mkdirSync(otherBin, { recursive: true });
    const manifest = { name: 'npm', version: otherNpm };
    writeFileSync(join(dirname(otherBin), 'package.json'), JSON.stringify(manifest));
    executable(
      join(otherBin, 'npm'),
      `#!/bin/sh
if [ "\${1-}" = "--version" ]; then
  echo ${otherNpm}
else
  node -p "'npm-agent:npm/${otherNpm}'"
fi
`,
    );
  }

  function reportedNpm(cwd) {
    const output = run(['--version'], cwd).replace(/\x1b\[[0-9;]*m/g, '');
    return /^\s*Package manager\s{2,}(.+)$/m.exec(output)?.[1].trim();
  }

  function installedNpm(cwd) {
    const output = run(['install'], cwd);
    assert.doesNotMatch(output, /shadowed-by-other-runtime/);
    const version = /npm-agent:npm\/(\S+)/.exec(output)?.[1];
    assert.ok(version, output);
    return `npm v${version}`;
  }

  if (subdir) {
    // The root selects its own Node.js. A directory without a manifest uses
    // the CLI runtime for install, even though the project pin is visible.
    symlinkSync(seededNode, selectedNode);
    writeFileSync('package-lock.json', '{}');
    mkdirSync('src');
    env.VP_GLOBAL_CLI_JS_SCRIPTS_DIR = join(root, 'cli/dist');
    mkdirSync(env.VP_GLOBAL_CLI_JS_SCRIPTS_DIR, { recursive: true });
    writeFileSync('cli/.node-version', otherNode);
    writeFileSync('cli/package.json', '{"name":"vite-plus"}');
    assert.equal(reportedNpm('src'), 'npm default');
    assert.ok(!existsSync(otherBin));
    setupOtherNpm();
    symlinkSync(process.execPath, join(otherBin, 'node'));
    assert.equal(reportedNpm(root), `npm v${projectNpm}`);
    assert.equal(installedNpm(root), `npm v${projectNpm}`);
    assert.equal(reportedNpm('src'), `npm v${otherNpm}`);
    assert.equal(installedNpm('src'), `npm v${otherNpm}`);
  } else {
    // A parent left another managed npm on PATH. Before the project's Node.js
    // exists, --version must keep the project declaration and avoid downloads.
    setupOtherNpm();
    executable(join(otherBin, 'node'), '#!/bin/sh\necho shadowed-by-other-runtime\nexit 1\n');
    env.PATH = [otherBin, env.PATH].join(delimiter);
    assert.ok(!existsSync(selectedNode));
    assert.equal(reportedNpm(root), 'npm v10.9.0');
    assert.ok(!existsSync(selectedNode));

    // Make the runtime available offline for the first install.
    symlinkSync(seededNode, selectedNode);
    const installed = installedNpm(root);
    assert.equal(installed, `npm v${projectNpm}`);
    assert.equal(reportedNpm(root), installed);
  }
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
} else if (scenario === 'shim-child-npm') {
  // The managed `node` shim adds the selected Node.js to the child PATH. The npm
  // bundled with it, or the npm that the project pins, must not replace the
  // system npm that the shell finds.
  run(['env', 'on', 'node']);
  const version = process.versions.node;
  writeFileSync('.node-version', `${version}\n`);
  // Build a private runtime, so that the case does not write to the shared seed.
  const runtimes = join(env.VP_HOME, 'js_runtime');
  const seed = join(env.VP_HOME, 'runtime-seed');
  renameSync(runtimes, seed);
  const runtime = join(runtimes, 'node', version);
  mkdirSync(join(runtime, 'bin'), { recursive: true });
  symlinkSync(join(seed, 'node', version, 'bin/node'), join(runtime, 'bin/node'));
  const pinned = join(env.VP_HOME, 'package_manager/npm/.cache-v1/10.5.0', process.env.VPT_REGISTRY_KEY, 'npm/bin');
  mkdirSync(pinned, { recursive: true });
  const systemNpm = join(root, 'system-npm-bin');
  mkdirSync(systemNpm);
  executable(join(systemNpm, 'node'), '#!/bin/sh\necho shadowed-by-system-npm-dir\nexit 1\n');
  for (const tool of ['npm', 'npx']) {
    executable(join(runtime, 'bin', tool), `#!/bin/sh\necho bundled-${tool}\n`);
    executable(join(pinned, tool), `#!/bin/sh\necho pinned-${tool}\n`);
    executable(
      join(systemNpm, tool),
      `#!/bin/sh\nnode -p "'system-${tool}:' + process.version"\n`,
    );
  }

  const nodeShim = join(env.VP_HOME, 'bin/node');
  const script = (command, ...args) =>
    `process.stdout.write(require('child_process').execFileSync(${JSON.stringify(command)}, ${JSON.stringify(args)}))`;
  const child = (systemDirs, ...command) => {
    const path = [dirname(nodeShim), ...systemDirs, '/usr/bin', '/bin', join(env.VP_HOME, 'fallback-bin')];
    const result = spawnSync(nodeShim, ['-e', script(...command)], {
      env: { ...env, PATH: path.join(delimiter) },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, `${command.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result.stdout.trim();
  };

  const manifest = { name: 'system-first-path', private: true };
  for (const packageManager of [undefined, 'npm@10.5.0']) {
    writeFileSync('package.json', JSON.stringify({ ...manifest, packageManager }));
    assert.equal(child([systemNpm], 'node', '-p', 'process.version'), `v${version}`);
    assert.equal(child([systemNpm], 'npm', 'run'), `system-npm:v${version}`);
    assert.equal(child([systemNpm], 'npx', 'tool'), `system-npx:v${version}`);
    // A child that starts the shim again gets the same selection.
    assert.equal(child([systemNpm], nodeShim, '-e', script('npm', 'run')), `system-npm:v${version}`);
    // Without a system npm, the pinned npm or the bundled npm applies.
    if (!existsSync('/usr/bin/npm') && !existsSync('/bin/npm')) {
      assert.equal(child([], 'npm', 'run'), packageManager ? 'pinned-npm' : 'bundled-npm');
    }
  }
} else if (scenario === 'system-pm') {
  assert.match(run(['install']), /selected Node and original PATH precedence preserved/);
  run(['env', 'on', 'node']);
  assert.match(run(['install']), /selected Node and original PATH precedence preserved/);
  assert.match(
    run(['env', 'exec', '--node', process.versions.node, 'pnpm', 'install']),
    /selected Node and original PATH precedence preserved/,
  );
} else {
  const managed = join(process.env.VP_HOME, 'package_manager/pnpm/.cache-v1/10.18.0', process.env.VPT_REGISTRY_KEY, 'pnpm/bin');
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

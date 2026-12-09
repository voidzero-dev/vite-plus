import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [kind, shell] = process.argv.slice(2);
const root = path.resolve('activation');
const binary = path.join(root, 'prefix/bin/vp');
const source = path.join(process.env.VP_HOME, 'current/bin/vp');
const version = '22.23.4';
const seedNode = path.join(process.env.VP_HOME, 'js_runtime/node', version, 'bin/node');
const special = 'space \'quote\' $cash `tick` "double" \\slash';
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (key.startsWith('VP_') || key.startsWith('XDG_') || key === 'CI') delete env[key];
}
Object.assign(env, {
  HOME: path.join(root, 'user'),
  ZDOTDIR: path.join(root, 'user/zsh'),
  XDG_CONFIG_HOME: path.join(root, 'user/.config'),
  XDG_DATA_HOME: path.join(root, 'user/.local/share'),
  VP_CLI_TEST: '1',
  VP_NO_UPDATE_CHECK: '1',
  VP_SELF_SETUP_NO_MODIFY_PATH: '1',
  VP_NODE_MANAGER: 'yes',
  VP_PM_MANAGER: 'no',
  VP_SHELL: shell,
  SHELL: '/login-shell-is-not-the-current-shell/fish',
  NPM_CONFIG_REGISTRY: 'http://127.0.0.1:9',
});
fs.mkdirSync(path.dirname(binary), { recursive: true });
fs.mkdirSync(env.HOME, { recursive: true });
fs.copyFileSync(source, binary);
fs.chmodSync(binary, 0o555);
if (kind === 'external' || kind === 'xdg') {
  const pkg = path.join(root, 'prefix/node_modules/vite-plus');
  fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"vite-plus"}');
  fs.writeFileSync(path.join(pkg, 'dist/bin.js'), '// External bundle');
  fs.writeFileSync(path.join(root, 'prefix/INSTALL_RECEIPT.json'), '{"homebrew_version":"test"}');
} else {
  env.VP_SKIP_DEPS_INSTALL = '1';
  env.VP_VERSION = 'activation-test';
}
if (kind === 'xdg') {
  env.XDG_CONFIG_HOME = path.join(root, 'config ' + special);
  env.XDG_STATE_HOME = path.join(root, 'state');
  env.VP_BIN_DIR = path.join(root, 'bin ' + special);
  env.VP_DATA_DIR = path.join(root, 'data');
  env.VP_CACHE_DIR = path.join(root, 'cache');
} else if (kind === 'legacy') {
  const legacy = path.join(env.HOME, '.vite-plus');
  fs.mkdirSync(legacy, { recursive: true });
  fs.symlinkSync('activation-test', path.join(legacy, 'current'));
} else if (kind !== 'external') {
  // Homebrew vp (the external kind) ignores VP_HOME and uses the split layout under HOME.
  env.VP_HOME = path.join(root, 'home ' + special);
}
/** @returns {import('node:child_process').SpawnSyncReturns<string>} */
function captureVp(args, extra = {}) {
  const result = spawnSync(binary, args, {
    env: { ...env, ...extra },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
  return result;
}
/** @returns {void} */
function runInTerminal(executable, args) {
  const result = spawnSync(executable, args, { env, stdio: 'inherit', timeout: 30000 });
  assert.equal(result.status, 0, result.error?.message);
}
const dirs = Object.fromEntries(
  captureVp([], { VP_DUMP_DIRS: '1' })
    .stdout.trim()
    .split('\n')
    .map((line) => line.split('\t')),
);
// Query the authoritative resolver instead of assuming a platform's directory layout.
const { bin, config, data } = dirs;
assert.ok(bin && config && data, JSON.stringify(dirs));
const runtime = path.join(data, 'js_runtime/node', version, 'bin');
fs.mkdirSync(runtime, { recursive: true });
fs.symlinkSync(seedNode, path.join(runtime, 'node'));
fs.writeFileSync('.node-version', version);
const system = path.join(root, 'system');
fs.mkdirSync(system);
fs.writeFileSync(path.join(system, 'node'), '#!/bin/sh\necho system-node\n', { mode: 0o755 });
// Resolve the shell using the runner PATH before switching to the stale PATH.
const shellBin = process.env.PATH.split(path.delimiter)
  .map((dir) => path.join(dir, shell))
  .find((file) => fs.existsSync(file));
assert.ok(shellBin, shell);
const automaticProfile = kind === 'managed' && shell === 'bash';
if (automaticProfile) {
  delete env.VP_SELF_SETUP_NO_MODIFY_PATH;
  fs.writeFileSync(path.join(env.HOME, '.bashrc'), '# Existing shell configuration\n');
  fs.symlinkSync(shellBin, path.join(system, 'bash'));
}
env.PATH = system;
console.log('First setup:');
let activation;
if (kind === 'external') {
  console.log('$ vp env list node');
  runInTerminal(binary, ['env', 'list', 'node']);
  // The full PTY snapshot records the printed command. Other cases also parse
  // the guidance and execute it, so escaping remains covered independently.
  const escaped = path.join(config, 'env').replace(/[\\$`"]/g, '\\$&');
  activation = `. "${escaped}"`;
} else {
  // Under a custom VP_HOME, only setup that an installer requests writes shell profiles.
  const first = captureVp(
    ['env', 'list', 'node'],
    automaticProfile ? { VP_SELF_SETUP_REPLACE_EXISTING: '1' } : {},
  );
  const setup = first.stderr.replace(/\u001b\[[0-9;]*m/g, '');
  assert.match(setup, /Vite\+ setup complete/);
  if (automaticProfile) {
    assert.doesNotMatch(setup, /Add the command/);
  } else {
    assert.match(setup, /Add the command/);
  }
  const sourcePrefix = shell === 'fish' || shell === 'nu' ? 'source "' : '. "';
  activation = setup
    .split('\n')
    .find((line) => line.trim().startsWith(sourcePrefix))
    ?.trim();
  assert.ok(activation, setup);
  console.log(
    setup
      .split('\n')
      .filter((line) =>
        /Activate Vite\+|^  \. |^  source |new terminal|Add the command|Bash shell/.test(line),
      )
      .join('\n'),
  );
}
let profile;
switch (shell) {
  case 'zsh':
    profile = path.join(env.ZDOTDIR, '.zshrc');
    break;
  case 'fish':
    profile = path.join(env.XDG_CONFIG_HOME, 'fish/config.fish');
    break;
  case 'nu':
    profile = path.join(env.XDG_CONFIG_HOME, 'nushell/config.nu');
    break;
  default:
    profile = path.join(env.HOME, '.bashrc');
}
if (automaticProfile) {
  assert.ok(fs.readFileSync(profile, 'utf8').includes(activation));
} else {
  fs.mkdirSync(path.dirname(profile), { recursive: true });
  fs.writeFileSync(profile, activation + '\n');
}
console.log('Setup with an existing profile entry:');
if (kind === 'external') {
  console.log('$ vp env setup');
  runInTerminal(binary, ['env', 'setup']);
} else {
  const repeated = captureVp(['env', 'setup']).stdout.replace(/\u001b\[[0-9;]*m/g, '');
  assert.doesNotMatch(repeated, /Add the command/);
  const configuredAdvice =
    shell === 'bash' ? 'interactive non-login Bash shell' : 'open a new terminal';
  assert.ok(repeated.includes(configuredAdvice), repeated);
  console.log(repeated.split('\n').find((line) => line.includes(configuredAdvice)));
}
Object.assign(env, {
  ACTIVATION_BIN: bin,
  ACTIVATION_COMMAND: activation,
});
console.log('Same terminal:');
if (shell === 'fish') {
  runInTerminal(shellBin, ['--no-config', 'session.fish']);
} else if (shell === 'nu') {
  fs.writeFileSync(
    'activate.nu',
    fs.readFileSync('session.nu', 'utf8').replaceAll('__ACTIVATION_COMMAND__', activation),
  );
  runInTerminal(shellBin, ['--no-config-file', 'activate.nu']);
} else if (shell === 'bash') {
  runInTerminal(shellBin, ['--noprofile', '--norc', 'session.sh']);
} else {
  runInTerminal(shellBin, ['-f', 'session.sh']);
}

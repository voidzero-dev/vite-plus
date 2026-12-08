const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { copyFileSync, existsSync, mkdirSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');

function runVp(args, env) {
  return execFileSync('vp', args, { env, encoding: 'utf8', timeout: 10000 }).replace(
    /\x1b\[[0-9;]*m/g,
    '',
  );
}

// Tool rows depend on the build. Read the environment before snapshots mask versions.
function readVersions(env = process.env) {
  const output = runVp(['--version'], env);
  assert.ok(!existsSync('pnpm-ran'), 'vp --version ran the system pnpm');
  const environment = output.slice(output.indexOf('Environment:')).trimEnd();
  return {
    environment,
    node: /^\s*Node\.js\s{2,}(.+)$/m.exec(environment)?.[1].trim(),
    packageManager: /^\s*Package manager\s{2,}(.+)$/m.exec(environment)?.[1].trim(),
  };
}

function copySystemNode() {
  const bin = resolve('system-bin');
  mkdirSync(bin);
  copyFileSync(process.execPath, join(bin, 'node'));
  return bin;
}

function writeExecutable(file, script) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

module.exports = { copySystemNode, readVersions, runVp, writeExecutable };

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const home = process.env.VP_HOME;
const outside = fs.mkdtempSync(path.join(path.dirname(home), 'package-name-outside-'));
const sentinels = ['keep.json', 'package.json'];
for (const name of sentinels) fs.writeFileSync(path.join(outside, name), 'keep me');

function run(args) {
  const result = spawnSync('vp', args, {
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      npm_config_offline: 'true',
      npm_config_audit: 'false',
      npm_config_update_notifier: 'false',
    },
  });
  assert.ifError(result.error);
  return { status: result.status, output: result.stdout + result.stderr };
}

function assertOutsideUnchanged() {
  assert.deepEqual(fs.readdirSync(outside).sort(), sentinels);
  for (const name of sentinels) assert.equal(fs.readFileSync(path.join(outside, name), 'utf8'), 'keep me');
}

try {
  fs.mkdirSync('escaping-package');
  fs.writeFileSync('escaping-package/package.json', JSON.stringify({
    name: `../../${path.basename(outside)}/escaped`,
    version: '1.0.0',
  }));
  const install = run(['install', '-g', '--ignore-scripts', '--node', process.version.slice(1), './escaping-package']);
  assert.notEqual(install.status, 0, install.output);
  assertOutsideUnchanged();
  assert.match(install.output, /Invalid global package name/);
  console.log('Local packages with escaping names fail before creating files outside VP_HOME.');

  const packagesDir = path.join(home, 'packages');
  fs.mkdirSync(packagesDir, { recursive: true });
  fs.writeFileSync(path.join(packagesDir, 'foo.json'), JSON.stringify({
    name: outside,
    version: '1.0.0',
    platform: { node: process.version.slice(1) },
    bins: [],
    manager: 'npm',
    installedAt: '2026-01-01T00:00:00Z',
  }));
  const uninstall = run(['uninstall', '-g', 'foo']);
  assertOutsideUnchanged();
  assert.notEqual(uninstall.status, 0, uninstall.output);
  assert.match(uninstall.output, /instead of "foo"/);
  const list = run(['list', '-g']);
  assert.equal(list.status, 0, list.output);
  assert.doesNotMatch(list.output, new RegExp(path.basename(outside)));
  console.log('Metadata records naming another location are not listed or uninstalled.');
} finally {
  fs.rmSync(outside, { recursive: true, force: true });
}

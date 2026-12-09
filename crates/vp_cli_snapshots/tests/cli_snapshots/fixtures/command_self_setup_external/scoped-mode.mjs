import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Homebrew vp uses the split layout under each scope's HOME.
function verify(home, node, managers) {
  const vp = path.join(home, '.local/share/vite-plus');
  const configFile = path.join(home, '.config/vite-plus/config.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  // Managed Node.js is the default and may be omitted from the saved config.
  assert.equal(config.nodeShimMode ?? 'managed', node);
  assert.deepEqual(config.packageManagerShimModes, managers);
  assert.ok(!fs.existsSync(path.join(vp, 'cli-packages')));
  const binary = fs.realpathSync('brew/bin/vp');
  assert.equal(fs.realpathSync(path.join(vp, 'bin/vp')), binary);
  for (const [tool, mode] of Object.entries({ node, ...managers })) {
    const [bin, other] = mode === 'managed' ? ['bin', 'fallback-bin'] : ['fallback-bin', 'bin'];
    assert.equal(fs.realpathSync(path.join(vp, bin, tool)), binary);
    assert.equal(fs.lstatSync(path.join(vp, other, tool), { throwIfNoEntry: false }), undefined);
  }
}

const detected = { npm: 'system_first', pnpm: 'system_first', yarn: 'managed', bun: 'managed' };
const allSystem = {
  npm: 'system_first',
  pnpm: 'system_first',
  yarn: 'system_first',
  bun: 'system_first',
};
const action = process.argv[2];
if (action === 'prepare') {
  fs.mkdirSync('brew/bin', { recursive: true });
  fs.copyFileSync(path.join(process.env.VP_HOME, 'bin/vp'), 'brew/bin/vp');
  fs.writeFileSync('brew/INSTALL_RECEIPT.json', '{"homebrew_version":"7.0.2"}');
  fs.mkdirSync('system-bin');
  // Only executable discovery matters. Yarn and Bun are absent.
  for (const tool of ['node', 'npm', 'pnpm']) {
    fs.symlinkSync(process.execPath, `system-bin/${tool}`);
  }
  for (const home of ['node', 'pnpm', 'pm']) fs.mkdirSync(home);
} else if (action === 'verify') {
  verify('node', 'system_first', detected);
  verify('pnpm', 'system_first', { ...detected, pnpm: 'managed' });
  verify('pm', 'managed', allSystem);
} else {
  assert.equal(action, 'verify-saved');
  verify('pnpm', 'system_first', { ...detected, pnpm: 'managed', yarn: 'system_first' });
  verify('pm', 'managed', { ...allSystem, pnpm: 'managed' });
}

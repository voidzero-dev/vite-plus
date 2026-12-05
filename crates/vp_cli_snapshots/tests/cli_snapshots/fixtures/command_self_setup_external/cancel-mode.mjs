import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const homes = ['node', 'pnpm'];
const profile = '# existing profile\n';

if (process.argv[2] === 'prepare') {
  fs.mkdirSync('brew/bin', { recursive: true });
  fs.copyFileSync(path.join(process.env.VP_HOME, 'bin/vp'), 'brew/bin/vp');
  fs.writeFileSync('brew/INSTALL_RECEIPT.json', '{"homebrew_version":"7.0.2"}');
  fs.mkdirSync('system-bin');
  fs.symlinkSync(process.execPath, 'system-bin/node');
  // Setup checks for each shell on PATH. Make Zsh discoverable even on hosts without it.
  for (const shell of ['bash', 'zsh']) fs.symlinkSync('/bin/bash', `system-bin/${shell}`);
  for (const home of homes) {
    fs.mkdirSync(home);
    fs.writeFileSync(`${home}/.bashrc`, profile);
  }
} else {
  assert.equal(process.argv[2], 'verify');
  for (const home of homes) {
    assert.equal(fs.readFileSync(`${home}/.bashrc`, 'utf8'), profile);
    assert.deepEqual(fs.readdirSync(home).filter((name) => name !== 'vp'), ['.bashrc']);
    for (const file of ['bin/vp', 'config.json', 'env', 'env.fish', 'env.nu', 'env.ps1', 'vp.ps1']) {
      const target = `${home}/vp/${file}`;
      assert.equal(fs.lstatSync(target, { throwIfNoEntry: false }), undefined, target);
    }
    console.log(`${home}: shell profiles unchanged, no vp link, config or shell scripts`);
  }
}

// Create `npm` shims of a `vp` that Homebrew manages, one for each source of the formula.
import { copyFileSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const vp = realpathSync(join(process.env.VP_HOME, 'bin/vp'));
for (const [name, tap, formula] of [
  ['core', 'homebrew/core', 'vite-plus'],
  ['tap', 'voidzero-dev/vite-plus', 'vp'],
]) {
  const keg = resolve(name, 'Cellar', formula, '1.0.0');
  mkdirSync(join(keg, 'bin'), { recursive: true });
  copyFileSync(vp, join(keg, 'bin/vp'));
  const receipt = { homebrew_version: '7.0.2', source: { tap, path: `/tap/${formula}.rb` } };
  writeFileSync(join(keg, 'INSTALL_RECEIPT.json'), JSON.stringify(receipt));
  mkdirSync(join(name, 'shims'));
  symlinkSync(join(keg, 'bin/vp'), join(name, 'shims/npm'));
}

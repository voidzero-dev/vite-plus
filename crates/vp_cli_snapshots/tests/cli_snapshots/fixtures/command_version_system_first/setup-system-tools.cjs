// A system Node.js, copied from the runner's before the project pins another
// version, and a fake system pnpm. The pnpm manifest says 9.15.9 while
// `--version` prints 8.0.0, and every run leaves a marker file.
const { chmodSync, copyFileSync, mkdirSync, symlinkSync, writeFileSync } = require('node:fs');
const path = require('node:path');

mkdirSync('system-bin');
copyFileSync(process.execPath, path.join('system-bin', 'node'));
writeFileSync('.node-version', `${process.versions.node === '20.20.2' ? '22.23.4' : '20.20.2'}\n`);

const pnpmPackage = path.join('system-lib', 'node_modules', 'pnpm');
mkdirSync(path.join(pnpmPackage, 'bin'), { recursive: true });
writeFileSync(
  path.join(pnpmPackage, 'package.json'),
  JSON.stringify({ name: 'pnpm', version: '9.15.9' }),
);
const pnpm = path.join(pnpmPackage, 'bin', 'pnpm.cjs');
writeFileSync(
  pnpm,
  [
    '#!/bin/sh',
    `echo "$*" >> '${path.resolve('pnpm-ran')}'`,
    'if [ "$1" = "--version" ]; then echo 8.0.0; else echo "system pnpm $*"; fi',
    '',
  ].join('\n'),
);
chmodSync(pnpm, 0o755);
symlinkSync(path.join('..', pnpm), path.join('system-bin', 'pnpm'));

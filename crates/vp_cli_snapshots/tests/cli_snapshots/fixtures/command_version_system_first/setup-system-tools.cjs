// A system Node.js (a copy of the runner's) and a fake system pnpm that
// reports a version other than the packageManager pin.
const { chmodSync, copyFileSync, mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');

mkdirSync('system-bin');
copyFileSync(process.execPath, path.join('system-bin', 'node'));
const pnpm = path.join('system-bin', 'pnpm');
writeFileSync(
  pnpm,
  [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo 9.15.9; else echo "system pnpm $*"; fi',
    '',
  ].join('\n'),
);
chmodSync(pnpm, 0o755);

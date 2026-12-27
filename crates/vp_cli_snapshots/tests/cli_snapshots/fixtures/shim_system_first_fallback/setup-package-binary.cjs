// Create a system `worker`, and the shim of a global package for it. The worker
// ignores its arguments, records each run, and starts itself again once.
const { readlinkSync, symlinkSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const bin = path.join(process.env.VP_HOME, 'bin');
symlinkSync(readlinkSync(path.join(bin, 'node')), path.join(bin, 'worker'));
const runs = path.resolve('worker-runs.txt');
const lines = [
  '#!/bin/sh',
  `echo run >> "${runs}"`,
  '[ -n "$RESTARTED" ] || RESTARTED=yes "$VP_HOME/bin/worker" "$@"',
  '',
];
writeFileSync('system-bin/worker', lines.join('\n'), { mode: 0o755 });

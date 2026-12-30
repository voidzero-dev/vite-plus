// Kills `vp staged`, which started this task, unless an earlier run already did.
const fs = require('node:fs');

if (!fs.existsSync('.git/killed')) {
  fs.writeFileSync('.git/killed', '');
  const parent = process.ppid;
  process.kill(parent, 'SIGKILL');
  // The signal can take a moment. If this task ended first, `vp staged` would go on until then.
  const signal = new Int32Array(new SharedArrayBuffer(4));
  while (process.ppid === parent) {
    Atomics.wait(signal, 0, 0, 5);
  }
}

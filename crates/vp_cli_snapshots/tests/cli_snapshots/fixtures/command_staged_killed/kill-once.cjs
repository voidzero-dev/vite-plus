// Kills `vp staged`, which started this task, unless an earlier run already did.
const fs = require('node:fs');

if (!fs.existsSync('.git/killed')) {
  fs.writeFileSync('.git/killed', '');
  process.kill(process.ppid, 'SIGKILL');
}

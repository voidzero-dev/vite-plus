// Report this Node.js, then restart the script through the Vite+ shim. The
// restart keeps the process, the arguments, and the directory, as in a script
// with `#!/usr/bin/env node` that replaces itself.
const path = require('node:path');

const directory = path.basename(path.dirname(process.execPath));
console.log(`${process.env.RESTARTED ? 'restart' : 'start'}: Node.js in ${directory}`);
if (!process.env.RESTARTED) {
  process.execve(path.join(process.env.VP_HOME, 'bin', 'node'), ['node', path.basename(__filename)], {
    ...process.env,
    RESTARTED: 'yes',
  });
}

// Report this Node.js, then start the script again through the Vite+ shim with
// the same arguments and directory. `execve` also keeps the process, as in a
// script with `#!/usr/bin/env node` that replaces itself. RESTART_PATH replaces
// PATH for the second run.
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const mode = process.argv[2];
const directory = path.basename(path.dirname(process.execPath));
console.log(`${process.env.RESTARTED ? 'restart' : 'start'}: Node.js in ${directory}`);
if (!process.env.RESTARTED) {
  const node = process.platform === 'win32' ? 'node.exe' : 'node';
  const shim = path.join(process.env.VP_HOME, 'bin', node);
  const script = path.relative('.', __filename).replaceAll(path.sep, '/');
  const env = {
    ...process.env,
    RESTARTED: 'yes',
    PATH: process.env.RESTART_PATH ?? process.env.PATH,
  };
  if (mode === 'execve') {
    process.execve(shim, ['node', script, mode], env);
  }
  spawnSync(shim, [script, mode], { env, stdio: 'inherit' });
}

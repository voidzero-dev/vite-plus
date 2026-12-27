// Create a system npm beside the `node` in each directory of the arguments, which
// runs it. It reports its directory. `npm spawn` and `npm execve` then start the
// same call again through the Vite+ shim, in a new process or in the same one. On
// Unix, npm first runs the `node` on PATH, as a wrapper can do.
const { writeFileSync } = require('node:fs');
const path = require('node:path');

const windows = process.platform === 'win32';
const cli = `const { spawnSync } = require('node:child_process');
const path = require('node:path');

const mode = process.argv[2];
if (mode === '--version') {
  console.log('11.0.0');
  process.exit();
}
const directory = path.basename(__dirname);
console.log(\`\${process.env.RESTARTED ? 'restart' : 'start'}: npm in \${directory}\`);
if (!process.env.RESTARTED) {
  const shim = path.join(process.env.VP_HOME, 'bin', '${windows ? 'npm.exe' : 'npm'}');
  const env = { ...process.env, RESTARTED: 'yes' };
  if (mode === 'execve') {
    process.execve(shim, ['npm', mode], env);
  } else if (mode === 'spawn') {
    spawnSync(shim, [mode], { env, stdio: 'inherit' });
  }
}
`;
for (const directory of process.argv.slice(2)) {
  writeFileSync(path.join(directory, 'npm-cli.cjs'), cli);
  if (windows) {
    const run = '@"%~dp0node.exe" "%~dp0npm-cli.cjs" %*\r\n';
    writeFileSync(path.join(directory, 'npm.cmd'), run);
  } else {
    const run = '#!/bin/sh\nnode -e 0 && exec "${0%/*}/node" "${0%/*}/npm-cli.cjs" "$@"\n';
    writeFileSync(path.join(directory, 'npm'), run, { mode: 0o755 });
  }
}

// Create a system Node.js in system-bin, and one in each directory of the arguments.
const { copyFileSync, linkSync, mkdirSync } = require('node:fs');
const path = require('node:path');

const name = process.platform === 'win32' ? 'node.exe' : 'node';
mkdirSync('system-bin');
copyFileSync(process.execPath, path.join('system-bin', name));
for (const directory of process.argv.slice(2)) {
  mkdirSync(directory);
  linkSync(path.join('system-bin', name), path.join(directory, name));
}

// Report the Node.js that runs this script. With directories as arguments after
// the name, report the Node.js of a child process in each of them.
const { execFileSync } = require('node:child_process');
const { describeNode } = require('./describe-node.cjs');

const [name = 'node', ...directories] = process.argv.slice(2);
const manager = process.env.MANAGER_SELECTED === 'yes' ? ', selected by the manager' : '';
console.log(`${name}: ${describeNode(process.execPath)}${manager}`);
for (const directory of directories) {
  execFileSync('node', [__filename, `child in ${directory}`], { cwd: directory, stdio: 'inherit' });
}

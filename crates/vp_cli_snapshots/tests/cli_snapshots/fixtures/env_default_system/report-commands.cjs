// Summarize what the `vp env` commands report for the working directory.
const { execFileSync } = require('node:child_process');
const { describeNode } = require('./describe-node.cjs');

const run = (...command) => execFileSync(command[0], command.slice(1), { encoding: 'utf8' });

const { node } = JSON.parse(run('vp', 'env', 'current', 'node', '--json'));
const sameVersion = run(node.bin_path, '--version').trim() === `v${node.version}`;
console.log(`vp env current: ${describeNode(node.bin_path)}, source: ${node.source}`);
console.log(`vp env current shows the version of that Node.js: ${sameVersion}`);
console.log(`vp env which: ${describeNode(run('vp', 'env', 'which', 'node').split(/\r?\n/)[0])}`);

// A fake npm. It reports its Node.js, and runs a script in each directory of
// the arguments, as npm does for dependencies and workspaces. `npm run outer` has
// a script that runs `npm run inner`, which reports the pnpm that scripts find.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { describeNode } = require('./describe-node.cjs');

console.log(`npm: ${describeNode(process.execPath)}`);
const [command, script] = process.argv.slice(2);
if (command === 'run') {
  const [tool, ...args] =
    script === 'outer'
      ? ['npm', 'run', 'inner']
      : ['node', path.join(__dirname, 'report-pnpm.cjs')];
  execFileSync(tool, args, { stdio: 'inherit' });
  process.exit();
}
for (const directory of process.argv.slice(2)) {
  execFileSync('node', [path.join(__dirname, 'report-node.cjs'), `script in ${directory}`], {
    cwd: directory,
    stdio: 'inherit',
  });
}

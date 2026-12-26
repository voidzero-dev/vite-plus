// Report how this Node.js was selected, then do the same in a child process that
// runs where the external manager selects a version.
const { execFileSync } = require('node:child_process');

const name = process.argv[2] ?? 'parent';
const runtime = process.execPath.includes('system-bin') ? 'system' : 'other';
const manager = process.env.MANAGER_SELECTED === 'yes' ? 'selected by the manager' : 'from PATH';
console.log(`${name}: ${runtime} Node.js, ${manager}`);
if (name === 'parent') {
  execFileSync('node', [__filename, 'child'], { cwd: 'selected', stdio: 'inherit' });
}

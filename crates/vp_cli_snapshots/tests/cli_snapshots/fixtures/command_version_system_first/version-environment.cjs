// Print the environment rows of `vp --version`; the tool rows depend on the
// packed vite-plus build. Snapshots mask version numbers, so `--assert-system`
// compares the rows with the system Node.js and the fake system pnpm here.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const output = execFileSync('vp', ['--version'], { encoding: 'utf8', timeout: 10000 }).replace(
  /\x1b\[[0-9;]*m/g,
  '',
);
const environment = output.slice(output.indexOf('Environment:')).trimEnd();
console.log(environment);

if (process.argv.includes('--assert-system')) {
  const row = (label) =>
    environment.match(new RegExp(`^\\s*${label}\\s{2,}(.+)$`, 'm'))?.[1].trim();
  assert.equal(row('Node.js'), process.version);
  assert.equal(row('Package manager'), 'pnpm v9.15.9');
  console.log('The rows report the system Node.js and pnpm.');
}

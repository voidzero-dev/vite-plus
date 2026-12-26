// Compare the npm that `vp env current` reports with the npm that runs.
const { execFileSync } = require('node:child_process');

const run = (...command) => execFileSync(command[0], command.slice(1), { encoding: 'utf8' });

const { package_manager: npm } = JSON.parse(run('vp', 'env', 'current', 'npm', '--json'));
const version = run('npm', '--version').trim();
console.log(`npm is the npm of Homebrew: ${version === '11.99.0'}`);
console.log(`vp env current shows the version of that npm: ${npm.version === version}`);

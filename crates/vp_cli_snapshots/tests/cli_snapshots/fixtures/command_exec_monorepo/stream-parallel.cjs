// Every package waits for the release file, which exists only after all of them printed a line.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const release = path.join(__dirname, 'release');
const name = process.env.VP_PACKAGE_NAME;

if (name) {
  console.log(`${name} started`);
  const poll = setInterval(() => {
    if (fs.existsSync(release)) {
      clearInterval(poll);
    }
  }, 20);
} else {
  const args = ['exec', '-r', '--parallel', '--', 'node', __filename];
  const child = spawn('vp', args, { stdio: ['ignore', 'pipe', 'inherit'] });
  const timeout = setTimeout(() => {
    console.log('no output while the packages were running');
    fs.writeFileSync(release, '');
  }, 10_000);
  let output = '';
  // The command line and the output of each package.
  const printed = () => output.match(/^\S+(?:\$ node| started$)/gm)?.toSorted() ?? [];
  child.stdout.on('data', (chunk) => {
    output += chunk;
    if (printed().length === 8) {
      clearTimeout(timeout);
      fs.writeFileSync(release, '');
    }
  });
  child.on('close', (code) => {
    console.log(printed().join('\n'));
    process.exitCode = code;
  });
}

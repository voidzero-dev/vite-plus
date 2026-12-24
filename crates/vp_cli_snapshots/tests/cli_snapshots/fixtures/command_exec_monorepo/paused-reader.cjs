// The command lines alone fill the pipe. A reader that waits for every package to start
// before it reads must not deadlock.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const packages = ['app-a', 'app-b'];
const started = (name) => path.join(__dirname, `${name}.started`);
const name = process.env.VP_PACKAGE_NAME;

async function main() {
  if (name) {
    fs.writeFileSync(started(name), '');
    console.log(`${name} output`);
    return;
  }
  const args = ['exec', '--filter', 'app-*', '--parallel', '--', 'node', __filename];
  // Linux rejects a single argument over 128 KB, and its socket buffer holds about 208 KB.
  const child = spawn('vp', [...args, ...Array(3).fill('x'.repeat(100_000))], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = new Promise((resolve) => child.on('close', resolve));
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stdout.pause();
  const allStarted = () => packages.every((item) => fs.existsSync(started(item)));
  for (let i = 0; i < 500 && !allStarted(); i++) {
    await sleep(20);
  }
  console.log(`all packages started before the first read: ${allStarted()}`);
  child.stdout.resume();
  const code = await closed;
  for (const item of packages) {
    const header = output.indexOf(`${item}$ node`);
    const inOrder = header >= 0 && header < output.indexOf(`${item} output`);
    console.log(`${item} command line comes before its output: ${inOrder}`);
  }
  console.log(`exit code ${code}`);
}

main();

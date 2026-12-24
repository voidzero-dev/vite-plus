// `console.log()` makes the stdout pipe of app-a non-blocking. If app-b shares that pipe,
// its synchronous writes fail with EAGAIN when the reader falls behind.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const LINES = 1024;
const line = `${'x'.repeat(1023)}\n`;
const flag = (name) => path.join(__dirname, name);
const waitFor = async (file) => {
  while (!fs.existsSync(file)) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

async function main() {
  if (process.env.VP_PACKAGE_NAME === 'app-a') {
    console.log('ready');
    fs.writeFileSync(flag('ready'), '');
    // Node.js restores the pipe when it exits, so stay alive until app-b is done.
    await waitFor(flag('done'));
  } else if (process.env.VP_PACKAGE_NAME === 'app-b') {
    await waitFor(flag('ready'));
    try {
      for (let i = 0; i < LINES; i++) {
        fs.writeSync(1, line);
      }
    } finally {
      fs.writeFileSync(flag('done'), '');
    }
  } else {
    const args = ['exec', '--filter', 'app-*', '--parallel', '--', 'node', __filename];
    const child = spawn('vp', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const closed = new Promise((resolve) => child.on('close', resolve));
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    // Let the pipe fill up before reading it.
    child.stdout.pause();
    await waitFor(flag('ready'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    child.stdout.resume();
    const code = await closed;
    const received = output.split('\n').filter((text) => `${text}\n` === line).length;
    console.log(`received ${received} of ${LINES} lines, exit code ${code}`);
  }
}

main();

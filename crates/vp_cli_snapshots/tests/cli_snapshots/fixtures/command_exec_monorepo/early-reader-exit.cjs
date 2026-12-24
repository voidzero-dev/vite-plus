// The reader stops after the first output, like `vp exec --parallel ... | head`.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const finished = (name) => path.join(__dirname, `${name}.finished`);
const name = process.env.VP_PACKAGE_NAME;

if (name) {
  for (let i = 0; i < 1024; i++) {
    fs.writeSync(1, `${'x'.repeat(1023)}\n`);
  }
  fs.writeFileSync(finished(name), '');
} else {
  const args = ['exec', '--filter', 'app-*', '--parallel', '--', 'node', __filename];
  const child = spawn('vp', args, { stdio: ['ignore', 'pipe', 'ignore'] });
  child.stdout.once('data', () => {
    child.stdout.destroy();
    console.log('reader closed');
  });
  child.on('exit', (code) => {
    const done = ['app-a', 'app-b'].filter((item) => fs.existsSync(finished(item)));
    console.log(`finished: ${done.join(', ')}, exit code ${code}`);
  });
}

// With `2>&1`, stdout and stderr are one pipe. A slow reader makes large writes to it partial,
// so writes from both streams must take turns to keep each line whole.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

const LINES = 40_000;
const name = process.env.VP_PACKAGE_NAME;

if (name) {
  const stream = name === 'app-a' ? process.stdout : process.stderr;
  stream.write(`${name} ${'x'.repeat(80)}\n`.repeat(LINES));
} else if (process.argv[2] === 'read') {
  const buffer = Buffer.alloc(7000);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let output = '';
  let size;
  while ((size = fs.readSync(0, buffer)) > 0) {
    output += buffer.toString('utf8', 0, size);
    Atomics.wait(pause, 0, 0, 1);
  }
  const whole = output.match(/^app-[ab] x{80}$/gm)?.length ?? 0;
  console.log(`${whole} of ${LINES * 2} lines are whole`);
} else {
  // Only the shell gives both commands a real pipe. Node.js uses a socket for `stdio: 'pipe'`.
  const exec = `vp exec --filter 'app-*' --parallel -- node '${__filename}' 2>&1`;
  execFileSync('sh', ['-c', `${exec} | node '${__filename}' read`], { stdio: 'inherit' });
}

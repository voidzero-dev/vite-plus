// Run `npm run inner` as a script of Yarn, which puts a wrapper of its Node.js
// first on PATH.
const { execFileSync } = require('node:child_process');
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const directory = path.resolve('yarn-bin');
mkdirSync(directory);
const wrapper = `#!/bin/sh\nexec "${process.execPath}" "$@"\n`;
writeFileSync(path.join(directory, 'node'), wrapper, { mode: 0o755 });
execFileSync('npm', ['run', 'inner'], {
  env: { ...process.env, PATH: directory + path.delimiter + process.env.PATH },
  stdio: 'inherit',
});

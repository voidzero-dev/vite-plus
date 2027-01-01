#!/usr/bin/env node
// Like create-vite, this asks for a framework only in a terminal, and exits with 0 on a cancel.
const fs = require('node:fs');
const path = require('node:path');

const [dir, ...args] = process.argv.slice(2);

function create(framework) {
  fs.mkdirSync(dir, { recursive: true });
  const pkg = { name: path.basename(dir), private: true, framework };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
}

if (args.includes('--template')) {
  create(args[args.indexOf('--template') + 1]);
} else if (!process.stdin.isTTY || args.includes('--no-interactive')) {
  create('vanilla-ts');
} else {
  const name = Buffer.from('input:framework:ready').toString('base64url');
  const id = require('node:crypto').randomBytes(16).toString('hex');
  process.stdout.write(
    `Select a framework:\n\u001b]2;vt-pty-terminal-test:${id}:${name}\u001b\\`,
  );
  process.stdin.once('data', (data) => {
    process.stdin.pause();
    const framework = String(data).trim();
    if (framework !== 'cancel') {
      create(framework);
    }
  });
}

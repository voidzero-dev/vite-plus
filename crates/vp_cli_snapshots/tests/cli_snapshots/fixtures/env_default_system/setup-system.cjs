// Create a system Node.js in system-bin with an npm beside it, and a dependency
// that declares `engines.node`, as published packages do.
const { copyFileSync, mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');

// The steps start this script in pinned/, where Node.js needs no download.
process.chdir(__dirname);

const windows = process.platform === 'win32';
mkdirSync('system-bin');
copyFileSync(process.execPath, path.join('system-bin', windows ? 'node.exe' : 'node'));

const npmCli = path.resolve('npm-cli.cjs');
if (windows) {
  writeFileSync(path.join('system-bin', 'npm.cmd'), `@node "${npmCli}" %*\r\n`);
} else {
  const launcher = `#!/usr/bin/env node\nrequire(${JSON.stringify(npmCli)});\n`;
  writeFileSync(path.join('system-bin', 'npm'), launcher, { mode: 0o755 });
}

const dependency = path.join('project', 'node_modules', 'dependency');
mkdirSync(dependency, { recursive: true });
writeFileSync(
  path.join(dependency, 'package.json'),
  JSON.stringify({ name: 'dependency', version: '1.0.0', engines: { node: '20.20.2' } }),
);

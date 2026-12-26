// Create a Node.js as Homebrew installs it: `homebrew/bin` links to the directory
// of the version, where `npm` links to a package that all versions share.
const { copyFileSync, mkdirSync, symlinkSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const prefix = path.join(__dirname, 'homebrew');
const cellar = path.join(prefix, 'Cellar/node/20.20.2/bin');
const npm = path.join(prefix, 'lib/node_modules/npm');
for (const directory of [cellar, path.join(npm, 'bin'), path.join(prefix, 'bin')]) {
  mkdirSync(directory, { recursive: true });
}
copyFileSync(process.execPath, path.join(cellar, 'node'));
writeFileSync(path.join(npm, 'package.json'), '{ "name": "npm", "version": "11.99.0" }');
for (const tool of ['npm', 'npx']) {
  const cli = "#!/usr/bin/env node\nconsole.log('11.99.0');\n";
  writeFileSync(path.join(npm, `bin/${tool}-cli.js`), cli, { mode: 0o755 });
  symlinkSync(path.join(npm, `bin/${tool}-cli.js`), path.join(cellar, tool));
}
for (const tool of ['node', 'npm', 'npx']) {
  symlinkSync(path.join(cellar, tool), path.join(prefix, 'bin', tool));
}

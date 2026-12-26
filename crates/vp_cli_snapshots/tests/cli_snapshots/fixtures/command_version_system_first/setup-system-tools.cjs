const { symlinkSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { copySystemNode, writeExecutable } = require('./helpers.cjs');

// Copy the runner's Node.js before the project pins another version.
const systemBin = copySystemNode();
writeFileSync('.node-version', `${process.versions.node === '20.20.2' ? '22.23.4' : '20.20.2'}\n`);

// Each launcher leaves a marker and reports a version distinct from its manifest.
function installManager(name, version) {
  const dir = path.join('system-lib', 'node_modules', name);
  const bin = path.join(dir, 'bin', `${name}.cjs`);
  writeExecutable(
    bin,
    `echo "$*" >> '${path.resolve(`${name}-ran`)}'
if [ "$1" = "--version" ]; then echo 8.0.0; else echo "system ${name} $*"; fi`,
  );
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
  symlinkSync(path.join('..', bin), path.join(systemBin, name));
}

installManager('pnpm', '11.29.0');
installManager('yarn', '1.22.22');
writeFileSync(
  'project-yarn.cjs',
  "require('node:fs').writeFileSync('yarn-ran', 'project'); console.log('4.18.0');\n",
);

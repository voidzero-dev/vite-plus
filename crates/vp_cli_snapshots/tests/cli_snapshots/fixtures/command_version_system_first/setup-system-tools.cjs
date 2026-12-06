// Copy the runner's Node.js before the project pins another version.
const { chmodSync, copyFileSync, mkdirSync, symlinkSync, writeFileSync } = require('node:fs');
const path = require('node:path');

mkdirSync('system-bin');
copyFileSync(process.execPath, path.join('system-bin', 'node'));
writeFileSync('.node-version', `${process.versions.node === '20.20.2' ? '22.23.4' : '20.20.2'}\n`);

// Each launcher leaves a marker and reports a version distinct from its manifest.
function installManager(name, version) {
  const dir = path.join('system-lib', 'node_modules', name);
  mkdirSync(path.join(dir, 'bin'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
  const bin = path.join(dir, 'bin', `${name}.cjs`);
  writeFileSync(
    bin,
    [
      '#!/bin/sh',
      `echo "$*" >> '${path.resolve(`${name}-ran`)}'`,
      `if [ "$1" = "--version" ]; then echo 8.0.0; else echo "system ${name} $*"; fi`,
      '',
    ].join('\n'),
  );
  chmodSync(bin, 0o755);
  symlinkSync(path.join('..', bin), path.join('system-bin', name));
}

installManager('pnpm', '11.29.0');
installManager('yarn', '1.22.22');
writeFileSync(
  'project-yarn.cjs',
  "require('node:fs').writeFileSync('yarn-ran', 'project'); console.log('4.18.0');\n",
);

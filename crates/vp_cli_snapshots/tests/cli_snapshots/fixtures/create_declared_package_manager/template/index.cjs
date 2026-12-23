#!/usr/bin/env node
// Writes a Vite project that selects a package manager in the way that the options name.
const fs = require('node:fs');
const path = require('node:path');

const [dir, ...args] = process.argv.slice(2);
const project = { name: dir, private: true, devDependencies: { vite: '^7.0.0' } };
const files = {};
for (let i = 0; i < args.length; i += 2) {
  const value = args[i + 1];
  if (args[i] === '--dev-engines') {
    const [name, version] = value.split('@');
    project.devEngines = { packageManager: { name, version, onFail: 'error' } };
  } else if (args[i] === '--package-manager') {
    project.packageManager = value;
  } else if (args[i] === '--lockfile') {
    const lockfile = { name: dir, lockfileVersion: 3, requires: true, packages: {} };
    files[value] = value.endsWith('.json') ? JSON.stringify(lockfile, null, 2) + '\n' : '';
  } else if (args[i] === '--yarn-path') {
    // A Yarn launcher asks this release for its version.
    const release = `.yarn/releases/yarn-${value}.cjs`;
    files['.yarnrc.yml'] = `yarnPath: ${release}\n`;
    files[release] = `console.log('${value}');\n`;
  }
}
files['package.json'] = JSON.stringify(project, null, 2) + '\n';
for (const [name, content] of Object.entries(files)) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

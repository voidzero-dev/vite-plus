#!/usr/bin/env node
// Writes a Vite project that selects a package manager in the way that the option names.
const fs = require('node:fs');
const path = require('node:path');

const [dir, option, value] = process.argv.slice(2);
const project = { name: dir, private: true, devDependencies: { vite: '^7.0.0' } };
if (option === '--dev-engines') {
  const [name, version] = value.split('@');
  project.devEngines = { packageManager: { name, version, onFail: 'error' } };
} else if (option === '--package-manager') {
  project.packageManager = value;
}
fs.mkdirSync(dir);
fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(project, null, 2) + '\n');
if (option === '--lockfile') {
  const lockfile = { name: dir, lockfileVersion: 3, requires: true, packages: {} };
  fs.writeFileSync(path.join(dir, value), JSON.stringify(lockfile, null, 2) + '\n');
}

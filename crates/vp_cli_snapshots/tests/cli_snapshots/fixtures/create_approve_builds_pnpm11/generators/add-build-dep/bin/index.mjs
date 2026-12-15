#!/usr/bin/env node
// Stands in for a Bingo generator that adds a direct dependency with a build
// script. The postinstall script of `build-dep` writes build-dep-built.txt at
// the install root.
import fs from 'node:fs';

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
pkg.dependencies = { ...pkg.dependencies, 'build-dep': 'file:./tarballs/build-dep-1.0.0.tgz' };
fs.writeFileSync('package.json', `${JSON.stringify(pkg, null, 2)}\n`);

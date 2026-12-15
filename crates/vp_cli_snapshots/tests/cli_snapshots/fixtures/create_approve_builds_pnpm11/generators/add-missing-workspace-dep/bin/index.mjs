#!/usr/bin/env node
// Stands in for a Bingo generator that adds a workspace dependency, while
// the workspace has no package with that name. The install then fails.
import fs from 'node:fs';

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
pkg.dependencies = { ...pkg.dependencies, '@acme/ui': 'workspace:*' };
fs.writeFileSync('package.json', `${JSON.stringify(pkg, null, 2)}\n`);

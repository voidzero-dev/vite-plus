#!/usr/bin/env node
const { name, version } = require('./package.json');

console.log(`${name}@${version}:`, ...process.argv.slice(2));
process.exitCode = 3;

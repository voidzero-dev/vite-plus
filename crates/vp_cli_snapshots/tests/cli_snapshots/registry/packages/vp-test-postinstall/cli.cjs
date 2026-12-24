#!/usr/bin/env node
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');

const file = path.join(__dirname, 'user-agent');
// The runner redacts a full version, so print only `major.minor`.
const npm = existsSync(file) && /npm\/(\d+\.\d+)/.exec(readFileSync(file, 'utf8'))[1];
process.stdout.write(npm ? `postinstall ran with npm ${npm}\n` : 'postinstall did not run\n');

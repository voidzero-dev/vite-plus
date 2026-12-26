#!/usr/bin/env node
const { existsSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const marker = join(__dirname, 'postinstall-ran');
if (process.env.npm_lifecycle_event === 'postinstall') {
  writeFileSync(marker, '');
} else {
  console.log(existsSync(marker) ? 'postinstall ran' : 'postinstall did not run');
}

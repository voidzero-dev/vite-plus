#!/usr/bin/env -S NODE_NO_WARNINGS=1 CLI_LABEL='a="b" & %NODE_NO_WARNINGS%!' node --import "./register hook.mjs"
const { dirname } = require('node:path');

if (!globalThis.preloaded) throw new Error('missing preload');
console.log(process.env.NODE_NO_WARNINGS, process.env.CLI_LABEL);
const runtime = dirname(process.execPath) === process.env.NPM_CONFIG_PREFIX ? 'prefix' : 'PATH';
console.log('preloaded', runtime, JSON.stringify(process.argv.slice(2)));

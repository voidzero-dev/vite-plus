#!/usr/bin/env -S node --import "./register hook.mjs"
const { dirname } = require('node:path');

if (!globalThis.preloaded) throw new Error('missing preload');
const runtime = dirname(process.execPath) === process.env.NPM_CONFIG_PREFIX ? 'prefix' : 'PATH';
console.log('preloaded', runtime, JSON.stringify(process.argv.slice(2)));

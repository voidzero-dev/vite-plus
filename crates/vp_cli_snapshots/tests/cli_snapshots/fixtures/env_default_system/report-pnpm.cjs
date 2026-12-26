// Report the first `pnpm` on PATH.
const { existsSync, realpathSync } = require('node:fs');
const path = require('node:path');

const directory = process.env.PATH.split(path.delimiter).find((entry) =>
  existsSync(path.join(entry, 'pnpm')),
);
const shims = realpathSync(path.join(process.env.VP_HOME, 'bin'));
const isShim = directory !== undefined && realpathSync(directory) === shims;
console.log(`pnpm: ${isShim ? 'the Vite+ shim' : `another pnpm in ${directory}`}`);

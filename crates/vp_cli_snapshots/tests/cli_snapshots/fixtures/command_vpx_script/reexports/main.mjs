// Named imports from CommonJS files that only re-export a `.cjs` file, as Node.js runs them.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

import { packaged } from 'cjs-dep';

import { local } from './lib.cjs';

const require = createRequire(import.meta.url);

console.log(process.versions.node, local, packaged);
console.log(require('./parts/value').local, require('./parts').tagged, require('./parts/both').file);

// Tools such as tsconfig-paths and require-dir find a file with the registered extensions.
const { extensions } = require;
const found = Object.keys(extensions).filter((extension) =>
  existsSync(new URL(`./parts/value${extension}`, import.meta.url)),
);
console.log(...found, typeof extensions['.cjs']);

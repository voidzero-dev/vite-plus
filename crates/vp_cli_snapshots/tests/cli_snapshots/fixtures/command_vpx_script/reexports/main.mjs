// Named imports from CommonJS files that only re-export a `.cjs` file, as Node.js runs them.
import { createRequire } from 'node:module';

import { packaged } from 'cjs-dep';

import { local } from './lib.cjs';

const require = createRequire(import.meta.url);

console.log(process.versions.node, local, packaged);
console.log(require('./parts/value').local, require('./parts').tagged);

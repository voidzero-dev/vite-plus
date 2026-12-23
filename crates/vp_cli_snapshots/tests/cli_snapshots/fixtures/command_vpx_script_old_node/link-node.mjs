// Give `home` only one installed Node.js; the case's own VP_HOME has every version of the seed.
import { mkdirSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

const version = process.argv[2];
const installed = resolve('home/js_runtime/node');
mkdirSync(installed, { recursive: true });
symlinkSync(
  join(process.env.VP_HOME, 'js_runtime/node', version),
  join(installed, version),
  'junction',
);

import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

writeFileSync('generated.js', 'export const a = 1\n');
execFileSync('node_modules/.bin/oxfmt', ['generated.js']);

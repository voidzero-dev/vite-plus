#!/usr/bin/env node
// Stands in for a published Bingo generator: prints the arguments from
// `vp create` and writes the file that its template owns.
import fs from 'node:fs';

console.log(`@acme/generator ${process.argv.slice(2).join(' ')}`);
console.log(`VP_CREATE_INTERACTIVE=${process.env.VP_CREATE_INTERACTIVE}`);
fs.writeFileSync(
  'tsconfig.json',
  `${JSON.stringify({ compilerOptions: { strict: true } }, null, 2)}\n`,
);

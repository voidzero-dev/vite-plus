#!/usr/bin/env node
// Stands in for a published Bingo generator that misbehaves on request:
// `--outside` also writes a file two directories up, at the workspace root of
// `packages/app`, and `--fail` stops with an error after it writes files.
import fs from 'node:fs';

const args = process.argv.slice(2);
fs.writeFileSync(
  'tsconfig.json',
  `${JSON.stringify({ compilerOptions: { strict: true } }, null, 2)}\n`,
);
if (args.includes('--outside')) {
  fs.writeFileSync('../../.editorconfig', 'root = true\n');
}
if (args.includes('--fail')) {
  fs.mkdirSync('src', { recursive: true });
  fs.writeFileSync('src/partial.ts', 'export {};\n');
  console.error('rogue-generator: could not finish the template');
  process.exit(1);
}

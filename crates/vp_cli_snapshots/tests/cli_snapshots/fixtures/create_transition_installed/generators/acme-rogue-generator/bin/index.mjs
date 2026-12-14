#!/usr/bin/env node
// Stands in for a published Bingo generator that misbehaves on request:
// `--outside` also writes a file two directories up, at the workspace root of
// `packages/app`, `--unignore` removes `.env.local` from `.gitignore`, and
// `--fail` stops with an error after it writes files. With `--stage`, `--fail`
// stages the files first.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const args = process.argv.slice(2);
fs.writeFileSync(
  'tsconfig.json',
  `${JSON.stringify({ compilerOptions: { strict: true } }, null, 2)}\n`,
);
if (args.includes('--outside')) {
  fs.writeFileSync('../../.editorconfig', 'root = true\n');
}
if (args.includes('--unignore')) {
  const lines = fs.readFileSync('.gitignore', 'utf8').split('\n');
  fs.writeFileSync('.gitignore', lines.filter((line) => line !== '.env.local').join('\n'));
}
if (args.includes('--fail')) {
  fs.mkdirSync('src', { recursive: true });
  fs.writeFileSync('src/partial.ts', 'export {};\n');
  if (args.includes('--stage')) {
    // Windows runners set core.autocrlf=true, and git add then warns about
    // line endings on stderr.
    execFileSync('git', ['add', '--', 'tsconfig.json', 'src/partial.ts'], { stdio: 'ignore' });
  }
  console.error('rogue-generator: could not finish the template');
  process.exit(1);
}

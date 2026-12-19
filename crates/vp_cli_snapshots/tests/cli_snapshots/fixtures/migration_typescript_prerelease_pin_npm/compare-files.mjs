// Usage: node compare-files.mjs <before> <after> [<before> <after>...]
import fs from 'node:fs';

const files = process.argv.slice(2);
for (let i = 0; i < files.length; i += 2) {
  const [before, after] = files.slice(i, i + 2);
  const same = fs.readFileSync(before, 'utf8') === fs.readFileSync(after, 'utf8');
  console.log(`${after}: ${same ? 'unchanged' : 'changed'}`);
  if (!same) {
    process.exitCode = 1;
  }
}

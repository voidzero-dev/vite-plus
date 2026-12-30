// Upper-cases each file it receives and regenerates the tracked generated.md, like a
// formatter plus a code generator.
const { readFileSync, writeFileSync } = require('node:fs');

for (const file of process.argv.slice(2)) {
  writeFileSync(file, readFileSync(file, 'utf8').toUpperCase());
}
writeFileSync('generated.md', 'generated v2\n');

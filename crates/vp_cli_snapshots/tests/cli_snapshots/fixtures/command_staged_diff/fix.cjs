// Upper-cases the first line of each file, like a formatter.
const { readFileSync, writeFileSync } = require('node:fs');

for (const file of process.argv.slice(2)) {
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^.*/, (line) => line.toUpperCase()));
}

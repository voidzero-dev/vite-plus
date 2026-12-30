const fs = require('node:fs');

for (const file of process.argv.slice(2)) {
  fs.writeFileSync(file, 'original\n');
}

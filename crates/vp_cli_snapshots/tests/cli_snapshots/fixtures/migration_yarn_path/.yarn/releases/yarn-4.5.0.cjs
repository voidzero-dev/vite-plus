// Prints its version, and `set version` pins another release as Yarn 4.5.0 does.
const fs = require('node:fs');

if (process.argv[2] === 'set') {
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  pkg.packageManager = 'yarn@4.19.0';
  fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
} else {
  console.log('4.5.0');
}

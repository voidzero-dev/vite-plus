// Prints its version, and `set version` pins and selects another release as Yarn 4.5.0 does.
const fs = require('node:fs');

if (process.argv[2] === 'set') {
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  pkg.packageManager = 'yarn@4.19.0';
  fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
  fs.writeFileSync('.yarn/releases/yarn-4.19.0.cjs', "console.log('4.19.0');\n");
  const rc = fs.readFileSync('.yarnrc.yml', 'utf8');
  fs.writeFileSync('.yarnrc.yml', rc.replace('yarn-4.5.0.cjs', 'yarn-4.19.0.cjs'));
} else {
  console.log('4.5.0');
}

const fs = require('node:fs');

for (const file of process.argv.slice(2)) {
  const content = fs.readFileSync(file, 'utf8');
  if (content.includes('unstaged-line')) {
    console.error(`saw hidden unstaged hunk in ${file}`);
    process.exit(2);
  }
  fs.writeFileSync(file, content.replace('line1-staged', 'line1-FIXED'));
}

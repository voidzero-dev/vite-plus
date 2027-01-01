const { framework } = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
console.log(framework);

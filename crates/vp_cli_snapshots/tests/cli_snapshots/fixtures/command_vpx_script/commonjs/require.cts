import source = require('./lib.js');

const compiled = require('./compiled.js');
const extensionless = require('./compiled');
const alias = require('@lib/alias');
const javascript = require('./javascript');

console.log('./lib.js ->', source.from);
console.log('./compiled.js ->', compiled.from, '| ./compiled ->', extensionless.from);
console.log('@lib/alias ->', alias.from);
console.log('../compiled.js in a JavaScript file ->', javascript.compiled);

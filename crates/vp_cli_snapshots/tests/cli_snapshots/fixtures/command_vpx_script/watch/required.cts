// Requires an ES module that imports dep.ts.
const { value } = require('./mid.mts');

console.log('required', value);

// A JavaScript file gets the file that it names. It is in its own folder because Node.js
// caches a relative request for all files of a folder.
exports.compiled = require('../compiled.js').from;

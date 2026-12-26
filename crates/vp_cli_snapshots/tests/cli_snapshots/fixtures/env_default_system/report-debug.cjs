// Report the variables that a shim sets for VP_DEBUG_SHIM.
const { VP_ACTIVE_NODE: version, VP_RESOLVE_SOURCE: source } = process.env;
console.log(`VP_ACTIVE_NODE is the version of this Node.js: ${version === process.versions.node}`);
console.log(`VP_RESOLVE_SOURCE: ${source}`);

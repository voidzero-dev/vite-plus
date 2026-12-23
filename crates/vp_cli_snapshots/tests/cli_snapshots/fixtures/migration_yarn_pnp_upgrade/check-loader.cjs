const assert = require('node:assert/strict');
const { realpathSync } = require('node:fs');
const { join } = require('node:path');

// Yarn can remove the loader before the formatter starts its workers.
const loader = join(realpathSync('.'), '.pnp.cjs');
process.on('exit', () => assert.equal(require.cache[loader], undefined));

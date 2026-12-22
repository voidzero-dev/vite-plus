const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

// Direct mode has no local registry override.
const registry = process.env.VP_PM_REGISTRY || 'https://registry.npmjs.org';
writeFileSync(join(process.env.VP_HOME, 'user.npmrc'), `registry=${registry}\n`);

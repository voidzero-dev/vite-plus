const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

// npm sets a user agent such as `npm/11.24.0 node/v22.23.4 linux x64` for scripts.
writeFileSync(join(__dirname, 'user-agent'), process.env.npm_config_user_agent);

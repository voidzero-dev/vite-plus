const { writeFileSync } = require('node:fs');
const path = require('node:path');

// npm sets a user agent such as `npm/11.24.0 node/v22.23.4 linux x64` for scripts.
writeFileSync(path.join(__dirname, 'user-agent'), process.env.npm_config_user_agent);

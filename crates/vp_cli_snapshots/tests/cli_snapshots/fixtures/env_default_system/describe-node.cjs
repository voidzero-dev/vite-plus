const { realpathSync } = require('node:fs');
const path = require('node:path');

/** Name the Node.js at `file` without a path or version that depends on the machine. */
exports.describeNode = (file) => {
  const directories = realpathSync(file).split(path.sep);
  if (directories.includes('system-bin')) {
    return 'the system Node.js';
  }
  const index = directories.indexOf('js_runtime');
  if (index === -1) {
    return `another Node.js: ${file}`;
  }
  const version = directories[index + 2];
  return version === '20.20.2' ? `managed Node.js ${version}` : 'the managed latest LTS';
};

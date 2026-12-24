// Print names, because the runner hides version numbers.
const names = {
  'npm/10.9.9': 'bundled npm',
  'npm/11.19.1': 'system npm',
  'node/v22.23.4': 'selected Node.js',
  'node/v24.22.1': 'system Node.js',
};
const name = (version) => names[version] ?? 'unknown version';

// npm puts its own version and the version of its Node.js into the user agent.
const [npm, node] = process.env.npm_config_user_agent.split(' ');
console.log(`${name(npm)} on ${name(node)}`);
console.log(`script on ${name(`node/${process.version}`)}`);

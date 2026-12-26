const { defineConfig } = require('vite-plus');

module.exports = defineConfig(() => ({
  ...require('./shared.cjs'),
  defaultPackage: './web',
}));

export default {
  root: './app',
  test: {
    globals: true,
    dir: './unit',
    include: ['*.test.js'],
    exclude: ['excluded.test.js'],
    setupFiles: '../setup.js',
  },
};
